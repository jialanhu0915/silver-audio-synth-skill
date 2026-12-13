import { renderScore } from './engine.mjs';
import acts from './acts.mjs';
import { initKeys } from './keys.js';
import { initAlbum } from './album.js';

const $ = id => document.getElementById(id);
let ctx, keys, album;
function context(){
  ctx ??= new AudioContext();
  if (ctx.state === 'suspended') ctx.resume();
  return ctx;
}
const pitches = 'C C# D D# E F F# G G# A A# B'.split(' ');
function synth(kind,fitted,notes){
  const instrument = fitted ? `fit-${kind}` : ({guitar:'pluck',violin:'strings'})[kind] ?? kind;
  const track = {instrument,notes:notes.map(([m,t])=>[m===null?'R':pitches[m%12]+(Math.floor(m/12)-1),t])};
  const data=renderScore({bpm:60, tracks:[track]},44100);
  let power=0,peak=0,end=data.length;
  while(end>1 && !data[end-1])end--;
  for(let i=0;i<end;i++){power+=data[i]**2;peak=Math.max(peak,Math.abs(data[i]))}
  const gain=Math.min(.6/peak,.078/Math.sqrt(power/end));
  const audio=context().createBuffer(1,end,44100);
  const samples=audio.getChannelData(0);
  for(let i=0;i<end;i++)samples[i]=data[i]*gain;
  return audio;
}
const api={acts,context,synth,claim(who){(who==='album'?keys:album)?.stop()}};
keys=initKeys($('keys'),api);
album=initAlbum($('album'),api);
$('listen').onclick=()=>album.play();
const labels=[...document.querySelectorAll('[data-en]')].map(el=>[el,el.textContent]);
let english=false;
function language(en){
  english=en;
  document.documentElement.lang=en?'en':'zh-CN';
  document.title=en?'Silver — Instrument Lab & Four Acts':'Silver — 乐器实验室与四幕重奏';
  $('lang').textContent=en?'中文':'EN';
  for(const [el,zh] of labels)el.textContent=en?el.dataset.en:zh;
  keys.lang(en);album.lang(en);
}
language(!navigator.language.toLowerCase().startsWith('zh'));
$('lang').onclick=()=>language(!english);
$('copy').onclick=async()=>{
  const code=document.querySelector('code');
  try{await navigator.clipboard.writeText(code.textContent);$('copy').textContent=english?'Copied':'已复制'}
  catch{const selection=window.getSelection();selection.selectAllChildren(code);$('copy').textContent=english?'Selected':'已选中'}
  setTimeout(()=>$('copy').textContent=english?'Copy':'复制',1800);
};
for(let n=0;n<79;n++){
  const path=document.createElementNS('http://www.w3.org/2000/svg','path');
  const y=10+n*4, bend=1-Math.abs(39-n)/40;
  path.setAttribute('d',`M 70 ${y} C 125 ${y-8},148 ${y+135*bend},203 ${y+4} S 275 ${y-178*bend},325 ${y-4} S 380 ${y+48},440 ${y}`);
  path.setAttribute('fill','none');path.setAttribute('stroke',n%8?'#dddaba':'#f4865e');path.setAttribute('stroke-width','.95');
  $('lines').append(path);
}
