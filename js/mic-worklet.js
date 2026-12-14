// Collects microphone samples (mono, decimated to ~24 kHz) in chunks and sends them,
// stamped with the audio-context time of their first sample, to the live analysis worker.
class MicTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.factor = sampleRate >= 40000 ? 2 : 1;
    this.chunk = new Float32Array(Math.round(sampleRate / this.factor / 4)); // 250 ms
    this.fill = 0; this.chunkStart = 0; this.acc = 0; this.accN = 0; this.port2 = null;
    this.port.onmessage = (e) => { if (e.data && e.data.port) this.port2 = e.data.port; };
  }
  process(inputs) {
    const ch = inputs[0];
    if (!ch || !ch.length) return true;
    const n = ch[0].length;
    for (let i = 0; i < n; i++) {
      let v = 0;
      for (let c = 0; c < ch.length; c++) v += ch[c][i];
      this.acc += v / ch.length; this.accN++;
      if (this.accN === this.factor) {
        if (this.fill === 0) this.chunkStart = currentTime + i / sampleRate;
        this.chunk[this.fill++] = this.acc / this.factor;
        this.acc = 0; this.accN = 0;
        if (this.fill === this.chunk.length) {
          const out = this.chunk; this.chunk = new Float32Array(out.length); this.fill = 0;
          if (this.port2) this.port2.postMessage({ samples: out, start: this.chunkStart, sampleRate: sampleRate / this.factor }, [out.buffer]);
        }
      }
    }
    return true;
  }
}
registerProcessor('mic-tap', MicTap);
