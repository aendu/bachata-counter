// UI: load a song, analyze it in a worker, play it and flash the bachata count on every beat.

import { trainWeights } from './learning.js';

const $ = (id) => document.getElementById(id);
const el = {
  sampleList: $('sample-list'), dropzone: $('dropzone'), fileInput: $('file-input'),
  trackName: $('track-name'), status: $('status'), progress: $('progress'), progressBar: $('progress-bar'),
  counter: $('counter'), big: $('big-count'), hint: $('count-hint'), cells: [...$('cells').children],
  play: $('play'), timeCur: $('time-cur'), timeDur: $('time-dur'), timeline: $('timeline'),
  bpm: $('bpm'), confBar: $('conf-bar'), confPhrase: $('conf-phrase'),
  tapOne: $('tap-one'), shiftMinus: $('shift-minus'), shiftPlus: $('shift-plus'), swap: $('swap-15'), reset: $('reset-shift'),
  shiftInfo: $('shift-info'), optClick: $('opt-click'), optFlash: $('opt-flash'), optVolume: $('opt-volume'),
  micBtn: $('mic-btn'), livePanel: $('live-panel'), transport: $('transport'), meterBar: $('meter-bar'),
  examplesH: $('examples-h'), confirm: $('confirm'), forget: $('forget'), learnInfo: $('learn-info'),
};

const state = {
  ctx: null, gain: null, buffer: null, mono: null, peaks: null,
  name: '', analysis: null, shift: 0,
  source: null, playing: false, startCtx: 0, startOffset: 0, pausedAt: 0,
  lastBeat: -1, nextClick: 0, loadId: 0,
  mode: 'file', // 'file' | 'live'
};

const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });

// ---------- helpers ----------
const fmt = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const mod = (a, n) => ((a % n) + n) % n;

function prettyName(file) {
  const base = file.replace(/\.[a-z0-9]+$/i, '').replace(/-\d{5,}$/, '');
  const i = base.indexOf('-');
  const artist = i > 0 ? base.slice(0, i).replace(/_/g, ' ') : '';
  let title = (i > 0 ? base.slice(i + 1) : base).replace(/[-_]+/g, ' ').trim();
  title = title.charAt(0).toUpperCase() + title.slice(1);
  return { title, artist };
}

function setStatus(text, progress) {
  el.status.textContent = text;
  el.progress.hidden = progress == null;
  if (progress != null) el.progressBar.style.width = `${Math.round(progress * 100)}%`;
}

function ensureContext() {
  if (!state.ctx) {
    state.ctx = new AudioContext();
    state.gain = state.ctx.createGain();
    state.gain.gain.value = Number(el.optVolume.value);
    state.gain.connect(state.ctx.destination);
  }
  return state.ctx;
}

// ---------- counts (with the user's correction applied) ----------
function countAt(i) {
  const a = state.analysis;
  return mod(a.counts[i] - 1 - state.shift, 8) + 1;
}
// fromUser: a correction made by the user; it is saved and the detector learns from it
function setShift(s, fromUser = true) {
  if (state.mode === 'live') { live.shift = mod(s, 8); live.lastK = null; showShiftInfo(live.shift); return; }
  state.shift = mod(s, 8);
  if (fromUser && state.analysis) saveLabel();
  showShiftInfo(state.shift);
  state.lastBeat = -1;
  drawTimeline();
}

// ---------- learning from corrections ----------
// Each corrected (or confirmed) song is kept as a label: a small per-cue summary (phi) of the
// analysis, the correction, and the time of one "1" so the correction survives re-analysis.
const LABELS_KEY = 'bachata-labels', WEIGHTS_KEY = 'bachata-weights';
const readJSON = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const writeJSON = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };
const songKey = () => `${state.name}:${Math.round(state.analysis.duration)}`;
const learnedWeights = () => readJSON(WEIGHTS_KEY, null);

function saveLabel() {
  const a = state.analysis, labels = readJSON(LABELS_KEY, {});
  // remember the "1" closest to where the user is listening (or the middle of the song)
  const ref = songTime() > 0 ? songTime() : a.duration / 2;
  let j = -1;
  for (let i = 0; i < a.beats.length; i++) if (countAt(i) === 1 && (j < 0 || Math.abs(a.beats[i] - ref) < Math.abs(a.beats[j] - ref))) j = i;
  labels[songKey()] = { phi: a.phi, shift: state.shift, oneTime: j >= 0 ? a.beats[j] : null, at: Date.now() };
  writeJSON(LABELS_KEY, labels);
  scheduleTraining();
}
function removeLabel() {
  const labels = readJSON(LABELS_KEY, {});
  delete labels[songKey()];
  writeJSON(LABELS_KEY, labels);
  scheduleTraining();
}
// after a new analysis: turn a saved correction into a shift for the new detection
function restoreLabel() {
  const a = state.analysis, lab = readJSON(LABELS_KEY, {})[songKey()];
  if (!lab || lab.oneTime == null) return 0;
  let j = 0;
  for (let i = 1; i < a.beats.length; i++) if (Math.abs(a.beats[i] - lab.oneTime) < Math.abs(a.beats[j] - lab.oneTime)) j = i;
  const shift = mod(a.counts[j] - 1, 8);
  if (shift !== lab.shift || JSON.stringify(lab.phi) !== JSON.stringify(a.phi)) { state.shift = shift; saveLabel(); }
  return shift;
}

let trainTimer = 0;
function scheduleTraining() { clearTimeout(trainTimer); trainTimer = setTimeout(retrain, 300); }
function retrain() {
  const labels = Object.values(readJSON(LABELS_KEY, {})).filter((l) => l.phi);
  if (labels.length) writeJSON(WEIGHTS_KEY, trainWeights(labels).weights);
  else try { localStorage.removeItem(WEIGHTS_KEY); } catch {}
  if (live.worker) live.worker.postMessage({ type: 'weights', weights: learnedWeights() });
  showLearning();
}
function showLearning() {
  const n = Object.keys(readJSON(LABELS_KEY, {})).length;
  el.learnInfo.textContent = n ? `So far it has learned from ${n} song${n === 1 ? '' : 's'} on this device.` : 'Nothing learned yet on this device.';
  el.forget.hidden = !n;
}
el.forget.onclick = () => {
  if (!confirm('Forget everything the app learned from your corrections?')) return;
  try { localStorage.removeItem(LABELS_KEY); localStorage.removeItem(WEIGHTS_KEY); } catch {}
  retrain();
};
el.confirm.onclick = () => { if (state.analysis && state.mode === 'file') { saveLabel(); el.shiftInfo.textContent = 'Saved ✓'; } };

function showShiftInfo(sh) {
  el.shiftInfo.textContent = sh ? `Corrected: ${sh <= 4 ? '+' + sh : '−' + (8 - sh)}` : '';
}

// on phones the song list sits above the counter: bring the counter into view
function scrollToCounter() {
  if (window.matchMedia('(max-width: 860px)').matches) el.trackName.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// ---------- loading ----------
async function loadSong(name, getArrayBuffer) {
  const id = ++state.loadId;
  if (state.mode === 'live') await stopLive();
  stop();
  state.analysis = null;
  setControls(false);
  el.trackName.textContent = prettyName(name).title;
  el.bpm.textContent = el.confBar.textContent = el.confPhrase.textContent = '–';
  showCount(null);
  setStatus('Loading audio…', 0.02);
  scrollToCounter();
  try {
    const ctx = ensureContext();
    const data = await getArrayBuffer();
    if (id !== state.loadId) return;
    setStatus('Decoding…', 0.05);
    const buffer = await ctx.decodeAudioData(data);
    if (id !== state.loadId) return;
    const mono = new Float32Array(buffer.length);
    for (let c = 0; c < buffer.numberOfChannels; c++) {
      const ch = buffer.getChannelData(c);
      for (let i = 0; i < ch.length; i++) mono[i] += ch[i] / buffer.numberOfChannels;
    }
    state.buffer = buffer; state.mono = mono; state.name = name; state.peaks = null;
    state.pausedAt = 0;
    el.timeDur.textContent = fmt(buffer.duration);
    drawTimeline();
    setStatus('Analyzing…', 0.1);
    const analysis = await analyzeInWorker(mono.slice(), buffer.sampleRate, id);
    if (id !== state.loadId) return;
    state.analysis = analysis;
    state.shift = 0;
    const hadLabel = !!readJSON(LABELS_KEY, {})[songKey()];
    setShift(restoreLabel(), false);
    if (hadLabel && state.shift === 0) el.shiftInfo.textContent = 'Learned ✓';
    showStats();
    setControls(true);
    setStatus('');
  } catch (err) {
    console.error(err);
    if (id === state.loadId) setStatus(`Could not read this file (${err.message || err})`);
  }
}

function analyzeInWorker(samples, sampleRate, id) {
  return new Promise((resolve, reject) => {
    const onMsg = (e) => {
      if (e.data.id !== id) return;
      if (e.data.progress != null) { setStatus('Analyzing…', 0.1 + 0.9 * e.data.progress); return; }
      worker.removeEventListener('message', onMsg);
      if (e.data.error) reject(new Error(e.data.error)); else resolve(e.data.result);
    };
    worker.addEventListener('message', onMsg);
    worker.postMessage({ id, samples, sampleRate, weights: learnedWeights() }, [samples.buffer]);
  });
}

function showStats() {
  const a = state.analysis;
  el.bpm.textContent = `${Math.round(a.bpm)} BPM${a.steadyTempo ? '' : ' (varies)'}`;
  const label = (c) => (c > 0.9 ? 'sure' : c > 0.7 ? 'fairly sure' : 'unsure');
  el.confBar.textContent = label(a.confidence.bar);
  el.confBar.classList.toggle('low', a.confidence.bar <= 0.7);
  el.confPhrase.textContent = label(a.confidence.phrase);
  el.confPhrase.classList.toggle('low', a.confidence.phrase <= 0.7);
}

function setControls(on) {
  for (const b of [el.play, el.tapOne, el.shiftMinus, el.shiftPlus, el.swap, el.reset, el.confirm]) b.disabled = !on;
}

// ---------- playback ----------
function outputLatency() {
  const c = state.ctx;
  return c ? (c.outputLatency || c.baseLatency || 0) : 0;
}
function songTime() {
  if (!state.buffer) return 0;
  if (!state.playing) return state.pausedAt;
  return Math.max(0, state.ctx.currentTime - state.startCtx + state.startOffset - outputLatency());
}

function play(from = state.pausedAt) {
  if (!state.buffer || !state.analysis) return;
  const ctx = ensureContext();
  ctx.resume();
  stopSource();
  const src = ctx.createBufferSource();
  src.buffer = state.buffer;
  src.connect(state.gain);
  src.onended = () => { if (state.source === src) { state.playing = false; state.pausedAt = 0; state.source = null; updatePlayButton(); } };
  state.startCtx = ctx.currentTime + 0.03;
  state.startOffset = from;
  src.start(state.startCtx, from);
  state.source = src;
  state.playing = true;
  state.lastBeat = -1;
  state.nextClick = beatIndexAt(from) + 1;
  updatePlayButton();
}
function stopSource() {
  if (state.source) { const s = state.source; state.source = null; try { s.stop(); } catch {} }
}
function pause() { state.pausedAt = songTime(); stopSource(); state.playing = false; updatePlayButton(); }
function stop() { stopSource(); state.playing = false; state.pausedAt = 0; updatePlayButton(); }
function seek(t) {
  t = Math.max(0, Math.min(state.buffer ? state.buffer.duration - 0.05 : 0, t));
  if (state.playing) play(t); else { state.pausedAt = t; state.lastBeat = -1; }
}
function updatePlayButton() { el.play.textContent = state.playing ? '❚❚' : '▶'; el.play.setAttribute('aria-label', state.playing ? 'Pause' : 'Play'); }

function beatIndexAt(t) {
  const b = state.analysis ? state.analysis.beats : [];
  let lo = 0, hi = b.length - 1, ans = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (b[m] <= t + 1e-6) { ans = m; lo = m + 1; } else hi = m - 1; }
  return ans;
}

// click track: schedule ahead in audio-context time for exact timing
function scheduleClicks() {
  if (!state.playing || !el.optClick.checked || !state.analysis) return;
  const ctx = state.ctx, beats = state.analysis.beats;
  const horizon = ctx.currentTime + 0.2;
  while (state.nextClick < beats.length) {
    const when = state.startCtx + (beats[state.nextClick] - state.startOffset);
    if (when > horizon) break;
    if (when >= ctx.currentTime) {
      const c = countAt(state.nextClick);
      click(when, c === 1 ? 1760 : c === 5 ? 1320 : 880, c === 1 || c === 5 ? 0.5 : 0.25);
    }
    state.nextClick++;
  }
}
function click(when, freq, vol) {
  const ctx = state.ctx, o = ctx.createOscillator(), g = ctx.createGain();
  o.frequency.value = freq;
  g.gain.setValueAtTime(vol, when);
  g.gain.exponentialRampToValueAtTime(0.0001, when + 0.06);
  o.connect(g).connect(ctx.destination);
  o.start(when); o.stop(when + 0.07);
}

// ---------- display ----------
const optVibrate = $('opt-vibrate');
if ('vibrate' in navigator) {
  $('opt-vibrate-row').hidden = false;
  optVibrate.checked = localStorage.getItem('bachata-vibrate') === '1';
  optVibrate.onchange = () => { try { localStorage.setItem('bachata-vibrate', optVibrate.checked ? '1' : '0'); } catch {} if (optVibrate.checked) navigator.vibrate(70); };
}

const HINTS = { 1: 'one', 4: 'tap', 5: 'five', 8: 'tap' };
function showCount(c, pulse) {
  for (const li of el.cells) li.classList.toggle('on', Number(li.dataset.c) === c);
  el.big.textContent = c ?? '·';
  el.big.className = 'big' + (c === 1 ? ' c1' : c === 5 ? ' c5' : c === 4 || c === 8 ? ' tap' : '');
  el.hint.innerHTML = c && HINTS[c] ? HINTS[c] : '&nbsp;';
  if (pulse) { void el.big.offsetWidth; el.big.classList.add('pulse'); }
  if (pulse && c === 1 && optVibrate.checked) navigator.vibrate(70);
  if (pulse && c === 1 && el.optFlash.checked) {
    el.counter.classList.add('flash-one');
    requestAnimationFrame(() => requestAnimationFrame(() => el.counter.classList.remove('flash-one')));
  }
}

function frame() {
  if (state.mode === 'live') { liveFrame(); requestAnimationFrame(frame); return; }
  scheduleClicks();
  const t = songTime();
  el.timeCur.textContent = fmt(t);
  if (state.analysis) {
    const i = beatIndexAt(t);
    if (i !== state.lastBeat) {
      state.lastBeat = i;
      const active = i >= 0 && t - state.analysis.beats[i] < 1.5;
      showCount(active ? countAt(i) : null, state.playing && active);
    }
  }
  drawTimeline();
  requestAnimationFrame(frame);
}

// ---------- timeline ----------
const OVERVIEW_H = 16, WINDOW_S = 4; // detail view shows +-4 s around the playhead
function computePeaks(width) {
  const m = state.mono, n = m.length, out = new Float32Array(width);
  const step = Math.max(1, Math.floor(n / width));
  for (let x = 0; x < width; x++) {
    let mx = 0;
    for (let i = x * step, e = Math.min(n, i + step); i < e; i += 8) { const v = Math.abs(m[i]); if (v > mx) mx = v; }
    out[x] = mx;
  }
  return out;
}

function drawTimeline() {
  const cv = el.timeline, dpr = window.devicePixelRatio || 1;
  const w = cv.clientWidth, h = cv.clientHeight;
  if (!w) return;
  if (cv.width !== Math.round(w * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); state.peaks = null; }
  const g = cv.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  if (!state.buffer) return;
  const dur = state.buffer.duration, t = songTime();
  const css = getComputedStyle(document.documentElement);
  const C = { one: css.getPropertyValue('--one'), five: css.getPropertyValue('--five'), tap: css.getPropertyValue('--tap'), muted: css.getPropertyValue('--muted'), line: css.getPropertyValue('--line') };

  // overview: whole song, 1s of each phrase as ticks
  if (!state.peaks || state.peaks.length !== Math.round(w)) state.peaks = computePeaks(Math.round(w));
  g.fillStyle = C.line;
  for (let x = 0; x < state.peaks.length; x++) { const ph = state.peaks[x] * (OVERVIEW_H - 4); g.fillRect(x, OVERVIEW_H / 2 - ph / 2, 1, Math.max(1, ph)); }
  g.fillStyle = 'rgba(255,255,255,.08)';
  g.fillRect(0, 0, (t / dur) * w, OVERVIEW_H);
  g.fillStyle = '#fff';
  g.fillRect((t / dur) * w - 1, 0, 2, OVERVIEW_H);

  // detail: scrolling window around the playhead with every beat labeled
  const top = OVERVIEW_H + 4, dh = h - top;
  const t0 = t - WINDOW_S, pxPerS = w / (2 * WINDOW_S);
  const X = (s) => (s - t0) * pxPerS;
  const sr = state.buffer.sampleRate;
  g.fillStyle = 'rgba(255,255,255,.12)';
  for (let x = 0; x < w; x += 2) {
    const s0 = Math.floor((t0 + x / pxPerS) * sr), s1 = Math.floor((t0 + (x + 2) / pxPerS) * sr);
    if (s1 <= 0 || s0 >= state.mono.length) continue;
    let mx = 0;
    for (let i = Math.max(0, s0); i < Math.min(state.mono.length, s1); i += 16) { const v = Math.abs(state.mono[i]); if (v > mx) mx = v; }
    const ph = mx * (dh - 18);
    g.fillRect(x, top + (dh - 14) / 2 - ph / 2, 2, Math.max(1, ph));
  }
  if (state.analysis) {
    const b = state.analysis.beats;
    g.font = '600 11px ui-sans-serif, system-ui, sans-serif';
    g.textAlign = 'center';
    for (let i = Math.max(0, beatIndexAt(t0)); i < b.length && b[i] < t + WINDOW_S; i++) {
      const x = X(b[i]), c = countAt(i);
      const color = c === 1 ? C.one : c === 5 ? C.five : c === 4 || c === 8 ? C.tap : C.muted;
      g.fillStyle = color;
      const lh = c === 1 ? dh - 14 : c === 5 ? (dh - 14) * 0.7 : (dh - 14) * 0.35;
      g.fillRect(x - (c === 1 ? 1 : 0.5), top + (dh - 14) - lh, c === 1 ? 2 : 1, lh);
      g.fillText(String(c), x, h - 2);
    }
  }
  g.fillStyle = '#fff';
  g.fillRect(w / 2 - 1, top, 2, dh - 14);
}

el.timeline.addEventListener('click', (e) => {
  if (!state.buffer) return;
  const r = el.timeline.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
  if (y <= OVERVIEW_H + 2) seek((x / r.width) * state.buffer.duration);
  else seek(songTime() - WINDOW_S + (x / r.width) * 2 * WINDOW_S);
});
window.addEventListener('resize', () => { state.peaks = null; drawTimeline(); });

// ---------- corrections ----------
function tapOne() {
  if (state.mode === 'live') return liveTapOne();
  if (!state.analysis) return;
  const t = songTime(), b = state.analysis.beats;
  let i = beatIndexAt(t);
  if (i < 0) i = 0;
  if (i + 1 < b.length && b[i + 1] - t < t - b[i]) i++; // nearest beat
  setShift(state.shift + countAt(i) - 1);
  state.lastBeat = -1;
}
el.tapOne.onclick = tapOne;
const curShift = () => (state.mode === 'live' ? live.shift : state.shift);
el.shiftMinus.onclick = () => setShift(curShift() - 1);
el.shiftPlus.onclick = () => setShift(curShift() + 1);
el.swap.onclick = () => setShift(curShift() + 4);
el.reset.onclick = () => {
  if (state.mode === 'live') return setShift(0);
  setShift(0, false);
  if (state.analysis) removeLabel();
};
// tap the big number (or anywhere on the counter) on the 1
el.counter.addEventListener('pointerdown', (e) => {
  if (el.tapOne.disabled) return;
  e.preventDefault();
  tapOne();
  el.counter.classList.add('tapped');
  setTimeout(() => el.counter.classList.remove('tapped'), 150);
});
el.play.onclick = () => (state.playing ? pause() : play());
el.optVolume.oninput = () => { if (state.gain) state.gain.gain.value = Number(el.optVolume.value); };
el.optClick.onchange = () => { if (state.playing) state.nextClick = beatIndexAt(songTime()) + 1; };

window.addEventListener('keydown', (e) => {
  if (e.target instanceof HTMLInputElement && e.target.type !== 'checkbox' && e.target.type !== 'range') return;
  if (state.mode === 'file' && !state.analysis) return;
  if (state.mode === 'live' && !live.model) return;
  if (e.code === 'Space' && state.mode === 'file') { e.preventDefault(); state.playing ? pause() : play(); }
  else if (e.key === '1') tapOne();
  else if (e.key === 'ArrowLeft') { e.preventDefault(); setShift(curShift() - 1); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); setShift(curShift() + 1); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); setShift(curShift() + 4); }
});

// ---------- live (microphone) ----------
const live = {
  worker: null, stream: null, src: null, node: null, sink: null,
  model: null, pending: null, lastModelAt: 0, shift: 0, lastK: null,
};


async function startLive() {
  stop();
  state.loadId++; // cancel a file that is still loading
  const ctx = ensureContext();
  await ctx.resume();
  setStatus('');
  try {
    live.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
  } catch (err) {
    setStatus(`No microphone access: ${err.message || err}`);
    return;
  }
  await ctx.audioWorklet.addModule(new URL('./mic-worklet.js', import.meta.url));
  live.worker = new Worker(new URL('./live-worker.js', import.meta.url), { type: 'module' });
  live.worker.onmessage = onLiveMessage;
  live.src = ctx.createMediaStreamSource(live.stream);
  live.node = new AudioWorkletNode(ctx, 'mic-tap');
  live.sink = ctx.createGain(); live.sink.gain.value = 0; // keeps the node running, silently
  live.src.connect(live.node).connect(live.sink).connect(ctx.destination);
  const ch = new MessageChannel();
  live.node.port.postMessage({ port: ch.port1 }, [ch.port1]);
  live.worker.postMessage({ port: ch.port2 }, [ch.port2]);
  live.worker.postMessage({ type: 'weights', weights: learnedWeights() });
  live.model = null; live.pending = null; live.shift = 0; live.lastK = null;

  state.mode = 'live';
  state.analysis = null;
  for (const b of el.sampleList.querySelectorAll ? el.sampleList.querySelectorAll('button') : []) b.classList.remove('active');
  el.micBtn.classList.add('on');
  el.micBtn.querySelector('strong').textContent = 'Stop listening';
  el.livePanel.hidden = false; el.transport.hidden = true;
  el.trackName.textContent = 'Live: microphone';
  el.bpm.textContent = el.confBar.textContent = el.confPhrase.textContent = '–';
  for (const b of [el.tapOne, el.shiftMinus, el.shiftPlus, el.swap, el.reset, el.confirm]) b.disabled = true;
  el.play.disabled = true;
  showShiftInfo(0);
  showCount(null);
  setStatus('Listening…');
  scrollToCounter();
}

async function stopLive() {
  if (live.stream) for (const t of live.stream.getTracks()) t.stop();
  for (const n of [live.src, live.node, live.sink]) if (n) try { n.disconnect(); } catch {}
  if (live.worker) live.worker.terminate();
  Object.assign(live, { worker: null, stream: null, src: null, node: null, sink: null, model: null });
  state.mode = 'file';
  el.micBtn.classList.remove('on');
  el.micBtn.querySelector('strong').textContent = 'Listen with the microphone';
  el.livePanel.hidden = true; el.transport.hidden = false;
  el.trackName.textContent = 'No song loaded';
  showCount(null);
  setStatus('');
}

el.micBtn.onclick = () => (state.mode === 'live' ? stopLive() : startLive());

function onLiveMessage(e) {
  const m = e.data;
  if (m.type === 'level') {
    el.meterBar.style.width = `${Math.min(100, Math.sqrt(m.rms) * 220)}%`;
    if (!live.model && m.seconds < 7) setStatus(`Listening… ${Math.ceil(7 - m.seconds)}`);
    return;
  }
  if (m.type === 'silence') {
    if (live.model) setStatus('Listening…');
    live.model = null; live.pending = null; live.lastK = null; showCount(null);
    el.bpm.textContent = '–';
    return;
  }
  if (m.type === 'error') { console.warn('live analysis', m.message); return; }
  if (m.type !== 'model') return;
  live.lastModelAt = performance.now();
  const cur = live.model;
  const fresh = { period: m.period, beatTime: m.beatTime, count: m.count };
  if (!cur || Math.abs(m.period / cur.period - 1) > 0.04) {
    // first lock, or the tempo changed (new song): take it as is
    live.model = fresh; live.pending = null; live.lastK = null;
  } else {
    const k = Math.round((m.beatTime - cur.beatTime) / cur.period);
    const err = m.beatTime - (cur.beatTime + k * cur.period);
    const predicted = mod(cur.count - 1 + k, 8) + 1;
    if (Math.abs(err) > 0.25 * cur.period) {
      live.model = fresh; live.pending = null; live.lastK = null; // lost the beat: re-lock
    } else {
      // follow the timing smoothly
      cur.beatTime = cur.beatTime + k * cur.period + 0.5 * err;
      cur.period = 0.7 * cur.period + 0.3 * m.period;
      cur.count = predicted;
      // change the count only when two analyses in a row agree on the same new count
      const delta = mod(m.count - predicted, 8);
      if (delta === 0) live.pending = null;
      else if (live.pending && live.pending.delta === delta) {
        cur.count = mod(cur.count - 1 + delta, 8) + 1; live.pending = null; live.lastK = null;
      } else live.pending = { delta };
    }
  }
  el.bpm.textContent = `${Math.round(60 / live.model.period)} BPM`;
  const label = (c) => (c > 0.9 ? 'sure' : c > 0.7 ? 'fairly sure' : 'unsure');
  el.confBar.textContent = label(m.confidence.bar);
  el.confPhrase.textContent = label(m.confidence.phrase);
  for (const b of [el.tapOne, el.shiftMinus, el.shiftPlus, el.swap, el.reset]) b.disabled = false;
  setStatus('');
}

function liveDisplayTime() { return state.ctx.currentTime; }

function liveFrame() {
  const md = live.model;
  if (!md || performance.now() - live.lastModelAt > 5000) { if (live.lastK !== -1) { showCount(null); live.lastK = -1; } return; }
  const k = Math.floor((liveDisplayTime() - md.beatTime) / md.period + 1e-6);
  if (k !== live.lastK) {
    live.lastK = k;
    showCount(mod(md.count - 1 + k - live.shift, 8) + 1, true);
  }
}

function liveTapOne() {
  const md = live.model;
  if (!md) return;
  const k = Math.round((liveDisplayTime() - md.beatTime) / md.period);
  const shown = mod(md.count - 1 + k - live.shift, 8) + 1;
  setShift(live.shift + shown - 1);
}

// ---------- song sources ----------
async function loadSampleList() {
  try {
    const res = await fetch('api/samples');
    if (!res.ok) throw new Error('no sample list');
    const list = await res.json();
    el.sampleList.innerHTML = '';
    if (!list.length) throw new Error('no samples');
    for (const s of list) {
      const { title, artist } = prettyName(s.name);
      const li = document.createElement('li'), btn = document.createElement('button');
      btn.innerHTML = `${title}<span class="artist"></span>`;
      btn.querySelector('.artist').textContent = artist;
      btn.title = s.name;
      btn.onclick = () => {
        for (const b of el.sampleList.querySelectorAll('button')) b.classList.toggle('active', b === btn);
        loadSong(s.name, async () => { const r = await fetch(s.url); if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.arrayBuffer(); });
      };
      li.appendChild(btn);
      el.sampleList.appendChild(li);
    }
  } catch {
    el.sampleList.remove(); el.examplesH.remove(); // e.g. on GitHub Pages: no example songs
  }
}

function openFile(file) {
  if (!file) return;
  for (const b of el.sampleList.querySelectorAll('button')) b.classList.remove('active');
  loadSong(file.name, () => file.arrayBuffer());
}
el.fileInput.onchange = () => openFile(el.fileInput.files[0]);
el.dropzone.addEventListener('dragover', (e) => { e.preventDefault(); el.dropzone.classList.add('over'); });
el.dropzone.addEventListener('dragleave', () => el.dropzone.classList.remove('over'));
el.dropzone.addEventListener('drop', (e) => { e.preventDefault(); el.dropzone.classList.remove('over'); openFile(e.dataTransfer.files[0]); });

loadSampleList();
showLearning();

// help screen
const help = $('help');
$('help-btn').onclick = () => { showLearning(); help.showModal(); };
$('help-close').onclick = () => help.close();
help.addEventListener('click', (e) => { if (e.target === help) help.close(); }); // click outside closes
requestAnimationFrame(frame);
