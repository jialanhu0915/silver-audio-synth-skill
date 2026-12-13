// 小提琴独立发音模型。接口见 ../contract.md。
//   fit(rows) -> 可 JSON 序列化模型
//   render(model, midi, dynamic, seconds, sr=44100) -> 单声道 Float32Array
//
// 设计要点：
// - 音高只用 12 平均律（A4=440），不复制录音音偏；数据里的 hz 仅用于把谐波放到
//   正确的绝对频率上估计谱包络。
// - 每个实测音高一个音区，各自拟合一张较细的绝对频率谱表（保留琴身/空气腔/
//   桥丘共振形成的谐波起伏），渲染时在相邻音区之间插值；再叠加随时间变化的
//   亮度倾斜，形成时变谱。
// - 弓噪为确定性白噪 + 共振带通，能量比来自数据的 noise 帧值。
// - 只用 split === 'train' 的行，不读 test/edge。
// - 只用 Node 内置能力（这里无需 import），无顶层副作用。

const DYN_ORDER = ['pp', 'mf', 'ff'];
const MAX_H = 16; // 与数据 h 数组长度一致
const TWO_PI = Math.PI * 2;
const BIN_SIGMA = 0.18; // 谱表的 ln 频率核宽

// 无训练数据时的先验：合成用设计值，不是实测值。
const PRIOR_LEVEL = { pp: 0.42, mf: 0.68, ff: 1.0 };
const PRIOR_ATTACK = { pp: 0.075, mf: 0.055, ff: 0.04 };
const PRIOR_NOISE = { pp: 0.045, mf: 0.07, ff: 0.1 };
const PRIOR_TILT0 = { pp: 0.9, mf: 0.7, ff: 0.45 };
const PRIOR_TILT1 = { pp: 1.6, mf: 1.25, ff: 0.95 };
const PRIOR_VIBRATO = { depth: 0.0032, rate: 5.4, delay: 0.12, ramp: 0.15 };

function clamp(x, lo, hi) {
  return x < lo ? lo : x > hi ? hi : x;
}

function meanOf(values) {
  let s = 0;
  let n = 0;
  for (const v of values) {
    if (Number.isFinite(v)) {
      s += v;
      n++;
    }
  }
  return n ? s / n : NaN;
}

function median(values) {
  const a = values.filter(Number.isFinite).sort((x, y) => x - y);
  if (!a.length) return NaN;
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : 0.5 * (a[m - 1] + a[m]);
}

function midiToHz(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

// 对数等间距频率表（约 1/3 倍频程），覆盖小提琴主体频段。
function makeBins() {
  const lo = 160;
  const hi = 9000;
  const count = 32;
  const out = [];
  for (let i = 0; i < count; i++) out.push(lo * Math.pow(hi / lo, i / (count - 1)));
  return out;
}

const BIN_HZ = makeBins();
const BIN_LOG = BIN_HZ.map((f) => Math.log(f));

function priorAmpAt(f) {
  const lf = Math.log(f);
  const body = 1 / (1 + Math.pow(f / 1300, 1.9));
  const bridge = 0.55 * Math.exp(-0.5 * Math.pow((lf - Math.log(2600)) / 0.28, 2));
  const air = 0.35 * Math.exp(-0.5 * Math.pow((lf - Math.log(950)) / 0.3, 2));
  const low = 0.5 * Math.exp(-0.5 * Math.pow((lf - Math.log(290)) / 0.32, 2));
  return body + bridge + air + low;
}

function priorTable() {
  const raw = BIN_HZ.map(priorAmpAt);
  const mx = Math.max(...raw);
  return raw.map((v) => clamp(v / mx, 1e-4, 1));
}

function resonanceOf(tableAmp) {
  let best = 2000;
  let bestV = -1;
  for (let i = 0; i < BIN_HZ.length; i++) {
    if (BIN_HZ[i] < 1000 || BIN_HZ[i] > 5000) continue;
    const v = tableAmp[i];
    if (v > bestV) {
      bestV = v;
      best = BIN_HZ[i];
    }
  }
  return best;
}

// 单帧谐波谱：按最大谐波归一化，并估计该帧亮度斜率（每 kHz 的 ln 衰减）。
function frameSpectrum(h, f0) {
  const amps = [];
  const u = [];
  const freqs = [];
  let maxA = 0;
  const len = Math.min(h.length, MAX_H);
  for (let i = 0; i < len; i++) {
    const a = Number(h[i]);
    if (!Number.isFinite(a) || a <= 0) continue;
    const f = f0 * (i + 1);
    if (f > 20000) continue;
    freqs.push(f);
    u.push((f - f0) / 1000);
    amps.push(a);
    if (a > maxA) maxA = a;
  }
  if (amps.length < 4 || !(maxA > 0)) return null;

  const rel = amps.map((a) => a / maxA);
  let sw = 0;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < rel.length; i++) {
    const w = rel[i] * rel[i] + 1e-4; // 能量权重
    const x = u[i];
    const y = Math.log(rel[i] + 1e-6);
    sw += w;
    sx += w * x;
    sy += w * y;
    sxx += w * x * x;
    sxy += w * x * y;
  }
  const den = sw * sxx - sx * sx;
  // 取正值：每 kHz 的 ln 衰减量。谱越暗该值越大。
  let slope = den > 1e-9 ? -((sw * sxy - sx * sy) / den) : 0;
  slope = clamp(slope, -1.5, 4);
  return { freqs, shape: rel, slope };
}

function depositSpectrum(acc, freqs, shape) {
  for (let i = 0; i < freqs.length; i++) {
    const a = shape[i];
    if (!(a > 1e-4)) continue;
    const lf = Math.log(freqs[i]);
    for (let b = 0; b < BIN_LOG.length; b++) {
      const d = (lf - BIN_LOG[b]) / BIN_SIGMA;
      if (d > 3.2 || d < -3.2) continue;
      const k = Math.exp(-0.5 * d * d);
      acc.sum[b] += a * k;
      acc.w[b] += k;
    }
  }
}

// 由加权和得到平滑谱表；空 bin 用最近有效 bin 外推。
function finishTable(acc) {
  if (!acc) return null;
  const arr = acc.w.map((w, i) => (w > 1e-9 ? acc.sum[i] / w : NaN));
  const valid = arr.map((v, i) => ({ v, i })).filter((o) => Number.isFinite(o.v) && o.v > 0);
  if (!valid.length) return null;
  for (let i = 0; i < arr.length; i++) {
    if (Number.isFinite(arr[i]) && arr[i] > 0) continue;
    let best = valid[0];
    let bd = Infinity;
    for (const o of valid) {
      const d = Math.abs(o.i - i);
      if (d < bd) {
        bd = d;
        best = o;
      }
    }
    arr[i] = best.v * Math.exp(-0.25 * Math.abs(BIN_LOG[i] - BIN_LOG[best.i]));
  }
  const mx = Math.max(...arr);
  return arr.map((v) => clamp(v / mx, 1e-4, 1));
}

function analyzeRow(row) {
  const midi = Math.round(Number(row.midi));
  const hz = Number.isFinite(row.hz) && row.hz > 0 ? row.hz : midiToHz(midi);
  const dyn = DYN_ORDER.includes(row.dynamic) ? row.dynamic : 'mf';
  const frames = [];
  for (const f of row.frames) {
    if (!f || !Number.isFinite(f.t) || f.t < 0) continue;
    const rms = Number.isFinite(f.rms) && f.rms >= 0 ? f.rms : 0;
    const h = Array.isArray(f.h) ? f.h.map((v) => (Number.isFinite(v) && v > 0 ? v : 0)) : [];
    const noise = Number.isFinite(f.noise) ? clamp(f.noise, 0, 1) : NaN;
    frames.push({ t: f.t, rms, h, noise });
  }
  frames.sort((a, b) => a.t - b.t);
  return {
    midi,
    f0: hz,
    dyn,
    peak: Number.isFinite(row.peak) && row.peak > 0 ? row.peak : NaN,
    attack: Number.isFinite(row.attack) && row.attack >= 0 ? row.attack : NaN,
    frames,
  };
}

// 从 rms 帧估计衰减率与持续电平比。
function rowEnvelope(row, attack) {
  const frames = row.frames.filter((f) => f.rms > 0);
  if (frames.length < 2) return null;
  const peak = Math.max(...frames.map((f) => f.rms));
  if (!(peak > 0)) return null;

  const pts = frames.filter((f) => f.t >= attack && f.rms > peak * 1e-3);
  let rate = 0;
  if (pts.length >= 3) {
    let st = 0;
    let sy = 0;
    let stt = 0;
    let sty = 0;
    for (const f of pts) {
      const y = Math.log(f.rms / peak);
      st += f.t;
      sy += y;
      stt += f.t * f.t;
      sty += f.t * y;
    }
    const n = pts.length;
    const den = n * stt - st * st;
    if (Math.abs(den) > 1e-9) rate = -((n * sty - st * sy) / den);
  }
  rate = clamp(Number.isFinite(rate) ? rate : 0, 0, 8);

  const lastT = frames[frames.length - 1].t;
  const tail = frames.filter((f) => f.t >= lastT * 0.7);
  const sustain = clamp(median(tail.map((f) => f.rms)) / peak, 0.1, 1);
  return { rate, sustain };
}

// 亮度倾斜随时间的指数趋近：tilt(t) = tilt1 + (tilt0 - tilt1) * exp(-t/tau)。
function fitTilt(points, attack) {
  const nice = points.filter((p) => Number.isFinite(p.s)).sort((a, b) => a.t - b.t);
  if (!nice.length) {
    return { tilt0: meanOf([PRIOR_TILT0.pp, PRIOR_TILT0.mf, PRIOR_TILT0.ff]), tilt1: meanOf([PRIOR_TILT1.pp, PRIOR_TILT1.mf, PRIOR_TILT1.ff]), tau: 0.5, base: 1.0 };
  }
  const base = clamp(meanOf(nice.map((p) => p.s)), -0.5, 3.5);
  if (nice.length < 3) {
    return { tilt0: base, tilt1: base, tau: 0.5, base };
  }

  const tMax = nice[nice.length - 1].t;
  const early = nice.filter((p) => p.t <= Math.max(attack, 0.15) + 0.05).map((p) => p.s);
  const late = nice.filter((p) => p.t >= 0.6 * tMax).map((p) => p.s);
  const s0 = clamp(early.length ? meanOf(early) : nice[0].s, -0.5, 3.5);
  const s1 = clamp(late.length ? meanOf(late) : nice[nice.length - 1].s, -0.5, 3.5);

  // 用半程时间估计时间常数；单调性不成立时退回默认值。
  const mid = 0.5 * (s0 + s1);
  let tau = 0.5;
  for (let i = 1; i < nice.length; i++) {
    const a = nice[i - 1];
    const b = nice[i];
    if ((a.s - mid) * (b.s - mid) <= 0 && Math.abs(a.s - b.s) > 1e-9) {
      const frac = (mid - a.s) / (b.s - a.s);
      const tc = a.t + frac * (b.t - a.t);
      const dt = Math.max(tc - Math.max(attack, 0.02), 0.05);
      tau = clamp(dt / Math.LN2, 0.08, 4);
      break;
    }
  }
  return { tilt0: s0, tilt1: s1, tau, base };
}

function emptyAgg() {
  return {
    rows: 0,
    sum: new Array(BIN_HZ.length).fill(0),
    w: new Array(BIN_HZ.length).fill(0),
    tilts: [],
    noises: [],
    rates: [],
    sustains: [],
    attacks: [],
    peaks: [],
  };
}

function poolAggs(aggs) {
  const out = emptyAgg();
  for (const a of aggs) {
    out.rows += a.rows;
    for (let i = 0; i < BIN_HZ.length; i++) {
      out.sum[i] += a.sum[i];
      out.w[i] += a.w[i];
    }
    out.tilts.push(...a.tilts);
    out.noises.push(...a.noises);
    out.rates.push(...a.rates);
    out.sustains.push(...a.sustains);
    out.attacks.push(...a.attacks);
    out.peaks.push(...a.peaks);
  }
  return out;
}

function priorModel() {
  const table = priorTable();
  const dynamics = {};
  for (const d of DYN_ORDER) {
    dynamics[d] = {
      level: PRIOR_LEVEL[d],
      attack: PRIOR_ATTACK[d],
      decayRate: 0.85,
      sustain: 0.62,
      noiseMix: PRIOR_NOISE[d],
      tilt0: PRIOR_TILT0[d],
      tilt1: PRIOR_TILT1[d],
      tiltTau: 0.5,
      tiltBase: meanOf([PRIOR_TILT0[d], PRIOR_TILT1[d]]),
      table: { freq: BIN_HZ.slice(), amp: table.slice() },
    };
  }
  return {
    instrument: 'violin',
    version: 1,
    source: 'prior',
    trainRows: 0,
    maxHarmonics: MAX_H,
    bands: [{ midi: 69, dynamics }],
    resonanceHz: resonanceOf(table),
    vibrato: { ...PRIOR_VIBRATO },
    releaseSec: 0.12,
    fadeSec: 0.004,
  };
}

// 对一组（同一音区的）已分析行汇总，生成三种力度的音色/包络参数。
function fitGroup(analyzed) {
  const agg = {};
  for (const d of DYN_ORDER) agg[d] = emptyAgg();

  for (const row of analyzed) {
    const a = agg[row.dyn];
    a.rows++;
    if (Number.isFinite(row.peak)) a.peaks.push(row.peak);
    if (Number.isFinite(row.attack)) a.attacks.push(row.attack);
    const atk = Number.isFinite(row.attack) ? row.attack : 0.03;
    const env = rowEnvelope(row, atk);
    if (env) {
      a.rates.push(env.rate);
      a.sustains.push(env.sustain);
    }
    for (const f of row.frames) {
      if (f.t >= Math.max(0.1, atk) && Number.isFinite(f.noise)) a.noises.push(f.noise);
      const spec = frameSpectrum(f.h, row.f0);
      if (!spec) continue;
      depositSpectrum(a, spec.freqs, spec.shape);
      a.tilts.push({ t: f.t, s: spec.slope });
    }
  }

  const present = DYN_ORDER.filter((d) => agg[d].rows > 0);
  if (!present.length) return null;

  const pooled = poolAggs(present.map((d) => agg[d]));
  const pooledTable = finishTable(pooled);
  const pooledAttack = median(pooled.attacks);
  const pooledRate = meanOf(pooled.rates);
  const pooledSustain = meanOf(pooled.sustains);
  const pooledNoise = meanOf(pooled.noises);

  const built = {};
  for (const d of present) {
    const a = agg[d];
    const table = finishTable(a) || pooledTable || priorTable();
    const attack = median(a.attacks);
    const rate = meanOf(a.rates);
    const sustain = meanOf(a.sustains);
    const noise = meanOf(a.noises);
    const tilt = fitTilt(a.tilts, Number.isFinite(attack) ? attack : pooledAttack);
    const attackRaw = Number.isFinite(attack) ? attack : pooledAttack;
    const rateRaw = Number.isFinite(rate) ? rate : pooledRate;
    const sustainRaw = Number.isFinite(sustain) ? sustain : pooledSustain;
    const noiseRaw = Number.isFinite(noise) ? noise : pooledNoise;
    built[d] = {
      table: { freq: BIN_HZ.slice(), amp: table },
      attack: clamp(Number.isFinite(attackRaw) ? attackRaw : 0.05, 0.008, 2),
      decayRate: clamp(Number.isFinite(rateRaw) ? rateRaw : 0.8, 0, 6),
      sustain: clamp(Number.isFinite(sustainRaw) ? sustainRaw : 0.62, 0.15, 1),
      noiseMix: clamp(Number.isFinite(noiseRaw) ? noiseRaw : 0.07, 0.001, 0.6),
      tilt0: tilt.tilt0,
      tilt1: tilt.tilt1,
      tiltTau: tilt.tau,
      tiltBase: tilt.base,
      level: NaN,
    };
  }

  // 响度只取相对值，渲染时再归一到合同允许的峰值内。
  const rawLevel = {};
  for (const d of present) {
    const m = median(agg[d].peaks);
    rawLevel[d] = Number.isFinite(m) && m > 0 ? m : NaN;
  }
  const ref =
    ['mf', 'ff', 'pp'].find((d) => present.includes(d) && Number.isFinite(rawLevel[d])) ||
    present.find((d) => Number.isFinite(rawLevel[d])) ||
    present[0];
  const refLevel = Number.isFinite(rawLevel[ref]) ? rawLevel[ref] : 1;
  for (const d of present) {
    const raw = rawLevel[d];
    built[d].level = clamp(
      Number.isFinite(raw) ? raw / refLevel : PRIOR_LEVEL[d] / PRIOR_LEVEL[ref],
      0.15,
      1.8,
    );
  }

  const dynamics = {};
  for (const d of DYN_ORDER) {
    if (built[d]) {
      dynamics[d] = built[d];
      continue;
    }
    // 缺失力度继承最近力度音色，仅按先验比例调整响度/起音/弓噪。
    let best = present[0];
    let bd = Infinity;
    for (const p of present) {
      const dist = Math.abs(DYN_ORDER.indexOf(p) - DYN_ORDER.indexOf(d));
      if (dist < bd) {
        bd = dist;
        best = p;
      }
    }
    const base = built[best];
    dynamics[d] = {
      table: { freq: base.table.freq.slice(), amp: base.table.amp.slice() },
      attack: clamp(base.attack * (PRIOR_ATTACK[d] / PRIOR_ATTACK[best]), 0.008, 2),
      decayRate: base.decayRate,
      sustain: base.sustain,
      noiseMix: clamp(base.noiseMix * (PRIOR_NOISE[d] / PRIOR_NOISE[best]), 0.001, 0.6),
      tilt0: base.tilt0 + (PRIOR_TILT0[d] - PRIOR_TILT0[best]),
      tilt1: base.tilt1 + (PRIOR_TILT1[d] - PRIOR_TILT1[best]),
      tiltTau: base.tiltTau,
      tiltBase: base.tiltBase,
      level: clamp(base.level * (PRIOR_LEVEL[d] / PRIOR_LEVEL[best]), 0.15, 1.8),
    };
  }

  return {
    dynamics,
    pooledTable: pooledTable || finishTable(pooled),
    midi: median(analyzed.map((r) => r.midi)),
  };
}

// 按音区分组：每个实测音高一个音区（稠密数据最多 12 个音区再合并），
// 各自独立拟合谱表与包络，渲染时在相邻音区之间插值。
// 这样不会把不同音区的弦谐波滚降混进同一张绝对频率表。
function makeBands(analyzed) {
  const byMidi = new Map();
  for (const r of analyzed) {
    if (!byMidi.has(r.midi)) byMidi.set(r.midi, []);
    byMidi.get(r.midi).push(r);
  }
  const keys = [...byMidi.keys()].sort((a, b) => a - b);
  const total = analyzed.length;
  const k = Math.max(1, Math.min(keys.length, 12));
  const groups = Array.from({ length: k }, () => []);
  let acc = 0;
  for (const key of keys) {
    const rows = byMidi.get(key);
    const gi = Math.min(k - 1, Math.floor(((acc + rows.length / 2) * k) / total));
    groups[gi].push(...rows);
    acc += rows.length;
  }
  return groups.filter((g) => g.length);
}

export function fit(rows) {
  const source = Array.isArray(rows) ? rows : [];
  const train = source.filter(
    (r) =>
      r &&
      r.split === 'train' &&
      Array.isArray(r.frames) &&
      r.frames.length > 0 &&
      Number.isFinite(Number(r.midi)),
  );
  const analyzed = train.map(analyzeRow).filter((r) => r.frames.length > 0);
  if (!analyzed.length) return priorModel();

  const global = fitGroup(analyzed);
  const bands = [];
  for (const group of makeBands(analyzed)) {
    const g = fitGroup(group);
    if (g) bands.push({ midi: g.midi, dynamics: g.dynamics });
  }
  if (!bands.length) return priorModel();

  return {
    instrument: 'violin',
    version: 1,
    source: 'train',
    trainRows: analyzed.length,
    maxHarmonics: MAX_H,
    bands,
    resonanceHz: resonanceOf((global && global.pooledTable) || priorTable()),
    vibrato: { ...PRIOR_VIBRATO },
    releaseSec: 0.12,
    fadeSec: 0.004,
  };
}

function tableAt(table, f) {
  const freqs = table.freq;
  const amps = table.amp;
  if (!Array.isArray(freqs) || !Array.isArray(amps) || freqs.length < 2 || amps.length !== freqs.length) {
    return 0;
  }
  const lf = Math.log(Math.max(1e-6, f));
  const l0 = Math.log(freqs[0]);
  const last = freqs.length - 1;
  const lN = Math.log(freqs[last]);
  if (lf <= l0) return Math.max(0, amps[0]);
  if (lf >= lN) return Math.max(0, amps[last]) * Math.exp(-(lf - lN) / 0.18);

  let lo = 0;
  let hi = last;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (Math.log(freqs[mid]) <= lf) lo = mid;
    else hi = mid;
  }
  const a = Math.log(freqs[lo]);
  const b = Math.log(freqs[hi]);
  const x = (lf - a) / Math.max(1e-9, b - a);
  return Math.max(0, amps[lo] + (amps[hi] - amps[lo]) * x);
}

function hash32(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function bandpassCoefs(freq, q, sr) {
  const w0 = (TWO_PI * clamp(freq, 20, 0.45 * sr)) / sr;
  const alpha = Math.sin(w0) / (2 * Math.max(0.1, q));
  const a0 = 1 + alpha;
  return {
    b0: alpha / a0,
    b1: 0,
    b2: -alpha / a0,
    a1: (-2 * Math.cos(w0)) / a0,
    a2: (1 - alpha) / a0,
  };
}

// 选择 midi 所在音区；落在两个音区之间时线性插值。
function sampleBands(bands, midi) {
  if (midi <= bands[0].midi) return { a: bands[0], b: null, x: 0 };
  const last = bands.length - 1;
  if (midi >= bands[last].midi) return { a: bands[last], b: null, x: 0 };
  for (let i = 0; i < last; i++) {
    const lo = bands[i];
    const hi = bands[i + 1];
    if (midi >= lo.midi && midi <= hi.midi) {
      const span = hi.midi - lo.midi;
      return { a: lo, b: hi, x: span > 1e-9 ? (midi - lo.midi) / span : 0 };
    }
  }
  return { a: bands[last], b: null, x: 0 };
}

// 音区之间按 midi 线性插值音色表与包络参数。
function blendDyn(a, b, x) {
  if (!b || !(x > 0)) return a;
  const mix = (key, dflt) => {
    const av = Number.isFinite(a[key]) ? a[key] : dflt;
    const bv = Number.isFinite(b[key]) ? b[key] : dflt;
    return av + (bv - av) * x;
  };
  const ta = a.table.amp;
  const tb = b.table.amp;
  const amp = ta.map((v, i) => v + ((i < tb.length ? tb[i] : v) - v) * x);
  return {
    level: mix('level', 1),
    attack: mix('attack', 0.05),
    decayRate: mix('decayRate', 0.8),
    sustain: mix('sustain', 0.6),
    noiseMix: mix('noiseMix', 0.07),
    tilt0: mix('tilt0', 0.8),
    tilt1: mix('tilt1', 1.2),
    tiltTau: mix('tiltTau', 0.5),
    tiltBase: mix('tiltBase', 1.0),
    table: { freq: a.table.freq, amp },
  };
}

export function render(model, midi, dynamic, seconds, sr = 44100) {
  if (!model || typeof model !== 'object' || !Array.isArray(model.bands) || !model.bands.length) {
    throw new TypeError('violin.render: 需要 fit() 返回的模型');
  }
  const sampleRate = Number.isFinite(sr) && sr > 0 ? sr : 44100;
  const dur = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const n = Math.max(0, Math.round(dur * sampleRate));
  const out = new Float32Array(n);
  if (n === 0) return out;

  const m = Math.round(Number.isFinite(midi) ? midi : 69);
  const f0 = 440 * Math.pow(2, (m - 69) / 12); // 标准音高，不复制录音音偏
  const pick = sampleBands(model.bands, m);
  const band = pick.a;
  const keys = Object.keys(band.dynamics);
  if (!keys.length) return out;
  const dk = band.dynamics[dynamic] ? dynamic : band.dynamics.mf ? 'mf' : keys[0];
  const d = blendDyn(band.dynamics[dk], pick.b ? pick.b.dynamics[dk] : null, pick.x);
  if (!d) return out;

  const nyq = 0.45 * sampleRate;
  const nH = Math.max(1, Math.min(model.maxHarmonics || MAX_H, Math.floor(nyq / f0)));
  const table = d.table && Array.isArray(d.table.amp) ? d.table : null;

  const baseW = new Float64Array(nH);
  let maxW = 0;
  for (let i = 0; i < nH; i++) {
    const f = f0 * (i + 1);
    let w = table ? tableAt(table, f) : Math.pow(i + 1, -1.4);
    if (!(w > 0) || !Number.isFinite(w)) w = Math.pow(i + 1, -1.4) * 0.2;
    baseW[i] = w;
    if (w > maxW) maxW = w;
  }
  if (!(maxW > 0)) return out;
  for (let i = 0; i < nH; i++) baseW[i] /= maxW;

  const attack = clamp(Number.isFinite(d.attack) ? d.attack : 0.05, 0.004, Math.max(0.01, dur * 0.8));
  const decayRate = clamp(Number.isFinite(d.decayRate) ? d.decayRate : 0.8, 0, 6);
  const sustain = clamp(Number.isFinite(d.sustain) ? d.sustain : 0.6, 0.1, 1);
  const releaseSec = clamp(
    Number.isFinite(model.releaseSec) ? model.releaseSec : 0.12,
    Math.min(0.02, dur * 0.3),
    dur * 0.6,
  );
  const fadeSec = clamp(
    Number.isFinite(model.fadeSec) ? model.fadeSec : 0.004,
    Math.min(1 / sampleRate, dur * 0.4),
    dur * 0.5,
  );

  const env = new Float64Array(n);
  for (let s = 0; s < n; s++) {
    const t = s / sampleRate;
    // 实测起音段前快后缓，用 sqrt 斜坡比正弦更贴合。
    const e =
      t < attack
        ? Math.sqrt(t / attack)
        : sustain + (1 - sustain) * Math.exp(-decayRate * (t - attack));
    let rel = 1;
    const rStart = dur - releaseSec;
    if (t > rStart) {
      const x = clamp((t - rStart) / releaseSec, 0, 1);
      rel = 0.5 * (1 + Math.cos(Math.PI * x));
    }
    const fStart = dur - fadeSec;
    if (t > fStart) {
      const x = clamp((t - fStart) / fadeSec, 0, 1);
      rel *= 0.5 * (1 + Math.cos(Math.PI * x));
    }
    env[s] = e * rel;
  }

  const tilt0 = Number.isFinite(d.tilt0) ? d.tilt0 : 0.8;
  const tilt1 = Number.isFinite(d.tilt1) ? d.tilt1 : 1.2;
  const tiltBase = Number.isFinite(d.tiltBase) ? d.tiltBase : 0.5 * (tilt0 + tilt1);
  const tau = clamp(Number.isFinite(d.tiltTau) ? d.tiltTau : 0.5, 0.05, 5);
  const u = new Float64Array(nH);
  for (let i = 0; i < nH; i++) u[i] = (f0 * (i + 1) - f0) / 1000;
  const tiltAt = (t) => tilt1 + (tilt0 - tilt1) * Math.exp(-t / tau);

  const vib = model.vibrato || {};
  const vibDepth = clamp(Number.isFinite(vib.depth) ? vib.depth : PRIOR_VIBRATO.depth, 0, 0.01);
  const vibRate = clamp(Number.isFinite(vib.rate) ? vib.rate : PRIOR_VIBRATO.rate, 0, 12);
  const vibDelay = clamp(Number.isFinite(vib.delay) ? vib.delay : PRIOR_VIBRATO.delay, 0, Math.max(0, dur - 0.05));
  const vibRamp = clamp(Number.isFinite(vib.ramp) ? vib.ramp : PRIOR_VIBRATO.ramp, 0.01, 1);

  const seed = hash32(
    `${model.source || 'model'}|${model.trainRows || 0}|${m}|${dk}|${dur}|${sampleRate}`,
  );
  const rng = mulberry32(seed);
  const phase = new Float64Array(nH);
  for (let i = 0; i < nH; i++) phase[i] = TWO_PI * rng();
  const harm = new Float64Array(n);
  const BLOCK = 64;

  for (let start = 0; start < n; start += BLOCK) {
    const end = Math.min(n, start + BLOCK);
    const tA = start / sampleRate;
    const tB = end / sampleRate;
    const tiltA = tiltAt(tA) - tiltBase;
    const tiltB = tiltAt(tB) - tiltBase;
    const wA = new Float64Array(nH);
    const wB = new Float64Array(nH);
    for (let i = 0; i < nH; i++) {
      wA[i] = baseW[i] * Math.exp(clamp(-tiltA * u[i], -6, 6));
      wB[i] = baseW[i] * Math.exp(clamp(-tiltB * u[i], -6, 6));
    }
    for (let s = start; s < end; s++) {
      const t = s / sampleRate;
      let g = 1;
      if (t > vibDelay) {
        const ease = Math.min(1, (t - vibDelay) / vibRamp);
        g = 1 + vibDepth * ease * Math.sin(TWO_PI * vibRate * (t - vibDelay));
      }
      const blend = (s - start) / (end - start);
      let acc = 0;
      for (let i = 0; i < nH; i++) {
        phase[i] += (TWO_PI * f0 * (i + 1) * g) / sampleRate;
        acc += (wA[i] + (wB[i] - wA[i]) * blend) * Math.sin(phase[i]);
      }
      harm[s] = acc * env[s];
    }
  }

  // 弓噪：确定性白噪 + 琴身共振带通。
  const noise = new Float64Array(n);
  const bp = bandpassCoefs(Number.isFinite(model.resonanceHz) ? model.resonanceHz : 1200, 1.1, sampleRate);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  const noiseRng = mulberry32(seed ^ 0x9e3779b9);
  for (let s = 0; s < n; s++) {
    const white = noiseRng() * 2 - 1;
    const y = bp.b0 * white + bp.b1 * x1 + bp.b2 * x2 - bp.a1 * y1 - bp.a2 * y2;
    x2 = x1;
    x1 = white;
    y2 = y1;
    y1 = y;
    noise[s] = (0.45 * white + 0.9 * y) * env[s];
  }

  let sumH = 0;
  let sumN = 0;
  for (let s = 0; s < n; s++) {
    sumH += harm[s] * harm[s];
    sumN += noise[s] * noise[s];
  }
  const rmsH = Math.sqrt(sumH / n);
  const rmsN = Math.sqrt(sumN / n);
  const noiseMix = clamp(Number.isFinite(d.noiseMix) ? d.noiseMix : 0.07, 0.001, 0.6);
  const noiseScale =
    rmsN > 1e-12 && rmsH > 0 ? Math.sqrt(noiseMix / (1 - noiseMix)) * (rmsH / rmsN) : 0;

  let peak = 0;
  for (let s = 0; s < n; s++) {
    const v = harm[s] + noise[s] * noiseScale;
    out[s] = v;
    const a = Math.abs(v);
    if (a > peak) peak = a;
  }
  if (!(peak > 0)) return out;

  let maxLevel = 0;
  for (const band of model.bands) {
    for (const k of Object.keys(band.dynamics)) {
      const lv = Number.isFinite(band.dynamics[k].level) ? band.dynamics[k].level : 1;
      if (lv > maxLevel) maxLevel = lv;
    }
  }
  if (!(maxLevel > 0)) maxLevel = 1;
  const level = clamp(Number.isFinite(d.level) ? d.level : 1, 0.15, 1.8);
  const target = 0.88 * clamp(level / maxLevel, 0.2, 1);
  const gain = target / peak;
  for (let s = 0; s < n; s++) out[s] = out[s] * gain;
  out[n - 1] = 0; // 末尾精确静音（淡出已在包络内完成）
  return out;
}

export default { fit, render };
