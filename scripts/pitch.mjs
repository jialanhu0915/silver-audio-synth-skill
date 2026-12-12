#!/usr/bin/env node
/*
 * pitch.mjs — 基准音级工具：音名 ↔ 频率、音分、音阶、和弦、移调。
 *
 * 用法：
 *   node scripts/pitch.mjs freq C4
 *   node scripts/pitch.mjs cents 261.63 440
 *   node scripts/pitch.mjs scale F major
 *   node scripts/pitch.mjs chord Bb maj7
 *   node scripts/pitch.mjs transpose C4 3
 *   node scripts/pitch.mjs list
 */
import { fileURLToPath } from 'node:url';

const BASE = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const LETTERS = ['C', 'D', 'E', 'F', 'G', 'A', 'B'];
const LETTER_PC = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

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
  maj: { intervals: [0, 4, 7], letters: [0, 2, 4] },
  min: { intervals: [0, 3, 7], letters: [0, 2, 4] },
  dim: { intervals: [0, 3, 6], letters: [0, 2, 4] },
  aug: { intervals: [0, 4, 8], letters: [0, 2, 4] },
  maj7: { intervals: [0, 4, 7, 11], letters: [0, 2, 4, 6] },
  min7: { intervals: [0, 3, 7, 10], letters: [0, 2, 4, 6] },
  dom7: { intervals: [0, 4, 7, 10], letters: [0, 2, 4, 6] },
  sus2: { intervals: [0, 2, 7], letters: [0, 1, 4] },
  sus4: { intervals: [0, 5, 7], letters: [0, 3, 4] }
};

function parseNote(name) {
  const m = /^([A-Ga-g])([#b]?)(-?\d*)$/.exec(String(name).trim());
  if (!m) throw new Error('无法识别的音名: ' + name);
  const letter = m[1].toUpperCase();
  let semi = BASE[letter];
  if (m[2] === '#') semi += 1;
  if (m[2] === 'b') semi -= 1;
  const octave = m[3] === '' ? 4 : Number(m[3]);
  return { letter, midi: 12 * (octave + 1) + semi };
}

function accString(semis) {
  if (semis === 0) return '';
  if (semis === 1) return '#';
  if (semis === 2) return '##';
  if (semis === -1) return 'b';
  if (semis === -2) return 'bb';
  throw new Error('音名拼写超出范围: ' + semis);
}

function spellMidi(midi, letter) {
  const basePc = LETTER_PC[letter];
  let pc = ((midi % 12) + 12) % 12;
  let diff = pc - basePc;
  if (diff > 6) diff -= 12;
  if (diff < -6) diff += 12;
  let octave = Math.floor(midi / 12) - 1;
  const raw = basePc + diff;
  if (raw < 0) octave += 1;
  if (raw > 11) octave -= 1;
  return letter + accString(diff) + octave;
}

export function noteToMidi(name) {
  return parseNote(name).midi;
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
  const { letter, midi } = parseNote(root);
  const rootIdx = LETTERS.indexOf(letter);
  if (steps.length === 7) {
    return steps.map((step, i) => spellMidi(midi + step, LETTERS[(rootIdx + i) % 7]));
  }
  // 五声/布鲁斯不是七声音级，退回升号拼写
  return steps.map((step) => {
    const m = midi + step;
    const names = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
    return names[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1);
  });
}

export function chord(root, quality) {
  const spec = CHORDS[quality];
  if (!spec) throw new Error('未知和弦: ' + quality + '（可用: ' + Object.keys(CHORDS).join(', ') + '）');
  const { letter, midi } = parseNote(root);
  const rootIdx = LETTERS.indexOf(letter);
  return spec.intervals.map((semis, i) => spellMidi(midi + semis, LETTERS[(rootIdx + spec.letters[i]) % 7]));
}

export function transpose(name, semitones) {
  const { letter, midi } = parseNote(name);
  return spellMidi(midi + Number(semitones), letter);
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
