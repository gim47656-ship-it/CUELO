import { loadSeparation } from "./models.mjs";

// Fixed 900 ms centered on a confirmed handoff. The two output channels
// have arbitrary ordering and scale, so neither can be sent to ASR as-is.
const T = 14400;
async function separate({ ort, session }, pcm, half) {
  const input = new Float32Array(T);
  for (let i = 0; i < T; i++) {
    const p = i * 1.5;
    input[i] = (pcm[Math.floor(p)] + pcm[Math.ceil(p)]) / 65536;
  }
  const { sources } = await session.run({ mixture: new ort.Tensor("float32", input, [1, T]) });
  if (sources.dims.join() !== `1,2,${T}`) return;
  const y = sources.data;
  // Fit both gains jointly to the original mixture by least squares.
  let aa = 0, ab = 0, bb = 0, ax = 0, bx = 0, xx = 0;
  for (let i = 0; i < T; i++) {
    const a = y[i], b = y[T + i], x = input[i];
    aa += a * a; ab += a * b; bb += b * b;
    ax += a * x; bx += b * x; xx += x * x;
  }
  const det = aa * bb - ab * ab;
  if (!(det > 0.1 * aa * bb)) return;
  const ca = (ax * bb - bx * ab) / det, cb = (bx * aa - ax * ab) / det;
  if (!(ca * ax + cb * bx > 0.95 * xx)) return;
  function dominant(start, end) {
    let a = 0, b = 0;
    for (let i = start; i < end; i++) {
      a += (ca * y[i]) ** 2;
      b += (cb * y[T + i]) ** 2;
    }
    if (a + b < (end - start) * 0.012 ** 2) return 0;
    return a > 3 * b ? 1 : b > 3 * a ? -1 : 0;
  }
  const margin = Math.floor((10800 - half) / 1.5);
  const order = dominant(0, margin);
  if (!order || dominant(T - margin, T) !== -order) return;
  // Resample only the difference. Splitting the residual equally keeps the
  // full-band input, including detail lost in the 16 kHz model window.
  const left = new Int16Array(2 * half);
  for (let i = 0; i < left.length; i++) {
    const p = 10800 - half + i, k = Math.floor(p / 1.5), f = p / 1.5 - k;
    const d = (ca * y[k] - cb * y[T + k]) * (1 - f) + (ca * y[k + 1] - cb * y[T + k + 1]) * f;
    const x = pcm[p], sample = Math.round(x / 2 + order * d * 16384);
    left[i] = Math.max(-32768, x - 32767, Math.min(32767, x + 32768, sample));
  }
  return left;
}

loadSeparation().then(model => {
  self.onmessage = async ({ data }) => {
    try {
      const left = await separate(model, data.pcm, data.half);
      postMessage({ left }, left ? [left.buffer] : []);
    } catch { postMessage({ failed: true }); }
  };
  postMessage({ ready: true });
}).catch(() => postMessage({ failed: true }));
