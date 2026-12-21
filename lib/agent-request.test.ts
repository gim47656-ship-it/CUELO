import { expect, test } from "bun:test";
import { readAgentRequest } from "./agent-request";

function request(chunks: Uint8Array[]): Request {
  const queue = [...chunks];
  return new Request("http://127.0.0.1:30141/api/agent/x", {
    method: "POST",
    body: new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = queue.shift();
        if (next) controller.enqueue(next);
        else controller.close();
      },
    }),
    duplex: "half",
  } as RequestInit);
}

/** Split `bytes` into chunks of `size` bytes, so multi-byte UTF-8 sequences straddle chunk boundaries. */
function split(bytes: Uint8Array, size: number): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += size) chunks.push(bytes.subarray(offset, offset + size));
  return chunks;
}

test("decoding matches Request.json() for attachments, a BOM, split UTF-8 sequences and invalid bytes", async () => {
  const image = { type: "image", data: Buffer.from(Array.from({ length: 4096 }, (_, i) => i % 256)).toString("base64"), mimeType: "image/png" };
  const json = JSON.stringify({ type: "prompt", message: "한글 문서 🧪 \u2028 끝", images: [image, image] });
  const utf8 = new TextEncoder().encode(json);
  const variants = [
    utf8,
    new Uint8Array([0xef, 0xbb, 0xbf, ...utf8]),
    new Uint8Array([...utf8.subarray(0, 30), 0xff, ...utf8.subarray(30)]),
  ];
  for (const bytes of variants) {
    const expected = await new Request("http://x/", { method: "POST", body: bytes }).json();
    for (const size of [1, 2, 3, 5, 4096]) {
      expect(await readAgentRequest(request(split(bytes, size)))).toEqual({ ok: true, body: expected });
    }
  }
});
