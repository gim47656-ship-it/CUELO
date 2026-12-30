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

/** Newest block first, with complete JSONL records in their original order within each block.
 * Keep a split line as bytes: neither a UTF-8 character nor a long tool result is a boundary. */
export async function* readTranscriptTail(handle: FileHandle, size: number, signal?: AbortSignal) {
  let carry = Buffer.alloc(0);
  while (size > 0) {
    signal?.throwIfAborted();
    const length = Math.min(size, Math.max(64 * 1024, carry.length));
    const block = Buffer.allocUnsafe(length + carry.length);
    size -= length;
    const { bytesRead } = await handle.read(block, 0, length, size);
    signal?.throwIfAborted();
    if (bytesRead !== length) throw new Error("Incomplete session read");
    carry.copy(block, length);
    const cut = size ? block.indexOf(10) : -1;
    if (cut < 0 && size) {
      carry = block;
      continue;
    }
    if (cut + 1 < block.length) yield block.subarray(cut + 1);
    carry = block.subarray(0, Math.max(cut, 0));
  }
}
