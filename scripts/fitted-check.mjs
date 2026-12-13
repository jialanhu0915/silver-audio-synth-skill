#!/usr/bin/env node
// Standalone regression tests; no recordings or external packages required.
import assert from 'node:assert/strict';
import { renderScore } from './synth.mjs';

const sr = 44100;
const rms = x => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / x.length);
const clip = (x, a, b) => x.subarray(Math.round(a * sr), Math.round(b * sr));
const play = (instrument, notes, opts = {}) => renderScore({
  bpm: 60, tracks: [{ instrument, notes, ...opts }],
});

for (const instrument of ['fit-piano', 'fit-flute', 'fit-guitar', 'fit-violin']) {
  for (const dynamic of ['pp', 'mf', 'ff']) {
    const args = [instrument, [['E4', .5], ['R', .5]], { dynamic }];
    const x = play(...args);
    assert(x.every(v => Number.isFinite(v) && Math.abs(v) <= 1));
    assert(rms(x) > .0001 && rms(clip(x, .9, 1)) === 0);
    assert.deepEqual(x, play(...args));
  }
}
assert.throws(() => play('fit-piano', [['C4', 1]], {dynamic: 'bad'}), /dynamic/);
const piano = play('fit-piano', [['C4', .46], ['D4', .46], ['G4', .46]]);
// Difference energy catches the previous unfiltered white impulse, including under a tail.
for (const t of [0, .46, .92]) {
  const x = clip(piano, t, t + .1);
  const delta = x.subarray(1).map((v, i) => v - x[i]);
  const ratio = rms(delta) / rms(x);
  assert(ratio < .12, `piano attack ${t}: ${ratio}`);
}
const flute = notes => play('fit-flute', notes);
const seq = [['C5', .46], ['D5', .46], ['G5', .46]];
const joined = flute(seq);
const separate = play('fit-flute', seq, { legato: false });
for (const t of [.46, .92]) {
  const boundary = x => rms(clip(x, t - .01, t + .01));
  assert(boundary(joined) > 2 * boundary(separate));
  assert(boundary(joined) > .4 * rms(clip(joined, t + .12, t + .22)));
}
for (const separator of ['R','E5+G5']) {
  const notes = [seq[0], [separator,.25], seq[1]];
  assert.deepEqual(flute(notes), play('fit-flute', notes, { legato: false }));
}
const legacy = [['C4', .4], ['R', .25], ['D4+F4', .5]];
assert.deepEqual(play('piano', legacy), play(undefined, legacy));
assert.deepEqual(play('flute', legacy), play('flute', legacy, {legato:false, dynamic:'ff'}));
console.log('PASS: four fitted models × three dynamics, piano attack, flute joins, breaks and legacy defaults');
