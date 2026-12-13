// 钢琴：特征驱动的 16 模态加法合成模型。
//
// 接口（instrument-lab/contract.md）：
//   fit(rows) -> 可 JSON 序列化的模型对象；只使用 split 为 "train"（或未标注）的行。
//   render(model, midi, dynamic, seconds, sr = 44100) -> Float32Array，长度
//     Math.round(seconds * sr)，包含末尾淡出，峰值 < 0.95，同参字节确定。
//
// 设计要点：
// - 音高由 12 平均律 A440 计算（440 * 2^((midi-69)/12)），完全忽略
//   row.hz，因此不会复制录音的音准偏差。
// - 每个音的 16 个谐波各自保留一条对数振幅-时间曲线（测量帧上的
//   对数线性插值，超出末帧用末段斜率外推），起音段由 row.attack 控制。
// - 帧里的 noise 作为非谐波能量比例，换算成与谐波同级的噪声幅度。
// - 按 midi 在相邻实测音之间线性插值；区间外取最近节点。
// - 不使用任何外部数据或 Node 之外的模块，顶层无副作用。

const HARMONICS = 16;
const FRAME_TIMES = [0.035, 0.09, 0.18, 0.35, 0.65, 1.0, 1.5, 2.0];
const DEFAULT_ATTACK = 0.004;
const DEFAULT_PEAK = 0.5;
const LOG_FLOOR = -30;
const DYNAMIC_GAIN = { pp: 0.55, mf: 1.0, ff: 1.2 };

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// 对数振幅曲线在计划帧时刻上的采样：两端外推（前向端点保持，
// 后向用末两点斜率；斜率限制在 [-6, 0]/s 避免发散）。
function sampleLogCurve(points) {
  const out = new Array(FRAME_TIMES.length);
  const last = points.length - 1;
  for (let i = 0; i < FRAME_TIMES.length; i++) {
    const t = FRAME_TIMES[i];
    if (points.length === 1) {
      out[i] = points[0].v;
    } else if (t <= points[0].t) {
      out[i] = points[0].v;
    } else if (t >= points[last].t) {
      const dt = points[last].t - points[last - 1].t;
      let slope = dt > 0 ? (points[last].v - points[last - 1].v) / dt : 0;
      slope = clamp(slope, -6, 0);
      out[i] = points[last].v + slope * (t - points[last].t);
    } else {
      let j = 0;
      while (j < last && points[j + 1].t <= t) j++;
      const t0 = points[j].t;
      const t1 = points[j + 1].t;
      const u = t1 > t0 ? (t - t0) / (t1 - t0) : 0;
      out[i] = points[j].v + (points[j + 1].v - points[j].v) * u;
    }
  }
  return out;
}

function sampleNoiseCurve(frames) {
  const points = [];
  for (const f of frames) {
    if (Number.isFinite(f.noise)) points.push({ t: f.t, v: clamp(f.noise, 0, 0.98) });
  }
  const out = new Array(FRAME_TIMES.length).fill(0);
  if (points.length === 0) return out;
  const last = points.length - 1;
  for (let i = 0; i < FRAME_TIMES.length; i++) {
    const t = FRAME_TIMES[i];
    if (t <= points[0].t) {
      out[i] = points[0].v;
    } else if (t >= points[last].t) {
      out[i] = points[last].v;
    } else {
      let j = 0;
      while (j < last && points[j + 1].t <= t) j++;
      const t0 = points[j].t;
      const t1 = points[j + 1].t;
      const u = t1 > t0 ? (t - t0) / (t1 - t0) : 0;
      out[i] = points[j].v + (points[j + 1].v - points[j].v) * u;
    }
  }
  return out;
}

function isTrainRow(row) {
  if (!row || !Number.isFinite(row.midi)) return false;
  return row.split === undefined || row.split === null || row.split === 'train';
}

// 单行 -> 按计划帧采样的归一化谐波对数振幅 + 噪声 + 峰值/起音。
// 返回 null 表示该行没有可用谐波数据。
function rowCurve(row) {
  const frames = (Array.isArray(row.frames) ? row.frames : [])
    .filter((f) => f && Number.isFinite(f.t) && Array.isArray(f.h))
    .slice()
    .sort((a, b) => a.t - b.t);
  if (frames.length === 0) return null;

  let maxH = 0;
  for (const f of frames) {
    const n = Math.min(HARMONICS, f.h.length);
    for (let k = 0; k < n; k++) {
      const v = f.h[k];
      if (Number.isFinite(v) && v > maxH) maxH = v;
    }
  }
  if (!(maxH > 0)) return null;
  const floor = Math.max(maxH * 1e-4, 1e-9);

  const logAmp = new Array(HARMONICS);
  for (let k = 0; k < HARMONICS; k++) {
    const points = [];
    for (const f of frames) {
      const v = f.h[k];
      if (Number.isFinite(v) && v > floor) points.push({ t: f.t, v: Math.log(v) });
    }
    logAmp[k] = points.length ? sampleLogCurve(points) : null;
  }

  let maxLog = -Infinity;
  for (const curve of logAmp) {
    if (!curve) continue;
    for (const v of curve) if (Number.isFinite(v) && v > maxLog) maxLog = v;
  }
  if (!Number.isFinite(maxLog)) return null;

  for (let k = 0; k < HARMONICS; k++) {
    const curve = logAmp[k];
    if (!curve) {
      logAmp[k] = new Array(FRAME_TIMES.length).fill(LOG_FLOOR);
      continue;
    }
    for (let i = 0; i < curve.length; i++) {
      logAmp[k][i] = clamp(curve[i] - maxLog, LOG_FLOOR, 0);
    }
  }

  const attackRaw = Number.isFinite(row.attack) && row.attack > 0 ? row.attack : DEFAULT_ATTACK;
  const peakRaw = Number.isFinite(row.peak) && row.peak > 0 ? row.peak : DEFAULT_PEAK;

  return {
    midi: Math.round(row.midi),
    attack: clamp(attackRaw, 0.0005, 0.08),
    peak: clamp(peakRaw, 0.005, 0.94),
    logAmp,
    noise: sampleNoiseCurve(frames),
  };
}

function combineGroup(midi, curves) {
  const logAmp = new Array(HARMONICS);
  for (let k = 0; k < HARMONICS; k++) {
    const curve = new Array(FRAME_TIMES.length).fill(0);
    for (let i = 0; i < FRAME_TIMES.length; i++) {
      let sum = 0;
      let count = 0;
      for (const c of curves) {
        const v = c.logAmp[k][i];
        if (Number.isFinite(v)) {
          sum += v;
          count++;
        }
      }
      curve[i] = count ? sum / count : LOG_FLOOR;
    }
    for (let i = 0; i < curve.length; i++) curve[i] = clamp(curve[i], LOG_FLOOR, 0);
    logAmp[k] = curve;
  }

  // 先找整体能量峰值帧。钢琴起音段（.035 -> .09）部分谐波仍在上升，
  // 所以只在峰值帧之后强制单调衰减，之前的上升保留。
  const energy = FRAME_TIMES.map((_, i) => {
    let e = 0;
    for (let k = 0; k < HARMONICS; k++) e += Math.exp(2 * logAmp[k][i]);
    return e;
  });
  let peakIndex = 0;
  for (let i = 1; i < energy.length; i++) if (energy[i] > energy[peakIndex]) peakIndex = i;
  for (let k = 0; k < HARMONICS; k++) {
    for (let i = peakIndex + 1; i < FRAME_TIMES.length; i++) {
      logAmp[k][i] = Math.min(logAmp[k][i], logAmp[k][i - 1]);
    }
  }

  const noise = new Array(FRAME_TIMES.length).fill(0);
  for (let i = 0; i < FRAME_TIMES.length; i++) {
    let sum = 0;
    for (const c of curves) sum += c.noise[i];
    noise[i] = clamp(sum / curves.length, 0, 0.95);
  }

  return {
    midi,
    rows: curves.length,
    attack: clamp(median(curves.map((c) => c.attack)), 0.0005, 0.08),
    peak: clamp(median(curves.map((c) => c.peak)), 0.005, 0.94),
    logAmp,
    noise,
  };
}

// 无 train 数据时的通用钢琴参数（纯构造，不是实测值）：只用于保证
// 接口可独立运行；有数据时 fit 一定使用数据节点。
function fallbackNodes() {
  const midis = [21, 33, 45, 57, 69, 81, 93, 105];
  return midis.map((midi) => {
    const rel = (midi - 21) / 84;
    const tau0 = 12 * Math.pow(2, -rel * 4.3);
    const tilt = 8 - 4.5 * rel;
    const logAmp = new Array(HARMONICS);
    for (let k = 0; k < HARMONICS; k++) {
      const tau = tau0 / (1 + 0.18 * k);
      const curve = new Array(FRAME_TIMES.length);
      for (let i = 0; i < FRAME_TIMES.length; i++) {
        curve[i] = clamp(-(k / tilt) - FRAME_TIMES[i] / tau, LOG_FLOOR, 0);
      }
      logAmp[k] = curve;
    }
    const noise = FRAME_TIMES.map((t) => clamp(0.09 * Math.exp(-t / 0.04), 0, 0.9));
    return {
      midi,
      rows: 0,
      attack: DEFAULT_ATTACK,
      peak: DEFAULT_PEAK,
      logAmp,
      noise,
    };
  });
}

export function fit(rows) {
  const groups = new Map();
  if (Array.isArray(rows)) {
    for (const row of rows) {
      if (!isTrainRow(row)) continue;
      const curve = rowCurve(row);
      if (!curve) continue;
      const list = groups.get(curve.midi);
      if (list) list.push(curve);
      else groups.set(curve.midi, [curve]);
    }
  }

  const midis = [...groups.keys()].sort((a, b) => a - b);
  const nodes = midis.map((midi) => combineGroup(midi, groups.get(midi)));
  const source = nodes.length ? 'data' : 'fallback';
  return {
    instrument: 'piano',
    version: 1,
    harmonics: HARMONICS,
    frameTimes: FRAME_TIMES.slice(),
    source,
    nodes: source === 'data' ? nodes : fallbackNodes(),
  };
}

function interpolateNode(model, midi) {
  const nodes = model.nodes;
  const at = (node) => ({
    attack: node.attack,
    peak: node.peak,
    noise: node.noise,
    logAmp: node.logAmp,
  });

  if (midi <= nodes[0].midi) return at(nodes[0]);
  if (midi >= nodes[nodes.length - 1].midi) return at(nodes[nodes.length - 1]);

  let i = 0;
  while (i < nodes.length - 1 && nodes[i + 1].midi <= midi) i++;
  const a = nodes[i];
  const b = nodes[i + 1];
  const f = b.midi > a.midi ? (midi - a.midi) / (b.midi - a.midi) : 0;

  const logAmp = new Array(HARMONICS);
  for (let k = 0; k < HARMONICS; k++) {
    const curve = new Array(FRAME_TIMES.length);
    for (let j = 0; j < FRAME_TIMES.length; j++) {
      curve[j] = a.logAmp[k][j] + (b.logAmp[k][j] - a.logAmp[k][j]) * f;
    }
    logAmp[k] = curve;
  }
  const noise = new Array(FRAME_TIMES.length);
  for (let j = 0; j < FRAME_TIMES.length; j++) {
    noise[j] = a.noise[j] + (b.noise[j] - a.noise[j]) * f;
  }
  return {
    attack: a.attack + (b.attack - a.attack) * f,
    peak: a.peak + (b.peak - a.peak) * f,
    noise,
    logAmp,
  };
}

function hash01(n) {
  let x = Math.imul(n ^ 0x9e3779b9, 0x85ebca6b);
  x ^= x >>> 13;
  x = Math.imul(x, 0xc2b2ae35);
  x ^= x >>> 16;
  return (x >>> 0) / 4294967296;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function render(model, midi, dynamic, seconds, sr = 44100, voice = {}) {
  const rate = Number.isFinite(sr) && sr > 0 ? sr : 44100;
  const dur = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const nSamples = Math.round(dur * rate);
  const out = new Float32Array(nSamples);
  if (nSamples === 0) return out;

  const safeModel =
    model && Array.isArray(model.nodes) && model.nodes.length ? model : fit([]);
  const note = Number.isFinite(midi) ? midi : 60;
  const node = interpolateNode(safeModel, note);
  const f0 = 440 * Math.pow(2, (note - 69) / 12);
  const nyquist = rate * 0.49;

  const partials = [];
  for (let k = 1; k <= HARMONICS; k++) {
    const freq = f0 * k;
    if (freq >= nyquist) break;
    const logAmp = node.logAmp[k - 1];
    const phase = 2 * Math.PI * hash01((Math.round(note) + 128) * 131 + k);
    partials.push({ inc: (2 * Math.PI * freq) / rate, phase, logAmp });
  }
  if (partials.length === 0) return out;
  const count = partials.length;

  // 能量峰值帧。起音在 attack 内升到该帧振幅、保持到该帧时刻，再按
  // 测量帧衰减：describe() 测得的起音≈attack，而 .09s 及之后的帧
  // 振幅与曲线完全一致。
  const frameEnergy = FRAME_TIMES.map((_, i) => {
    let e = 0;
    for (let p = 0; p < count; p++) e += Math.exp(2 * partials[p].logAmp[i]);
    return e;
  });
  let peakIndex = 0;
  for (let i = 1; i < frameEnergy.length; i++) {
    if (frameEnergy[i] > frameEnergy[peakIndex]) peakIndex = i;
  }
  const peakTime = FRAME_TIMES[peakIndex];
  const attack = clamp(node.attack, 0.0005, Math.min(0.08, peakTime * 0.95));
  const attackSamples = Math.min(nSamples, Math.max(1, Math.round(attack * rate)));
  const peakSamples = Math.min(nSamples, Math.max(attackSamples, Math.round(peakTime * rate)));
  const amp = new Float64Array(count);
  const peakAmp = new Float64Array(count);
  for (let p = 0; p < count; p++) peakAmp[p] = Math.exp(partials[p].logAmp[peakIndex]);

  // 起音：线性升到峰值帧振幅。
  for (let s = 0; s < attackSamples; s++) {
    const frac = (s + 1) / attackSamples;
    let sum = 0;
    for (let p = 0; p < count; p++) {
      const part = partials[p];
      amp[p] = peakAmp[p] * frac;
      sum += amp[p] * Math.sin(part.phase);
      part.phase += part.inc;
    }
    out[s] = sum;
  }
  for (let p = 0; p < count; p++) amp[p] = peakAmp[p];

  const gridSamples = FRAME_TIMES.map((t) =>
    Math.min(nSamples, Math.max(attackSamples, Math.round(t * rate))),
  );

  const writeSamples = (from, to, rates) => {
    for (let s = from; s < to; s++) {
      let sum = 0;
      for (let p = 0; p < count; p++) {
        const part = partials[p];
        amp[p] *= rates[p];
        sum += amp[p] * Math.sin(part.phase);
        part.phase += part.inc;
      }
      out[s] = sum;
    }
  };

  // 起音结束到能量峰值帧之间保持峰值振幅。
  writeSamples(attackSamples, Math.min(peakSamples, nSamples), new Float64Array(count).fill(1));

  const rates = new Float64Array(count);
  let cursor = Math.min(peakSamples, nSamples);
  for (let i = peakIndex; i < FRAME_TIMES.length - 1; i++) {
    const from = Math.max(cursor, gridSamples[i]);
    const to = Math.max(from, gridSamples[i + 1]);
    const span = to - from;
    if (span <= 0) {
      cursor = to;
      continue;
    }
    for (let p = 0; p < count; p++) {
      const a = Math.exp(partials[p].logAmp[i]);
      const b = Math.exp(partials[p].logAmp[i + 1]);
      rates[p] = a > 1e-12 && b > 1e-12 ? Math.pow(b / a, 1 / span) : 1;
    }
    writeSamples(from, to, rates);
    cursor = to;
  }

  // 末帧之后按末段对数斜率继续衰减（限制在 [-3.5, -0.02]/s）。
  const tailFrom = Math.min(nSamples, Math.max(cursor, gridSamples[FRAME_TIMES.length - 1]));
  if (tailFrom < nSamples) {
    const dt = FRAME_TIMES[FRAME_TIMES.length - 1] - FRAME_TIMES[FRAME_TIMES.length - 2];
    for (let p = 0; p < count; p++) {
      const la = partials[p].logAmp[FRAME_TIMES.length - 2];
      const lb = partials[p].logAmp[FRAME_TIMES.length - 1];
      const slope = clamp(dt > 0 ? (lb - la) / dt : -0.02, -3.5, -0.02);
      rates[p] = Math.exp(slope / rate);
    }
    writeSamples(tailFrom, nSamples, rates);
  }

  // 非谐波噪声：按每帧 noise 比例换算成与谐波同级的噪声 RMS。
  const noiseAmp = FRAME_TIMES.map((_, i) => {
    let energy = 0;
    for (let p = 0; p < count; p++) energy += Math.exp(2 * partials[p].logAmp[i]);
    const rms = Math.sqrt(0.5 * energy);
    const n = clamp(node.noise[i], 0, 0.95);
    return n > 1e-6 ? rms * Math.sqrt(n / (1 - n)) * Math.sqrt(3) : 0;
  });
  const noiseSamples = FRAME_TIMES.map((t) => Math.min(nSamples, Math.round(t * rate)));
  const rng = mulberry32((Math.round(note) * 2654435761 + 0x1234567) >>> 0);
  let kf = 0;
  for (let s = 0; s < nSamples; s++) {
    let level;
    if (s < noiseSamples[0]) {
      level = noiseAmp[0];
    } else {
      while (kf < noiseSamples.length - 1 && s >= noiseSamples[kf + 1]) kf++;
      if (kf >= noiseSamples.length - 1) {
        level = noiseAmp[noiseAmp.length - 1];
      } else {
        const span = noiseSamples[kf + 1] - noiseSamples[kf];
        const u = span > 0 ? (s - noiseSamples[kf]) / span : 0;
        level = noiseAmp[kf] + (noiseAmp[kf + 1] - noiseAmp[kf]) * u;
      }
    }
    // 噪声也随起音段短促淡入，避免第 0 个样本的非零跳变。
    const ramp = s < attackSamples ? (s + 1) / attackSamples : 1;
    const residual = level * ramp * (rng() * 2 - 1);
    out[s] += voice.colour ? voice.colour(s / rate, residual) : residual;
  }

  // 峰值归一化：跟随该音实测峰值与力度，硬上限 < 0.95。
  let maxAbs = 0;
  for (let s = 0; s < nSamples; s++) maxAbs = Math.max(maxAbs, Math.abs(out[s]));
  const gain = dynamicGain(dynamic);
  const target = clamp(node.peak * gain, 0.01, 0.94);
  if (maxAbs > 0) {
    const scale = voice.fixed ?? target / maxAbs;
    voice.gain = scale;
    for (let s = 0; s < nSamples; s++) out[s] *= scale;
  }

  // 末尾淡出，保证最后样本归零。
  const fade = Math.min(Math.round(0.05 * rate), Math.floor(nSamples * 0.25));
  for (let i = 0; i < fade; i++) {
    out[nSamples - fade + i] *= 0.5 * (1 + Math.cos((Math.PI * (i + 1)) / fade));
  }
  out[0] = 0;
  out[nSamples - 1] = 0;

  return out;
}

function dynamicGain(dynamic) {
  return DYNAMIC_GAIN[dynamic] || 1.0;
}
