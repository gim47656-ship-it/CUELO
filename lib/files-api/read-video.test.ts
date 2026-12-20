import { afterAll, expect, test } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import { NextRequest } from "next/server";
import { TEXT_PREVIEW_MAX_BYTES } from "@/lib/file-types";
import { normalizeSlashes } from "@/lib/file-access";
import { encodeFilePathForApi } from "@/lib/file-paths";
import { GET } from "@/app/api/files/[...path]/route";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "files-video-"));
const video = path.join(root, "개선 영상.mp4");
const bytes = Buffer.alloc(TEXT_PREVIEW_MAX_BYTES * 2 + 17, 7);
fs.writeFileSync(video, bytes);
// The allowed roots normally come from session cwds; pin them to the fixture folder.
globalThis.__ompAllowedRootsCache = { roots: new Set([normalizeSlashes(root)]), expiresAt: Number.MAX_SAFE_INTEGER };
afterAll(() => {
  globalThis.__ompAllowedRootsCache = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

function call(type: string, headers: Record<string, string> = {}, method = "GET") {
  const url = `http://localhost/api/files/${encodeFilePathForApi(video)}?type=${type}`;
  const segments = new URL(url).pathname.replace("/api/files/", "").split("/").map(decodeURIComponent);
  return GET(new NextRequest(url, { method, headers }), { params: Promise.resolve({ path: segments }) });
}

test("a video over the text preview limit streams whole with its MIME type and range support", async () => {
  const response = await call("read");
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("video/mp4");
  expect(response.headers.get("accept-ranges")).toBe("bytes");
  expect(response.headers.get("content-length")).toBe(String(bytes.length));
  expect(response.headers.get("content-disposition")).toStartWith("inline;");
  expect((await response.arrayBuffer()).byteLength).toBe(bytes.length);
});

test("a range request on a video answers 206 with the requested slice", async () => {
  const response = await call("read", { range: "bytes=1000-1999" });
  expect(response.status).toBe(206);
  expect(response.headers.get("content-type")).toBe("video/mp4");
  expect(response.headers.get("content-range")).toBe(`bytes 1000-1999/${bytes.length}`);
  expect(response.headers.get("content-length")).toBe("1000");
  expect((await response.arrayBuffer()).byteLength).toBe(1000);
});

test("download keeps the attachment disposition and meta reports the video MIME type and size", async () => {
  const download = await call("download");
  expect(download.status).toBe(200);
  expect(download.headers.get("content-type")).toBe("video/mp4");
  expect(download.headers.get("content-disposition")).toStartWith("attachment;");
  await download.arrayBuffer();

  const meta = await call("meta");
  expect(await meta.json()).toMatchObject({ size: bytes.length, mime: "video/mp4", previewKind: null });
});

// Next.js serves HEAD with the GET handler when the route defines no HEAD (auto-implement-methods).
test("HEAD on a video read answers with the same headers", async () => {
  const response = await call("read", {}, "HEAD");
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("video/mp4");
  expect(response.headers.get("accept-ranges")).toBe("bytes");
  // The server drops a HEAD body; release the stream (and its file descriptor) the same way.
  await response.body?.cancel();
});
