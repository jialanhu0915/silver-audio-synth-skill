const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const WHITE_PC = new Set([0, 2, 4, 5, 7, 9, 11]);
const KINDS = ['piano', 'guitar', 'flute', 'violin'];
const KEYMAP = {
  z: 60, s: 61, x: 62, d: 63, c: 64, v: 65, g: 66, b: 67, h: 68, n: 69, j: 70, m: 71,
  q: 72, 2: 73, w: 74, 3: 75, e: 76, r: 77, 5: 78, t: 79, 6: 80, y: 81, 7: 82, u: 83,
};
const PRESETS = {
  major: [[60, .28], [62, .28], [64, .28], [65, .28], [67, .28], [69, .28], [71, .28], [72, .9]],
  minor: [[57, .3], [59, .3], [60, .3], [62, .3], [64, .3], [65, .3], [67, .3], [69, .9]],
  arp: [[60, .22], [64, .22], [67, .22], [72, .22], [76, .22], [72, .22], [67, .22], [64, .22], [60, .85]],
  phrase: [[67, .22], [69, .22], [72, .36], [71, .22], [69, .44], [null, .12], [64, .22], [67, .22], [69, .3], [67, .7]],
};
const TEXT = {
  zh: {
    piano: '钢琴', guitar: '吉他', flute: '长笛', violin: '小提琴',
    fitted: '拟合音色', traditional: '传统音色',
    presets: '预设', major: 'C 大调音阶', minor: 'A 小调音阶', arp: 'C 大调琶音', phrase: '短乐句 · 晨光',
    stop: '停止', live: '实时频谱',
    hint: 'Z–M / Q–U 两八度弹奏；黑键用 S D G H J / 2 3 5 6 7，也可直接点按琴键。',
  },
  en: {
    piano: 'Piano', guitar: 'Guitar', flute: 'Flute', violin: 'Violin',
    fitted: 'Fitted', traditional: 'Traditional',
    presets: 'Presets', major: 'C major scale', minor: 'A minor scale', arp: 'C major arpeggio', phrase: 'Morning phrase',
    stop: 'Stop', live: 'Live spectrum',
    hint: 'Play Z–M / Q–U across two octaves; black keys use S D G H J / 2 3 5 6 7, or tap the keys.',
  },
};

export function initKeys(root, api) {
  const ctx = api.context();
  let kind = 'piano';
  let fitted = true;
  let phraseVoice = null;
  const noteCache = new Map();
  const phraseCache = new Map();
  const voices = new Set();
  const keyVoices = new Map();
  const pointerVoices = new Map();

  const master = ctx.createGain();
  const analyser = ctx.createAnalyser();
  master.gain.value = .9;
  analyser.fftSize = 2048;
  analyser.smoothingTimeConstant = .82;
  master.connect(analyser).connect(ctx.destination);

  let whiteKeys = '', blackKeys = '', whiteIndex = 0;
  for (let midi = 60; midi <= 83; midi++) {
    const pc = midi % 12;
    const name = NOTE_NAMES[pc] + (Math.floor(midi / 12) - 1);
    if (WHITE_PC.has(pc)) {
      whiteKeys += `<button type="button" class="kk-key kk-white" data-note="${midi}" aria-label="${name}"><span>${name}</span></button>`;
      whiteIndex++;
    } else {
      blackKeys += `<button type="button" class="kk-key kk-black" data-note="${midi}" style="left:${(whiteIndex * 100 / 14 - 2.15).toFixed(3)}%" aria-label="${name}"></button>`;
    }
  }

  root.innerHTML = `
    <div class="kk-bar">
      <div class="kk-group" role="group" aria-label="乐器">${KINDS.map(k => `<button type="button" class="kk-kind" data-kind="${k}" data-i18n="${k}" aria-pressed="${k === 'piano'}">${TEXT.zh[k]}</button>`).join('')}</div>
      <div class="kk-group kk-modes" role="group" aria-label="音色">
        <button type="button" class="kk-mode" data-mode="fitted" data-i18n="fitted" aria-pressed="true">${TEXT.zh.fitted}</button>
        <button type="button" class="kk-mode" data-mode="traditional" data-i18n="traditional" aria-pressed="false">${TEXT.zh.traditional}</button>
      </div>
    </div>
    <div class="kk-presets" role="group" aria-label="预设">
      <span class="kk-label" data-i18n="presets">${TEXT.zh.presets}</span>
      ${Object.keys(PRESETS).map(id => `<button type="button" data-preset="${id}" data-i18n="${id}" aria-pressed="false">${TEXT.zh[id]}</button>`).join('')}
    </div>
    <div class="kk-scope-wrap"><span class="kk-live" data-i18n="live">${TEXT.zh.live}</span><canvas class="kk-scope" role="img" aria-label="实时频谱"></canvas></div>
    <div class="kk-keys" role="group" aria-label="键盘">${whiteKeys}${blackKeys}</div>
    <div class="kk-foot">
      <button type="button" class="kk-stop" data-act="stop" data-i18n="stop">${TEXT.zh.stop}</button>
      <p class="kk-hint" data-i18n="hint">${TEXT.zh.hint}</p>
    </div>`;

  const keysEl = root.querySelector('.kk-keys');
  const markPreset = id => root.querySelectorAll('[data-preset]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.preset === id)));
  const setPressed = (sel, attr, value) => root.querySelectorAll(sel).forEach(b => b.setAttribute('aria-pressed', String(b.dataset[attr] === value)));

  function playBuffer(buffer, note = null) {
    const ac = api.context();
    api.claim('keys');
    const src = ac.createBufferSource();
    const gain = ac.createGain();
    src.buffer = buffer;
    gain.gain.value = .9;
    src.connect(gain).connect(master);
    const voice = { src, gain, note, kind, start: ac.currentTime };
    voices.add(voice);
    src.onended = () => {
      voices.delete(voice);
      try { gain.disconnect(); } catch {}
      if (phraseVoice === voice) { phraseVoice = null; markPreset(null); }
    };
    src.start();
    return voice;
  }

  function release(voice, immediate = false) {
    if (!voice || !voices.has(voice)) return;
    const ac = api.context();
    const now = ac.currentTime;
    const tail = voice.kind === 'piano' || voice.kind === 'guitar' ? .55 : .22;
    const at = immediate ? now : Math.max(now, voice.start + tail);
    const gain = voice.gain.gain;
    gain.cancelScheduledValues(now);
    gain.setTargetAtTime(0, at, immediate ? .03 : .09);
    try { voice.src.stop(at + (immediate ? .18 : .6)); } catch {}
  }

  function stopAll() {
    voices.forEach(voice => release(voice, true));
    voices.clear();
    keyVoices.clear();
    pointerVoices.clear();
    phraseVoice = null;
    markPreset(null);
    root.querySelectorAll('.kk-key.is-down').forEach(b => b.classList.remove('is-down'));
  }

  function cacheBuffer(cache, key, notes) {
    let buffer = cache.get(key);
    if (!buffer) cache.set(key, buffer = api.synth(kind, fitted, notes));
    return buffer;
  }
  const noteBuffer = midi => cacheBuffer(noteCache, `${kind}|${fitted ? 1 : 0}|${midi}`, [[midi, 1.9]]);
  const phraseBuffer = id => cacheBuffer(phraseCache, `${kind}|${fitted ? 1 : 0}|${id}`, PRESETS[id]);

  root.addEventListener('click', e => {
    const kindBtn = e.target.closest('[data-kind]');
    if (kindBtn && kindBtn.dataset.kind !== kind) {
      stopAll();
      kind = kindBtn.dataset.kind;
      setPressed('.kk-kind', 'kind', kind);
      return;
    }
    const modeBtn = e.target.closest('[data-mode]');
    if (modeBtn) {
      if ((modeBtn.dataset.mode === 'fitted') !== fitted) {
        stopAll();
        fitted = !fitted;
        setPressed('.kk-mode', 'mode', modeBtn.dataset.mode);
      }
      return;
    }
    const presetBtn = e.target.closest('[data-preset]');
    if (presetBtn) {
      stopAll();
      phraseVoice = playBuffer(phraseBuffer(presetBtn.dataset.preset));
      markPreset(presetBtn.dataset.preset);
      return;
    }
    if (e.target.closest('[data-act="stop"]')) stopAll();
  });

  keysEl.addEventListener('pointerdown', e => {
    const btn = e.target.closest('[data-note]');
    if (!btn) return;
    e.preventDefault();
    const note = Number(btn.dataset.note);
    pointerVoices.set(e.pointerId, { voice: playBuffer(noteBuffer(note), note), btn });
    btn.classList.add('is-down');
  });
  const endPointer = e => {
    const entry = pointerVoices.get(e.pointerId);
    if (!entry) return;
    pointerVoices.delete(e.pointerId);
    release(entry.voice);
    entry.btn.classList.remove('is-down');
  };
  window.addEventListener('pointerup', endPointer);
  window.addEventListener('pointercancel', endPointer);

  const onKeyDown = e => {
    if (e.repeat || e.ctrlKey || e.metaKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
    const key = e.key.toLowerCase();
    const note = KEYMAP[key];
    if (note == null || keyVoices.has(key)) return;
    e.preventDefault();
    keyVoices.set(key, playBuffer(noteBuffer(note), note));
    root.querySelector(`.kk-key[data-note="${note}"]`)?.classList.add('is-down');
  };
  const onKeyUp = e => {
    const key = e.key.toLowerCase();
    const voice = keyVoices.get(key);
    if (!voice) return;
    keyVoices.delete(key);
    release(voice);
    root.querySelector(`.kk-key[data-note="${voice.note}"]`)?.classList.remove('is-down');
  };
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  window.addEventListener('blur', stopAll);

  const canvas = root.querySelector('.kk-scope');
  const draw = canvas.getContext('2d');
  const bins = new Uint8Array(analyser.frequencyBinCount);
  const frame = () => {
    requestAnimationFrame(frame);
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    draw.setTransform(dpr, 0, 0, dpr, 0, 0);
    draw.fillStyle = '#0e2b23';
    draw.fillRect(0, 0, w, h);
    draw.strokeStyle = 'rgba(246,238,217,.08)';
    draw.lineWidth = 1;
    for (let i = 1; i < 4; i++) {
      const y = Math.round(h * i / 4) + .5;
      draw.beginPath();
      draw.moveTo(0, y);
      draw.lineTo(w, y);
      draw.stroke();
    }
    analyser.getByteFrequencyData(bins);
    const count = Math.max(28, Math.min(96, Math.floor(w / 8)));
    const gap = 2;
    const width = (w - gap * (count - 1)) / count;
    const binHz = ctx.sampleRate / analyser.fftSize;
    for (let i = 0; i < count; i++) {
      const freq = 70 * Math.pow(6500 / 70, i / count);
      const raw = bins[Math.min(bins.length - 1, Math.round(freq / binHz))] / 255;
      const level = Math.pow(raw, 1.5);
      draw.globalAlpha = .35 + level * .65;
      draw.fillStyle = level > .35 ? '#e4572e' : '#efe3c5';
      draw.fillRect(i * (width + gap), h - Math.max(2, level * (h - 18)) - 6, width, Math.max(2, level * (h - 18)));
    }
    draw.globalAlpha = 1;
    draw.fillStyle = 'rgba(246,238,217,.32)';
    draw.fillRect(0, h - 6, w, 1);
  };
  requestAnimationFrame(frame);

  function lang(en = false) {
    const text = TEXT[en ? 'en' : 'zh'];
    root.querySelectorAll('[data-i18n]').forEach(el => {
      if (text[el.dataset.i18n]) el.textContent = text[el.dataset.i18n];
    });
    root.lang = en ? 'en' : 'zh-CN';
  }
  lang(false);

  return { lang, stop: stopAll };
}
