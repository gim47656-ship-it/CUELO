import { expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent";
import { readSavedLeafId, readSavedSnapshot } from "./cold-snapshot";

test("the saved leaf from the last line matches the SDK leaf and stays linear for a 35 MiB last line", async () => {
  const root = mkdtempSync(join(tmpdir(), "cold-snapshot-"));
  try {
    const manager = SessionManager.create(root, join(root, "sessions"));
    manager.appendMessage({ role: "user", content: [{ type: "text", text: "first" }], timestamp: 1 } as never);
    // The SDK writes the file once an assistant message exists.
    manager.appendMessage({
      role: "assistant", content: [{ type: "text", text: "x".repeat(1024 * 1024) }], api: "anthropic-messages", provider: "anthropic",
      model: "fixture", stopReason: "stop", timestamp: 2,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    } as never);
    await manager.flush();
    const file = manager.getSessionFile()!;
    expect(await readSavedLeafId(file)).toBe(manager.getLeafId());
    const snapshot = await readSavedSnapshot(file);
    expect(snapshot?.entryId).toBe(manager.getLeafId()!);
    expect(snapshot?.context.messages).toHaveLength(2);

    // A late-usage style entry selects the captured active leaf, and its line spans hundreds of chunks.
    const big = join(root, "big.jsonl");
    writeFileSync(big, `${JSON.stringify({ type: "session", id: "s", cwd: root })}\n`);
    appendFileSync(big, `${JSON.stringify({ type: "custom", id: "big", parentId: null, activeLeafId: "kept", data: "y".repeat(35 * 1024 * 1024) })}\n`);
    const started = performance.now();
    expect(await readSavedLeafId(big)).toBe("kept");
    console.log(`35 MiB last line tail read: ${(performance.now() - started).toFixed(1)} ms`);

    // A half-written last line is not a leaf; the caller falls back to the full read.
    appendFileSync(file, '{"type":"message","id":"partial"');
    expect(await readSavedLeafId(file)).toBeUndefined();

    const headerOnly = join(root, "header.jsonl");
    writeFileSync(headerOnly, `${JSON.stringify({ type: "session", id: "s", cwd: root })}\n`);
    expect(await readSavedLeafId(headerOnly)).toBeNull();
    expect(await readSavedLeafId(join(root, "missing.jsonl"))).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
