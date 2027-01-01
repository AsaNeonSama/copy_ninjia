/**
 * 主线程按 `(chatId, userId)` 的成员移出（纯踢人）、封禁与显式解封出站协调、
 * `classifyChatMemberBanStatus` 原始状态区分、429 队列与探针立即取消、
 * 网络在途顺序保证、不确定结局复查补偿与零内存残留验证。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { Api } from "grammy";
import type { RawApi, Transformer } from "grammy";
import {
  memberBanIntentsByRemovalId,
  memberModerationStates,
  telegramOutboundGateState,
} from "../../packages/cache/main/telegram";
import { classifyChatMemberBanStatus } from "../../packages/infra/telegram/actions/membership";
import {
  banChatMemberWithOutcome,
  kickChatMemberWithOutcome,
  unbanChatMemberIfBanned,
} from "../../packages/infra/telegram/actions/moderation";
import { TelegramRetryPreconditionChangedError } from "../../packages/infra/telegram/errors";
import {
  acquireMemberBanIntent,
  clearAllMemberBanIntents,
  releaseMemberBanIntentByRemovalId,
  releaseMemberBanIntentsForChat,
  shouldSuppressPureKick,
} from "../../packages/infra/telegram/memberModerationCoordinator";
import { telegramOutboundGate } from "../../packages/infra/telegram/outboundGate";
import type { TelegramApi } from "../../packages/types/telegramWorker";
import { resetTelegramOutboundGateState } from "../helpers/telegramOutboundGate";
import { waitUntil } from "../helpers/waitUntil";

type PreviousCall = Parameters<Transformer<RawApi>>[0];

const CHAT_ID: number = -1001;
const USER_ID: number = 42;

/** 构造挂接真实 `telegramOutboundGate()` 的 grammY `Api` 与可控底层传输层。 */
function createGatedApi(
  transport: (method: string, payload: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>
): TelegramApi {
  const api: Api = new Api("test-token");
  // grammY transformer 按后装先执行（洋葱模型）包裹：底层替身先装，出站闸门后装，使出站闸门通过 previous 调到底层替身。
  // eslint-disable-next-line max-params
  api.config.use(((_prev: PreviousCall, method: string, payload: unknown, signal?: unknown): Promise<unknown> =>
    transport(method, (payload ?? {}) as Record<string, unknown>, signal as AbortSignal | undefined)
  ) as Transformer<RawApi>);
  api.config.use(telegramOutboundGate());
  return api as unknown as TelegramApi;
}

/** 构造可手动控制兑现或拒绝的延迟 Promise。 */
function deferred<T = unknown>(): PromiseWithResolvers<T> {
  return Promise.withResolvers<T>();
}

afterEach((): void => {
  resetTelegramOutboundGateState();
});

describe("classifyChatMemberBanStatus", (): void => {
  test("严格区分 status: kicked（已封禁）与 left / restricted(is_member:false)（已离群），绝不合并为 absent", (): void => {
    expect(classifyChatMemberBanStatus({ status: "kicked" })).toBe("banned");
    expect(classifyChatMemberBanStatus({ status: "left" })).toBe("left");
    expect(classifyChatMemberBanStatus({ status: "restricted", is_member: false })).toBe("left");
    expect(classifyChatMemberBanStatus({ status: "restricted", is_member: true })).toBe("present");
    expect(classifyChatMemberBanStatus({ status: "member" })).toBe("present");
    expect(classifyChatMemberBanStatus({ status: "administrator" })).toBe("admin");
    expect(classifyChatMemberBanStatus({ status: "creator" })).toBe("admin");
    expect(classifyChatMemberBanStatus({ status: "future_unknown" })).toBe("unknown");
  });
});

describe("主线程出站成员管理协调", (): void => {
  test("活跃封禁意图在首发派发时即抑制超级群与普通群纯踢人（0 网络调用，归一为 absent）", async (): Promise<void> => {
    const wireCalls: string[] = [];
    const api: TelegramApi = createGatedApi(async (method: string): Promise<unknown> => {
      wireCalls.push(method);
      return { ok: true, result: true };
    });

    const intent = acquireMemberBanIntent({ chatId: CHAT_ID, userId: USER_ID });
    try {
      expect(await kickChatMemberWithOutcome({
        chatId: CHAT_ID,
        userId: USER_ID,
        isSupergroup: true,
        api,
      })).toBe("absent");
      expect(await kickChatMemberWithOutcome({
        chatId: CHAT_ID,
        userId: USER_ID,
        isSupergroup: false,
        api,
      })).toBe("absent");
      expect(wireCalls).toEqual([]);
      // 另一成员不受同群封禁意图影响。
      expect(await kickChatMemberWithOutcome({
        chatId: CHAT_ID,
        userId: USER_ID + 1,
        isSupergroup: true,
        api,
      })).toBe("kicked");
      expect(wireCalls).toEqual(["unbanChatMember"]);
    } finally {
      intent.release();
    }

    expect(memberModerationStates.size).toBe(0);
    expect(telegramOutboundGateState.activeCount).toBe(0);
  });

  test("429 退避队列中的纯踢人在封禁意图到达时立即取消（不等 60 秒 retry_after），且不再重试", async (): Promise<void> => {
    let unbanAttempts: number = 0;
    const transform: Transformer<RawApi> = telegramOutboundGate();
    const previous: PreviousCall = ((method: string): Promise<unknown> => {
      if (method === "unbanChatMember") {
        unbanAttempts++;
        return Promise.resolve({
          ok: false,
          error_code: 429,
          description: "Too Many Requests",
          parameters: { retry_after: 60 },
        });
      }
      return Promise.resolve({ ok: true, result: true });
    }) as PreviousCall;

    const kickPromise: Promise<unknown> = transform(previous, "unbanChatMember", {
      chat_id: CHAT_ID,
      user_id: USER_ID,
    }) as Promise<unknown>;
    await Promise.resolve();
    await Promise.resolve();
    expect(unbanAttempts).toBe(1);
    expect(telegramOutboundGateState.retryPendingCount).toBe(1);

    const intent = acquireMemberBanIntent({ chatId: CHAT_ID, userId: USER_ID });
    await expect(kickPromise).rejects.toBeInstanceOf(TelegramRetryPreconditionChangedError);
    expect(telegramOutboundGateState.retryPendingCount).toBe(0);
    expect(unbanAttempts).toBe(1);

    intent.release();
    expect(memberModerationStates.size).toBe(0);
    expect(telegramOutboundGateState.activeCount).toBe(0);
  });

  test("超级群纯踢人正在 beforeRetry 探测 getChatMember 时，封禁意图立即中止探测并取消踢人", async (): Promise<void> => {
    let unbanAttempts: number = 0;
    let probeSignalObserved: AbortSignal | undefined;
    const probePending = deferred<unknown>();
    const transform: Transformer<RawApi> = telegramOutboundGate();
    const previous: PreviousCall = ((method: string, _payload: unknown, signal?: unknown): Promise<unknown> => {
      if (method === "unbanChatMember") {
        unbanAttempts++;
        if (unbanAttempts === 1) {
          return Promise.resolve({
            ok: false,
            error_code: 429,
            parameters: { retry_after: 0.001 },
          });
        }
        return Promise.resolve({ ok: true, result: true });
      }
      if (method === "getChatMember") {
        probeSignalObserved = signal as AbortSignal | undefined;
        return probePending.promise;
      }
      return Promise.resolve({ ok: true, result: true });
    }) as PreviousCall;

    const kickPromise: Promise<unknown> = transform(previous, "unbanChatMember", {
      chat_id: CHAT_ID,
      user_id: USER_ID,
    }) as Promise<unknown>;
    expect(await waitUntil((): boolean => probeSignalObserved !== undefined)).toBeTrue();
    expect(probeSignalObserved?.aborted).toBeFalse();

    const intent = acquireMemberBanIntent({ chatId: CHAT_ID, userId: USER_ID });
    await expect(kickPromise).rejects.toBeInstanceOf(TelegramRetryPreconditionChangedError);
    expect(probeSignalObserved?.aborted).toBeTrue();
    expect(unbanAttempts).toBe(1);

    probePending.resolve({ ok: true, result: { status: "member" } });
    await Promise.resolve();
    intent.release();
    expect(memberModerationStates.size).toBe(0);
    expect(telegramOutboundGateState.activeCount).toBe(0);
  });

  test("已发到网络层的纯踢人与随后到达的封禁严格串行：封禁等纯踢人回包后再发，落于最终序位", async (): Promise<void> => {
    const wireOrder: string[] = [];
    const kickWire = deferred<unknown>();
    const api: TelegramApi = createGatedApi(async (
      method: string,
      payload: Record<string, unknown>
    ): Promise<unknown> => {
      const label: string = method === "banChatMember" && payload.revoke_messages === true
        ? "ban"
        : method;
      wireOrder.push(label);
      if (method === "unbanChatMember") return await kickWire.promise;
      return { ok: true, result: true };
    });

    const kickPromise: Promise<string> = kickChatMemberWithOutcome({
      chatId: CHAT_ID,
      userId: USER_ID,
      isSupergroup: true,
      api,
    });
    expect(wireOrder).toEqual(["unbanChatMember"]);

    const banPromise: Promise<string> = banChatMemberWithOutcome(CHAT_ID, USER_ID, api);
    await Promise.resolve();
    await Promise.resolve();
    // 纯踢人尚未结算前，banChatMember 不得发出。
    expect(wireOrder).toEqual(["unbanChatMember"]);

    kickWire.resolve({ ok: true, result: true });
    expect(await kickPromise).toBe("kicked");
    expect(await banPromise).toBe("banned");
    expect(wireOrder).toEqual(["unbanChatMember", "ban"]);
    expect(memberModerationStates.size).toBe(0);
    expect(telegramOutboundGateState.activeCount).toBe(0);
  });

  test("网络在途的纯踢人若在封禁已等待时返回 429，纯踢人立即以 absent 结束且不重排，封禁随即执行", async (): Promise<void> => {
    const wireOrder: string[] = [];
    const kickWire = deferred<unknown>();
    const api: TelegramApi = createGatedApi(async (
      method: string,
      payload: Record<string, unknown>
    ): Promise<unknown> => {
      wireOrder.push(method === "banChatMember" && payload.revoke_messages === true ? "ban" : method);
      if (method === "unbanChatMember") return await kickWire.promise;
      return { ok: true, result: true };
    });

    const kickPromise: Promise<string> = kickChatMemberWithOutcome({
      chatId: CHAT_ID,
      userId: USER_ID,
      isSupergroup: true,
      api,
    });
    const banPromise: Promise<string> = banChatMemberWithOutcome(CHAT_ID, USER_ID, api);
    await Promise.resolve();

    kickWire.resolve({
      ok: false,
      error_code: 429,
      description: "Too Many Requests",
      parameters: { retry_after: 60 },
    });

    expect(await kickPromise).toBe("absent");
    expect(await banPromise).toBe("banned");
    expect(wireOrder).toEqual(["unbanChatMember", "ban"]);
    expect(telegramOutboundGateState.retryPendingCount).toBe(0);
    expect(memberModerationStates.size).toBe(0);
  });

  test("并发超级群纯踢人网络结局不确定时：封禁后复查 getChatMember，若被翻成 left 则自动补发补偿封禁，若仍为 kicked 则直接确认", async (): Promise<void> => {
    const wireOrder: string[] = [];
    const kickWire = deferred<unknown>();
    let memberStatusAfterBan: string = "left";
    const api: TelegramApi = createGatedApi(async (
      method: string,
      payload: Record<string, unknown>
    ): Promise<unknown> => {
      if (method === "unbanChatMember") {
        wireOrder.push("supergroupKick");
        return await kickWire.promise;
      }
      if (method === "banChatMember") {
        wireOrder.push(payload.revoke_messages === true ? "ban" : "basicGroupKick");
        return { ok: true, result: true };
      }
      if (method === "getChatMember") {
        wireOrder.push("getChatMember");
        return { ok: true, result: { status: memberStatusAfterBan } };
      }
      return { ok: true, result: true };
    });

    const kickPromise: Promise<string> = kickChatMemberWithOutcome({
      chatId: CHAT_ID,
      userId: USER_ID,
      isSupergroup: true,
      api,
    });
    const banPromise: Promise<string> = banChatMemberWithOutcome(CHAT_ID, USER_ID, api);
    await Promise.resolve();

    // 超级群纯踢人以网络异常结束（不确定是否已落到 Telegram）。
    kickWire.reject(new Error("socket hang up"));
    expect(await kickPromise).toBe("failed");
    expect(await banPromise).toBe("banned");
    expect(wireOrder).toEqual(["supergroupKick", "ban", "getChatMember", "ban"]);
    expect(memberModerationStates.size).toBe(0);

    // 若复查确认 status === "kicked"，则不重复补发封禁。
    wireOrder.length = 0;
    memberStatusAfterBan = "kicked";
    const kickWire2 = deferred<unknown>();
    const api2: TelegramApi = createGatedApi(async (method: string): Promise<unknown> => {
      wireOrder.push(method);
      if (method === "unbanChatMember") return await kickWire2.promise;
      if (method === "getChatMember") return { ok: true, result: { status: memberStatusAfterBan } };
      return { ok: true, result: true };
    });
    const k2 = kickChatMemberWithOutcome({ chatId: CHAT_ID, userId: USER_ID, isSupergroup: true, api: api2 });
    const b2 = banChatMemberWithOutcome(CHAT_ID, USER_ID, api2);
    await Promise.resolve();
    kickWire2.resolve({ ok: false, error_code: 502, description: "Bad Gateway" });
    expect(await k2).toBe("failed");
    expect(await b2).toBe("banned");
    expect(wireOrder).toEqual(["unbanChatMember", "banChatMember", "getChatMember"]);
    expect(memberModerationStates.size).toBe(0);
  });

  test("封禁自身遇到网络/5xx 不确定失败时按原始成员状态决定确认或补偿，明确 4xx 与取消绝不复查补偿", async (): Promise<void> => {
    // 1) 5xx + 复查为 kicked -> 直接确认 banned（不补发第二次 ban）。
    const calls1: string[] = [];
    const api1: TelegramApi = createGatedApi(async (method: string): Promise<unknown> => {
      calls1.push(method);
      if (method === "banChatMember") return { ok: false, error_code: 500, description: "Internal Error" };
      if (method === "getChatMember") return { ok: true, result: { status: "kicked" } };
      return { ok: true, result: true };
    });
    expect(await banChatMemberWithOutcome(CHAT_ID, USER_ID, api1)).toBe("banned");
    expect(calls1).toEqual(["banChatMember", "getChatMember"]);

    // 2) 网络错误 + 复查为 left -> 补发补偿 banChatMember（revoke_messages: true）。
    const calls2: string[] = [];
    let banAttempts2: number = 0;
    const api2: TelegramApi = createGatedApi(async (method: string): Promise<unknown> => {
      calls2.push(method);
      if (method === "banChatMember") {
        banAttempts2++;
        if (banAttempts2 === 1) throw new Error("ECONNRESET");
        return { ok: true, result: true };
      }
      if (method === "getChatMember") return { ok: true, result: { status: "left" } };
      return { ok: true, result: true };
    });
    expect(await banChatMemberWithOutcome(CHAT_ID, USER_ID, api2)).toBe("banned");
    expect(calls2).toEqual(["banChatMember", "getChatMember", "banChatMember"]);

    // 3) 明确 403 forbidden 与 400 PARTICIPANT_ID_INVALID 绝不触发探测或补偿。
    const calls3: string[] = [];
    const apiForbidden: TelegramApi = createGatedApi(async (method: string): Promise<unknown> => {
      calls3.push(method);
      return { ok: false, error_code: 403, description: "Forbidden: not enough rights" };
    });
    expect(await banChatMemberWithOutcome(CHAT_ID, USER_ID, apiForbidden)).toBe("forbidden");
    expect(calls3).toEqual(["banChatMember"]);

    const calls4: string[] = [];
    const apiInvalid: TelegramApi = createGatedApi(async (method: string): Promise<unknown> => {
      calls4.push(method);
      return { ok: false, error_code: 400, description: "Bad Request: PARTICIPANT_ID_INVALID" };
    });
    expect(await banChatMemberWithOutcome(CHAT_ID, USER_ID, apiInvalid)).toBe("participantInvalid");
    expect(calls4).toEqual(["banChatMember"]);

    // 4) 调用方取消（AbortError）绝不触发探测或补偿。
    const calls5: string[] = [];
    const controller: AbortController = new AbortController();
    const transform: Transformer<RawApi> = telegramOutboundGate();
    const banPending = deferred<unknown>();
    const previous5: PreviousCall = ((method: string): Promise<unknown> => {
      calls5.push(method);
      return banPending.promise;
    }) as PreviousCall;
    const abortedBan: Promise<unknown> = transform(
      previous5,
      "banChatMember",
      { chat_id: CHAT_ID, user_id: USER_ID, revoke_messages: true },
      controller.signal as never
    ) as Promise<unknown>;
    controller.abort();
    await expect(abortedBan).rejects.toMatchObject({ name: "AbortError" });
    expect(calls5).toEqual(["banChatMember"]);
    expect(memberModerationStates.size).toBe(0);
    expect(telegramOutboundGateState.activeCount).toBe(0);
  });

  test("显式解封（only_if_banned: true）取代活跃封禁意图、中止在途封禁补偿并排在在途封禁之后执行", async (): Promise<void> => {
    const wireOrder: string[] = [];
    const banWire = deferred<unknown>();
    const api: TelegramApi = createGatedApi(async (
      method: string,
      payload: Record<string, unknown>
    ): Promise<unknown> => {
      if (method === "banChatMember") {
        wireOrder.push("ban");
        return await banWire.promise;
      }
      if (method === "unbanChatMember" && payload.only_if_banned === true) {
        wireOrder.push("explicitUnban");
        return { ok: true, result: true };
      }
      wireOrder.push(method);
      return { ok: true, result: true };
    });

    const intent = acquireMemberBanIntent({ chatId: CHAT_ID, userId: USER_ID, removalId: 77 });
    const banPromise: Promise<string> = banChatMemberWithOutcome(CHAT_ID, USER_ID, api);
    expect(wireOrder).toEqual(["ban"]);

    // 在途封禁尚未结算时，人工发起显式解封：立即清掉封禁意图并等待在途封禁结束后再发 unban。
    const unbanPromise: Promise<boolean> = unbanChatMemberIfBanned(CHAT_ID, USER_ID, api);
    await Promise.resolve();
    expect(memberBanIntentsByRemovalId.has(77)).toBeFalse();
    expect(wireOrder).toEqual(["ban"]);

    // 即使在途封禁返回 500 不确定失败，因已被显式解封取代，绝不发起探测或补偿封禁！
    banWire.resolve({ ok: false, error_code: 500, description: "Internal Error" });
    expect(await banPromise).toBe("failed");
    expect(await unbanPromise).toBeTrue();
    expect(wireOrder).toEqual(["ban", "explicitUnban"]);
    expect(shouldSuppressPureKick(CHAT_ID, USER_ID)).toBeFalse();
    expect(memberModerationStates.size).toBe(0);
    intent.release();
  });

  test("交接封禁意图支持按 removalId、群清理、全局清理与活性谓词自动回收，且零预算排空等待中的封禁同步归零 activeCount", async (): Promise<void> => {
    let outboxActive: boolean = true;
    acquireMemberBanIntent({
      chatId: CHAT_ID,
      userId: USER_ID,
      removalId: 101,
      isStillActive: (): boolean => outboxActive,
    });
    expect(shouldSuppressPureKick(CHAT_ID, USER_ID)).toBeTrue();

    // 模拟 forgetUserBlocklistRemovals / forgetChatBlocklistWork 从 outbox 删掉条目：活性谓词返回 false 后自动回收。
    outboxActive = false;
    expect(shouldSuppressPureKick(CHAT_ID, USER_ID)).toBeFalse();
    expect(memberModerationStates.size).toBe(0);
    expect(memberBanIntentsByRemovalId.size).toBe(0);

    // 按 removalId 释放、按 chatId 释放与全局清理均准确归零。
    acquireMemberBanIntent({ chatId: CHAT_ID, userId: USER_ID, removalId: 102 });
    acquireMemberBanIntent({ chatId: CHAT_ID, userId: USER_ID + 1, removalId: 103 });
    acquireMemberBanIntent({ chatId: -1002, userId: USER_ID, removalId: 104 });
    releaseMemberBanIntentByRemovalId(102);
    expect(shouldSuppressPureKick(CHAT_ID, USER_ID)).toBeFalse();
    expect(shouldSuppressPureKick(CHAT_ID, USER_ID + 1)).toBeTrue();
    releaseMemberBanIntentsForChat(CHAT_ID);
    expect(shouldSuppressPureKick(CHAT_ID, USER_ID + 1)).toBeFalse();
    expect(shouldSuppressPureKick(-1002, USER_ID)).toBeTrue();
    clearAllMemberBanIntents();
    expect(memberModerationStates.size).toBe(0);
    expect(memberBanIntentsByRemovalId.size).toBe(0);
  });

  test("超级群纯踢人 429 重放前复查若返回 restricted(is_member:false) 视为已离群并中止重放，restricted(is_member:true) 照常重放", async (): Promise<void> => {
    let departedAttempts: number = 0;
    const transform: Transformer<RawApi> = telegramOutboundGate();
    const departedPrevious: PreviousCall = ((method: string): Promise<unknown> => {
      if (method === "unbanChatMember") {
        departedAttempts++;
        if (departedAttempts === 1) {
          return Promise.resolve({
            ok: false,
            error_code: 429,
            parameters: { retry_after: 0.001 },
          });
        }
        return Promise.resolve({ ok: true, result: true });
      }
      if (method === "getChatMember") {
        return Promise.resolve({ ok: true, result: { status: "restricted", is_member: false } });
      }
      return Promise.resolve({ ok: true, result: true });
    }) as PreviousCall;

    await expect(
      transform(departedPrevious, "unbanChatMember", { chat_id: CHAT_ID, user_id: USER_ID }) as Promise<unknown>
    ).rejects.toBeInstanceOf(TelegramRetryPreconditionChangedError);
    expect(departedAttempts).toBe(1);
    expect(memberModerationStates.size).toBe(0);
    expect(telegramOutboundGateState.activeCount).toBe(0);

    let presentAttempts: number = 0;
    const presentPrevious: PreviousCall = ((method: string): Promise<unknown> => {
      if (method === "unbanChatMember") {
        presentAttempts++;
        if (presentAttempts === 1) {
          return Promise.resolve({
            ok: false,
            error_code: 429,
            parameters: { retry_after: 0.001 },
          });
        }
        return Promise.resolve({ ok: true, result: true });
      }
      if (method === "getChatMember") {
        return Promise.resolve({ ok: true, result: { status: "restricted", is_member: true } });
      }
      return Promise.resolve({ ok: true, result: true });
    }) as PreviousCall;

    await expect(
      transform(presentPrevious, "unbanChatMember", { chat_id: CHAT_ID, user_id: USER_ID }) as Promise<unknown>
    ).resolves.toEqual({ ok: true, result: true });
    expect(presentAttempts).toBe(2);
    expect(memberModerationStates.size).toBe(0);
    expect(telegramOutboundGateState.activeCount).toBe(0);
  });
});
