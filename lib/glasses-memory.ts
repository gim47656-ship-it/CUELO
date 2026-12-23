import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import { writePrivateFileAtomic } from "./atomic-file";
import type { LiveTranscriptRole } from "./live-types";

/**
 * 안경 비서가 통화가 끝나도 기억하는 것. 사용자가 기억하라고 한 사실·메모와 최근 대화 몇 줄뿐이고,
 * `<agentDir>/cuelo-glasses-memory.json` 한 파일(본인만 읽기)에 둔다. 사진은 저장하지 않는다.
 */
export const GLASSES_MEMORY_FILE = "cuelo-glasses-memory.json";
export const FACT_LIMIT = 200;
export const FACT_CHARS = 300;
const TURN_LIMIT = 40;
const TURN_CHARS = 400;
const TURN_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export interface GlassesFact { id: number; text: string; at: number }
export interface GlassesTurn { role: LiveTranscriptRole; text: string; at: number }
/** `nextId` only grows, so a deleted memory's number never comes to mean another one. */
export interface GlassesMemory { nextId: number; facts: GlassesFact[]; turns: GlassesTurn[] }
export const emptyMemory = (): GlassesMemory => ({ nextId: 1, facts: [], turns: [] });

declare global {
  // Next bundles routes separately; one queue keeps read-modify-write cycles from losing updates.
  // CUELO serves an agent folder from one `next start` process, so an in-process queue is enough.
  var __glassesMemoryTail: Promise<unknown> | undefined;
}

function isEntry(value: unknown): value is { text: string; at: number } {
  return typeof value === "object" && value !== null && "text" in value && typeof value.text === "string" && "at" in value && typeof value.at === "number";
}
const isId = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;
const isFact = (value: unknown): value is GlassesFact => isEntry(value) && "id" in value && isId(value.id);
const isTurn = (value: unknown): value is GlassesTurn => isEntry(value) && "role" in value && (value.role === "user" || value.role === "assistant");

/** A missing file is an empty memory; an unreadable one throws, so it is never overwritten. */
export async function readGlassesMemory(now = Date.now()): Promise<GlassesMemory> {
  let raw: Uint8Array;
  try {
    raw = await readFile(path.join(getAgentDir(), GLASSES_MEMORY_FILE));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyMemory();
    throw error;
  }
  const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)) as Partial<Record<keyof GlassesMemory, unknown>> | null;
  const nextId = parsed?.nextId;
  if (!isId(nextId) || !Array.isArray(parsed?.facts) || !Array.isArray(parsed.turns) || !parsed.facts.every(isFact) || !parsed.turns.every(isTurn)
    || parsed.facts.some(({ id }) => id >= nextId) || new Set(parsed.facts.map(({ id }) => id)).size !== parsed.facts.length) {
    throw new Error("Glasses memory file is damaged");
  }
  return { nextId, facts: parsed.facts, turns: parsed.turns.filter((turn) => now - turn.at < TURN_AGE_MS) };
}

/** An aborted `signal` drops a change that has not started yet. */
function update<T>(change: (memory: GlassesMemory) => T, signal?: AbortSignal): Promise<T> {
  const run = (globalThis.__glassesMemoryTail ?? Promise.resolve()).then(async () => {
    const memory = await readGlassesMemory();
    signal?.throwIfAborted();
    const result = change(memory);
    await mkdir(getAgentDir(), { recursive: true });
    await writePrivateFileAtomic(path.join(getAgentDir(), GLASSES_MEMORY_FILE), `${JSON.stringify(memory)}\n`);
    return result;
  });
  globalThis.__glassesMemoryTail = run.catch(() => undefined);
  return run;
}

export function rememberFact(text: string, signal?: AbortSignal): Promise<GlassesFact> {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean || clean.length > FACT_CHARS) return Promise.reject(new Error(`A memory must be 1 to ${FACT_CHARS} characters`));
  return update((memory) => {
    const known = memory.facts.find((fact) => fact.text === clean);
    if (known) return known;
    if (memory.facts.length >= FACT_LIMIT) throw new Error("Memory is full; ask the user what to forget first");
    if (!isId(memory.nextId + 1)) throw new Error("Memory numbers are used up");
    const fact = { id: memory.nextId++, text: clean, at: Date.now() };
    memory.facts.push(fact);
    return fact;
  }, signal);
}

/** Returns the facts that were removed. */
export function forgetFacts(ids: readonly number[], signal?: AbortSignal): Promise<GlassesFact[]> {
  return update((memory) => {
    const removed = memory.facts.filter(({ id }) => ids.includes(id));
    memory.facts = memory.facts.filter(({ id }) => !ids.includes(id));
    return removed;
  }, signal);
}

export function saveTurns(turns: readonly GlassesTurn[]): Promise<void> {
  return update((memory) => {
    memory.turns = [...memory.turns, ...turns.map((turn) => ({ ...turn, text: turn.text.slice(0, TURN_CHARS) }))].slice(-TURN_LIMIT);
  });
}
