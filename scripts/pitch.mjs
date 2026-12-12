#!/usr/bin/env node
/*
 * pitch.mjs — 基准音级工具：音名 ↔ 频率、音分、音阶、和弦、移调。
 *
 * 用法：
 *   node scripts/pitch.mjs freq C4
 *   node scripts/pitch.mjs cents 261.63 440
 *   node scripts/pitch.mjs scale D major
 *   node scripts/pitch.mjs chord D maj7
 *   node scripts/pitch.mjs transpose C4 3
 *   node scripts/pitch.mjs list
 */
import { fileURLToPath } from 'node:url';

const BASE = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

const SCALES = {
  major: [0, 2, 4, 5, 7, 9, 11],
  minor: [0, 2, 3, 5, 7, 8, 10],
  harmonicMinor: [0, 2, 3, 5, 7, 8, 11],
  dorian: [0, 2, 3, 5, 7, 9, 10],
  mixolydian: [0, 2, 4, 5, 7, 9, 10],
  pentatonic: [0, 2, 4, 7, 9],
  blues: [0, 3, 5, 6, 7, 10]
};

const CHORDS = {
  maj: [0, 4, 7],
  min: [0, 3, 7],
  dim: [0, 3, 6],
  aug: [0, 4, 8],
  maj7: [0, 4, 7, 11],
  min7: [0, 3, 7, 10],
  dom7: [0, 4, 7, 10],
  sus2: [0, 2, 7],
  sus4: [0, 5, 7]
};

const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

export function noteToMidi(name) {
  const m = /^([A-Ga-g])([#b]?)(-?\d*)$/.exec(String(name).trim());
  if (!m) throw new Error('无法识别的音名: ' + name);
  let semi = BASE[m[1].toUpperCase()];
  if (m[2] === '#') semi += 1;
  if (m[2] === 'b') semi -= 1;
  const octave = m[3] === '' ? 4 : Number(m[3]);
  return 12 * (octave + 1) + semi;
}

export function midiToName(midi) {
  return NAMES[((midi % 12) + 12) % 12] + (Math.floor(midi / 12) - 1);
}

export function midiToFreq(midi, a4 = 440) {
  return a4 * Math.pow(2, (midi - 69) / 12);
}

export function noteToFreq(name, a4 = 440) {
  return midiToFreq(noteToMidi(name), a4);
}

export function centsBetween(f1, f2) {
  return 1200 * Math.log2(f2 / f1);
}

export function scale(root, mode) {
  const steps = SCALES[mode];
  if (!steps) throw new Error('未知音阶: ' + mode + '（可用: ' + Object.keys(SCALES).join(', ') + '）');
  const base = noteToMidi(root);
  return steps.map((s) => midiToName(base + s));
}

export function chord(root, quality) {
  const steps = CHORDS[quality];
  if (!steps) throw new Error('未知和弦: ' + quality + '（可用: ' + Object.keys(CHORDS).join(', ') + '）');
  const base = noteToMidi(root);
  return steps.map((s) => midiToName(base + s));
}

export function transpose(name, semitones) {
  return midiToName(noteToMidi(name) + Number(semitones));
}

function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === 'freq') {
    const note = rest[0];
    const a4 = rest.includes('--a4') ? Number(rest[rest.indexOf('--a4') + 1]) : 440;
    const midi = noteToMidi(note);
    console.log(note + ' = ' + midiToFreq(midi, a4).toFixed(2) + ' Hz（midi ' + midi + '）');
  } else if (cmd === 'cents') {
    const f1 = Number(rest[0]);
    const f2 = Number(rest[1]);
    const c = centsBetween(f1, f2);
    console.log(f1 + ' Hz → ' + f2 + ' Hz = ' + (c >= 0 ? '+' : '') + c.toFixed(1) + ' 音分');
  } else if (cmd === 'scale') {
    console.log(scale(rest[0], rest[1]).join(' '));
  } else if (cmd === 'chord') {
    console.log(chord(rest[0], rest[1]).join(' '));
  } else if (cmd === 'transpose') {
    console.log(transpose(rest[0], rest[1]));
  } else if (cmd === 'list') {
    console.log('音阶: ' + Object.keys(SCALES).join(', '));
    console.log('和弦: ' + Object.keys(CHORDS).join(', '));
    console.log('A4 = 440 Hz，十二平均律；音名如 C4、F#5、Bb0。');
  } else {
    console.error('用法: node scripts/pitch.mjs <freq|cents|scale|chord|transpose|list> ...');
    process.exit(2);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2));
}
