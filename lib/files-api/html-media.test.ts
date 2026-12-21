import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { GET } from "@/app/api/files/[...path]/route";
import { rejectUnauthorizedRequest } from "../api-request-guard";
import { encodeFilePathForApi, normalizeFilePathSlashes } from "../file-paths";
import { htmlMediaPreview, validMediaTicket } from "./html-media";
import { filePathFromSegments } from "./path";

const origin = "http://localhost:30163";

test("only real local media attributes are rewritten, including poster and source", () => {
  const untouched = `<img src="https://example.com/a.png"><img src="//cdn.example.com/a.png"><video src="javascript:x.mp4"></video><audio src="data:audio/wav,foo.wav"></audio><script>const tag='<img src="other.png">'</script><a href="orig.mp4">link</a>`;
  const result = htmlMediaPreview(`<video src="./improved.mp4" poster="poster.jpg"><source src="orig.mp4"></video><img src="thumb.png"><audio src="../sound.mp3"></audio>${untouched}`, "/project/out/report.html", "a&b", origin);
  expect(result).toEndWith(untouched);
  for (const path of ["out/improved.mp4", "out/poster.jpg", "out/orig.mp4", "out/thumb.png", "sound.mp3"]) {
    expect(result).toContain(`${origin}/api/files/project/${path}?type=read&amp;sessionId=a%26b&amp;mediaTicket=`);
  }
});

test("relative paths in projects named like API routes and literal percent signs", () => {
  const result = htmlMediaPreview('<video src="100%.mp4"></video><img src="/api/icon.png">', "/api/output/report.html", null, origin);
  expect(result).toContain("/api/files/api/output/100%25.mp4?type=read");
  expect(result).toContain('<img src="/api/icon.png">');
  const app = '<img src="/./_next/static/media/logo.png"><img src="/a/../api/icon.png">';
  expect(htmlMediaPreview(app, "/project/report.html", null, origin)).toBe(app);
});

test("UNC media survives routing and signature verification", () => {
  const html = htmlMediaPreview('<video src="a.mp4"></video>', "//server/share/report.html", null, origin);
  const url = new URL(html.split('"')[1].replaceAll("&amp;", "&"));
  const path = filePathFromSegments(url.pathname.slice("/api/files/".length).split("/").map(decodeURIComponent));
  expect(path).toBe("//server/share/a.mp4");
  expect(validMediaTicket(url.searchParams.get("mediaTicket") ?? "", path, null)).toBe(true);
});

test("HTML base URLs, escaped filenames and native local loading", () => {
  const external = '<base href="https://cdn.example.com/videos/"><video crossorigin src="original.mp4"></video>';
  expect(htmlMediaPreview(external, "/project/report.html", null, origin)).toBe(external);
  const network = external.replace("https:", "");
  expect(htmlMediaPreview(network, "/project/report.html", null, origin)).toBe(network);
  const html = '<base href="./out/"><video crossorigin="anonymous"><source src="file:///project/take%231.mp4"></video><img crossorigin src="x.png">';
  const result = htmlMediaPreview(html, "/project/report.html", null, origin);
  expect(result).toContain("/api/files/project/take%231.mp4?type=read");
  expect(result).toContain("/api/files/project/out/x.png?type=read");
  expect(result).not.toContain("crossorigin");
});

test("opaque native loads require the original file, session, ticket, and allowed root", async () => {
  const dir = mkdtempSync(join(tmpdir(), "preview-"));
  const root = join(dir, "project");
  const saved = globalThis.__ompAllowedRootsCache;
  try {
    mkdirSync(root);
    const html = '<video src="a%20b.mp4"></video><img src="../outside.png">';
    writeFileSync(join(root, "report.html"), html);
    writeFileSync(join(root, "a b.mp4"), "abcd");
    writeFileSync(join(dir, "outside.png"), "outside");
    globalThis.__ompAllowedRootsCache = { roots: new Set([normalizeFilePathSlashes(root)]), expiresAt: Infinity };
    const options = { file: join(dir, "absent.json"), env: { NODE_ENV: "test" } } as const;
    async function read(url: string, headers: Record<string, string>) {
      const req = new NextRequest(url, { headers: { host: "localhost:30163", ...headers } });
      const path = req.nextUrl.pathname.slice("/api/files/".length).split("/").map(decodeURIComponent);
      return (await rejectUnauthorizedRequest(req, req.nextUrl.pathname, options)) ?? GET(req, { params: Promise.resolve({ path }) });
    }
    const report = await read(`${origin}/api/files/${encodeFilePathForApi(root)}/report.html?type=read&sessionId=fixture`, { "x-cuelo-preview-origin": origin });
    const data = await report.json();
    expect(data.content).toBe(html);
    const [video, outside] = Array.from(String(data.preview).matchAll(/src="([^"]+)"/g), m => m[1].replaceAll("&amp;", "&"));
    const media = { "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "video", range: "bytes=1-2" };
    const response = await read(video, media);
    expect(response.status).toBe(206);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await response.text()).toBe("bc");
    const now = Date.now;
    try {
      Date.now = () => now() + 7_201_000;
      const seek = await read(video, { ...media, range: "bytes=3-" });
      expect(seek.status).toBe(206);
      expect(await seek.text()).toBe("d");
      Date.now = () => now() + 4 * 60 * 60 * 1000;
      expect((await read(video, media)).status).toBe(403);
      const extended = video.replace(/mediaTicket=\d+/, `mediaTicket=${Date.now() + 60_000}`);
      expect((await read(extended, media)).status).toBe(403);
    } finally {
      Date.now = now;
    }
    for (const url of [outside, video.replace("fixture", "another"), video.replace(".mp4", "2.mp4"), video.split("&mediaTicket")[0], video + "x", video.replace("type=read", "type=download")]) {
      expect((await read(url, media)).status).toBe(403);
    }
    expect((await read(video, { ...media, "sec-fetch-dest": "empty" })).status).toBe(403);
    expect((await read(video, { ...media, origin: "https://unrelated.example" })).status).toBe(403);
  } finally {
    globalThis.__ompAllowedRootsCache = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});
