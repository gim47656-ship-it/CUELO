// Collect input as mono PCM16 at the context's sample rate and send fixed-size chunks.
// `{ muted }` substitutes silence while the Codex call's echo guard blocks the mic.
class InterpreterDraftCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.size = options.processorOptions.chunkSamples;
    this.chunk = new Int16Array(this.size);
    this.filled = 0;
    this.muted = false;
    this.port.onmessage = (event) => {
      if (event.data && typeof event.data.muted === "boolean") this.muted = event.data.muted;
      if (typeof event.data?.epoch === "number") {
        this.filled = 0;
        this.port.postMessage(event.data.epoch);
      }
    };
  }

  process(inputs) {
    const input = inputs[0] && inputs[0][0];
    // Without input (the track ended) the frame counts as silence, so the chunk clock keeps running.
    const frames = input ? input.length : 128;
    const mic = this.muted ? null : input;
    for (let i = 0; i < frames; i += 1) {
      const sample = Math.max(-1, Math.min(1, mic?.[i] ?? 0));
      this.chunk[this.filled] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
      this.filled += 1;
      if (this.filled === this.size) {
        this.port.postMessage(this.chunk.buffer, [this.chunk.buffer]);
        this.chunk = new Int16Array(this.size);
        this.filled = 0;
      }
    }
    return true;
  }
}

registerProcessor("interpreter-draft-capture", InterpreterDraftCapture);
