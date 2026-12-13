"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { GeminiDirection, type GeminiContent, type GeminiSpeaker, type GeminiTurn } from "@/lib/interpreter-gemini/direction";
import { GEMINI_INPUT_RATE, GEMINI_LIVE_SOCKET, GEMINI_OUTPUT_RATE, geminiLanguage, geminiSetup, isGeminiToken } from "@/lib/interpreter-gemini/protocol";
import type { LiveState } from "@/lib/live-types";
import { guessTranslatorLanguage, type TranslatorLanguage } from "@/lib/translator-languages";

type Failure = "auth" | "upstream" | "mic-denied" | "mic-unavailable" | "pair";
type Pair = { mine: TranslatorLanguage; theirs: TranslatorLanguage };
interface Options {
  playVoice: boolean;
  onTurn(turn: GeminiTurn, side: GeminiSpeaker, connection: string, clockBase: number, pair: Pair): void;
}

const CHUNK_SAMPLES = GEMINI_INPUT_RATE / 50; // 20 ms of live PCM
const KEEPALIVE_MS = 100;
const SPEECH_GAP_MS = 300;
const SOURCE_IDLE_MS = 3_000;
const MAX_PENDING_MESSAGES = 48;
const SPEECH_RMS = 0.005 * 32_768;
const CONNECT_TIMEOUT_MS = 15_000;
const MAX_SOCKET_BUFFER = 128 * 1024;
const subscribeCapabilities = () => () => {};
const hasAudio = () => typeof WebSocket === "function" && typeof AudioContext === "function"
  && typeof AudioWorkletNode === "function" && !!navigator.mediaDevices?.getUserMedia;

export function openGeminiCall(pair: Pair, options: () => Options, ready: () => void, ended: (reason: Failure) => void) {
  const abort = new AbortController();
  const sockets: WebSocket[] = [];
  const playback = new Map<AudioBufferSourceNode, { index: number; turnId: number; end: number }>();
  const connection = `fast-gemini-${crypto.randomUUID()}`;
  const clockBase = Date.now() - performance.now();
  let context: AudioContext | undefined;
  let stream: MediaStream | undefined;
  let capture: AudioWorkletNode | undefined;
  let mic: MediaStreamAudioSourceNode | undefined;
  let closed = false;
  let started = false;
  let playbackEnd = 0;
  let nextTurnId = 0;
  const echoes = new Map<number, { index: number; start: number; end: number; text: string }>();
  const echoText = (text: string) => text.normalize("NFKC").replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();

  const cancel = (index?: number, turnId?: number) => {
    playbackEnd = 0;
    for (const [node, entry] of playback) {
      if ((index !== undefined && entry.index !== index) || (turnId !== undefined && entry.turnId !== turnId)) {
        playbackEnd = Math.max(playbackEnd, entry.end);
        continue;
      }
      // A rejected turn may have been queued behind another from the same side.
      // Shorten only its own echo tail, and never count audio that did not start.
      const echo = echoes.get(entry.turnId);
      if (echo && context) {
        if (echo.start > context.currentTime) echoes.delete(entry.turnId);
        else echo.end = Math.min(echo.end, context.currentTime);
      }
      playback.delete(node);
      node.onended = null;
      node.stop();
      node.disconnect();
    }
  };

  const play = (pcm: Int16Array, index: number, turnId: number, output: string) => {
    if (closed || !options().playVoice || context?.state !== "running") return;
    const buffer = context.createBuffer(1, pcm.length, GEMINI_OUTPUT_RATE);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = pcm[i] / 32_768;
    const node = context.createBufferSource();
    node.buffer = buffer;
    node.connect(context.destination);
    if (capture) node.connect(capture, 0, 1);
    node.onended = () => { playback.delete(node); node.disconnect(); };
    const start = Math.max(playbackEnd, context.currentTime);
    playbackEnd = start + buffer.duration;
    const echo = echoes.get(turnId);
    if (echo) echo.end = playbackEnd;
    else {
      for (const [id, previous] of echoes) if (previous.end + 0.25 <= context.currentTime) echoes.delete(id);
      echoes.set(turnId, { index, start, end: playbackEnd, text: echoText(output) });
    }
    playback.set(node, { index, turnId, end: playbackEnd });
    node.start(start);
  };

  const directions: GeminiDirection[] = (["them", "me"] as const).map((side, index) => new GeminiDirection(
    geminiLanguage((side === "me" ? pair.mine : pair.theirs).code),
    (side === "me" ? pair.theirs : pair.mine).code,
    () => ++nextTurnId,
    (turn) => {
      const echo = echoes.get(turn.id);
      if (echo && turn.output) echo.text = echoText(turn.output);
      // Turns also publish from the direction's idle timer; a throwing consumer there must end the call.
      try { options().onTurn(turn, side, connection, clockBase, pair); } catch (error) {
        if (closed) throw error;
        fail("upstream");
      }
    },
    (pcm, id, output) => {
      // Idle finalization can release buffered audio outside the socket handler.
      try { play(pcm, index, id, output); } catch { fail("upstream"); }
    },
    () => directions[1 - index].seal(),
    (id) => cancel(index, id),
  ));

  // Output is not proof of a direction: Translate can emit same-language audio and text
  // despite echoTargetLanguage:false. Only deliver the stream opposite the recognized source.
  const targets = [geminiLanguage(pair.mine.code), geminiLanguage(pair.theirs.code)];
  const pending: { content: GeminiContent; at: number; voice: boolean; priorOnset?: number }[][] = [[], []];
  let onset: number | undefined;
  let lastSpeech: number | undefined;
  let chosen: number | undefined;
  let prior: number | undefined;
  let priorOnset: number | undefined;
  let retired: number | undefined;
  let choiceSpeech: number | undefined;
  let pendingTimer: ReturnType<typeof setTimeout> | undefined;
  const clearPending = () => {
    clearTimeout(pendingTimer);
    pendingTimer = undefined;
    pending[0].length = pending[1].length = 0;
  };
  const deliver = (index: number, content: GeminiContent, at: number, voice = options().playVoice,
    windowOnset?: number, confirmOnset = true) =>
    directions[index].receive(content, voice, at, windowOnset, confirmOnset);
  const flush = (index: number, voice = options().playVoice, outputOnly = false) => {
    const entries = pending[index];
    pending[index] = [];
    for (const { content, at, priorOnset, voice: audible } of entries) {
      deliver(index, outputOnly ? { ...content, inputTranscription: undefined } : content, at, voice && audible,
        outputOnly ? undefined : priorOnset);
    }
  };
  const settlePending = (voice: boolean) => {
    try {
      if (chosen === undefined && prior !== undefined) {
        flush(prior, voice);
        directions[prior].seal("idle");
      }
    } finally { clearPending(); }
  };
  const hold = (index: number, content: GeminiContent, at: number) => {
    pending[index].push({ content, at, voice: options().playVoice, priorOnset: index === prior ? priorOnset : undefined });
    if (pending[index].length > MAX_PENDING_MESSAGES) pending[index].shift();
    pendingTimer ??= setTimeout(() => {
      try { settlePending(options().playVoice); } catch { fail("upstream"); }
    }, SOURCE_IDLE_MS);
  };
  const resetSource = (now?: number, previous?: number) => {
    clearPending();
    chosen = retired = choiceSpeech = undefined;
    prior = previous;
    priorOnset = previous === undefined ? undefined : now;
    onset = now;
  };
  const choose = (next: number, at: number) => {
    const previous = chosen ?? prior;
    // Pending original text is ambiguous; any previously queued translation tail belongs
    // to the old turn, which has not received new audio for this acoustic window.
    if (prior !== undefined && prior !== next) flush(prior, options().playVoice, true);
    directions[1 - next].otherSpeaker();
    if (closed) return; // Publishing the previous speaker can end the call.
    prior = undefined;
    priorOnset = undefined;
    retired = previous !== next ? previous : undefined;
    chosen = next;
    choiceSpeech = lastSpeech;
    directions[next].sentAudio(at, true, true);
    flush(next);
    clearPending();
  };
  const route = (index: number, content: GeminiContent, at: number) => {
    if (onset === undefined) return;
    const transcript = content.inputTranscription;
    const text = transcript?.text?.trim();
    const inferred = text && !transcript?.languageCode
      ? guessTranslatorLanguage(text.normalize("NFC"), pair.mine, pair.theirs)?.code : undefined;
    const code = text ? transcript?.languageCode || inferred : undefined;
    const language = code ? geminiLanguage(code) : undefined;
    const source = language ? targets.indexOf(language) : -1;
    if (inferred) content = { ...content, inputTranscription: { ...transcript, languageCode: inferred } };

    if (source >= 0 && text && context && echoes.size) {
      const heard = echoText(text);
      if (heard.length >= 4) for (const echo of echoes.values()) {
        if (echo.index !== source || context.currentTime < echo.start ||
          context.currentTime >= echo.end + 0.25 || !echo.text.includes(heard)) continue;
        // The hardware/browser may let part of our playback through before the subtractor locks.
        // Do not treat a recognized copy of a playing phrase as the other person speaking.
        pending[1 - source].length = 0;
        return;
      }
    }
    const owner = source < 0 ? undefined : 1 - source;
    if (chosen === undefined) {
      if (prior !== undefined && owner === prior) {
        // A source-labelled delta from the previous turn can finish that turn, but
        // cannot claim an acoustic window whose first new speaker is still unknown.
        if (index === prior) {
          flush(prior);
          deliver(prior, content, at, undefined, /[\p{L}\p{N}]/u.test(text ?? "") ? priorOnset : undefined);
        }
        return;
      }
      if (index === prior && owner === undefined &&
        (content.turnComplete || (!transcript?.text && pending[index].length === 0))) {
        if (content.turnComplete) flush(index);
        // Play an early packet now, but do not date it in a window the other speaker may claim.
        deliver(index, content, at, undefined, priorOnset, false);
        return;
      }
      if (source !== index) hold(index, content, at);
      if (owner !== undefined) choose(owner, onset);
      return;
    }

    // Language evidence can split continuous speech without a silence gap. A retired
    // direction's trailing transcription cannot reverse the decision in the same window.
    if (owner !== undefined && owner !== chosen && owner !== retired &&
      lastSpeech !== undefined && lastSpeech !== choiceSpeech) {
      if (index === owner) hold(index, content, at);
      choose(owner, lastSpeech);
      return;
    }
    if (index === chosen) {
      if (source !== index) deliver(index, content, at);
    } else if (owner === index && text) {
      deliver(index, { inputTranscription: content.inputTranscription }, at, false);
    } else if (owner === undefined && index !== retired) {
      hold(index, content, at);
    }
  };

  const audioPacket = (data: string) => JSON.stringify({ realtimeInput: { audio: { data, mimeType: `audio/pcm;rate=${GEMINI_INPUT_RATE}` } } });
  // An acknowledged Translate socket closes after a few seconds without input.
  // Idle and not-yet-armed sockets get zero PCM until the microphone is connected.
  const silence = audioPacket(btoa("\0".repeat(CHUNK_SAMPLES * 2)));
  const keepalive = audioPacket(btoa("\0".repeat(GEMINI_INPUT_RATE * KEEPALIVE_MS / 1000 * 2)));
  const keepalives: ReturnType<typeof setInterval>[] = [];
  const stopKeepalives = () => { for (const id of keepalives.splice(0)) clearInterval(id); };
  // Keep the idle clock independent of mic framing so jitter never inserts silence.
  const keepaliveGapMs = KEEPALIVE_MS * 3;
  const lastSent = [-Infinity, -Infinity];

  const close = (publish = true) => {
    if (closed) return;
    closed = true;
    abort.abort();
    clearTimeout(timer);
    stopKeepalives();
    try {
      for (const socket of sockets) {
        socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
        if (socket.readyState < WebSocket.CLOSING) socket.close();
      }
      if (capture) capture.port.onmessage = null;
      mic?.disconnect();
      capture?.disconnect();
      stream?.getTracks().forEach((track) => track.stop());
      cancel();
      if (context && context.state !== "closed") void context.close().catch(() => {});
    } finally {
      // Publishing runs last so a throwing consumer cannot keep the mic or sockets alive,
      // and every direction is finished (its timers cancelled) even if one consumer throws.
      let error: unknown;
      try {
        if (publish) settlePending(false);
        else clearPending();
      } catch (thrown) { error = thrown; }
      for (const direction of directions) {
        try { direction.finish(publish); } catch (thrown) { error ??= thrown; }
      }
      if (error !== undefined) throw error;
    }
  };
  const fail = (reason: Failure) => {
    if (closed) return;
    try { close(); } finally { ended(reason); }
  };
  let timer: ReturnType<typeof setTimeout>;

  const connect = async () => {
    const response = await fetch("/api/live/gemini-translate-token", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mine: pair.mine.code, theirs: pair.theirs.code }), signal: abort.signal,
    });
    if (closed) return;
    if (!response.ok) { fail(response.status === 401 ? "auth" : "upstream"); return; }
    const body: unknown = await response.json();
    if (closed) return;
    const tokens = body && typeof body === "object" && "tokens" in body && Array.isArray(body.tokens) ? body.tokens : [];
    const plans = [pair.mine, pair.theirs].map(({ code }, index) => {
      const token: unknown = tokens[index];
      if (!isGeminiToken(token)) throw new Error("Incomplete live session");
      return { code, token };
    });
    await Promise.all(plans.map(({ code, token }, index) => new Promise<void>((resolve) => {
      const query = new URLSearchParams({ access_token: token });
      const socket = new WebSocket(`${GEMINI_LIVE_SOCKET}?${query}`);
      sockets.push(socket);
      abort.signal.addEventListener("abort", () => resolve(), { once: true });
      socket.binaryType = "arraybuffer";
      socket.onopen = () => socket.send(JSON.stringify({ setup: geminiSetup(code) }));
      socket.onerror = socket.onclose = () => fail("upstream");
      socket.onmessage = (event: MessageEvent<string | ArrayBuffer>) => {
        try {
          const raw = typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data);
          const reply = JSON.parse(raw) as { setupComplete?: object; serverContent?: GeminiContent; error?: unknown };
          if (reply.error) fail("upstream");
          else if ("setupComplete" in reply) {
            const ack = reply.setupComplete;
            if (!ack || typeof ack !== "object" || Array.isArray(ack)) { fail("upstream"); return; }
            // The quiet period starts at acknowledgement, so the first mic chunk always wins the race.
            lastSent[index] = performance.now();
            keepalives.push(setInterval(() => {
              if (socket.readyState !== WebSocket.OPEN || performance.now() - lastSent[index] < keepaliveGapMs) return;
              if (socket.bufferedAmount > MAX_SOCKET_BUFFER) { fail("upstream"); return; }
              socket.send(keepalive);
              lastSent[index] = performance.now();
            }, KEEPALIVE_MS));
            resolve();
          } else if (reply.serverContent) {
            if (reply.serverContent.interrupted) {
              cancel(index);
              directions[index].silence();
              pending[index].length = 0;
              if (index !== chosen && index !== prior) {
                // ASR can identify a new speaker, but the cancellation belongs to the old response.
                const { inputTranscription } = reply.serverContent;
                if (inputTranscription) route(index, { inputTranscription }, performance.now());
                return;
              }
            }
            route(index, reply.serverContent, performance.now());
          }
        } catch { fail("upstream"); }
      };
    })));
  };

  const init = async () => {
    if (geminiLanguage(pair.mine.code) === geminiLanguage(pair.theirs.code)) { fail("pair"); return; }
    try {
      context = new AudioContext({ sampleRate: GEMINI_INPUT_RATE });
      const audio = context;
      const resume = audio.resume();
      // A stop or timeout must also release a mic that arrives after the call was closed.
      // Native echo cancellation still helps when the user disables the playback guard (headphones).
      const permission = navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true } }).then((value) => {
        if (closed) value.getTracks().forEach((track) => track.stop());
        else {
          stream = value;
          const track = value.getAudioTracks()[0];
          if (!track || track.readyState !== "live") { fail("mic-unavailable"); return; }
          track.addEventListener("ended", () => fail("mic-unavailable"), { once: true });
          timer = setTimeout(() => fail("mic-unavailable"), CONNECT_TIMEOUT_MS);
        }
      });
      await Promise.all([resume, audio.audioWorklet.addModule("/interpreter-draft/capture.js"), permission]);
      clearTimeout(timer);
      if (closed || !stream) return;
    } catch (error) {
      fail(error instanceof DOMException && ["NotAllowedError", "SecurityError"].includes(error.name) ? "mic-denied" : "mic-unavailable");
      return;
    }
    try {
      timer = setTimeout(() => fail("upstream"), CONNECT_TIMEOUT_MS);
      await connect();
      if (closed) return;
      // Construct only after both acks. Until then there is no MessagePort that can queue
      // disconnected worklet frames for delivery in a burst when the handler starts.
      const audio = context!;
      const node = capture = new AudioWorkletNode(audio, "interpreter-draft-capture", {
        numberOfInputs: 2, numberOfOutputs: 0,
        processorOptions: { chunkSamples: CHUNK_SAMPLES, cancelPlayback: true },
      });
      node.onprocessorerror = () => fail("mic-unavailable");
      mic = audio.createMediaStreamSource(stream);
      // Keepalive timers stay on: they cover pauses in worklet delivery (e.g. a suspended context).
      node.port.onmessage = (event: MessageEvent<ArrayBuffer>) => {
        if (sockets.some((socket) => socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > MAX_SOCKET_BUFFER)) {
          fail("upstream");
          return;
        }
        const samples = new Int16Array(event.data);
        let power = 0;
        for (const sample of samples) power += sample * sample;
        const now = performance.now();
        if (power > 0) {
          const speaking = power >= samples.length * SPEECH_RMS ** 2;
          const quiet = lastSpeech === undefined ? Infinity : now - lastSpeech;
          if (onset === undefined) resetSource(now);
          else if (speaking && quiet >= SOURCE_IDLE_MS) {
            settlePending(options().playVoice);
            resetSource(now);
          } else if (speaking && quiet >= SPEECH_GAP_MS) {
            if (chosen !== undefined) resetSource(now, chosen);
            // Same-source packets can advance turns without claiming this routing window.
            else if (prior !== undefined) {
              if (directions[prior].hasSourceAt(priorOnset)) onset = now;
              priorOnset = now;
            }
          }
          if (speaking) lastSpeech = now;
          if (chosen !== undefined) directions[chosen].sentAudio(now, speaking);
        }
        let packet = silence;
        if (power > 0) {
          const bytes = new Uint8Array(event.data) as Uint8Array & { toBase64?: () => string };
          packet = audioPacket(bytes.toBase64?.() ?? btoa(String.fromCharCode(...bytes)));
        }
        for (const socket of sockets) socket.send(packet);
        lastSent[0] = lastSent[1] = now;
      };
      mic.connect(node);
      clearTimeout(timer);
      ready();
    } catch { fail("upstream"); }
  };

  return {
    start: () => { if (!started && !closed) { started = true; void init(); } },
    close,
    clear: () => {
      for (const direction of directions) direction.clear();
      cancel();
      resetSource();
      lastSpeech = undefined;
    },
    mute: () => {
      for (const entries of pending) for (const entry of entries) entry.voice = false;
      for (const direction of directions) direction.silence();
      cancel();
    },
  };
}

export function useGeminiInterpreter(options: Options) {
  const latest = useRef(options);
  const current = useRef<ReturnType<typeof openGeminiCall> | null>(null);
  const [state, setState] = useState<LiveState>("idle");
  const [failure, setFailure] = useState<Failure | null>(null);
  const supported = useSyncExternalStore(subscribeCapabilities, hasAudio, () => null);
  useLayoutEffect(() => {
    latest.current = options;
    if (!options.playVoice) current.current?.mute();
  }, [options]);
  useEffect(() => () => { current.current?.close(false); current.current = null; }, []);

  const stop = useCallback(() => {
    try { current.current?.close(); } finally {
      current.current = null;
      setState("idle");
      setFailure(null);
    }
  }, []);
  const start = useCallback((mine: TranslatorLanguage, theirs: TranslatorLanguage) => {
    // A throwing turn consumer while closing the old call must not cancel the new one.
    try { stop(); } finally {
      setState("connecting");
      const call = openGeminiCall({ mine, theirs }, () => latest.current, () => setState("live"), (reason) => {
        current.current = null;
        setFailure(reason);
        setState("error");
      });
      current.current = call;
      call.start();
    }
  }, [stop]);
  const clear = useCallback(() => current.current?.clear(), []);
  return { state, failure, detail: null, supported, start, stop, clear, reconnecting: false, ended: null, skipped: false, prepare: undefined };
}
