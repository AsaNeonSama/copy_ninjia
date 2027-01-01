/**
 * `packages/aiProviders/finishDetails.ts` 单元测试：覆盖空值直返、正常序列化、
 * 超长截断（`AI_FINISH_DETAILS_MAX_CHARS`）与不可序列化值兜底标记。
 */

import { describe, expect, test } from "bun:test";
import { finishDetailsJson } from "../../packages/aiProviders/finishDetails";
import { AI_FINISH_DETAILS_MAX_CHARS } from "../../packages/consts/aiChat/provider";

describe("aiProviders/finishDetails", () => {
  test("undefined 与 null 直接返回 undefined", () => {
    expect(finishDetailsJson(undefined)).toBeUndefined();
    expect(finishDetailsJson(null)).toBeUndefined();
  });

  test("普通对象、数组与标量按 JSON 序列化并按 AI_FINISH_DETAILS_MAX_CHARS 截断", () => {
    expect(finishDetailsJson({ reason: "safety", score: 0.9 })).toBe('{"reason":"safety","score":0.9}');
    expect(finishDetailsJson(["a", 1, true])).toBe('["a",1,true]');
    expect(finishDetailsJson(42)).toBe("42");

    const huge: { readonly payload: string } = { payload: "x".repeat(AI_FINISH_DETAILS_MAX_CHARS * 2) };
    const encoded: string | undefined = finishDetailsJson(huge);
    expect(encoded).toBeDefined();
    expect(encoded!.length).toBe(AI_FINISH_DETAILS_MAX_CHARS);
    expect(encoded!.startsWith('{"payload":"xxx')).toBeTrue();
  });

  test("循环引用、BigInt 与 JSON.stringify 返回 undefined 的值退回类型标记串", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(finishDetailsJson(circular)).toBe("[unserializable object]");
    expect(finishDetailsJson(123n)).toBe("[unserializable bigint]");
    expect(finishDetailsJson((): void => {})).toBe("[unserializable function]");
    expect(finishDetailsJson(Symbol("detail"))).toBe("[unserializable symbol]");
  });
});
