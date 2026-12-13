// 24 kHz mono. Estimate each speaker's spectrum from the solo material
// immediately outside a detected overlap. No persistent speaker profiles.
const N = 2048, HOP = N / 2;
const window = Float64Array.from({ length: N }, (_, i) => Math.sin(Math.PI * (i + 0.5) / N));
const cos = Float64Array.from({ length: HOP }, (_, i) => Math.cos(2 * Math.PI * i / N));
const sin = Float64Array.from({ length: HOP }, (_, i) => Math.sin(2 * Math.PI * i / N));

function fft(re: Float64Array, im: Float64Array, inverse = false) {
  for (let i = 1, j = 0; i < N; i++) {
    let bit = HOP;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (j > i) {
      const r = re[i], s = im[i];
      re[i] = re[j]; im[i] = im[j]; re[j] = r; im[j] = s;
    }
  }
  for (let half = 1; half < N; half *= 2) {
    const step = HOP / half;
    for (let start = 0; start < N; start += 2 * half) {
      for (let a = start, k = 0; a < start + half; a++, k += step) {
        const b = a + half, c = cos[k], s = inverse ? sin[k] : -sin[k];
        const x = c * re[b] - s * im[b], y = s * re[b] + c * im[b];
        re[b] = re[a] - x; im[b] = im[a] - y;
        re[a] += x; im[a] += y;
      }
    }
  }
}

// Find a harmonic series by measuring the periodicity of the magnitude
// spectrum. Lag limits correspond to 75–320 Hz at the capture sample rate.
function period(magnitude: Float64Array, low = 75, high = 320) {
  let best = 0, lag = 0, total = 0;
  const limit = N / 8;
  for (let k = 4; k < limit; k++) total += magnitude[k];
  for (let d = low; d <= high; d += 2) {
    let score = 0;
    for (let k = 4; k < limit; k++) {
      const phase = (k * d) % N;
      score += magnitude[k] * (phase < HOP ? cos[phase] : -cos[phase - HOP]);
    }
    if (score > best) { lag = d; best = score; }
  }
  return best > 0.08 * total ? lag : 0;
}

function harmonic(bin: number, lag: number) {
  const cycles = bin * lag / N;
  const error = (cycles - Math.round(cycles)) * N / lag;
  return 0.08 + 1 / (1 + error * error);
}

export function unmix(pcm: Int16Array, start: number, end: number) {
  if (start < N || pcm.length - end < N || end <= start) return;
  const re = new Float64Array(N), im = new Float64Array(N);
  function analyze(offset: number) {
    for (let i = 0; i < N; i++) re[i] = pcm[offset + i] * window[i];
    im.fill(0);
    fft(re, im);
  }
  function profile(from: number, to: number) {
    const power = new Float64Array(HOP + 1);
    let total = 0;
    for (let offset = from; offset + N <= to; offset += HOP) {
      analyze(offset);
      for (let k = 0; k <= HOP; k++) {
        const p = re[k] * re[k] + im[k] * im[k];
        power[k] += p; total += p;
      }
    }
    if (!total) return;
    for (let k = 0; k <= HOP; k++) power[k] = Math.sqrt(power[k] / total);
    return power;
  }
  const a = profile(Math.max(0, start - 7200), start);
  const b = profile(end, Math.min(pcm.length, end + 7200));
  if (!a || !b) return;
  const pa = period(a), pb = period(b);
  // Close or unvoiced references give no reliable basis for assigning harmonics.
  if (!pa || !pb || Math.max(pa, pb) < 1.3 * Math.min(pa, pb)) return;
  const magnitude = new Float64Array(N / 8);
  const size = end - start;
  const signal = new Float64Array(size);
  // Sine analysis/synthesis windows sum to unity in squared overlap-add.
  for (let offset = -HOP; offset < size; offset += HOP) {
    analyze(start + offset);
    const t = Math.min(1, Math.max(0, (offset + HOP) / size));
    for (let k = 0; k < magnitude.length; k++) magnitude[k] = Math.sqrt(re[k] ** 2 + im[k] ** 2);
    const lagA = period(magnitude, Math.round(pa * 0.82), Math.round(pa * 1.18));
    const lagB = period(magnitude, Math.round(pb * 0.82), Math.round(pb * 1.18));
    for (let k = 0; k < N; k++) {
      const bin = Math.min(k, N - k);
      const pitched = lagA && lagB && lagA !== lagB && bin < magnitude.length;
      const left = Math.sqrt(a[bin] + 0.0001) * (1.1 - t) * (pitched ? harmonic(bin, lagA) : 1);
      const right = Math.sqrt(b[bin] + 0.0001) * (0.1 + t) * (pitched ? harmonic(bin, lagB) : 1);
      const gain = left / (left + right);
      re[k] *= gain; im[k] *= gain;
    }
    fft(re, im, true);
    for (let i = Math.max(0, -offset); i < Math.min(N, size - offset); i++) {
      signal[offset + i] += re[i] * window[i] / N;
    }
  }
  const left = new Int16Array(size), right = new Int16Array(size);
  for (let i = 0; i < size; i++) {
    const sample = pcm[start + i];
    // Bound both estimates before rounding so their exact sum is the input.
    left[i] = Math.max(-32768, sample - 32767, Math.min(32767, sample + 32768, Math.round(signal[i])));
    right[i] = sample - left[i];
  }
  return { left, right };
}
