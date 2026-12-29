import { open, stat, type FileHandle } from "node:fs/promises";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { readSpawnBrief } from "../harness-contracts/spawn-brief.mjs";
import { commandCanMiss, failureOutput } from "../native/workload";
import { requestPreview } from "../request-preview";
import { RUN_ROLE_PURPOSES, type RunRolePurpose } from "../run-xray-types";
import { fileVersion } from "../session-response-cache";
import { toolNonSuccess, type ToolNonSuccess } from "../tool-outcome";
import { readTranscriptLines } from "./lines";

type Dispatch = { agent: string; purpose: RunRolePurpose | null };
type Failure = ToolNonSuccess | ReturnType<typeof failureOutput>;

function purposeOf(item: object) {
  const field = readSpawnBrief(item)?.split("\n").find(line => /^\s*PURPOSE:\s*\S+\s*$/.test(line));
  const value = field?.slice(field.indexOf(":") + 1).trim();
  return RUN_ROLE_PURPOSES.find(purpose => purpose === value) ?? null;
}

// Only records that can affect a run. Match ASCII on the original bytes so a
// long successful tool result need not be decoded as UTF-8 or parsed as JSON.
const CANDIDATE = /"(?:user|refused|scriptError|thinking_level_change|model_usage)"|"name"\s*:\s*"(?:bash|task)"|"isError"\s*:\s*true/;

/** A scan holds compact metadata, never raw commands or tool output. Consumers of an older scan may still be active. */
export class TranscriptScan {
  readonly titles: Map<string, string>;
  readonly effortTimeline: { at: number; level: string }[];
  readonly roleMap: Map<string, Dispatch>;
  readonly helperEntries: Map<string, { purpose: string; role: string | null }>;
  private readonly failures: Map<string, Failure>;
  private readonly checks: Set<string>;

  constructor(previous?: TranscriptScan) {
    this.titles = new Map(previous?.titles);
    this.effortTimeline = previous?.effortTimeline.slice() ?? [];
    this.roleMap = new Map(previous?.roleMap);
    this.helperEntries = new Map(previous?.helperEntries);
    this.failures = new Map(previous?.failures);
    this.checks = new Set(previous?.checks);
  }

  // A command and its result can be on opposite sides of an append, or even arrive out of order.
  toolError(id: string) {
    const reason = this.failures.get(id);
    if (reason !== "checkCommand") return reason;
    return this.checks.has(id) ? "noMatch" : "failed";
  }

  push(line: Buffer) {
    if (!CANDIDATE.test(line.toString("latin1"))) return;
    let entry: unknown;
    try {
      entry = JSON.parse(line.toString("utf8"));
    } catch {
      return; // An incomplete record can become readable on the next scan.
    }
    if (!isRecord(entry)) return;
    if (entry.type === "thinking_level_change") {
      const at = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
      if (typeof entry.thinkingLevel === "string" && entry.thinkingLevel && Number.isFinite(at)) {
        this.effortTimeline.push({ at, level: entry.thinkingLevel });
      }
      return;
    }
    if (entry.type === "model_usage" && typeof entry.id === "string" && entry.id) {
      this.helperEntries.set(entry.id, {
        purpose: typeof entry.purpose === "string" && entry.purpose ? entry.purpose : "?",
        role: typeof entry.role === "string" && entry.role ? entry.role : null,
      });
      return;
    }
    if (entry.type !== "message" || !isRecord(entry.message)) return;
    const message = entry.message;
    const content = message.content;
    if (message.role === "user") {
      const text = typeof content === "string" ? content : Array.isArray(content)
        ? content.find(block => block?.type === "text" && typeof block.text === "string")?.text : undefined;
      if (typeof entry.id === "string" && typeof text === "string") {
        this.titles.set(entry.id, requestPreview(text).replace(/\s+/g, " ").trim().slice(0, 120).replace(/[\uD800-\uDBFF]$/, ""));
      }
    } else if (message.role === "toolResult") {
      const outcome = toolNonSuccess(message);
      if (!outcome || typeof message.toolCallId !== "string") return;
      if (outcome !== "failed") {
        this.failures.set(message.toolCallId, outcome);
        return;
      }
      const texts: string[] = [];
      if (Array.isArray(content)) for (const block of content) {
        if (block?.type === "text" && typeof block.text === "string") texts.push(block.text);
      }
      this.failures.set(message.toolCallId, failureOutput(typeof message.toolName === "string" ? message.toolName : "", texts.join("\n")));
    } else if (Array.isArray(content)) {
      for (const call of content) {
        if (call?.type !== "toolCall" || !isRecord(call.arguments)) continue;
        const args = call.arguments;
        if (call.name === "bash" && typeof call.id === "string" && typeof args.command === "string") {
          if (commandCanMiss(args.command)) this.checks.add(call.id);
          else this.checks.delete(call.id);
        } else if (call.name === "task") {
          for (const item of Array.isArray(args.tasks) ? args.tasks : [args]) {
            if (!isRecord(item) || typeof item.name !== "string" || !item.name) continue;
            this.roleMap.set(item.name.replace(/\.jsonl$/, ""), {
              agent: typeof item.agent === "string" ? item.agent : "", purpose: purposeOf(item),
            });
          }
        }
      }
    }
  }
}

interface Snapshot {
  prefix: TranscriptScan;
  visible: TranscriptScan;
  bytes: number;
  checksum: number | bigint;
}

// Validate every old byte before reusing a prefix. A session can be rewritten in
// place and grow in the same update. Never resume after an unterminated record.
async function project(handle: FileHandle, size: number, previous?: Snapshot): Promise<Snapshot> {
  let scan = previous && previous.bytes > 0 && previous.bytes <= size ? null : new TranscriptScan();
  let provisional: TranscriptScan | undefined;
  let checksum: number | bigint = 0;
  let position = 0;
  await readTranscriptLines(handle, size, (line, terminated) => {
    if (!terminated) {
      if (!scan) return false; // The old newline boundary no longer exists.
      provisional = new TranscriptScan(scan);
      provisional.push(line);
      return true;
    }
    position += line.length + 1;
    checksum = Bun.hash(line, checksum);
    if (scan) scan.push(line);
    else if (previous && position >= previous.bytes) {
      if (position !== previous.bytes || checksum !== previous.checksum) return false;
      scan = new TranscriptScan(previous.prefix);
    }
    return true;
  });
  if (!scan) return project(handle, size);
  return { prefix: scan, visible: provisional ?? scan, bytes: position, checksum };
}

async function readSnapshot(file: string, pending?: Promise<Snapshot>) {
  // A newer version may arrive before the first read completes. If it failed,
  // its caller gets the error and the newer version starts without a prefix.
  const previous = await pending?.catch(() => undefined);
  const handle = await open(file, "r");
  try {
    return await project(handle, (await handle.stat()).size, previous);
  } finally {
    await handle.close();
  }
}

const MAX_FILES = 128;
const cache = new Map<string, { version: string; reading: Promise<Snapshot> }>();

export async function scanTranscriptFile(file: string): Promise<TranscriptScan> {
  let version: string;
  try {
    version = fileVersion(await stat(file));
  } catch {
    cache.delete(file);
    return new TranscriptScan(); // Missing transcript: show unmeasured values, not invented metadata.
  }
  const hit = cache.get(file);
  cache.delete(file);
  const current = hit?.version === version ? hit : { version, reading: readSnapshot(file, hit?.reading) };
  cache.set(file, current);
  if (cache.size > MAX_FILES) cache.delete(cache.keys().next().value!);
  try {
    return (await current.reading).visible;
  } catch (error) {
    if (cache.get(file) === current) cache.delete(file);
    if (error instanceof Error && "errno" in error) return new TranscriptScan();
    throw error;
  }
}
