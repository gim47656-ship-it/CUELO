// Vendored from oh-my-pi v19.1.1 packages/tui/src/media.ts (MIT).
/*
 * MIT License
 *
 * Copyright (c) 2025 Mario Zechner
 * Copyright (c) 2025-2026 Can Bölük
 * Copyright (c) 2026 Stencil Labs, Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
/**
 * Pictures shown in the terminal — an `<img src>` of an HTML form or an
 * assistant reply, loaded from a URL, a `data:` URI or a local file, and
 * inline `<svg>` drawings — as bytes plus a MIME type: a raster
 * (`image/png`, `image/jpeg`, `image/gif`, `image/webp`) or `image/svg+xml`.
 *
 * @example
 * const media = await loadMedia("docs/arch.png", { cwd, signal });
 * media.mime; // "image/png"
 */
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parseImageMetadata } from "@oh-my-pi/pi-utils";
import { safeOutboundFetch } from "../outbound-http";

/** An image's bytes and MIME type. */
export interface Media {
	bytes: Uint8Array;
	mime: string;
}

/** The folder local pictures must stay inside (relative paths resolve here too), and the abort for in-flight loads. */
export interface MediaOptions {
	cwd: string;
	signal?: AbortSignal;
}

/** Largest picture loaded. */
export const MAX_MEDIA_BYTES = 10 * 1024 * 1024;
/** Longest a remote picture may take to arrive. */
const FETCH_TIMEOUT_MS = 10_000;
/** Bytes read from a local picture per call. */
const FILE_CHUNK_BYTES = 64 * 1024;
const SVG_MIME = "image/svg+xml";
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

/**
 * Load an `<img src>`: an `https:` URL on a public address (redirects re-checked), a `data:` URI
 * (base64 or URL-encoded), or a file inside `cwd` named by a `file:` URL or a path (`~/`-relative,
 * absolute, or relative to `cwd`) whose real path, symlinks resolved, stays inside `cwd`.
 *
 * @throws {Error} the source cannot be read, is outside those bounds, exceeds {@link MAX_MEDIA_BYTES},
 * times out, or is not a PNG, JPEG, GIF, WebP or SVG image.
 */
export async function loadMedia(src: string, options: MediaOptions): Promise<Media> {
	const bytes = await readSource(src, options);
	if (bytes.byteLength > MAX_MEDIA_BYTES) throw new Error(`larger than ${MAX_MEDIA_BYTES >> 20} MiB`);
	const raster = parseImageMetadata(bytes.subarray(0, 64));
	if (raster) return { bytes, mime: raster.mimeType };
	const text = new TextDecoder().decode(bytes.subarray(0, 4096));
	if (/<svg[\s>]/i.test(text)) return svgMedia(new TextDecoder().decode(bytes));
	throw new Error("not a PNG, JPEG, GIF, WebP or SVG image");
}

/**
 * An `<svg>` as standalone media: the SVG namespace added when missing, and a
 * drawing sized only by its `viewBox` given that size as `width`/`height`, since
 * renderers drop a drawing without one.
 */
export function svgMedia(markup: string): Media {
	const open = /<svg\b[^>]*>/i.exec(markup)?.[0];
	if (!open) return { bytes: new TextEncoder().encode(markup), mime: SVG_MIME };
	const added: string[] = [];
	if (!/\bxmlns\s*=/i.test(open)) added.push(`xmlns="${SVG_NAMESPACE}"`);
	const box = /\bviewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)\s*["']/i.exec(open);
	if (box && !/\swidth\s*=/i.test(open) && !/\sheight\s*=/i.test(open)) {
		added.push(`width="${box[1]}"`, `height="${box[2]}"`);
	}
	const sized = added.length > 0 ? markup.replace(/<svg\b/i, `<svg ${added.join(" ")}`) : markup;
	return { bytes: new TextEncoder().encode(sized), mime: SVG_MIME };
}

async function readSource(src: string, options: MediaOptions): Promise<Uint8Array> {
	if (/^data:/i.test(src)) return decodeDataUri(src);
	if (/^https:/i.test(src)) {
		const signal = options.signal
			? AbortSignal.any([options.signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)])
			: AbortSignal.timeout(FETCH_TIMEOUT_MS);
		// Pictures carry no credentials, so a public CDN on another origin may serve them; every hop is still vetted.
		const response = await safeOutboundFetch(src, { policy: "public-only", httpsOnly: true, crossOriginRedirect: "strip-headers", signal });
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		const declared = Number(response.headers.get("content-length") ?? 0);
		if (declared > MAX_MEDIA_BYTES) throw new Error(`larger than ${MAX_MEDIA_BYTES >> 20} MiB`);
		if (!response.body) return new Uint8Array(0);
		const reader = response.body.getReader();
		return readBounded(async () => (await reader.read()).value, () => reader.cancel());
	}
	// Any other network address: `scheme://` (sftp:, ftp:, …) or a web scheme even without `//`; any
	// other name, `cover:v2.png` included, stays a path inside `cwd`.
	if (/^(?:(?!file:)[a-z][a-z\d+.-]*:\/\/|(?:https?|ftp|wss?):)/i.test(src)) throw new Error("unsupported picture address");
	return readLocal(src, options.cwd);
}

/**
 * A regular file inside `cwd`. The vetted real path is opened without following a final symlink,
 * and the opened descriptor's kernel record (`/proc/self/fd`) is checked to still lie inside `cwd`,
 * so a symlink or parent folder swapped in after the check cannot point the read elsewhere. Without
 * that record the read is refused.
 */
async function readLocal(src: string, cwd: string): Promise<Uint8Array> {
	const root = await fs.realpath(cwd);
	const target = await fs.realpath(mediaPath(src, cwd));
	if (!isInside(root, target)) throw new Error("outside the session folder");
	const handle = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) throw new Error("not a file");
		if (!isInside(root, await fs.readlink(`/proc/self/fd/${handle.fd}`))) throw new Error("outside the session folder");
		if (stat.size > MAX_MEDIA_BYTES) throw new Error(`larger than ${MAX_MEDIA_BYTES >> 20} MiB`);
		return await readBounded(async () => {
			const chunk = new Uint8Array(FILE_CHUNK_BYTES);
			const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, null);
			return bytesRead > 0 ? chunk.subarray(0, bytesRead) : undefined;
		});
	} finally {
		await handle.close();
	}
}

function isInside(root: string, target: string): boolean {
	const relative = path.relative(root, target);
	return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * The bytes `next` yields until it returns `undefined`, stopped (and `cancel` called) as soon as they
 * pass {@link MAX_MEDIA_BYTES}, so a missing or false length does not bound the read.
 */
async function readBounded(next: () => Promise<Uint8Array | undefined>, cancel?: () => Promise<void>): Promise<Uint8Array> {
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (let chunk = await next(); chunk; chunk = await next()) {
		total += chunk.byteLength;
		if (total > MAX_MEDIA_BYTES) {
			await cancel?.();
			throw new Error(`larger than ${MAX_MEDIA_BYTES >> 20} MiB`);
		}
		chunks.push(chunk);
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}

/** The path `src` names: a `file:` URL, or a path (`~/`-relative, absolute, or relative to `cwd`). */
function mediaPath(src: string, cwd: string): string {
	if (/^file:/i.test(src)) return Bun.fileURLToPath(src);
	if (src === "~" || src.startsWith("~/")) return path.join(os.homedir(), src.slice(1));
	return path.resolve(cwd, src);
}

/** The payload of a `data:` URI; base64 when marked so, else percent-encoded text. */
function decodeDataUri(uri: string): Uint8Array {
	const comma = uri.indexOf(",");
	if (comma === -1) throw new Error("malformed data: URI");
	const header = uri.slice(5, comma);
	const payload = uri.slice(comma + 1);
	if (/;base64$/i.test(header)) return Uint8Array.fromBase64(payload.replace(/\s+/g, ""));
	return new TextEncoder().encode(decodeURIComponent(payload));
}
