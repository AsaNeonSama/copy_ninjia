/**
 * Mini App 原生选择器写入群目标（追着删、追着翻）的预备拒绝与导入归类，以及权限、选择器路由的参数校验。
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { Message } from "grammy/types";
import type { MiniAppTranslateLanguage } from "../../packages/types/miniApp/chats";
import type {
  MiniAppPickerResultEvent,
  MiniAppPickerSubjectKind,
  MiniAppPickerTargetList,
} from "../../packages/types/miniApp/identities";
import { botPermissions } from "../helpers/botPermissions";
import {
  installMiniAppTestDiskIOMock,
  miniAppTestBlocklistRows,
  miniAppTestWhitelistRows,
  resetMiniAppTestDiskIOState,
} from "../helpers/miniAppInitData";

installMiniAppTestDiskIOMock();

const { resetChatStateCache } = await import("../../packages/cache/main/chatState");
const { translateConfigReadinessCache } = await import("../../packages/cache/main/configReadiness");
const { resetIdentityStorageCache } = await import("../../packages/cache/main/identityStorage");
const { miniAppAuthSessions } = await import("../../packages/cache/main/miniApp");
const {
  identityById,
  senderUsernameCache,
  userCache,
} = await import("../../packages/cache/main/senderIdentity");
const { BOT_TOKEN, SUPER_ADMIN_USER_ID } = await import("../../packages/config/bot");
const { getChatState, getOrCreateChatState } = await import(
  "../../packages/infra/chatStateStorage"
);
const diskIO = await import("../../packages/infra/diskIO");
const { logger } = await import("../../packages/infra/logger");
const { stopMiniAppServer } = await import("../../packages/mini-app-api-server");
const { issueMiniAppAuthSession } = await import(
  "../../packages/mini-app-api-server/auth/sessionLifecycle"
);
const { prepareMiniAppPicker } = await import(
  "../../packages/mini-app-api-server/picker/prepare"
);
const { handleMiniAppSharedMessage } = await import(
  "../../packages/mini-app-api-server/picker/sharedMessage"
);
const { getManagedChatTargets } = await import(
  "../../packages/mini-app-api-server/view/chats/targets"
);
const { listBlocklistEntries } = await import(
  "../../packages/mini-app-api-server/view/identities/blocklist"
);
const { listWhitelistEntries } = await import(
  "../../packages/mini-app-api-server/view/identities/whitelist"
);
const {
  resolveIdTarget,
  updateCachedIdentity,
} = await import("../../packages/users/senderIdentity");
const {
  createSuperAdminHeaders,
  dispatchMiniAppTestRequest,
} = await import("../helpers/miniAppRequest");
const { bot } = await import("../../packages/infra/telegram/mainClient");

/** 夹具群 ID。 */
const CHAT_ID: number = -1_009_500_001;

const superAdminHeaders: () => Record<string, string> = createSuperAdminHeaders({
  botToken: BOT_TOKEN,
  superAdminUserId: SUPER_ADMIN_USER_ID,
  issueSession: issueMiniAppAuthSession,
  contentType: "application/json",
});

/**
 * 以超级管理员身份发一条 JSON 请求，返回状态码与错误码。
 * @param path 请求路径（含查询串）。
 * @param body 请求体；省略时发 GET。
 * @returns 状态码与响应体里的 `error` 字段。
 */
async function requestError(
  path: string,
  body?: unknown
): Promise<{ readonly status: number; readonly error: unknown }> {
  const response: Response = await dispatchMiniAppTestRequest(
    new Request(`http://127.0.0.1:3000${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: superAdminHeaders(),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  );
  const parsed: { readonly error?: unknown } = (await response.json()) as { readonly error?: unknown };
  return { status: response.status, error: parsed.error };
}

/**
 * 为指定名单预备一个选择器会话。
 * @param targetList 目标名单。
 * @param subjectKind 选择器身份种类。
 * @param options 可选目标群与语言。
 * @returns 会话请求 ID。
 */
async function preparePicker(
  targetList: MiniAppPickerTargetList,
  subjectKind: MiniAppPickerSubjectKind,
  options: { readonly chatId?: number; readonly language?: MiniAppTranslateLanguage } = {}
): Promise<number> {
  const prepared = await prepareMiniAppPicker({
    targetList,
    subjectKind,
    ...options,
    api: { savePreparedKeyboardButton: async () => ({ id: `prep-${targetList}-${subjectKind}` }) },
  });
  if (!prepared.ok) throw new Error(`expected prepared picker, got ${prepared.message}`);
  return prepared.requestId;
}

/**
 * 构造超级管理员私聊里的 `users_shared` 服务消息。
 * @param requestId 选择器会话请求 ID。
 * @param userIds 共享的用户 ID。
 * @returns 服务消息。
 */
function usersShared(requestId: number, userIds: readonly number[]): Message {
  return {
    message_id: 1,
    date: 1_700_000_000,
    chat: { id: SUPER_ADMIN_USER_ID, type: "private", first_name: "Admin" },
    from: { id: SUPER_ADMIN_USER_ID, is_bot: false, first_name: "Admin" },
    users_shared: {
      request_id: requestId,
      users: userIds.map((userId: number) => ({ user_id: userId, first_name: "" })),
    },
  };
}

/**
 * 构造超级管理员私聊里的 `chat_shared` 服务消息。
 * @param requestId 选择器会话请求 ID。
 * @param chatId 共享的会话 ID。
 * @returns 服务消息。
 */
function chatShared(requestId: number, chatId: number): Message {
  return {
    message_id: 2,
    date: 1_700_000_000,
    chat: { id: SUPER_ADMIN_USER_ID, type: "private", first_name: "Admin" },
    from: { id: SUPER_ADMIN_USER_ID, is_bot: false, first_name: "Admin" },
    chat_shared: { request_id: requestId, chat_id: chatId },
  };
}

afterEach(async (): Promise<void> => {
  await stopMiniAppServer();
  resetMiniAppTestDiskIOState();
  resetIdentityStorageCache();
  resetChatStateCache();
  miniAppAuthSessions.clear();
  userCache.clear();
  senderUsernameCache.clear();
  identityById.clear();
  translateConfigReadinessCache.current = { ok: true };
});

describe("Mini App 选择器写入群目标", () => {
  test("预备：追着删缺删消息权限、追着翻能力不可用或功能关闭时拒绝，按钮 ID 为空回 PICKER_PREPARE_FAILED", async () => {
    getOrCreateChatState(CHAT_ID).isInitEnabled = true;
    getOrCreateChatState(CHAT_ID).botPermissions = botPermissions({ canDeleteMessages: false });
    expect(await prepareMiniAppPicker({ targetList: "deleteMessage", subjectKind: "users", chatId: CHAT_ID }))
      .toEqual({ ok: false, message: "DELETE_TARGET_MISSING_BOT_PERMISSION" });

    translateConfigReadinessCache.current = { ok: false, failure: { file: "g-auth.json", reason: "fixture" } };
    expect(await prepareMiniAppPicker({ targetList: "translate", subjectKind: "users", chatId: CHAT_ID }))
      .toEqual({ ok: false, message: "TRANSLATE_CAPABILITY_UNAVAILABLE" });
    translateConfigReadinessCache.current = { ok: true };
    expect(await prepareMiniAppPicker({ targetList: "translate", subjectKind: "users", chatId: CHAT_ID }))
      .toEqual({ ok: false, message: "TRANSLATE_FEATURE_DISABLED" });

    expect(await prepareMiniAppPicker({
      targetList: "whitelist",
      subjectKind: "users",
      api: { savePreparedKeyboardButton: async () => ({ id: "  " }) },
    })).toEqual({ ok: false, message: "PICKER_PREPARE_FAILED" });
  });

  test("导入追着删：新加入、重复与失败分别归类，非法用户 ID 被丢弃，全部失败时透传首个失败码", async () => {
    const state = getOrCreateChatState(CHAT_ID);
    state.isInitEnabled = true;
    state.botPermissions = botPermissions({ canDeleteMessages: true });
    state.deleteMessageTargets = [88_002];

    const requestId: number = await preparePicker("deleteMessage", "users", { chatId: CHAT_ID });
    const event: Readonly<MiniAppPickerResultEvent> | null =
      await handleMiniAppSharedMessage(usersShared(requestId, [88_001, 88_002, SUPER_ADMIN_USER_ID, 0]));
    expect(event).toMatchObject({
      targetList: "deleteMessage",
      addedIds: [88_001],
      duplicateIds: [88_002],
      skippedIds: [88_002, SUPER_ADMIN_USER_ID],
      summary: "PICKER_IMPORT_ADDED",
    });
    expect(getChatState(CHAT_ID).deleteMessageTargets).toEqual([88_002, 88_001]);

    const failedId: number = await preparePicker("deleteMessage", "users", { chatId: CHAT_ID });
    expect((await handleMiniAppSharedMessage(usersShared(failedId, [SUPER_ADMIN_USER_ID])))?.summary)
      .toBe("DELETE_TARGET_SUPER_ADMIN_FORBIDDEN");
  });

  test("导入追着翻：未给语言时按 ja 写入，换语言计为新加入；会话缺目标群时全部跳过", async () => {
    const state = getOrCreateChatState(CHAT_ID);
    state.isInitEnabled = true;
    state.isTranslationEnabled = true;

    const defaultId: number = await preparePicker("translate", "users", { chatId: CHAT_ID });
    expect((await handleMiniAppSharedMessage(usersShared(defaultId, [88_101])))?.addedIds).toEqual([88_101]);
    expect(getChatState(CHAT_ID).translate?.[0]?.language).toBe("ja");

    const sameId: number = await preparePicker("translate", "users", { chatId: CHAT_ID, language: "ja" });
    expect(await handleMiniAppSharedMessage(usersShared(sameId, [88_101]))).toMatchObject({
      addedIds: [],
      duplicateIds: [88_101],
      summary: "PICKER_IMPORT_DUPLICATE",
    });

    const switchId: number = await preparePicker("translate", "users", { chatId: CHAT_ID, language: "en" });
    expect((await handleMiniAppSharedMessage(usersShared(switchId, [88_101])))?.addedIds).toEqual([88_101]);
    expect(getChatState(CHAT_ID).translate?.[0]?.language).toBe("en");

    const orphanId: number = await preparePicker("translate", "users");
    expect(await handleMiniAppSharedMessage(usersShared(orphanId, [88_102]))).toMatchObject({
      addedIds: [],
      skippedIds: [88_102],
      summary: "PICKER_IMPORT_EMPTY",
    });
  });

  test("频道会话收到非负会话 ID 时不导入，回 PICKER_IMPORT_EMPTY；无标题频道以空姓名写入且展示层按 ID 回退", async () => {
    const emptyId: number = await preparePicker("blocklist", "channel");
    expect(await handleMiniAppSharedMessage(chatShared(emptyId, 12_345))).toMatchObject({
      addedIds: [],
      skippedIds: [],
      summary: "PICKER_IMPORT_EMPTY",
    });

    const channelId: number = await preparePicker("blocklist", "channel");
    const targetChannelId: number = -1_009_500_099;
    expect((await handleMiniAppSharedMessage(chatShared(channelId, targetChannelId)))?.addedIds)
      .toEqual([targetChannelId]);
    const storedChannel = JSON.parse(miniAppTestBlocklistRows.get(targetChannelId)!) as {
      readonly meta: { readonly firstName: string; readonly lastName: string; readonly username: string };
    };
    expect(storedChannel.meta).toEqual({ firstName: "", lastName: "", username: "" });
    expect(identityById.has(targetChannelId)).toBeFalse();
    const blockPage = await listBlocklistEntries();
    expect(blockPage.items.find((item) => item.id === targetChannelId)?.displayName)
      .toBe(`频道 ${targetChannelId}`);
  });

  test("选择器缺名不写入占位名：覆盖仅用户名、保留既有真实姓名、完全无资料与后续补全姓名", async () => {
    // 1. 仅用户名：存储与缓存均不生成 "用户 <id>" 占位名，展示层回退为 @username。
    const onlyUsernameId: number = 88_301;
    const req1: number = await preparePicker("whitelist", "users");
    const msg1: Message = {
      message_id: 10,
      date: 1_700_000_000,
      chat: { id: SUPER_ADMIN_USER_ID, type: "private", first_name: "Admin" },
      from: { id: SUPER_ADMIN_USER_ID, is_bot: false, first_name: "Admin" },
      users_shared: {
        request_id: req1,
        users: [{ user_id: onlyUsernameId, username: "only_handle" }],
      },
    };
    expect((await handleMiniAppSharedMessage(msg1))?.addedIds).toEqual([onlyUsernameId]);
    expect(JSON.parse(miniAppTestWhitelistRows.get(onlyUsernameId)!)).toMatchObject({
      meta: { firstName: "", lastName: "", username: "only_handle" },
    });
    expect(resolveIdTarget(onlyUsernameId)).toEqual({
      id: onlyUsernameId,
      username: "only_handle",
      first_name: undefined,
      last_name: undefined,
    });
    const page1 = await listWhitelistEntries();
    expect(page1.items.find((item) => item.id === onlyUsernameId)).toMatchObject({
      displayName: "@only_handle",
      username: "only_handle",
    });

    // 2. 已有真实姓名（用户与频道）：选择器仅返回用户名且缺名时保留 Bot 缓存真实姓名，不得冲掉或回退占位名。
    const knownUserId: number = 88_302;
    updateCachedIdentity({
      id: knownUserId,
      username: "alice_old",
      first_name: "Alice",
      last_name: "Wonder",
    });
    const req2: number = await preparePicker("whitelist", "users");
    const msg2: Message = {
      message_id: 11,
      date: 1_700_000_000,
      chat: { id: SUPER_ADMIN_USER_ID, type: "private", first_name: "Admin" },
      from: { id: SUPER_ADMIN_USER_ID, is_bot: false, first_name: "Admin" },
      users_shared: {
        request_id: req2,
        users: [{ user_id: knownUserId, first_name: "  ", username: "alice_new" }],
      },
    };
    expect((await handleMiniAppSharedMessage(msg2))?.addedIds).toEqual([knownUserId]);
    expect(resolveIdTarget(knownUserId)).toEqual({
      id: knownUserId,
      username: "alice_new",
      first_name: "Alice",
      last_name: "Wonder",
    });
    expect(JSON.parse(miniAppTestWhitelistRows.get(knownUserId)!)).toMatchObject({
      meta: { firstName: "Alice", lastName: "Wonder", username: "alice_new" },
    });

    const knownChannelId: number = -1_009_500_302;
    updateCachedIdentity({
      id: knownChannelId,
      username: "chan_old",
      title: "Real Channel",
      isChannel: true,
    });
    const req2c: number = await preparePicker("blocklist", "channel");
    const msg2c: Message = {
      message_id: 12,
      date: 1_700_000_000,
      chat: { id: SUPER_ADMIN_USER_ID, type: "private", first_name: "Admin" },
      from: { id: SUPER_ADMIN_USER_ID, is_bot: false, first_name: "Admin" },
      chat_shared: {
        request_id: req2c,
        chat_id: knownChannelId,
        title: "",
        username: "chan_new",
      },
    };
    expect((await handleMiniAppSharedMessage(msg2c))?.addedIds).toEqual([knownChannelId]);
    expect(resolveIdTarget(knownChannelId)).toEqual({
      id: knownChannelId,
      username: "chan_new",
      title: "Real Channel",
      isChannel: true,
    });
    expect(JSON.parse(miniAppTestBlocklistRows.get(knownChannelId)!)).toMatchObject({
      meta: { firstName: "Real Channel", lastName: "", username: "chan_new" },
    });

    // 3. 完全无资料（用户）：不污染缓存、落库为空串，展示层按 ID 回退。
    const bareUserId: number = 88_303;
    const req3: number = await preparePicker("whitelist", "users");
    expect((await handleMiniAppSharedMessage(usersShared(req3, [bareUserId])))?.addedIds)
      .toEqual([bareUserId]);
    expect(JSON.parse(miniAppTestWhitelistRows.get(bareUserId)!)).toMatchObject({
      meta: { firstName: "", lastName: "", username: "" },
    });
    expect(identityById.has(bareUserId)).toBeFalse();
    const page3 = await listWhitelistEntries();
    expect(page3.items.find((item) => item.id === bareUserId)?.displayName)
      .toBe(`用户 ${bareUserId}`);

    // 4. 随后补全真实姓名：展示层立即切换为真实姓名，全过程在名单与缓存中无占位名。
    const req4: number = await preparePicker("whitelist", "users");
    const msg4: Message = {
      message_id: 13,
      date: 1_700_000_000,
      chat: { id: SUPER_ADMIN_USER_ID, type: "private", first_name: "Admin" },
      from: { id: SUPER_ADMIN_USER_ID, is_bot: false, first_name: "Admin" },
      users_shared: {
        request_id: req4,
        users: [{ user_id: onlyUsernameId, first_name: "Real", last_name: "Name", username: "only_handle" }],
      },
    };
    expect((await handleMiniAppSharedMessage(msg4))?.duplicateIds).toEqual([onlyUsernameId]);
    expect(resolveIdTarget(onlyUsernameId)).toEqual({
      id: onlyUsernameId,
      username: "only_handle",
      first_name: "Real",
      last_name: "Name",
    });
    const page4 = await listWhitelistEntries();
    expect(page4.items.find((item) => item.id === onlyUsernameId)?.displayName)
      .toBe("Real Name");

    // 群目标导入同样保留既有真实姓名且不在缓存写入占位名。
    const chatState = getOrCreateChatState(CHAT_ID);
    chatState.isInitEnabled = true;
    chatState.botPermissions = botPermissions({ canDeleteMessages: true });
    const req5: number = await preparePicker("deleteMessage", "users", { chatId: CHAT_ID });
    const msg5: Message = {
      message_id: 14,
      date: 1_700_000_000,
      chat: { id: SUPER_ADMIN_USER_ID, type: "private", first_name: "Admin" },
      from: { id: SUPER_ADMIN_USER_ID, is_bot: false, first_name: "Admin" },
      users_shared: {
        request_id: req5,
        users: [{ user_id: knownUserId, first_name: "", username: "alice_new" }],
      },
    };
    expect((await handleMiniAppSharedMessage(msg5))?.addedIds).toEqual([knownUserId]);
    const targetsView = getManagedChatTargets(CHAT_ID);
    expect(targetsView?.deleteMessageTargets.find((item) => item.id === knownUserId)?.displayName)
      .toBe("Alice Wonder");
  });

  test("导入单条候选时底层抛错被逐项捕获、记录错误日志并透传对应失败码", async () => {
    const loggerErrorSpy = spyOn(logger, "error").mockImplementation((): void => {});
    const flushSpy = spyOn(diskIO, "flushDiskIODomain");
    const cacheSetSpy = spyOn(userCache, "set");
    try {
      // 1. deleteMessage 持久化抛错：该项计入 skippedIds 并回 PICKER_IMPORT_EMPTY，后续项仍继续导入。
      const state = getOrCreateChatState(CHAT_ID);
      state.isInitEnabled = true;
      state.botPermissions = botPermissions({ canDeleteMessages: true });
      flushSpy.mockRejectedValueOnce(new Error("chat state persist boom"));
      const deleteReqId: number = await preparePicker("deleteMessage", "users", { chatId: CHAT_ID });
      const deleteEvent = await handleMiniAppSharedMessage(usersShared(deleteReqId, [88_401]));
      expect(deleteEvent).toMatchObject({
        addedIds: [],
        skippedIds: [88_401],
        summary: "PICKER_IMPORT_EMPTY",
      });
      expect(loggerErrorSpy).toHaveBeenCalled();

      // 2. whitelist 与 blocklist 候选缓存写入抛错：按表透传 WHITELIST_PERSIST_FAILED / BLOCKLIST_PERSIST_FAILED。
      loggerErrorSpy.mockClear();
      cacheSetSpy.mockImplementationOnce((): never => {
        throw new Error("whitelist cache boom");
      });
      const wlReqId: number = await preparePicker("whitelist", "users");
      const wlMsg: Message = {
        message_id: 21,
        date: 1_700_000_000,
        chat: { id: SUPER_ADMIN_USER_ID, type: "private", first_name: "Admin" },
        from: { id: SUPER_ADMIN_USER_ID, is_bot: false, first_name: "Admin" },
        users_shared: {
          request_id: wlReqId,
          users: [{ user_id: 88_402, username: "wl_boom" }],
        },
      };
      expect(await handleMiniAppSharedMessage(wlMsg)).toMatchObject({
        addedIds: [],
        skippedIds: [88_402],
        summary: "WHITELIST_PERSIST_FAILED",
      });

      cacheSetSpy.mockImplementationOnce((): never => {
        throw new Error("blocklist cache boom");
      });
      const blReqId: number = await preparePicker("blocklist", "channel");
      const blMsg: Message = {
        message_id: 22,
        date: 1_700_000_000,
        chat: { id: SUPER_ADMIN_USER_ID, type: "private", first_name: "Admin" },
        from: { id: SUPER_ADMIN_USER_ID, is_bot: false, first_name: "Admin" },
        chat_shared: {
          request_id: blReqId,
          chat_id: -1_009_500_402,
          username: "bl_boom",
        },
      };
      expect(await handleMiniAppSharedMessage(blMsg)).toMatchObject({
        addedIds: [],
        skippedIds: [-1_009_500_402],
        summary: "BLOCKLIST_PERSIST_FAILED",
      });
      expect(loggerErrorSpy).toHaveBeenCalledTimes(2);
    } finally {
      cacheSetSpy.mockRestore();
      flushSpy.mockRestore();
      loggerErrorSpy.mockRestore();
    }
  });

  test("未接管群预备追着删与追着翻都返回 CHAT_NOT_INITIALIZED，且不查机器人权限", async () => {
    const getChatMemberSpy = spyOn(bot.api, "getChatMember");
    try {
      const uninitializedChatId: number = CHAT_ID - 1;
      getOrCreateChatState(uninitializedChatId).isInitEnabled = false;
      expect(await prepareMiniAppPicker({
        targetList: "deleteMessage",
        subjectKind: "users",
        chatId: uninitializedChatId,
      })).toEqual({ ok: false, message: "CHAT_NOT_INITIALIZED" });
      expect(getChatMemberSpy).not.toHaveBeenCalled();

      // 即便缓存了管理员权限与开启追着翻，只要未接管同样在进入分支前拒绝。
      const preseeded = getOrCreateChatState(CHAT_ID);
      preseeded.isInitEnabled = false;
      preseeded.botPermissions = botPermissions({ canDeleteMessages: true });
      preseeded.isTranslationEnabled = true;
      expect(await prepareMiniAppPicker({
        targetList: "deleteMessage",
        subjectKind: "users",
        chatId: CHAT_ID,
      })).toEqual({ ok: false, message: "CHAT_NOT_INITIALIZED" });
      expect(await prepareMiniAppPicker({
        targetList: "translate",
        subjectKind: "users",
        chatId: CHAT_ID,
      })).toEqual({ ok: false, message: "CHAT_NOT_INITIALIZED" });
      expect(getChatMemberSpy).not.toHaveBeenCalled();
    } finally {
      getChatMemberSpy.mockRestore();
    }
  });
});

describe("Mini App 权限与选择器路由参数校验", () => {
  test("POST /api/identities/permission 拒绝非法 ID、未知权限键与非布尔值", async () => {
    for (const body of [{ id: 0, key: "isCanMute", value: true }, { key: "isCanMute", value: true }, { id: 1.5 }]) {
      expect(await requestError("/api/identities/permission", body))
        .toEqual({ status: 400, error: "INVALID_IDENTITY_ID" });
    }
    for (const body of [
      { id: 88_201, key: "notAPermission", value: true },
      { id: 88_201, key: 1, value: true },
      { id: 88_201, key: "isCanMute", value: "true" },
    ]) {
      expect(await requestError("/api/identities/permission", body))
        .toEqual({ status: 400, error: "INVALID_PERMISSION_PARAMS" });
    }
  });

  test("POST /api/picker/prepare 拒绝未知名单或身份种类、群目标缺合法群 ID 与非法翻译语言", async () => {
    for (const body of [
      { targetList: "unknown", subjectKind: "users" },
      { targetList: "whitelist", subjectKind: "bots" },
      { targetList: "deleteMessage", subjectKind: "users" },
      { targetList: "deleteMessage", subjectKind: "users", chatId: 12_345 },
      { targetList: "translate", subjectKind: "users", chatId: 1.5 },
      { targetList: "translate", subjectKind: "users", chatId: CHAT_ID, language: "xx" },
      { targetList: "translate", subjectKind: "users", chatId: CHAT_ID, language: 1 },
    ]) {
      expect(await requestError("/api/picker/prepare", body))
        .toEqual({ status: 400, error: "INVALID_PICKER_PARAMS" });
    }
  });

  test("GET /api/picker/result 拒绝缺失或非正的 requestId", async () => {
    for (const query of ["", "?requestId=0", "?requestId=-3", "?requestId=abc"]) {
      expect(await requestError(`/api/picker/result${query}`))
        .toEqual({ status: 400, error: "INVALID_PICKER_REQUEST_ID" });
    }
  });
});
