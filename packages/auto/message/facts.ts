import type { Animation, Message, MessageEntity, MessageOrigin, PhotoSize, User, Chat } from "grammy/types";
import {
  ANIMATION_PLACEHOLDER,
  AUDIO_PLACEHOLDER,
  BOTH_MENTION_FACTS,
  BOT_MENTION_FACTS,
  FALLBACK_CHANNEL_NAME,
  FALLBACK_SPEAKER_NAME,
  LOCATION_PLACEHOLDER,
  NON_TEXT_PLACEHOLDER,
  NO_MENTION_FACTS,
  OTHER_MENTION_FACTS,
  PHOTO_PLACEHOLDER,
  VIDEO_NOTE_PLACEHOLDER,
  VIDEO_PLACEHOLDER,
  VOICE_PLACEHOLDER,
  contactPlaceholder,
  dicePlaceholder,
  documentPlaceholder,
  pollPlaceholder,
  stickerPlaceholder,
  venuePlaceholder,
} from "../../consts/auto";
import { explicitReplyTo } from "../../libs/forumTopic";
import { pickPhotoFile } from "../../libs/telegramImage";
import { composeMediaText, joinPersonName } from "../../libs/text";
import { visibleSenderChat, visibleSenderId } from "../../users/visibleSender";
import type { TelegramVisionSource } from "../../types/media";
import type { AiReplyReference, RepliedBotImage } from "../../types/aiChat/protocol";
import type { AiSpeakerSnapshot } from "../../types/aiChat/speaker";
import type { MentionFacts } from "../../types/auto";

/**
 * 解析发言人的稳定身份字段。sender_chat 优先于 from，使频道马甲和匿名管理
 * 身份与群内实际展示一致；频道帖没有 sender_chat 时退回频道自身（判定见
 * users/visibleSender.ts，与 users/senderIdentity.ts 共用）。
 *
 * @param message Telegram 入站或被引用消息
 * @returns 发言人身份快照
 */
export function resolveSpeaker(message: Message): AiSpeakerSnapshot {
  const fromUser: User | undefined = message.from;
  const senderChat: Chat | undefined = visibleSenderChat(message);
  if (senderChat) {
    return {
      id: senderChat.id,
      firstName: ("title" in senderChat ? senderChat.title : undefined) ?? FALLBACK_CHANNEL_NAME,
      lastName: "",
      username: senderChat.username,
    };
  }
  if (fromUser) {
    return { id: fromUser.id, firstName: fromUser.first_name ?? "", lastName: fromUser.last_name ?? "", username: fromUser.username };
  }
  // username 显式写 undefined，三条分支产出同一个 hidden class（约束见 types/aiChat/speaker.ts）。
  return { id: 0, firstName: FALLBACK_SPEAKER_NAME, lastName: "", username: undefined };
}

/**
 * 判断字符串是否全部由 ASCII 码元（`<= 0x7f`）组成。
 *
 * @param value 待检测字符串
 * @returns 全部码元均为 ASCII 时返回 `true`
 */
function isAsciiString(value: string): boolean {
  for (let index: number = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) > 0x7f) return false;
  }
  return true;
}

/**
 * 零分配比对正文界内区段与纯 ASCII 小写 `@<botUsernameLower>`。
 * 遇到非 ASCII 码元（如 `U+212A` 折入 ASCII `'k'`）时返回 `"fallback"`，交由 `.toLowerCase()` 处理。
 *
 * @param text 消息正文或图注
 * @param offset `mention` 实体起始偏移（非负且不越界）
 * @param botUsernameLower 纯 ASCII 且已折小写的机器人用户名（不含 `@`）
 * @returns 命中返回 `"match"`，不匹配返回 `"mismatch"`，含非 ASCII 码元返回 `"fallback"`
 */
function matchAsciiMention(
  text: string,
  offset: number,
  botUsernameLower: string
): "match" | "mismatch" | "fallback" {
  // 0x40 是 `@`：仅首个码元匹配 `@` 时继续逐字节比对用户名。
  if (text.charCodeAt(offset) !== 0x40) return "mismatch";
  const usernameStart: number = offset + 1;
  for (let index: number = 0; index < botUsernameLower.length; index += 1) {
    const code: number = text.charCodeAt(usernameStart + index);
    if (code > 0x7f) return "fallback";
    const lower: number = code >= 0x41 && code <= 0x5a ? code + 32 : code;
    if (lower !== botUsernameLower.charCodeAt(index)) return "mismatch";
  }
  return "match";
}

/**
 * 单次遍历消息实体（正文 `entities` 或媒体 `caption_entities`），同时判定「是否提及本机器人」与
 * 「是否提及他人」，并返回 `consts/auto.ts` 中的共享只读常量（无实体表时返回 `NO_MENTION_FACTS`）。
 *
 * 机器人用户名为纯 ASCII 且 `mention` 实体完整落在正文内时，先按精确长度筛选再逐码元忽略大小写比对，
 * 遇到非 ASCII 码元、越界实体或非 ASCII 用户名时回退切片转小写比对（对拍见 `test/auto/messageFacts.test.ts`）。
 *
 * @param message Telegram 入站消息
 * @param botId 本机器人用户 ID
 * @param botUsername 本机器人用户名（不含 `@`）
 * @returns 提及本机器人与提及他人的组合事实
 */
export function resolveMentionFacts(
  message: Message,
  botId: number,
  botUsername: string | undefined
): Readonly<MentionFacts> {
  let text: string;
  let entities: MessageEntity[];
  if (typeof message.text === "string" && message.entities) {
    text = message.text;
    entities = message.entities;
  } else if (typeof message.caption === "string" && message.caption_entities) {
    text = message.caption;
    entities = message.caption_entities;
  } else {
    return NO_MENTION_FACTS;
  }
  let isMentioned: boolean = false;
  let hasOtherMention: boolean = false;
  let botUsernameLower: string | undefined;
  let botMentionLength: number = 0;
  let botUsernameIsAscii: boolean = false;
  for (const entity of entities) {
    if (entity.type === "mention") {
      if (botUsernameLower === undefined) {
        botUsernameLower = botUsername ? botUsername.toLowerCase() : "";
        // 没有用户名（含空串）时 botMentionLength 为 -1，任何 mention 均记为他人。
        botMentionLength = botUsernameLower.length === 0 ? -1 : botUsernameLower.length + 1;
        botUsernameIsAscii = botMentionLength > 0 && isAsciiString(botUsernameLower);
      }
      if (botMentionLength < 0) {
        hasOtherMention = true;
        continue;
      }
      const mentionEnd: number = entity.offset + entity.length;
      const inBounds: boolean = entity.offset >= 0 && entity.length >= 0 && mentionEnd <= text.length;
      if (botUsernameIsAscii && inBounds) {
        if (entity.length !== botMentionLength) {
          hasOtherMention = true;
          continue;
        }
        const matchResult: "match" | "mismatch" | "fallback" = matchAsciiMention(
          text,
          entity.offset,
          botUsernameLower
        );
        if (matchResult === "match") {
          isMentioned = true;
          continue;
        }
        if (matchResult === "mismatch") {
          hasOtherMention = true;
          continue;
        }
      }
      if (entity.length <= botMentionLength || !inBounds) {
        const mentionText: string = text.substring(entity.offset, mentionEnd).toLowerCase();
        if (
          mentionText.length === botMentionLength &&
          // 0x40 是 `@`：与下面的 endsWith 合起来等价于整串比对 `@用户名`。
          mentionText.charCodeAt(0) === 0x40 &&
          mentionText.endsWith(botUsernameLower)
        ) {
          isMentioned = true;
          continue;
        }
      }
      hasOtherMention = true;
    } else if (entity.type === "text_mention" && entity.user.id !== botId) {
      hasOtherMention = true;
    }
  }
  if (isMentioned) return hasOtherMention ? BOTH_MENTION_FACTS : BOT_MENTION_FACTS;
  return hasOtherMention ? OTHER_MENTION_FACTS : NO_MENTION_FACTS;
}

/**
 * 判断当前消息是否显式回复同一个可见发送者先前的消息。repliedTo 是 libs/forumTopic.ts
 * 的 explicitReplyTo 对 message 的解析结果；调用方已解析过时传入，省略或为 undefined
 * 时在这里重新解析。
 *
 * @param message 当前入站消息
 * @param repliedTo 显式回复的目标消息
 * @returns 是否为对自身先前消息的回复
 */
export function isReplyToSelf(
  message: Message,
  repliedTo: Message | undefined = explicitReplyTo(message)
): boolean {
  if (!repliedTo) return false;
  const senderId: number | undefined = visibleSenderId(message);
  return senderId !== undefined && senderId === visibleSenderId(repliedTo);
}

/**
 * 把 forward_origin 的各种来源统一整理成转录可读的身份标注，标记词汇与
 * 转录行一致（[id:]/[username:@]，缺失时省略）；隐藏账号的来源只有显示名。
 *
 * @param origin Telegram 转发来源元数据
 * @returns 转录可读的转发来源身份标注
 */
function forwardOriginLabel(origin: MessageOrigin): string {
  switch (origin.type) {
    case "user": {
      const user: User = origin.sender_user;
      const name: string = joinPersonName(user.first_name, user.last_name).trim() ||
        FALLBACK_SPEAKER_NAME;
      return `[id:${user.id}]${user.username ? ` [username:@${user.username}]` : ""} ${name}`;
    }
    case "hidden_user":
      return origin.sender_user_name || FALLBACK_SPEAKER_NAME;
    case "chat": {
      const senderChat: Chat = origin.sender_chat;
      const title: string = ("title" in senderChat ? senderChat.title : undefined) ?? FALLBACK_CHANNEL_NAME;
      const username: string | undefined = "username" in senderChat ? senderChat.username : undefined;
      return `[id:${senderChat.id}]${username ? ` [username:@${username}]` : ""} ${title}`;
    }
    case "channel":
      return `频道 [id:${origin.chat.id}]${origin.chat.username ? ` [username:@${origin.chat.username}]` : ""} ${origin.chat.title}`;
  }
}

/**
 * 提取当前消息的转发来源标注；非转发消息返回 undefined。关联频道帖自动
 * 转进讨论组的副本（is_automatic_forward）也不标：其转录发言人已解析为频道
 * 本身（见 users/visibleSender.ts）。
 *
 * @param message Telegram 入站消息
 * @returns 转发来源标注；非人工转发消息返回 `undefined`
 */
export function resolveForwardOrigin(message: Message): string | undefined {
  const origin: MessageOrigin | undefined = message.forward_origin;
  if (origin === undefined || message.is_automatic_forward === true) return undefined;
  return forwardOriginLabel(origin);
}

/**
 * 把被回复的 Telegram 消息转换成模型可读的单行正文；视觉内容在原消息
 * 自己进入缓存时异步获得描述，这里的类型标签用于原消息已滑出缓存的情形。
 *
 * @param message 被回复的 Telegram 消息
 * @returns 模型可读的引用正文或媒体类型占位文本
 */
function replyReferenceText(message: Message): string {
  if (typeof message.text === "string") return message.text;
  const caption: string = typeof message.caption === "string" ? message.caption : "";
  if (message.photo) return composeMediaText(PHOTO_PLACEHOLDER, caption);
  if (message.sticker) return stickerPlaceholder(message.sticker.emoji);
  if (message.animation) return composeMediaText(ANIMATION_PLACEHOLDER, caption);
  if (message.video) return composeMediaText(VIDEO_PLACEHOLDER, caption);
  if (message.video_note) return VIDEO_NOTE_PLACEHOLDER;
  if (message.voice) return composeMediaText(VOICE_PLACEHOLDER, caption);
  if (message.audio) return composeMediaText(AUDIO_PLACEHOLDER, caption);
  if (message.document) return composeMediaText(documentPlaceholder(message.document.file_name), caption);
  if (message.poll) return pollPlaceholder(message.poll.question);
  if (message.dice) return dicePlaceholder(message.dice.emoji, message.dice.value);
  if (message.contact) return contactPlaceholder(message.contact.first_name, message.contact.last_name);
  if (message.venue) return venuePlaceholder(message.venue.title);
  if (message.location) return LOCATION_PLACEHOLDER;
  return NON_TEXT_PLACEHOLDER;
}

/**
 * 被回复的是机器人自己发的图片时取出识图所需的那张图，其余返回 undefined。
 *
 * @param repliedTo 被回复的目标消息
 * @param botId 本机器人用户 ID
 * @returns 机器人图片引用元数据；非机器人图片消息返回 `undefined`
 */
function repliedBotImage(repliedTo: Message, botId: number): RepliedBotImage | undefined {
  const photo: PhotoSize[] | undefined = repliedTo.photo;
  if (repliedTo.from?.id !== botId || photo === undefined || photo.length === 0) return undefined;
  const source: TelegramVisionSource = pickPhotoFile(photo);
  return {
    fileId: source.fileId,
    fileUniqueId: source.fileUniqueId,
    caption: typeof repliedTo.caption === "string" ? repliedTo.caption : "",
  };
}

/**
 * 提取当前消息的显式回复关系。原消息取自 reply_to_message，不发额外 API 请求；
 * 论坛话题自动填入的话题创建消息不算回复（见 libs/forumTopic.ts 的 explicitReplyTo），
 * repliedTo 的传法同 isReplyToSelf；quote 则保留用户选中的精确引用片段。
 * 被回复的是机器人自己的图片时附上 botImage，由 Worker 识图后回填（见
 * workers/aiChat/botImages.ts）。
 *
 * @param message 当前入站消息
 * @param botId 本机器人用户 ID
 * @param repliedTo 显式回复的目标消息
 * @returns 显式回复引用信息；无显式回复时返回 `undefined`
 */
export function resolveReplyReference(
  message: Message,
  botId: number,
  repliedTo: Message | undefined = explicitReplyTo(message)
): AiReplyReference | undefined {
  if (!repliedTo) return undefined;
  const speaker: AiSpeakerSnapshot = resolveSpeaker(repliedTo);
  // 可选字段都显式写出（缺省为 undefined），进入 Worker 与逐字缓存的引用保持
  // 单一 hidden class（见 types/aiChat/speaker.ts 的形状约束）；空串按 undefined 归一。
  const quote: string | undefined = message.quote?.text;
  const forwardedFrom: string | undefined = resolveForwardOrigin(repliedTo);
  return {
    messageId: repliedTo.message_id,
    id: speaker.id,
    firstName: speaker.firstName,
    lastName: speaker.lastName,
    username: speaker.username ? speaker.username : undefined,
    text: replyReferenceText(repliedTo),
    quote: quote ? quote : undefined,
    forwardedFrom: forwardedFrom ? forwardedFrom : undefined,
    botImage: repliedBotImage(repliedTo, botId),
  };
}

/**
 * GIF 只分析 Telegram 缩略图，缓存键仍使用 animation 自身的唯一 id。
 *
 * @param animation Telegram 动图对象
 * @returns 供视觉模型分析的缩略图源；无缩略图时返回 `null`
 */
export function pickAnimationVisionSource(animation: Animation): TelegramVisionSource | null {
  const thumbnail: PhotoSize | undefined = animation.thumbnail;
  if (!thumbnail) return null;
  return {
    fileId: thumbnail.file_id,
    fileUniqueId: animation.file_unique_id,
    width: thumbnail.width,
    height: thumbnail.height,
  };
}

/**
 * 随机复读前过滤没有可复制载荷的服务消息。
 *
 * 带图注的付费媒体（`paid_media`）经 `message.caption` 命中并在 `copy/echo.ts` 按纯文本发送；
 * 无图注的 `paid_media` 与 `live_photo`、`rich_message`、`game`、`checklist` 等不在此范围内，返回 `false`。
 *
 * @param message Telegram 入站消息
 * @returns 是否包含可复制的消息载荷
 */
export function hasCopyableContent(message: Message): boolean {
  return !!(
    message.text || message.caption || message.photo || message.sticker ||
    message.animation || message.video || message.video_note || message.audio ||
    message.voice || message.document || message.dice || message.contact ||
    message.location || message.venue || message.poll || message.story
  );
}

/**
 * `/copy` 指定目标复读前过滤不可复制的服务消息（入群/退群、置顶、话题变更、发票、抽奖、
 * 礼物、无图注付费媒体等），同时保留 `checklist`、`game`、`live_photo`、`rich_message`
 * 等可由 Telegram `copyMessage` 复制的内容消息。
 *
 * @param message Telegram 入站消息
 * @returns 该消息是否适合交由 `/copy` 复读出口发送
 */
export function isCopyableTargetMessage(message: Message): boolean {
  return hasCopyableContent(message) || Boolean(
    message.checklist ?? message.game ?? message.live_photo ?? message.rich_message
  );
}
