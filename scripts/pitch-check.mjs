#!/usr/bin/env node
/*
 * pitch-check.mjs — 音准自检：渲染出来的每个音，实际基频和十二平均律差多少音分。
 *
 * 用法：
 *   node pitch-check.mjs --score <score.json>
 *   node pitch-check.mjs <out.wav> <midi>
 *
 * 测量：HPS 初值 → 逐谐波找峰 → f_k = k·f0·√(1+B·k²) 联立拟合 → 音分误差。
 * 验收：中位 ≤ 2c、95 分位 ≤ 5c、最大 ≤ 10c、失败 0。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SYNTH = path.join(HERE, 'synth.mjs');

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

function spectrumAt(data, sr, start, n) {
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
    const idx = start + i;
    re[i] = (idx >= 0 && idx < data.length ? data[idx] : 0) * w;
  }
  fft(re, im);
  const mag = new Float64Array(n / 2);
  for (let k = 1; k < n / 2; k++) mag[k] = Math.hypot(re[k], im[k]);
  return { mag, binHz: sr / n };
}

function hpsF0(seg, nominal) {
  const { mag, binHz } = seg;
  let best = -Infinity;
  let bestF = nominal;
  for (let f = nominal * Math.pow(2, -100 / 1200); f <= nominal * Math.pow(2, 100 / 1200); f *= Math.pow(2, 0.5 / 1200)) {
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
    let num = 0;
    let den = 0;
    for (const p of partials) {
      const s = p.k * Math.sqrt(1 + B * p.k * p.k);
      num += s * p.f;
      den += s * s;
    }
    const f0 = num / den;
    let res = 0;
    for (const p of partials) {
      const s = p.k * Math.sqrt(1 + B * p.k * p.k);
      res += Math.pow(p.f - f0 * s, 2);
    }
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
  const used = raw.filter((p) => p.m > maxM * 0.02);
  if (used.length < 2) return { ok: false, reason: '谐波不足' };
  const fit = fitInharmonic(used, nominal);
  return { ok: true, f0: fit.f0, cents: 1200 * Math.log2(fit.f0 / nominal), used: used.length };
}

function report(rows) {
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
  console.log('音符 ' + rows.length + ' · 有效 ' + ok.length + ' · 失败 ' + fails);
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
  const wavPath = args[3];
  if (!scorePath) {
    console.error('用法: node pitch-check.mjs --score <score.json>');
    process.exit(2);
  }
  const score = JSON.parse(fs.readFileSync(scorePath, 'utf8'));
  const spb = 60 / (score.bpm || 100);
  const rows = [];
  // 每个音轨单独渲染后检查：和弦/多轨混在一起会让基频测量不可靠。
  for (let ti = 0; ti < (score.tracks || []).length; ti++) {
    const track = score.tracks[ti];
    const soloScore = { bpm: score.bpm, tracks: [track] };
    const tmpJson = path.join(os.tmpdir(), 'pm-solo-' + process.pid + '-' + ti + '.json');
    const tmpWav = tmpJson.replace(/\.json$/, '.wav');
    fs.writeFileSync(tmpJson, JSON.stringify(soloScore));
    const run = spawnSync(process.execPath, [SYNTH, tmpJson, tmpWav], { encoding: 'utf8' });
    if (run.status !== 0) {
      console.error('音轨 ' + ti + ' 渲染失败: ' + (run.stderr || run.stdout));
      continue;
    }
    const { data, sr } = readWav(tmpWav);
    let beat = 0;
    for (const [name, dur] of track.notes) {
      const start = beat * spb;
      if (String(name).toUpperCase() !== 'R') {
        const midi = noteToMidi(name);
        const nominal = midiToFreq(midi);
        const r = measure(data, sr, start + 0.05, nominal, start + Number(dur) * spb);
        r.name = name;
        r.nominal = nominal;
        rows.push(r);
      }
      beat += Number(dur);
    }
    try { fs.unlinkSync(tmpJson); fs.unlinkSync(tmpWav); } catch { /* 忽略 */ }
  }
  const pass = report(rows);
  process.exit(pass ? 0 : 1);
} else {
  const [wavPath, midiArg] = args;
  const midi = Number(midiArg);
  if (!wavPath || !Number.isFinite(midi)) {
    console.error('用法: node pitch-check.mjs --score <score.json>');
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
