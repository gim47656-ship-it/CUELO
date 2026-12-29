import type { FileHandle } from "node:fs/promises";

const READ_BYTES = 512 * 1024;

/** Visit LF-delimited bytes up to the size observed at open. The buffer is borrowed until the callback returns.
 * A final record without an LF is still visible. Returning false stops before the next read. */
export async function readTranscriptLines(
  handle: FileHandle, size: number, visit: (line: Buffer, terminated: boolean) => boolean, signal?: AbortSignal,
) {
  const chunk = Buffer.allocUnsafe(Math.min(READ_BYTES, size));
  let carry: Buffer[] = [];
  for (let position = 0; position < size;) {
    if (signal?.aborted) return;
    const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, size - position), position);
    if (signal?.aborted || !bytesRead) return;
    position += bytesRead;
    const bytes = chunk.subarray(0, bytesRead);
    let next = 0;
    for (let newline = bytes.indexOf(10); newline >= 0; newline = bytes.indexOf(10, next)) {
      let line = bytes.subarray(next, newline);
      next = newline + 1;
      if (carry.length) {
        line = Buffer.concat([...carry, line]);
        carry = [];
      }
      if (!visit(line, true)) return;
    }
    // Only copy an unfinished line. A read can split a multi-byte character.
    if (next < bytes.length) carry.push(Buffer.from(bytes.subarray(next)));
  }
  if (carry.length) visit(Buffer.concat(carry), false);
}
