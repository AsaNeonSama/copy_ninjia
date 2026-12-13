import { describeStickerForContext } from "../../aiChat/stickerDescribe";
import { pickStickerVisionSource } from "../../libs/telegramImage";
import { resolveSpeaker } from "./facts";
import { dispatchAiMediaRecord } from "./mediaDispatch";
import { replyToUnresolvableMedia } from "./mediaFallback";
import type { MessageTriggerContext } from "../../types/auto";
import type { AiSpeakerSnapshot } from "../../types/aiChat/speaker";
import type { TelegramVisionSource } from "../../types/media";

/**
 * 记录贴纸元数据/视觉描述并调度直接回复或随机评价。
 *
 * @param context 消息触发上下文
 * @returns 该贴纸消息是否已被接管处理
 */
export function handleStickerMessage(context: MessageTriggerContext): boolean {
  const { message }: MessageTriggerContext = context;
  if (!message.sticker) return false;

  const speaker: AiSpeakerSnapshot = resolveSpeaker(message);
  const fallbackText: string = describeStickerForContext(message.sticker);
  const visionSource: TelegramVisionSource | null = pickStickerVisionSource(message.sticker);
  if (!visionSource) {
    return replyToUnresolvableMedia({ context, speaker, text: fallbackText });
  }

  return dispatchAiMediaRecord({
    context,
    speaker,
    kind: "sticker",
    caption: "",
    fileId: visionSource.fileId,
    fileUniqueId: visionSource.fileUniqueId,
    width: visionSource.width,
    height: visionSource.height,
    stickerFallbackText: fallbackText,
    voiceMime: undefined,
  });
}
