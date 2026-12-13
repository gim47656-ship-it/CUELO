import { loadSpeaker, loadOverlap } from "./models.mjs";
let extractor, overlap;
const vectors = new Map();
function similarity(a, b) {
  let dot = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; aa += a[i] * a[i]; bb += b[i] * b[i]; }
  return aa && bb ? dot / Math.sqrt(aa * bb) : 0;
}
// Compare anonymous speech on either side of a pause, without retaining a voice profile.
function changeAt(pcm, endMs, startMs) {
  const frame = 320; // 20 ms at 16 kHz, finer than the 100 ms capture packets
  const first = Math.max(0, pcm.length - Math.round((endMs - startMs) * 16));
  const second = 16000;
  // One complete second on each side. A 300 ms search band covers the
  // analysis cadence while leaving time to cut inside the 1.5 s audio hold.
  // Scan in conversation order so a pause after the new speaker's first
  // syllable cannot hide the actual handoff at the start of that syllable.
  let lastSpeech;
  for (let i = Math.max(first + second - frame, pcm.length - 2 * second); i <= pcm.length - second; i += frame) {
    let energy = 0;
    for (let j = i; j < i + frame; j++) energy += pcm[j] * pcm[j];
    if (energy / frame < 0.000144) continue;
    const previousEnd = lastSpeech;
    lastSpeech = i + frame;
    const age = pcm.length - i;
    if (previousEnd === undefined || i - previousEnd < 4 * frame || age >= second + 4800) continue;
    const before = extractor.extract(pcm.subarray(previousEnd - second, previousEnd), second);
    const after = extractor.extract(pcm.subarray(i, i + second), second);
    if (similarity(before, after) >= 0.4) continue;
    // Veto a cut if the opening of this turn matches the returning voice.
    if (previousEnd - first > second) {
      const earlier = pcm.subarray(first, first + second);
      if (earlier.some(value => Math.abs(value) >= 0.012) &&
          similarity(extractor.extract(earlier, second), after) >= 0.7) continue;
    }
    return endMs - age / 16;
  }
}
function enroll(side, samples) {
  if (!extractor || samples.length < 16000) return false;
  const next = extractor.extract(samples.subarray(0, 48000), 16000);
  const old = vectors.get(side);
  if (old) { for (let i = 0; i < next.length; i++) next[i] = (old[i] + next[i]) / 2; }
  vectors.set(side, next);
  return true;
}
let running = false;
self.onmessage = async ({ data }) => {
  if (data.type === "init") {
    let speakerLoading = true;
    void loadSpeaker((loaded, total) => { if (speakerLoading) postMessage({ type: "progress", percent: Math.min(99, Math.round(100 * loaded / total)) }); })
      .then((value) => { speakerLoading = false; extractor = value; postMessage({ type: "speaker-ready" }); })
      .catch(() => { speakerLoading = false; postMessage({ type: "speaker-failed" }); });
    void loadOverlap().then((value) => { overlap = value; postMessage({ type: "overlap-ready" }); })
      .catch(() => postMessage({ type: "overlap-failed" }));
  } else if (data.type === "reset") {
    vectors.clear();
  } else if (data.type === "remove") {
    vectors.delete(data.side);
  } else if (data.type === "enroll") {
    try { postMessage({ type: "enrolled", side: data.side, ok: enroll(data.side, data.samples) }); }
    catch { postMessage({ type: "enrolled", side: data.side, ok: false }); }
  } else if (data.type === "analyze" && !running) {
    running = true;
    const start = performance.now();
    try {
      const samples = data.samples.subarray(-24000);
      let boundary;
      const matches = [];
      let speakerMs = 0, overlapMs = 0, overlapFrames = 0, speechFrames = 0;
      let recentEnergy = 0;
      for (let i = Math.max(0, samples.length - 6400); i < samples.length; i++) recentEnergy += samples[i] * samples[i];
      if (extractor && samples.length >= 16000 && recentEnergy / 6400 >= 0.000144) {
        const at = performance.now();
        if (vectors.size) {
          const embedding = extractor.extract(samples.subarray(samples.length - 16000), 16000);
          for (const [side, vector] of vectors) matches.push({ side, score: similarity(embedding, vector) });
        } else if (data.anonymousStart !== undefined) {
          boundary = changeAt(data.samples, data.endMs, data.anonymousStart);
        }
        speakerMs = performance.now() - at;
      }
      if (overlap && samples.length >= 16000) {
        const at = performance.now();
        const { session, ort } = overlap;
        const outputs = await session.run({ [session.inputNames[0]]: new ort.Tensor("float32", samples, [1, 1, samples.length]) });
        const value = outputs[session.outputNames[0]], scores = value.data, classes = value.dims.at(-1);
        for (let offset = 0; offset < scores.length; offset += classes) {
          let best = 0;
          for (let i = 1; i < classes; i++) if (scores[offset + i] > scores[offset + best]) best = i;
          if (best !== 0) speechFrames++;
          if (best >= 4) overlapFrames++;
        }
        overlapMs = performance.now() - at;
      }
      postMessage({ type: "analysis", endMs: data.endMs, epoch: data.epoch, boundary, matches, overlapFrames, speechFrames, speakerMs, overlapMs, ms: performance.now() - start });
    } catch { postMessage({ type: "analysis-error" }); }
    finally { running = false; }
  }
};
