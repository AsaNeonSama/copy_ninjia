/**
 * `packages/antiRaid/adCandidate.ts` 媒体候选提取与发送者所有权边界测试：
 * 覆盖普通图片、无图注纯图、图片文件与超限缩略图回退、静态/动态/视频/散装贴纸、
 * 禁止从 `reply_to_message` / `quote` 提取媒体、自身 inline 结果忽略媒体以及固定字段顺序。
 */

import { beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { Chat, Message } from "grammy/types";
import { MEDIA_MAX_DOWNLOAD_BYTES } from "../../packages/consts/aiChat/media";
import { TEMPORARY_AD_BYPASS_DAILY_MESSAGE_THRESHOLD } from "../../packages/consts/temporaryAdBypass";
import { DEFAULT_WHITELIST_PERMISSIONS } from "../../packages/consts/whitelist";
import type { AdCandidateMessage } from "../../packages/types/antiRaid/adDetect";
import { identityFieldView } from "../helpers/identityCacheView";
import type { IdentityFieldView } from "../helpers/identityCacheView";

const whitelistField: IdentityFieldView<"whitelist"> = identityFieldView("whitelist");
const blocklistField: IdentityFieldView<"blocklist"> = identityFieldView("blocklist");
const temporaryAdBypassField: IdentityFieldView<"temporaryAdBypass"> = identityFieldView("temporaryAdBypass");
const activeVerificationSnapshots = new Map<string, unknown>();

mock.module("../../packages/cache/main/antiRaid/verificationMirror", () => ({
  activeVerificationSnapshots,
  isActiveVerificationUser: (chatId: number, userId: number): boolean =>
    activeVerificationSnapshots.has(`${chatId}:${userId}`),
}));

const { adDetectionSenderId, buildAdCandidate, buildJoinAdCandidate } =
  await import("../../packages/antiRaid/adCandidate");
const { identityPolicyCache } = await import("../../packages/cache/main/identityStorage");
const { inlineResultSources } = await import("../../packages/cache/main/inlineResultSources");
const { SUPER_ADMIN_USER_ID } = await import("../../packages/config/bot");
const { recordInlineResultSources } = await import("../../packages/infra/inlineResultSources");
const { visibleSenderChat } = await import("../../packages/users/visibleSender");

const BOT_ID: number = 999;
const OBSERVED_AT_MS: number = Date.parse("2026-04-01T00:00:00Z");

const EMPTY_META = { firstName: "", lastName: "", username: "" } as const;

/** 写入一条在 OBSERVED_AT_MS 仍处于有效期的临时广告免检缓存记录。 */
function seedActiveTemporaryBypass(id: number): void {
  whitelistField.set(id, null);
  blocklistField.set(id, null);
  temporaryAdBypassField.set(id, {
    adBypass: true,
    adBypassGrantedAt: OBSERVED_AT_MS,
    qualifiedDays: 1,
    sendCount: TEMPORARY_AD_BYPASS_DAILY_MESSAGE_THRESHOLD + 1,
    countedAt: OBSERVED_AT_MS,
    qualifiedAt: OBSERVED_AT_MS,
  });
}

/** 写入一条黑名单缓存记录。 */
function seedBlocked(id: number): void {
  whitelistField.set(id, null);
  blocklistField.set(id, {
    blockedAt: "2026/04/01 00:00:00",
    meta: EMPTY_META,
  });
  temporaryAdBypassField.set(id, null);
}

const EXPECTED_CANDIDATE_KEYS: readonly string[] = [
  "type",
  "chatId",
  "senderId",
  "messageId",
  "observedAt",
  "text",
  "firstName",
  "lastName",
  "username",
  "isChannel",
  "isForwarded",
  "blocked",
  "justJoined",
  "linkUrls",
  "stickerSetName",
  "stickerFileId",
  "stickerFileUniqueId",
  "imageFileId",
  "imageFileUniqueId",
  "customEmojiIds",
  "sampleQuote",
  "sampleReplyTo",
];

function createMessage(overrides: Partial<Message> = {}): Message {
  return {
    message_id: 42,
    date: 0,
    chat: { id: -1001, type: "supergroup", title: "测试群" },
    from: { id: 7, is_bot: false, first_name: "Sender", last_name: "", username: "sender" },
    ...overrides,
  } as Message;
}

function buildFromMessage(message: Message): AdCandidateMessage | undefined {
  const senderChat: Chat | undefined = visibleSenderChat(message);
  const senderId: number | undefined = adDetectionSenderId(message, BOT_ID, senderChat);
  if (senderId === undefined) return undefined;
  return buildAdCandidate({
    message,
    botId: BOT_ID,
    now: OBSERVED_AT_MS,
    senderId,
    senderChat,
  });
}

beforeEach((): void => {
  activeVerificationSnapshots.clear();
  inlineResultSources.clear();
  whitelistField.clear();
  blocklistField.clear();
  temporaryAdBypassField.clear();
  for (const id of [7, 8, -300]) {
    whitelistField.set(id, null);
    blocklistField.set(id, null);
    temporaryAdBypassField.set(id, null);
  }
  whitelistField.set(100, {
    permissions: DEFAULT_WHITELIST_PERMISSIONS,
    meta: EMPTY_META,
  });
  blocklistField.set(100, null);
  temporaryAdBypassField.set(100, null);
  whitelistField.set(101, {
    permissions: { ...DEFAULT_WHITELIST_PERMISSIONS, isCanBypassAdDetection: false },
    meta: EMPTY_META,
  });
  blocklistField.set(101, null);
  temporaryAdBypassField.set(101, null);
});

describe("buildAdCandidate 媒体提取与固定 shape", () => {
  test("纯图片消息（无图注、无正文）保留候选并按上限选档填入 imageFileId 与固定键顺序", () => {
    const candidate: AdCandidateMessage | undefined = buildFromMessage(createMessage({
      photo: [
        { file_id: "photo-small", file_unique_id: "pu-small", width: 90, height: 90, file_size: 2_000 },
        { file_id: "photo-fit", file_unique_id: "pu-fit", width: 800, height: 600, file_size: 120_000 },
        {
          file_id: "photo-huge",
          file_unique_id: "pu-huge",
          width: 4000,
          height: 3000,
          file_size: MEDIA_MAX_DOWNLOAD_BYTES + 1,
        },
      ],
    }));

    expect(candidate).toBeDefined();
    expect(Object.keys(candidate!)).toEqual([...EXPECTED_CANDIDATE_KEYS]);
    expect(candidate?.text).toBe("");
    expect(candidate?.imageFileId).toBe("photo-fit");
    expect(candidate?.imageFileUniqueId).toBe("pu-fit");
    expect(candidate?.stickerSetName).toBeUndefined();
    expect(candidate?.stickerFileId).toBeUndefined();
    expect(candidate?.stickerFileUniqueId).toBeUndefined();
  });

  test("图片文件消息（含图注与无图注）按白名单提取并在原文件超限时回退缩略图", () => {
    const pngDoc: AdCandidateMessage | undefined = buildFromMessage(createMessage({
      document: {
        file_id: "doc-png",
        file_unique_id: "du-png",
        mime_type: "image/png",
        file_size: 50_000,
      },
    }));
    expect(pngDoc?.text).toBe("");
    expect(pngDoc?.imageFileId).toBe("doc-png");
    expect(pngDoc?.imageFileUniqueId).toBe("du-png");

    const oversizedDoc: AdCandidateMessage | undefined = buildFromMessage(createMessage({
      caption: "海报图",
      document: {
        file_id: "doc-big",
        file_unique_id: "du-big",
        mime_type: "image/webp",
        file_size: MEDIA_MAX_DOWNLOAD_BYTES + 10,
        thumbnail: {
          file_id: "doc-thumb",
          file_unique_id: "du-thumb",
          width: 320,
          height: 320,
          file_size: 10_000,
        },
      },
    }));
    expect(oversizedDoc?.text).toBe("海报图");
    expect(oversizedDoc?.imageFileId).toBe("doc-thumb");
    expect(oversizedDoc?.imageFileUniqueId).toBe("du-big");

    // 非图片 MIME 且无正文/图注不构成候选。
    const pdfDoc: AdCandidateMessage | undefined = buildFromMessage(createMessage({
      document: {
        file_id: "doc-pdf",
        file_unique_id: "du-pdf",
        mime_type: "application/pdf",
        file_size: 10_000,
      },
    }));
    expect(pdfDoc).toBeUndefined();
  });

  test("静态、散装及带缩略图的动态/视频贴纸均填入 stickerFileId 并保留候选", () => {
    // 静态贴纸（含 set_name）。
    const staticPackSticker: AdCandidateMessage | undefined = buildFromMessage(createMessage({
      sticker: {
        file_id: "st-static",
        file_unique_id: "su-static",
        type: "regular",
        width: 512,
        height: 512,
        is_animated: false,
        is_video: false,
        set_name: "AdStickerPack",
      },
    }));
    expect(staticPackSticker?.stickerSetName).toBe("AdStickerPack");
    expect(staticPackSticker?.stickerFileId).toBe("st-static");
    expect(staticPackSticker?.stickerFileUniqueId).toBe("su-static");

    // 散装静态贴纸（无 set_name、无正文）：仍保留候选以供视觉检测。
    const looseSticker: AdCandidateMessage | undefined = buildFromMessage(createMessage({
      sticker: {
        file_id: "st-loose",
        file_unique_id: "su-loose",
        type: "regular",
        width: 512,
        height: 512,
        is_animated: false,
        is_video: false,
      },
    }));
    expect(looseSticker?.text).toBe("");
    expect(looseSticker?.stickerSetName).toBeUndefined();
    expect(looseSticker?.stickerFileId).toBe("st-loose");
    expect(looseSticker?.stickerFileUniqueId).toBe("su-loose");

    // 动态与视频贴纸取缩略图 file_id，并保留贴纸自身 file_unique_id。
    const animatedSticker: AdCandidateMessage | undefined = buildFromMessage(createMessage({
      sticker: {
        file_id: "st-anim",
        file_unique_id: "su-anim",
        type: "regular",
        width: 512,
        height: 512,
        is_animated: true,
        is_video: false,
        thumbnail: {
          file_id: "st-anim-thumb",
          file_unique_id: "su-anim-thumb",
          width: 128,
          height: 128,
        },
      },
    }));
    expect(animatedSticker?.stickerFileId).toBe("st-anim-thumb");
    expect(animatedSticker?.stickerFileUniqueId).toBe("su-anim");

    const videoSticker: AdCandidateMessage | undefined = buildFromMessage(createMessage({
      sticker: {
        file_id: "st-vid",
        file_unique_id: "su-vid",
        type: "regular",
        width: 512,
        height: 512,
        is_animated: false,
        is_video: true,
        set_name: "VideoAdPack",
        thumbnail: {
          file_id: "st-vid-thumb",
          file_unique_id: "su-vid-thumb",
          width: 128,
          height: 128,
        },
      },
    }));
    expect(videoSticker?.stickerSetName).toBe("VideoAdPack");
    expect(videoSticker?.stickerFileId).toBe("st-vid-thumb");
    expect(videoSticker?.stickerFileUniqueId).toBe("su-vid");

    // 无缩略图的动态贴纸：有 set_name 时仍保留候选走黑名单快路径；无 set_name 时丢弃。
    const noThumbWithPack: AdCandidateMessage | undefined = buildFromMessage(createMessage({
      sticker: {
        file_id: "st-nothumb-pack",
        file_unique_id: "su-nothumb-pack",
        type: "regular",
        width: 512,
        height: 512,
        is_animated: true,
        is_video: false,
        set_name: "OnlyPackName",
      },
    }));
    expect(noThumbWithPack?.stickerSetName).toBe("OnlyPackName");
    expect(noThumbWithPack?.stickerFileId).toBeUndefined();
    expect(noThumbWithPack?.stickerFileUniqueId).toBeUndefined();

    const noThumbLoose: AdCandidateMessage | undefined = buildFromMessage(createMessage({
      sticker: {
        file_id: "st-nothumb-loose",
        file_unique_id: "su-nothumb-loose",
        type: "regular",
        width: 512,
        height: 512,
        is_animated: true,
        is_video: false,
      },
    }));
    expect(noThumbLoose).toBeUndefined();
  });

  test("绝不从 reply_to_message 或 quote 提取图片、贴纸或贴纸包名", () => {
    const repliedPhotoMsg: NonNullable<Message["reply_to_message"]> = {
      message_id: 9,
      date: 0,
      chat: { id: -1001, type: "supergroup", title: "测试群" },
      from: { id: 8, is_bot: false, first_name: "Other" },
      reply_to_message: undefined,
      photo: [{ file_id: "replied-photo", file_unique_id: "rpu-1", width: 800, height: 600 }],
      sticker: {
        file_id: "replied-sticker",
        file_unique_id: "rsu-1",
        type: "regular",
        width: 512,
        height: 512,
        is_animated: false,
        is_video: false,
        set_name: "RepliedStickerPack",
      },
      document: {
        file_id: "replied-doc",
        file_unique_id: "rdu-1",
        mime_type: "image/jpeg",
      },
    };

    // 被回复消息仅有媒体、无正文，且当前消息无自身内容时直接忽略。
    expect(buildFromMessage(createMessage({
      reply_to_message: repliedPhotoMsg,
    }))).toBeUndefined();

    // 当前消息带正文与引用片段，只保留文本/引用，不携带被回复消息的任何媒体字段。
    const withReplyText: AdCandidateMessage | undefined = buildFromMessage(createMessage({
      text: "这是什么图",
      quote: { text: "引用的一段话", position: 0, is_manual: true },
      reply_to_message: {
        ...repliedPhotoMsg,
        caption: "被回复图的说明",
      },
    }));
    expect(withReplyText).toBeDefined();
    expect(withReplyText?.text).toBe("这是什么图");
    expect(withReplyText?.sampleQuote).toBe("引用的一段话");
    expect(withReplyText?.sampleReplyTo).toBe("被回复图的说明");
    expect(withReplyText?.imageFileId).toBeUndefined();
    expect(withReplyText?.imageFileUniqueId).toBeUndefined();
    expect(withReplyText?.stickerSetName).toBeUndefined();
    expect(withReplyText?.stickerFileId).toBeUndefined();
    expect(withReplyText?.stickerFileUniqueId).toBeUndefined();
  });

  test("本机器人自己的 inline 结果仅送检登记源文本，不提取媒体字段", () => {
    recordInlineResultSources(7, "用户输入源文本", [{
      type: "article",
      id: "inline-1",
      title: "标题",
      input_message_content: { message_text: "渲染后的输出" },
    }]);
    const candidate: AdCandidateMessage | undefined = buildFromMessage(createMessage({
      via_bot: { id: BOT_ID, is_bot: true, first_name: "Bot" },
      text: "渲染后的输出",
      photo: [{ file_id: "self-inline-photo", file_unique_id: "sip-1", width: 512, height: 512 }],
      sticker: {
        file_id: "self-inline-sticker",
        file_unique_id: "sis-1",
        type: "regular",
        width: 512,
        height: 512,
        is_animated: false,
        is_video: false,
        set_name: "InlinePack",
      },
    }));
    expect(candidate?.text).toBe("用户输入源文本");
    expect(candidate?.imageFileId).toBeUndefined();
    expect(candidate?.imageFileUniqueId).toBeUndefined();
    expect(candidate?.stickerSetName).toBeUndefined();
    expect(candidate?.stickerFileId).toBeUndefined();
    expect(candidate?.stickerFileUniqueId).toBeUndefined();
  });

  test("永久白名单成员即使关闭 isCanBypassAdDetection 也不构建任何广告候选", () => {
    expect(buildFromMessage(createMessage({
      from: { id: 101, is_bot: false, first_name: "WhitelistMember" },
      text: "加我微信",
    }))).toBeUndefined();
    expect(buildFromMessage(createMessage({
      from: { id: 101, is_bot: false, first_name: "WhitelistMember" },
      photo: [{ file_id: "photo-1", file_unique_id: "pu-1", width: 800, height: 600 }],
    }))).toBeUndefined();
  });

  test("sourceWhitelistStatus 单次 LRU 读取处理超管、白名单、临时免检、冷缺失与部分加载条目", () => {
    seedActiveTemporaryBypass(205);
    // 仅加载了 whitelist: null、其余字段未加载的部分条目 -> 必须按未知（undefined）处理，防冷缺失误判。
    identityPolicyCache.set(206, {
      whitelist: null,
      blocklist: undefined,
      temporaryAdBypass: undefined,
    });
    // 过期的临时免检（距今超过保留期且三项已加载）-> 按非白名单（false）处理。
    const expiredAt: number = OBSERVED_AT_MS - 10 * 24 * 60 * 60 * 1_000;
    identityPolicyCache.set(207, {
      whitelist: null,
      blocklist: null,
      temporaryAdBypass: {
        adBypass: true,
        adBypassGrantedAt: expiredAt,
        qualifiedDays: 1,
        sendCount: TEMPORARY_AD_BYPASS_DAILY_MESSAGE_THRESHOLD + 1,
        countedAt: expiredAt,
        qualifiedAt: expiredAt,
      },
    });

    const getSpy: ReturnType<typeof spyOn> = spyOn(identityPolicyCache, "get");
    try {
      // 1. 转发非白名单已缓存来源（id=8）：senderId 1 次 + sourceId 1 次，共 2 次 LRU 读取。
      getSpy.mockClear();
      const forwardedUntrusted = buildFromMessage(createMessage({
        text: "转发广告",
        forward_origin: {
          type: "user",
          date: 1,
          sender_user: { id: 8, is_bot: false, first_name: "Untrusted" },
        },
      }));
      expect(forwardedUntrusted?.isForwarded).toBeTrue();
      expect(getSpy.mock.calls.filter((call: readonly unknown[]): boolean => call[0] === 8)).toHaveLength(1);

      // 2. 转发超级管理员来源：来源判定零 LRU 读取并整条跳过。
      getSpy.mockClear();
      expect(buildFromMessage(createMessage({
        text: "转发超管",
        forward_origin: {
          type: "user",
          date: 1,
          sender_user: { id: SUPER_ADMIN_USER_ID, is_bot: false, first_name: "Super" },
        },
      }))).toBeUndefined();
      expect(getSpy.mock.calls.filter((call: readonly unknown[]): boolean => call[0] === SUPER_ADMIN_USER_ID)).toHaveLength(0);

      // 3. 转发临时免检有效来源（id=205）：单次 LRU 读取并跳过。
      getSpy.mockClear();
      expect(buildFromMessage(createMessage({
        text: "转发临时免检",
        forward_origin: {
          type: "user",
          date: 1,
          sender_user: { id: 205, is_bot: false, first_name: "Temp" },
        },
      }))).toBeUndefined();
      expect(getSpy.mock.calls.filter((call: readonly unknown[]): boolean => call[0] === 205)).toHaveLength(1);

      // 4. 转发仅部分加载条目（id=206）与冷缺失条目（id=404）：按未知（undefined）跳过。
      expect(buildFromMessage(createMessage({
        text: "转发部分缓存",
        forward_origin: {
          type: "user",
          date: 1,
          sender_user: { id: 206, is_bot: false, first_name: "Partial" },
        },
      }))).toBeUndefined();
      expect(buildFromMessage(createMessage({
        text: "转发冷缺失",
        forward_origin: {
          type: "user",
          date: 1,
          sender_user: { id: 404, is_bot: false, first_name: "Cold" },
        },
      }))).toBeUndefined();

      // 5. 转发临时免检已过期且三项已加载来源（id=207）：按非白名单保留候选。
      expect(buildFromMessage(createMessage({
        text: "转发过期临时免检",
        forward_origin: {
          type: "user",
          date: 1,
          sender_user: { id: 207, is_bot: false, first_name: "ExpiredTemp" },
        },
      }))?.isForwarded).toBeTrue();
    } finally {
      getSpy.mockRestore();
    }
  });
});

describe("buildJoinAdCandidate 直测", () => {
  const GROUP_CHAT: Chat = { id: -1001, type: "supergroup", title: "测试群" } as Chat;

  test("支持仅 last_name、保留原始名称字段并附带可选 announcementMessageId", () => {
    const candidate = buildJoinAdCandidate({
      chat: GROUP_CHAT,
      user: { id: 7, is_bot: false, first_name: "   ", last_name: "高价收U", username: "onlylast" },
      botId: BOT_ID,
      now: OBSERVED_AT_MS,
      announcementMessageId: 88,
    });
    expect(candidate).toEqual({
      type: "adJoinCandidate",
      chatId: -1001,
      senderId: 7,
      observedAt: OBSERVED_AT_MS,
      firstName: "   ",
      lastName: "高价收U",
      username: "onlylast",
      announcementMessageId: 88,
    });

    // 传入 null 表示调用方已查 LRU 且冷缺失：零次二次查表仍产出候选。
    const getSpy: ReturnType<typeof spyOn> = spyOn(identityPolicyCache, "get");
    try {
      const coldCandidate = buildJoinAdCandidate(
        {
          chat: GROUP_CHAT,
          user: { id: 901, is_bot: false, first_name: "高价收U" },
          botId: BOT_ID,
          now: OBSERVED_AT_MS,
        },
        null
      );
      expect(coldCandidate?.senderId).toBe(901);
      expect(getSpy).not.toHaveBeenCalled();
    } finally {
      getSpy.mockRestore();
    }
  });

  test("跳过私聊、本机器人、超级管理员、已确证管理员、临时免检、永久白名单、已拉黑与空白显示名", () => {
    seedActiveTemporaryBypass(200);
    seedBlocked(201);

    expect(buildJoinAdCandidate({
      chat: { id: 7, type: "private", first_name: "Private" } as Chat,
      user: { id: 7, is_bot: false, first_name: "高价收U" },
      botId: BOT_ID,
      now: OBSERVED_AT_MS,
    })).toBeUndefined();

    expect(buildJoinAdCandidate({
      chat: GROUP_CHAT,
      user: { id: BOT_ID, is_bot: true, first_name: "SelfBot" },
      botId: BOT_ID,
      now: OBSERVED_AT_MS,
    })).toBeUndefined();

    expect(buildJoinAdCandidate({
      chat: GROUP_CHAT,
      user: { id: SUPER_ADMIN_USER_ID, is_bot: false, first_name: "SuperAdmin" },
      botId: BOT_ID,
      now: OBSERVED_AT_MS,
    })).toBeUndefined();

    expect(buildJoinAdCandidate({
      chat: GROUP_CHAT,
      user: { id: 7, is_bot: false, first_name: "AdminUser" },
      botId: BOT_ID,
      now: OBSERVED_AT_MS,
      isExemptAdmin: true,
    })).toBeUndefined();

    expect(buildJoinAdCandidate({
      chat: GROUP_CHAT,
      user: { id: 200, is_bot: false, first_name: "TempBypass" },
      botId: BOT_ID,
      now: OBSERVED_AT_MS,
    })).toBeUndefined();

    expect(buildJoinAdCandidate({
      chat: GROUP_CHAT,
      user: { id: 100, is_bot: false, first_name: "Whitelisted" },
      botId: BOT_ID,
      now: OBSERVED_AT_MS,
    })).toBeUndefined();

    expect(buildJoinAdCandidate({
      chat: GROUP_CHAT,
      user: { id: 201, is_bot: false, first_name: "Blocked" },
      botId: BOT_ID,
      now: OBSERVED_AT_MS,
    })).toBeUndefined();

    expect(buildJoinAdCandidate({
      chat: GROUP_CHAT,
      user: { id: 7, is_bot: false, first_name: " \t ", last_name: "\n", username: "ad_username" },
      botId: BOT_ID,
      now: OBSERVED_AT_MS,
    })).toBeUndefined();
  });
});
