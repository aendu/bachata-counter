// Learns how to tell the 1 from the 5 from the user's corrections.
// Each label is { phi, shift }: phi from analyze() (evidence per cue for the detected path
// shifted by 0..7 counts) and the user's correction `shift` (displayed count = detected - shift).
// The true alignment is therefore the detected path shifted by -shift.
//
// Only the phrase-level weights (1 vs 5) are learned. The bar-level cues (which beat is the 1
// of the bar) agreed on every sample song; a correction by a single beat is far more often a
// mistimed tap than a sign that the cues are wrong, and learning from it would hurt other songs.
import { DEFAULT_WEIGHTS, WEIGHT_KEYS } from './analysis.js';

export const LEARNED_KEYS = ['ph_harm', 'ph_nov', 'ph_mh', 'ph_bass', 'start'];
const mod = (a, n) => ((a % n) + n) % n;

export function trainWeights(labels, { margin = 1, lambda = 0.6, iterations = 400, rate = 0.02, base = DEFAULT_WEIGHTS } = {}) {
  const w0 = WEIGHT_KEYS.map((k) => base[k]);
  const w = w0.slice();
  const learn = WEIGHT_KEYS.map((k) => LEARNED_KEYS.includes(k));
  const K = w.length;
  for (let it = 0; it < iterations && labels.length; it++) {
    const grad = w.map((v, k) => 2 * lambda * (v - w0[k]));
    for (const { phi, shift } of labels) {
      // true alignment vs the same alignment with 1 and 5 swapped
      const t0 = mod(-shift, 8), t4 = mod(4 - shift, 8);
      let d = 0;
      for (let k = 0; k < K; k++) d += w[k] * (phi[k][t0] - phi[k][t4]);
      if (d < margin) for (let k = 0; k < K; k++) grad[k] -= phi[k][t0] - phi[k][t4]; // summed: more songs = more say
    }
    // weights stay within a band around the default: one accidental tap can't switch a cue off
    for (let k = 0; k < K; k++) {
      if (!learn[k]) continue;
      const lo = w0[k] > 0 ? w0[k] * 0.4 : 0, hi = w0[k] > 0 ? w0[k] * 3 : 1;
      w[k] = Math.min(hi, Math.max(lo, w[k] - rate * grad[k]));
    }
  }
  return { weights: Object.fromEntries(WEIGHT_KEYS.map((k, i) => [k, +w[i].toFixed(4)])) };
}
