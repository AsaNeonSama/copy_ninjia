/**
 * 广告检测的准入闸（纯规则）。`docs/cn/04-invariants.md` 要求「待检所有权由 pendingAdMessages、
 * adDetectQueue 与 queuedAdDetectKeys 共同表达，三者必须同步增删」；本文件直接验证集中准入判定与这项不变量。
 */

import { describe, expect, test } from "bun:test";
import {
  admitAdRequeue,
  admitNonEmptyAdCandidate,
} from "../../packages/states/adDetect";

describe("投递闸 admitNonEmptyAdCandidate", () => {
  test("正常消息与入群名称候选接纳", () => {
    expect(admitNonEmptyAdCandidate(false, false, false)).toBe("accept");
    expect(admitNonEmptyAdCandidate(true, false, false)).toBe("accept");
  });

  test("自身 TTL 内刚处置过：普通账号与频道马甲都顺手删这一条", () => {
    // 禁言、只踢不封与 banChatSenderChat 都不撤回消息：跨线程空档里新发的广告不会被那次处罚带走，也没有第二次判定来删它。
    expect(admitNonEmptyAdCandidate(false, false, true)).toBe("deleteStraggler");
    expect(admitNonEmptyAdCandidate(true, false, true)).toBe("deleteStraggler");
  });

  test("已在永久黑名单：普通账号忽略（封禁撤回消息），频道马甲删这一条", () => {
    expect(admitNonEmptyAdCandidate(false, true, false)).toBe("ignore");
    expect(admitNonEmptyAdCandidate(false, true, true)).toBe("ignore");
    expect(admitNonEmptyAdCandidate(true, true, false)).toBe("deleteStraggler");
    expect(admitNonEmptyAdCandidate(true, true, true)).toBe("deleteStraggler");
  });
});

describe("排队闸 admitAdRequeue", () => {
  test("有未判定内容且不在任何表里 → 入队", () => {
    expect(admitAdRequeue(true, false, false)).toBe("enqueue");
  });

  test("没有未判定内容就不排队：重排一个判完的键只会白烧一次额度", () => {
    expect(admitAdRequeue(false, false, false)).toBe("skip");
  });

  test("已排队或在途 → 一律跳过", () => {
    expect(admitAdRequeue(true, true, false)).toBe("skip");
    expect(admitAdRequeue(true, false, true)).toBe("skip");
  });

  test("排队闸没有容量判据：队列每键最多一个位置，长度天然被待检硬顶兜住", () => {
    // 走到这一步的键已在 pendingAdMessages 里，容量已由待检硬顶判完。
    expect(admitAdRequeue(true, false, false)).toBe("enqueue");
  });
});
