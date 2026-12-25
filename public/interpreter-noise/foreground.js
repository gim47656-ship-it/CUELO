// Two microphones: keep the common signal at unity. While it is present,
// bias the mono mix away from interference concentrated on one channel.
// Neither loudness alone nor a single off-centre voice identifies a speaker.
class InterpreterForeground extends AudioWorkletProcessor {
  constructor() {
    super();
    this.reset();
  }

  reset() {
    this.left = 0;
    this.right = 0;
    this.cross = 0;
    this.envelope = 0;
    this.bias = 0;
  }

  process(inputs, outputs) {
    const left = inputs[0][0], right = inputs[0][1];
    const out = outputs[0][0];
    if (!right) {
      if (left) out.set(left);
      else out.fill(0);
      this.reset();
      return true;
    }

    let ll = 0, rr = 0, lr = 0;
    for (let i = 0; i < out.length; i++) {
      ll += left[i] * left[i];
      rr += right[i] * right[i];
      lr += left[i] * right[i];
    }
    // A stereo device may zero-pad a missing input, or expose the same
    // signal with opposite polarity. Averaging halves or erases the voice.
    // Keep the live waveform and forget the previous channel balance.
    if (ll === 0 || rr === 0 || (ll === rr && lr === -ll)) {
      out.set(ll === 0 ? right : left);
      this.reset();
      return true;
    }
    // Smooth covariance over about 40 ms, without delaying the audio.
    const rate = out.length / (sampleRate * 0.04);
    this.left += rate * (ll - this.left);
    this.right += rate * (rr - this.right);
    this.cross += rate * (lr - this.cross);
    this.envelope += rate * (Math.sqrt(ll * rr) - this.envelope);
    const norm = Math.sqrt(this.left * this.right);
    const difference = this.left + this.right - 2 * this.cross;
    // Require correlated waveforms but different amplitude envelopes.
    // A single off-axis voice can have a delay between microphones, yet
    // both envelopes rise and fall together. Don't steer on the delay.
    const overlap = difference > 0 && norm > 0 && this.cross > 0
      ? (this.cross / norm) * 2 * Math.max(0, norm - this.envelope) / difference
      : 0;
    // Minimum-variance mix, softened by the evidence of overlap. Never
    // subtract either channel: the smaller weight stays at least 1/8.
    const bias = difference > 0 ? Math.max(-0.75, Math.min(0.75, overlap * (this.right - this.left) / difference)) : 0;
    const step = (bias - this.bias) / out.length;
    for (let i = 0; i < out.length; i++) {
      this.bias += step;
      out[i] = (left[i] + right[i] + this.bias * (left[i] - right[i])) * 0.5;
    }
    this.bias = bias;
    return true;
  }
}

registerProcessor("interpreter-foreground", InterpreterForeground);
