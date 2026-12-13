import fs from 'node:fs';
import { render as piano } from './piano.mjs';
import { render as flute } from './flute.mjs';
import { render as guitar } from './guitar.mjs';
import { render as violin } from './violin.mjs';

const renderers = new Map(Object.entries({ piano, flute, guitar, violin }));
const parameters = new Map();
const smooth = u => u <= 0 ? 0 : u >= 1 ? 1 : u * u * (3 - 2 * u);

// Filter only the reconstructed residual, never the pitched partials.
function residualFilter(sr, struck, linked) {
  const a = 1 - Math.exp(-2 * Math.PI * (struck ? 3300 : 8200) / sr);
  let x = 0, y = 0, z = 0;
  return (t, v) => {
    x += a * (v - x);
    y += a * (x - y);
    z += a * (y - z);
    return struck ? z * (.18 + .29 * smooth((t - .065) / .12))
      : y * (linked ? 1 : .6 + .4 * smooth(t / .16));
  };
}

export function fittedVoice({ model, level }, track, sr) {
  const render = renderers.get(model);
  if (!render) throw new Error('未知拟合模型: ' + model);
  if (!parameters.has(model)) {
    const url = new URL(`../../presets/fitted/${model}.json`, import.meta.url);
    parameters.set(model, JSON.parse(fs.readFileSync(url, 'utf8')));
  }
  const params = parameters.get(model);
  const dynamic = track.dynamic ?? 'mf';
  if (!['pp', 'mf', 'ff'].includes(dynamic)) throw new Error('dynamic 仅支持 pp、mf、ff');
  const cache = new Map();
  const sustain = model === 'flute' && track.legato !== false;
  return (out, start, midi, gain, duration, events, index) => {
    const single = i => events[i]?.midis.length === 1;
    const linkIn = sustain && single(index) && single(index - 1);
    const linkOut = sustain && single(index) && single(index + 1);
    const length = duration + (model === 'piano' || model === 'guitar' ? .34 : .035);
    const key = `${midi}:${duration}:${linkIn}:${linkOut}`;
    let x = cache.get(key);
    if (!x) {
      const voice = {};
      if (model === 'piano' || model === 'flute') {
        // Freeze the isolated note's gain: removing noise must not boost its tone.
        render(params, midi, dynamic, length, sr, voice);
        voice.fixed = voice.gain;
        voice.colour = residualFilter(sr, model === 'piano', linkIn);
        voice.linkIn = linkIn;
        voice.linkOut = linkOut;
      }
      x = render(params, midi, dynamic, length, sr, voice);
      for (let i = 0; i < x.length; i++) {
        const t = i / sr;
        if (linkIn) x[i] *= Math.sin(Math.PI / 2 * smooth(t / .029));
        if (linkOut && t > duration) x[i] *= Math.cos(Math.PI / 2 * smooth((t - duration) / .029));
      }
      if (cache.size < 64 && length <= 4) cache.set(key, x);
    }
    const offset = Math.round(start * sr);
    for (let i = 0; i < x.length && offset + i < out.length; i++) {
      out[offset + i] += gain * level * x[i] * Math.min(1, (x.length - i - 1) / (800 * sr / 44100));
    }
  };
}
