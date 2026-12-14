# Bachata Counter

Plays a bachata song and flashes the dance count (1–8) on every beat. Taps on 4 and 8 are marked.
It can also **listen with the microphone** and count live to music playing in the room.

Live site: https://aendu.github.io/bachata-counter/

```bash
cd new-version
node server.mjs      # then open http://localhost:8787
```

No dependencies. Locally, the example songs come from `../sample files bachata` (not published). You can also open or drop any audio file.

## Live mode (microphone)

An AudioWorklet (`js/mic-worklet.js`) streams microphone audio to `js/live-worker.js`. About once a second, the worker re-analyzes the last 30 s with the same analysis. The page extrapolates the beat grid forward, so the numbers flash on the beat rather than after it. A count change only takes effect once two analyses in a row agree. The first count shows after about 7 s. Use the *Sync offset* slider to compensate for speaker or Bluetooth delay. The microphone needs HTTPS or localhost.

## How it works (`js/analysis.js`, runs in a Web Worker)

1. **Features**: STFT at 100 frames/s; onset strength in low (bass/kick), mid and high (güira) bands; chroma.
2. **Tempo**: autocorrelation of the onset envelope, weighted towards typical bachata tempi (about 128 BPM).
3. **Beats**: dynamic-programming beat tracker. Steady songs are snapped to an exact grid; songs whose tempo changes are smoothed locally.
4. **The 1**: a Viterbi pass over the 8 counts combines several cues:
   - chords change on 1 (strongest cue);
   - bass/kick pattern: strong on 1 and 4, weakest on 2;
   - mid/high pattern: strongest on 3;
   - section changes and the start of the music fall on the 1 of the 8-count, not the 5.
   It may change phase mid-song, for example after a break or an extra half phrase.

## Correcting the count (and learning from it)

If the count is off, tap the big number on a 1 (or press **This is the 1** or key `1`). You can also shift by one beat (`←`/`→`) or swap 1 and 5 (`↑`), and press **Count is right ✓** to confirm a correct count. Corrections are saved per song in the browser.

Every corrected or confirmed song also becomes a training example (`js/learning.js`). The app re-weights the 1-vs-5 cues so that your songs come out right, and uses those weights for every new song, both files and live. The learning is deliberately conservative. Only the 1-vs-5 weights are learned, since the bar-level cues are reliable and a one-beat correction is usually a mistimed tap. Each weight stays within a band around its default. A single song moves the weights only a little; several consistent songs move them more. Learning is stored in the browser, per device. *Forget what it learned* resets it.

## Test harness

Run the analysis on decoded PCM in Node. See `analyze(samples, sampleRate)`: it is a pure function.
