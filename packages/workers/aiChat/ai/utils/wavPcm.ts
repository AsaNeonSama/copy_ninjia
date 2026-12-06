/**
 * 合成语音的 RIFF/WAVE 容器解析：校验单声道整数 PCM 格式子块并提取归一化浮点样本与采样率。
 */

import {
  WAV_CHUNK_HEADER_BYTES,
  WAV_FMT_MIN_BYTES,
  WAV_FORMAT_PCM,
  WAV_MONO_CHANNELS,
  WAV_PCM16_BITS,
  WAV_PCM16_SCALE,
  WAV_RIFF_HEADER_BYTES,
} from "../../../../consts/audio";
import type { WavPcmDecodeResult } from "../../../../types/aiChat/voiceMessage";

/** 当前运行宿主是否为小端序；小端且样本起始字节按 2 字节对齐时可直接经 `Int16Array` 读取 PCM 样本。 */
const IS_LITTLE_ENDIAN: boolean = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/**
 * 读取四字符 ASCII 块标识。
 * @param view 绑定到 WAV 字节缓冲的 DataView。
 * @param offset 起始字节偏移。
 * @returns 4 字符 ASCII 块标识字符串。
 */
function fourCc(view: DataView, offset: number): string {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3)
  );
}

/**
 * 解析单声道 PCM WAV 字节流，返回归一化样本与采样率或失败原因。
 * @param bytes RIFF/WAVE 音频字节流。
 * @returns 归一化浮点 PCM 样本与采样率，或带具体原因的失败结果。
 */
export function decodeWavPcm(bytes: Uint8Array): WavPcmDecodeResult {
  const view: DataView = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    bytes.byteLength < WAV_RIFF_HEADER_BYTES ||
    fourCc(view, 0) !== "RIFF" ||
    fourCc(view, 8) !== "WAVE"
  ) {
    return { ok: false, reason: "not a RIFF/WAVE container" };
  }
  let sampleRate: number = 0;
  let offset: number = WAV_RIFF_HEADER_BYTES;
  while (offset + WAV_CHUNK_HEADER_BYTES <= bytes.byteLength) {
    const id: string = fourCc(view, offset);
    const size: number = view.getUint32(offset + 4, true);
    const bodyStart: number = offset + WAV_CHUNK_HEADER_BYTES;
    if (bodyStart + size > bytes.byteLength) return { ok: false, reason: "truncated chunk" };
    if (id === "fmt ") {
      if (size < WAV_FMT_MIN_BYTES) return { ok: false, reason: "unsupported sample format" };
      const format: number = view.getUint16(bodyStart, true);
      const channels: number = view.getUint16(bodyStart + 2, true);
      const bits: number = view.getUint16(bodyStart + 14, true);
      sampleRate = view.getUint32(bodyStart + 4, true);
      if (
        format !== WAV_FORMAT_PCM ||
        channels !== WAV_MONO_CHANNELS ||
        bits !== WAV_PCM16_BITS ||
        sampleRate === 0
      ) {
        return { ok: false, reason: "unsupported sample format" };
      }
    } else if (id === "data") {
      if (sampleRate === 0) return { ok: false, reason: "missing fmt chunk" };
      const count: number = size >> 1;
      if (count === 0) return { ok: false, reason: "empty audio" };
      const samples: Float32Array = new Float32Array(count);
      const invScale: number = 1 / WAV_PCM16_SCALE;
      const pcmByteOffset: number = bytes.byteOffset + bodyStart;
      if (IS_LITTLE_ENDIAN && pcmByteOffset % 2 === 0) {
        const pcm: Int16Array = new Int16Array(bytes.buffer, pcmByteOffset, count);
        for (let index: number = 0; index < count; index++) {
          samples[index] = pcm[index]! * invScale;
        }
      } else {
        for (let index: number = 0; index < count; index++) {
          samples[index] = view.getInt16(bodyStart + index * 2, true) * invScale;
        }
      }
      return { ok: true, samples, sampleRate };
    }
    offset = bodyStart + size + (size & 1);
  }
  return { ok: false, reason: sampleRate === 0 ? "missing fmt chunk" : "missing data chunk" };
}
