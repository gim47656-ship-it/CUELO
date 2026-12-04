"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { GeminiDirection, type GeminiContent, type GeminiSpeaker, type GeminiTurn } from "@/lib/interpreter-gemini/direction";
import { GEMINI_INPUT_RATE, GEMINI_LIVE_SOCKET, GEMINI_OUTPUT_RATE, geminiLanguage, geminiSetup, isGeminiToken } from "@/lib/interpreter-gemini/protocol";
import type { LiveState } from "@/lib/live-types";
import type { TranslatorLanguage } from "@/lib/translator-languages";

type Failure = "auth" | "upstream" | "mic-denied" | "mic-unavailable" | "pair";
type Pair = { mine: TranslatorLanguage; theirs: TranslatorLanguage };
interface Options {
  playVoice: boolean;
  onTurn(turn: GeminiTurn, side: GeminiSpeaker, connection: string, clockBase: number, pair: Pair): void;
}

const CHUNK_SAMPLES = GEMINI_INPUT_RATE / 10;
const SPEECH_RMS = 0.005 * 32_768;
const CONNECT_TIMEOUT_MS = 15_000;
const MAX_SOCKET_BUFFER = 128 * 1024;
const subscribeCapabilities = () => () => {};
const hasAudio = () => typeof WebSocket === "function" && typeof AudioContext === "function"
  && typeof AudioWorkletNode === "function" && !!navigator.mediaDevices?.getUserMedia;

export function openGeminiCall(pair: Pair, options: () => Options, ready: () => void, ended: (reason: Failure) => void) {
  const abort = new AbortController();
  const sockets: WebSocket[] = [];
  const playback = new Map<AudioBufferSourceNode, { index: number; end: number }>();
  const connection = `fast-gemini-${crypto.randomUUID()}`;
  const clockBase = Date.now() - performance.now();
  let context: AudioContext | undefined;
  let stream: MediaStream | undefined;
  let capture: AudioWorkletNode | undefined;
  let mic: MediaStreamAudioSourceNode | undefined;
  let closed = false;
  let started = false;
  let playbackEnd = 0;
  let speaker: GeminiSpeaker = "me";
  let epoch = 0;
  let captureEpoch = 0;
  let nextTurnId = 0;

  const cancel = (index?: number) => {
    playbackEnd = 0;
    for (const [node, entry] of playback) {
      if (index !== undefined && entry.index !== index) {
        playbackEnd = Math.max(playbackEnd, entry.end);
        continue;
      }
      playback.delete(node);
      node.onended = null;
      node.stop();
      node.disconnect();
    }
  };

  const play = (pcm: Int16Array, index: number) => {
    if (!options().playVoice || context?.state !== "running") return;
    const buffer = context.createBuffer(1, pcm.length, GEMINI_OUTPUT_RATE);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = pcm[i] / 32_768;
    const node = context.createBufferSource();
    node.buffer = buffer;
    node.connect(context.destination);
    node.onended = () => { playback.delete(node); node.disconnect(); };
    const start = Math.max(playbackEnd, context.currentTime);
    playbackEnd = start + buffer.duration;
    playback.set(node, { index, end: playbackEnd });
    node.start(start);
  };

  const directions = (["them", "me"] as const).map((side, index) => new GeminiDirection(
    () => ++nextTurnId,
    (turn) => {
      // Turns also publish from the direction's idle timer; a throwing consumer there must end the call.
      try { options().onTurn(turn, side, connection, clockBase, pair); } catch (error) {
        if (closed) throw error;
        fail("upstream");
      }
    },
    (pcm) => play(pcm, index),
  ));

  const audioPacket = (data: string) => JSON.stringify({ realtimeInput: { audio: { data, mimeType: `audio/pcm;rate=${GEMINI_INPUT_RATE}` } } });
  // An acknowledged Translate socket closes after a few seconds without input.
  // Idle and not-yet-armed sockets get zero PCM only; never captured audio.
  const silence = audioPacket(btoa("\0".repeat(CHUNK_SAMPLES * 2)));
  const keepalives: ReturnType<typeof setInterval>[] = [];
  const stopKeepalives = () => { for (const id of keepalives.splice(0)) clearInterval(id); };
  const chunkMs = CHUNK_SAMPLES / GEMINI_INPUT_RATE * 1000;
  // Several chunks of slack so worklet jitter never splices silence into live speech.
  const keepaliveGapMs = chunkMs * 3;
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
              socket.send(silence);
              lastSent[index] = performance.now();
            }, chunkMs));
            resolve();
          } else if (reply.serverContent) {
            if (reply.serverContent.interrupted) cancel(index);
            directions[index].receive(reply.serverContent, options().playVoice, performance.now());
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
      // Native echo cancellation leaves the next speaker audible during the previous translation.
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
      mic = audio.createMediaStreamSource(stream);
      capture = new AudioWorkletNode(audio, "interpreter-draft-capture", {
        numberOfInputs: 1, numberOfOutputs: 0, processorOptions: { chunkSamples: CHUNK_SAMPLES },
      });
      // A crashed capture processor never recovers; keepalives must not hide it.
      capture.onprocessorerror = () => fail("mic-unavailable");
      // Drain chunks posted while the sockets connect (otherwise they burst into the sockets at arm time),
      // but keep epoch acks so a speaker chosen before arming is honoured.
      capture.port.onmessage = (event: MessageEvent<ArrayBuffer | number>) => { if (typeof event.data === "number") captureEpoch = event.data; };
    } catch (error) {
      fail(error instanceof DOMException && ["NotAllowedError", "SecurityError"].includes(error.name) ? "mic-denied" : "mic-unavailable");
      return;
    }
    try {
      timer = setTimeout(() => fail("upstream"), CONNECT_TIMEOUT_MS);
      await connect();
      if (closed) return;
      const node = capture;
      // Keepalive timers stay on: they cover pauses in worklet delivery (e.g. a suspended context).
      node.port.onmessage = (event: MessageEvent<ArrayBuffer | number>) => {
        if (typeof event.data === "number") {
          captureEpoch = event.data;
          return;
        }
        if (captureEpoch !== epoch) return;
        const index = speaker === "me" ? 1 : 0;
        if (sockets.some((socket) => socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > MAX_SOCKET_BUFFER)) {
          fail("upstream");
          return;
        }
        const samples = new Int16Array(event.data);
        let power = 0;
        for (const sample of samples) power += sample * sample;
        if (power > 0) directions[index].sentAudio(performance.now(), power >= samples.length * SPEECH_RMS ** 2);
        sockets[index].send(audioPacket(btoa(String.fromCharCode(...new Uint8Array(event.data)))));
        sockets[1 - index].send(silence);
        lastSent[0] = lastSent[1] = performance.now();
      };
      mic.connect(node);
      clearTimeout(timer);
      ready();
    } catch { fail("upstream"); }
  };

  return {
    start: () => { if (!started && !closed) { started = true; void init(); } },
    close,
    selectSpeaker: (side: GeminiSpeaker) => {
      if (closed || side === speaker) return;
      speaker = side;
      // Frame boundaries belong to the worklet. Drop queued old chunks until its reset ack.
      if (capture?.port.onmessage) capture.port.postMessage({ epoch: ++epoch });
    },
    clear: () => {
      for (const direction of directions) direction.clear();
      cancel();
    },
    mute: () => cancel(),
  };
}

export function useGeminiInterpreter(options: Options) {
  const latest = useRef(options);
  const current = useRef<ReturnType<typeof openGeminiCall> | null>(null);
  const [state, setState] = useState<LiveState>("idle");
  const [failure, setFailure] = useState<Failure | null>(null);
  const [speaker, setSpeaker] = useState<GeminiSpeaker>("me");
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
      setSpeaker("me");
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
  const selectSpeaker = useCallback((side: GeminiSpeaker) => {
    current.current?.selectSpeaker(side);
    setSpeaker(side);
  }, []);
  return { state, failure, detail: null, supported, start, stop, clear, speaker, selectSpeaker, reconnecting: false, ended: null, skipped: false, prepare: undefined };
}
