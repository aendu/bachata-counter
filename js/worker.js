import { analyze } from './analysis.js';

self.onmessage = (e) => {
  const { id, samples, sampleRate, weights } = e.data;
  try {
    const result = analyze(samples, sampleRate, (p) => self.postMessage({ id, progress: p }), { weights });
    delete result.debug; // large per-beat arrays, only used by the test harness
    self.postMessage({ id, result });
  } catch (err) {
    self.postMessage({ id, error: String(err && err.message ? err.message : err) });
  }
};
