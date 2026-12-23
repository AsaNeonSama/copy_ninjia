/**
 * 群聊媒体（图片、贴纸、GIF、语音）与贴纸目录的异步解析管线：
 * 统一管理模态探测准入、有界并发执行器与临时去重缓存。
 */

import {
  MEDIA_CLOSED_RESULT,
  MEDIA_BACKOFF_RESULT,
  MEDIA_TASK_REJECTED_RESULT,
  MEDIA_CANCELLED_RESULT,
  IMAGE_DESCRIPTION_MAX_CHARS,
  MEDIA_DESCRIPTION_ERROR_LABEL,
  SHORT_MEDIA_DESCRIPTION_MAX_CHARS,
} from "../../../consts/aiChat/media";

import { logger } from "../../../infra/logger";
import { mediaAiProvider } from "../provider";
import { createSharedResult } from "../../../libs/sharedResult";
import type { SharedResult } from "../../../libs/sharedResult";
import { sanitizeInline, truncateAtClauseBoundary } from "../../../libs/text";
import {
  transientDescriptionTasks,
  transientDescriptionCache,
} from "../../../cache/workers/aiChat/imageDescription";
import {
  clearMediaInputProbe,
  getMediaInputProbe,
  getMediaInputState,
  recordMediaInputResult,
  setMediaInputProbe,
} from "./mediaInputSupport";
import { isMediaInputClosed, isWithinMediaProbeBackoff } from "../../../states/mediaInputSupport";
import { ANIMATION_DESCRIPTION_PROMPT, IMAGE_DESCRIPTION_PROMPT, STICKER_DESCRIPTION_PROMPT } from "../../../consts/aiChat/prompts/media";
import type { MediaKind, VisionImage } from "../../../types/media";
import { downloadTelegramVisionImage } from "./telegramImage";
import { hasMediaTaskCapacity, mediaTaskRunner, reserveMediaProbeWait } from "../../../cache/workers/aiChat/mediaTasks";
import type { TaskPriority } from "../../../libs/prioritizedBoundedTaskRunner";
import { transcribeVoiceUncached } from "./voiceTranscription";
import type {
  AiTextResult,
  AiProviderTaskPriority,
  MediaInputCapability,
} from "../../../types/aiChat/provider";
import type { MediaInputModalityState } from "../../../types/states/mediaInputSupport";

/** 模态不可用时复用的已完成 Promise。 */
const MEDIA_CLOSED_PROMISE: Promise<AiTextResult> = Promise.resolve(MEDIA_CLOSED_RESULT);

/** 退避期内复用的已完成 Promise。 */
const MEDIA_BACKOFF_PROMISE: Promise<AiTextResult> = Promise.resolve(MEDIA_BACKOFF_RESULT);

/** 跳过解析时复用的空描述 Promise。 */
const SKIPPED_DESCRIPTION_PROMISE: Promise<string | null> = Promise.resolve(null);

/**
 * 按媒体类型选择视觉描述提示词。
 * @param kind 媒体类型。
 * @returns 对应媒体类型的视觉描述系统提示词。
 */
function promptFor(kind: MediaKind): string {
  switch (kind) {
    case "sticker":
      return STICKER_DESCRIPTION_PROMPT;
    case "animation":
      return ANIMATION_DESCRIPTION_PROMPT;
    default:
      return IMAGE_DESCRIPTION_PROMPT;
  }
}

/**
 * 按媒体类型选择视觉描述字符数上限。
 * @param kind 媒体类型。
 * @returns 对应媒体类型允许的最大描述字符数。
 */
function maxCharsFor(kind: MediaKind): number {
  return kind === "photo" ? IMAGE_DESCRIPTION_MAX_CHARS : SHORT_MEDIA_DESCRIPTION_MAX_CHARS;
}

/** describeMedia 的入参。 */
export interface DescribeMediaParams {
  /** 媒体类型。 */
  kind: MediaKind;
  /** 待下载的 Telegram file_id（图片与语音为本体，贴纸与 GIF 为本体或缩略图）。 */
  fileId: string;
  /** 临时缓存去重键（file_unique_id）。 */
  fileUniqueId: string;
  /** 语音的 Telegram 声明 MIME；其余媒体为 undefined。 */
  voiceMime: string | undefined;
  /** 当前轮次的取消信号。 */
  signal?: AbortSignal;
}

/**
 * 下载并解析群聊媒体，复用 transientDescriptionCache 按 fileUniqueId 去重合并；失败时返回 null。
 * @param params 媒体类型、文件标识与取消信号等入参。
 * @returns 媒体文本描述；跳过、取消或失败时返回 null。
 */
export function describeMedia(params: DescribeMediaParams): Promise<string | null> {
  if (params.signal?.aborted === true) return SKIPPED_DESCRIPTION_PROMISE;
  const capability: MediaInputCapability = params.kind === "voice" ? "voice" : "vision";
  const state: MediaInputModalityState = getMediaInputState(capability);
  if (
    isMediaInputClosed(state.support) ||
    isWithinMediaProbeBackoff(state.nextProbeAt, Date.now())
  ) {
    return SKIPPED_DESCRIPTION_PROMISE;
  }
  const fileUniqueId: string = params.fileUniqueId;
  const cached: Promise<string | null> | undefined = transientDescriptionCache.get(fileUniqueId);
  if (cached) {
    return transientDescriptionTasks.get(cached)?.wait(params.signal) ?? cached;
  }
  if (!hasMediaTaskCapacity(
    state.support !== "supported" && getMediaInputProbe(capability) !== null
  )) return SKIPPED_DESCRIPTION_PROMISE;

  const controller: AbortController = new AbortController();
  const task: SharedResult<string | null> = createSharedResult(
    resolveMedia({ ...params, signal: controller.signal }).then((attempt: AiTextResult): string | null =>
      attempt.ok ? attempt.text : null
    ),
    {
      cancelled: null,
      rejected: null,
      onUnused: (): void => {
        controller.abort();
        if (transientDescriptionCache.peek(fileUniqueId) === pending) transientDescriptionCache.delete(fileUniqueId);
      },
    }
  );
  const pending: Promise<string | null> = task.promise;
  void pending.then((result: string | null): void => {
    transientDescriptionTasks.delete(pending);
    if (result === null && transientDescriptionCache.peek(fileUniqueId) === pending) {
      transientDescriptionCache.delete(fileUniqueId);
    }
  });
  transientDescriptionTasks.set(pending, task);
  transientDescriptionCache.set(fileUniqueId, pending);
  return task.wait(params.signal);
}

/**
 * 为白名单贴纸目录生成单枚贴纸的常驻视觉描述（走 `"background"` 优先级车道，不经临时缓存）。
 * @param fileId 待描述贴纸或其缩略图的 Telegram file_id。
 * @param signal 可选取消信号。
 * @returns 模型生成的贴纸视觉描述结果。
 */
export function describeMediaForStickerCatalog(
  fileId: string,
  signal?: AbortSignal
): Promise<AiTextResult> {
  return runMediaInputRequest({
    capability: "vision",
    priority: "background",
    task: (): Promise<AiTextResult> => describeVisionUncached({
      kind: "sticker",
      fileId,
      priority: "background",
      signal,
    }),
    signal,
  });
}

/**
 * 按媒体类型分派到语音转写或视觉描述（走 `"interactive"` 实时优先级车道）。
 * @param params 媒体解析入参。
 * @returns 语音转写或视觉描述的 AI 文本结果。
 */
function resolveMedia({
  kind,
  fileId,
  voiceMime,
  signal,
}: DescribeMediaParams): Promise<AiTextResult> {
  const capability: MediaInputCapability = kind === "voice" ? "voice" : "vision";
  return runMediaInputRequest({
    capability,
    priority: "interactive",
    task: kind === "voice"
      ? (): Promise<AiTextResult> => transcribeVoiceUncached({
        fileId,
        declaredMime: voiceMime,
        signal,
      })
      : (): Promise<AiTextResult> => describeVisionUncached({
        kind,
        fileId,
        signal,
      }),
    signal,
  });
}

/** `runTrackedMediaAttempt` 与 `runMediaInputRequest` 共用的模态准入与调度参数。 */
interface MediaInputRequestOptions {
  /** 媒体输入模态（视觉或语音）。 */
  readonly capability: MediaInputCapability;
  /** `mediaTaskRunner` 调度优先级车道。 */
  readonly priority: TaskPriority;
  /** 准入通过后实际发起媒体解析请求的异步任务函数。 */
  readonly task: () => Promise<AiTextResult>;
  /** 可选取消信号。 */
  readonly signal?: AbortSignal;
}

/**
 * 通过 mediaTaskRunner 按指定优先级车道执行单次媒体请求，并将结果交由模态状态机归因。
 * @param options 媒体模态、优先级车道、异步任务函数与可选取消信号。
 * @returns 经过模态状态机记录后的 AI 文本结果。
 */
function runTrackedMediaAttempt({
  capability,
  priority,
  task,
  signal,
}: MediaInputRequestOptions): Promise<AiTextResult> {
  const attemptState: MediaInputModalityState = getMediaInputState(capability);
  return mediaTaskRunner.run(priority, task, signal).then((result: AiTextResult | undefined): AiTextResult => {
    if (result === undefined) {
      return signal?.aborted === true ? MEDIA_CANCELLED_RESULT : MEDIA_TASK_REJECTED_RESULT;
    }
    recordMediaInputResult({ capability, result, attemptState });
    return signal?.aborted === true ? MEDIA_CANCELLED_RESULT : result;
  });
}

/**
 * 媒体请求准入控制：拦截已关闭或退避中的模态；未知支持度时仅放行单个探测请求，
 * 并发调用在共享等待额度内等待探测结果后再决定放行、共享失败或重入探测。
 * @param options 媒体模态、调度优先级、解析任务函数与可选取消信号。
 * @returns 媒体解析结果或准入拦截结果。
 */
function runMediaInputRequest(options: MediaInputRequestOptions): Promise<AiTextResult> {
  const { capability, signal }: MediaInputRequestOptions = options;
  if (signal?.aborted === true) return Promise.resolve(MEDIA_CANCELLED_RESULT);
  const state: MediaInputModalityState = getMediaInputState(capability);
  if (isMediaInputClosed(state.support)) return MEDIA_CLOSED_PROMISE;
  if (isWithinMediaProbeBackoff(state.nextProbeAt, Date.now())) return MEDIA_BACKOFF_PROMISE;
  if (state.support === "supported") return runTrackedMediaAttempt(options);

  const activeProbe: SharedResult<AiTextResult> | null = getMediaInputProbe(capability);
  if (activeProbe !== null) {
    const probeGeneration: number = state.configGeneration;
    const release: (() => void) | undefined = reserveMediaProbeWait();
    if (release === undefined) return Promise.resolve(MEDIA_TASK_REJECTED_RESULT);
    return activeProbe.wait(signal).then(
      (result: AiTextResult): Promise<AiTextResult> | AiTextResult => {
        release();
        if (signal?.aborted === true) return MEDIA_CANCELLED_RESULT;
        if (getMediaInputState(capability).configGeneration !== probeGeneration) {
          return runMediaInputRequest(options);
        }
        if (result.ok) return runTrackedMediaAttempt(options);
        return result.mediaFailure === undefined ? runMediaInputRequest(options) : result;
      }
    );
  }

  const probe: SharedResult<AiTextResult> = createSharedResult(
    runTrackedMediaAttempt(options)
      .finally((): void => clearMediaInputProbe(capability, probe)),
    { cancelled: MEDIA_CANCELLED_RESULT, rejected: MEDIA_TASK_REJECTED_RESULT }
  );
  setMediaInputProbe(capability, probe);
  return probe.promise;
}

/** describeVisionUncached 的入参。 */
interface DescribeVisionUncachedParams {
  /** 视觉媒体类型。 */
  readonly kind: MediaKind;
  /** Telegram 文件 ID。 */
  readonly fileId: string;
  /** 模型任务调度优先级；默认 interactive。 */
  readonly priority?: AiProviderTaskPriority;
  /** 可选取消信号。 */
  readonly signal?: AbortSignal;
}

/**
 * 直接下载视觉媒体并调用模型生成单行截断描述（不读写缓存）。
 * @param params 视觉媒体类型、文件 ID、优先级与取消信号。
 * @returns 视觉描述 AI 文本结果。
 */
async function describeVisionUncached({
  kind,
  fileId,
  priority = "interactive",
  signal,
}: DescribeVisionUncachedParams): Promise<AiTextResult> {
  try {
    const image: VisionImage | null = await downloadTelegramVisionImage({
      fileId,
      logLabel: "chat media",
      logContext: { kind },
      signal,
    });
    if (!image) return { ok: false, retryable: true };
    return await mediaAiProvider(priority).describeVision({
      prompt: promptFor(kind),
      image,
      signal,
      errorLabel: MEDIA_DESCRIPTION_ERROR_LABEL,
      normalize: (text: string): string => {
        const description: string = sanitizeInline(text);
        if (!description) return "";
        return truncateAtClauseBoundary(description, maxCharsFor(kind));
      },
    });
  } catch (error: unknown) {
    if (signal?.aborted === true) return MEDIA_CANCELLED_RESULT;
    logger.error("Error describing chat media:", { kind }, error);
    return { ok: false, retryable: false };
  }
}
