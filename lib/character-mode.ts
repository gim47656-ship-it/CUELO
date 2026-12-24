import { readFileSync } from "node:fs";
import { mkdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { writePrivateFileAtomicSync } from "./atomic-file";

/**
 * 「기본 / 사무실 모드」 얼굴 세트. 서버(PC) 전체에 하나뿐인 설정이라 omp 설정이 아니라
 * `<agentDir>/cuelo-character-mode.json` 에 둔다. 사무실 모드의 얼굴은 실존 인물에서
 * 영감을 얻을 수 있으므로 저장소·`public/`이 아니라 `<agentDir>/characters-office/` 에만 있고,
 * 이 모듈과 `/api/office-characters/` 라우트만 그 폴더를 읽는다.
 */

export type CharacterMode = "default" | "office";

export const CHARACTER_MODE_FILE_NAME = "cuelo-character-mode.json";
export const OFFICE_DIR_NAME = "characters-office";
export const OFFICE_ROSTER_FILE_NAME = "roster.json";
const OFFICE_ASSET_ROUTE = "/api/office-characters/";
/** 기본 계정 자리의 별칭. 사무실 별칭은 이 중 어느 것과도 같을 수 없다. */
const BUILTIN_ALIASES: readonly string[] = [
  "YUKI(유키)", "ISANA(이사나)", "MIO(미오)", "RIN(린)", "MITSU(미츠)", "HIKARI(히카리)", "NAGI(나기)",
];
/**
 * 사무실 얼굴이 대신 앉을 수 있는 자리(MITSU 제외). 나머지 자리는 두 모드 모두 기본이다.
 * 이 순서가 자리 사이 충돌을 가리는 우선순위다.
 */
export const OFFICE_SEAT_ALIASES = ["YUKI(유키)", "ISANA(이사나)", "MIO(미오)", "RIN(린)", "NAGI(나기)"] as const;

export interface OfficeSeatPayload {
  /** 대신 앉는 기본 자리의 별칭(`YUKI(유키)`). */
  seat: string;
  id: string;
  alias: string;
  faceUrl: string;
}

export interface CharacterModePayload {
  mode: CharacterMode;
  /** 이 PC에 사무실 얼굴 세트가 있는지. 모드와 무관하게 설정 화면의 안내에 쓴다. */
  rosterAvailable: boolean;
  /** 사무실 모드일 때만 채운다. 기본 모드에서는 비어 있어 화면이 기존과 같다. */
  seats: OfficeSeatPayload[];
}

export function characterModePath(agentDir: string): string {
  return path.join(agentDir, CHARACTER_MODE_FILE_NAME);
}

export function officeDir(agentDir: string): string {
  return path.join(agentDir, OFFICE_DIR_NAME);
}

/** 파일이 없거나 읽을 수 없거나 모르는 값이면 기본 모드다. */
export function readCharacterMode(agentDir: string): CharacterMode {
  try {
    return asRecord(JSON.parse(readFileSync(characterModePath(agentDir), "utf8").replace(/^\uFEFF/, "")))?.mode === "office" ? "office" : "default";
  } catch {
    return "default";
  }
}

export async function writeCharacterMode(agentDir: string, mode: CharacterMode): Promise<void> {
  await mkdir(agentDir, { recursive: true });
  writePrivateFileAtomicSync(characterModePath(agentDir), `${JSON.stringify({ mode })}\n`);
}

const ASSET_CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".webp": "image/webp",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
};

/** 상대 경로 문자열을 `/` 조각으로 나눈다. 비었거나 절대·역슬래시·`..`·숨김 조각이 있으면 null. */
function safeSegments(relative: string): string[] | null {
  if (relative === "" || relative.includes("\\") || relative.includes("\0")) return null;
  const segments = relative.split("/");
  return segments.every((segment) => segment !== "" && !segment.startsWith(".")) ? segments : null;
}

/**
 * `characters-office/` 아래 파일의 실제 경로. 조각 검증 뒤 `realpath` 로 풀어 심볼릭 링크가
 * 폴더 밖을 가리키면 거절한다. 허용 확장자가 아니거나 일반 파일이 아니면 null.
 * 예전 프로필에 남은 `stickers/` 그림은 더 쓰지 않으므로 내주지 않는다.
 */
export async function resolveOfficeAsset(
  agentDir: string,
  relative: string,
): Promise<{ file: string; contentType: string } | null> {
  const segments = safeSegments(relative);
  if (!segments || segments.includes("stickers")) return null;
  const contentType = ASSET_CONTENT_TYPES[path.extname(segments[segments.length - 1]).toLowerCase()];
  if (!contentType) return null;
  try {
    const root = await realpath(officeDir(agentDir));
    const file = await realpath(path.join(root, ...segments));
    if (!file.startsWith(root + path.sep)) return null;
    return (await stat(file)).isFile() ? { file, contentType } : null;
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** `characters-office/` 안의 json 파일(같은 realpath 포함 검사를 지난 것만)을 읽는다. 어긋나면 null. */
async function readOfficeJson(agentDir: string, relative: string): Promise<unknown> {
  const asset = await resolveOfficeAsset(agentDir, relative);
  if (!asset || !asset.contentType.startsWith("application/json")) return null;
  try {
    return JSON.parse((await readFile(asset.file, "utf8")).replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** 따옴표·대괄호·꺾쇠·줄바꿈이 든 별칭은 화면 문구를 깨뜨릴 수 있어 거절한다. */
const MAX_ALIAS_LENGTH = 64;
const UNSAFE_ALIAS = /["'`\u201C\u201D\u2018\u2019<>\[\]\r\n]/;

/** 로스터 한 항목을 검증해 화면용으로 만든다. 하나라도 어긋나면 null — 그 자리는 기본으로 남는다. */
async function buildSeat(agentDir: string, seat: string, raw: unknown): Promise<OfficeSeatPayload | null> {
  const entry = asRecord(raw);
  if (!entry) return null;
  const id = text(entry.id);
  const alias = text(entry.alias);
  const face = text(entry.face);
  if (!id || !ID_PATTERN.test(id) || !alias || alias.length > MAX_ALIAS_LENGTH || UNSAFE_ALIAS.test(alias) || !face) return null;
  if (BUILTIN_ALIASES.includes(alias)) return null;
  if (!(await resolveOfficeAsset(agentDir, face))) return null;
  return { seat, id, alias, faceUrl: OFFICE_ASSET_ROUTE + face.split("/").map(encodeURIComponent).join("/") };
}

/**
 * 로스터를 읽는다. 파일이 없거나 깨졌으면 빈 목록이고, 사무실 자리(`OFFICE_SEAT_ALIASES`) 밖의 항목은 무시한다.
 * 이미 채택된 자리와 별칭(소문자)이나 id가 겹치면 뒤 자리 항목이 무효다 — 앞 자리가 이긴다.
 */
export async function readOfficeSeats(agentDir: string): Promise<OfficeSeatPayload[]> {
  const seats = asRecord(asRecord(await readOfficeJson(agentDir, OFFICE_ROSTER_FILE_NAME))?.seats);
  if (!seats) return [];
  const accepted: OfficeSeatPayload[] = [];
  for (const seatAlias of OFFICE_SEAT_ALIASES) {
    if (!Object.hasOwn(seats, seatAlias)) continue;
    const seat = await buildSeat(agentDir, seatAlias, seats[seatAlias]);
    if (!seat || accepted.some((other) => other.id === seat.id || other.alias.toLowerCase() === seat.alias.toLowerCase())) continue;
    accepted.push(seat);
  }
  return accepted;
}

/** 사무실 모드여도 자리가 하나도 유효하지 않으면 기본과 같다 — 사용자에게 오류를 내지 않는다. */
export async function readCharacterModePayload(agentDir: string): Promise<CharacterModePayload> {
  const mode = readCharacterMode(agentDir);
  const seats = await readOfficeSeats(agentDir);
  return { mode, rosterAvailable: seats.length > 0, seats: mode === "office" ? seats : [] };
}
