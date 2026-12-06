/**
 * 合成语音 WAV 解析：只收单声道 16 bit PCM，逐块推进（含奇数长度补齐），
 * 越界、缺块与不支持的样本格式一律带原因拒绝。
 */

import { describe, expect, test } from "bun:test";
import { WAV_PCM16_SCALE } from "../../../../packages/consts/audio";
import { decodeWavPcm } from "../../../../packages/workers/aiChat/ai/utils/wavPcm";
import type { WavPcmDecodeFailure, WavPcmDecodeResult } from "../../../../packages/types/aiChat/voiceMessage";
import { dataChunk, fmtChunk, wav } from "../../../helpers/wav";
import type { WavChunk } from "../../../helpers/wav";

describe("decodeWavPcm", () => {
  test("单声道 16 bit PCM 归一到 [-1, 1)，并带回采样率", () => {
    const result: WavPcmDecodeResult = decodeWavPcm(wav([fmtChunk({ sampleRate: 24_000 }), dataChunk([0, 16_384, -32_768, 32_767])]));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.sampleRate).toBe(24_000);
    expect(Array.from(result.samples)).toEqual([0, 0.5, -1, 32_767 / WAV_PCM16_SCALE]);
  });

  test("偶数对齐快路径与奇数 byteOffset subarray 回退在全 65,536 个 int16 取值与极值上逐比特一致", () => {
    const totalValues: number = 65_536;
    const allInt16: number[] = new Array<number>(totalValues);
    const reference: Float32Array = new Float32Array(totalValues);
    for (let index: number = 0; index < totalValues; index++) {
      const sample: number = index - 32_768;
      allInt16[index] = sample;
      reference[index] = sample / WAV_PCM16_SCALE;
    }
    const referenceBits: Uint32Array = new Uint32Array(reference.buffer);
    const alignedWav: Uint8Array = wav([fmtChunk({ sampleRate: 24_000 }), dataChunk(allInt16)]);

    const evenPadded: Uint8Array = new Uint8Array(alignedWav.byteLength + 2);
    evenPadded.set(alignedWav, 2);
    const evenOffsetSubarray: Uint8Array = evenPadded.subarray(2);

    const oddPadded: Uint8Array = new Uint8Array(alignedWav.byteLength + 3);
    oddPadded.set(alignedWav, 1);
    const oddOffset1Subarray: Uint8Array = oddPadded.subarray(1, 1 + alignedWav.byteLength);
    const oddPadded3: Uint8Array = new Uint8Array(alignedWav.byteLength + 3);
    oddPadded3.set(alignedWav, 3);
    const oddOffset3Subarray: Uint8Array = oddPadded3.subarray(3);

    expect(alignedWav.byteOffset % 2).toBe(0);
    expect(evenOffsetSubarray.byteOffset % 2).toBe(0);
    expect(oddOffset1Subarray.byteOffset % 2).toBe(1);
    expect(oddOffset3Subarray.byteOffset % 2).toBe(1);

    for (const viewBytes of [alignedWav, evenOffsetSubarray, oddOffset1Subarray, oddOffset3Subarray]) {
      const decoded: WavPcmDecodeResult = decodeWavPcm(viewBytes);
      expect(decoded.ok).toBe(true);
      if (!decoded.ok) throw new Error(`unexpected failure: ${decoded.reason}`);
      expect(decoded.sampleRate).toBe(24_000);
      expect(decoded.samples.length).toBe(totalValues);
      // 极值与零值符号检查。
      expect(decoded.samples[0]).toBe(-1);
      expect(decoded.samples[32_767]).toBe(-1 / WAV_PCM16_SCALE);
      expect(Object.is(decoded.samples[32_768], 0)).toBe(true);
      expect(decoded.samples[32_769]).toBe(1 / WAV_PCM16_SCALE);
      expect(decoded.samples[65_535]).toBe(32_767 / WAV_PCM16_SCALE);
      // 全 65,536 个 int16 的 IEEE-754 float32 位模式逐比特一致。
      const decodedBits: Uint32Array = new Uint32Array(
        decoded.samples.buffer,
        decoded.samples.byteOffset,
        decoded.samples.length
      );
      expect(decodedBits).toEqual(referenceBits);
    }
  });

  test("奇数长度 data 块在偶数对齐与奇数 byteOffset 视图下均舍弃末尾单字节并解码一致", () => {
    const rawBody: Uint8Array = new Uint8Array(5);
    const view: DataView = new DataView(rawBody.buffer);
    view.setInt16(0, -32_768, true);
    view.setInt16(2, 32_767, true);
    rawBody[4] = 0x7f;
    const aligned: Uint8Array = wav([fmtChunk({ sampleRate: 16_000 }), { id: "data", body: rawBody }]);
    const oddPadded: Uint8Array = new Uint8Array(aligned.byteLength + 1);
    oddPadded.set(aligned, 1);
    const oddView: Uint8Array = oddPadded.subarray(1);

    for (const candidate of [aligned, oddView]) {
      const result: WavPcmDecodeResult = decodeWavPcm(candidate);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(`unexpected failure: ${result.reason}`);
      expect(result.sampleRate).toBe(16_000);
      expect(Array.from(result.samples)).toEqual([-1, 32_767 / WAV_PCM16_SCALE]);
    }
  });

  test("跳过奇数长度的其它子块及其补齐字节", () => {
    const list: WavChunk = { id: "LIST", body: new Uint8Array([1, 2, 3]) };
    const result: WavPcmDecodeResult = decodeWavPcm(wav([fmtChunk({ sampleRate: 16_000 }), list, dataChunk([100])]));
    expect(result.ok && result.samples.length).toBe(1);
  });

  test("字节视图带偏移时按视图读取", () => {
    const inner: Uint8Array = wav([fmtChunk({ sampleRate: 8_000 }), dataChunk([1, 2])]);
    const padded: Uint8Array = new Uint8Array(inner.byteLength + 3);
    padded.set(inner, 3);
    const result: WavPcmDecodeResult = decodeWavPcm(padded.subarray(3));
    expect(result.ok && result.sampleRate).toBe(8_000);
  });

  test.each([
    ["not a RIFF/WAVE container", new Uint8Array([1, 2, 3])],
    ["not a RIFF/WAVE container", wav([fmtChunk({ sampleRate: 24_000 }), dataChunk([1])], "AVI ")],
    ["unsupported sample format", wav([fmtChunk({ sampleRate: 24_000, channels: 2 }), dataChunk([1])])],
    ["unsupported sample format", wav([fmtChunk({ sampleRate: 24_000, bits: 8 }), dataChunk([1])])],
    ["unsupported sample format", wav([fmtChunk({ sampleRate: 24_000, format: 3 }), dataChunk([1])])],
    ["unsupported sample format", wav([fmtChunk({ sampleRate: 0 }), dataChunk([1])])],
    ["unsupported sample format", wav([{ id: "fmt ", body: new Uint8Array(8) }, dataChunk([1])])],
    ["missing fmt chunk", wav([dataChunk([1])])],
    ["missing fmt chunk", wav([])],
    ["missing data chunk", wav([fmtChunk({ sampleRate: 24_000 })])],
    ["truncated chunk", wav([fmtChunk({ sampleRate: 24_000 }), { ...dataChunk([1]), declaredSize: 400 }])],
    ["empty audio", wav([fmtChunk({ sampleRate: 24_000 }), { id: "data", body: new Uint8Array(1) }])],
  ] as const)("拒绝：%s", (reason: WavPcmDecodeFailure, bytes: Uint8Array) => {
    expect(decodeWavPcm(bytes)).toEqual({ ok: false, reason });
  });
});
