#!/usr/bin/env node
/*
 * synth.mjs — 把谱面 JSON 渲染成 WAV（零依赖，Node 18+）。
 *
 * 用法：
 *   node scripts/synth.mjs <score.json> <out.wav>
 *
 * 谱面格式见 references/score-format.md。
 * 和弦：["D4+F#4+A4", 8]；循环：{"loopBars": 8}；
 * 音轨可带 pan / highpass / lowpass。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeWavChannels, foldLoopSingle } from './loop.mjs';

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

function biquad(buf, sr, type, freq, q = 0.707) {
  const f0 = clamp(freq, 20, sr * 0.45);
  const w0 = (2 * Math.PI * f0) / sr;
  const cosw = Math.cos(w0);
  const sinw = Math.sin(w0);
  const alpha = sinw / (2 * q);
  let b0, b1, b2, a0, a1, a2;
  if (type === 'lowpass') {
    b0 = (1 - cosw) / 2;
    b1 = 1 - cosw;
    b2 = (1 - cosw) / 2;
    a0 = 1 + alpha;
    a1 = -2 * cosw;
    a2 = 1 - alpha;
  } else {
    b0 = (1 + cosw) / 2;
    b1 = -(1 + cosw);
    b2 = (1 + cosw) / 2;
    a0 = 1 + alpha;
    a1 = -2 * cosw;
    a2 = 1 - alpha;
  }
  b0 /= a0; b1 /= a0; b2 /= a0; a1 /= a0; a2 /= a0;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < buf.length; i++) {
    const x = buf[i];
    const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x;
    y2 = y1; y1 = y;
    buf[i] = y;
  }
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
    const lnS = Math.log(P.sustain);
    for (let s = 0; s < total; s++) {
      const t = s / sr;
      const v = t < P.fast
        ? Math.exp((lnS * t) / P.fast)
        : P.sustain * Math.exp((-6.9078 * (t - P.fast)) / decay);
      if (v < 1e-5) break;
      const idx = offset + s;
      if (idx >= out.length) break;
      out[idx] += amp * v * Math.sin((2 * Math.PI * fk * s) / sr);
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

function renderBassNote(out, sr, startSec, midi, gain) {
  const f0 = midiToFreq(midi);
  const offset = Math.round(startSec * sr);
  const dur = 1.8;
  const total = Math.floor(dur * sr);
  const harm = [1, 0.42, 0.18, 0.07];
  for (let s = 0; s < total; s++) {
    const t = s / sr;
    const env = Math.min(1, t / 0.008) * Math.exp(-t / 0.55);
    if (t > 0.02 && env < 1e-4) break;
    let v = 0;
    for (let k = 0; k < harm.length; k++) {
      const f = f0 * (k + 1);
      if (f >= sr * 0.45) break;
      v += harm[k] * Math.sin((2 * Math.PI * f * s) / sr);
    }
    const idx = offset + s;
    if (idx < out.length) out[idx] += v * env * gain * 0.55;
  }
}

function renderPadNote(out, sr, startSec, midi, gain, seconds) {
  const f0 = midiToFreq(midi);
  const offset = Math.round(startSec * sr);
  const total = Math.floor((seconds + 0.7) * sr);
  const voices = [-0.003, 0, 0.003];
  const harmCount = 8;
  for (let s = 0; s < total; s++) {
    const t = s / sr;
    const attack = Math.min(1, t / 0.25);
    const release = t > seconds ? Math.max(0, 1 - (t - seconds) / 0.6) : 1;
    const env = attack * release;
    if (t > 0.02 && env <= 1e-5) break;
    let v = 0;
    for (let k = 1; k <= harmCount; k++) {
      const amp = 1 / k;
      for (const det of voices) {
        const f = f0 * k * (1 + det);
        if (f >= sr * 0.45) continue;
        v += amp * Math.sin((2 * Math.PI * f * s) / sr);
      }
    }
    const idx = offset + s;
    if (idx < out.length) out[idx] += v * env * gain * 0.045;
  }
}

function renderPluckNote(out, sr, startSec, midi, gain) {
  const f0 = midiToFreq(midi);
  const offset = Math.round(startSec * sr);
  const total = Math.floor(1.0 * sr);
  const harmCount = 12;
  for (let s = 0; s < total; s++) {
    const t = s / sr;
    const env = Math.min(1, t / 0.003) * Math.exp(-t / 0.22);
    if (t > 0.01 && env < 1e-4) break;
    let v = 0;
    for (let k = 1; k <= harmCount; k++) {
      const f = f0 * k;
      if (f >= sr * 0.45) break;
      v += Math.sin((2 * Math.PI * f * s) / sr) / Math.pow(k, 0.7);
    }
    const idx = offset + s;
    if (idx < out.length) out[idx] += v * env * gain * 0.22;
  }
}

function renderStringsNote(out, sr, startSec, midi, gain, seconds) {
  const f0 = midiToFreq(midi);
  const offset = Math.round(startSec * sr);
  const total = Math.floor((seconds + 0.4) * sr);
  const detunes = [-0.004, 0.004];
  const harmCount = 9;
  for (let s = 0; s < total; s++) {
    const t = s / sr;
    const attack = Math.min(1, t / 0.12);
    const release = t > seconds ? Math.max(0, 1 - (t - seconds) / 0.35) : 1;
    const env = attack * release * 0.8;
    if (t > 0.2 && env <= 1e-4) break;
    const modPhase = (f0 * 0.002 / 4) * (1 - Math.cos(2 * Math.PI * 4 * t));
    let v = 0;
    for (const det of detunes) {
      for (let k = 1; k <= harmCount; k++) {
        const f = f0 * (1 + det) * k;
        if (f >= sr * 0.45) break;
        const phase = k * (1 + det) * (2 * Math.PI * f0 * t + modPhase);
        v += Math.sin(phase) / Math.pow(k, 1.05);
      }
    }
    const idx = offset + s;
    if (idx < out.length) out[idx] += v * env * gain * 0.055;
  }
}

function renderBrassNote(out, sr, startSec, midi, gain, seconds) {
  const f0 = midiToFreq(midi);
  const offset = Math.round(startSec * sr);
  const total = Math.floor((seconds + 0.25) * sr);
  const harmCount = 10;
  for (let s = 0; s < total; s++) {
    const t = s / sr;
    const attack = Math.min(1, t / 0.03);
    const decay = t > 0.03 ? 0.75 + 0.25 * Math.exp(-(t - 0.03) / 0.15) : 1;
    const release = t > seconds ? Math.max(0, 1 - (t - seconds) / 0.2) : 1;
    const env = attack * decay * release;
    if (t > 0.2 && env <= 1e-4) break;
    const scoop = 1 + 0.01 * Math.exp(-t / 0.03);
    let v = 0;
    for (let k = 1; k <= harmCount; k++) {
      const f = f0 * scoop * k;
      if (f >= sr * 0.45) break;
      const boost = k >= 2 && k <= 5 ? 1.35 : 1;
      v += (boost * Math.sin(2 * Math.PI * f * t)) / Math.pow(k, 0.85);
    }
    const idx = offset + s;
    if (idx < out.length) out[idx] += v * env * gain * 0.11;
  }
}

function renderFluteNote(out, sr, startSec, midi, gain, seconds) {
  const f0 = midiToFreq(midi);
  const offset = Math.round(startSec * sr);
  const total = Math.floor((seconds + 0.25) * sr);
  const harmCount = 5;
  const alpha = 1 - Math.exp((-2 * Math.PI * 2500) / sr);
  let seed = 0x77aa33;
  let lp = 0;
  for (let s = 0; s < total; s++) {
    const t = s / sr;
    const attack = Math.min(1, t / 0.06);
    const release = t > seconds ? Math.max(0, 1 - (t - seconds) / 0.2) : 1;
    const env = attack * release;
    if (t > 0.2 && env <= 1e-4) break;
    const modPhase = (f0 * 0.002 / 4) * (1 - Math.cos(2 * Math.PI * 4 * t));
    let v = 0;
    for (let k = 1; k <= harmCount; k++) {
      const f = f0 * k;
      if (f >= sr * 0.45) break;
      v += Math.sin(k * (2 * Math.PI * f0 * t + modPhase)) / Math.pow(k, 1.6);
    }
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const white = (seed / 4294967296) * 2 - 1;
    lp += alpha * (white - lp);
    const idx = offset + s;
    if (idx < out.length) out[idx] += (v * 0.5 + lp * 0.12) * env * gain;
  }
}

function renderClarinetNote(out, sr, startSec, midi, gain, seconds) {
  const f0 = midiToFreq(midi);
  const offset = Math.round(startSec * sr);
  const total = Math.floor((seconds + 0.2) * sr);
  const harmCount = 9;
  for (let s = 0; s < total; s++) {
    const t = s / sr;
    const attack = Math.min(1, t / 0.03);
    const release = t > seconds ? Math.max(0, 1 - (t - seconds) / 0.15) : 1;
    const env = attack * release * 0.9;
    if (t > 0.2 && env <= 1e-4) break;
    let v = 0;
    for (let k = 1; k <= harmCount; k++) {
      const f = f0 * k;
      if (f >= sr * 0.45) break;
      const amp = k % 2 === 1 ? 1 / k : 0.1 / Math.pow(k, 1.5);
      v += amp * Math.sin(2 * Math.PI * f * t);
    }
    const idx = offset + s;
    if (idx < out.length) out[idx] += v * env * gain * 0.22;
  }
}

function renderTimpaniNote(out, sr, startSec, midi, gain) {
  const f0 = midiToFreq(midi);
  const offset = Math.round(startSec * sr);
  const total = Math.floor(1.8 * sr);
  const ratios = [1, 1.59, 2.14, 2.3, 2.65];
  const amps = [1, 0.6, 0.4, 0.22, 0.18];
  for (let s = 0; s < total; s++) {
    const t = s / sr;
    const env = Math.min(1, t / 0.004) * Math.exp(-t / 0.55);
    if (t > 0.02 && env < 1e-4) break;
    let v = 0;
    for (let i = 0; i < ratios.length; i++) {
      const f = f0 * ratios[i];
      if (f >= sr * 0.45) continue;
      v += amps[i] * Math.sin(2 * Math.PI * f * t) * Math.exp(-t * (0.6 + i * 0.5));
    }
    const idx = offset + s;
    if (idx < out.length) out[idx] += v * env * gain * 0.5;
  }
  const noiseLen = Math.floor(0.06 * sr);
  let seed = 0x13579b;
  let prev = 0;
  for (let s = 0; s < noiseLen; s++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    let n = (seed / 4294967296) * 2 - 1;
    prev += 0.15 * (n - prev);
    n = n - prev;
    const t = s / sr;
    const env = Math.min(1, t / 0.002) * Math.exp(-t / 0.02);
    const idx = offset + s;
    if (idx < out.length) out[idx] += n * env * gain * 0.25;
  }
}

function renderNoiseSfx(buf, sr, at, dur, gain, color) {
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
    if (idx >= 0 && idx < buf.length) buf[idx] += v * env * fade * gain;
  }
}

function renderSweepSfx(buf, sr, at, dur, gain, from, to) {
  const start = Math.round(at * sr);
  const n = Math.round(dur * sr);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const f = from * Math.pow(to / from, t / dur);
    phase += (2 * Math.PI * f) / sr;
    const env = Math.min(1, t / 0.005) * Math.min(1, (dur - t) / 0.03);
    const idx = start + i;
    if (env > 0 && idx >= 0 && idx < buf.length) buf[idx] += Math.sin(phase) * env * gain;
  }
}

function renderImpactSfx(buf, sr, at, dur, gain) {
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
    if (idx >= 0 && idx < buf.length) buf[idx] += (Math.sin(phase) * env + burst) * fade * gain;
  }
}

function panGains(pan) {
  const p = clamp(Number(pan) || 0, -1, 1);
  return [Math.cos(((p + 1) * Math.PI) / 4), Math.sin(((p + 1) * Math.PI) / 4)];
}

export function renderScore(score, sr = SR, opts = {}) {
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
  const frames = Math.ceil(seconds * sr);
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);

  for (const track of tracks) {
    const gain = track.gain == null ? 0.5 : Number(track.gain);
    const instrument = track.instrument || 'piano';
    const buf = new Float32Array(frames);
    let beat = 0;
    for (const [name, dur] of track.notes) {
      const start = beat * spb;
      const len = Number(dur) * spb;
      const event = parseEvent(name);
      if (!event.rest) {
        for (const midi of event.midis) {
          if (instrument === 'piano') renderPianoNote(buf, sr, start, midi, gain);
          else if (instrument === 'bass') renderBassNote(buf, sr, start, midi, gain);
          else if (instrument === 'pad') renderPadNote(buf, sr, start, midi, gain, len);
          else if (instrument === 'pluck') renderPluckNote(buf, sr, start, midi, gain);
          else if (instrument === 'strings') renderStringsNote(buf, sr, start, midi, gain, len);
          else if (instrument === 'brass') renderBrassNote(buf, sr, start, midi, gain, len);
          else if (instrument === 'flute') renderFluteNote(buf, sr, start, midi, gain, len);
          else if (instrument === 'clarinet') renderClarinetNote(buf, sr, start, midi, gain, len);
          else if (instrument === 'timpani') renderTimpaniNote(buf, sr, start, midi, gain);
          else renderToneNote(buf, sr, start, midi, gain, len);
        }
      }
      beat += Number(dur);
    }
    if (track.highpass) biquad(buf, sr, 'highpass', Number(track.highpass));
    if (track.lowpass) biquad(buf, sr, 'lowpass', Number(track.lowpass));
    const [gL, gR] = panGains(track.pan);
    for (let i = 0; i < frames; i++) {
      left[i] += buf[i] * gL;
      right[i] += buf[i] * gR;
    }
  }

  for (const e of score.sfx || []) {
    const buf = new Float32Array(frames);
    const at = Number(e.at || 0);
    const dur = Number(e.duration || 0.3);
    const gain = e.gain == null ? 0.5 : Number(e.gain);
    const type = e.type || 'noise';
    if (type === 'noise') renderNoiseSfx(buf, sr, at, dur, gain, e.color || 'bright');
    else if (type === 'sweep') renderSweepSfx(buf, sr, at, dur, gain, Number(e.from || 200), Number(e.to || 2000));
    else if (type === 'impact') renderImpactSfx(buf, sr, at, dur, gain);
    else throw new Error('未知音效类型: ' + type);
    if (e.highpass) biquad(buf, sr, 'highpass', Number(e.highpass));
    if (e.lowpass) biquad(buf, sr, 'lowpass', Number(e.lowpass));
    const [gL, gR] = panGains(e.pan);
    for (let i = 0; i < frames; i++) {
      left[i] += buf[i] * gL;
      right[i] += buf[i] * gR;
    }
  }

  let peak = 0;
  for (let i = 0; i < frames; i++) peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]));
  if (peak > 0.98) {
    const k = 0.98 / peak;
    for (let i = 0; i < frames; i++) {
      left[i] *= k;
      right[i] *= k;
    }
  }

  if (score.loopBars) {
    const beatsPerBar = score.beatsPerBar || 4;
    const loopSeconds = Number(score.loopBars) * beatsPerBar * spb;
    const fl = foldLoopSingle(left, sr, loopSeconds);
    const fr = foldLoopSingle(right, sr, loopSeconds);
    console.log('循环 ' + loopSeconds.toFixed(3) + ' s · 折回尾音 ' + (fl.tailLen / sr).toFixed(3) +
      ' s · 接缝级差 ' + fl.seam.toFixed(5));
    if (opts.stereo) return { left: fl.samples, right: fr.samples };
    const mono = new Float32Array(fl.samples.length);
    for (let i = 0; i < mono.length; i++) mono[i] = (fl.samples[i] + fr.samples[i]) / 2;
    return mono;
  }

  if (opts.stereo) return { left, right };
  const mono = new Float32Array(frames);
  for (let i = 0; i < frames; i++) mono[i] = (left[i] + right[i]) / 2;
  return mono;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  const [scorePath, outPath] = process.argv.slice(2);
  if (!scorePath || !outPath) {
    console.error('用法: node scripts/synth.mjs <score.json> <out.wav>');
    process.exit(2);
  }
  const score = JSON.parse(fs.readFileSync(scorePath, 'utf8'));
  const { left, right } = renderScore(score, SR, { stereo: true });
  writeWavChannels(path.resolve(outPath), [left, right], SR);
  console.log('已渲染 ' + outPath + '：' + (left.length / SR).toFixed(2) + ' 秒（立体声）');
}
