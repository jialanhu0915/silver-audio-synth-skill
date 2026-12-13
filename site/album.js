const TITLES = {
  ruins: {zh: '井底先声', en: 'First Sound in the Well'},
  town: {zh: '晨光过小门', en: 'Dawn Through the Gate'},
  battle: {zh: '轮到你了', en: 'Your Turn'},
  summer: {zh: '风翻过那一页', en: 'Wind Turns the Page'},
};

const COPY = {
  zh: {
    eyebrow: '四幕 · 原版与重奏', chooseAct: '选择曲目', act: '第 {n} 幕',
    version: '版本', chooseVersion: '选择版本', original: '原版', reprise: '重奏',
    play: '播放', pause: '暂停', restart: '从头听', loop: '单曲循环',
    saveWav: '保存 WAV', saveScore: '保存谱面', position: '播放进度',
    prep: '准备音频…', switching: '切换中…',
    loadFail: '音频加载失败，请检查网络后重试', switchFail: '切换失败，已保留原版本',
    voices: '配器', note: '纯程序合成 · 立体声 · 下载保留原始电平',
  },
  en: {
    eyebrow: 'Four acts · original & reprise', chooseAct: 'Choose a track', act: 'Act {n}',
    version: 'Version', chooseVersion: 'Choose a version', original: 'Original', reprise: 'Reprise',
    play: 'Play', pause: 'Pause', restart: 'Start over', loop: 'Loop',
    saveWav: 'Save WAV', saveScore: 'Save score', position: 'Playback position',
    prep: 'Preparing audio…', switching: 'Switching…',
    loadFail: 'Audio failed to load. Check your connection and try again.',
    switchFail: 'Switch failed; the previous version is still playing.',
    voices: 'Voices', note: 'Rendered from JSON scores · stereo · downloads keep the original level',
  },
};

const VOICES = {
  zh: {
    'fit-piano': '钢琴', 'fit-flute': '长笛', 'fit-violin': '小提琴', 'fit-guitar': '古典吉他',
    piano: '钢琴', flute: '长笛', violin: '小提琴', guitar: '古典吉他', pluck: '拨弦',
    pad: '铺底', clarinet: '单簧管', tone: '主音', bass: '低音', strings: '弦乐',
  },
  en: {
    'fit-piano': 'Piano', 'fit-flute': 'Flute', 'fit-violin': 'Violin', 'fit-guitar': 'Classical guitar',
    piano: 'Piano', flute: 'Flute', violin: 'Violin', guitar: 'Classical guitar', pluck: 'Plucked',
    pad: 'Pad', clarinet: 'Clarinet', tone: 'Lead', bass: 'Bass', strings: 'Strings',
  },
};

const clock = t => {
  t = Math.max(0, Number(t) || 0);
  return Math.floor(t / 60) + ':' + String(Math.floor(t % 60)).padStart(2, '0');
};

export function initAlbum(root, api) {
  const acts = Array.isArray(api.acts) ? api.acts : [];
  let index = 0, version = 'reprise', playing = false, loop = false, en = false;
  let offset = 0, pendingSeek = null, dragging = false, statusKey = '';
  let ctx = null, layer = null, startCtx = 0, startOffset = 0;
  let playToken = 0, switchToken = 0, switching = false, pendingPlay = false, seekTimer = 0;
  const buffers = new Map(), loading = new Map();

  root.innerHTML = `
<div class="al-panel">
  <div class="al-head"><p class="al-eyebrow"></p><p class="al-count"></p></div>
  <nav class="al-acts"></nav>
  <div class="al-board">
    <div class="al-top">
      <span class="al-disc" aria-hidden="true"></span>
      <div class="al-id"><p class="al-kicker"></p><h3 class="al-title">—</h3><p class="al-meta"></p></div>
      <p class="al-time"><span class="al-now">0:00</span><span aria-hidden="true"> / </span><span class="al-dur">0:00</span></p>
    </div>
    <div class="al-progress">
      <div class="al-wave" aria-hidden="true"><svg viewBox="0 0 600 72" preserveAspectRatio="none">
        <defs><clipPath id="al-clip"><rect id="al-clip-rect" width="0" height="72"/></clipPath></defs>
        <g><path id="al-bars" d=""/></g><use href="#al-bars" clip-path="url(#al-clip)"/>
      </svg></div>
      <input class="al-seek" type="range" min="0" max="0" step="0.01" value="0">
    </div>
    <div class="al-controls">
      <button class="al-play" type="button"></button>
      <button class="al-restart" type="button"></button>
      <label class="al-loop"><input type="checkbox"><span></span></label>
    </div>
    <div class="al-version">
      <span class="al-kicker al-vlabel"></span>
      <div class="al-seg" role="group"><button type="button" data-v="original"></button><button type="button" data-v="reprise"></button></div>
      <div class="al-links"><a class="al-wav" download></a><a class="al-score" download></a></div>
    </div>
    <p class="al-status" role="status" aria-live="polite"></p>
    <p class="al-note"></p>
  </div>
</div>`;

  const $ = s => root.querySelector(s);
  const eyebrow = $('.al-eyebrow'), countEl = $('.al-count'), navEl = $('.al-acts');
  const kickerEl = $('.al-kicker'), titleEl = $('.al-title'), metaEl = $('.al-meta');
  const nowEl = $('.al-now'), durationEl = $('.al-dur'), disc = $('.al-disc');
  const progress = $('.al-progress'), seek = $('.al-seek'), clip = $('#al-clip-rect');
  const bars = $('#al-bars');
  const playBtn = $('.al-play'), restartBtn = $('.al-restart');
  const loopInput = $('.al-loop input'), loopText = $('.al-loop span');
  const vLabel = $('.al-vlabel'), seg = $('.al-seg');
  const verBtns = [...root.querySelectorAll('.al-seg button')];
  const wavLink = $('.al-wav'), scoreLink = $('.al-score');
  const statusEl = $('.al-status'), noteEl = $('.al-note');

  const copy = () => COPY[en ? 'en' : 'zh'];
  const titleOf = a => (TITLES[a.id] && TITLES[a.id][en ? 'en' : 'zh']) || a.id;
  const voicesOf = a => {
    const list = a[version].instruments;
    if (!Array.isArray(list) || !list.length) return '';
    const names = VOICES[en ? 'en' : 'zh'];
    return list.map(id => names[id] || String(id).replace(/^fit-/, '')).join(' · ');
  };

  const actBtns = acts.map((a, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'al-act';
    b.dataset.act = a.id;
    b.innerHTML = '<b></b><span class="al-act-title"></span><small></small>';
    b.querySelector('b').textContent = String(i + 1).padStart(2, '0');
    b.addEventListener('click', () => selectAct(i));
    navEl.append(b);
    return b;
  });

  function wavePath(wave) {
    const heights = Array.isArray(wave) && wave.length
      ? wave
      : Array.from({length: 100}, (_, i) => 10 + Math.round(26 * Math.abs(Math.sin(i * 0.43) * Math.cos(i * 0.13))));
    const n = heights.length, step = 600 / n, w = Math.max(1.5, step * 0.56);
    let d = '';
    heights.forEach((value, i) => {
      const h = Math.max(2, Math.min(64, Number(value) || 2));
      const x = (i * step + (step - w) / 2).toFixed(1);
      d += 'M' + x + ' ' + (36 - h / 2).toFixed(1) + 'h' + w.toFixed(1) + 'v' + h + 'h-' + w.toFixed(1) + 'Z';
    });
    return d;
  }

  function setStatus(key) {
    statusKey = key;
    statusEl.textContent = key ? copy()[key] : '';
  }
  function retire(l, fade = 0.03) {
    if (!l) return;
    const when = ctx.currentTime;
    try {
      const p = l.gain.gain;
      p.cancelScheduledValues(when);
      p.setValueAtTime(Math.max(0.0001, p.value), when);
      p.linearRampToValueAtTime(0.0001, when + fade);
      l.src.stop(when + fade + 0.02);
    } catch (e) {}
  }
  function begin(buf, at, fade = 0.06) {
    const a = acts[index], data = a[version];
    const when = ctx.currentTime + 0.012;
    const src = ctx.createBufferSource(), gain = ctx.createGain();
    src.buffer = buf;
    src.loop = loop;
    src.connect(gain);
    gain.connect(ctx.destination);
    gain.gain.setValueAtTime(0, when);
    gain.gain.linearRampToValueAtTime(Math.max(0.0001, data.gain ?? 1), when + fade);
    const startAt = Math.max(0, Math.min(at, buf.duration - 0.002));
    src.start(when, startAt);
    const next = {src, gain};
    src.onended = () => {
      if (next !== layer) return;
      layer = null;
      playing = false;
      switching = false;
      offset = a.duration;
      setStatus('');
      render();
    };
    const prev = layer;
    layer = next;
    startCtx = when;
    startOffset = startAt;
    if (prev) retire(prev, 0.1);
  }
  async function renderTrack(version) {
    // Fetch a small score instead of waiting for an entire stereo file.
    const response = await fetch(version.score);
    if (!response.ok) throw new Error('Score HTTP ' + response.status);
    const score = await response.json();
    const worker = new Worker(new URL('./render-worker.js',import.meta.url),{type:'module'});
    try {
      const {left,right} = await new Promise((resolve,reject)=>{
        worker.onmessage = e => resolve(e.data);
        worker.onerror = reject;
        worker.postMessage(score);
      });
      const audio = ctx.createBuffer(2,left.length,44100);
      audio.copyToChannel(left,0);
      audio.copyToChannel(right,1);
      return audio;
    } finally { worker.terminate(); }
  }
  function bufferFor(a, v) {
    const path = a[v].wav;
    if (buffers.has(path)) return Promise.resolve(buffers.get(path));
    if (!loading.has(path)) {
      const p = (async () => {
        let buf;
        try {
          buf = await renderTrack(a[v]);
        } catch (err) {
          console.warn('Worker unavailable; using stereo WAV',err);
          const res = await fetch(path);
          if (!res.ok) throw new Error('WAV ' + res.status + ': ' + path);
          buf = await ctx.decodeAudioData(await res.arrayBuffer());
        }
        // Keep two recently played pairs, not all eight decoded WAVs on mobile.
        if (buffers.size >= 4) buffers.delete(buffers.keys().next().value);
        buffers.set(path, buf);
        return buf;
      })();
      loading.set(path, p);
      p.catch(() => {}).finally(() => loading.delete(path));
    }
    return loading.get(path);
  }
  function pos() {
    const a = acts[index];
    if (!playing || !ctx || !layer) return offset;
    const raw = startOffset + Math.max(0, ctx.currentTime - startCtx);
    return loop ? ((raw % a.duration) + a.duration) % a.duration : Math.min(raw, a.duration);
  }

  async function play() {
    if (!acts.length || playing || pendingPlay) return;
    pendingPlay = true;
    api.claim?.('album');
    const a = acts[index], v = version, token = ++playToken;
    setStatus('prep');
    try {
      ctx = api.context();
      if (ctx.state === 'suspended') await ctx.resume();
      const buf = await bufferFor(a, v);
      if (token !== playToken || playing || acts[index] !== a || version !== v) return;
      const start = pendingSeek ?? (offset >= a.duration - 0.05 ? 0 : offset);
      pendingSeek = null;
      begin(buf, start, 0.05);
      bufferFor(a,v === 'original' ? 'reprise' : 'original').catch(()=>{});
      playing = true;
      offset = start;
      setStatus('');
      render();
    } catch (err) {
      if (token === playToken) {
        setStatus('loadFail');
        console.error('[album]', err);
      }
    } finally {
      if (token === playToken) pendingPlay = false;
    }
  }
  function stop() {
    const was = playing;
    if (was && acts[index]) offset = Math.min(pos(), acts[index].duration);
    pendingSeek = null;
    playing = false;
    switching = false;
    pendingPlay = false;
    playToken++;
    switchToken++;
    if (layer) {
      retire(layer, 0.04);
      layer = null;
    }
    setStatus('');
    render();
  }
  function pause() {
    if (!playing) return;
    offset = pendingSeek ?? Math.min(pos(), acts[index].duration);
    pendingSeek = null;
    playing = false;
    switching = false;
    pendingPlay = false;
    playToken++;
    switchToken++;
    if (layer) {
      retire(layer, 0.03);
      layer = null;
    }
    setStatus('');
    render();
  }
  function seekTo(t) {
    const a = acts[index];
    if (!a) return;
    const at = Math.max(0, Math.min(a.duration, t));
    offset = at;
    if (!playing) {
      pendingSeek = null;
      renderPosition();
      return;
    }
    pendingSeek = at;
    renderPosition();
    if (switching) return;
    const buf = layer?.src.buffer ?? buffers.get(a[version].wav);
    if (buf) {
      pendingSeek = null;
      begin(buf, at, 0.03);
    }
  }
  function commitSeek() {
    if (pendingSeek !== null) seekTo(pendingSeek);
  }
  function selectAct(i) {
    if (i === index || !acts[i]) return;
    const was = playing;
    playToken++;
    switchToken++;
    switching = false;
    if (layer) {
      retire(layer, 0.03);
      layer = null;
    }
    playing = false;
    pendingPlay = false;
    index = i;
    offset = 0;
    pendingSeek = null;
    setStatus('');
    render();
    if (was) play();
  }
  async function setVersion(v) {
    if (v === version) return;
    const prev = version, a = acts[index];
    version = v;
    render();
    if (!playing || !a) {
      if (pendingPlay && a) {
        pendingPlay = false;
        play();
      }
      return;
    }
    const token = ++switchToken;
    switching = true;
    setStatus('switching');
    try {
      ctx = api.context();
      const buf = await bufferFor(a, v);
      if (token !== switchToken || !playing || acts[index] !== a || version !== v) return;
      const start = pendingSeek ?? pos();
      pendingSeek = null;
      begin(buf, start, 0.1);
      setStatus('');
      render();
    } catch (err) {
      if (token === switchToken && version === v && acts[index] === a) {
        version = prev;
        render();
        setStatus('switchFail');
        console.error('[album]', err);
        if (playing && pendingSeek !== null) {
          const at = pendingSeek;
          pendingSeek = null;
          const old = buffers.get(a[prev].wav);
          if (old) begin(old, at, 0.05);
        }
      }
    } finally {
      if (token === switchToken) switching = false;
    }
  }
  function restart() {
    if (!acts.length) return;
    if (playing) seekTo(0);
    else {
      offset = 0;
      pendingSeek = 0;
      play();
    }
  }
  function renderPosition() {
    const a = acts[index];
    if (!a) return;
    const t = pendingSeek ?? (playing ? pos() : offset);
    if (!dragging) seek.value = String(t);
    if (a.duration) clip.setAttribute('width', (600 * Math.min(1, t / a.duration)).toFixed(1));
    nowEl.textContent = clock(t);
  }
  function render() {
    const c = copy(), a = acts[index];
    eyebrow.textContent = c.eyebrow;
    countEl.textContent = acts.length ? String(index + 1).padStart(2, '0') + ' / ' + String(acts.length).padStart(2, '0') : '00 / 00';
    navEl.setAttribute('aria-label', c.chooseAct);
    actBtns.forEach((b, i) => {
      b.querySelector('.al-act-title').textContent = titleOf(acts[i]);
      b.querySelector('small').textContent = clock(acts[i].duration);
      b.setAttribute('aria-pressed', String(i === index));
      b.setAttribute('aria-label', c.act.replace('{n}', String(i + 1).padStart(2, '0')) + ' · ' + titleOf(acts[i]));
    });
    playBtn.textContent = playing ? c.pause : c.play;
    restartBtn.textContent = c.restart;
    loopText.textContent = c.loop;
    vLabel.textContent = c.version;
    seg.setAttribute('aria-label', c.chooseVersion);
    verBtns.forEach(b => {
      b.textContent = b.dataset.v === 'reprise' ? c.reprise : c.original;
      b.setAttribute('aria-pressed', String(b.dataset.v === version));
    });
    wavLink.textContent = c.saveWav;
    scoreLink.textContent = c.saveScore;
    seek.setAttribute('aria-label', c.position);
    const list = a ? voicesOf(a) : '';
    noteEl.textContent = (list ? c.voices + (en ? ': ' : '：') + list + ' · ' : '') + c.note;
    statusEl.textContent = statusKey ? c[statusKey] : '';
    disc.classList.toggle('is-playing', playing);
    root.dataset.version = version;
    root.dataset.playing = String(playing);
    if (!a) {
      root.dataset.act = '';
      titleEl.textContent = '—';
      playBtn.disabled = restartBtn.disabled = seek.disabled = true;
      return;
    }
    root.dataset.act = a.id;
    kickerEl.textContent = c.act.replace('{n}', String(index + 1).padStart(2, '0'));
    titleEl.textContent = titleOf(a);
    metaEl.textContent = a.bpm + ' BPM · ' + (version === 'reprise' ? c.reprise : c.original);
    durationEl.textContent = clock(a.duration);
    seek.max = String(a.duration);
    bars.setAttribute('d', wavePath(a[version].wave));
    const data = a[version], suffix = version === 'reprise' ? c.reprise : c.original;
    wavLink.href = data.wav;
    wavLink.download = titleOf(a) + '·' + suffix + '.wav';
    scoreLink.href = data.score;
    scoreLink.download = titleOf(a) + '·' + suffix + '.json';
    renderPosition();
  }

  verBtns.forEach(b => b.addEventListener('click', () => setVersion(b.dataset.v)));
  playBtn.addEventListener('click', () => playing ? pause() : play());
  restartBtn.addEventListener('click', restart);
  loopInput.addEventListener('change', () => {
    const next = loopInput.checked;
    if (next === loop) return;
    if (playing && layer) {
      const at = pos();
      loop = next;
      const buf = buffers.get(acts[index][version].wav);
      if (buf) begin(buf, at, 0.03);
      else layer.src.loop = loop;
    } else {
      loop = next;
      if (layer) layer.src.loop = loop;
    }
  });
  seek.addEventListener('pointerdown', () => { dragging = true; });
  seek.addEventListener('input', () => {
    const a = acts[index];
    if (!a) return;
    const at = Math.max(0, Math.min(a.duration, +seek.value));
    offset = at;
    pendingSeek = at;
    renderPosition();
    if (!dragging && playing && !switching) {
      clearTimeout(seekTimer);
      seekTimer = setTimeout(commitSeek, 120);
    }
  });
  seek.addEventListener('change', () => { if (!dragging) commitSeek(); });
  window.addEventListener('pointerup', () => { if (dragging) { dragging = false; commitSeek(); } });
  window.addEventListener('pointercancel', () => { if (dragging) { dragging = false; commitSeek(); } });
  setInterval(() => {
    if (!playing) return;
    offset = pos();
    if (pendingSeek === null) renderPosition();
  }, 120);

  render();
  root.dataset.ready = 'true';
  return {
    lang(value) { en = !!value; render(); },
    stop,
    play,
  };
}
