import { beforeEach, describe, expect, test } from "bun:test";
import {
  cachedAdmins,
  candidate,
  classifiedFacts,
  classifiedTexts,
  classifyAdText,
  deleteStragglerAdMessage,
  disposeAdSender,
  resetAdDetectQueueHarness,
} from "../../helpers/adDetectQueueHarness";
import { defaultAdDetectConfigCache } from "../../../packages/cache/perThread/config";
import type {
  AdJoinCandidateMessage,
  AdVerdict,
} from "../../../packages/types/antiRaid/adDetect";
import type { DisposeAdSenderParams } from "../../../packages/workers/antiRaid/adDetect/disposal";

const {
  enqueueAdCandidate,
  runAdDetectBatch,
  stopAdDetectQueue,
} = await import("../../../packages/workers/antiRaid/adDetect/queue");
const { enqueueAdJoinCandidate } =
  await import("../../../packages/workers/antiRaid/adDetect/joinQueue");
const {
  pendingAdBundleCount,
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
});
