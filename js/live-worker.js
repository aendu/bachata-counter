// Live mode: keeps the last ~30 s of microphone audio and re-analyzes it about once a second.
// Posts a beat model (period, a reference beat time in audio-context seconds, its count).
import { analyze } from './analysis.js';

const MAX_S = 30, MIN_S = 7, EVERY_S = 1.0;
let weights = null;
let chunks = [], total = 0, sr = 24000, lastRun = 0, busy = false, silentFor = 0;

function reset(keepSeconds = 0) {
  if (!keepSeconds) { chunks = []; total = 0; return; }
  while (chunks.length && total - chunks[0].samples.length > keepSeconds * sr) { total -= chunks[0].samples.length; chunks.shift(); }
}

function onChunk({ samples, start, sampleRate }) {
  sr = sampleRate;
  // a gap in the stream (tab in background, device change) breaks the timeline: start over
  const last = chunks[chunks.length - 1];
  if (last && Math.abs(last.start + last.samples.length / sr - start) > 0.05) reset();
  chunks.push({ samples, start });
  total += samples.length;
  while (total - chunks[0].samples.length > MAX_S * sr) { total -= chunks[0].samples.length; chunks.shift(); }

  let e = 0; for (let i = 0; i < samples.length; i += 4) e += samples[i] * samples[i];
  const rms = Math.sqrt(e / (samples.length / 4));
  silentFor = rms < 0.003 ? silentFor + samples.length / sr : 0;
  self.postMessage({ type: 'level', rms, seconds: total / sr });
  if (silentFor > 3) { reset(); self.postMessage({ type: 'silence' }); return; }

  const end = start + samples.length / sr;
  if (!busy && total / sr >= MIN_S && end - lastRun >= EVERY_S) { lastRun = end; run(); }
}

function run() {
  busy = true;
  const buf = new Float32Array(total);
  let o = 0; for (const c of chunks) { buf.set(c.samples, o); o += c.samples.length; }
  const t0 = chunks[0].start, dur = total / sr;
  try {
    const r = analyze(buf, sr, undefined, { live: true, weights });
    // reference beat: the last beat at least 0.4 s before the end (the very end is unreliable)
    let i = r.beats.length - 1;
    while (i > 0 && r.beats[i] > dur - 0.4) i--;
    const lo = Math.max(1, i - 8);
    const ibis = []; for (let k = lo; k <= i; k++) ibis.push(r.beats[k] - r.beats[k - 1]);
    ibis.sort((a, b) => a - b);
    const period = ibis[ibis.length >> 1];
    self.postMessage({
      type: 'model', bpm: 60 / period, period, beatTime: t0 + r.beats[i], count: r.counts[i],
      confidence: r.confidence, seconds: dur,
    });
  } catch (err) {
    self.postMessage({ type: 'error', message: String(err && err.message || err) });
  }
  busy = false;
}

self.onmessage = (e) => {
  if (e.data && e.data.port) { e.data.port.onmessage = (m) => onChunk(m.data); return; }
  if (e.data && e.data.type === 'reset') reset();
  if (e.data && e.data.type === 'weights') weights = e.data.weights;
};
