import {
  MINI_APP_PICKER_POLL_INTERVAL_MS,
  MINI_APP_PICKER_POLL_MAX_ATTEMPTS,
} from "../consts/miniApp/ui";
import { isAborted, throwIfAborted } from "../libs/abort";
import { errorMessage } from "../libs/errorMessage";
import type { MiniAppTranslateLanguage } from "../types/miniApp/chats";
import type {
  MiniAppPickerResultEvent,
  MiniAppPickerSubjectKind,
  MiniAppPickerTargetList,
  PrepareMiniAppPickerResult,
} from "../types/miniApp/identities";
import { classifyMiniAppAuthError } from "./authError";
import { miniAppFetchJson } from "./request";

/** `requestMiniAppPreparedPicker` 的群内目标与请求取消可选参数。 */
export interface RequestMiniAppPreparedPickerOptions {
  /** 当 `targetList` 为 `"deleteMessage"` 或 `"translate"` 时所属的目标群 ID。 */
  readonly chatId?: number;
  /** 当 `targetList` 为 `"translate"` 时为所选身份设置的目标语言。 */
  readonly language?: MiniAppTranslateLanguage;
  /** 可选请求取消信号，用于在用户收起菜单、切换标签或关闭弹窗时中止在途预备请求。 */
  readonly signal?: AbortSignal;
}

/**
 * 调用 `POST ./api/picker/prepare` 请求后端生成 `savePreparedKeyboardButton` 原生好友/联系人/频道选择器会话。
 * @param targetList 目标名单（`"whitelist"`、`"blocklist"`、`"deleteMessage"` 或 `"translate"`）
 * @param subjectKind 目标身份类型（`"users"` 或 `"channel"`）
 * @param options 群内目标管理与取消信号可选参数（`chatId`、`language` 与 `signal`）
 * @returns 预备选择器会话信息
 */
export async function requestMiniAppPreparedPicker(
  targetList: MiniAppPickerTargetList,
  subjectKind: MiniAppPickerSubjectKind,
  options?: Readonly<RequestMiniAppPreparedPickerOptions>
): Promise<Extract<PrepareMiniAppPickerResult, { readonly ok: true }>> {
  return miniAppFetchJson("./api/picker/prepare", {
    method: "POST",
    ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    body: JSON.stringify({
      targetList,
      subjectKind,
      ...(options?.chatId !== undefined ? { chatId: options.chatId } : {}),
      ...(options?.language !== undefined ? { language: options.language } : {}),
    }),
  });
}

/**
 * 等待指定毫秒数；若等待前或等待期间 `signal` 触发中止，立即清理定时器并返回 `false`。
 *
 * @param delayMs 等待毫秒数
 * @param signal 可选 `AbortSignal`
 * @returns 完整等待结束返回 `true`，已中止返回 `false`
 */
function sleepWithAbort(delayMs: number, signal?: AbortSignal): Promise<boolean> {
  if (isAborted(signal)) {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve: (completed: boolean) => void): void => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer: ReturnType<typeof setTimeout> = setTimeout((): void => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * 调用 `GET ./api/picker/result` 查询原生选择器会话的共享结果回执；
 * 若 `signal` 在发出前或响应结算后已中止，直接拒绝为标准 `AbortError`。
 *
 * @param requestId 预备选择器请求 ID
 * @param signal 可选 `AbortSignal`，用于页面卸载或新一轮选择时中止请求
 * @returns 已完成回执；尚未收到时返回 `null`
 */
export async function pollMiniAppPickerResult(
  requestId: number,
  signal?: AbortSignal
): Promise<Readonly<MiniAppPickerResultEvent> | null> {
  throwIfAborted(signal);
  const response: { readonly result: Readonly<MiniAppPickerResultEvent> | null } =
    await miniAppFetchJson(
      `./api/picker/result?requestId=${encodeURIComponent(String(requestId))}`,
      signal !== undefined ? { signal } : undefined
    );
  throwIfAborted(signal);
  return response.result;
}

/**
 * 按固定间隔轮询原生选择器会话回执，直至收到结果、被 `signal` 中止或达到最大尝试次数。
 * 单次查询失败（网络抖动、服务端 5xx 等）不中断轮询；会话缺失、密钥吊销或门禁拒绝错误立即抛出，
 * 由调用方经根 store 的 `notify` 重定向至对应验证/拦截页；最后一轮查询失败时抛出该轮错误。
 * 等待间隔或请求期间 `signal` 触发中止时立即停止轮询并返回 `"aborted"`（不抛出异常）。
 *
 * @param requestId 预备选择器请求 ID
 * @param signal 可选 `AbortSignal`，用于调用方页面卸载或新选择覆盖旧选择时中止轮询
 * @returns 命中回执时返回事件对象，被中止时返回 `"aborted"`，最后一轮查询成功但仍无回执时返回 `"timeout"`
 */
export async function waitForMiniAppPickerResult(
  requestId: number,
  signal?: AbortSignal
): Promise<Readonly<MiniAppPickerResultEvent> | "timeout" | "aborted"> {
  for (
    let attempt: number = 0;
    attempt < MINI_APP_PICKER_POLL_MAX_ATTEMPTS;
    attempt += 1
  ) {
    const waited: boolean = await sleepWithAbort(
      MINI_APP_PICKER_POLL_INTERVAL_MS,
      signal
    );
    if (!waited || isAborted(signal)) {
      return "aborted";
    }
    try {
      const result: Readonly<MiniAppPickerResultEvent> | null =
        await pollMiniAppPickerResult(requestId, signal);
      if (isAborted(signal)) {
        return "aborted";
      }
      if (result !== null) {
        return result;
      }
    } catch (error: unknown) {
      if (isAborted(signal)) {
        return "aborted";
      }
      const message: string = errorMessage(error);
      if (
        classifyMiniAppAuthError(message, error) !== null ||
        attempt === MINI_APP_PICKER_POLL_MAX_ATTEMPTS - 1
      ) {
        throw error;
      }
    }
  }
  return "timeout";
}
