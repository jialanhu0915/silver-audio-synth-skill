#!/usr/bin/env node
/*
 * loop.mjs — 把带尾音的渲染结果折成可无缝循环的 WAV。
 *
 * 用法：
 *   node scripts/loop.mjs <in.wav> <out.wav> <循环秒数>
 *
 * 也可以被 synth.mjs 复用（loopBars 元数据）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function readWavChannels(file) {
  const buf = fs.readFileSync(file);
  if (buf.toString('ascii', 0, 4) !== 'RIFF') throw new Error('不是 WAV: ' + file);
  const channels = buf.readUInt16LE(22);
  const sr = buf.readUInt32LE(24);
  const frames = Math.floor(buf.readUInt32LE(40) / 2 / channels);
  const data = [];
  for (let c = 0; c < channels; c++) data.push(new Float32Array(frames));
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < channels; c++) {
      data[c][i] = buf.readInt16LE(44 + (i * channels + c) * 2) / 32768;
    }
  }
  return { channels: data, sr };
}

export function writeWavChannels(file, channels, sr) {
  const ch = channels.length;
  const frames = channels[0].length;
  const pcm = Buffer.alloc(frames * ch * 2);
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < ch; c++) {
      const v = Math.max(-32768, Math.min(32767, Math.round(channels[c][i] * 32767)));
      pcm.writeInt16LE(v, (i * ch + c) * 2);
    }
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(ch, 22);
  header.writeUInt32LE(sr, 24);
  header.writeUInt32LE(sr * ch * 2, 28);
  header.writeUInt16LE(ch * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  const resolved = path.resolve(file);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, Buffer.concat([header, pcm]));
}

export function writeWav(file, samples, sr) {
  writeWavChannels(file, [samples], sr);
}

export function foldLoopSingle(data, sr, loopSeconds) {
  const loopN = Math.round(loopSeconds * sr);
  if (loopN <= 0 || loopN >= data.length) {
    throw new Error('循环长度必须在 0 和文件时长之间：' + (data.length / sr).toFixed(2) + ' s');
  }
  const out = new Float32Array(loopN);
  out.set(data.subarray(0, loopN));
  const tailLen = Math.min(data.length - loopN, loopN);
  for (let j = 0; j < tailLen; j++) out[j] += data[loopN + j];

  let peak = 0;
  for (let i = 0; i < loopN; i++) peak = Math.max(peak, Math.abs(out[i]));
  if (peak > 0.999) {
    const k = 0.999 / peak;
    for (let i = 0; i < loopN; i++) out[i] *= k;
  }

  let maxStep = 0;
  for (let i = 1; i < loopN; i++) maxStep = Math.max(maxStep, Math.abs(out[i] - out[i - 1]));
  const seam = Math.abs(out[loopN - 1] - out[0]);
  return { samples: out, tailLen, seam, maxStep };
}

export function foldLoop(data, sr, loopSeconds) {
  return foldLoopSingle(data, sr, loopSeconds);
}

const [inPath, outPath, secArg] = process.argv.slice(2);
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isMain) {
  if (!inPath || !outPath || !Number.isFinite(Number(secArg))) {
    console.error('用法: node scripts/loop.mjs <in.wav> <out.wav> <循环秒数>');
    process.exit(2);
  }
  const { channels, sr } = readWavChannels(inPath);
  const folded = channels.map((c) => foldLoopSingle(c, sr, Number(secArg)));
  writeWavChannels(path.resolve(outPath), folded.map((f) => f.samples), sr);
  const f0 = folded[0];
  console.log('循环体 ' + (f0.samples.length / sr).toFixed(3) + ' s · 折回尾音 ' + (f0.tailLen / sr).toFixed(3) + ' s');
  console.log('接缝级差 ' + f0.seam.toFixed(5) + ' · 文件内部最大级差 ' + f0.maxStep.toFixed(5) + (f0.seam <= f0.maxStep ? '（接缝不突出）' : '（接缝偏大，检查尾音）'));
  console.log('已写入 ' + outPath);
}
