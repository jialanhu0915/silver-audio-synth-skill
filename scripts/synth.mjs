#!/usr/bin/env node
/*
 * synth.mjs — 谱面 JSON → WAV（零依赖，Node 18+）。
 *
 * 乐器由 presets/instruments.json 的数据驱动：
 *   kind: struck / sustain / membrane / fitted（拟合参数与乐句演奏）。
 *
 * 用法：node scripts/synth.mjs <score.json> <out.wav>
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeWavChannels, foldLoopSingle } from './loop.mjs';
import { fittedVoice } from './fitted/play.mjs';

const BASE = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const SR = 44100;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const PRESETS = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'presets', 'instruments.json'), 'utf8'));

export { PRESETS };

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

/* ---------- 三个通用渲染器，只认参数 ---------- */

function renderStruck(p, out, sr, startSec, midi, gain) {
  const f0 = midiToFreq(midi);
  const [lo, hi] = p.register;
  const t = clamp((midi - lo) / (hi - lo), 0, 1);
  const B = p.inharmonicity.base * Math.pow(p.inharmonicity.factor, p.inharmonicity.exponent * t);
  const count = Math.round(p.count.base + p.count.span * t);
  const decay1 = Math.min(p.decay1.cap, p.decay1.base + p.decay1.span * t);
  const tilt = p.tilt.base + p.tilt.span * t;
  const bass = clamp((p.bass.ref - midi) / p.bass.range, 0, 1);
  const sustain = clamp(p.sustain.base * Math.exp(-p.sustain.decay * t) + p.sustain.floor, p.sustain.min, 1);
  const fast = p.fast;
  const fc = p.radiation.fc;
  const order = p.radiation.orderBase + p.radiation.orderSpan * bass;
  const amps = [];
  let sum = 0;
  for (let k = 1; k <= count; k++) {
    const fk = k * f0 * Math.sqrt(1 + B * k * k);
    const x = fk / fc;
    const xn = Math.pow(x, order);
    const a = (Math.abs(Math.sin(Math.PI * k * p.strike)) / Math.pow(k, tilt)) * (xn / (1 + xn));
    amps.push(a);
    sum += a;
  }
  const offset = Math.round(startSec * sr);
  const total = Math.floor(Math.min(p.maxLength, fast + decay1 + 0.3) * sr);
  for (let k = 1; k <= count; k++) {
    const fk = k * f0 * Math.sqrt(1 + B * k * k);
    if (fk >= sr * 0.45) break;
    const decay = Math.max(0.05, decay1 / (1 + (p.partialDecay.base + p.partialDecay.span * t) * (k - 1)));
    const amp = (amps[k - 1] / sum) * gain;
    const lnS = Math.log(sustain);
    for (let s = 0; s < total; s++) {
      const tt = s / sr;
      const v = tt < fast
        ? Math.exp((lnS * tt) / fast)
        : sustain * Math.exp((-6.9078 * (tt - fast)) / decay);
      if (v < 1e-5) break;
      const idx = offset + s;
      if (idx >= out.length) break;
      out[idx] += amp * v * Math.sin((2 * Math.PI * fk * s) / sr);
    }
  }
  const noiseLen = Math.floor(p.noise.length * sr);
  let seed = 0x2f6e2b1;
  let prev = 0;
  const lnGain = p.noise.base + p.noise.bass * bass;
  for (let s = 0; s < noiseLen; s++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    let n = (seed / 4294967296) * 2 - 1;
    prev += p.noise.lp * (n - prev);
    n = n - prev;
    const tt = s / sr;
    const env = Math.min(1, tt / 0.002) * Math.exp((-tt / 0.07) * 6.9);
    const idx = offset + s;
    if (idx < out.length) out[idx] += n * env * lnGain * p.noise.gain * gain;
  }
}

function renderSustain(p, out, sr, startSec, midi, gain, seconds) {
  const f0 = midiToFreq(midi);
  const offset = Math.round(startSec * sr);
  const env = p.envelope;
  const totalSec = env.fixedLength != null ? env.fixedLength : seconds + (env.tail || 0);
  const total = Math.floor(totalSec * sr);
  const detunes = p.detune || [0];
  const vib = p.vibrato;
  const pe = p.pitchEnvelope;
  const partials = p.partials;
  const h = p.harmonics;
  const count = partials ? partials.length : h.count;
  const harmonicGain = p.harmonicGain == null ? 1 : p.harmonicGain;
  const noiseCfg = p.noise && p.noise.level ? p.noise : null;
  const alpha = noiseCfg ? 1 - Math.exp((-2 * Math.PI * noiseCfg.cutoff) / sr) : 0;
  let seed = 0x77aa33;
  let lp = 0;

  const ampFor = (k) => {
    if (partials) return partials[k - 1];
    let a;
    if (h.odd != null) a = k % 2 === 1 ? h.odd / k : h.even / Math.pow(k, h.evenTilt);
    else a = 1 / Math.pow(k, h.tilt);
    if (h.boost) {
      const [b0, b1, mult] = h.boost;
      if (k >= b0 && k <= b1) a *= mult;
    }
    return a;
  };

  for (let s = 0; s < total; s++) {
    const t = s / sr;
    let e;
    const attack = Math.min(1, t / env.attack);
    if (env.expDecay != null) {
      e = attack * Math.exp(-t / env.expDecay);
    } else {
      let level = attack;
      if (env.decay != null && t > env.attack) {
        if (env.decayCurve === 'exp') {
          level *= env.decayLevel + (1 - env.decayLevel) * Math.exp(-(t - env.attack) / env.decay);
        } else {
          level *= 1 - (1 - env.decayLevel) * Math.min(1, (t - env.attack) / env.decay);
        }
      }
      const release = t > seconds && env.release != null ? Math.max(0, 1 - (t - seconds) / env.release) : 1;
      e = level * release * (env.sustainLevel == null ? 1 : env.sustainLevel);
    }
    if (t > 0.2 && e <= 1e-4) break;

    let v = 0;
    if (pe) {
      const scoop = 1 + pe.startRatio * Math.exp(-t / pe.decay);
      for (let k = 1; k <= count; k++) {
        const f = f0 * scoop * k;
        if (f >= sr * 0.45) break;
        v += ampFor(k) * Math.sin(2 * Math.PI * f * t);
      }
    } else if (vib) {
      const modPhase = ((f0 * vib.depth) / vib.rate) * (1 - Math.cos(2 * Math.PI * vib.rate * t));
      for (const det of detunes) {
        for (let k = 1; k <= count; k++) {
          const f = f0 * (1 + det) * k;
          if (f >= sr * 0.45) break;
          v += ampFor(k) * Math.sin(k * (1 + det) * (2 * Math.PI * f0 * t + modPhase));
        }
      }
    } else {
      for (const det of detunes) {
        for (let k = 1; k <= count; k++) {
          const f = f0 * (1 + det) * k;
          if (f >= sr * 0.45) break;
          v += ampFor(k) * Math.sin((2 * Math.PI * f * s) / sr);
        }
      }
    }

    let sample = harmonicGain * v;
    if (noiseCfg) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const white = (seed / 4294967296) * 2 - 1;
      lp += alpha * (white - lp);
      sample += lp * noiseCfg.level;
    }
    const idx = offset + s;
    if (idx < out.length) out[idx] += sample * e * gain * (p.gain == null ? 1 : p.gain);
  }
}

function renderMembrane(p, out, sr, startSec, midi, gain) {
  const f0 = midiToFreq(midi);
  const offset = Math.round(startSec * sr);
  const total = Math.floor(p.length * sr);
  for (let s = 0; s < total; s++) {
    const t = s / sr;
    const env = Math.min(1, t / p.attack) * Math.exp(-t / p.decay);
    if (t > 0.02 && env < 1e-4) break;
    let v = 0;
    for (let i = 0; i < p.modes.length; i++) {
      const f = f0 * p.modes[i];
      if (f >= sr * 0.45) continue;
      v += p.amps[i] * Math.sin(2 * Math.PI * f * t) * Math.exp(-t * (p.modeDecay.base + i * p.modeDecay.step));
    }
    const idx = offset + s;
    if (idx < out.length) out[idx] += v * env * gain * p.gain;
  }
  const noiseLen = Math.floor(p.noise.length * sr);
  let seed = 0x13579b;
  let prev = 0;
  for (let s = 0; s < noiseLen; s++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    let n = (seed / 4294967296) * 2 - 1;
    prev += p.noise.lp * (n - prev);
    n = n - prev;
    const t = s / sr;
    const env = Math.min(1, t / 0.002) * Math.exp(-t / 0.02);
    const idx = offset + s;
    if (idx < out.length) out[idx] += n * env * p.noise.gain * gain;
  }
}

function renderPreset(preset, out, sr, startSec, midi, gain, seconds) {
  if (preset.kind === 'struck') renderStruck(preset.params, out, sr, startSec, midi, gain);
  else if (preset.kind === 'sustain') renderSustain(preset.params, out, sr, startSec, midi, gain, seconds);
  else if (preset.kind === 'membrane') renderMembrane(preset.params, out, sr, startSec, midi, gain);
  else throw new Error('未知 preset kind: ' + preset.kind);
}

/* ---------- 音效 ---------- */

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
    const name = track.instrument || 'piano';
    const preset = PRESETS[name];
    if (!preset) throw new Error('未知乐器: ' + name + '（可用: ' + Object.keys(PRESETS).join(', ') + '）');
    const buf = new Float32Array(frames);
    const play = preset.kind === 'fitted' ? fittedVoice(preset, track, sr) : null;
    const events = play && track.notes.map(([name]) => parseEvent(name));
    let beat = 0;
    for (const [index, [note, dur]] of track.notes.entries()) {
      const start = beat * spb;
      const len = Number(dur) * spb;
      const event = play ? events[index] : parseEvent(note);
      if (!event.rest) {
        for (const midi of event.midis) {
          if (play) play(buf, start, midi, gain, len, events, index);
          else renderPreset(preset, buf, sr, start, midi, gain, len);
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
