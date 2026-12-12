#!/usr/bin/env node
/*
 * synth.mjs — 把谱面 JSON 渲染成 WAV（零依赖，Node 18+）。
 *
 * 用法：
 *   node scripts/synth.mjs <score.json> <out.wav>
 *
 * 谱面格式见 references/score-format.md。
 * 和弦写法：["D4+F#4+A4", 8]；循环：{"loopBars": 8, "beatsPerBar": 4}。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeWav, foldLoop } from './loop.mjs';

const BASE = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const SR = 44100;

export function noteToMidi(name) {
  const m = /^([A-Ga-g])([#b]?)(-?\d*)$/.exec(String(name).trim());
  if (!m) throw new Error('无法识别的音名: ' + name);
  let semi = BASE[m[1].toUpperCase()];
  if (m[2] === '#') semi += 1;
  if (m[2] === 'b') semi -= 1;
  const octave = m[3] === '' ? 4 : Number(m[3]);
  return 12 * (octave + 1) + semi;
}

export function midiToFreq(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

function parseEvent(name) {
  const text = String(name).trim();
  if (text.toUpperCase() === 'R') return { rest: true, midis: [] };
  return { rest: false, midis: text.split('+').map((part) => noteToMidi(part)) };
}

function clamp(x, a, b) {
  return Math.max(a, Math.min(b, x));
}

function pianoParams(midi) {
  const t = clamp((midi - 21) / 87, 0, 1);
  return {
    B: 0.00016 * Math.pow(10, 1.15 * t),
    strike: 0.12,
    count: Math.round(10 + 6 * t),
    decay1: Math.min(6, 30 - 26 * t),
    p: 1.2 + 2.8 * t,
    bass: clamp((48 - midi) / 27, 0, 1),
    sustain: clamp(0.85 * Math.exp(-3.5 * t) + 0.02, 0.03, 1),
    fast: 0.5
  };
}

function renderPianoNote(out, sr, startSec, midi, gain) {
  const f0 = midiToFreq(midi);
  const P = pianoParams(midi);
  const fc = 150;
  const order = 1 + P.bass;
  const amps = [];
  let sum = 0;
  for (let k = 1; k <= P.count; k++) {
    const fk = k * f0 * Math.sqrt(1 + P.B * k * k);
    const x = fk / fc;
    const xn = Math.pow(x, order);
    const a = (Math.abs(Math.sin(Math.PI * k * P.strike)) / Math.pow(k, P.p)) * (xn / (1 + xn));
    amps.push(a);
    sum += a;
  }
  const offset = Math.round(startSec * sr);
  const maxLen = Math.min(8, P.fast + P.decay1 + 0.3);
  const total = Math.floor(maxLen * sr);
  for (let k = 1; k <= P.count; k++) {
    const fk = k * f0 * Math.sqrt(1 + P.B * k * k);
    if (fk >= sr * 0.45) break;
    const decay = Math.max(0.05, P.decay1 / (1 + (1.4 + 0.6 * clamp((midi - 21) / 87, 0, 1)) * (k - 1)));
    const amp = (amps[k - 1] / sum) * gain;
    const omega = (2 * Math.PI * fk) / sr;
    const lnS = Math.log(P.sustain);
    for (let s = 0; s < total; s++) {
      const t = s / sr;
      const v = t < P.fast
        ? Math.exp((lnS * t) / P.fast)
        : P.sustain * Math.exp((-6.9078 * (t - P.fast)) / decay);
      if (v < 1e-5) break;
      const idx = offset + s;
      if (idx >= out.length) break;
      out[idx] += amp * v * Math.sin(omega * s);
    }
  }
  const noiseLen = Math.floor(0.07 * sr);
  let seed = 0x2f6e2b1;
  let prev = 0;
  const lnGain = 0.18 + 0.08 * P.bass;
  for (let s = 0; s < noiseLen; s++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    let n = (seed / 4294967296) * 2 - 1;
    prev += 0.2 * (n - prev);
    n = n - prev;
    const t = s / sr;
    const env = Math.min(1, t / 0.002) * Math.exp((-t / 0.07) * 6.9);
    const idx = offset + s;
    if (idx < out.length) out[idx] += n * env * lnGain * 0.35 * gain;
  }
}

function renderToneNote(out, sr, startSec, midi, gain, seconds) {
  const f0 = midiToFreq(midi);
  const offset = Math.round(startSec * sr);
  const total = Math.floor((seconds + 0.2) * sr);
  const harm = [1, 0.5, 0.28, 0.16, 0.1, 0.06];
  for (let s = 0; s < total; s++) {
    const t = s / sr;
    const a = 0.004;
    const d = 0.08;
    const r = 0.15;
    let env;
    if (t < a) env = t / a;
    else if (t < a + d) env = 1 - 0.15 * ((t - a) / d);
    else if (t < seconds) env = 0.85;
    else env = 0.85 * Math.max(0, 1 - (t - seconds) / r);
    if (env <= 0) continue;
    let v = 0;
    for (let k = 0; k < harm.length; k++) {
      const f = f0 * (k + 1);
      if (f >= sr * 0.45) break;
      v += harm[k] * Math.sin((2 * Math.PI * f * s) / sr);
    }
    const idx = offset + s;
    if (idx < out.length) out[idx] += v * env * gain * 0.35;
  }
}

function renderNoiseSfx(out, sr, at, dur, gain, color) {
  const start = Math.round(at * sr);
  const n = Math.round(dur * sr);
  const cutoff = color === 'dark' ? 800 : 2000;
  const alpha = 1 - Math.exp((-2 * Math.PI * cutoff) / sr);
  let lp = 0;
  let seed = 0x1a2b3c4d;
  for (let i = 0; i < n; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const white = (seed / 4294967296) * 2 - 1;
    lp += alpha * (white - lp);
    const v = color === 'dark' ? lp : white - lp;
    const t = i / sr;
    const env = Math.min(1, t / 0.004) * Math.exp(-t / (dur * 0.35));
    const fade = Math.min(1, (n - i) / (0.005 * sr));
    const idx = start + i;
    if (idx >= 0 && idx < out.length) out[idx] += v * env * fade * gain;
  }
}

function renderSweepSfx(out, sr, at, dur, gain, from, to) {
  const start = Math.round(at * sr);
  const n = Math.round(dur * sr);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const f = from * Math.pow(to / from, t / dur);
    phase += (2 * Math.PI * f) / sr;
    const env = Math.min(1, t / 0.005) * Math.min(1, (dur - t) / 0.03);
    const idx = start + i;
    if (env > 0 && idx >= 0 && idx < out.length) out[idx] += Math.sin(phase) * env * gain;
  }
}

function renderImpactSfx(out, sr, at, dur, gain) {
  const start = Math.round(at * sr);
  const n = Math.round(dur * sr);
  let phase = 0;
  let lp = 0;
  let seed = 0x51ed270b;
  const alpha = 1 - Math.exp((-2 * Math.PI * 500) / sr);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const f = 45 + 90 * Math.exp(-t * 6);
    phase += (2 * Math.PI * f) / sr;
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const white = (seed / 4294967296) * 2 - 1;
    lp += alpha * (white - lp);
    const burst = lp * Math.exp(-t / 0.025) * 0.8;
    const env = Math.exp(-t / (dur * 0.28));
    const fade = Math.min(1, (n - i) / (0.008 * sr));
    const idx = start + i;
    if (idx >= 0 && idx < out.length) out[idx] += (Math.sin(phase) * env + burst) * fade * gain;
  }
}

export function renderScore(score, sr = SR) {
  const bpm = score.bpm || 100;
  const spb = 60 / bpm;
  const tracks = score.tracks || [];
  let totalBeats = 0;
  for (const track of tracks) {
    let beats = 0;
    for (const [, dur] of track.notes) beats += Number(dur);
    totalBeats = Math.max(totalBeats, beats);
  }
  let seconds = totalBeats * spb + 1.0;
  for (const e of score.sfx || []) {
    seconds = Math.max(seconds, Number(e.at || 0) + Number(e.duration || 0.3) + 0.2);
  }
  const out = new Float32Array(Math.ceil(seconds * sr));
  for (const track of tracks) {
    const gain = track.gain == null ? 0.5 : Number(track.gain);
    const instrument = track.instrument || 'piano';
    let beat = 0;
    for (const [name, dur] of track.notes) {
      const start = beat * spb;
      const len = Number(dur) * spb;
      const event = parseEvent(name);
      if (!event.rest) {
        for (const midi of event.midis) {
          if (instrument === 'piano') renderPianoNote(out, sr, start, midi, gain);
          else renderToneNote(out, sr, start, midi, gain, len);
        }
      }
      beat += Number(dur);
    }
  }
  for (const e of score.sfx || []) {
    const at = Number(e.at || 0);
    const dur = Number(e.duration || 0.3);
    const gain = e.gain == null ? 0.5 : Number(e.gain);
    const type = e.type || 'noise';
    if (type === 'noise') renderNoiseSfx(out, sr, at, dur, gain, e.color || 'bright');
    else if (type === 'sweep') renderSweepSfx(out, sr, at, dur, gain, Number(e.from || 200), Number(e.to || 2000));
    else if (type === 'impact') renderImpactSfx(out, sr, at, dur, gain);
    else throw new Error('未知音效类型: ' + type);
  }
  let peak = 0;
  for (let i = 0; i < out.length; i++) peak = Math.max(peak, Math.abs(out[i]));
  if (peak > 0.98) {
    const k = 0.98 / peak;
    for (let i = 0; i < out.length; i++) out[i] *= k;
  }
  if (score.loopBars) {
    const beatsPerBar = score.beatsPerBar || 4;
    const loopSeconds = Number(score.loopBars) * beatsPerBar * spb;
    const folded = foldLoop(out, sr, loopSeconds);
    console.log('循环 ' + loopSeconds.toFixed(3) + ' s · 折回尾音 ' + (folded.tailLen / sr).toFixed(3) +
      ' s · 接缝级差 ' + folded.seam.toFixed(5));
    return folded.samples;
  }
  return out;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  const [scorePath, outPath] = process.argv.slice(2);
  if (!scorePath || !outPath) {
    console.error('用法: node scripts/synth.mjs <score.json> <out.wav>');
    process.exit(2);
  }
  const score = JSON.parse(fs.readFileSync(scorePath, 'utf8'));
  const samples = renderScore(score, SR);
  writeWav(path.resolve(outPath), samples, SR);
  console.log('已渲染 ' + outPath + '：' + (samples.length / SR).toFixed(2) + ' 秒');
}
