/**
 * 통역 통화에 함께 보내는 맥락: 대화 분위기, 내 성별·나이대, 상대의 성별·나와의 나이 관계, 앞선 대화. 화면이 만들고
 * `/api/live/interpret`가 그대로 믿지 않고 이 파일의 `parseInterpreterContext`로 다시 거른다.
 * 앞선 대화는 Codex가 무음으로 끊었거나 언어를 바꿔 새로 연결한 통화가 앞 맥락을 잇게 한다.
 */

/** 말투의 결(편하게·정중하게·격식)과 말투가 달라지는 두 목적(흥정·급함). 장소는 묻지 않는다. */
export const TRANSLATOR_MOODS = ["casual", "polite", "formal", "haggling", "urgent"] as const;
export type TranslatorMood = (typeof TRANSLATOR_MOODS)[number];

export const SPEAKER_GENDERS = ["male", "female"] as const;
export type SpeakerGender = (typeof SPEAKER_GENDERS)[number];

export const SPEAKER_AGES = ["20s", "30s", "40s", "50s", "60s"] as const;
export type SpeakerAge = (typeof SPEAKER_AGES)[number];

/**
 * 상대가 나보다 어린지·위인지. 베트남어 호칭이 갈리는 경계(em / anh·chị / cô·chú / bà·ông)에 맞춘다.
 * `younger`는 나보다 어리거나 비슷한 나이, `older`는 나보다 위지만 부모 세대는 아닌 나이다.
 */
export const PARTNER_AGES = ["child", "younger", "older", "parent", "grandparent"] as const;
export type PartnerAge = (typeof PARTNER_AGES)[number];

/** 내가 고른 설정. 고르지 않은 칸은 비운다. */
export interface InterpreterProfile {
  mood?: TranslatorMood;
  gender?: SpeakerGender;
  age?: SpeakerAge;
  /** 상대의 성별. */
  partnerGender?: SpeakerGender;
  /** 상대가 나와 비교해 어떤 나이인지. */
  partnerAge?: PartnerAge;
}

/**
 * 앞선 대화의 한 줄: 들은 말(`user`) 또는 모델이 옮겨 말한 것(`assistant`). 말해진 차례대로 두며
 * 원문과 통역을 서로 짝짓지 않는다. Codex·Gemini 라이브 모두 어느 통역이 어느 원문의 것인지 알려 주지
 * 않는다.
 */
export interface InterpreterLine {
  role: "user" | "assistant";
  text: string;
  /** Only paired voice input can identify the speaker independently of the script. */
  side?: "me" | "them";
}

export interface InterpreterContext {
  profile: InterpreterProfile;
  history: InterpreterLine[];
  /** 사용자가 적은 상황 설명. Codex 라이브 통화만 쓴다. */
  scenario?: string;
  /** 개인 사전: `[내 말, 상대 말]`. Codex 라이브 통화만 쓴다. */
  terms?: [string, string][];
  /** 긴 문장의 앞 구절은 말하는 동안 먼저 통역한다. 한국어와 베트남어 Codex 라이브 통화만 쓴다. */
  early?: true;
}

export const SCENARIO_MAX_CHARS = 500;
export const TERMS_MAX = 40;
export const TERM_MAX_CHARS = 60;

/** 새 통화에 넘기는 앞선 대화의 최대 줄 수. 오래된 것부터 버린다. */
export const HISTORY_MAX_LINES = 24;
/** 한 줄 글의 최대 길이. 더 길면 뒤를 자른다. */
export const LINE_MAX_CHARS = 300;

/** Typed turns keep complete text instead of the voice transcript's short-line limit. */
export const INTERPRETER_TEXT_MAX_CHARS = 2000;
export const INTERPRETER_TEXT_OUTPUT_MAX_CHARS = 8000;
export const INTERPRETER_TEXT_HISTORY_LINES = 24;

/** 한글 발음(읽는 소리)을 붙이는 번역 언어. 한국어 사용자가 소리 내어 따라 읽는 데 쓴다. */
export const READING_LANGUAGES: readonly string[] = ["ja", "th", "vi"];
/** 한글 발음 한 개의 최대 길이. 넘으면 발음 없이 번역만 쓴다. */
export const INTERPRETER_READING_MAX_CHARS = 600;

export type InterpreterTextEvent =
  | { type: "delta"; text: string }
  /**
   * 번역 글이 끝났다는 알림. 발음을 붙이는 번역에서 발음 줄을 만들기 전에 한 번 온다. 화면은 이때 번역을
   * 확정하고, 발음은 뒤따르는 `done`에서 붙인다. 이 뒤의 실패는 이미 확정한 번역을 무르지 않는다.
   */
  | { type: "translation"; text: string; source: string; target: string }
  /** `reading`은 번역 언어가 `READING_LANGUAGES`일 때만, 모델이 온전히 냈을 때만 있다. 화면 표시 전용이다. */
  | { type: "done"; text: string; source: string; target: string; reading?: string }
  | { type: "error"; error: "live-auth" | "live-upstream" };

/** Optional help is separate from interpretation and may be omitted entirely. */
export interface InterpreterAssistParts { nuance: boolean; check: boolean }
export interface InterpreterAssistResult {
  nuance?: string;
  backTranslation?: string;
  warning?: string;
}

/** Drop malformed or disabled fields independently, including responses from an older server. */
export function cleanInterpreterAssist(value: unknown, parts: InterpreterAssistParts, speaker: "mine" | "theirs"): InterpreterAssistResult {
  if (!value || typeof value !== "object") return {};
  const raw = value as Record<string, unknown>;
  const line = (text: unknown, max: number): string | undefined =>
    typeof text === "string" && text.trim() && text.length <= max ? text.replace(/\s+/g, " ").trim() : undefined;
  const result: InterpreterAssistResult = {};
  if (speaker === "theirs") {
    if (parts.nuance) {
      const nuance = line(raw.nuance, 240);
      if (nuance) result.nuance = nuance;
    }
  } else if (parts.check) {
    const warning = line(raw.warning, 300);
    const backTranslation = line(raw.backTranslation, INTERPRETER_TEXT_OUTPUT_MAX_CHARS);
    if (warning) result.warning = warning;
    if (backTranslation) result.backTranslation = backTranslation;
  }
  return result;
}

export const EMPTY_INTERPRETER_CONTEXT: InterpreterContext = { profile: {}, history: [] };

const pick = <T extends string>(allowed: readonly T[], value: unknown): T | undefined =>
  typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : undefined;

/**
 * 전사는 지시문 안의 태그 블록에 들어간다. 꺾쇠를 빼서 블록을 닫거나 새 태그를 여는 일이 없게 하고,
 * 줄바꿈을 한 칸으로 접어 앞선 대화 한 줄이 지시문에서도 한 줄로 남게 한다.
 */
function cleanLineText(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/[<>]/g, "").replace(/\s+/g, " ").trim().slice(0, LINE_MAX_CHARS);
}

/**
 * 사용자가 적은 글도 지시문에 들어간다. 꺾쇠·따옴표와 보이지 않는 제어 문자를 빼서 따옴표로 감싼
 * 한 줄 자료로만 남게 한다.
 */
function cleanNote(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.normalize("NFC").replace(/[<>"“”`]/g, "").replace(/[\s\p{C}]+/gu, " ").trim();
}

/** 잘린 낱말은 틀린 번역이 되므로 긴 항목은 자르지 않고 버린다. */
function parseTerms(value: unknown): [string, string][] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const terms: [string, string][] = [];
  for (const [key, raw] of Object.entries(value)) {
    const mine = cleanNote(key);
    const theirs = cleanNote(raw);
    if (!mine || !theirs || mine.length > TERM_MAX_CHARS || theirs.length > TERM_MAX_CHARS) continue;
    terms.push([mine, theirs]);
    if (terms.length === TERMS_MAX) break;
  }
  return terms;
}

export function parseInterpreterProfile(value: unknown): InterpreterProfile {
  if (!value || typeof value !== "object") return {};
  const raw = value as Record<string, unknown>;
  const profile: InterpreterProfile = {};
  const mood = pick(TRANSLATOR_MOODS, raw.mood);
  const gender = pick(SPEAKER_GENDERS, raw.gender);
  const age = pick(SPEAKER_AGES, raw.age);
  const partnerGender = pick(SPEAKER_GENDERS, raw.partnerGender);
  const partnerAge = pick(PARTNER_AGES, raw.partnerAge);
  if (mood) profile.mood = mood;
  if (gender) profile.gender = gender;
  if (age) profile.age = age;
  if (partnerGender) profile.partnerGender = partnerGender;
  if (partnerAge) profile.partnerAge = partnerAge;
  return profile;
}

/**
 * 요청 본문의 `context`를 거른다. 모르는 값은 버리고, 앞선 대화는 최근 줄만 남긴다. 이전 화면이
 * 보내는 짝 모양(`{ speaker, original, translation }`)은 들은 말과 통역 두 줄로 풀어 글만 살린다.
 */
export function parseInterpreterContext(value: unknown): InterpreterContext {
  if (!value || typeof value !== "object") return EMPTY_INTERPRETER_CONTEXT;
  const raw = value as Record<string, unknown>;
  const history: InterpreterLine[] = [];
  const push = (role: InterpreterLine["role"], text: unknown) => {
    const clean = cleanLineText(text);
    if (clean) history.push({ role, text: clean });
  };
  if (Array.isArray(raw.history)) {
    for (const item of raw.history) {
      if (!item || typeof item !== "object") continue;
      const line = item as Record<string, unknown>;
      if (line.role === "user" || line.role === "assistant") {
        push(line.role, line.text);
      } else if (line.speaker === "me" || line.speaker === "them") {
        push("user", line.original);
        push("assistant", line.translation);
      }
    }
  }
  const scenario = (cleanNote(raw.scenario) || cleanNote(raw.guidance)).slice(0, SCENARIO_MAX_CHARS).trim();
  const terms = parseTerms(raw.terms);
  return {
    profile: parseInterpreterProfile(raw.profile),
    history: history.slice(-HISTORY_MAX_LINES),
    ...(scenario ? { scenario } : {}),
    ...(terms.length > 0 ? { terms } : {}),
    ...(raw.early === true ? { early: true as const } : {}),
  };
}
