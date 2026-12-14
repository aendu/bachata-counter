// Bachata beat / "the one" analysis.
// Pure functions: no DOM, so the same module runs in a Web Worker and in Node (for tests).
//
// Pipeline
//  1. Spectral features (STFT): onset strength per band (low / mid / high) and chroma.
//  2. Tempo: autocorrelation of the onset envelope with a prior around typical bachata tempi.
//  3. Beats: dynamic-programming beat tracker (Ellis 2007), then snapped to a steady grid
//     when the song has a constant tempo (true for almost all produced bachata).
//  4. Bar phase ("which beat is 1 of 4"): chords change on 1; bass hits land on 1;
//     the bongo/guira accent (the "tap") lands on 4.
//  5. Phrase phase ("1 or 5 of the 8-count"): bigger harmonic and structural changes,
//     section starts, and where the music starts all happen on the 1 of the 8-count.

const TWO_PI = Math.PI * 2;

// ---------- FFT ----------
function makeFFT(n) {
  const levels = Math.log2(n) | 0;
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let x = i, r = 0;
    for (let j = 0; j < levels; j++) { r = (r << 1) | (x & 1); x >>= 1; }
    rev[i] = r;
  }
  const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos(TWO_PI * i / n); sin[i] = Math.sin(TWO_PI * i / n); }
  return function fft(re, im) {
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1, step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let j = i, k = 0; j < i + half; j++, k += step) {
          const l = j + half;
          const tre = re[l] * cos[k] + im[l] * sin[k];
          const tim = -re[l] * sin[k] + im[l] * cos[k];
          re[l] = re[j] - tre; im[l] = im[j] - tim;
          re[j] += tre; im[j] += tim;
        }
      }
    }
  };
}

// ---------- helpers ----------
const mean = (a) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i]; return a.length ? s / a.length : 0; };
const std = (a) => { const m = mean(a); let s = 0; for (let i = 0; i < a.length; i++) s += (a[i] - m) ** 2; return Math.sqrt(s / Math.max(1, a.length)); };
function zscore(a) { const m = mean(a), s = std(a) || 1; return Float32Array.from(a, (v) => (v - m) / s); }
function zvec(v) { const m = mean(v), s = std(v); return v.map((x) => (s > 1e-9 ? (x - m) / s : 0)); }
function argmax(a) { let b = 0; for (let i = 1; i < a.length; i++) if (a[i] > a[b]) b = i; return b; }

// Subtract a moving average (removes slow loudness changes), then half-wave rectify.
function localNormalize(x, win) {
  const n = x.length, out = new Float32Array(n), cs = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) cs[i + 1] = cs[i] + x[i];
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - win), b = Math.min(n, i + win + 1);
    out[i] = Math.max(0, x[i] - (cs[b] - cs[a]) / (b - a));
  }
  return out;
}

function decimate(samples, sr) {
  // Bring the signal to ~22 kHz; plenty for rhythm and chroma, and twice as fast.
  let factor = 1;
  while (sr / (factor * 2) >= 20000) factor *= 2;
  if (factor === 1) return { x: samples, sr };
  const n = Math.floor(samples.length / factor), x = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = 0; j < factor; j++) s += samples[i * factor + j];
    x[i] = s / factor;
  }
  return { x, sr: sr / factor };
}

// ---------- 1. features ----------
export function extractFeatures(samples, sampleRate, onProgress) {
  const { x, sr } = decimate(samples, sampleRate);
  const N = 2048;
  const hop = Math.round(sr / 100); // 100 frames per second
  const fps = sr / hop;
  const nFrames = Math.floor(x.length / hop);
  const fft = makeFFT(N);
  const win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(TWO_PI * i / N);
  const nb = N / 2 + 1, binHz = sr / N;
  const kOf = (hz) => Math.min(nb - 1, Math.round(hz / binHz));
  const kLow0 = kOf(30), kLow1 = kOf(180), kMid1 = kOf(2000), kHigh1 = kOf(9000);

  // chroma mapping for 80 Hz .. 2.5 kHz
  const pc = new Int8Array(nb).fill(-1);
  for (let k = kOf(80); k <= kOf(2500); k++) {
    const midi = 69 + 12 * Math.log2((k * binHz) / 440);
    pc[k] = ((Math.round(midi) % 12) + 12) % 12;
  }

  const low = new Float32Array(nFrames), mid = new Float32Array(nFrames), high = new Float32Array(nFrames);
  const lowEnergy = new Float32Array(nFrames);
  const rms = new Float32Array(nFrames);
  const chroma = new Float32Array(nFrames * 12);
  const re = new Float64Array(N), im = new Float64Array(N);
  let prev = new Float32Array(nb), cur = new Float32Array(nb);

  for (let t = 0; t < nFrames; t++) {
    const start = t * hop - N / 2;
    let e = 0;
    for (let i = 0; i < N; i++) {
      const s = start + i;
      const v = s >= 0 && s < x.length ? x[s] : 0;
      re[i] = v * win[i]; im[i] = 0; e += v * v;
    }
    rms[t] = Math.sqrt(e / N);
    fft(re, im);
    let fl = 0, fm = 0, fh = 0, le = 0;
    for (let k = 1; k < nb; k++) {
      const mag = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
      const L = Math.log1p(mag * 10);
      cur[k] = L;
      const d = L - prev[k];
      if (d > 0) {
        if (k >= kLow0 && k < kLow1) fl += d;
        else if (k >= kLow1 && k < kMid1) fm += d;
        else if (k >= kMid1 && k < kHigh1) fh += d;
      }
      if (k >= kLow0 && k < kLow1) le += L;
      const p = pc[k];
      if (p >= 0) chroma[t * 12 + p] += mag;
    }
    low[t] = fl / (kLow1 - kLow0);
    mid[t] = fm / (kMid1 - kLow1);
    high[t] = fh / (kHigh1 - kMid1);
    lowEnergy[t] = le / (kLow1 - kLow0);
    const tmp = prev; prev = cur; cur = tmp;
    if (onProgress && (t & 1023) === 0) onProgress(t / nFrames);
  }
  // first frame flux is meaningless
  low[0] = mid[0] = high[0] = 0;
  return { fps, nFrames, low, mid, high, lowEnergy, rms, chroma, duration: x.length / sr };
}

// ---------- 2. tempo ----------
export function estimateTempo(onset, fps, { minBpm = 90, maxBpm = 180, centerBpm = 128, octaveWidth = 0.35 } = {}) {
  const n = onset.length;
  const minLag = Math.floor((60 * fps) / maxBpm), maxLag = Math.ceil((60 * fps) / minBpm);
  const o = zscore(onset);
  const ac = new Float64Array(4 * maxLag + 2);
  for (let lag = 1; lag < ac.length; lag++) {
    let s = 0;
    for (let i = lag; i < n; i++) s += o[i] * o[i - lag];
    ac[lag] = s / (n - lag);
  }
  // Each candidate beat period also gets credit for its bar (x4) and half-bar (x2) periodicity.
  let best = -Infinity, bestLag = minLag;
  const scores = [];
  for (let lag = minLag; lag <= maxLag; lag++) {
    const bpm = (60 * fps) / lag;
    const prior = Math.exp(-0.5 * (Math.log2(bpm / centerBpm) / octaveWidth) ** 2);
    const s = (ac[lag] + 0.5 * ac[2 * lag] + 0.25 * ac[4 * lag]) * prior;
    scores.push(s);
    if (s > best) { best = s; bestLag = lag; }
  }
  // parabolic refinement on the raw ac
  const a = ac[bestLag - 1], b = ac[bestLag], c = ac[bestLag + 1];
  const den = a - 2 * b + c;
  const delta = den !== 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den)) : 0;
  const period = bestLag + delta;
  return { period, bpm: (60 * fps) / period };
}

// ---------- 3. beats ----------
export function trackBeats(onset, period, tightness = 120) {
  const n = onset.length;
  const o = zscore(onset);
  const score = new Float64Array(n), back = new Int32Array(n).fill(-1);
  const lo = Math.round(period * 0.5), hi = Math.round(period * 2);
  for (let t = 0; t < n; t++) {
    let best = -Infinity, bp = -1;
    for (let p = t - hi; p <= t - lo; p++) {
      if (p < 0) continue;
      const r = Math.log((t - p) / period);
      const v = score[p] - tightness * r * r;
      if (v > best) { best = v; bp = p; }
    }
    score[t] = o[t] + (bp >= 0 ? Math.max(0, best) : 0);
    back[t] = bp >= 0 && best > 0 ? bp : -1;
  }
  // start from best score in the last period
  let t = n - 1, bestEnd = -Infinity;
  for (let i = Math.max(0, n - Math.round(period)); i < n; i++) if (score[i] > bestEnd) { bestEnd = score[i]; t = i; }
  const beats = [];
  while (t >= 0) { beats.push(t); t = back[t]; }
  beats.reverse();
  return beats;
}

// If the tempo is steady, replace the tracked beats with an exact grid fitted to them.
// Returns beat times in seconds.
function fitGrid(beatFrames, onset, fps, duration) {
  const m = beatFrames.length;
  if (m < 16) return { times: beatFrames.map((f) => f / fps), steady: false, jitterMs: NaN };
  // robust linear fit (beat index -> frame), two passes dropping outliers
  let keep = beatFrames.map((_, i) => i);
  let slope = 0, icpt = 0;
  for (let pass = 0; pass < 3; pass++) {
    const xs = keep, ys = keep.map((i) => beatFrames[i]);
    const mx = mean(xs), my = mean(ys);
    let sxy = 0, sxx = 0;
    for (let k = 0; k < xs.length; k++) { sxy += (xs[k] - mx) * (ys[k] - my); sxx += (xs[k] - mx) ** 2; }
    slope = sxy / sxx; icpt = my - slope * mx;
    const res = beatFrames.map((f, i) => Math.abs(f - (icpt + slope * i)));
    const thr = Math.max(2, 2.5 * mean(keep.map((i) => res[i])));
    keep = beatFrames.map((_, i) => i).filter((i) => res[i] < thr);
  }
  const residuals = beatFrames.map((f, i) => f - (icpt + slope * i));
  const inliers = residuals.filter((r) => Math.abs(r) < 3).length / m;
  // Beat index can skip (DP may drop/insert a beat) which breaks the linear model; detect via inliers.
  const jitterMs = (std(residuals) / fps) * 1000;
  const steady = inliers > 0.9 && jitterMs < 25;
  if (!steady) return { times: beatFrames.map((f) => f / fps), steady: false, jitterMs };

  // fine-tune grid phase/period by maximizing onset energy on the grid (sub-frame)
  const o = zscore(onset);
  const sample = (f) => { const i = Math.floor(f), a = f - i; return i >= 0 && i + 1 < o.length ? o[i] * (1 - a) + o[i + 1] * a : 0; };
  let best = -Infinity, bp = slope, bo = icpt;
  for (let dp = -0.02; dp <= 0.02001; dp += 0.002) {
    for (let d0 = -2; d0 <= 2.001; d0 += 0.25) {
      const p = slope + dp, o0 = icpt + d0;
      let s = 0;
      for (let i = 0; i < m; i++) s += sample(o0 + p * i);
      if (s > best) { best = s; bp = p; bo = o0; }
    }
  }
  // extend grid to cover the whole song
  const times = [];
  let k0 = Math.ceil(-bo / bp);
  for (let k = k0; ; k++) {
    const f = bo + bp * k;
    if (f / fps > duration) break;
    if (f >= 0) times.push(f / fps);
  }
  return { times, steady: true, jitterMs, period: bp };
}

// ---------- 4/5. bar + phrase phase ----------
function frameWindowMax(sig, f, r) {
  let m = 0;
  for (let i = Math.max(0, f - r); i <= Math.min(sig.length - 1, f + r); i++) if (sig[i] > m) m = sig[i];
  return m;
}

function beatChroma(feat, beatFrames) {
  const out = [];
  for (let i = 0; i < beatFrames.length; i++) {
    const a = beatFrames[i], b = i + 1 < beatFrames.length ? beatFrames[i + 1] : Math.min(feat.nFrames, a + 50);
    const c = new Float64Array(12);
    for (let t = a; t < b; t++) for (let k = 0; k < 12; k++) c[k] += feat.chroma[t * 12 + k];
    let nrm = 0; for (let k = 0; k < 12; k++) nrm += c[k] * c[k];
    nrm = Math.sqrt(nrm) || 1;
    for (let k = 0; k < 12; k++) c[k] /= nrm;
    out.push(c);
  }
  return out;
}
function avgVec(vs) { const c = new Float64Array(12); for (const v of vs) for (let k = 0; k < 12; k++) c[k] += v[k]; let n = 0; for (let k = 0; k < 12; k++) n += c[k] * c[k]; n = Math.sqrt(n) || 1; for (let k = 0; k < 12; k++) c[k] /= n; return c; }
function cosDist(a, b) { let s = 0; for (let k = 0; k < 12; k++) s += a[k] * b[k]; return 1 - s; }

// Harmonic change at beat i: compare chroma of the w beats before vs the w beats after.
function harmonicChange(bc, w) {
  const n = bc.length, h = new Float64Array(n);
  for (let i = w; i + w <= n; i++) h[i] = cosDist(avgVec(bc.slice(i - w, i)), avgVec(bc.slice(i, i + w)));
  return h;
}


// Local linear smoothing of tracked beats: removes the +-1 frame quantization jitter
// but follows real tempo changes. Returns beat times in seconds.
function smoothBeats(beatFrames, fps, half = 8) {
  const m = beatFrames.length, out = [];
  for (let i = 0; i < m; i++) {
    const a = Math.max(0, i - half), b = Math.min(m - 1, i + half);
    let idx = []; for (let k = a; k <= b; k++) idx.push(k);
    let slope = 0, icpt = 0;
    for (let pass = 0; pass < 2; pass++) {
      const mx = mean(idx), my = mean(idx.map((k) => beatFrames[k]));
      let sxy = 0, sxx = 0;
      for (const k of idx) { sxy += (k - mx) * (beatFrames[k] - my); sxx += (k - mx) ** 2; }
      slope = sxx ? sxy / sxx : 0; icpt = my - slope * mx;
      const kept = idx.filter((k) => Math.abs(beatFrames[k] - (icpt + slope * k)) < 2.5);
      if (kept.length < 4 || !kept.includes(i)) break;
      idx = kept;
    }
    const pred = icpt + slope * i;
    // where the local fit is poor (breaks, fermatas) keep the tracked beat
    out.push((Math.abs(pred - beatFrames[i]) < 3 ? pred : beatFrames[i]) / fps);
  }
  return out;
}

// Bar templates learned from the sample songs, aligned on the chord changes (beat 1..4):
//  bass/kick onsets: strong on 1 and 4, weakest on 2.
//  mid/high (bongo, guira, guitar) onsets: strongest on 3, weak on 2 and 4.
const BASS_TEMPLATE = [0.6, -1.6, 0.0, 0.9];
const MIDHIGH_TEMPLATE = [0.2, -0.6, 1.2, -0.8];

function energyChange(vals, w) {
  const n = vals.length, out = new Float64Array(n);
  for (let i = w; i + w <= n; i++) {
    let a = 0, b = 0;
    for (let k = i - w; k < i; k++) a += vals[k];
    for (let k = i; k < i + w; k++) b += vals[k];
    out[i] = Math.abs(b - a) / w;
  }
  return out;
}
// keep only local maxima that stand out (for structural boundaries)
function peaksOnly(v, r) {
  const out = new Float64Array(v.length);
  for (let i = 0; i < v.length; i++) {
    let isMax = true;
    for (let k = Math.max(0, i - r); k <= Math.min(v.length - 1, i + r); k++) if (v[k] > v[i]) { isMax = false; break; }
    out[i] = isMax ? Math.max(0, v[i]) : 0;
  }
  return out;
}

// Viterbi over the 8 counts: every beat advances the count by one. Jumping elsewhere costs
// phraseCost[i] for a 4-beat shift (an extra half phrase; only cheap at section boundaries)
// and `slipCost` for any other shift (a beat inserted/dropped, e.g. at a break or fermata).
function viterbi8(emis, phraseCost, slipCost) {
  const n = emis.length;
  let V = emis[0].slice();
  const back = [];
  for (let i = 1; i < n; i++) {
    const nv = new Array(8), bk = new Int8Array(8);
    for (let c = 0; c < 8; c++) {
      let best = -Infinity, bp = 0;
      for (let p = 0; p < 8; p++) {
        const shift = (c - p - 1 + 16) % 8;
        const v = V[p] - (shift === 0 ? 0 : shift === 4 ? phraseCost[i] : slipCost);
        if (v > best) { best = v; bp = p; }
      }
      nv[c] = best + emis[i][c]; bk[c] = bp;
    }
    back.push(bk); V = nv;
  }
  const path = new Array(n);
  path[n - 1] = argmax(V);
  for (let i = n - 1; i > 0; i--) path[i - 1] = back[i - 1][path[i]];
  return path;
}

// Phrase templates over the 8 counts (antisymmetric: evidence for "this is 1" vs "this is 5"),
// checked against songs counted by a dancer:
//  - harmonic / structural change is larger on 1 than on 5;
//  - guitar/bongo/guira (mid/high) accents: weaker on 1, stronger on 3-4 than on 7-8;
//  - bass: stronger on 3-4 than on 7-8.
const PHRASE_ONE = [1, 0, 0, 0, -1, 0, 0, 0];
const PHRASE_MH = [-1, 0, 1, 1, 1, 0, -1, -1];
const PHRASE_BASS = [0, 0, 1, 1, 0, 0, -1, -1];
// Weight of each cue. These are the defaults; corrections made by the user can train them
// (see learning.js), and the learned weights are passed in via opts.weights.
export const DEFAULT_WEIGHTS = { h2: 1.0, h4: 0.6, bass: 0.35, mh: 0.25, ph_harm: 0.25, ph_nov: 0.25, ph_mh: 1.0, ph_bass: 0.5, start: 2 };
export const WEIGHT_KEYS = Object.keys(DEFAULT_WEIGHTS);

// Evidence of each cue that beat i is count c+1 (one value per weight key, before weighting).
function cueTerms(cues, i, c, out) {
  const { h2, h4, h8, novelty, bassHit, mhHit, firstActive } = cues;
  const q = c % 4, one = q === 0 ? 1 : -1 / 3;
  out[0] = h2[i] * one;                              // h2: chords change on 1 (2-beat windows)
  out[1] = h4[i] * one;                              // h4: chords change on 1 (bar windows)
  out[2] = bassHit[i] * BASS_TEMPLATE[q];            // bass
  out[3] = mhHit[i] * MIDHIGH_TEMPLATE[q];           // mh
  out[4] = (h4[i] + h8[i]) * PHRASE_ONE[c];          // ph_harm: bigger change on 1 than on 5
  out[5] = novelty[i] * PHRASE_ONE[c];               // ph_nov: sections start on 1
  out[6] = mhHit[i] * PHRASE_MH[c] * 0.5;            // ph_mh
  out[7] = bassHit[i] * PHRASE_BASS[c] * 0.5;        // ph_bass
  out[8] = i === firstActive ? PHRASE_ONE[c] : 0;    // start: the music starts on 1
  return out;
}

function weightVector(weights) {
  const w = { ...DEFAULT_WEIGHTS, ...(weights || {}) };
  return WEIGHT_KEYS.map((k) => (Number.isFinite(w[k]) ? w[k] : DEFAULT_WEIGHTS[k]));
}

// Emission[i][c]: evidence that beat i is count c+1. Shared by file analysis and live mode.
export function buildEmissions(cues, weights) {
  const w = weightVector(weights), t = new Array(WEIGHT_KEYS.length);
  return cues.h2.map((_, i) => {
    const e = new Array(8).fill(0);
    if (!cues.active[i]) return e;
    for (let c = 0; c < 8; c++) {
      cueTerms(cues, i, c, t);
      let s = 0;
      for (let k = 0; k < w.length; k++) s += w[k] * t[k];
      e[c] = s;
    }
    return e;
  });
}

// phi[k][s]: total evidence of cue k for the alignment "path shifted by s counts",
// normalized per song. Small (9 x 8) summary of a song that is enough to learn weights from.
export function phaseFeatures(cues, path) {
  const K = WEIGHT_KEYS.length, phi = WEIGHT_KEYS.map(() => new Array(8).fill(0)), t = new Array(K);
  let n = 0;
  for (let i = 0; i < path.length; i++) {
    if (!cues.active[i]) continue;
    n++;
    for (let s = 0; s < 8; s++) {
      cueTerms(cues, i, (path[i] + s) % 8, t);
      for (let k = 0; k < K; k++) phi[k][s] += t[k];
    }
  }
  const norm = Math.sqrt(Math.max(1, n));
  return phi.map((row) => row.map((v) => +(v / norm).toFixed(4)));
}

// opts.live: the buffer is a slice of a song (microphone), so its start is not the song start.
export function analyze(samples, sampleRate, onProgress = () => {}, opts = {}) {
  const feat = extractFeatures(samples, sampleRate, (p) => onProgress(0.75 * p));
  const { fps } = feat;
  const lowN = zscore(feat.low), midN = zscore(feat.mid), highN = zscore(feat.high);
  const onsetRaw = new Float32Array(feat.nFrames);
  for (let t = 0; t < feat.nFrames; t++) onsetRaw[t] = lowN[t] + midN[t] + highN[t];
  const onset = localNormalize(onsetRaw, Math.round(fps * 0.25));
  onProgress(0.8);

  const tempo = estimateTempo(onset, fps);
  const dpBeats = trackBeats(onset, tempo.period);
  const grid = fitGrid(dpBeats, onset, fps, feat.duration);
  const times = grid.steady ? grid.times : smoothBeats(dpBeats, fps);
  const beatFrames = times.map((s) => Math.round(s * fps));
  const ibis = times.slice(1).map((t, i) => t - times[i]).sort((a, b) => a - b);
  const bpm = grid.steady ? (60 * fps) / grid.period : 60 / ibis[ibis.length >> 1];
  onProgress(0.85);

  // silence detection (intro / ending / stops)
  const rmsDb = beatFrames.map((f) => 20 * Math.log10(frameWindowMax(feat.rms, f, 5) + 1e-9));
  const loud = Math.max(...rmsDb);
  const active = rmsDb.map((d) => d > loud - 30);

  // per-beat cues
  const r = 4; // +-40 ms
  const bassHit = zvec(beatFrames.map((f) => frameWindowMax(feat.low, f, r)));
  const mhHit = zvec(beatFrames.map((f) => frameWindowMax(feat.mid, f, r) + frameWindowMax(feat.high, f, r)));
  const bc = beatChroma(feat, beatFrames);
  const h2 = zvec(Array.from(harmonicChange(bc, 2)));
  const h4 = zvec(Array.from(harmonicChange(bc, 4)));
  // structural novelty (section boundaries): big harmonic or loudness changes over 2 bars
  const h8 = zvec(Array.from(harmonicChange(bc, 8)));
  const e8 = zvec(Array.from(energyChange(rmsDb, 8)));
  const hi8 = zvec(Array.from(energyChange(beatFrames.map((f, i) => frameWindowMax(feat.high, f, 2)), 8)));
  const novelty = peaksOnly(h8.map((v, i) => v + e8[i] + 0.5 * hi8[i]), 3);
  const firstActive = opts.live ? -1000 : Math.max(0, rmsDb.findIndex((d) => d > loud - 20));
  onProgress(0.9);

  const cues = { h2, h4, h8, novelty, bassHit, mhHit, active, firstActive };
  const emis = buildEmissions(cues, opts.weights);
  // A half-phrase jump (count 4 -> 1) is only plausible at a clear section boundary,
  // or inside the intro (intros often have an odd length / pickup before the song "settles").
  const phraseCost = novelty.map((v, i) => (i < firstActive + 32 ? 8 : v > 3 ? 15 : 60));
  const path = viterbi8(emis, phraseCost, 25);
  const counts = path.map((c) => c + 1);

  // confidence: how much better the chosen alignment explains the song than the alternatives
  const scoreShift = (shift) => { let s = 0; for (let i = 0; i < emis.length; i++) s += emis[i][(path[i] + shift) % 8]; return s; };
  const base = scoreShift(0);
  const altBar = Math.max(scoreShift(1), scoreShift(2), scoreShift(3), scoreShift(5), scoreShift(6), scoreShift(7));
  const altPhrase = scoreShift(4);
  const nActive = Math.max(1, active.filter(Boolean).length);
  const barMargin = (base - altBar) / Math.sqrt(nActive);
  const phraseMargin = (base - altPhrase) / Math.sqrt(nActive);
  const toConf = (m, k) => 1 / (1 + Math.exp(-k * m));
  const switchAt = []; for (let i = 1; i < path.length; i++) if (path[i] !== (path[i - 1] + 1) % 8) switchAt.push(+(times[i]).toFixed(1) + "s:" + ((path[i] - path[i - 1] - 1 + 16) % 8)); const switches = switchAt.length;
  onProgress(1);

  // single-cue votes (debug): which bar phase each cue alone would choose
  const vote = (vals, tmpl) => {
    const sc = [0, 1, 2, 3].map((p) => { let s = 0; for (let i = 0; i < vals.length; i++) if (active[i]) s += vals[i] * tmpl[(i - p + 4000) % 4]; return s; });
    return argmax(sc);
  };
  const ones = [1, -1 / 3, -1 / 3, -1 / 3];

  return {
    bpm,
    duration: feat.duration,
    steadyTempo: grid.steady,
    beats: times,
    counts,
    confidence: { bar: toConf(barMargin, 1), phrase: toConf(phraseMargin, 1.5) },
    phi: phaseFeatures(cues, path),
    debug: {
      rawBpm: tempo.bpm, jitterMs: grid.jitterMs, switches, switchAt, barMargin, phraseMargin, firstActive,
      votes: { harm: vote(h2, ones), bass: vote(bassHit, BASS_TEMPLATE), mh: vote(mhHit, MIDHIGH_TEMPLATE) },
      firstOneIndex: counts.indexOf(1),
      cues: { h2, h4, h8, e8, hi8, novelty, bassHit, mhHit, active, rmsDb }, emis, path,
    },
  };
}
