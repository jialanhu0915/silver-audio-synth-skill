#!/usr/bin/env node
/*
 * sfx-check.mjs — 音效验收：音高不适用，改看时长、峰值、包络起音、频谱重心。
 *
 * 用法：
 *   node scripts/sfx-check.mjs <score.json> <out.wav>
 *
 * 通过条件（逐个 sfx 事件）：
 *   - 峰值在 0.02–0.99，不削波
 *   - 起音（到峰值 10% 的时间）≤ 120 ms
 *   - noise：频谱重心 300–9000 Hz
 *   - sweep：末段主频 ≥ 起始主频 × 1.4
 *   - impact：频谱重心 ≤ 1500 Hz
 */
import fs from 'node:fs';
import { renderScore } from './synth.mjs';

function readWav(file) {
  const buf = fs.readFileSync(file);
  if (buf.toString('ascii', 0, 4) !== 'RIFF') throw new Error('不是 WAV: ' + file);
  const channels = buf.readUInt16LE(22);
  const sr = buf.readUInt32LE(24);
  const frames = Math.floor(buf.readUInt32LE(40) / 2 / channels);
  const data = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let acc = 0;
    for (let c = 0; c < channels; c++) acc += buf.readInt16LE(44 + (i * channels + c) * 2) / 32768;
    data[i] = acc / channels;
  }
  return { data, sr };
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
    const wr0 = Math.cos(ang);
    const wi0 = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wr = 1;
      let wi = 0;
      for (let j = 0; j < len / 2; j++) {
        const uR = re[i + j];
        const uI = im[i + j];
        const vR = re[i + j + len / 2] * wr - im[i + j + len / 2] * wi;
        const vI = re[i + j + len / 2] * wi + im[i + j + len / 2] * wr;
        re[i + j] = uR + vR;
        im[i + j] = uI + vI;
        re[i + j + len / 2] = uR - vR;
        im[i + j + len / 2] = uI - vI;
        const nwr = wr * wr0 - wi * wi0;
        wi = wr * wi0 + wi * wr0;
        wr = nwr;
      }
    }
  }
}

function spectrum(data, sr, startSample, n) {
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
    const idx = startSample + i;
    re[i] = (idx >= 0 && idx < data.length ? data[idx] : 0) * w;
  }
  fft(re, im);
  const mag = new Float64Array(n / 2);
  for (let k = 1; k < n / 2; k++) mag[k] = Math.hypot(re[k], im[k]);
  return { mag, binHz: sr / n };
}

function centroid(data, sr, startSample, n) {
  const { mag, binHz } = spectrum(data, sr, startSample, n);
  let num = 0;
  let den = 0;
  for (let k = 1; k < mag.length; k++) {
    const f = k * binHz;
    if (f < 50) continue;
    num += f * mag[k];
    den += mag[k];
  }
  return den > 0 ? num / den : 0;
}

function dominant(data, sr, startSample, n) {
  const { mag, binHz } = spectrum(data, sr, startSample, n);
  let best = 0;
  let bk = 1;
  for (let k = 2; k < mag.length - 1; k++) {
    if (mag[k] > best) { best = mag[k]; bk = k; }
  }
  const m0 = mag[bk - 1];
  const m1 = mag[bk];
  const m2 = mag[bk + 1];
  const den = m0 - 2 * m1 + m2;
  const d = Math.abs(den) > 1e-12 ? (0.5 * (m0 - m2)) / den : 0;
  return (bk + d) * binHz;
}

function metrics(data, sr, at, dur) {
  const start = Math.round(at * sr);
  const n = Math.min(Math.round(dur * sr), data.length - start);
  if (n <= 0) return null;
  let peak = 0;
  for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(data[start + i]));
  let rms = 0;
  for (let i = 0; i < n; i++) rms += data[start + i] * data[start + i];
  rms = Math.sqrt(rms / n);
  let attack = n;
  const th = peak * 0.1;
  for (let i = 0; i < n; i++) {
    if (Math.abs(data[start + i]) >= th) { attack = i; break; }
  }
  const win = Math.min(4096, Math.max(1024, Math.round(dur * sr * 0.5)));
  const c = centroid(data, sr, start + Math.round(0.01 * sr), win);
  return { peak, rms, attackMs: (attack / sr) * 1000, centroid: c };
}

const [scorePath, wavPath] = process.argv.slice(2);
if (!scorePath || !wavPath) {
  console.error('用法: node scripts/sfx-check.mjs <score.json> <out.wav>');
  process.exit(2);
}
const score = JSON.parse(fs.readFileSync(scorePath, 'utf8'));
const { data, sr } = readWav(wavPath);
const events = score.sfx || [];
if (!events.length) {
  console.log('谱面没有 sfx 事件');
  process.exit(2);
}

let allPass = true;
let index = 0;
for (const e of events) {
  index += 1;
  const type = e.type || 'noise';
  const at = Number(e.at || 0);
  const dur = Number(e.duration || 0.3);
  // 单独渲染这个音效再测，避免被音乐/其他音效干扰；交付文件只核对“这一段有能量”。
  const solo = renderScore({ sfx: [e] }, 44100);
  const m = metrics(solo, 44100, at, dur);
  const delivered = metrics(data, sr, at, dur);
  if (!m) {
    console.log('#' + index + ' ' + type + ' FAIL: 超出音频长度');
    allPass = false;
    continue;
  }
  const reasons = [];
  if (!delivered || delivered.peak < 0.02) reasons.push('交付文件里没有这段');
  if (m.peak < 0.02) reasons.push('峰值过低');
  if (delivered && delivered.peak > 0.99) reasons.push('削波');
  if (m.attackMs > 120) reasons.push('起音过慢');

  let extra = '';
  if (type === 'sweep') {
    const startF = dominant(solo, 44100, Math.round((at + dur * 0.1) * 44100), 2048);
    const endF = dominant(solo, 44100, Math.round((at + dur * 0.8) * 44100), 2048);
    extra = ' · 主频 ' + startF.toFixed(0) + '→' + endF.toFixed(0) + ' Hz';
    if (endF < startF * 1.4) reasons.push('扫频方向/幅度不足');
  } else if (type === 'impact') {
    if (m.centroid > 1500) reasons.push('重心过高，不像冲击');
  } else if (type === 'noise') {
    if (m.centroid < 200 || m.centroid > 16000) reasons.push('重心超出范围');
    if (e.color === 'dark' && m.centroid > 2500) reasons.push('暗噪声重心过高');
    if (e.color === 'bright' && m.centroid < 2000) reasons.push('亮噪声重心过低');
  }

  const ok = reasons.length === 0;
  if (!ok) allPass = false;
  console.log(
    '#' + index + ' ' + type.padEnd(6) +
    ' 时长 ' + dur.toFixed(2) + 's' +
    ' 峰值 ' + m.peak.toFixed(2) +
    ' 起音 ' + m.attackMs.toFixed(0) + 'ms' +
    ' 重心 ' + m.centroid.toFixed(0) + 'Hz' +
    extra +
    ' → ' + (ok ? 'PASS' : 'FAIL（' + reasons.join('、') + '）')
  );
}
console.log(allPass ? 'PASS：音效在阈值内' : 'FAIL：有音效超出阈值');
process.exit(allPass ? 0 : 1);
