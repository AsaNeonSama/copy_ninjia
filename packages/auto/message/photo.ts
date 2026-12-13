import { resolveSpeaker } from "./facts";
import { pickPhotoFile } from "../../libs/telegramImage";
import { dispatchAiMediaRecord } from "./mediaDispatch";
import type { MessageTriggerContext } from "../../types/auto";
import type { AiSpeakerSnapshot } from "../../types/aiChat/speaker";
import type { TelegramVisionSource } from "../../types/media";

/**
 * 记录图片占位/描述，并调度直接回复或随机评价。
 *
 * @param context 消息触发上下文
 * @returns 该图片消息是否已被接管处理
 */
export function handlePhotoMessage(context: MessageTriggerContext): boolean {
  const { message }: MessageTriggerContext = context;
  if (!Array.isArray(message.photo) || message.photo.length === 0) return false;

  const speaker: AiSpeakerSnapshot = resolveSpeaker(message);
  const photoFile: TelegramVisionSource = pickPhotoFile(message.photo);
  const caption: string = typeof message.caption === "string" ? message.caption : "";
  // 直接回复/@ 只开放工具资格，具体是否要编辑图片交给模型判断。
  return dispatchAiMediaRecord({
    context,
    speaker,
    kind: "photo",
    caption,
    fileId: photoFile.fileId,
    fileUniqueId: photoFile.fileUniqueId,
    width: photoFile.width,
    height: photoFile.height,
    stickerFallbackText: undefined,
    voiceMime: undefined,
  });
}
