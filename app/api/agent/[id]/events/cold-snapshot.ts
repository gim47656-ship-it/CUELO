import { open } from "node:fs/promises";
import { SessionManager } from "@oh-my-pi/pi-coding-agent";
import { sessionEntryLeafId, type SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { buildSessionContext } from "@/lib/session-reader";

const TAIL_CHUNK_BYTES = 64 * 1024;

/**
 * Active leaf of a saved session, read from its last line only (the SDK replays that line to pick
 * the leaf). `null` means no entries yet; `undefined` means the tail is not one complete entry.
 */
export async function readSavedLeafId(filePath: string): Promise<string | null | undefined> {
  const file = await open(filePath, "r").catch(() => undefined);
  if (!file) return undefined;
  try {
    let position = (await file.stat()).size;
    // Chunks of the last line, newest first. Each byte is read and scanned once.
    const chunks: Buffer[] = [];
    while (position > 0) {
      const length = Math.min(TAIL_CHUNK_BYTES, position);
      position -= length;
      let chunk = Buffer.alloc(length);
      await file.read(chunk, 0, length, position);
      if (!chunks.length) {
        let end = chunk.length;
        while (end > 0 && (chunk[end - 1] === 0x0a || chunk[end - 1] === 0x0d || chunk[end - 1] === 0x20)) end--;
        if (end === 0) continue;
        chunk = chunk.subarray(0, end);
      }
      const newline = chunk.lastIndexOf(0x0a);
      chunks.push(newline < 0 ? chunk : chunk.subarray(newline + 1));
      if (newline >= 0) break;
    }
    if (!chunks.length) return null;
    const entry = JSON.parse(Buffer.concat(chunks.reverse()).toString("utf8")) as SessionEntry | { type: "session" };
    return entry.type === "session" ? null : sessionEntryLeafId(entry as SessionEntry);
  } catch {
    return undefined;
  } finally {
    await file.close();
  }
}

/** The snapshot a live wrapper would publish for this saved session, without starting one. */
export async function readSavedSnapshot(filePath: string): Promise<{ entryId: string; context: ReturnType<typeof buildSessionContext> } | null> {
  const manager = await SessionManager.open(filePath);
  try {
    const entryId = manager.getLeafId();
    if (!entryId) return null;
    return {
      entryId,
      context: buildSessionContext(manager.getEntries() as never, entryId, {
        deferThinking: true,
        deferToolResultImages: true,
        cwd: manager.getCwd(),
      }),
    };
  } finally {
    await manager.close();
  }
}
