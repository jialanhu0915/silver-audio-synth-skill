#!/usr/bin/env node
/*
 * pitch-check.mjs — 音准自检：每个音的实际基频和十二平均律差多少音分。
 *
 * 用法：
 *   node scripts/pitch-check.mjs --score <score.json>              # 逐音独奏渲染后测
 *   node scripts/pitch-check.mjs --score <score.json> --wav <交付.wav>  # 直接在混音里测
 *   node scripts/pitch-check.mjs <out.wav> <midi>
 *
 * 测量：HPS 初值 → 逐谐波找峰 → f_k = k·f0·√(1+B·k²) 联立拟合 → 音分误差。
 * 验收：中位 ≤ 2c、95 分位 ≤ 5c、最大 ≤ 10c、失败 0。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderScore, PRESETS } from './synth.mjs';

const BASE = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

function noteToMidi(name) {
  const m = /^([A-Ga-g])([#b]?)(-?\d*)$/.exec(String(name).trim());
  if (!m) throw new Error('无法识别的音名: ' + name);
  let semi = BASE[m[1].toUpperCase()];
  if (m[2] === '#') semi += 1;
  if (m[2] === 'b') semi -= 1;
  const octave = m[3] === '' ? 4 : Number(m[3]);
  return 12 * (octave + 1) + semi;
}

function midiToFreq(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

function splitEvent(name) {
  const text = String(name).trim();
  if (text.toUpperCase() === 'R') return [];
  return text.split('+').map((part) => part.trim());
}

function readWav(file) {
  const buf = fs.readFileSync(file);
  if (buf.toString('ascii', 0, 4) !== 'RIFF') throw new Error('不是 WAV: ' + file);
  const sr = buf.readUInt32LE(24);
  const channels = buf.readUInt16LE(22);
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

function hpsF0(seg, nominal) {
  const { mag, binHz } = seg;
  let best = -Infinity;
  let bestF = nominal;
  for (let f = nominal * Math.pow(2, -45 / 1200); f <= nominal * Math.pow(2, 45 / 1200); f *= Math.pow(2, 0.5 / 1200)) {
    let score = 0;
    let used = 0;
    for (let k = 1; k <= 10; k++) {
      const center = Math.round((k * f) / binHz);
      if (center < 1 || center >= mag.length - 1) break;
      let m = 0;
      for (let b = center - 1; b <= center + 1; b++) m = Math.max(m, mag[b]);
      score += Math.log(m + 1e-12);
      used += 1;
    }
    score /= Math.max(1, used);
    if (score > best) { best = score; bestF = f; }
  }
  return bestF;
}

function peakNear(seg, f) {
  const { mag, binHz } = seg;
  const center = Math.round(f / binHz);
  if (center < 2 || center >= mag.length - 2) return null;
  const span = Math.max(2, Math.round((f * 0.03) / binHz));
  let best = 0;
  let bk = center;
  for (let b = center - span; b <= center + span; b++) {
    if (b < 1 || b >= mag.length - 1) continue;
    if (mag[b] > best) { best = mag[b]; bk = b; }
  }
  const m0 = mag[bk - 1];
  const m1 = mag[bk];
  const m2 = mag[bk + 1];
  const den = m0 - 2 * m1 + m2;
  let d = Math.abs(den) > 1e-12 ? (0.5 * (m0 - m2)) / den : 0;
  if (Math.abs(d) >= 0.5) d = 0;
  return { f: (bk + d) * binHz, m: best };
}

function fitInharmonic(partials, nominal) {
  let best = { res: Infinity, f0: nominal, B: 0 };
  for (let B = 0; B <= 0.0025; B += 1e-5) {
    const est = partials
      .map((p) => p.f / (p.k * Math.sqrt(1 + B * p.k * p.k)))
      .sort((a, b) => a - b);
    const f0 = est[Math.floor(est.length / 2)];
    let res = 0;
    for (const e of est) res += Math.abs(e - f0);
    res /= est.length;
    if (res < best.res) best = { res, f0, B };
  }
  return best;
}

function measure(data, sr, startSec, nominal, endSec) {
  const n = 16384;
  const start = Math.round(startSec * sr);
  const end = endSec == null ? start + n : Math.round(endSec * sr);
  const valid = Math.max(0, Math.min(n, end - start - Math.round(0.02 * sr)));
  if (valid < 1024) return { ok: false, reason: '音符太短' };
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  for (let i = 0; i < valid; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (valid - 1));
    const idx = start + i;
    re[i] = (idx >= 0 && idx < data.length ? data[idx] : 0) * w;
  }
  fft(re, im);
  const mag = new Float64Array(n / 2);
  for (let k = 1; k < n / 2; k++) mag[k] = Math.hypot(re[k], im[k]);
  const seg = { mag, binHz: sr / n };

  const guess = hpsF0(seg, nominal);
  const raw = [];
  for (let k = 1; k <= 10; k++) {
    const p = peakNear(seg, k * guess);
    if (p) raw.push({ k, f: p.f, m: p.m });
  }
  if (raw.length < 2) return { ok: false, reason: '谐波不足' };
  const maxM = Math.max.apply(null, raw.map((p) => p.m));
  let used = raw.filter((p) => p.m > maxM * 0.02);
  if (used.length < 2) return { ok: false, reason: '谐波不足' };
  let fit = fitInharmonic(used, nominal);
  // 混音里其他声部会污染个别谐波峰：按残差剔除离群峰后重拟合。
  for (let iter = 0; iter < 2; iter++) {
    const residuals = used.map((p) => {
      const s = p.k * Math.sqrt(1 + fit.B * p.k * p.k);
      return 1200 * Math.log2(p.f / (fit.f0 * s));
    });
    const sorted = residuals.map(Math.abs).sort((a, b) => a - b);
    const limit = Math.max(6, sorted[Math.floor(sorted.length / 2)] * 2.5);
    const kept = used.filter((p, i) => Math.abs(residuals[i]) <= limit);
    if (kept.length < 2 || kept.length === used.length) break;
    used = kept;
    fit = fitInharmonic(used, nominal);
  }
  return { ok: true, f0: fit.f0, cents: 1200 * Math.log2(fit.f0 / nominal), used: used.length };
}

function report(rows, label) {
  const ok = rows.filter((r) => r.ok);
  if (!ok.length) {
    console.log('没有有效测量');
    return false;
  }
  const abs = ok.map((r) => Math.abs(r.cents)).sort((a, b) => a - b);
  const med = abs[Math.floor(abs.length / 2)];
  const p95 = abs[Math.min(abs.length - 1, Math.floor(abs.length * 0.95))];
  const max = abs[abs.length - 1];
  const fails = rows.length - ok.length;
  console.log(label + ' 音符 ' + rows.length + ' · 有效 ' + ok.length + ' · 失败 ' + fails);
  console.log('|误差| 中位 ' + med.toFixed(2) + 'c · 95分位 ' + p95.toFixed(2) + 'c · 最大 ' + max.toFixed(2) + 'c');
  const worst = ok.slice().sort((a, b) => Math.abs(b.cents) - Math.abs(a.cents)).slice(0, 5);
  for (const w of worst) {
    console.log('  最大偏差: ' + w.name + ' 期望 ' + w.nominal.toFixed(1) + 'Hz 实测 ' + w.f0.toFixed(1) + 'Hz (' + (w.cents >= 0 ? '+' : '') + w.cents.toFixed(1) + 'c)');
  }
  const pass = fails === 0 && med <= 2 && p95 <= 5 && max <= 10;
  console.log(pass ? 'PASS：音准在阈值内' : 'FAIL：超出阈值（中位≤2c、95分位≤5c、最大≤10c、失败0）');
  return pass;
}

const args = process.argv.slice(2);
if (args[0] === '--score') {
  const scorePath = args[1];
  const wavIdx = args.indexOf('--wav');
  const wavPath = wavIdx >= 0 ? args[wavIdx + 1] : null;
  if (!scorePath) {
    console.error('用法: node scripts/pitch-check.mjs --score <score.json> [--wav <交付.wav>]');
    process.exit(2);
  }
  const score = JSON.parse(fs.readFileSync(scorePath, 'utf8'));
  const spb = 60 / (score.bpm || 100);
  const rows = [];
  let mix = null;
  if (wavPath) mix = readWav(wavPath);

  for (const track of score.tracks || []) {
    if (track.pitchCheck === false) continue;
    const preset = PRESETS[track.instrument || 'piano'];
    if (preset && preset.pitchCheck === false) continue;
    const gain = track.gain == null ? 0.5 : Number(track.gain);
    const instrument = track.instrument || 'piano';
    let beat = 0;
    for (const [name, dur] of track.notes) {
      const start = beat * spb;
      const len = Number(dur) * spb;
      for (const sub of splitEvent(name)) {
        const midi = noteToMidi(sub);
        const nominal = midiToFreq(midi);
        const offsetSec = nominal < 160 ? 0.15 : 0.05;
        let r;
        if (mix) {
          r = measure(mix.data, mix.sr, start + offsetSec, nominal, start + len);
        } else {
          const solo = { bpm: score.bpm || 100, tracks: [{ instrument, gain, dynamic: track.dynamic, notes: [[sub, dur]] }] };
          const data = renderScore(solo, 44100);
          r = measure(data, 44100, offsetSec, nominal, offsetSec + len);
        }
        r.name = sub;
        r.nominal = nominal;
        rows.push(r);
      }
      beat += Number(dur);
    }
  }
  const pass = report(rows, wavPath ? '混音' : '独奏');
  process.exit(pass ? 0 : 1);
} else {
  const [wavPath, midiArg] = args;
  const midi = Number(midiArg);
  if (!wavPath || !Number.isFinite(midi)) {
    console.error('用法: node scripts/pitch-check.mjs --score <score.json> [--wav <交付.wav>]');
    process.exit(2);
  }
  const { data, sr } = readWav(wavPath);
  const r = measure(data, sr, 0.05, midiToFreq(midi));
  if (!r.ok) {
    console.log('FAIL ' + r.reason);
    process.exit(1);
  }
  console.log('midi ' + midi + ' 期望 ' + midiToFreq(midi).toFixed(2) + 'Hz 实测 ' + r.f0.toFixed(2) + 'Hz (' + (r.cents >= 0 ? '+' : '') + r.cents.toFixed(2) + 'c)');
}
