import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";

export function scopeGrantDirectory(profile: string): string {
  return join(profile, "maker-scope-grants");
}

export function grantPath(profile: string, sessionId: string): string {
  return join(scopeGrantDirectory(profile), createHash("sha256").update(sessionId).digest("hex") + ".json");
}

// Read the complete dispatch receipt, but only a prefix of the potentially large transcript.
function readIdentity(path: string, kind: "grant" | "header"): string {
  if (realpathSync(path) !== path) throw new Error("Indirect Maker identity path");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("Invalid Maker identity file");
    if (kind === "grant") return readFileSync(fd, "utf8");
    const bytes = Buffer.allocUnsafe(64 * 1024);
    const length = readSync(fd, bytes, 0, bytes.length, 0);
    // Never parse a partial line as identity evidence, even if its prefix is valid JSON.
    const end = bytes.subarray(0, length).lastIndexOf(10);
    if (end < 0) throw new Error("Incomplete Maker header");
    return bytes.toString("utf8", 0, end);
  } finally {
    closeSync(fd);
  }
}

/** Only the dispatcher's persisted grant and its direct task fork can establish parentage. */
export function isDirectMaker(profile: string, parentFile: string, parentId: string, childId: string, cwd: string): boolean {
  try {
    const grant = JSON.parse(readIdentity(grantPath(profile, childId), "grant"));
    if (grant.parentSessionId !== parentId || grant.sessionId !== childId || grant.cwd !== cwd ||
        !Array.isArray(grant.owned) || !grant.owned.length || !grant.id || basename(grant.id) !== grant.id ||
        !parentFile.endsWith(".jsonl") || grant.file !== join(parentFile.slice(0, -6), `${grant.id}.jsonl`)) return false;
    const [first, second] = readIdentity(grant.file, "header").split("\n", 2);
    const entry = JSON.parse(first);
    const header = entry.type === "title" ? JSON.parse(second) : entry;
    return header.type === "session" && header.forkTrigger === "task" && header.id === childId &&
      header.parentSession === parentFile && header.cwd === cwd;
  } catch {
    // Missing, stale or malformed proof never grants a cross-session handover.
    return false;
  }
}
