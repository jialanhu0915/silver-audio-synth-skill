// Flute (concert flute) model for instrument-lab.
// Contract: fit(rows) -> JSON-serializable model; render(model, midi, dynamic, seconds, sr) -> Float32Array.
//
// Data-driven parts (train rows only): per-dynamic, per-MIDI spectral grid
// (steady harmonic ratios, onset ratios, onset->steady rise time), loudness,
// breath-noise ratio and onset noise shape, plus per-register, per-dynamic
// amplitude envelope and attack. Pitch is rendered from equal temperament
// (A4 = 440 Hz); measured `hz` is deliberately ignored. Fixed synthesis
// priors (vibrato, pitch scoop, breath modulation, noise filtering, release
// and fades) are documented here and in the test report.
//
// No I/O, no imports, no top-level side effects.

const MAXH = 16;
const DYNAMICS = ['pp', 'mf', 'ff'];
const TWO_PI = Math.PI * 2;
const LN2_1200 = Math.LN2 / 1200;
const PRIOR_SEED = 0x9e3779b9;
const KNOT_STEP = 4;
const KNOT_SIGMA = 2.2;

const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
const r6 = (x) => Number(Number(x).toFixed(6));
const finiteOr = (x, d) => (Number.isFinite(Number(x)) ? Number(x) : d);

function median(values) {
  const a = values.filter((v) => Number.isFinite(v)).sort((x, y) => x - y);
  if (!a.length) return 0;
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

function frac(x) {
  return x - Math.floor(x);
}

function cloneEnv(env) {
  return env.map((p) => [p[0], p[1]]);
}

// ---------------------------------------------------------------- priors ---
// Used when there are no usable train rows, or for features the recording
// summary does not carry (vibrato scope, per-note pitch motion, fades).
function priorModel() {
  const low = [1, 0.3, 0.16, 0.09, 0.055, 0.035, 0.022, 0.014, 0.009, 0.006, 0.004, 0.003, 0.002, 0.0015, 0.001, 0.0007];
  const mid = [1, 0.38, 0.22, 0.13, 0.08, 0.05, 0.032, 0.02, 0.013, 0.008, 0.005, 0.003, 0.002, 0.0015, 0.001, 0.0007];
  const high = [1, 0.48, 0.3, 0.19, 0.12, 0.08, 0.05, 0.032, 0.02, 0.013, 0.008, 0.005, 0.003, 0.002, 0.0015, 0.001];
  const profileFor = (midi) => (midi < 72 ? low : midi < 84 ? mid : high);
  const grid = [60, 64, 68, 72, 76, 80, 84, 88, 92, 96];
  const rawLevel = { pp: 0.35, mf: 1, ff: 1.7 };
  const maxLevel = rawLevel.ff;
  const spectral = {};
  for (const dyn of DYNAMICS) {
    spectral[dyn] = grid.map((midi) => {
      const p = profileFor(midi).map(r6);
      return {
        onsetT: 0.035,
        onset: p.slice(),
        steady: p.slice(),
        rise: new Array(MAXH).fill(0),
        level: r6(rawLevel[dyn] / maxLevel),
        noise: dyn === 'pp' ? 0.06 : dyn === 'mf' ? 0.05 : 0.07,
      };
    });
  }

  const riseEnv = (a) => [
    [0, 0],
    [0.035, 0.62 * a],
    [0.09, 0.92 * a + 0.05],
    [0.18, 0.99],
    [0.35, 1],
    [0.65, 1],
    [1, 1],
  ];
  const slowEnv = riseEnv(0.8);
  const mfEnv = [
    [0, 0], [0.035, 0.72], [0.09, 0.95], [0.18, 1], [0.35, 1], [0.65, 1], [1, 1],
  ];
  const ffEnv = [
    [0, 0], [0.035, 0.78], [0.09, 0.97], [0.18, 1], [0.35, 1], [0.65, 1], [1, 1],
  ];
  const noiseEnv = (onset) => [
    [0, onset], [0.05, onset * 0.8], [0.18, 1.05], [0.35, 1], [0.65, 1], [1, 1],
  ];
  const dyn = (level, noise, attack, env, nEnv, vibratoCents) => ({
    level,
    noise,
    attack,
    env: cloneEnv(env),
    noiseEnv: nEnv,
    bandEnv: [cloneEnv(env), cloneEnv(env), cloneEnv(env)],
    bandAttack: [attack, attack, attack],
    vibratoCents,
  });

  return {
    instrument: 'flute',
    version: 1,
    sampleRateHint: 44100,
    seed: PRIOR_SEED,
    source: { trainRows: 0, midiMin: 60, midiMax: 96, dynamics: [], fallback: true },
    grid,
    spectral,
    dynamics: {
      pp: dyn(0.35, 0.06, 0.1, slowEnv, noiseEnv(1.8), 5),
      mf: dyn(1, 0.05, 0.09, mfEnv, noiseEnv(1.9), 7),
      ff: dyn(1.7, 0.07, 0.08, ffEnv, noiseEnv(2.1), 9),
    },
    registers: [
      { lo: 0, hi: 71, levelMul: 1, noiseMul: 1, profile: low.slice(), tau: new Array(MAXH).fill(20) },
      { lo: 72, hi: 83, levelMul: 1, noiseMul: 1, profile: mid.slice(), tau: new Array(MAXH).fill(20) },
      { lo: 84, hi: 127, levelMul: 1, noiseMul: 1, profile: high.slice(), tau: new Array(MAXH).fill(20) },
    ],
    pitch: {
      scoopCents: 16,
      scoopTau: 0.045,
      vibratoRate: 4.85,
      vibratoDelay: 0.32,
      vibratoRamp: 0.3,
      driftCents: 1.2,
      driftRate: 0.37,
    },
    tone: { am1Freq: 0.61, am1Depth: 0.011, am2Freq: 1.13, am2Depth: 0.007 },
    noise: { highpassHz: 500, lowpassHz: 6500 },
    release: { durationMin: 0.06, durationMax: 0.28, durationFrac: 0.35, tauFrac: 0.42 },
    peak: { base: 0.9, max: 0.9 },
  };
}

// ------------------------------------------------------------ row parsing --
function isTrainRow(row) {
  return row && typeof row === 'object' && row.split === 'train';
}

function parseRow(row) {
  if (!row || !Array.isArray(row.frames)) return null;
  const midiRaw = Number(row.midi);
  if (!Number.isFinite(midiRaw)) return null;
  const midi = clamp(Math.round(midiRaw), 0, 127);
  const dyn = DYNAMICS.includes(row.dynamic) ? row.dynamic : 'mf';

  const frames = [];
  for (const f of row.frames) {
    if (!f || typeof f !== 'object') continue;
    const t = Number(f.t);
    const rms = Number(f.rms);
    if (!Number.isFinite(t) || t < 0) continue;
    if (!Number.isFinite(rms) || rms <= 0) continue;
    const hs = Array.isArray(f.h) ? f.h : null;
    if (!hs) continue;
    const h0 = Number(hs[0]);
    if (!Number.isFinite(h0) || h0 <= 1e-12) continue;
    const ratios = new Array(MAXH).fill(0);
    for (let h = 1; h < MAXH; h++) {
      const v = Number(hs[h]);
      ratios[h] = Number.isFinite(v) && v > 0 ? v / h0 : 0;
    }
    const noise = clamp(finiteOr(f.noise, 0), 0, 0.95);
    frames.push({ t, rms, ratios, noise });
  }
  if (!frames.length) return null;
  frames.sort((a, b) => a.t - b.t);

  const late = frames.filter((f) => f.t >= 0.65);
  const levelSrc = late.length ? late : frames.filter((f) => f.t >= 0.35);
  const levelRms = median((levelSrc.length ? levelSrc : frames).map((f) => f.rms));
  if (!(levelRms > 1e-9)) return null;
  const noiseSrc = frames.filter((f) => f.t >= 0.35);
  const steadyNoise = median((noiseSrc.length ? noiseSrc : frames).map((f) => f.noise));
  const attack = Number(row.attack);

  return {
    midi,
    dyn,
    frames,
    levelRms,
    steadyNoise,
    attack: Number.isFinite(attack) && attack > 0 ? clamp(attack, 0.005, 0.6) : null,
    curve: analyzeSpectrum(frames),
  };
}

// Onset -> steady harmonic ratios: first frame gives the onset spectrum, the
// late frames (>= 0.65 s) give the steady spectrum, and the crossing of 80 %
// of that change gives a rise time. Both rising (flute low register) and
// falling (bright attack) spectra are supported.
function analyzeSpectrum(frames) {
  const late = frames.filter((f) => f.t >= 0.65);
  const steadySrc = late.length ? late : frames.filter((f) => f.t >= 0.35);
  const base = steadySrc.length ? steadySrc : frames;
  const steady = new Array(MAXH).fill(0);
  steady[0] = 1;
  for (let h = 1; h < MAXH; h++) steady[h] = clamp(median(base.map((f) => f.ratios[h])), 0, 3);

  const first = frames[0];
  const onsetT = clamp(first.t, 0.02, 0.2);
  const onset = new Array(MAXH).fill(0);
  onset[0] = 1;
  for (let h = 1; h < MAXH; h++) onset[h] = clamp(first.ratios[h], 0, 3);

  const rise = new Array(MAXH).fill(0);
  for (let h = 1; h < MAXH; h++) {
    const st = steady[h];
    const on = onset[h];
    const change = st - on;
    const scale = Math.max(0.06, 0.15 * Math.max(st, on));
    if (Math.max(st, on) < 1e-4 || Math.abs(change) <= scale) continue;
    const target = on + 0.8 * change;
    const rising = change > 0;
    let prevT = onsetT;
    let prevV = on;
    let found = false;
    for (const f of frames) {
      if (f.t <= onsetT + 1e-9) continue;
      const v = f.ratios[h];
      if ((rising && v >= target) || (!rising && v <= target)) {
        const den = v - prevV;
        const u = Math.abs(den) > 1e-9 ? clamp((target - prevV) / den, 0, 1) : 0;
        rise[h] = clamp(prevT + u * (f.t - prevT) - onsetT, 0.04, 1.5);
        found = true;
        break;
      }
      prevT = f.t;
      prevV = v;
    }
    if (!found) {
      const lastT = frames[frames.length - 1].t;
      rise[h] = clamp(lastT - onsetT, 0.05, 1.5);
    }
  }
  return { onsetT, onset, steady, rise };
}

function weightedEntry(rows, knot) {
  const wsum = { value: 0 };
  const onsetT = { value: 0 };
  const onset = new Array(MAXH).fill(0);
  const steady = new Array(MAXH).fill(0);
  const rise = new Array(MAXH).fill(0);
  let level = 0;
  let noise = 0;
  for (const row of rows) {
    const d = Math.abs(row.midi - knot);
    if (d > 6) continue;
    const w = Math.exp(-0.5 * (d / KNOT_SIGMA) ** 2);
    if (w < 1e-3) continue;
    wsum.value += w;
    onsetT.value += w * row.curve.onsetT;
    level += w * row.levelRms;
    noise += w * row.steadyNoise;
    for (let h = 1; h < MAXH; h++) {
      onset[h] += w * row.curve.onset[h];
      steady[h] += w * row.curve.steady[h];
      rise[h] += w * row.curve.rise[h];
    }
  }
  if (wsum.value < 0.05) return null;
  const w = wsum.value;
  const onsetOut = new Array(MAXH).fill(0);
  const steadyOut = new Array(MAXH).fill(0);
  const riseOut = new Array(MAXH).fill(0);
  onsetOut[0] = 1;
  steadyOut[0] = 1;
  for (let h = 1; h < MAXH; h++) {
    onsetOut[h] = r6(clamp(onset[h] / w, 0, 3));
    steadyOut[h] = r6(clamp(steady[h] / w, 0, 3));
    riseOut[h] = r6(clamp(rise[h] / w, 0, 1.5));
  }
  return {
    onsetT: r6(clamp(onsetT.value / w, 0.02, 0.25)),
    onset: onsetOut,
    steady: steadyOut,
    rise: riseOut,
    level: r6(level / w),
    noise: r6(clamp(noise / w, 0.0003, 0.6)),
  };
}

function buildBands(pre) {
  const uniq = [...new Set(pre.map((p) => p.midi))].sort((a, b) => a - b);
  let b1;
  let b2;
  if (uniq.length >= 3) {
    b1 = uniq[Math.floor((uniq.length - 1) / 3)];
    b2 = uniq[Math.floor((2 * (uniq.length - 1)) / 3)];
  } else if (uniq.length === 2) {
    b1 = uniq[0];
    b2 = uniq[1];
  } else {
    b1 = 71;
    b2 = 83;
  }
  if (!(b1 < b2)) b2 = Math.min(127, b1 + 12);
  if (!(b1 < b2)) b1 = Math.max(0, b2 - 12);
  return [
    { lo: 0, hi: b1 },
    { lo: b1 + 1, hi: b2 },
    { lo: b2 + 1, hi: 127 },
  ];
}

function buildEnv(rowsD, fallbackEnv, tMax = 1.0) {
  const acc = new Map();
  for (const row of rowsD) {
    for (const f of row.frames) {
      if (f.t > tMax || f.t <= 0) continue;
      const rel = clamp(f.rms / row.levelRms, 0.02, 1.5);
      const key = Math.round(f.t * 1000);
      const cur = acc.get(key) || { sum: 0, n: 0 };
      cur.sum += rel;
      cur.n++;
      acc.set(key, cur);
    }
  }
  const keys = [...acc.keys()].sort((a, b) => a - b);
  const points = [[0, 0]];
  for (const key of keys) {
    const e = acc.get(key);
    points.push([r6(key / 1000), r6(e.sum / e.n)]);
  }
  return points.length >= 2 ? points : cloneEnv(fallbackEnv);
}

function buildNoiseEnv(rowsD, fallbackEnv) {
  const acc = new Map();
  for (const row of rowsD) {
    const base = Math.max(row.steadyNoise, 0.001);
    for (const f of row.frames) {
      if (f.t > 0.5 || f.t < 0) continue;
      const rel = clamp(f.noise / base, 0.2, 4);
      const key = Math.round(f.t * 1000);
      const cur = acc.get(key) || { sum: 0, n: 0 };
      cur.sum += rel;
      cur.n++;
      acc.set(key, cur);
    }
  }
  const keys = [...acc.keys()].sort((a, b) => a - b);
  if (!keys.length) return cloneEnv(fallbackEnv);
  const first = acc.get(keys[0]);
  const points = [[0, r6(clamp((first.sum / first.n) * 1.2, 0.2, 4))]];
  for (const key of keys) {
    const e = acc.get(key);
    points.push([r6(key / 1000), r6(e.sum / e.n)]);
  }
  points.push([0.65, 1]);
  return points;
}

function envPlateau(env) {
  const late = env.filter((p) => p[0] >= 0.35);
  const src = late.length ? late : env;
  return median(src.map((p) => p[1])) || 1;
}

function estimateAttack(env, fallback) {
  const plateau = envPlateau(env);
  if (!(plateau > 0)) return fallback;
  const target = 0.9 * plateau;
  let prev = [0, 0];
  for (const p of env) {
    if (p[0] <= 0) {
      prev = p;
      continue;
    }
    if (p[1] >= target) {
      const den = p[1] - prev[1];
      const u = Math.abs(den) > 1e-9 ? clamp((target - prev[1]) / den, 0, 1) : 0;
      return r6(clamp(prev[0] + u * (p[0] - prev[0]), 0.02, 0.8));
    }
    prev = p;
  }
  return fallback;
}

function fillGrid(entries) {
  const valid = [];
  entries.forEach((e, i) => {
    if (e) valid.push(i);
  });
  if (!valid.length) return null;
  return entries.map((e, i) => {
    if (e) return e;
    let best = valid[0];
    for (const j of valid) if (Math.abs(j - i) < Math.abs(best - i)) best = j;
    const src = entries[best];
    return {
      onsetT: src.onsetT,
      onset: src.onset.slice(),
      steady: src.steady.slice(),
      rise: src.rise.slice(),
      level: src.level,
      noise: src.noise,
    };
  });
}

function interpTable(entries, grid, midi) {
  if (!Array.isArray(entries) || !entries.length) return null;
  if (midi <= grid[0]) return entries[0];
  if (midi >= grid[grid.length - 1]) return entries[entries.length - 1];
  let i = 0;
  while (i + 1 < grid.length && midi > grid[i + 1]) i++;
  const a = entries[i];
  const b = entries[Math.min(i + 1, entries.length - 1)];
  const u = (midi - grid[i]) / (grid[i + 1] - grid[i]);
  const lerpArr = (x, y) => x.map((v, k) => v + ((Number.isFinite(y[k]) ? y[k] : v) - v) * u);
  return {
    onsetT: a.onsetT + (b.onsetT - a.onsetT) * u,
    onset: lerpArr(a.onset, b.onset),
    steady: lerpArr(a.steady, b.steady),
    rise: lerpArr(a.rise, b.rise),
    level: a.level + (b.level - a.level) * u,
    noise: a.noise + (b.noise - a.noise) * u,
  };
}

// -------------------------------------------------------------- fitting ----
export function fit(rows) {
  const prior = priorModel();
  const all = Array.isArray(rows) ? rows : [];
  const trains = all.filter(isTrainRow);
  const pre = [];
  for (const row of trains) {
    const p = parseRow(row);
    if (p) pre.push(p);
  }
  if (!pre.length) return prior;

  const midis = pre.map((p) => p.midi);
  const minMidi = Math.min(...midis);
  const maxMidi = Math.max(...midis);
  const grid = [];
  for (let m = Math.floor(minMidi / KNOT_STEP) * KNOT_STEP; m <= Math.ceil(maxMidi / KNOT_STEP) * KNOT_STEP; m += KNOT_STEP) {
    grid.push(m);
  }
  if (grid.length < 2) grid.push(grid[0] + KNOT_STEP);

  const present = DYNAMICS.filter((d) => pre.some((p) => p.dyn === d));
  const spectral = {};
  for (const d of present) {
    const rowsD = pre.filter((p) => p.dyn === d);
    spectral[d] = fillGrid(grid.map((knot) => weightedEntry(rowsD, knot)));
  }
  // No train rows for a dynamic: reuse the nearest available one unchanged
  // (no invented dynamic contrast/spectrum).
  const srcKey = present.includes('mf') ? 'mf' : present[0];
  for (const d of DYNAMICS) {
    if (!spectral[d]) {
      spectral[d] = spectral[srcKey].map((e) => ({
        onsetT: e.onsetT,
        onset: e.onset.slice(),
        steady: e.steady.slice(),
        rise: e.rise.slice(),
        level: e.level,
        noise: e.noise,
      }));
    }
  }

  let maxLevel = 0;
  for (const d of DYNAMICS) for (const e of spectral[d]) maxLevel = Math.max(maxLevel, e.level);
  if (!(maxLevel > 1e-9)) maxLevel = 1;
  for (const d of DYNAMICS) {
    for (const e of spectral[d]) {
      e.level = r6(clamp(e.level / maxLevel, 0, 1));
      e.noise = r6(clamp(e.noise, 0.0003, 0.6));
    }
  }

  const bands = buildBands(pre);
  const dynamics = {};
  for (const d of present) {
    const rowsD = pre.filter((p) => p.dyn === d);
    const env = buildEnv(rowsD, prior.dynamics[d].env);
    const noiseEnv = buildNoiseEnv(rowsD, prior.dynamics[d].noiseEnv);
    const attack = estimateAttack(env, prior.dynamics[d].attack);
    const bandEnv = bands.map((band) => {
      const rowsBand = rowsD.filter((p) => p.midi >= band.lo && p.midi <= band.hi);
      return rowsBand.length ? buildEnv(rowsBand, env) : cloneEnv(env);
    });
    const bandAttack = bandEnv.map((e) => estimateAttack(e, attack));
    dynamics[d] = {
      level: r6(median(rowsD.map((p) => p.levelRms))),
      noise: r6(median(rowsD.map((p) => p.steadyNoise))),
      attack,
      env,
      noiseEnv,
      bandEnv,
      bandAttack,
      vibratoCents: prior.dynamics[d].vibratoCents,
    };
  }
  // No train rows for a dynamic: reuse the reference dynamic's measured
  // envelope/attack unchanged (no invented contrast).
  for (const d of DYNAMICS) {
    if (dynamics[d]) continue;
    const src = dynamics[srcKey];
    dynamics[d] = {
      level: r6(src.level),
      noise: r6(src.noise),
      attack: r6(src.attack),
      env: cloneEnv(src.env),
      noiseEnv: cloneEnv(src.noiseEnv),
      bandEnv: src.bandEnv.map(cloneEnv),
      bandAttack: src.bandAttack.slice(),
      vibratoCents: prior.dynamics[d].vibratoCents,
    };
  }

  const registers = bands.map((band) => {
    const center = clamp((band.lo + band.hi) / 2, 55, 100);
    const spec = interpTable(spectral.mf, grid, center) || prior.spectral.mf[0];
    return {
      lo: band.lo,
      hi: band.hi,
      levelMul: 1,
      noiseMul: 1,
      profile: spec.steady.slice(),
      tau: new Array(MAXH).fill(20),
    };
  });

  return {
    instrument: 'flute',
    version: 1,
    sampleRateHint: 44100,
    seed: PRIOR_SEED,
    source: {
      trainRows: trains.length,
      midiMin: minMidi,
      midiMax: maxMidi,
      dynamics: present,
      fallback: false,
    },
    grid,
    spectral,
    dynamics,
    registers,
    pitch: { ...prior.pitch },
    tone: { ...prior.tone },
    noise: { ...prior.noise },
    release: { ...prior.release },
    peak: { ...prior.peak },
  };
}

// -------------------------------------------------------------- rendering --
function findBandIndex(registers, midi) {
  const list = Array.isArray(registers) ? registers : [];
  for (let i = 0; i < list.length; i++) {
    const r = list[i];
    if (r && Number.isFinite(r.lo) && Number.isFinite(r.hi) && midi >= r.lo && midi <= r.hi) return i;
  }
  let best = 0;
  let bestDist = Infinity;
  for (let i = 0; i < list.length; i++) {
    const r = list[i];
    if (!r) continue;
    const lo = finiteOr(r.lo, 0);
    const hi = finiteOr(r.hi, 127);
    const d = midi < lo ? lo - midi : midi > hi ? midi - hi : 0;
    if (d < bestDist) {
      bestDist = d;
      best = i;
    }
  }
  return best;
}

function normalizeEnv(env, fallback) {
  const src = Array.isArray(env) && env.length ? env : fallback;
  const ts = [];
  const vs = [];
  for (const p of src) {
    if (!Array.isArray(p) || p.length < 2) continue;
    const t = Number(p[0]);
    const v = Number(p[1]);
    if (!Number.isFinite(t) || !Number.isFinite(v) || t < 0) continue;
    if (ts.length && t <= ts[ts.length - 1]) continue;
    ts.push(t);
    vs.push(Math.max(0, v));
  }
  if (!ts.length) {
    ts.push(0, 1);
    vs.push(1, 1);
  } else if (ts[0] > 0) {
    ts.unshift(0);
    vs.unshift(0);
  }
  return { ts, vs };
}

function mulberry32(a) {
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function mixSeed(h, x) {
  h ^= x | 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

function noiseSeed(model, midi, dynKey, seconds, rate) {
  const base = Number.isFinite(model.seed) ? model.seed >>> 0 : PRIOR_SEED;
  let h = mixSeed(base, midi);
  h = mixSeed(h, (dynKey.charCodeAt(0) << 8) | dynKey.charCodeAt(1));
  h = mixSeed(h, Math.round(seconds * 10000));
  h = mixSeed(h, rate);
  return h >>> 0;
}

export function render(model, midi, dynamic, seconds, sr = 44100, voice = {}) {
  const rate = Number.isFinite(Number(sr)) && Number(sr) > 0 ? Math.round(Number(sr)) : 44100;
  const dur = Number.isFinite(Number(seconds)) && Number(seconds) > 0 ? Number(seconds) : 0;
  const N = Math.round(dur * rate);
  const out = new Float32Array(Math.max(0, N));
  if (N <= 0) return out;

  const m = model && typeof model === 'object' ? model : priorModel();
  const prior = priorModel();
  const midiN = clamp(Math.round(finiteOr(midi, 60)), 0, 127);
  const dynKey = DYNAMICS.includes(dynamic) ? dynamic : 'mf';
  const dyn = (m.dynamics && (m.dynamics[dynKey] || m.dynamics.mf)) || prior.dynamics[dynKey] || prior.dynamics.mf;
  const grid = Array.isArray(m.grid) && m.grid.length >= 2 ? m.grid : prior.grid;
  const table = (m.spectral && (m.spectral[dynKey] || m.spectral.mf)) || prior.spectral[dynKey];
  const spec = interpTable(table, grid, midiN) || prior.spectral[dynKey][0];

  const f0 = 440 * Math.pow(2, (midiN - 69) / 12);
  const peakCfg = m.peak || prior.peak;
  const basePeak = clamp(finiteOr(peakCfg.base, 0.9), 0.02, 0.9);
  const maxPeak = clamp(finiteOr(peakCfg.max, 0.9), 0.1, 0.94);
  const desiredPeak = clamp(basePeak * clamp(finiteOr(spec.level, 0.5), 0, 1), 0.02, maxPeak);

  const steady = new Array(MAXH).fill(0);
  const onset = new Array(MAXH).fill(0);
  const rise = new Array(MAXH).fill(0);
  steady[0] = 1;
  onset[0] = 1;
  for (let h = 1; h < MAXH; h++) {
    steady[h] = clamp(finiteOr(spec.steady && spec.steady[h], 0), 0, 3);
    onset[h] = clamp(finiteOr(spec.onset && spec.onset[h], 0), 0, 3);
    rise[h] = clamp(finiteOr(spec.rise && spec.rise[h], 0), 0, 1.5);
  }
  const onsetT = clamp(finiteOr(spec.onsetT, 0.035), 0.02, 0.25);
  let harmonics = 1;
  for (let h = 0; h < MAXH; h++) if (Math.max(steady[h], onset[h]) > 1e-3) harmonics = h + 1;

  const bandIdx = findBandIndex(m.registers || prior.registers, midiN);
  const bandEnv = dyn.bandEnv && Array.isArray(dyn.bandEnv[bandIdx]) ? dyn.bandEnv[bandIdx] : dyn.env;
  const env = normalizeEnv(bandEnv, prior.dynamics.mf.env);
  const noiseEnv = normalizeEnv(dyn.noiseEnv || dyn.env, prior.dynamics.mf.noiseEnv);
  const envT = env.ts;
  const envV = env.vs;
  if (envT[0] <= 1e-9) envV[0] = 0;
  const envN = envT.length;
  const nEnvT = noiseEnv.ts;
  const nEnvV = noiseEnv.vs;
  const nEnvN = nEnvT.length;

  const noiseRatio = clamp(finiteOr(spec.noise, 0.05), 0.0003, 0.65);
  const noiseAmpRatio = Math.sqrt(noiseRatio / (1 - noiseRatio));

  const attack = clamp(finiteOr(dyn.bandAttack && dyn.bandAttack[bandIdx], finiteOr(dyn.attack, 0.12)), 0.02, 0.8);
  const pitchCfg = m.pitch || prior.pitch;
  const scoopCents = clamp(finiteOr(pitchCfg.scoopCents, 16), 0, 60);
  const scoopTau = clamp(attack * 0.25, 0.02, 0.08);
  const vibRate = clamp(finiteOr(pitchCfg.vibratoRate, 4.85), 2, 9);
  const vibDelay = clamp(0.2 + attack * 1.5, 0.3, 0.8);
  const vibRamp = clamp(finiteOr(pitchCfg.vibratoRamp, 0.3), 0.05, 1.5);
  const vibDepth = clamp(finiteOr(dyn.vibratoCents, 7), 0, 40);
  const driftCents = clamp(finiteOr(pitchCfg.driftCents, 1.2), 0, 10);
  const driftRate = clamp(finiteOr(pitchCfg.driftRate, 0.37), 0.05, 2);

  const tone = m.tone || prior.tone;
  const am1Freq = clamp(finiteOr(tone.am1Freq, 0.61), 0.05, 4);
  const am1Depth = clamp(finiteOr(tone.am1Depth, 0.011), 0, 0.05);
  const am2Freq = clamp(finiteOr(tone.am2Freq, 1.13), 0.05, 6);
  const am2Depth = clamp(finiteOr(tone.am2Depth, 0.007), 0, 0.05);

  const noiseCfg = m.noise || prior.noise;
  const hpHz = clamp(finiteOr(noiseCfg.highpassHz, 500), 100, rate * 0.3);
  const lpHz = clamp(finiteOr(noiseCfg.lowpassHz, 6500), hpHz + 200, rate * 0.45);

  const relCfg = m.release || prior.release;
  const relDur = clamp(
    clamp(finiteOr(relCfg.durationFrac, 0.35) * dur, finiteOr(relCfg.durationMin, 0.06), finiteOr(relCfg.durationMax, 0.28)),
    0.01,
    dur,
  );
  const relStart = voice.linkOut ? dur : Math.max(0, dur - relDur);
  const relTau = Math.max(0.01, relDur * clamp(finiteOr(relCfg.tauFrac, 0.42), 0.15, 0.8));
  const relStep = Math.exp(-1 / (relTau * rate));

  const baseStep = (TWO_PI * f0) / rate;
  const phase0 = TWO_PI * frac(midiN * 0.7548776662 + dynKey.length * 0.31);
  const pmPhase = TWO_PI * frac(midiN * 0.3819660113 + 0.17);
  const amPhaseA = TWO_PI * frac(midiN * 0.6180339887 + 0.13);
  const amPhaseB = TWO_PI * frac(midiN * 0.4142135624 + 0.71);

  const off = new Float64Array(MAXH);
  const rising = new Uint8Array(MAXH);
  for (let h = 1; h < harmonics; h++) {
    off[h] = TWO_PI * frac(0.6180339887 * (h + 1) * (h + 1) + 0.377 * (h + 1));
    rising[h] = rise[h] >= 0.04 && Math.abs(steady[h] - onset[h]) > 1e-6 ? 1 : 0;
  }

  const noiseEnvOut = new Float32Array(N);
  let phase = 0;
  let envIdx = 0;
  let nEnvIdx = 0;
  let relState = 1;

  for (let i = 0; i < N; i++) {
    const t = i / rate;
    while (envIdx + 1 < envN && t > envT[envIdx + 1]) envIdx++;
    let ampEnv;
    if (envIdx + 1 < envN) {
      const t0 = envT[envIdx];
      const t1 = envT[envIdx + 1];
      const v0 = envV[envIdx];
      const v1 = envV[envIdx + 1];
      const u = t1 > t0 ? clamp((t - t0) / (t1 - t0), 0, 1) : 0;
      const s = u * u * (3 - 2 * u);
      ampEnv = v0 + (v1 - v0) * s;
    } else {
      ampEnv = envV[envN - 1];
    }

    while (nEnvIdx + 1 < nEnvN && t > nEnvT[nEnvIdx + 1]) nEnvIdx++;
    let nShape;
    if (nEnvIdx + 1 < nEnvN) {
      const t0 = nEnvT[nEnvIdx];
      const t1 = nEnvT[nEnvIdx + 1];
      const v0 = nEnvV[nEnvIdx];
      const v1 = nEnvV[nEnvIdx + 1];
      const u = t1 > t0 ? clamp((t - t0) / (t1 - t0), 0, 1) : 0;
      const s = u * u * (3 - 2 * u);
      nShape = v0 + (v1 - v0) * s;
    } else {
      nShape = nEnvV[nEnvN - 1];
    }
    nShape = clamp(nShape, 0.05, voice.linkIn ? 1 : 5);

    if (voice.linkIn) ampEnv += (1 - ampEnv) * (1 - Math.min(1, t / .24)) ** 2;
    if (t > relStart) relState *= relStep;

    let cents = -(voice.linkIn ? 0 : scoopCents) * Math.exp(-t / scoopTau);
    if (t > vibDelay) {
      const u = clamp((t - vibDelay) / vibRamp, 0, 1);
      const s = u * u * (3 - 2 * u);
      cents += vibDepth * s * Math.sin(TWO_PI * vibRate * t + phase0);
    }
    cents += driftCents * Math.sin(TWO_PI * driftRate * t + pmPhase);
    const pitchFactor = Math.exp(cents * LN2_1200);
    phase += baseStep * pitchFactor;

    const am = 1 + am1Depth * Math.sin(TWO_PI * am1Freq * t + amPhaseA) + am2Depth * Math.sin(TWO_PI * am2Freq * t + amPhaseB);

    let toneSum = 0;
    let sq = 0;
    for (let h = 0; h < harmonics; h++) {
      let ratioAmp = 1;
      if (h > 0) {
        if (!rising[h]) {
          ratioAmp = steady[h];
        } else {
          const u = t <= onsetT ? 0 : clamp((t - onsetT) / rise[h], 0, 1);
          const s = u * u * (3 - 2 * u);
          ratioAmp = onset[h] + (steady[h] - onset[h]) * s;
          if (ratioAmp < 0) ratioAmp = 0;
        }
      }
      const amp = ratioAmp * ampEnv * relState;
      if (amp === 0) continue;
      toneSum += amp * Math.sin((h + 1) * phase + off[h]);
      sq += amp * amp;
    }
    out[i] = toneSum * am;
    noiseEnvOut[i] = Math.sqrt(sq * 0.5) * noiseAmpRatio * nShape;
  }

  // Breath noise: deterministic PRNG -> band-limited air noise, scaled to the
  // instantaneous tonal RMS so the data-driven noise ratio is honoured.
  if (noiseAmpRatio > 1e-5) {
    const rng = mulberry32(noiseSeed(m, midiN, dynKey, dur, rate));
    const noise = new Float32Array(N);
    const aHp = 1 - Math.exp((-TWO_PI * hpHz) / rate);
    const aLp = 1 - Math.exp((-TWO_PI * lpHz) / rate);
    let lpA = 0;
    let lpB = 0;
    for (let i = 0; i < N; i++) {
      const white = rng() * 2 - 1;
      lpA += aHp * (white - lpA);
      const hp = white - lpA;
      lpB += aLp * (hp - lpB);
      noise[i] = lpB;
    }
    let energy = 0;
    for (let i = 0; i < N; i++) energy += noise[i] * noise[i];
    const nrms = Math.sqrt(energy / N);
    if (nrms > 1e-12) {
      const g = 1 / nrms;
      for (let i = 0; i < N; i++) {
        const residual = noise[i] * g * noiseEnvOut[i];
        out[i] += voice.colour ? voice.colour(i / rate, residual) : residual;
      }
    }
  }

  // Normalise to a deterministic per-dynamic peak and cap well below 1.0.
  let peak = 0;
  for (let i = 0; i < N; i++) {
    const v = out[i] < 0 ? -out[i] : out[i];
    if (v > peak) peak = v;
  }
  if (!(peak > 1e-9)) return out;
  const scale = voice.fixed ?? desiredPeak / peak;
  voice.gain = scale;
  for (let i = 0; i < N; i++) out[i] *= scale;

  // Short anti-click fades; the tail ends at exactly zero.
  const fadeIn = Math.min(Math.round(0.0015 * rate), N >> 1);
  for (let i = 0; i < fadeIn; i++) {
    const u = i / fadeIn;
    out[i] *= 0.5 - 0.5 * Math.cos(Math.PI * u);
  }
  const fadeOut = Math.min(Math.round(0.012 * rate), N >> 1);
  for (let i = 0; i < fadeOut; i++) {
    const u = i / fadeOut;
    const idx = N - 1 - i;
    out[idx] *= 0.5 + 0.5 * Math.cos(Math.PI * u);
  }
  out[N - 1] = 0;
  return out;
}
