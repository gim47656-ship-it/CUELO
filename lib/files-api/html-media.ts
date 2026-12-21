import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { parse, type DefaultTreeAdapterMap } from "parse5";
import { encodeFilePathForApi, normalizeFilePathSlashes } from "../file-paths";
import { getMediaMime } from "../file-types";

// Both signing and verification run in the same file route. A restart invalidates old previews.
const key = randomBytes(32);
// Keep range requests working through a long recording, but not indefinitely.
const ticketLifetimeMs = 4 * 60 * 60 * 1000;

function signature(filePath: string, sessionId: string | null, expires: string) {
  return createHmac("sha256", key).update(JSON.stringify([filePath, sessionId, expires])).digest("base64url");
}

export function validMediaTicket(ticket: string, filePath: string, sessionId: string | null) {
  const match = /^(\d{13})\.([\w-]{43})$/.exec(ticket);
  if (!match || Number(match[1]) <= Date.now()) return false;
  return timingSafeEqual(Buffer.from(match[2]), Buffer.from(signature(filePath, sessionId, match[1])));
}

function mediaPath(value: string, base: URL) {
  if (/^\s*[/\\]{2}/.test(value) || /\p{Cc}/u.test(value)) return null;
  if (/^\s*[/\\]/.test(value)) {
    const route = URL.parse(value, "https://localhost/")?.pathname;
    if (route && /^\/(?:api|_next)\//i.test(route)) return null;
  }
  const url = URL.parse(/^[a-z]:[/\\]/i.test(value) ? `file:///${value}` : value, base);
  if (!url || url.protocol !== "file:") return null;
  try {
    const path = decodeURIComponent(url.pathname.replace(/%(?![\da-f]{2})/gi, "%25"));
    if (/\p{Cc}/u.test(path)) return null;
    return url.hostname ? `//${url.hostname}${path}` : path.replace(/^\/(?=[a-z]:\/)/i, "");
  } catch {
    return null;
  }
}

/** Replace only real media attributes. Preserve scripts, source lines, doctype and surrounding markup. */
export function htmlMediaPreview(html: string, filePath: string, sessionId: string | null, origin: string) {
  if (!/^https?:\/\//.test(origin) || URL.parse(origin)?.origin !== origin) return html;
  const documentUrl = new URL("file:///");
  documentUrl.pathname = normalizeFilePathSlashes(filePath).replaceAll("%", "%25");
  let base = documentUrl;
  let hasBase = false;
  const media: DefaultTreeAdapterMap["element"][] = [];
  const nativeLoads = new Set<DefaultTreeAdapterMap["element"]>();
  const edits: { start: number; end: number; text: string }[] = [];
  const pending: DefaultTreeAdapterMap["node"][] = [parse(html, { sourceCodeLocationInfo: true })];
  while (pending.length) {
    const node = pending.pop()!;
    if ("childNodes" in node) {
      for (let i = node.childNodes.length - 1; i >= 0; i--) pending.push(node.childNodes[i]);
    }
    if (!("tagName" in node)) continue;
    if (node.tagName === "base" && !hasBase) {
      const href = node.attrs.find(attr => attr.name === "href");
      if (href) {
        hasBase = true;
        const parent = /^\s*[/\\]{2}/.test(href.value) ? origin : documentUrl;
        base = URL.parse(href.value, parent) ?? documentUrl;
      }
    }
    if (["img", "video", "audio", "source"].includes(node.tagName)) media.push(node);
  }
  for (const node of media) {
    for (const { name, value } of node.attrs) {
      if (name !== "src" && !(node.tagName === "video" && name === "poster")) continue;
      const location = node.sourceCodeLocation?.attrs?.[name];
      if (!location) continue;
      // The file route, not the HTML's directory, enforces the session and realpath roots.
      const path = mediaPath(value, base);
      if (!path || !/^(image|audio|video)\//.test(getMediaMime(path) ?? "")) continue;
      const expires = String(Date.now() + ticketLifetimeMs);
      const query = new URLSearchParams({ type: "read" });
      if (sessionId) query.set("sessionId", sessionId);
      query.set("mediaTicket", `${expires}.${signature(path, sessionId, expires)}`);
      const encoded = (path.startsWith("//") ? "%2F%2F" : "") + encodeFilePathForApi(path);
      const url = `${origin}/api/files/${encoded}?${query}`;
      if (name === "src") {
        const owner = node.tagName === "source" ? node.parentNode : node;
        if (owner && "tagName" in owner) nativeLoads.add(owner);
      }
      edits.push({ start: location.startOffset, end: location.endOffset, text: `${name}="${url.replaceAll("&", "&amp;")}"` });
    }
  }
  // Local assets are display-only: don't request CORS access from the opaque frame.
  for (const node of nativeLoads) {
    const attr = node.sourceCodeLocation?.attrs?.crossorigin;
    if (attr) edits.push({ start: attr.startOffset, end: attr.endOffset, text: "" });
  }
  const parts: string[] = [];
  let offset = 0;
  for (const edit of edits.sort((a, b) => a.start - b.start)) {
    parts.push(html.slice(offset, edit.start), edit.text);
    offset = edit.end;
  }
  return parts.join("") + html.slice(offset);
}
