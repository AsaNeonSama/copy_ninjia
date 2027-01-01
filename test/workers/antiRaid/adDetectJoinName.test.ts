import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  cachedAdmins,
  candidate,
  classifiedFacts,
  classifiedTexts,
  classifyAdText,
  deleteStragglerAdMessage,
  disposeAdSender,
  errorLogs,
  fetchedAdmins,
  resetAdDetectQueueHarness,
} from "../../helpers/adDetectQueueHarness";
import { defaultAdDetectConfigCache } from "../../../packages/cache/perThread/config";
import {
  AD_DETECT_MAX_MESSAGES_PER_SENDER,
  AD_DETECT_MAX_PENDING_DELETE_IDS,
} from "../../../packages/consts/antiRaid/adDetect/limits";
import type {
  AdJoinCandidateMessage,
  AdVerdict,
} from "../../../packages/types/antiRaid/adDetect";
import type { DisposeAdSenderParams } from "../../../packages/workers/antiRaid/adDetect/disposal";

const {
  enqueueAdCandidate,
  runAdDetectBatch,
  stopAdDetectQueue,
  sweepAdDetect,
} = await import("../../../packages/workers/antiRaid/adDetect/queue");
const {
  enqueueAdJoinCandidate,
  handleAdMemberLeft,
  markAdJoinAdminExempt,
} = await import("../../../packages/workers/antiRaid/adDetect/joinQueue");
const {
  pendingAdBundleCount,
  recentJoinAdminExemptions,
  recentlyDisposedAdKeys,
} = await import("../../../packages/cache/workers/antiRaid/adDetect");
const { pendingAdBundle } =
  await import("../../../packages/workers/antiRaid/adDetect/queueState");

function joinCandidate(overrides: Partial<AdJoinCandidateMessage> = {}): AdJoinCandidateMessage {
  return {
    type: "adJoinCandidate",
    chatId: -1001,
    senderId: 7,
    observedAt: 1_000,
    firstName: "日入过千",
    lastName: "加V xxx996",
    username: "joinspam",
    announcementMessageId: undefined,
    ...overrides,
  };
}

beforeEach((): void => resetAdDetectQueueHarness(stopAdDetectQueue));

describe("新成员入群显示名称广告检测（Worker 队列与归因）", (): void => {
  test("带广告名称加群无需发言即送检并标记 justJoined 与 triggeredByJoinName", async (): Promise<void> => {
    classifyAdText.mockImplementation(async (text: string): Promise<AdVerdict> => ({
      isAd: text.includes("日入过千"),
      reason: "入群名称引流",
    }));

    enqueueAdJoinCandidate(joinCandidate(), 1_000);
    await runAdDetectBatch(1_000);

    expect(classifiedTexts).toEqual(["1. 日入过千 加V xxx996"]);
    expect(classifiedFacts).toEqual([true]);
    expect(disposeAdSender).toHaveBeenCalledTimes(1);
    const params: DisposeAdSenderParams = disposeAdSender.mock.calls[0]![0] as DisposeAdSenderParams;
    expect(params.triggeredByJoinName).toBeTrue();
    expect(params.judged[0]).toMatchObject({
      messageId: undefined,
      isJoinName: true,
      text: "日入过千 加V xxx996",
    });
  });

  test("双路入群（chat_member 与 new_chat_members）不重复调用 AI，并补齐入群公告 ID 供命中删除", async (): Promise<void> => {
    let releaseClassify: ((verdict: AdVerdict) => void) | undefined;
    classifyAdText.mockImplementationOnce((): Promise<AdVerdict> =>
      new Promise<AdVerdict>((resolve: (verdict: AdVerdict) => void): void => {
        releaseClassify = resolve;
      }));

    // chat_member 先到（无公告 ID），随即进入在途判定。
    enqueueAdJoinCandidate(joinCandidate({ announcementMessageId: undefined }), 1_000);
    const inFlight: Promise<void> = runAdDetectBatch(1_000);
    await Bun.sleep(0);

    // 判定在途期间 new_chat_members 到达（带公告 ID 888），回填至同条目而不重复入队。
    enqueueAdJoinCandidate(joinCandidate({ announcementMessageId: 888 }), 1_100);
    expect(pendingAdBundle(-1001, 7)?.entries).toHaveLength(1);
    expect(pendingAdBundle(-1001, 7)?.entries[0]?.messageId).toBe(888);

    releaseClassify!({ isAd: true, reason: "名称引流" });
    await inFlight;
    await runAdDetectBatch(1_200);

    expect(classifiedTexts).toEqual(["1. 日入过千 加V xxx996"]);
    expect(disposeAdSender).toHaveBeenCalledTimes(1);
    const params: DisposeAdSenderParams = disposeAdSender.mock.calls[0]![0] as DisposeAdSenderParams;
    expect(params.judged[0]?.messageId).toBe(888);
    expect(params.triggeredByJoinName).toBeTrue();
  });

  test("new_chat_members 先到后 chat_member 到达不重复送检并保留公告 ID", async (): Promise<void> => {
    enqueueAdJoinCandidate(joinCandidate({ announcementMessageId: 777 }), 1_000);
    enqueueAdJoinCandidate(joinCandidate({ announcementMessageId: undefined }), 1_050);

    expect(pendingAdBundle(-1001, 7)?.entries).toHaveLength(1);
    expect(pendingAdBundle(-1001, 7)?.entries[0]?.messageId).toBe(777);

    await runAdDetectBatch(1_100);
    expect(classifiedTexts).toEqual(["1. 日入过千 加V xxx996"]);
  });

  test("判定为广告进入处置抑制窗口后迟到的 new_chat_members 直接删除入群公告且不重检", (): void => {
    recentlyDisposedAdKeys.set("-1001:7", performance.now());

    enqueueAdJoinCandidate(joinCandidate({ announcementMessageId: 901 }), 1_000);

    expect(deleteStragglerAdMessage).toHaveBeenCalledWith(-1001, 901);
    expect(pendingAdBundleCount.current).toBe(0);
  });

  test("正常名称通过后改名为广告名称重新入群会重新送检并命中", async (): Promise<void> => {
    classifyAdText.mockImplementation(async (text: string): Promise<AdVerdict> => ({
      isAd: text.includes("高价收U"),
      reason: "改名引流",
    }));

    enqueueAdJoinCandidate(joinCandidate({ firstName: "普通新人", lastName: "" }), 1_000);
    await runAdDetectBatch(1_000);
    expect(disposeAdSender).not.toHaveBeenCalled();

    enqueueAdJoinCandidate(joinCandidate({ firstName: "高价收U", lastName: "私聊", announcementMessageId: 502 }), 2_000);
    await runAdDetectBatch(2_000);
    expect(classifiedTexts).toHaveLength(2);
    expect(disposeAdSender).toHaveBeenCalledTimes(1);
    const params: DisposeAdSenderParams = disposeAdSender.mock.calls[0]![0] as DisposeAdSenderParams;
    expect(params.triggeredByJoinName).toBeTrue();
  });

  test("已知管理员与空显示名直接跳过入群名称检测", (): void => {
    cachedAdmins.set(-1001, new Set([7]));
    enqueueAdJoinCandidate(joinCandidate(), 1_000);
    expect(pendingAdBundleCount.current).toBe(0);

    cachedAdmins.clear();
    enqueueAdJoinCandidate(joinCandidate({ firstName: "   ", lastName: "\t" }), 1_000);
    expect(pendingAdBundleCount.current).toBe(0);
  });

  test("mute 模式下加群同批混入普通消息时补做纯名称归因：名称广告仍置 triggeredByJoinName，正常名发广告则走 mute", async (): Promise<void> => {
    defaultAdDetectConfigCache.current = {
      punishment: { kind: "mute", durationMs: 60_000 },
      samples: [],
    };
    classifyAdText.mockImplementation(async (text: string): Promise<AdVerdict> => ({
      isAd: text.includes("日入过千"),
      reason: "引流",
    }));

    // 1. 广告名加群后立即发一句正常「你好」：二次名称归因确认名称本身为广告 -> triggeredByJoinName = true。
    enqueueAdJoinCandidate(joinCandidate({ senderId: 11, firstName: "日入过千", lastName: "" }), 1_000);
    enqueueAdCandidate(candidate({ senderId: 11, messageId: 101, firstName: "日入过千", lastName: "", text: "你好" }), 1_100);
    await runAdDetectBatch(1_200);

    expect(classifiedTexts).toEqual([
      "1. 日入过千\n2. 日入过千 你好",
      "1. 日入过千",
    ]);
    expect((disposeAdSender.mock.calls[0]![0] as DisposeAdSenderParams).triggeredByJoinName).toBeTrue();

    // 2. 正常名加群后立即发广告正文：二次名称归因确认名称正常 -> 不置 triggeredByJoinName（尊重 mute 配置）。
    classifiedTexts.length = 0;
    disposeAdSender.mockClear();
    enqueueAdJoinCandidate(joinCandidate({ senderId: 12, firstName: "小明", lastName: "" }), 2_000);
    enqueueAdCandidate(candidate({ senderId: 12, messageId: 102, firstName: "小明", lastName: "", text: "日入过千 加我" }), 2_100);
    await runAdDetectBatch(2_200);

    expect(classifiedTexts).toEqual([
      "1. 小明\n2. 小明 日入过千 加我",
      "1. 小明",
    ]);
    expect((disposeAdSender.mock.calls[0]![0] as DisposeAdSenderParams).triggeredByJoinName).toBeUndefined();
  });

  test("kick 模式下加群同批混入消息不触发额外名称归因请求", async (): Promise<void> => {
    defaultAdDetectConfigCache.current = {
      punishment: { kind: "kick", blockScope: "global" },
      samples: [],
    };
    classifyAdText.mockImplementation(async (): Promise<AdVerdict> => ({
      isAd: true,
      reason: "引流",
    }));

    enqueueAdJoinCandidate(joinCandidate({ senderId: 13, firstName: "日入过千", lastName: "" }), 1_000);
    enqueueAdCandidate(candidate({ senderId: 13, messageId: 103, firstName: "日入过千", lastName: "", text: "你好" }), 1_100);
    await runAdDetectBatch(1_200);

    expect(classifiedTexts).toHaveLength(1);
    expect(disposeAdSender).toHaveBeenCalledTimes(1);
  });

  test("正常名称已判非广告后迟到的 new_chat_members 不回填已清除条目的公告 ID", async (): Promise<void> => {
    enqueueAdJoinCandidate(joinCandidate({ firstName: "普通新人", lastName: "", announcementMessageId: undefined }), 1_000);
    await runAdDetectBatch(1_000);
    expect(disposeAdSender).not.toHaveBeenCalled();

    // 判定结算后才迟到到达的 new_chat_members：不回填到已判条目，也不记入 pendingDeleteIds。
    enqueueAdJoinCandidate(joinCandidate({ firstName: "普通新人", lastName: "", announcementMessageId: 808 }), 1_100);
    expect(pendingAdBundle(-1001, 7)?.entries[0]?.messageId).toBeUndefined();
    expect(pendingAdBundle(-1001, 7)?.pendingDeleteIds).toEqual([]);
  });

  test("mute 模式下二次纯名称归因仅送检本次未检入群名称，已清除历史上下文不参与或触发多余调用", async (): Promise<void> => {
    defaultAdDetectConfigCache.current = {
      punishment: { kind: "mute", durationMs: 60_000 },
      samples: [],
    };
    classifyAdText.mockImplementation(async (text: string): Promise<AdVerdict> => ({
      isAd: text.includes("高价收U"),
      reason: "改名引流",
    }));

    // 场景 1：已有已判非广告普通发言上下文，随后改名为广告名称重进（仅入群名称未检）-> 直接置 triggeredByJoinName，不触发第二次 AI 调用。
    enqueueAdCandidate(candidate({ senderId: 21, messageId: 201, firstName: "普通成员", lastName: "", text: "大家好" }), 1_000);
    await runAdDetectBatch(1_000);
    classifiedTexts.length = 0;

    enqueueAdJoinCandidate(joinCandidate({ senderId: 21, firstName: "高价收U", lastName: "", announcementMessageId: 202 }), 2_000);
    await runAdDetectBatch(2_000);
    expect(classifiedTexts).toEqual(["1. 普通成员 大家好\n2. 高价收U"]);
    expect((disposeAdSender.mock.calls[0]![0] as DisposeAdSenderParams).triggeredByJoinName).toBeTrue();

    // 场景 2：旧正常名称已判非广告，改名重进并立即发言 -> 二次纯名称归因仅送检新未检入群名称「高价收U」，不混入旧名「普通新人」。
    classifiedTexts.length = 0;
    disposeAdSender.mockClear();
    enqueueAdJoinCandidate(joinCandidate({ senderId: 22, firstName: "普通新人", lastName: "" }), 3_000);
    await runAdDetectBatch(3_000);
    classifiedTexts.length = 0;

    enqueueAdJoinCandidate(joinCandidate({ senderId: 22, firstName: "高价收U", lastName: "", announcementMessageId: 203 }), 4_000);
    enqueueAdCandidate(candidate({ senderId: 22, messageId: 204, firstName: "高价收U", lastName: "", text: "你好" }), 4_100);
    await runAdDetectBatch(4_200);
    expect(classifiedTexts).toEqual([
      "1. 普通新人\n2. 高价收U\n3. 高价收U 你好",
      "1. 高价收U",
    ]);
    expect((disposeAdSender.mock.calls[0]![0] as DisposeAdSenderParams).triggeredByJoinName).toBeTrue();
  });

  test("普通发言先到、同名入群通知后到时仍创建独立入群条目并按 mute->kick 归因", async (): Promise<void> => {
    defaultAdDetectConfigCache.current = {
      punishment: { kind: "mute", durationMs: 60_000 },
      samples: [],
    };
    classifyAdText.mockImplementation(async (text: string): Promise<AdVerdict> => ({
      isAd: text.includes("日入过千"),
      reason: "名称引流",
    }));

    // 普通发言先于入群通知到达
    enqueueAdCandidate(candidate({
      senderId: 31,
      messageId: 301,
      firstName: "日入过千",
      lastName: "",
      text: "大家好",
    }), 1_000);
    // 同名入群通知随后到达（携带公告 ID 302）
    enqueueAdJoinCandidate(joinCandidate({
      senderId: 31,
      firstName: "日入过千",
      lastName: "",
      announcementMessageId: 302,
    }), 1_050);

    await runAdDetectBatch(1_100);

    expect(classifiedTexts).toEqual([
      "1. 日入过千 大家好\n2. 日入过千",
      "1. 日入过千",
    ]);
    expect(disposeAdSender).toHaveBeenCalledTimes(1);
    const params: DisposeAdSenderParams = disposeAdSender.mock.calls[0]![0] as DisposeAdSenderParams;
    expect(params.triggeredByJoinName).toBeTrue();
    expect(params.judged.map((entry) => ({ isJoinName: entry.isJoinName, messageId: entry.messageId }))).toEqual([
      { isJoinName: false, messageId: 301 },
      { isJoinName: true, messageId: 302 },
    ]);
  });

  test("普通发言已判非广告或分类在途时迟到的同名入群通知仍独立送检", async (): Promise<void> => {
    defaultAdDetectConfigCache.current = {
      punishment: { kind: "mute", durationMs: 60_000 },
      samples: [],
    };
    classifyAdText.mockImplementation(async (text: string): Promise<AdVerdict> => ({
      isAd: text.includes("高价收U"),
      reason: "名称引流",
    }));

    // 场景 1：普通发言已先判为 notAd（checkedSeq = 1），随后到达同名入群通知 -> 仍必须独立送检（不因姓名曾出现在发言里而视为已检）
    enqueueAdCandidate(candidate({
      senderId: 32,
      messageId: 311,
      firstName: "高价收U",
      lastName: "",
      text: "你好",
    }), 1_000);
    classifyAdText.mockResolvedValueOnce({ isAd: false, reason: "" });
    await runAdDetectBatch(1_000);
    expect(disposeAdSender).not.toHaveBeenCalled();

    enqueueAdJoinCandidate(joinCandidate({
      senderId: 32,
      firstName: "高价收U",
      lastName: "",
      announcementMessageId: 312,
    }), 1_100);
    await runAdDetectBatch(1_200);
    expect(disposeAdSender).toHaveBeenCalledTimes(1);
    expect((disposeAdSender.mock.calls[0]![0] as DisposeAdSenderParams).triggeredByJoinName).toBeTrue();

    // 场景 2：普通发言分类在途时同名入群通知到达 -> 本轮仅用旧快照，入群名称进入下一轮
    disposeAdSender.mockClear();
    classifiedTexts.length = 0;
    let releaseFirst!: (verdict: AdVerdict) => void;
    classifyAdText.mockImplementationOnce((): Promise<AdVerdict> =>
      new Promise<AdVerdict>((resolve: (verdict: AdVerdict) => void): void => {
        releaseFirst = resolve;
      }));
    enqueueAdCandidate(candidate({
      senderId: 33,
      messageId: 321,
      firstName: "高价收U",
      lastName: "",
      text: "问个问题",
    }), 2_000);
    const firstRound: Promise<void> = runAdDetectBatch(2_000);
    await Bun.sleep(0);

    enqueueAdJoinCandidate(joinCandidate({
      senderId: 33,
      firstName: "高价收U",
      lastName: "",
      announcementMessageId: 322,
    }), 2_050);
    releaseFirst({ isAd: false, reason: "" });
    await firstRound;
    expect(disposeAdSender).not.toHaveBeenCalled();

    await runAdDetectBatch(2_100);
    expect(classifiedTexts).toEqual([
      "1. 高价收U 问个问题",
      "1. 高价收U 问个问题\n2. 高价收U",
    ]);
    expect(disposeAdSender).toHaveBeenCalledTimes(1);
    expect((disposeAdSender.mock.calls[0]![0] as DisposeAdSenderParams).triggeredByJoinName).toBeTrue();
  });

  test("离群重入与新公告 ID 重入重新送检且不丢未检发言，同源重复 chat_member 与已判后迟到公告保持去重", async (): Promise<void> => {
    // 1. chat_member 已判非广告后，用户先发普通发言，再迟到该次入群的 new_chat_members -> 不把旧公告挂进新发言待删列表
    enqueueAdJoinCandidate(joinCandidate({
      senderId: 34,
      firstName: "普通新人",
      lastName: "",
      announcementMessageId: undefined,
    }), 1_000);
    await runAdDetectBatch(1_000);
    expect(classifiedTexts).toEqual(["1. 普通新人"]);

    enqueueAdCandidate(candidate({
      senderId: 34,
      messageId: 401,
      firstName: "普通新人",
      lastName: "",
      text: "尚未送检的普通发言",
    }), 1_100);
    // 补送同一轮（entrySeq=1 <= checkedSeq=1）的公告 ID 400：不得回填或推入 pendingDeleteIds
    enqueueAdJoinCandidate(joinCandidate({
      senderId: 34,
      firstName: "普通新人",
      lastName: "",
      announcementMessageId: 400,
    }), 1_150);
    expect(pendingAdBundle(-1001, 34)?.pendingDeleteIds).toEqual([]);
    expect(pendingAdBundle(-1001, 34)?.entries).toHaveLength(2);

    // 2. 无离群且同源重复 chat_member 保持去重
    enqueueAdJoinCandidate(joinCandidate({
      senderId: 34,
      firstName: "普通新人",
      lastName: "",
      announcementMessageId: undefined,
    }), 1_160);
    expect(pendingAdBundle(-1001, 34)?.entries).toHaveLength(2);

    // 3. 确认离群（adMemberLeft）：清除去重追踪但保留未检普通发言（messageId 401），随后同名重入创建新入群条目
    handleAdMemberLeft(-1001, 34);
    expect(pendingAdBundle(-1001, 34)?.entries.map((entry) => entry.messageId)).toEqual([undefined, 401]);
    enqueueAdJoinCandidate(joinCandidate({
      senderId: 34,
      firstName: "普通新人",
      lastName: "",
      announcementMessageId: 402,
    }), 1_200);
    expect(pendingAdBundle(-1001, 34)?.entries).toHaveLength(3);
    expect(pendingAdBundle(-1001, 34)?.entries[2]).toMatchObject({
      isJoinName: true,
      messageId: 402,
    });

    // 4. 携带新公告 ID（403 !== 402）的同名重入也会创建新入群条目
    enqueueAdJoinCandidate(joinCandidate({
      senderId: 34,
      firstName: "普通新人",
      lastName: "",
      announcementMessageId: 403,
    }), 1_300);
    expect(pendingAdBundle(-1001, 34)?.entries).toHaveLength(4);
    expect(pendingAdBundle(-1001, 34)?.entries[3]).toMatchObject({
      isJoinName: true,
      messageId: 403,
    });
  });

  test("机器人管理员双路入群（两种顺序及在途）均抑制名称检测，但普通发言仍照常送检；离群后清除入群豁免", async (): Promise<void> => {
    classifyAdText.mockImplementation(async (): Promise<AdVerdict> => ({
      isAd: true,
      reason: "广告",
    }));

    // 顺序 A：chat_member 先到（markAdJoinAdminExempt），new_chat_members 后到 -> 跳过入群名称且不删公告
    markAdJoinAdminExempt(-1001, 61);
    enqueueAdJoinCandidate(joinCandidate({
      senderId: 61,
      firstName: "广告管理机器人",
      lastName: "",
      announcementMessageId: 601,
    }), 1_000);
    expect(pendingAdBundle(-1001, 61)).toBeUndefined();
    expect(deleteStragglerAdMessage).not.toHaveBeenCalled();

    // 但该机器人后续发送普通广告发言仍照常送检并处置（绝不授予发言级豁免）
    enqueueAdCandidate(candidate({
      senderId: 61,
      messageId: 602,
      firstName: "广告管理机器人",
      lastName: "",
      text: "日入过千加V",
    }), 1_050);
    await runAdDetectBatch(1_100);
    expect(disposeAdSender).toHaveBeenCalledTimes(1);

    // 顺序 A2：new_chat_members 先到且尚在排队中（尚未在途），chat_member 到达后立即清理待检串并移出队列
    enqueueAdJoinCandidate(joinCandidate({
      senderId: 64,
      firstName: "排队管理机器人",
      lastName: "",
      announcementMessageId: 640,
    }), 1_100);
    expect(pendingAdBundle(-1001, 64)).toBeDefined();
    markAdJoinAdminExempt(-1001, 64);
    expect(pendingAdBundle(-1001, 64)).toBeUndefined();

    // 顺序 B：new_chat_members 先到并已进入在途分类，chat_member 随后到达（含权限查询失败场景）-> 作废在途入群名称判定
    disposeAdSender.mockClear();
    classifiedTexts.length = 0;
    fetchedAdmins.delete(-1001); // 即使管理员现查失败，已确认的入群管理员豁免仍须拦下在途处置
    let releaseBotClassify!: (verdict: AdVerdict) => void;
    classifyAdText.mockImplementationOnce((): Promise<AdVerdict> =>
      new Promise<AdVerdict>((resolve: (verdict: AdVerdict) => void): void => {
        releaseBotClassify = resolve;
      }));
    enqueueAdJoinCandidate(joinCandidate({
      senderId: 62,
      firstName: "广告管理机器人B",
      lastName: "",
      announcementMessageId: 611,
    }), 2_000);
    const inFlightBot: Promise<void> = runAdDetectBatch(2_000);
    await Bun.sleep(0);

    markAdJoinAdminExempt(-1001, 62);
    expect(pendingAdBundle(-1001, 62)).toBeUndefined();
    releaseBotClassify({ isAd: true, reason: "名称引流" });
    await inFlightBot;
    expect(disposeAdSender).not.toHaveBeenCalled();

    // 顺序 C：同束同时包含入群名称与普通发言在途时收到豁免 -> 剔除入群名称，下一轮单独按普通发言复检
    fetchedAdmins.set(-1001, new Set<number>());
    disposeAdSender.mockClear();
    classifiedTexts.length = 0;
    let releaseMixed!: (verdict: AdVerdict) => void;
    classifyAdText.mockImplementationOnce((): Promise<AdVerdict> =>
      new Promise<AdVerdict>((resolve: (verdict: AdVerdict) => void): void => {
        releaseMixed = resolve;
      }));
    enqueueAdJoinCandidate(joinCandidate({
      senderId: 63,
      firstName: "管理机器人C",
      lastName: "",
      announcementMessageId: 621,
    }), 3_000);
    enqueueAdCandidate(candidate({
      senderId: 63,
      messageId: 622,
      firstName: "管理机器人C",
      lastName: "",
      text: "广告正文",
    }), 3_050);
    const inFlightMixed: Promise<void> = runAdDetectBatch(3_100);
    await Bun.sleep(0);

    markAdJoinAdminExempt(-1001, 63);
    expect(pendingAdBundle(-1001, 63)?.entries.map((entry) => entry.messageId)).toEqual([622]);
    releaseMixed({ isAd: true, reason: "含名称的旧批" });
    await inFlightMixed;
    expect(disposeAdSender).not.toHaveBeenCalled();

    // 下一轮仅分类普通发言（messageId 622），不带入群名称归因
    await runAdDetectBatch(3_200);
    expect(classifiedTexts).toEqual([
      "1. 管理机器人C\n2. 管理机器人C 广告正文",
      "1. 管理机器人C 广告正文",
    ]);
    expect(disposeAdSender).toHaveBeenCalledTimes(1);
    expect((disposeAdSender.mock.calls[0]![0] as DisposeAdSenderParams).triggeredByJoinName).toBeUndefined();

    // 离群后清除入群管理员豁免，之后以普通成员重新入群照常送检；过期清扫也会回收豁免记录
    handleAdMemberLeft(-1001, 62);
    expect(recentJoinAdminExemptions.has("-1001:62")).toBeFalse();
    enqueueAdJoinCandidate(joinCandidate({
      senderId: 62,
      firstName: "降权后的机器人",
      lastName: "",
      announcementMessageId: 630,
    }), 4_000);
    expect(pendingAdBundle(-1001, 62)?.entries).toHaveLength(1);

    const monotonic = spyOn(performance, "now").mockReturnValue(performance.now() + 200_000);
    try {
      sweepAdDetect(5_000);
      expect(recentJoinAdminExemptions.size).toBe(0);
    } finally {
      monotonic.mockRestore();
    }
  });

  test("8.1: 纯名称归因异常时记录错误并安全回退，且公告回填在未检条目被挤出时写入 pendingDeleteIds 并受溢出与去重约束", async (): Promise<void> => {
    defaultAdDetectConfigCache.current = {
      punishment: { kind: "mute", durationMs: 60_000 },
      samples: [],
    };
    classifyAdText
      .mockResolvedValueOnce({ isAd: true, reason: "混合广告" })
      .mockRejectedValueOnce(new Error("join-name classifier unavailable"));

    enqueueAdJoinCandidate(joinCandidate({ senderId: 71, firstName: "日入过千", lastName: "" }), 1_000);
    enqueueAdCandidate(candidate({ senderId: 71, messageId: 701, firstName: "日入过千", lastName: "", text: "私聊我" }), 1_050);
    await runAdDetectBatch(1_100);

    expect(disposeAdSender).toHaveBeenCalledTimes(1);
    expect((disposeAdSender.mock.calls[0]![0] as DisposeAdSenderParams).triggeredByJoinName).toBeUndefined();
    expect(errorLogs).toContain("Ad detection failed to attribute join name separately:");

    // 突发消息将无公告 ID 的未检入群名称条目挤出 entries，再补送 new_chat_members -> 写入 pendingDeleteIds 并去重/溢出保护
    enqueueAdJoinCandidate(joinCandidate({
      senderId: 72,
      firstName: "刷屏新人",
      lastName: "",
      announcementMessageId: undefined,
    }), 2_000);
    for (let index: number = 0; index < AD_DETECT_MAX_MESSAGES_PER_SENDER; index++) {
      enqueueAdCandidate(candidate({
        senderId: 72,
        messageId: 800 + index,
        firstName: "刷屏新人",
        lastName: "",
        text: `第 ${index} 条`,
      }), 2_001 + index);
    }
    const bundle72 = pendingAdBundle(-1001, 72)!;
    // 填满 pendingDeleteIds 至上限以触发溢出日志
    while (bundle72.pendingDeleteIds.length < AD_DETECT_MAX_PENDING_DELETE_IDS) {
      bundle72.pendingDeleteIds.push({
        messageId: 10_000 + bundle72.pendingDeleteIds.length,
        seq: 1,
        receivedAt: 2_000,
      });
    }
    enqueueAdJoinCandidate(joinCandidate({
      senderId: 72,
      firstName: "刷屏新人",
      lastName: "",
      announcementMessageId: 999,
    }), 2_500);
    // 重复同一公告 ID 不再重复追加
    enqueueAdJoinCandidate(joinCandidate({
      senderId: 72,
      firstName: "刷屏新人",
      lastName: "",
      announcementMessageId: 999,
    }), 2_501);

    expect(bundle72.pendingDeleteIds).toHaveLength(AD_DETECT_MAX_PENDING_DELETE_IDS);
    expect(bundle72.pendingDeleteIds.filter((item) => item.messageId === 999)).toHaveLength(1);
    expect(bundle72.pendingDeleteOverflowed).toBeTrue();
  });

  test("mute 下含引用内容且 directText 与未检入群名称完全一致且无直发媒体时复用第 2 次判定，不发第 3 次 AI 请求", async (): Promise<void> => {
    defaultAdDetectConfigCache.current = {
      punishment: { kind: "mute", durationMs: 60_000 },
      samples: [],
    };
    classifyAdText.mockImplementation(async (): Promise<AdVerdict> => ({
      isAd: true,
      reason: "入群名称广告",
    }));

    // 未检入群名称 + 转发纯无正文消息（仅贴纸包名、无直发媒体）-> containsReferencedAdContent=true，directText === joinNameText
    enqueueAdJoinCandidate(joinCandidate({
      senderId: 81,
      firstName: "日入过千",
      lastName: "加V",
      announcementMessageId: 901,
    }), 1_000);
    enqueueAdCandidate(candidate({
      senderId: 81,
      messageId: 902,
      firstName: "日入过千",
      lastName: "加V",
      text: "",
      isForwarded: true,
      stickerSetName: "SomeForwardedStickerPack",
    }), 1_050);
    await runAdDetectBatch(1_100);

    // 第 1 次整串分类，第 2 次本人直发分类（纯文本 "1. 日入过千 加V"），第 3 次入群名称归因直接复用而跳过。
    expect(classifyAdText).toHaveBeenCalledTimes(2);
    expect(classifiedTexts).toEqual([
      "1. 日入过千 加V",
      "1. 日入过千 加V",
    ]);
    expect(disposeAdSender).toHaveBeenCalledTimes(1);
    expect((disposeAdSender.mock.calls[0]![0] as DisposeAdSenderParams).triggeredByJoinName).toBeTrue();

    // 当 directText 与 joinNameText 不同时（本人同时发了普通正文与引用），仍须独立发起第 3 次入群名称归因。
    classifyAdText.mockClear();
    disposeAdSender.mockClear();
    classifiedTexts.length = 0;
    classifyAdText
      .mockResolvedValueOnce({ isAd: true, reason: "整串广告" })
      .mockResolvedValueOnce({ isAd: true, reason: "本人正文广告" })
      .mockResolvedValueOnce({ isAd: false, reason: "名称正常" });
    enqueueAdJoinCandidate(joinCandidate({
      senderId: 82,
      firstName: "普通新人",
      lastName: "",
      announcementMessageId: 911,
    }), 2_000);
    enqueueAdCandidate(candidate({
      senderId: 82,
      messageId: 912,
      firstName: "普通新人",
      lastName: "",
      text: "加我领福利",
      sampleQuote: "别人的引文",
    }), 2_050);
    await runAdDetectBatch(2_100);

    expect(classifyAdText).toHaveBeenCalledTimes(3);
    expect(classifiedTexts).toEqual([
      "1. 普通新人\n2. 普通新人 加我领福利 别人的引文",
      "1. 普通新人\n2. 普通新人 加我领福利",
      "1. 普通新人",
    ]);
    expect(disposeAdSender).toHaveBeenCalledTimes(1);
    expect((disposeAdSender.mock.calls[0]![0] as DisposeAdSenderParams).triggeredByJoinName).toBeUndefined();

    // 当第 2 次直发归因返回 null（异常/失败）时保持 unknown 降级，不误处置。
    classifyAdText.mockClear();
    disposeAdSender.mockClear();
    classifiedTexts.length = 0;
    classifyAdText
      .mockResolvedValueOnce({ isAd: true, reason: "整串命中" })
      .mockResolvedValueOnce(null);
    enqueueAdJoinCandidate(joinCandidate({
      senderId: 83,
      firstName: "日入过千",
      lastName: "",
      announcementMessageId: 921,
    }), 3_000);
    enqueueAdCandidate(candidate({
      senderId: 83,
      messageId: 922,
      firstName: "日入过千",
      lastName: "",
      text: "",
      isForwarded: true,
      stickerSetName: "AnotherForwardedPack",
    }), 3_050);
    await runAdDetectBatch(3_100);

    expect(classifyAdText).toHaveBeenCalledTimes(2);
    expect(disposeAdSender).not.toHaveBeenCalled();
  });
});
