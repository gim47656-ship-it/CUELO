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
// Compare two one-second views per side, shifted by 100 ms. A change
// must persist across all four cross-comparisons, not just one syllable.
function contextChange(input) {
  const pcm = input.subarray(-35200);
  function voice(start) {
    const clip = pcm.subarray(start, start + 16000);
    let power = 0;
    for (let i = 0; i < clip.length; i++) power += clip[i] * clip[i];
    if (power / clip.length >= 0.000144) return extractor.extract(clip, 16000);
  }
  const first = voice(0), last = voice(19200);
  if (!first || !last || similarity(first, last) >= 0.13) return false;
  const before = voice(1600), after = voice(17600);
  if (!before || !after || similarity(first, before) < 0.8 || similarity(after, last) < 0.8 ||
      similarity(first, after) >= 0.13 || similarity(before, last) >= 0.13 || similarity(before, after) >= 0.13) return false;
  // A change in pronunciation can make one speaker look like two. Veto
  // the cut if the later voice already matches an earlier part of the turn.
  if (input.length === 48000) {
    const earlier = input.subarray(0, 16000);
    if (earlier.some(v => Math.abs(v) >= 0.012) && similarity(extractor.extract(earlier, 16000), last) >= 0.3) return false;
  }
  return true;
}
// Pyannote powerset labels are local to one window: 1/2/3 are solos,
// 4/5/6 are the pairs 1+2, 1+3, 2+3. Never compare IDs across windows.
function overlapHandoff(labels, pcm, endMs, startMs, spanMs) {
  const frameMs = spanMs / labels.length;
  const solo = 10; // roughly 170 ms on either side
  for (let i = solo; i < labels.length - solo; i++) {
    const pair = labels[i];
    if (pair < 4 || labels[i - 1] >= 4) continue;
    let end = i + 1;
    while (labels[end] === pair) end++;
    if (end - i < 3 || (end - i) * frameMs > 650 || end + solo > labels.length) continue;
    const left = labels[i - 1], right = labels[end];
    const absent = 7 - pair;
    if (!left || !right || right >= 4 || left === absent || right === absent) continue;
    if (!labels.subarray(end, end + solo).every(v => v === right)) continue;
    const onset = labels.subarray(i - solo, i);
    if (!onset.every(v => v === left)) {
      // A pause can leave only a short solo onset before both speakers
      // talk. Require a longer pair and a distinct, stable incoming voice.
      if (left === right || end - i < 6 || !onset.subarray(-3).every(v => v === left) ||
          !onset.every(v => v === 0 || v === left)) continue;
    }
    const age = Math.round(spanMs - (i + end) * frameMs / 2);
    if (age < 600 || age > 1300 || endMs - age < startMs + 600) continue;
    const region = { midpoint: endMs - age, duration: Math.round((end - i) * frameMs) };
    if (left !== right) return region;
    // A brief interjection can return to the same voice. Require independent
    // acoustic evidence before splitting when the local labels agree.
    const cut = pcm.length - age * 16;
    if (age < 1000 || cut < 16000 || endMs - age < startMs + 1000) continue;
    const before = pcm.subarray(cut - 16000, cut);
    const after = pcm.subarray(cut, cut + 16000);
    if (before.some(v => Math.abs(v) >= 0.012) && after.some(v => Math.abs(v) >= 0.012) &&
        similarity(extractor.extract(before, 16000), extractor.extract(after, 16000)) < 0.4) return region;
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
      let boundary, handoff;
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
        // More context helps the model distinguish the two solo stretches.
        // Keep the warning on the recent 1.5 s, even with the longer input.
        const anonymous = data.anonymousStart !== undefined && extractor && !vectors.size;
        const input = anonymous ? data.samples.subarray(-48000) : samples;
        const outputs = await session.run({ [session.inputNames[0]]: new ort.Tensor("float32", input, [1, 1, input.length]) });
        const value = outputs[session.outputNames[0]], scores = value.data, classes = value.dims.at(-1);
        const labels = anonymous && classes === 7 && input.length >= 24000 ? new Uint8Array(scores.length / classes) : undefined;
        const recentStart = scores.length - Math.round(scores.length / classes * samples.length / input.length) * classes;
        for (let offset = 0; offset < scores.length; offset += classes) {
          let best = 0;
          for (let i = 1; i < classes; i++) if (scores[offset + i] > scores[offset + best]) best = i;
          if (labels) labels[offset / classes] = best;
          if (offset < recentStart) continue;
          if (best !== 0) speechFrames++;
          if (best >= 4) overlapFrames++;
        }
        if (labels && overlapFrames >= 3) {
          try { handoff = overlapHandoff(labels, data.samples, data.endMs, data.anonymousStart, input.length / 16); }
          catch { /* Optional speaker comparison must not suppress an overlap warning. */ }
        }
        overlapMs = performance.now() - at;
        // Only infer a boundary, never invent an overlap or a speaker side.
        if (labels && !handoff && boundary === undefined && overlapFrames < 3 &&
            input.length >= 35200 && data.endMs - data.anonymousStart >= 2400) {
          const contextStart = performance.now();
          try { if (contextChange(input)) boundary = data.endMs - 1100; }
          catch { /* Keep the existing analysis if a context embedding fails. */ }
          speakerMs += performance.now() - contextStart;
        }
      }
      postMessage({ type: "analysis", endMs: data.endMs, epoch: data.epoch, boundary, handoff: handoff?.midpoint,
        handoffDurationMs: handoff?.duration, matches, overlapFrames, speechFrames, speakerMs, overlapMs, ms: performance.now() - start });
    } catch { postMessage({ type: "analysis-error" }); }
    finally { running = false; }
  }
};
