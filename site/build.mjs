// Build only public assets. No test checkout or reference recordings required.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { renderScore, PRESETS } from '../scripts/synth.mjs';
import { writeWavChannels } from '../scripts/loop.mjs';
const file = path => fileURLToPath(new URL(path, import.meta.url));
const read = path => fs.readFileSync(file(path), 'utf8');
const out = path => file('../out/pages/' + path);
fs.mkdirSync(out('audio'), {recursive:true});

// Remove Node file adapters and CLI, not synthesis logic. Fail on source layout changes.
function section(src, from, to) {
  const a = src.indexOf(from), b = src.indexOf(to, a + 1);
  assert(a >= 0 && b > a, `Missing boundary: ${from} / ${to}`);
  return src.slice(a,b);
}
const models = {};
for (const name of ['piano','flute','violin','guitar']) {
  models[name] = JSON.parse(read(`../presets/fitted/${name}.json`));
  fs.copyFileSync(file(`../scripts/fitted/${name}.mjs`),out(`${name}.mjs`));
}
const play = read('../scripts/fitted/play.mjs');
const synth = read('../scripts/synth.mjs');
const browser = [section(play,'import { render as piano','const parameters ='),
  `const parameters = new Map(Object.entries(${JSON.stringify(models)}));`,
  section(play,'const smooth =','  if (!parameters.has(model))'),
  play.slice(play.indexOf('  const params = parameters.get(model);')),
  section(read('../scripts/loop.mjs'),'export function foldLoopSingle','export function foldLoop('),
  section(synth,'const BASE =','const HERE ='),`const PRESETS = ${JSON.stringify(PRESETS)};`,
  section(synth,'export { PRESETS };','const isMain =')].join('\n');
assert(!/node:|process\.|fs\./.test(browser));
fs.writeFileSync(out('engine.mjs'), browser);
const web = await import(new URL('../out/pages/engine.mjs', import.meta.url));
for (const instrument of ['fit-piano','fit-guitar','fit-flute','fit-violin','piano','pluck','flute','strings']) {
  const score = {bpm:100,tracks:[{instrument,notes:[['C5',.5],['E5',.5],['R',.5],['G4',1]]}]};
  assert.deepEqual(web.renderScore(score),renderScore(score));
}
console.log('PASS: browser engine equals CLI × 8');

// K-weighted integrated loudness, stereo 44.1 kHz, 400 ms blocks with 75% overlap.
function loudness(pair) {
  const energy = new Float64Array(pair[0].length);
  for (const channel of pair) {
    const x = Float64Array.from(channel);
    for (const [b0,b1,b2,a1,a2] of [[1.53084123005,-2.65097999515,1.16907907992,-1.66365511326,.71259542807],[1,-2,1,-1.98916967363,.98919903579]]) {
      let u=0,v=0;
      for (let i=0;i<x.length;i++) {
        const y=b0*x[i]+u;
        u=b1*x[i]-a1*y+v; v=b2*x[i]-a2*y; x[i]=y;
      }
    }
    for (let i=0;i<x.length;i++) energy[i]+=x[i]**2;
  }
  const db=x=>-.691+10*Math.log10(x),mean=a=>a.reduce((s,v)=>s+v,0)/a.length;
  const blocks=[];
  for(let i=0;i+17640<=energy.length;i+=4410){
    const e=mean(energy.subarray(i,i+17640));
    if(db(e)>-70)blocks.push(e);
  }
  const gate=mean(blocks)/10;
  return db(mean(blocks.filter(x=>x>gate)));
}
const acts=[];
function waveform(left,right){
  const values=Array.from({length:100},(_,i)=>{
    const a=Math.floor(i*left.length/100), b=Math.floor((i+1)*left.length/100);
    let energy=0;
    for(let j=a;j<b;j++) energy+=left[j]**2+right[j]**2;
    return Math.sqrt(energy/(b-a));
  });
  const max=Math.max(...values);
  return values.map(v=>Math.max(2,Math.round(64*v/max)));
}
for(const id of ['ruins','town','battle','summer']) {
  const act={id};
  let notes;
  for(const version of ['original','reprise']) {
    const stem=`${id}-${version}`;
    const score=JSON.parse(read(`scores/${stem}.json`));
    const parts=score.tracks.map(t=>t.notes);
    if(notes)assert.deepEqual(parts,notes);
    notes=parts;
    const {left,right}=renderScore(score,44100,{stereo:true});
    const duration=left.length/44100;
    if(act.duration)assert.equal(act.duration,duration);
    act.duration=duration; act.bpm=score.bpm;
    const wav=`./audio/${stem}.wav`, json=`./audio/${stem}.json`;
    writeWavChannels(out(wav),[left,right],44100);
    fs.copyFileSync(file(`scores/${stem}.json`),out(json));
    act[version]={wav,score:json,level:loudness([left,right]),wave:waveform(left,right),instruments:score.tracks.map(t=>t.instrument)};
  }
  acts.push(act);
}
const versions=acts.flatMap(a=>[a.original,a.reprise]);
const target=Math.min(...versions.map(v=>v.level));
assert(Number.isFinite(target));
for(const v of versions)v.gain=10**((target-v.level)/20);
fs.writeFileSync(out('acts.mjs'),`export default ${JSON.stringify(acts)};\n`);
console.log('Playback target LUFS',target.toFixed(2));
if (!process.argv.includes('--audio-only')) {
  for (const name of ['index.html','site.css','main.js','keys.js','keys.css','album.js','album.css','render-worker.js']) {
    fs.copyFileSync(file(name),out(name));
  }
}
