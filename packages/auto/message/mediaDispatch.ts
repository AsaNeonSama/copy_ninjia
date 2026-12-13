/**
 * 图片、GIF、贴纸与语音处理器共用的 AI 媒体记录调度骨架：
 * 统一认领随机媒体评价名额、经 `recordContext.ts` 以固定字段顺序构造 `AiRecordMediaMessage`
 * 并投递给 AI Worker，同时保持 `recordContext.ts` 无副作用与载荷隐藏类稳定。
 */

import { recordChatMedia } from "../../aiChat";
import type { AiRecordMediaMessage } from "../../types/aiChat/protocol";
import type { AiSpeakerSnapshot } from "../../types/aiChat/speaker";
import type { MessageTriggerContext, RandomMediaTrigger } from "../../types/auto";
import { buildAiRecordMediaMessage, mediaReplyBackpressurePlaceholder } from "./recordContext";
import { claimRandomMediaTrigger, mediaTriggerHandled } from "./triggerPolicy";

/** 调度单条可解析媒体进入 AI 媒体记录与回复管线的参数。 */
export interface DispatchAiMediaRecordParams extends Pick<
  AiRecordMediaMessage,
  | "kind"
  | "caption"
  | "fileId"
  | "fileUniqueId"
  | "width"
  | "height"
  | "stickerFallbackText"
  | "voiceMime"
> {
  /** 消息触发上下文 */
  readonly context: MessageTriggerContext;
  /** 发言人身份快照 */
  readonly speaker: AiSpeakerSnapshot;
}

/**
 * 认领随机媒体评价名额、构造完整 `AiRecordMediaMessage` 并投递给 AI Worker，
 * 返回该媒体消息是否由媒体触发管线接管。
 *
 * @param params 触发上下文、发言人身份及媒体文件元信息
 * @returns 该媒体消息是否已被接管处理
 */
export function dispatchAiMediaRecord({
  context,
  speaker,
  kind,
  caption,
  fileId,
  fileUniqueId,
  width,
  height,
  stickerFallbackText,
  voiceMime,
}: DispatchAiMediaRecordParams): boolean {
  const randomTrigger: RandomMediaTrigger = claimRandomMediaTrigger(context, speaker.id);
  recordChatMedia(buildAiRecordMediaMessage({
    context,
    speaker,
    kind,
    caption,
    fileId,
    fileUniqueId,
    width,
    height,
    replyTelegramBackpressured: mediaReplyBackpressurePlaceholder(context, randomTrigger),
    stickerFallbackText,
    voiceMime,
  }));
  return mediaTriggerHandled(context, randomTrigger);
}
