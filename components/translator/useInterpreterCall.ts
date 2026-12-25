"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { failureFromOffer, isLiveState, waitForIceGathering, type LiveFailure } from "@/hooks/useLiveVoice";
import type { LiveState, LiveTranscriptRole } from "@/lib/live-types";
import type { InterpreterProfile } from "@/lib/translator-context";
import type { TranslatorLanguage } from "@/lib/translator-languages";
import { createNoiseSuppressor, type NoiseSuppressor } from "@/lib/interpreter-noise-suppressor";
import { EchoGate, REMOTE_SPEECH_RMS, rms } from "@/lib/interpreter-echo-gate";
import type { HistoryLine } from "./transcript-log";

/**
 * 통역 통화의 브라우저 쪽. `hooks/useLiveVoice.ts`와 같은 방식으로 마이크·WebRTC 피어는 화면이,
 * Codex 자격·사이드밴드는 서버가 든다. 다른 점은 세션이 없고(`/api/live/interpret`에 두 언어와
 * 통역 맥락만 보낸다), 목소리는 늘 Codex 원격 음성 트랙이며, 전사를 끝내는 말로 읽지 않는다는 것이다.
 *
 * 통역 중에 통화가 끝나면(Codex는 말이 없는 통화를 약 30초 뒤 끊는다, 서버 이벤트 스트림이 끊김,
 * 망이 바뀌어 WebRTC가 실패) 마이크를 놓지 않고 새 통화를 연다. 새 통화에는 그때까지의 대화를
 * 넘겨 앞 맥락을 잇는다. 말 없이 다시 연결만 이어지면 멈추고 `ended: "idle"`을 알린다.
 */

export interface InterpreterTranscript {
  role: LiveTranscriptRole;
  text: string;
  final: boolean;
}

export interface InterpreterCallOptions {
  onTranscript: (transcript: InterpreterTranscript) => void;
  /** The lines heard and interpreted so far, in spoken order; read each time a call opens. */
  getHistory: () => HistoryLine[];
  /** A started call was replaced by a reconnect: new transcripts belong to a new call. */
  onReconnect: () => void;
  /**
   * Block the microphone while the interpreted voice plays and briefly after it, so a phone
   * speaker is not heard and interpreted again (`lib/interpreter-echo-gate.ts`). Read on every
   * check, so turning it on or off applies to the call in progress.
   */
  muteMicWhilePlaying?: boolean;
  /**
   * Play the interpreted voice through the speaker. Off, the interpretation is read as text only:
   * nothing reaches the speaker, so the echo guard has nothing to guard and the microphone stays
   * open, hearing words spoken over an interpretation too. Applies to the call in progress.
   */
  playVoice?: boolean;
  /**
   * Send the microphone through RNNoise (`lib/interpreter-noise-suppressor.ts`). Read live: switching
   * mid-call swaps the sender's track without renegotiation. When the denoiser cannot start or dies,
   * the raw microphone stays on the call.
   */
  suppressNoise?: boolean;
}

export interface InterpreterCallController {
  state: LiveState;
  failure: LiveFailure | null;
  detail: string | null;
  /** `null` until the browser check ran (server render and first paint). */
  supported: boolean | null;
  /** A started call dropped and a new one is opening with the microphone kept. */
  reconnecting: boolean;
  /** Why the last started call stopped on its own: `idle` after reconnects with no speech. */
  ended: "idle" | null;
  /**
   * Open a call for this pair and profile ahead of Start, without the microphone: the peer
   * sends no audio track until `start`. Idempotent for the pair and profile; a failure stays
   * silent and `start` then connects from scratch. The state stays `idle`.
   */
  prepare: (mine: TranslatorLanguage, theirs: TranslatorLanguage, profile: InterpreterProfile) => void;
  /** Start interpreting, reusing a prepared call when it matches. Call it inside the click. */
  start: (mine: TranslatorLanguage, theirs: TranslatorLanguage, profile: InterpreterProfile) => void;
  stop: () => void;
}

interface CallTarget {
  mine: TranslatorLanguage;
  theirs: TranslatorLanguage;
  profile: InterpreterProfile;
}

const hangUp = (callId: string) => {
  void fetch(`/api/live/call/${encodeURIComponent(callId)}`, { method: "DELETE" }).catch(() => {
    // The call also expires server-side once no reader remains.
  });
};

/** How often the hook measures the interpreted voice to open or block the microphone. */
const ECHO_CHECK_MS = 50;

/**
 * Longest wait for the denoiser to start. The call hears nothing until a track is on the sender, so
 * a stalled asset request must not hold the microphone back: past this the raw microphone is used.
 */
const SUPPRESSOR_SETUP_TIMEOUT_MS = 3_000;

function microphoneConstraints(browserDenoise: boolean): MediaTrackConstraints {
  return {
    echoCancellation: true,
    noiseSuppression: browserDenoise,
    autoGainControl: true,
    // A preference only. Headsets and phones with a mono input must still connect.
    ...(!browserDenoise && { channelCount: { ideal: 2 } }),
  };
}

/**
 * RNNoise is trained on raw noisy audio, and the browser's own suppression ahead of it would process
 * the signal twice, so the browser's is off while RNNoise carries the call and on otherwise. A
 * browser that does not report the setting is left alone.
 */
async function setBrowserNoiseSuppression(raw: MediaStreamTrack | null, on: boolean) {
  const current = raw?.getSettings().noiseSuppression;
  if (!raw || typeof current !== "boolean" || current === on) return;
  try {
    await raw.applyConstraints(microphoneConstraints(on));
  } catch (error) {
    console.warn("[interpreter] cannot change the browser noise suppression:", error instanceof Error ? error.message : String(error));
  }
}

/** Measures the remote (interpreted) voice of a started call. */
interface RemoteMonitor {
  context: AudioContext;
  analyser: AnalyserNode;
  samples: Float32Array<ArrayBuffer>;
  source: MediaStreamAudioSourceNode | null;
  remote: MediaStream | null;
  gate: EchoGate;
  timer: number;
}

/**
 * Codex ends a call that carries no speech about 30 s after it answers (measured 32 s and
 * 34 s). A prepared call is hung up a little before that, so Start never lands on a call
 * Codex is about to end; after it Start connects cold.
 */
const PREPARED_CALL_MAX_IDLE_MS = 25_000;

/**
 * Reconnect attempts in a row with no transcript in between before interpreting stops. At
 * Codex's ~32 s silent-call limit this is about five minutes without anyone speaking; when
 * the attempts themselves fail (no network) the last failure is shown instead.
 */
const MAX_RECONNECTS_WITHOUT_SPEECH = 10;

/** Pause before reopening after a failed attempt: a Wi-Fi/mobile handoff takes a moment. */
const RECONNECT_RETRY_DELAY_MS = 2_000;

/**
 * Reconnects after Codex stopped an interpretation, in a row with nobody speaking in between,
 * before interpreting stops with an error. A stopped turn is never sent back (see
 * `stoppedTurnLines`), so this only guards against a call that keeps getting stopped by itself.
 */
const MAX_STOPS_WITHOUT_SPEECH = 2;

/** The lines of the turn Codex just stopped: the last heard line and what was interpreted after it. */
export function stoppedTurnLines(history: HistoryLine[]): HistoryLine[] {
  const start = history.findLastIndex((line) => line.role === "user");
  return start < 0 ? [] : history.slice(start);
}

/**
 * The history a new call gets, without the lines of stopped turns: sent back as context, the
 * words that got an interpretation stopped could get the new call stopped again. Lines go by
 * segment id, so the same words said in another turn stay.
 */
export function historyWithout(history: HistoryLine[], dropped: readonly HistoryLine[]): HistoryLine[] {
  if (dropped.length === 0) return history;
  const gone = new Set(dropped.map((line) => line.id));
  return history.filter((line) => !gone.has(line.id));
}

interface LostCall {
  reason: LiveFailure;
  message?: string;
}

const targetKey = ({ mine, theirs, profile }: CallTarget) =>
  `${mine.code}>${theirs.code}|${profile.mood ?? ""}|${profile.gender ?? ""}|${profile.age ?? ""}|${profile.partnerGender ?? ""}|${profile.partnerAge ?? ""}`;

/** The Codex controller also tells when Codex stopped one interpretation and the call kept going. */
export interface CodexInterpreterCallController extends InterpreterCallController {
  /** Codex stopped the latest interpretation (moderation); cleared by the next interpretation. */
  skipped: boolean;
  /** The microphone track on the call's sender (denoised or raw), `null` while the call has none. */
  sendTrack: MediaStreamTrack | null;
  /** The echo guard is silencing the microphone right now. Read on demand, not a render value. */
  isBlocked: () => boolean;
  /** Be told the moment the guard blocks or opens the microphone; returns the way to stop listening. */
  onBlockedChange: (listener: (blocked: boolean) => void) => () => void;
}

export function useInterpreterCall({ onTranscript, getHistory, onReconnect, muteMicWhilePlaying = false, playVoice = true, suppressNoise = false }: InterpreterCallOptions): CodexInterpreterCallController {
  const [state, setState] = useState<LiveState>("idle");
  const [failure, setFailure] = useState<LiveFailure | null>(null);
  const [detail, setDetail] = useState<string | null>(null);
  const [supported, setSupported] = useState<boolean | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const [ended, setEnded] = useState<"idle" | null>(null);
  const [skipped, setSkipped] = useState(false);
  const [sendTrack, setSendTrack] = useState<MediaStreamTrack | null>(null);
  const blockedRef = useRef(false);
  const blockedListenersRef = useRef(new Set<(blocked: boolean) => void>());
  const setBlocked = useCallback((blocked: boolean) => {
    if (blockedRef.current === blocked) return;
    blockedRef.current = blocked;
    for (const listener of blockedListenersRef.current) listener(blocked);
  }, []);

  const peerRef = useRef<RTCPeerConnection | null>(null);
  /** The audio sender; it carries no track until Start attaches the microphone. */
  const senderRef = useRef<RTCRtpSender | null>(null);
  const remoteRef = useRef<MediaStream | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  /** Created inside Start's click, like the audio element, so the context runs. */
  const monitorRef = useRef<RemoteMonitor | null>(null);
  const eventsRef = useRef<EventSource | null>(null);
  const callIdRef = useRef<string | null>(null);
  /** Pair and profile of the call that is open or opening, prepared or started. */
  const targetRef = useRef<CallTarget | null>(null);
  /** Whether Start was pressed for the current call. Before that the call is invisible. */
  const startedRef = useRef(false);
  /** The server answered and the event stream is open. */
  const callReadyRef = useRef(false);
  /** The microphone track is on the call's sender (`replaceTrack` resolved). */
  const micAttachedRef = useRef(false);
  const reconnectsRef = useRef(0);
  /** Lines of turns Codex stopped in this started call; never sent to a new call as history. */
  const stoppedLinesRef = useRef<HistoryLine[]>([]);
  /** Reconnects after a stopped interpretation since anyone last spoke. */
  const stopsWithoutSpeechRef = useRef(0);
  /** The started call has been live at least once: from then on a drop reconnects instead of failing. */
  const hadLiveRef = useRef(false);
  const retryTimerRef = useRef<number | undefined>(undefined);
  const preparedTimerRef = useRef<number | undefined>(undefined);
  /** Bumped by every teardown or reconnect so a connect in flight knows it was cancelled. */
  const genRef = useRef(0);
  const onTranscriptRef = useRef(onTranscript);
  const getHistoryRef = useRef(getHistory);
  const onReconnectRef = useRef(onReconnect);
  const muteRef = useRef(muteMicWhilePlaying);
  const voiceRef = useRef(playVoice);
  const suppressRef = useRef(suppressNoise);
  /** The RNNoise graph of `streamRef`'s microphone; built when first asked for, closed when not used. */
  const suppressorRef = useRef<NoiseSuppressor | null>(null);
  /** The microphone stream the denoiser failed on; it is not retried until the setting is toggled. */
  const suppressFailedRef = useRef<MediaStream | null>(null);
  /** Aborts a denoiser that is still starting; Stop and switching the setting off use it. */
  const suppressAbortRef = useRef<AbortController | null>(null);
  /** Sender track changes run one after another so a toggle never races a reconnect. */
  const trackQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const placeTrackRef = useRef<(gen: number, stream: MediaStream) => Promise<void>>(async () => {});

  useEffect(() => {
    onTranscriptRef.current = onTranscript;
    getHistoryRef.current = getHistory;
    onReconnectRef.current = onReconnect;
    muteRef.current = muteMicWhilePlaying;
    voiceRef.current = playVoice;
    if (audioRef.current) audioRef.current.muted = !playVoice;
  }, [getHistory, muteMicWhilePlaying, onReconnect, onTranscript, playVoice]);

  useEffect(() => {
    setSupported(
      typeof RTCPeerConnection !== "undefined"
      && typeof navigator !== "undefined"
      && typeof navigator.mediaDevices?.getUserMedia === "function",
    );
  }, []);

  /** Drop the peer, event stream and server call. The microphone and audio element stay. */
  const dropCall = useCallback(() => {
    genRef.current += 1;
    const callId = callIdRef.current;
    callIdRef.current = null;
    callReadyRef.current = false;
    micAttachedRef.current = false;
    window.clearTimeout(preparedTimerRef.current);
    preparedTimerRef.current = undefined;
    window.clearTimeout(retryTimerRef.current);
    retryTimerRef.current = undefined;
    eventsRef.current?.close();
    eventsRef.current = null;
    peerRef.current?.close();
    peerRef.current = null;
    senderRef.current = null;
    remoteRef.current = null;
    if (callId) hangUp(callId);
  }, []);

  const stopMonitor = useCallback(() => {
    const monitor = monitorRef.current;
    monitorRef.current = null;
    if (!monitor) return;
    window.clearInterval(monitor.timer);
    monitor.source?.disconnect();
    if (monitor.context.state !== "closed") void monitor.context.close().catch(() => {});
  }, []);

  const closeSuppressor = useCallback(() => {
    const current = suppressorRef.current;
    suppressorRef.current = null;
    current?.close();
  }, []);

  /** One echo check: block the microphone track while the interpreted voice is audible, else open it. */
  const checkEcho = useCallback(() => {
    const monitor = monitorRef.current;
    const track = streamRef.current?.getAudioTracks()[0];
    if (!monitor || !track) return;
    // Playback is tracked even while the guard is off, so turning it on mid-call keeps the hold
    // after an interpretation that just ended.
    monitor.analyser.getFloatTimeDomainData(monitor.samples);
    const held = monitor.gate.update(rms(monitor.samples) >= REMOTE_SPEECH_RMS, performance.now());
    const blocked = muteRef.current && voiceRef.current && held;
    // A disabled track sends silence on the same sender: no renegotiation, and the call keeps going.
    if (track.enabled === blocked) track.enabled = !blocked;
    setBlocked(blocked);
    // The sender may carry the denoised track instead; its own mute does not depend on how a browser
    // treats `enabled` on a track made by Web Audio.
    suppressorRef.current?.setMuted(blocked);
  }, [setBlocked]);

  /**
   * Start measuring the interpreted voice. Without Web Audio the microphone simply stays open:
   * the guard is a help against a loud speaker, not a condition for interpreting.
   */
  const startMonitor = useCallback(() => {
    stopMonitor();
    if (typeof window.AudioContext !== "function") return;
    let context: AudioContext | null = null;
    try {
      context = new window.AudioContext();
      void context.resume().catch(() => {});
      const analyser = context.createAnalyser();
      analyser.fftSize = 1024;
      // Chrome processes an unconnected analyser, Safari does not: a silent path to the output keeps it pulled.
      const silent = context.createGain();
      silent.gain.value = 0;
      analyser.connect(silent);
      silent.connect(context.destination);
      monitorRef.current = {
        context,
        analyser,
        samples: new Float32Array(analyser.fftSize),
        source: null,
        remote: null,
        gate: new EchoGate(),
        timer: window.setInterval(checkEcho, ECHO_CHECK_MS),
      };
    } catch (error) {
      if (context && context.state !== "closed") void context.close().catch(() => {});
      console.warn("[interpreter] echo guard unavailable:", error instanceof Error ? error.message : String(error));
    }
  }, [checkEcho, stopMonitor]);

  /** Release the microphone, peer, audio element, event stream and server call. */
  const release = useCallback(() => {
    dropCall();
    stopMonitor();
    suppressAbortRef.current?.abort();
    // A closed peer may never finish replaceTrack. A new Start owns a
    // different stream and must not wait behind that sender's queue.
    trackQueueRef.current = Promise.resolve();
    setSendTrack(null);
    setBlocked(false);
    closeSuppressor();
    suppressFailedRef.current = null;
    targetRef.current = null;
    startedRef.current = false;
    for (const track of streamRef.current?.getTracks() ?? []) {
      track.onended = null;
      track.stop();
    }
    streamRef.current = null;
    const audio = audioRef.current;
    audioRef.current = null;
    if (audio) {
      audio.srcObject = null;
      audio.remove();
    }
  }, [closeSuppressor, dropCall, setBlocked, stopMonitor]);

  const teardown = useCallback((next: LiveState) => {
    release();
    setReconnecting(false);
    setSkipped(false);
    setState(next);
  }, [release]);

  /** A started call shows the failure; a prepared one is dropped quietly and Start connects anew. */
  const fail = useCallback((reason: LiveFailure, message?: string) => {
    if (!startedRef.current) {
      release();
      return;
    }
    setFailure(reason);
    setDetail(message ?? null);
    teardown("error");
  }, [release, teardown]);

  /** Started, the call answered and the microphone is on its sender: only then may the view say it listens. */
  const isListening = useCallback(
    () => startedRef.current && callReadyRef.current && micAttachedRef.current,
    [],
  );

  const settleLive = useCallback((gen: number) => {
    if (genRef.current !== gen || !isListening()) return;
    setReconnecting(false);
    hadLiveRef.current = true;
    setState("live");
  }, [isListening]);

  /** Hand the interpreted voice to the audio element and the echo monitor once they exist. */
  const attachRemote = useCallback(() => {
    const remote = remoteRef.current;
    if (!remote) return;
    const audio = audioRef.current;
    if (audio && audio.srcObject !== remote) audio.srcObject = remote;
    const monitor = monitorRef.current;
    if (!monitor || monitor.remote === remote) return;
    monitor.source?.disconnect();
    monitor.source = null;
    monitor.remote = remote;
    try {
      monitor.source = monitor.context.createMediaStreamSource(remote);
      monitor.source.connect(monitor.analyser);
    } catch (error) {
      console.warn("[interpreter] echo guard cannot read the interpreted voice:", error instanceof Error ? error.message : String(error));
    }
  }, []);

  /**
   * The track the sender should carry now: the denoised one when asked for and working, else the
   * raw microphone. A denoiser that cannot start is remembered for this stream and warned about once.
   * The echo guard switches the raw track off and mutes the denoised graph (`setMuted`).
   */
  const chooseTrack = useCallback(async (stream: MediaStream): Promise<MediaStreamTrack | null> => {
    const raw = stream.getAudioTracks()[0] ?? null;
    if (!raw) return null;
    if (suppressRef.current && !suppressorRef.current && suppressFailedRef.current !== stream) {
      const abort = new AbortController();
      suppressAbortRef.current = abort;
      const timer = window.setTimeout(() => abort.abort(), SUPPRESSOR_SETUP_TIMEOUT_MS);
      try {
        // On a mid-call toggle the browser may switch channels here. Build the graph
        // for the resulting track, not the one used before the toggle.
        await setBrowserNoiseSuppression(raw, false);
        const next = await createNoiseSuppressor(stream, (reason) => {
          if (streamRef.current !== stream) return;
          console.warn("[interpreter] noise suppression stopped, using the raw microphone:", reason);
          suppressFailedRef.current = stream;
          closeSuppressor();
          void placeTrackRef.current(genRef.current, stream).catch(() => {});
        }, abort.signal);
        if (streamRef.current === stream && !abort.signal.aborted) suppressorRef.current = next;
        else next.close();
      } catch (error) {
        // Switched off or released while it was starting: nothing to report.
        if (suppressRef.current && streamRef.current === stream) {
          suppressFailedRef.current = stream;
          console.warn("[interpreter] noise suppression unavailable, using the raw microphone:", error instanceof Error ? error.message : String(error));
        }
      } finally {
        window.clearTimeout(timer);
        if (suppressAbortRef.current === abort) suppressAbortRef.current = null;
      }
    }
    return suppressRef.current && streamRef.current === stream && suppressorRef.current ? suppressorRef.current.track : raw;
  }, [closeSuppressor]);

  /** Put the right microphone track on the current call's sender and close the denoiser when it is not the one. */
  const placeTrack = useCallback((gen: number, stream: MediaStream): Promise<void> => {
    const run = async () => {
      const sender = senderRef.current;
      const current = () => genRef.current === gen && senderRef.current === sender;
      if (!sender || !current()) return;
      let track = await chooseTrack(stream);
      if (!current()) return;
      const raw = stream.getAudioTracks()[0] ?? null;
      if (track === raw) await setBrowserNoiseSuppression(raw, true);
      if (!current()) return;
      try {
        await sender.replaceTrack(track);
      } catch (error) {
        if (!current()) return;
        if (track === raw) throw error;
        // The sender refused the processed track: the raw microphone carries the call instead.
        console.warn("[interpreter] the call refused the denoised track, using the raw microphone:", error instanceof Error ? error.message : String(error));
        suppressFailedRef.current = stream;
        closeSuppressor();
        await setBrowserNoiseSuppression(raw, true);
        if (!current()) return;
        track = raw;
        await sender.replaceTrack(track);
      }
      if (!current()) return;
      setSendTrack(track);
      if (suppressorRef.current && suppressorRef.current.track !== track) closeSuppressor();
    };
    const next = trackQueueRef.current.then(run);
    trackQueueRef.current = next.catch(() => {});
    return next;
  }, [chooseTrack, closeSuppressor]);

  useEffect(() => {
    placeTrackRef.current = placeTrack;
  }, [placeTrack]);

  useEffect(() => {
    suppressRef.current = suppressNoise;
    suppressFailedRef.current = null;
    if (!suppressNoise) suppressAbortRef.current?.abort();
    // Also while the first track is still attaching: the queue runs this after it and picks the new setting.
    const stream = streamRef.current;
    if (stream && senderRef.current) void placeTrack(genRef.current, stream).catch((error: unknown) => {
      console.warn("[interpreter] cannot switch the microphone track:", error instanceof Error ? error.message : String(error));
    });
  }, [placeTrack, suppressNoise]);

  /** Put the microphone on the current call's sender: no renegotiation, the call hears it at once. */
  const attachTrack = useCallback(async (gen: number, stream: MediaStream) => {
    if (genRef.current !== gen || !senderRef.current) return;
    try {
      await placeTrack(gen, stream);
    } catch (error) {
      if (genRef.current === gen) fail("failed", error instanceof Error ? error.message : String(error));
      return;
    }
    if (genRef.current !== gen) return;
    micAttachedRef.current = true;
    attachRemote();
    settleLive(gen);
  }, [attachRemote, fail, placeTrack, settleLive]);

  // Declared before `openCall` uses it; assigned below once `openCall` exists.
  const resumeRef = useRef<(failure?: LostCall) => void>(() => {});

  /**
   * A started call that has been live and still holds the microphone reconnects; anything
   * else fails as before. A missing or expired sign-in never heals by retrying.
   */
  const lost = useCallback((reason: LiveFailure, message?: string) => {
    if (startedRef.current && hadLiveRef.current && streamRef.current && reason !== "auth") resumeRef.current({ reason, message });
    else fail(reason, message);
  }, [fail]);

  /**
   * Open the Codex call with an audio sender that has no track yet: nothing is captured
   * or sent until a track is attached. Every exit is gated on `genRef.current === gen`, so
   * a cancelled open never tears down or relabels the call that replaced it. Resolves
   * `true` once the call answered and its event stream is open.
   */
  const openCall = useCallback(async (gen: number, target: CallTarget): Promise<boolean> => {
    try {
      const pc = new RTCPeerConnection();
      peerRef.current = pc;
      senderRef.current = pc.addTransceiver("audio", { direction: "sendrecv" }).sender;
      pc.ontrack = (event) => {
        // A late track from a cancelled peer must not reach the call that replaced it.
        if (genRef.current !== gen || peerRef.current !== pc) return;
        remoteRef.current = event.streams[0] ?? new MediaStream([event.track]);
        attachRemote();
      };
      // Switching between Wi-Fi and mobile data breaks the media path while the event
      // stream may survive; a started call then reconnects instead of going silent.
      pc.onconnectionstatechange = () => {
        if (genRef.current === gen && pc.connectionState === "failed") lost("failed", "connection failed");
      };

      await pc.setLocalDescription(await pc.createOffer());
      await waitForIceGathering(pc);
      if (genRef.current !== gen) return false;
      const offer = pc.localDescription?.sdp;
      if (!offer) throw new Error("The browser produced no offer SDP.");

      const response = await fetch("/api/live/interpret", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sdp: offer,
          mine: target.mine.code,
          theirs: target.theirs.code,
          context: { profile: target.profile, history: historyWithout(getHistoryRef.current(), stoppedLinesRef.current) },
        }),
      });
      const body: unknown = await response.json().catch(() => ({}));
      let code: unknown;
      let message: string | undefined;
      let callId = "";
      let answer = "";
      if (body && typeof body === "object") {
        if ("error" in body) code = body.error;
        if ("message" in body && typeof body.message === "string") message = body.message;
        if ("callId" in body && typeof body.callId === "string") callId = body.callId;
        if ("sdp" in body && typeof body.sdp === "string") answer = body.sdp;
      }
      if (!response.ok || !callId || !answer) {
        if (genRef.current === gen) lost(failureFromOffer(response.status, code), message);
        return false;
      }
      if (genRef.current !== gen) {
        hangUp(callId);
        return false;
      }
      await pc.setRemoteDescription({ type: "answer", sdp: answer });
      if (genRef.current !== gen) {
        // Cancelled while the answer was applied; the call exists only server-side now.
        pc.close();
        hangUp(callId);
        return false;
      }
      callIdRef.current = callId;

      const events = new EventSource(`/api/live/events?callId=${encodeURIComponent(callId)}`);
      eventsRef.current = events;
      events.onmessage = (event: MessageEvent<string>) => {
        if (genRef.current !== gen) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(event.data);
        } catch {
          return;
        }
        if (!parsed || typeof parsed !== "object" || !("type" in parsed)) return;
        if (parsed.type === "state" && "state" in parsed) {
          if (typeof parsed.state !== "string" || !isLiveState(parsed.state)) return;
          // The server ended or broke the call. A prepared call stays invisible: its
          // in-call states are not shown, and its end only drops it. A started call
          // stays "connecting" until the microphone is attached: the server can report
          // live while the permission prompt is still open. Once a started call has been
          // live and holds the microphone, an end (Codex's silent-call limit) reconnects,
          // also while a replacement is still attaching; the view shows Start only when
          // the browser holds no live mic.
          if (parsed.state === "connecting" || parsed.state === "live" || parsed.state === "working") {
            if (isListening()) setState(parsed.state);
          } else if (parsed.state === "error") lost("upstream", parsed.state);
          else if (startedRef.current && hadLiveRef.current && streamRef.current) resumeRef.current();
          else if (startedRef.current) teardown(parsed.state);
          else release();
          return;
        }
        if (parsed.type === "transcript" && "role" in parsed && "text" in parsed && "final" in parsed) {
          if (startedRef.current && (parsed.role === "user" || parsed.role === "assistant") && typeof parsed.text === "string") {
            if (parsed.text.trim()) reconnectsRef.current = 0;
            if (parsed.role === "user" && parsed.text.trim()) stopsWithoutSpeechRef.current = 0;
            // A stopped bubble's own final comes before `generation-stopped`, and the stopped call's
            // later events are dropped by the generation check after the reconnect, so any
            // interpretation that reaches here is a new one.
            if (parsed.role === "assistant" && parsed.text.trim()) setSkipped(false);
            onTranscriptRef.current({ role: parsed.role, text: parsed.text, final: parsed.final === true });
          }
          return;
        }
        // Codex stopped one interpretation (moderation) and then ends the call by itself a few
        // seconds later (seen 4.5 s on 2026-10-26): say so, and reconnect at once with the
        // conversation so far, minus the stopped turn, instead of waiting for that end and the
        // failure retry delay.
        if (parsed.type === "generation-stopped") {
          if (!startedRef.current) return;
          setSkipped(true);
          stoppedLinesRef.current.push(...stoppedTurnLines(getHistoryRef.current()));
          stopsWithoutSpeechRef.current += 1;
          if (stopsWithoutSpeechRef.current > MAX_STOPS_WITHOUT_SPEECH) fail("upstream", "Codex stopped the interpretation repeatedly.");
          else if (hadLiveRef.current && streamRef.current) resumeRef.current();
          return;
        }
        if (parsed.type === "error" && "message" in parsed && typeof parsed.message === "string") {
          lost("upstream", parsed.message);
        }
      };
      events.onerror = () => {
        // The stream also ends normally when the call is closed on purpose (that path
        // bumps the generation first).
        if (genRef.current === gen && callIdRef.current) lost("failed");
      };
      callReadyRef.current = true;
      settleLive(gen);
      return true;
    } catch (error) {
      if (genRef.current === gen) lost("failed", error instanceof Error ? error.message : String(error));
      return false;
    }
  }, [attachRemote, fail, isListening, lost, release, settleLive, teardown]);

  /**
   * Replace a started call that dropped, keeping the microphone and the conversation.
   * `failure` is set when the drop or the previous attempt failed: the next attempt waits
   * a moment, and if the budget runs out that failure is shown instead of the idle stop.
   */
  const resume = useCallback((failure?: LostCall) => {
    const target = targetRef.current;
    const stream = streamRef.current;
    // Callers check both; a call that never held the microphone has nothing to keep.
    if (!startedRef.current || !target || !stream) return;
    reconnectsRef.current += 1;
    if (reconnectsRef.current > MAX_RECONNECTS_WITHOUT_SPEECH) {
      if (failure) fail(failure.reason, failure.message);
      else {
        setEnded("idle");
        teardown("idle");
      }
      return;
    }
    dropCall();
    const gen = genRef.current;
    setReconnecting(true);
    setState("connecting");
    onReconnectRef.current();
    const reopen = () => {
      if (genRef.current !== gen) return;
      void openCall(gen, target).then((open) => {
        if (open) void attachTrack(gen, stream);
      });
    };
    if (failure) retryTimerRef.current = window.setTimeout(reopen, RECONNECT_RETRY_DELAY_MS);
    else reopen();
  }, [attachTrack, dropCall, fail, openCall, teardown]);

  useEffect(() => {
    resumeRef.current = resume;
  }, [resume]);

  /** Ask for the microphone (only after Start) and put it on the call's audio sender. */
  const attachMic = useCallback(async (gen: number) => {
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: microphoneConstraints(!suppressRef.current),
      });
    } catch (error) {
      const name = error instanceof DOMException ? error.name : "";
      if (genRef.current === gen) fail(name === "NotAllowedError" || name === "SecurityError" ? "mic-denied" : "mic-unavailable");
      return;
    }
    if (genRef.current !== gen || !senderRef.current) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    // Kept before the await so a teardown during `replaceTrack` still stops the track.
    streamRef.current = stream;
    const raw = stream.getAudioTracks()[0];
    if (!raw || raw.readyState === "ended") {
      fail("mic-unavailable");
      return;
    }
    // A processed sender can stay live and silent after its input disappears.
    // End this call instead of reconnecting repeatedly with a dead microphone.
    raw.onended = () => {
      if (streamRef.current === stream) fail("mic-unavailable");
    };
    await attachTrack(gen, stream);
  }, [attachTrack, fail]);

  const prepare = useCallback((mine: TranslatorLanguage, theirs: TranslatorLanguage, profile: InterpreterProfile) => {
    const target = { mine, theirs, profile };
    if (targetRef.current && targetKey(targetRef.current) === targetKey(target)) return;
    // A started call is never replaced from here; changing the pair mid-call goes through `start`.
    if (startedRef.current) return;
    release();
    targetRef.current = target;
    const gen = genRef.current;
    preparedTimerRef.current = window.setTimeout(() => {
      if (genRef.current === gen && !startedRef.current) release();
    }, PREPARED_CALL_MAX_IDLE_MS);
    void openCall(gen, target);
  }, [openCall, release]);

  const start = useCallback((mine: TranslatorLanguage, theirs: TranslatorLanguage, profile: InterpreterProfile) => {
    const target = { mine, theirs, profile };
    const reuse = targetRef.current !== null
      && targetKey(targetRef.current) === targetKey(target)
      && !startedRef.current
      && peerRef.current !== null;
    if (!reuse) {
      release();
      targetRef.current = target;
    }
    window.clearTimeout(preparedTimerRef.current);
    preparedTimerRef.current = undefined;
    startedRef.current = true;
    reconnectsRef.current = 0;
    stoppedLinesRef.current = [];
    stopsWithoutSpeechRef.current = 0;
    hadLiveRef.current = false;
    const gen = genRef.current;
    setFailure(null);
    setDetail(null);
    setEnded(null);
    setReconnecting(false);
    setSkipped(false);
    setState("connecting");
    // Created inside the click so autoplay policy lets the interpreted voice play.
    const audio = document.createElement("audio");
    audio.autoplay = true;
    audio.muted = !voiceRef.current;
    audioRef.current = audio;
    startMonitor();
    attachRemote();
    // The microphone and a cold call open side by side; a prepared call only needs the mic.
    if (!reuse) void openCall(gen, target);
    void attachMic(gen);
  }, [attachMic, attachRemote, openCall, release, startMonitor]);

  const stop = useCallback(() => teardown("idle"), [teardown]);

  useEffect(() => () => release(), [release]);

  const isBlocked = useCallback(() => blockedRef.current, []);
  const onBlockedChange = useCallback((listener: (blocked: boolean) => void) => {
    blockedListenersRef.current.add(listener);
    return () => void blockedListenersRef.current.delete(listener);
  }, []);

  return { state, failure, detail, supported, reconnecting, ended, skipped, sendTrack, isBlocked, onBlockedChange, prepare, start, stop };
}
