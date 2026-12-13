import { neuralMask } from "./neural-mask";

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
  const size = end - start;
  const usePitch = pa > 0 && pb > 0 && Math.max(pa, pb) >= 1.3 * Math.min(pa, pb);
  // For similar pitches use the two 85 ms margins around the detected
  // overlap. Distant syllables are poor predictors of the sounds at the cut.
  function bandsOfFrame(bands: Float64Array, reference = false) {
    bands.fill(0);
    let total = 0;
    for (let k = 1; k < HOP; k++) {
      const power = re[k] ** 2 + im[k] ** 2;
      bands[k - 1] += power;
      bands[k] += power;
      bands[k + 1] += power;
      total += power;
    }
    if (!total || (reference && total < (N * 32768 * 0.012) ** 2 / 4)) return 0;
    let peak = 0;
    for (let k = 0; k <= HOP; k++) {
      peak = Math.max(peak, bands[k]);
      bands[k] = Math.sqrt(bands[k] / (3 * total));
    }
    return peak / total;
  }
  function spectrum(offset: number, interior = false) {
    analyze(offset);
    const bands = new Float64Array(HOP + 1);
    const peak = bandsOfFrame(bands, true);
    if (!peak || (!interior && peak < 0.15)) return;
    return bands;
  }
  let neural: { first: Float64Array; early: Float64Array; late: Float64Array; last: Float64Array; current: Float64Array } | undefined;
  if (!usePitch) {
    // Require two interior frames beyond the two margins. AudioTurns
    // clamps the span to 650 ms and leaves 100 ms outside either edge.
    // At any of these bounds the margin may contain the mixture itself.
    if (size < 4 * N || size >= 650 * 24 || start <= 100 * 24 || pcm.length - end <= 100 * 24) return;
    const first = spectrum(start), last = spectrum(end - N);
    if (!first || !last) return;
    let similarity = 0;
    for (let k = 0; k <= HOP; k++) similarity += first[k] * last[k];
    if (similarity >= 0.8) {
      // Similar voices need evidence in both directions: energy in the
      // mixture must move from the first spectrum towards the last.
      if (similarity > 0.99) return;
      const early = spectrum(start + N, true), late = spectrum(end - 2 * N, true);
      if (!early || !late) return;
      let leaving = 0, arriving = 0;
      for (let k = 0; k <= HOP; k++) {
        const contrast = first[k] - last[k];
        leaving += early[k] * contrast;
        arriving -= late[k] * contrast;
      }
      // One strong edge can compensate for a weaker one, but neither
      // direction may fall below the noise floor.
      const weaker = Math.min(leaving, arriving);
      if (weaker < 0.035 || (weaker < 0.35 * (1 - similarity) && leaving + arriving < 1 - similarity)) return;
      neural = { first, early, late, last, current: new Float64Array(HOP + 1) };
    }
    // Compress the contrast to limit damage when partials are shared.
    for (let k = 0; k <= HOP; k++) {
      a[k] = (first[k] * (neural ? neural.early[k] : first[k]) + 0.00001) ** 0.15;
      b[k] = (last[k] * (neural ? neural.late[k] : last[k]) + 0.00001) ** 0.15;
    }
  } else {
    for (let k = 0; k <= HOP; k++) {
      a[k] = Math.sqrt(a[k] + 0.0001);
      b[k] = Math.sqrt(b[k] + 0.0001);
    }
  }
  const magnitude = usePitch ? new Float64Array(N / 8) : undefined;
  const signal = new Float64Array(size);
  // Sine analysis/synthesis windows sum to unity in squared overlap-add.
  for (let offset = -HOP; offset < size; offset += HOP) {
    analyze(start + offset);
    const t = Math.min(1, Math.max(0, (offset + HOP) / size));
    let lagA = 0, lagB = 0;
    if (magnitude) {
      for (let k = 0; k < magnitude.length; k++) magnitude[k] = Math.sqrt(re[k] ** 2 + im[k] ** 2);
      lagA = period(magnitude, Math.round(pa * 0.82), Math.round(pa * 1.18));
      lagB = period(magnitude, Math.round(pb * 0.82), Math.round(pb * 1.18));
    }
    if (neural) bandsOfFrame(neural.current);
    const weightA = usePitch ? 1.1 - t : 1.65 - t;
    const weightB = usePitch ? 0.1 + t : 0.65 + t;
    // Real PCM has conjugate symmetry: each frequency pair shares a mask.
    for (let k = 0; k <= HOP; k++) {
      const pitched = lagA && lagB && lagA !== lagB && k < N / 8;
      const left = a[k] * weightA * (pitched ? harmonic(k, lagA) : 1);
      const right = b[k] * weightB * (pitched ? harmonic(k, lagB) : 1);
      let gain = left / (left + right);
      if (neural) {
        // Keep part of the spectral estimate for abrupt onsets.
        const estimate = neuralMask(1 - 2 * t, neural.first[k], neural.early[k], neural.late[k], neural.last[k], neural.current[k]);
        gain = 0.65 * estimate + 0.35 * gain;
      }
      re[k] *= gain; im[k] *= gain;
      if (k > 0 && k < HOP) {
        re[N - k] *= gain;
        im[N - k] *= gain;
      }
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
