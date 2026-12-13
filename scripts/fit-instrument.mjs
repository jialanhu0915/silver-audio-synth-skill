#!/usr/bin/env node
// Offline fitting of already segmented notes. Does not modify shipped presets.
import fs from 'node:fs';
import path from 'node:path';
import { readWavChannels } from './loop.mjs';
import { describe, sr } from './fitted/measure.mjs';

const [kind, manifest, output] = process.argv.slice(2);
if (!['piano','flute','violin','guitar'].includes(kind) || !manifest || !output) {
  throw new Error('node scripts/fit-instrument.mjs piano|flute|violin|guitar notes.json candidate.json');
}
const { fit, render } = await import(`./fitted/${kind}.mjs`);
const rows = [], groups = new Map(), paths = new Set();
for (const { file, midi, dynamic, split } of JSON.parse(fs.readFileSync(manifest, 'utf8'))) {
  if (!Number.isInteger(midi) || midi < 0 || midi > 127 || !['pp','mf','ff'].includes(dynamic) ||
      !['train','test','edge'].includes(split)) throw new Error('无效记录: ' + file);
  if (groups.has(midi) && groups.get(midi) !== split) throw new Error('同一音高跨组: ' + midi);
  groups.set(midi, split);
  const wav = fs.realpathSync(path.resolve(path.dirname(manifest), file));
  if (paths.has(wav)) throw new Error('重复文件: ' + file);
  paths.add(wav);
  const header = Buffer.alloc(44);
  const fd = fs.openSync(wav, 'r');
  try { fs.readSync(fd, header, 0, 44, 0); } finally { fs.closeSync(fd); }
  if (header.toString('ascii',8,16) !== 'WAVEfmt ' || header.readUInt16LE(20) !== 1 ||
      header.readUInt16LE(22) !== 1 || header.readUInt32LE(24) !== sr || header.readUInt16LE(34) !== 16 ||
      header.toString('ascii',36,40) !== 'data' || header.readUInt32LE(40)+44 !== fs.statSync(wav).size) {
    throw new Error('需 44 字节头、44100 Hz、单声道、PCM16: ' + file);
  }
  const m = describe(readWavChannels(wav).channels[0], midi);
  if (m.duration <= .42 || m.confidence <= .15 || m.cents === null || Math.abs(m.cents) >= 48) {
    throw new Error('请复核音高或切点: ' + file);
  }
  rows.push({file, midi, dynamic, split, ...m});
}
const train = rows.filter(r => r.split === 'train');
if (new Set(train.map(r => r.midi)).size < 2 || !rows.some(r => r.split === 'test')) {
  throw new Error('至少两个训练音高和一个独立测试音高');
}
const json = JSON.stringify(fit(train));
const model = JSON.parse(json);
for (const r of rows.filter(r => r.split !== 'train')) {
  const x = render(model, r.midi, r.dynamic, r.duration, sr);
  if (x.length !== Math.round(sr*r.duration) || !x.every(Number.isFinite)) throw new Error(r.file);
  const m = describe(x, r.midi);
  const d = r.frames.map(({h}, i) => {
    const other = m.frames[i].h;
    const dot = h.reduce((s,v,j) => s + v * other[j], 0);
    return 1 - dot / Math.max(1e-20, Math.hypot(...h)*Math.hypot(...other));
  });
  console.log(r.split, r.file, 'cents', m.cents?.toFixed(2), 'mean harmonic distance',
    (d.reduce((a,b) => a+b, 0)/d.length).toFixed(4));
  if (m.cents === null || m.confidence <= .15 || Math.abs(m.cents) > 10) throw new Error('候选音高异常: '+r.file);
}
fs.writeFileSync(output, json + '\n', { flag: 'wx' });
console.log('候选参数已写入，需另做整曲与听感验证:', output);
