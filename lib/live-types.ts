/**
 * Contract shared by the live voice API routes and the browser hook.
 *
 * The browser owns the microphone and the `RTCPeerConnection`; the server owns
 * the Codex credential, the signaling request and the sideband WebSocket. The
 * only things that cross between them are the two SDP strings and the events
 * below, so no token or upstream URL is ever visible to the page.
 */

export type LiveTranscriptRole = "user" | "assistant";

/** Persisted custom-message contract for finalized live voice turns. */
export const LIVE_TRANSCRIPT_MESSAGE_TYPE = "live-transcript";

export interface LiveTranscriptDetails {
  role: LiveTranscriptRole;
  /**
   * assistant 턴이 귀속된 계정 이름. 새 통화는 항상 `native`(Codex 목소리)로 남긴다. `character`와
   * 지금 쓰지 않는 이름은 예전에 저장된 기록에서만 나온다. 판별하지 못했으면 없다.
   */
  speaker?: { alias: string; mode: "character" | "native" };
}

/** 저장된 details에서 화자를 읽는다. 형식이 어긋나면 화자를 지어내지 않고 없음으로 둔다. */
export function parseLiveTranscriptSpeaker(details: unknown): LiveTranscriptDetails["speaker"] {
  if (!details || typeof details !== "object" || !("speaker" in details)) return undefined;
  const speaker = details.speaker;
  if (!speaker || typeof speaker !== "object") return undefined;
  const { alias, mode } = speaker as { alias?: unknown; mode?: unknown };
  if (typeof alias !== "string" || alias.trim() === "") return undefined;
  if (mode !== "character" && mode !== "native") return undefined;
  return { alias, mode };
}

const LIVE_TRANSCRIPT_PREFIXES: Record<LiveTranscriptRole, string> = {
  user: "User (live voice):\n",
  assistant: "Voice assistant (live voice):\n",
};

/**
 * Keep speaker attribution in the persisted content itself because the SDK
 * converts custom messages to developer context without carrying customType.
 */
export function formatLiveTranscriptContent(role: LiveTranscriptRole, text: string): string {
  return `${LIVE_TRANSCRIPT_PREFIXES[role]}${text}`;
}

/** Recover the clean spoken text for the web transcript projection. */
export function parseLiveTranscriptContent(
  content: unknown,
  details: unknown,
): { role: LiveTranscriptRole; text: string } | null {
  if (!details || typeof details !== "object" || !("role" in details)) return null;
  const role = details.role;
  if (role !== "user" && role !== "assistant") return null;
  if (typeof content !== "string") return null;
  const prefix = LIVE_TRANSCRIPT_PREFIXES[role];
  if (!content.startsWith(prefix)) return null;
  const text = content.slice(prefix.length).trim();
  return text ? { role, text } : null;
}

/**
 * Per-role transcript state for one live call. `itemId` and
 * `finalizedTurnIds` are the wire identifiers the SDK decoder drops
 * (`item.id` on `*_transcript.added`, `turn.id` on `turn.done`); they are the
 * only boundary that separates a retransmitted frame from a genuinely
 * repeated identical sentence. The two ids live in different namespaces and
 * are never compared to each other. `finalizedTurnIds` is one shared set per
 * role that accumulates every finalized `turn.id` for the life of the call,
 * so a retransmitted `turn.done` is dropped even when it arrives after later
 * turns completed.
 */
export interface LiveTranscriptTurn {
  text: string;
  final: boolean;
  /** `item.id` of the transcript item that produced this text, when known. */
  itemId?: string;
  /** Shared per-role set of every `turn.id` already finalized in this call. */
  finalizedTurnIds?: Set<string>;
  /**
   * The unfinished turn's text before trimming. The next delta is appended to this, so a
   * delta that ends with a space ("감사합니다. ") keeps it before "체크인은".
   */
  raw?: string;
  /** The final as it was sent; `text` may keep the deltas' spacing instead. */
  sentFinal?: string;
}

const letters = (text: string) => text.replace(/\s/g, "");

/**
 * Merge one transcript frame into the per-role state, mirroring the SDK live
 * controller's cumulative handling. A `turn.done` whose `turn.id` was already
 * finalized is a retransmission and is dropped regardless of intervening
 * turns; a different `turn.id`/`item.id` after a final starts a new turn even
 * when the text is identical. Frames without an id keep the previous
 * text-equality heuristic, which cannot tell two identical turns apart.
 */
export function updateLiveTranscript(
  previous: LiveTranscriptTurn | undefined,
  text: string,
  final: boolean,
  wireId: string | undefined,
): LiveTranscriptTurn | undefined {
  if (!text) return undefined;
  let next: string;
  if (!previous?.text) {
    next = text;
  } else if (previous.final) {
    if (final) {
      if (wireId !== undefined && previous.finalizedTurnIds?.has(wireId)) return undefined;
      if (wireId === undefined && (text === previous.text || text === previous.sentFinal)) return undefined;
      next = text;
    } else {
      if (wireId !== undefined && previous.itemId !== undefined && wireId === previous.itemId) return undefined;
      if (wireId === undefined && (text === previous.text || previous.text.endsWith(text))) return undefined;
      next = text;
    }
  } else if (final) {
    if (wireId !== undefined && previous.finalizedTurnIds?.has(wireId)) return undefined;
    // A final can carry spaces inside words that its deltas did not have ("Kh át quá" after
    // "Kh" + "át"), so the deltas' spacing is kept whenever the letters agree.
    next = letters(previous.text).startsWith(letters(text)) ? previous.text : text;
  } else {
    // Compare without surrounding spaces, but append the frame as sent so its separator
    // survives; a frame that adds nothing keeps the stored trailing space.
    const base = previous.raw ?? previous.text;
    const head = text.trimStart();
    const body = head.trimEnd();
    // A frame with an id of its own is the next piece, never a resend: "나" after "바나" is 바나나,
    // and "0" after "10" is 100.
    const piece = wireId !== undefined && previous.itemId !== undefined && wireId !== previous.itemId;
    // A leading space is the frame's own word boundary: " 아니" after "아니" is the word said
    // again, so it is a resend only when the stored text already ends with a boundary and that
    // word, and it is never a cumulative frame that adds nothing (issue #47).
    const bounded = head !== text;
    const resent = !piece && previous.text.endsWith(body) &&
      (!bounded || /\s/.test(previous.text.charAt(previous.text.length - body.length - 1)));
    if (!body) next = /\s$/.test(base) ? base : base + text;
    else if (resent) next = /\s$/.test(head) && !/\s$/.test(base) ? base + head.slice(body.length) : base;
    else if (!piece && head.startsWith(previous.text) && body.length > previous.text.length) next = head;
    else next = /\s$/.test(base) ? base + head : base + text;
  }
  const shown = next.trim();
  if (!shown) return undefined;
  return {
    text: shown,
    raw: final ? undefined : next.trimStart(),
    sentFinal: final ? text : undefined,
    final,
    itemId: final ? previous?.itemId : (wireId ?? previous?.itemId),
    // One set per role, created lazily and shared by every state of that
    // role; the id is added only when a final frame is accepted.
    finalizedTurnIds:
      final && wireId !== undefined
        ? (previous?.finalizedTurnIds ?? new Set<string>()).add(wireId)
        : previous?.finalizedTurnIds,
  };
}

type LiveWireRecord = Record<string, unknown>;

function isLiveWireRecord(value: unknown): value is LiveWireRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Decode one sideband frame once so the caller can read fields the SDK parser
 * drops before handing the parsed object to `parseLiveServerEvent`.
 */
export function parseLiveWirePayload(payload: unknown): LiveWireRecord | null {
  let parsed = payload;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return null;
    }
  }
  return isLiveWireRecord(parsed) ? parsed : null;
}

/**
 * The per-turn identifier a frame carries on the wire: `turn.id` on
 * `turn.done`, `item.id` on `*_transcript.added`. `parseLiveServerEvent`
 * drops both, so they must be read from the parsed payload directly.
 */
export function extractLiveWireId(record: LiveWireRecord): string | undefined {
  const container =
    record.type === "turn.done"
      ? record.turn
      : record.type === "input_transcript.added" || record.type === "output_transcript.added"
        ? record.item
        : undefined;
  if (!isLiveWireRecord(container)) return undefined;
  const id = container.id;
  return typeof id === "string" && id ? id : undefined;
}

/**
 * A finalized user turn that is, in its entirety, a request to end the call
 * ("끊어", "아, 끊어", "아… 일단 끊어", "알았어, 끊어봐", "아니 통화 종료하라고"). Matching is deliberately
 * whole-utterance only: negations ("끊지 마"), quotations ("끊어라고 하면") and
 * commands about something else must never hang up a call. Leading fillers are a
 * closed list of neutral discourse words; nothing else may precede the request.
 */
const HANGUP_UTTERANCE = new RegExp(
  "^(?:아|어|음|응|네|자|그럼|이제|일단|그만|좀|알았어|알겠어|아니|그래)*"
  + "(?:(?:통화|전화)(?:를|좀|그만)*)?"
  + "(?:좀|그만)*"
  + "(?:끊어|끊어봐|끊을게|끊자|끊겠습니다|끊으라고)(?:줘|주세요|요)?$"
  + "|^(?:아|어|음|응|네|자|그럼|이제|일단|그만|좀|알았어|알겠어|아니|그래)*(?:통화|전화)(?:를|좀|그만)*(?:종료|종료해|종료해봐|종료할게|종료하자|종료하라고)(?:줘|주세요|요)?$",
  "u",
);

export function isLiveHangupRequest(text: string): boolean {
  const compact = text.normalize("NFC").replace(/[^\p{L}\p{N}]+/gu, "");
  return compact.length > 0 && HANGUP_UTTERANCE.test(compact);
}

export type LiveState =
  | "idle"
  | "connecting"
  /** Call is up: the model is listening and speaking. */
  | "live"
  /** The live model delegated work; the session agent is running it. */
  | "working"
  | "error"
  | "closed";

export interface LiveOfferRequest {
  sessionId: string;
  /** Offer SDP produced by the browser peer connection. */
  sdp: string;
  voice?: string;
  /**
   * UI language the call should speak, as a locale id (`ko`, `en`).
   * The live prompt ships in English, so without this the model answers in
   * English even when the surface around it is Korean.
   */
  locale?: string;
}

export interface LiveOfferResponse {
  callId: string;
  /** Answer SDP returned verbatim by Codex signaling. */
  sdp: string;
}

export interface LiveVoiceOption {
  value: string;
  label: string;
}

/** How fast the Codex voice speaks. `slow` adds a slow-delivery rule to the call's instructions. */
export const LIVE_PACES = ["normal", "slow"] as const;
export type LivePace = (typeof LIVE_PACES)[number];

/** `GET /api/live/voices`. */
export interface LiveVoices {
  voices: LiveVoiceOption[];
  /** The Codex voice a call uses when the request names none: the configured `live.voice`. */
  defaultVoice: string;
  /** The speaking pace of live and interpreter calls (`<agentDir>/cuelo-live-settings.json`). */
  pace: LivePace;
}

export type LiveEvent =
  | { type: "state"; state: LiveState }
  | { type: "transcript"; role: LiveTranscriptRole; text: string; final: boolean }
  | { type: "delegation"; status: "started" | "completed"; request?: string }
  /** Glasses assistant only: something the app must do; it answers on `/api/live/assistant/result`. */
  | { type: "phone"; id: string; action: string; args: Record<string, unknown> }
  | { type: "error"; message: string }
  /** Codex stopped one generation (moderation) but the call stays up; that utterance went uninterpreted. */
  | { type: "generation-stopped" };

export interface LiveErrorBody {
  error: "bad-request" | "live-auth" | "not-found" | "live-upstream";
  message?: string;
}
