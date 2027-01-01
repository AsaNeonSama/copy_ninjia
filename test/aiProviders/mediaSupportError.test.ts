/**
 * `packages/aiProviders/mediaSupportError.ts` 单元测试：覆盖数值状态码提取、
 * 明确不支持模态错误判定与单文件格式损坏排除边界。
 */

import { describe, expect, test } from "bun:test";
import {
  isExplicitUnsupportedMediaError,
  numericErrorStatus,
} from "../../packages/aiProviders/mediaSupportError";

describe("aiProviders/mediaSupportError", () => {
  test("numericErrorStatus 仅提取对象上的数值 status 字段", () => {
    expect(numericErrorStatus(null)).toBeUndefined();
    expect(numericErrorStatus(undefined)).toBeUndefined();
    expect(numericErrorStatus("400")).toBeUndefined();
    expect(numericErrorStatus({ status: "400" })).toBeUndefined();
    expect(numericErrorStatus({ status: 422 })).toBe(422);
  });

  test("isExplicitUnsupportedMediaError 区分模型不支持模态与非目标状态码/单文件损坏", () => {
    expect(isExplicitUnsupportedMediaError(400, "This model does not support image input.")).toBeTrue();
    expect(isExplicitUnsupportedMediaError(415, "Unsupported audio modality for this endpoint.")).toBeTrue();
    expect(isExplicitUnsupportedMediaError(422, "Model is not capable of vision input type.")).toBeTrue();
    expect(isExplicitUnsupportedMediaError(400, "Model cannot process voice content type.")).toBeTrue();

    // 非 400/415/422 状态码一律不判为确定性不支持。
    expect(isExplicitUnsupportedMediaError(500, "This model does not support image input.")).toBeFalse();
    expect(isExplicitUnsupportedMediaError(undefined, "This model does not support image input.")).toBeFalse();

    // 单份文件损坏或尺寸/编码错误必须排除。
    expect(isExplicitUnsupportedMediaError(400, "Corrupted image file is not supported.")).toBeFalse();

    // 缺少否定能力词或缺少模态关键词时返回 false。
    expect(isExplicitUnsupportedMediaError(400, "Model image request failed temporarily.")).toBeFalse();
    expect(isExplicitUnsupportedMediaError(400, "This model does not support JSON mode.")).toBeFalse();
  });
});
