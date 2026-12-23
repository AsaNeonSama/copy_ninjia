import { PUBLIC_PROFILE_PAGE_MAX_DOWNLOAD_BYTES } from "../../../packages/consts/telegram";
import { MEDIA_MAX_DOWNLOAD_BYTES } from "../../../packages/consts/aiChat/media";
import { readBoundedResponseBytes } from "../../../packages/libs/boundedResponse";
import type { BoundedResponseResult } from "../../../packages/libs/boundedResponse";
import type { Scenario } from "./types";

/**
 * 按固定输入分别测量空块、细碎块及正常响应，逐响应核对内容及锁释放。
 *
 * @param shape 响应流分块形态
 * @returns 有界响应字节读取热路径场景定义
 */
export function boundedResponseScenario(shape: "empty" | "tiny" | "small" | "normal" | "large"): Scenario {
  const chunkBytes: number = shape === "empty" ? 0 : shape === "tiny" ? 1 : shape === "small" ? 1_024 : 65_536;
  const rawBytes: number = shape === "empty" ? 0 : shape === "tiny" ? PUBLIC_PROFILE_PAGE_MAX_DOWNLOAD_BYTES / 8 : shape === "small" ? chunkBytes : shape === "large" ? MEDIA_MAX_DOWNLOAD_BYTES : PUBLIC_PROFILE_PAGE_MAX_DOWNLOAD_BYTES;
  const chunkCount: number = shape === "empty" ? PUBLIC_PROFILE_PAGE_MAX_DOWNLOAD_BYTES / 8 : Math.floor(rawBytes / chunkBytes);
  const bytes: number = shape === "empty" ? 0 : chunkCount * chunkBytes;
  return {
    iterations: shape === "empty" || shape === "tiny" ? 3 : shape === "small" ? 1_000 : shape === "large" ? 10 : 100,
    warmupIterations: shape === "empty" || shape === "tiny" ? 10 : shape === "large" ? 100 : 1_000,
    profileRequiresOptimizedJit: false,
    run: async (iterations: number): Promise<number> => {
      let checksum: number = 0;
      for (let index: number = 0; index < iterations; index++) {
        let remaining: number = chunkCount;
        const response: Response = new Response(new ReadableStream<Uint8Array>({
          /**
           * 按剩余块数向可读流推入固定大小的字节块，耗尽时关闭流。
           *
           * @param controller 可读流默认控制器
           */
          pull(controller: ReadableStreamDefaultController<Uint8Array>): void {
            if (remaining === 0) { controller.close(); return; }
            remaining--;
            controller.enqueue(new Uint8Array(chunkBytes).fill(remaining % 251));
          },
        }));
        const result: BoundedResponseResult = await readBoundedResponseBytes(response, bytes);
        if (!result.ok || result.bytes.byteLength !== bytes || remaining !== 0 || response.body?.locked) throw new Error("Bounded response did not consume and release the fixture.");
        for (let offset: number = 0; offset < bytes; offset += chunkBytes) {
          const expected: number = (chunkCount - offset / chunkBytes - 1) % 251;
          if (result.bytes[offset] !== expected || result.bytes[offset + chunkBytes - 1] !== expected) throw new Error("Bounded response changed chunk order or content.");
        }
        checksum += result.bytes.byteLength + (result.bytes[0] ?? 0);
      }
      return checksum;
    },
    probes: { readBoundedResponseBytes },
  };
}
