import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { MAX_AGENT_REQUEST_BYTES } from "@/lib/agent-request";
import { getRpcSession } from "@/lib/rpc-manager";
import { POST } from "./route";

const root = mkdtempSync(join(tmpdir(), "cuelo-agent-id-"));
const previousAgentDir = getAgentDir();
beforeAll(() => setAgentDir(join(root, "agent")));
afterAll(() => {
  setAgentDir(previousAgentDir);
  rmSync(root, { recursive: true, force: true });
});

const id = "00000000-0000-4000-8000-000000000000";
const encoder = new TextEncoder();

async function send(body: BodyInit | null, headers: Record<string, string> = {}) {
  const response = await POST(new Request(`http://127.0.0.1:30141/api/agent/${id}`, {
    method: "POST",
    headers: { host: "127.0.0.1:30141", "content-type": "application/json", ...headers },
    body,
    duplex: "half",
  } as RequestInit), { params: Promise.resolve({ id }) });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

/** A chunked (no Content-Length) JSON body `head + "a"* + tail` of exactly `bytes` bytes, sent in 1 MiB chunks. */
function chunkedJson(head: string, tail: string, bytes: number): ReadableStream<Uint8Array> {
  const parts = [encoder.encode(head)];
  const filler = encoder.encode("a".repeat(1 << 20));
  for (let left = bytes - encoder.encode(head).byteLength - tail.length; left > 0; left -= filler.byteLength) {
    parts.push(left >= filler.byteLength ? filler : filler.subarray(0, left));
  }
  parts.push(encoder.encode(tail));
  return new ReadableStream({
    pull(controller) {
      const next = parts.shift();
      if (next) controller.enqueue(next);
      else controller.close();
    },
  });
}

const notFound = { error: "Session not found", code: "prompt_rejected", accepted: false };
const tooLarge = { error: "Request body must be 100MB or smaller", code: "request_too_large", accepted: false, limitBytes: MAX_AGENT_REQUEST_BYTES };

test("a chunked body of exactly the limit is parsed and reaches the session lookup; one byte more is 413", async () => {
  const head = '{"type":"prompt","message":"';
  expect(await send(chunkedJson(head, '"}', MAX_AGENT_REQUEST_BYTES))).toEqual({ status: 404, body: notFound });
  expect(await send(chunkedJson(head, '"}', MAX_AGENT_REQUEST_BYTES + 1))).toEqual({ status: 413, body: tooLarge });
});

test("an endless chunked body stops being read just past the limit", async () => {
  let pulled = 0;
  const chunk = new Uint8Array(1 << 20).fill(0x20);
  const endless = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled += chunk.byteLength;
      controller.enqueue(chunk);
    },
  });
  expect(await send(endless)).toEqual({ status: 413, body: tooLarge });
  expect(pulled).toBeLessThanOrEqual(MAX_AGENT_REQUEST_BYTES + 4 * chunk.byteLength);
});

test("a declared Content-Length over the limit is 413 before the body is read", async () => {
  expect(await send('{"type":"prompt","message":"hi"}', { "content-length": String(MAX_AGENT_REQUEST_BYTES + 1) }))
    .toEqual({ status: 413, body: tooLarge });
});

test("parse errors and type errors are 400s with distinct codes and start no session", async () => {
  const invalidJson = { error: "Request body must be valid JSON", code: "invalid_json", accepted: false };
  const invalidRequest = { error: "Request body must be a JSON object with a string type", code: "invalid_request", accepted: false };
  for (const body of ['{"type":"prompt"', "", "not json"]) {
    expect(await send(body)).toEqual({ status: 400, body: invalidJson });
  }
  for (const body of ["null", "[]", '"prompt"', "42", '{"message":"hi"}', '{"type":1}']) {
    expect(await send(body)).toEqual({ status: 400, body: invalidRequest });
  }
  expect(getRpcSession(id)).toBeUndefined();
});

test("a prompt with image attachments still reaches the session lookup", async () => {
  const image = { type: "image", data: Buffer.alloc(3 * 1024 * 1024, 7).toString("base64"), mimeType: "image/png" };
  const body = JSON.stringify({ type: "prompt", message: "사진 설명 ✓", images: Array.from({ length: 10 }, () => image) });
  expect(await send(body)).toEqual({ status: 404, body: notFound });
});
