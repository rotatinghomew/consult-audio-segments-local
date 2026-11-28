// 单声道 16-bit PCM WAV 的读取、时间轴拼装与切片。
// 块在同一会话内可能有重叠；重叠时段来自同一次录音，拼装时只取一份。

import { readFile } from 'node:fs/promises';
import { sha256 } from './crypto.js';
import { intersection, union } from './time.js';

export const SAMPLE_RATE = 8000;
export const BYTES_PER_SAMPLE = 2;
const HEADER_BYTES = 44;

export function parseWav(bytes, label = 'WAV') {
  if (bytes.length < HEADER_BYTES) throw new Error(`${label}: 文件过短`);
  if (bytes.subarray(0, 4).toString() !== 'RIFF' || bytes.subarray(8, 12).toString() !== 'WAVE') {
    throw new Error(`${label}: 不是 RIFF/WAVE`);
  }
  if (bytes.subarray(12, 16).toString() !== 'fmt ' || bytes.readUInt32LE(16) !== 16) {
    throw new Error(`${label}: 不支持的 fmt 段`);
  }
  const audioFormat = bytes.readUInt16LE(20);
  const channels = bytes.readUInt16LE(22);
  const sampleRate = bytes.readUInt32LE(24);
  const bitsPerSample = bytes.readUInt16LE(34);
  if (audioFormat !== 1 || channels !== 1 || sampleRate !== SAMPLE_RATE || bitsPerSample !== 16) {
    throw new Error(
      `${label}: 只接受单声道 16-bit PCM ${SAMPLE_RATE} Hz（收到 fmt=${audioFormat} ch=${channels} sr=${sampleRate} bits=${bitsPerSample}）`,
    );
  }
  if (bytes.subarray(36, 40).toString() !== 'data') throw new Error(`${label}: 缺少 data 段`);
  const dataSize = bytes.readUInt32LE(40);
  if (HEADER_BYTES + dataSize > bytes.length) throw new Error(`${label}: data 段长度超出文件`);
  return {
    sampleRate,
    data: bytes.subarray(HEADER_BYTES, HEADER_BYTES + dataSize),
    durationMs: dataSize / BYTES_PER_SAMPLE / (SAMPLE_RATE / 1000),
  };
}

export function encodeWav(pcm) {
  const header = Buffer.alloc(HEADER_BYTES);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * BYTES_PER_SAMPLE, 28);
  header.writeUInt16LE(BYTES_PER_SAMPLE, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** 按清单加载并校验块；重叠时逐样本核对，不一致即拒绝猜测。 */
export async function loadBlocks(manifest, readBytes) {
  const blocks = [];
  for (const entry of manifest) {
    const bytes = await readBytes(entry.path);
    const digest = sha256(bytes);
    if (entry.sha256 && digest !== entry.sha256) {
      throw new Error(`块 ${entry.path} 摘要不符（期望 ${entry.sha256}，实为 ${digest}）`);
    }
    const wav = parseWav(bytes, entry.path);
    if (entry.durationMs != null && wav.durationMs !== entry.durationMs) {
      throw new Error(`块 ${entry.path} 时长与清单不符`);
    }
    blocks.push({
      path: entry.path,
      session: entry.session,
      startMs: entry.startMs,
      durationMs: wav.durationMs,
      endMs: entry.startMs + wav.durationMs,
      sha256: digest,
      bytes,
      data: wav.data,
    });
  }
  return blocks;
}

/**
 * 把同一会话的块拼成一条绝对时间轴。
 * 重叠时段若逐样本一致则只保留一份；不一致说明块来源冲突，必须人工核对。
 */
export function composeTimeline(blocks, session) {
  const own = blocks
    .filter(b => b.session === session)
    .map(b => ({ ...b, endMs: b.endMs ?? b.startMs + b.durationMs }))
    .sort((a, b) => a.startMs - b.startMs);
  if (own.length === 0) throw new Error(`会话 ${session} 没有音频块`);

  // 逐段建立时间轴：以采样为单位。
  const startMs = Math.min(...own.map(b => b.startMs));
  const endMs = Math.max(...own.map(b => b.endMs));
  const totalSamples = (endMs - startMs) * (SAMPLE_RATE / 1000);
  const canvas = Buffer.alloc(totalSamples * BYTES_PER_SAMPLE);
  const filled = new Uint8Array(totalSamples);

  const conflicts = [];
  for (const block of own) {
    const offsetMs = block.startMs - startMs;
    const firstSample = offsetMs * (SAMPLE_RATE / 1000);
    for (let i = 0; i < block.data.length / BYTES_PER_SAMPLE; i++) {
      const value = block.data.readInt16LE(i * 2);
      const at = firstSample + i;
      if (!filled[at]) {
        canvas.writeInt16LE(value, at * 2);
        filled[at] = 1;
      } else if (canvas.readInt16LE(at * 2) !== value) {
        const t = startMs + Math.floor(at / (SAMPLE_RATE / 1000));
        if (conflicts.length < 8) conflicts.push(t);
      }
    }
  }
  if (conflicts.length > 0) {
    throw new Error(
      `会话 ${session} 的音频块在重叠处逐样本不一致（例如 ${conflicts[0]} ms），无法确定原音，需人工核对`,
    );
  }

  return { session, startMs, endMs, data: canvas.subarray(0, totalSamples * BYTES_PER_SAMPLE) };
}

/**
 * 从时间轴取允许的片段，按原时间顺序拼接。遮蔽与未覆盖时段都会留下记录。
 * @param {object} timeline
 * @param {Array<[number, number]>} allowed 已合并的允许区间
 * @returns {{ pcm: Buffer, segments: Array, masked: Array<[number,number]> }}
 */
export function cutTimeline(timeline, allowed) {
  const coverage = [timeline.startMs, timeline.endMs];
  const segments = [];
  const masked = [];
  const pcmParts = [];
  let outputSamples = 0;

  for (const range of union(allowed)) {
    const clipped = intersection(range, coverage);
    if (!clipped) {
      masked.push(range.slice());
      continue;
    }
    if (clipped[0] > range[0] || clipped[1] < range[1]) {
      if (range[0] < clipped[0]) masked.push([range[0], clipped[0]]);
      if (clipped[1] < range[1]) masked.push([clipped[1], range[1]]);
    }
    const startSample = (clipped[0] - timeline.startMs) * (SAMPLE_RATE / 1000);
    const endSample = (clipped[1] - timeline.startMs) * (SAMPLE_RATE / 1000);
    const part = timeline.data.subarray(startSample * BYTES_PER_SAMPLE, endSample * BYTES_PER_SAMPLE);
    if (part.length === 0) continue;
    const durationMs = part.length / BYTES_PER_SAMPLE / (SAMPLE_RATE / 1000);
    segments.push({
      sourceRange: clipped,
      outputRange: [outputSamples / (SAMPLE_RATE / 1000), outputSamples / (SAMPLE_RATE / 1000) + durationMs],
    });
    pcmParts.push(part);
    outputSamples += part.length / BYTES_PER_SAMPLE;
  }

  const pcm = Buffer.concat(pcmParts);
  return {
    pcm,
    segments,
    masked: union(masked),
    durationMs: pcm.length / BYTES_PER_SAMPLE / (SAMPLE_RATE / 1000),
  };
}
