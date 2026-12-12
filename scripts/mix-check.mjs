#!/usr/bin/env node
/*
 * mix-check.mjs — 混音体检：频段占比、频谱重心、峰值/crest、立体声宽度。
 *
 * 用法：
 *   node scripts/mix-check.mjs <out.wav>
 *
 * 目标不是“绝对正确”，而是把“糊、闷、低频像噪音”变成可测的数字：
 *   - 120–500 Hz（浑浊区）占比 ≤ 52%
 *   - 1 kHz 以上占比 ≥ 10%
 *   - 频谱重心 ≥ 550 Hz
 *   - 峰值 ≤ 0.99，-2 dBFS 以下不削波
 *   - crest（峰值/RMS）2–12，避免过度压缩
 */
import fs from 'node:fs';

function readWav(file) {
  const buf = fs.readFileSync(file);
  if (buf.toString('ascii', 0, 4) !== 'RIFF') throw new Error('不是 WAV: ' + file);
  const ch = buf.readUInt16LE(22);
  const sr = buf.readUInt32LE(24);
  const frames = Math.floor(buf.readUInt32LE(40) / 2 / ch);
  const channels = [];
  for (let c = 0; c < ch; c++) channels.push(new Float32Array(frames));
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < ch; c++) channels[c][i] = buf.readInt16LE(44 + (i * ch + c) * 2) / 32768;
  }
  return { channels, sr };
}

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr0 = Math.cos(ang), wi0 = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wr = 1, wi = 0;
      for (let j = 0; j < len / 2; j++) {
        const uR = re[i + j], uI = im[i + j];
        const vR = re[i + j + len / 2] * wr - im[i + j + len / 2] * wi;
        const vI = re[i + j + len / 2] * wi + im[i + j + len / 2] * wr;
        re[i + j] = uR + vR; im[i + j] = uI + vI;
        re[i + j + len / 2] = uR - vR; im[i + j + len / 2] = uI - vI;
        const nwr = wr * wr0 - wi * wi0;
        wi = wr * wi0 + wi * wr0; wr = nwr;
      }
    }
  }
}

const file = process.argv[2];
if (!file) {
  console.error('用法: node scripts/mix-check.mjs <out.wav>');
  process.exit(2);
}
const { channels, sr } = readWav(file);
const mono = new Float32Array(channels[0].length);
for (let i = 0; i < mono.length; i++) {
  let a = 0;
  for (const c of channels) a += c[i];
  mono[i] = a / channels.length;
}

const N = 4096;
const hop = 2048;
const bands = [[20, 60], [60, 120], [120, 250], [250, 500], [500, 1000], [1000, 2000], [2000, 4000], [4000, 12000]];
const energy = new Array(bands.length).fill(0);
let centroidNum = 0, centroidDen = 0;
for (let start = 0; start + N <= mono.length; start += hop) {
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let i = 0; i < N; i++) re[i] = mono[start + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1)));
  fft(re, im);
  for (let k = 1; k < N / 2; k++) {
    const f = (k * sr) / N;
    const p = re[k] * re[k] + im[k] * im[k];
    centroidNum += f * p;
    centroidDen += p;
    for (let bi = 0; bi < bands.length; bi++) {
      if (f >= bands[bi][0] && f < bands[bi][1]) { energy[bi] += p; break; }
    }
  }
}
const total = energy.reduce((a, b) => a + b, 0);
const shares = energy.map((e) => (e / total) * 100);
const centroid = centroidNum / centroidDen;

let peak = 0, rms = 0;
for (const c of channels) {
  for (let i = 0; i < c.length; i++) {
    peak = Math.max(peak, Math.abs(c[i]));
    rms += c[i] * c[i];
  }
}
rms = Math.sqrt(rms / (channels.length * channels[0].length));
const crest = rms > 0 ? peak / rms : 0;

let width = 0;
if (channels.length === 2) {
  let mid = 0, side = 0;
  for (let i = 0; i < channels[0].length; i++) {
    const m = (channels[0][i] + channels[1][i]) / 2;
    const s = (channels[0][i] - channels[1][i]) / 2;
    mid += m * m;
    side += s * s;
  }
  width = mid > 0 ? Math.sqrt(side / mid) : 0;
}

const mud = shares[2] + shares[3];
const high = shares[5] + shares[6] + shares[7];
const reasons = [];
if (peak > 0.99) reasons.push('削波');
if (peak < 0.02) reasons.push('过轻');
if (mud > 52) reasons.push('120–500 Hz 过重（' + mud.toFixed(0) + '%）');
if (high < 10) reasons.push('1 kHz 以上偏少（' + high.toFixed(0) + '%）');
if (centroid < 550) reasons.push('重心偏低（' + centroid.toFixed(0) + ' Hz）');
if (crest < 2 || crest > 12) reasons.push('crest 异常（' + crest.toFixed(1) + '）');

console.log('频段占比：');
bands.forEach((b, i) => console.log('  ' + (b[0] + '–' + b[1] + ' Hz').padEnd(12) + shares[i].toFixed(1) + '%'));
console.log('频谱重心 ' + centroid.toFixed(0) + ' Hz');
console.log('峰值 ' + peak.toFixed(3) + ' · RMS ' + rms.toFixed(3) + ' · crest ' + crest.toFixed(1));
console.log('立体声宽度 ' + (channels.length === 2 ? width.toFixed(2) : '单声道'));
console.log(reasons.length ? 'FAIL：' + reasons.join('、') : 'PASS：频段与动态在阈值内');
process.exit(reasons.length ? 1 : 0);
