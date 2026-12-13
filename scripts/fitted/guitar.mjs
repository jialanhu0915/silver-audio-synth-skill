// 古典吉他：特征驱动的拨弦加法合成模型。
//
// 接口（instrument-lab/contract.md）：
//   fit(rows) -> 可 JSON 序列化的模型对象；只用 split 为 "train" 的行。
//   render(model, midi, dynamic, seconds, sr = 44100) -> 单声道 Float32Array，
//   长度 Math.round(seconds * sr)，包含末尾淡出，峰值 < 0.95，同参字节确定。
//
// 设计：
// - 音高固定用十二平均律（A4 = 440），忽略 row.hz，不复制录音音偏。
// - 每个音 16 个谐波各自一条指数衰减包络；谐波初始振幅与衰减时间常数
//   作为 midi（u）和力度（v）的线性特征模型，由 train 行拟合：
//       log A_k = c0_k + c1_k * u + c2_k * v
//       log τ_k = c0_k + c1_k * u + c2_k * v
//   其中 u = (midi - 64) / 12，v = -1/0/+1 对应 pp/mf/ff。
//   数据不足时用微弱先验（通用拨弦梳状谱 + 1/k 倾斜）收缩，避免过拟合。
// - 初始谐波谱由首帧实测值按该谐波衰减率反推回 t=0，再归一化；
//   这样合成结果在后续帧上不会重复衰减。
// - noise 作为非谐波能量比例，合成一段确定性短噪声（拨弦瞬态）。
// - 末端固定淡出；峰值按力度目标归一化到 0.9 以下。
// - 仅 Node 内置能力（实际连内置模块都不用），顶层无副作用。

const HARMONIC_COUNT = 16;
const A4_MIDI = 69;
const A4_HZ = 440;
const DYN_INDEX = { pp: 0, mf: 1, ff: 2 };
const DEFAULT_ATTACK = 0.01;

const clamp = (value, low, high) => (value < low ? low : value > high ? high : value);
const round8 = (value) => Math.round(value * 1e8) / 1e8;

function toNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function median(values) {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// 无数据时的通用拨弦先验：拨弦位置梳状谱 + 幅度倾斜，仅用于收缩。
function defaultProfile() {
  const values = new Array(HARMONIC_COUNT);
  let sum = 0;
  for (let k = 1; k <= HARMONIC_COUNT; k++) {
    const comb = Math.abs(Math.sin(Math.PI * k * 0.18)) + 0.12;
    const value = comb / Math.pow(k, 0.9);
    values[k - 1] = value;
    sum += value;
  }
  for (let i = 0; i < HARMONIC_COUNT; i++) values[i] /= sum;
  return values;
}

function defaultTaus() {
  const values = new Array(HARMONIC_COUNT);
  for (let k = 1; k <= HARMONIC_COUNT; k++) values[k - 1] = 2.6 / Math.pow(k, 1.15);
  return values;
}

function makeDefaultModel() {
  const profile = defaultProfile();
  const taus = defaultTaus();
  const profileC0 = profile.map((v) => round8(Math.log(v)));
  const profileC1 = new Array(HARMONIC_COUNT).fill(0);
  const profileC2 = new Array(HARMONIC_COUNT);
  const tauC0 = taus.map((v) => round8(Math.log(v)));
  const tauC1 = new Array(HARMONIC_COUNT).fill(0);
  const tauC2 = new Array(HARMONIC_COUNT).fill(0);
  for (let k = 1; k <= HARMONIC_COUNT; k++) {
    // 力度先验：越响越高频明亮（每谐波 k 的相对增益 k^0.22）。
    profileC2[k - 1] = round8(0.22 * Math.log(k));
  }
  return {
    format: 'instrument-lab/guitar',
    version: 1,
    harmonicCount: HARMONIC_COUNT,
    midiMin: 40,
    midiMax: 88,
    uMin: (40 - 64) / 12,
    uMax: (88 - 64) / 12,
    uMean: 0,
    profile: { c0: profileC0, c1: profileC1, c2: profileC2 },
    tau: { c0: tauC0, c1: tauC1, c2: tauC2 },
    attack: { pp: 0.011, mf: 0.01, ff: 0.009 },
    noiseLevel: { pp: 0.06, mf: 0.1, ff: 0.14 },
    noiseTau: { pp: 0.05, mf: 0.05, ff: 0.05 },
    peakTarget: { pp: 0.34, mf: 0.6, ff: 0.84 },
    peakPitchSlope: 0,
    rowCount: 0,
  };
}

// ---- 行特征提取 -----------------------------------------------------------

function extractRow(row) {
  const rawFrames = Array.isArray(row.frames) ? row.frames : [];
  const frames = [];
  for (const frame of rawFrames) {
    if (!frame || typeof frame !== 'object') continue;
    const t = toNumber(frame.t);
    if (t === null || t < 0 || !Array.isArray(frame.h)) continue;
    const h = new Array(HARMONIC_COUNT).fill(0);
    let hasHarmonic = false;
    const count = Math.min(HARMONIC_COUNT, frame.h.length);
    for (let k = 0; k < count; k++) {
      const value = toNumber(frame.h[k]);
      if (value !== null && value > 0) {
        h[k] = value;
        hasHarmonic = true;
      }
    }
    if (!hasHarmonic) continue;
    frames.push({ t, h, noise: toNumber(frame.noise) });
  }
  if (frames.length === 0) return null;
  frames.sort((a, b) => a.t - b.t);

  let scale = 0;
  for (const frame of frames) {
    for (let k = 0; k < HARMONIC_COUNT; k++) if (frame.h[k] > scale) scale = frame.h[k];
  }
  if (!(scale > 0)) return null;

  const midi = clamp(Math.round(toNumber(row.midi) ?? 60), 0, 127);
  const dynamic = DYN_INDEX[row.dynamic] !== undefined ? row.dynamic : 'mf';
  const dynIndex = DYN_INDEX[dynamic];

  // 首帧谐波谱（归一化），作为起音谱的测量值。
  const first = frames[0];
  const measured = new Array(HARMONIC_COUNT).fill(0);
  let measuredSum = 0;
  for (let k = 0; k < HARMONIC_COUNT; k++) {
    measured[k] = first.h[k];
    measuredSum += measured[k];
  }
  if (!(measuredSum > 0)) return null;
  for (let k = 0; k < HARMONIC_COUNT; k++) measured[k] /= measuredSum;

  // 每谐波衰减时间常数：对 >= 0.04 s 的帧做 log 振幅线性回归。
  const taus = new Array(HARMONIC_COUNT).fill(null);
  const tauWeights = new Array(HARMONIC_COUNT).fill(0);
  const threshold = scale * 1e-4;
  for (let k = 0; k < HARMONIC_COUNT; k++) {
    const xs = [];
    const ys = [];
    for (const frame of frames) {
      if (frame.t < 0.04 || frame.h[k] < threshold) continue;
      xs.push(frame.t);
      ys.push(Math.log(frame.h[k]));
    }
    if (xs.length < 2 || xs[xs.length - 1] - xs[0] < 0.12) continue;
    const meanX = xs.reduce((s, v) => s + v, 0) / xs.length;
    const meanY = ys.reduce((s, v) => s + v, 0) / ys.length;
    let num = 0;
    let den = 0;
    for (let i = 0; i < xs.length; i++) {
      const dx = xs[i] - meanX;
      num += dx * (ys[i] - meanY);
      den += dx * dx;
    }
    if (den <= 1e-9) continue;
    const slope = num / den;
    if (slope < -1e-3) {
      taus[k] = clamp(-1 / slope, 0.05, 20);
      tauWeights[k] = clamp(xs.length / 3, 0.75, 3);
    }
  }

  // 拨弦前沿有手指噪声。用多帧衰减补偿后的中位数，避免把最初 35 ms 当作整段频谱。
  const profile = new Array(HARMONIC_COUNT).fill(0);
  let profileSum = 0;
  for (let k = 0; k < HARMONIC_COUNT; k++) {
    const tau = taus[k];
    const estimates = frames.filter(f => f.t >= .08 && f.t <= .7 && f.h[k] > 0)
      .map(f => f.h[k] * (tau === null ? 1 : Math.exp(Math.min(3, f.t / tau))));
    profile[k] = median(estimates) ?? first.h[k];
    profileSum += profile[k];
  }
  if (!(profileSum > 0)) return null;
  for (let k = 0; k < HARMONIC_COUNT; k++) profile[k] /= profileSum;

  // 非谐波噪声：首帧比例 + 衰减时间常数。
  let noise0 = first.noise;
  if (noise0 === null) noise0 = 0;
  noise0 = clamp(noise0, 0, 1);
  const noisePoints = frames.filter(
    (frame) => frame.t >= 0.02 && frame.noise !== null && frame.noise > 0.02,
  );
  let noiseTau = 0.05;
  if (noisePoints.length >= 2) {
    const xs = noisePoints.map((frame) => frame.t);
    const ys = noisePoints.map((frame) => Math.log(frame.noise));
    const meanX = xs.reduce((s, v) => s + v, 0) / xs.length;
    const meanY = ys.reduce((s, v) => s + v, 0) / ys.length;
    let num = 0;
    let den = 0;
    for (let i = 0; i < xs.length; i++) {
      const dx = xs[i] - meanX;
      num += dx * (ys[i] - meanY);
      den += dx * dx;
    }
    if (den > 1e-9) {
      const slope = num / den;
      if (slope < -1e-2) noiseTau = clamp(-1 / slope, 0.02, 1.5);
    }
  }

  const attackValue = toNumber(row.attack);
  const attack = clamp(attackValue === null ? DEFAULT_ATTACK : attackValue, 0.002, 0.08);
  const peakValue = toNumber(row.peak);
  const peak = peakValue !== null && peakValue > 0 ? peakValue : 1;

  return {
    midi,
    dynamic,
    dynIndex,
    u: (midi - 64) / 12,
    attack,
    profile,
    taus,
    tauWeights,
    noise0,
    noiseTau,
    peak,
  };
}

// ---- 小型岭回归 ------------------------------------------------------------

function solve3(matrix, rhs, prior) {
  const a = [
    [matrix[0][0], matrix[0][1], matrix[0][2], rhs[0]],
    [matrix[1][0], matrix[1][1], matrix[1][2], rhs[1]],
    [matrix[2][0], matrix[2][1], matrix[2][2], rhs[2]],
  ];
  for (let col = 0; col < 3; col++) {
    let pivot = col;
    for (let row = col + 1; row < 3; row++) {
      if (Math.abs(a[row][col]) > Math.abs(a[pivot][col])) pivot = row;
    }
    if (Math.abs(a[pivot][col]) < 1e-12) return prior.slice();
    if (pivot !== col) {
      const tmp = a[pivot];
      a[pivot] = a[col];
      a[col] = tmp;
    }
    for (let row = 0; row < 3; row++) {
      if (row === col) continue;
      const factor = a[row][col] / a[col][col];
      for (let j = col; j < 4; j++) a[row][j] -= factor * a[col][j];
    }
  }
  const result = [a[0][3] / a[0][0], a[1][3] / a[1][1], a[2][3] / a[2][2]];
  return result.every((v) => Number.isFinite(v)) ? result : prior.slice();
}

// 最小化 Σ w (c0 + c1 u + c2 v - y)^2 + Σ λ_i (c_i - prior_i)^2。
function ridgeFit(points, prior, lambda) {
  const matrix = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  const rhs = [0, 0, 0];
  for (const point of points) {
    const x = [1, point.u, point.v];
    const weight = point.w;
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) matrix[i][j] += weight * x[i] * x[j];
      rhs[i] += weight * x[i] * point.y;
    }
  }
  for (let i = 0; i < 3; i++) {
    matrix[i][i] += lambda[i];
    rhs[i] += lambda[i] * prior[i];
  }
  return solve3(matrix, rhs, prior);
}

// ---- 拟合 ------------------------------------------------------------------

export function fit(rows) {
  const input = Array.isArray(rows) ? rows : [];
  const hasSplit = input.some((row) => row && typeof row.split === 'string');
  const records = [];
  for (const row of input) {
    if (!row || typeof row !== 'object') continue;
    if (hasSplit && row.split !== 'train') continue;
    const record = extractRow(row);
    if (record) records.push(record);
  }
  const model = makeDefaultModel();
  if (records.length === 0) return model;

  const defaultProf = defaultProfile();
  const profileC0 = new Array(HARMONIC_COUNT);
  const profileC1 = new Array(HARMONIC_COUNT);
  const profileC2 = new Array(HARMONIC_COUNT);
  const tauC0 = new Array(HARMONIC_COUNT);
  const tauC1 = new Array(HARMONIC_COUNT);
  const tauC2 = new Array(HARMONIC_COUNT);

  for (let k = 0; k < HARMONIC_COUNT; k++) {
    const harmonic = k + 1;
    const profilePoints = [];
    for (const record of records) {
      const value = record.profile[k];
      if (value > 1e-8) {
        profilePoints.push({
          u: record.u,
          v: record.dynIndex - 1,
          y: Math.log(value),
          w: 1,
        });
      }
    }
    const [p0, p1, p2] = ridgeFit(
      profilePoints,
      [Math.log(defaultProf[k]), 0, 0.22 * Math.log(harmonic)],
      [0.4, 1.5, 1.0],
    );
    profileC0[k] = round8(clamp(p0, -25, 5));
    profileC1[k] = round8(clamp(p1, -10, 10));
    profileC2[k] = round8(clamp(p2, -10, 10));

    const tauPoints = [];
    for (const record of records) {
      const tau = record.taus[k];
      if (tau !== null) {
        tauPoints.push({
          u: record.u,
          v: record.dynIndex - 1,
          y: Math.log(tau),
          w: record.tauWeights[k],
        });
      }
    }
    const [t0, t1, t2] = ridgeFit(
      tauPoints,
      [Math.log(2.6) - 1.15 * Math.log(harmonic), 0, 0],
      [0.5, 1.5, 1.5],
    );
    tauC0[k] = round8(clamp(t0, Math.log(0.1), Math.log(15)));
    tauC1[k] = round8(clamp(t1, -5, 5));
    tauC2[k] = round8(clamp(t2, -5, 5));
  }

  const midiValues = records.map((record) => record.midi);
  const midiMin = Math.min(...midiValues);
  const midiMax = Math.max(...midiValues);
  const uMean = records.reduce((sum, record) => sum + record.u, 0) / records.length;

  const attackAll = median(records.map((record) => record.attack));
  const noiseAll = median(records.map((record) => record.noise0));
  const noiseTauAll = median(records.map((record) => record.noiseTau));
  const peaksAll = median(records.map((record) => record.peak));
  const attack = {};
  const noiseLevel = {};
  const noiseTau = {};
  const peakTarget = {};
  const defaultPeakRel = { pp: 0.55, mf: 1, ff: 1.35 };
  const defaultNoise = { pp: 0.06, mf: 0.1, ff: 0.14 };
  const defaultAttack = { pp: 0.011, mf: 0.01, ff: 0.009 };

  for (const dynamic of ['pp', 'mf', 'ff']) {
    const group = records.filter((record) => record.dynamic === dynamic);
    const groupAttack = median(group.map((record) => record.attack));
    attack[dynamic] = round8(
      clamp(groupAttack ?? attackAll ?? defaultAttack[dynamic], 0.002, 0.08),
    );
    const groupNoise = median(group.map((record) => record.noise0));
    noiseLevel[dynamic] = round8(clamp(groupNoise ?? noiseAll ?? defaultNoise[dynamic], 0, 0.9));
    const groupNoiseTau = median(group.map((record) => record.noiseTau));
    noiseTau[dynamic] = round8(clamp(groupNoiseTau ?? noiseTauAll ?? 0.05, 0.01, 2));

    const groupPeaks = group.map((record) => record.peak);
    const groupPeak = median(groupPeaks);
    const relative =
      groupPeak !== null && peaksAll !== null && peaksAll > 0
        ? groupPeak / peaksAll
        : defaultPeakRel[dynamic];
    peakTarget[dynamic] = round8(clamp(0.6 * relative, 0.12, 0.9));
  }

  let slope = 0;
  if (records.length >= 2) {
    let sxy = 0;
    let sxx = 0;
    for (const record of records) {
      const x = record.u - uMean;
      const y = Math.log(Math.max(record.peak, 1e-6));
      sxy += x * y;
      sxx += x * x;
    }
    slope = clamp(sxy / (sxx + 2), -0.25, 0.25);
  }

  return {
    format: 'instrument-lab/guitar',
    version: 1,
    harmonicCount: HARMONIC_COUNT,
    midiMin,
    midiMax,
    uMin: round8((midiMin - 64) / 12),
    uMax: round8((midiMax - 64) / 12),
    uMean: round8(uMean),
    profile: { c0: profileC0, c1: profileC1, c2: profileC2 },
    tau: { c0: tauC0, c1: tauC1, c2: tauC2 },
    attack,
    noiseLevel,
    noiseTau,
    peakTarget,
    peakPitchSlope: round8(slope),
    rowCount: records.length,
  };
}

// ---- 合成 ------------------------------------------------------------------

function pickArray(value, fallback) {
  return Array.isArray(value) && value.length >= HARMONIC_COUNT ? value : fallback;
}

function pickNumber(value, fallback) {
  const n = toNumber(value);
  return n === null ? fallback : n;
}

export function render(model, midi, dynamic, seconds, sr = 44100) {
  const source = model && typeof model === 'object' ? model : {};
  const fallback = makeDefaultModel();
  const profile = source.profile && typeof source.profile === 'object' ? source.profile : fallback.profile;
  const tau = source.tau && typeof source.tau === 'object' ? source.tau : fallback.tau;
  const profileC0 = pickArray(profile.c0, fallback.profile.c0);
  const profileC1 = pickArray(profile.c1, fallback.profile.c1);
  const profileC2 = pickArray(profile.c2, fallback.profile.c2);
  const tauC0 = pickArray(tau.c0, fallback.tau.c0);
  const tauC1 = pickArray(tau.c1, fallback.tau.c1);
  const tauC2 = pickArray(tau.c2, fallback.tau.c2);
  const attackByDynamic = source.attack && typeof source.attack === 'object' ? source.attack : fallback.attack;
  const noiseByDynamic = source.noiseLevel && typeof source.noiseLevel === 'object' ? source.noiseLevel : fallback.noiseLevel;
  const noiseTauByDynamic = source.noiseTau && typeof source.noiseTau === 'object' ? source.noiseTau : fallback.noiseTau;
  const peakByDynamic = source.peakTarget && typeof source.peakTarget === 'object' ? source.peakTarget : fallback.peakTarget;

  const dynName = DYN_INDEX[dynamic] !== undefined ? dynamic : 'mf';
  const dynIndex = DYN_INDEX[dynName];
  const dynOffset = dynIndex - 1;
  const midiValue = toNumber(midi);
  const midiNote = clamp(Math.round(midiValue === null ? 60 : midiValue), 0, 127);
  const sampleRate = Math.max(1000, Math.round(pickNumber(sr, 44100)));
  const secondsValue = toNumber(seconds);
  const total = secondsValue === null ? 0 : Math.max(0, Math.round(secondsValue * sampleRate));
  const output = new Float32Array(total);
  if (total === 0) return output;

  const uMin = pickNumber(source.uMin, fallback.uMin);
  const uMax = pickNumber(source.uMax, fallback.uMax);
  const uMean = pickNumber(source.uMean, 0);
  const u = clamp((midiNote - 64) / 12, uMin - 0.75, uMax + 0.75);

  const amplitudes = new Float64Array(HARMONIC_COUNT);
  let amplitudeSum = 0;
  for (let k = 0; k < HARMONIC_COUNT; k++) {
    const logAmp = clamp(profileC0[k] + profileC1[k] * u + profileC2[k] * dynOffset, -25, 2);
    const value = Math.exp(logAmp);
    amplitudes[k] = value;
    amplitudeSum += value;
  }
  if (!(amplitudeSum > 0)) return output;
  for (let k = 0; k < HARMONIC_COUNT; k++) amplitudes[k] /= amplitudeSum;

  const taus = new Float64Array(HARMONIC_COUNT);
  for (let k = 0; k < HARMONIC_COUNT; k++) {
    const logTau = tauC0[k] + tauC1[k] * u + tauC2[k] * dynOffset;
    taus[k] = clamp(Math.exp(logTau), 0.08, 12);
  }

  const f0 = A4_HZ * Math.pow(2, (midiNote - A4_MIDI) / 12);
  const attack = clamp(pickNumber(attackByDynamic[dynName], DEFAULT_ATTACK), 0.001, 0.1);
  const pitchSlope = pickNumber(source.peakPitchSlope, 0);
  const peakTarget = clamp(
    pickNumber(peakByDynamic[dynName], 0.6) * Math.exp(pitchSlope * (u - uMean)),
    0.1,
    0.92,
  );

  const attackSamples = Math.max(1, Math.round(attack * sampleRate));
  const ramp = new Float64Array(attackSamples + 1);
  for (let i = 0; i <= attackSamples; i++) {
    ramp[i] = 0.5 - 0.5 * Math.cos((Math.PI * i) / attackSamples);
  }

  const oscillators = [];
  for (let k = 1; k <= HARMONIC_COUNT; k++) {
    const frequency = k * f0;
    if (frequency >= sampleRate * 0.48) continue;
    const omega = (2 * Math.PI * frequency) / sampleRate;
    oscillators.push({
      decay: Math.exp(-1 / (taus[k - 1] * sampleRate)),
      cosCoefficient: 2 * Math.cos(omega),
      previous: 0,
      previous2: -Math.sin(omega),
      envelope: amplitudes[k - 1],
    });
  }

  for (let n = 0; n < total; n++) {
    let sample = 0;
    for (let index = 0; index < oscillators.length; index++) {
      const oscillator = oscillators[index];
      const value = oscillator.cosCoefficient * oscillator.previous - oscillator.previous2;
      oscillator.previous2 = oscillator.previous;
      oscillator.previous = value;
      sample += value * oscillator.envelope;
      if (n >= attackSamples) oscillator.envelope *= oscillator.decay;
    }
    output[n] = sample * ramp[n < attackSamples ? n : attackSamples];
  }

  // 拨弦瞬态：确定性伪随机噪声，只持续噪声衰减常数附近。
  const noiseAmp = clamp(pickNumber(noiseByDynamic[dynName], 0.1) * 0.55, 0, 0.5);
  const noiseTau = clamp(pickNumber(noiseTauByDynamic[dynName], 0.05), 0.01, 2);
  const noiseSamples = Math.min(total, Math.ceil(noiseTau * sampleRate * 8));
  if (noiseAmp > 0 && noiseSamples > 0) {
    let seed = ((midiNote * 2654435761) ^ (dynIndex * 40503) ^ 0x9e3779b9) >>> 0;
    let previousWhite = 0;
    let lowpassed = 0;
    for (let n = 0; n < noiseSamples; n++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      const white = (seed / 4294967296) * 2 - 1;
      lowpassed += 0.35 * (white - lowpassed);
      const shaped = 0.55 * lowpassed + 0.45 * (white - previousWhite);
      previousWhite = white;
      output[n] += shaped * noiseAmp * Math.exp(-n / (noiseTau * sampleRate));
    }
  }

  let peak = 0;
  for (let n = 0; n < total; n++) {
    const magnitude = Math.abs(output[n]);
    if (magnitude > peak) peak = magnitude;
  }
  if (!(peak > 0)) return output;
  const scale = peakTarget / peak;
  for (let n = 0; n < total; n++) output[n] *= scale;

  // 末尾淡出（最后 120 ms 内，按总时长缩短）。
  const fadeSeconds = Math.min(0.12, Math.max(0.01, secondsValue * 0.35));
  const fadeSamples = Math.max(1, Math.min(total, Math.round(fadeSeconds * sampleRate)));
  if (fadeSamples === 1) {
    output[total - 1] = 0;
  } else {
    const start = total - fadeSamples;
    for (let i = 0; i < fadeSamples; i++) {
      const gain = 0.5 * (1 + Math.cos((Math.PI * i) / (fadeSamples - 1)));
      output[start + i] *= gain;
    }
  }

  return output;
}
