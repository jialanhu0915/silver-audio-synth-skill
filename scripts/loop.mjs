#!/usr/bin/env node
/*
 * loop.mjs — 把带尾音的渲染结果折成可无缝循环的 WAV。
 *
 * 用法：
 *   node scripts/loop.mjs <in.wav> <out.wav> <循环秒数>
 *
 * 做法：取前 N 秒为循环体，把 N 秒之后的尾音按样本加回开头，
 * 让接缝处的余音自然延续；输出长度正好 N 秒。
 */
import fs from 'node:fs';
import path from 'node:path';

function readWav(file) {
  const buf = fs.readFileSync(file);
  if (buf.toString('ascii', 0, 4) !== 'RIFF') throw new Error('不是 WAV: ' + file);
  const channels = buf.readUInt16LE(22);
  if (channels !== 1) throw new Error('只支持单声道 WAV（当前 ' + channels + ' 声道）');
  const sr = buf.readUInt32LE(24);
  const frames = Math.floor(buf.readUInt32LE(40) / 2);
  const data = new Float32Array(frames);
  for (let i = 0; i < frames; i++) data[i] = buf.readInt16LE(44 + i * 2) / 32768;
  return { data, sr };
}

function writeWav(file, samples, sr) {
  const pcm = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32767))), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + samples.length * 2, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sr, 24);
  header.writeUInt32LE(sr * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(samples.length * 2, 40);
  fs.writeFileSync(file, Buffer.concat([header, pcm]));
}

const [inPath, outPath, secArg] = process.argv.slice(2);
if (!inPath || !outPath || !Number.isFinite(Number(secArg))) {
  console.error('用法: node scripts/loop.mjs <in.wav> <out.wav> <循环秒数>');
  process.exit(2);
}

const { data, sr } = readWav(inPath);
const loopN = Math.round(Number(secArg) * sr);
if (loopN <= 0 || loopN >= data.length) {
  console.error('循环长度必须在 0 和文件时长之间：' + (data.length / sr).toFixed(2) + ' s');
  process.exit(2);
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

const resolved = path.resolve(outPath);
fs.mkdirSync(path.dirname(resolved), { recursive: true });
writeWav(resolved, out, sr);

console.log('循环体 ' + (loopN / sr).toFixed(3) + ' s · 折回尾音 ' + (tailLen / sr).toFixed(3) + ' s');
console.log('接缝级差 ' + seam.toFixed(5) + ' · 文件内部最大级差 ' + maxStep.toFixed(5) + (seam <= maxStep ? '（接缝不突出）' : '（接缝偏大，检查尾音）'));
console.log('已写入 ' + outPath);
