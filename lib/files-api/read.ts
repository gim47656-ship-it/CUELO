import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import {
  getAllowedFileRoots,
  isFilePathAllowed,
  mapLegacyWindowsPath,
  readLegacyPathMap,
} from "@/lib/file-access";
import {
  DOCX_PREVIEW_MAX_BYTES,
  IMAGE_PREVIEW_MAX_BYTES,
  TEXT_PREVIEW_MAX_BYTES,
  documentPreviewKind,
  getFileExt,
  getImageMime,
  getMediaMime,
} from "@/lib/file-types";
import { resolveDirentIsDirectory } from "@/lib/file-dirent";
import { isFilePathReferencedBySession } from "@/lib/session-file-references";
import { filePathFromSegments, parseFileRequestType } from "./path";
import { descriptorPath, openAllowedPath, readWithinLimit, statAllowedPath } from "./open";
import { streamFile } from "./stream";
import { wrapDocxPreviewHtml } from "./docx-preview";
import { htmlMediaPreview, validMediaTicket } from "./html-media";
import { watchFile } from "./watch";

const IGNORED_NAMES = new Set([
  "node_modules", ".git", ".next", "dist", "build", "__pycache__",
  ".turbo", ".cache", "coverage", ".pytest_cache", ".mypy_cache",
  "target", "vendor", ".DS_Store",
]);

const IGNORED_SUFFIXES = [".pyc"];

const EXT_TO_LANGUAGE: Record<string, string> = {
  ts: "typescript", tsx: "typescript", js: "javascript", jsx: "javascript",
  mjs: "javascript", cjs: "javascript", py: "python", rb: "ruby",
  go: "go", rs: "rust", java: "java", kt: "kotlin", swift: "swift",
  c: "c", cpp: "cpp", h: "c", hpp: "cpp", cs: "csharp",
  html: "html", htm: "html", css: "css", scss: "css", less: "css",
  json: "json", jsonl: "json", yaml: "yaml", yml: "yaml",
  toml: "toml", xml: "xml", md: "markdown", mdx: "markdown",
  sh: "bash", bash: "bash", zsh: "bash", fish: "bash",
  sql: "sql", graphql: "graphql", gql: "graphql",
  dockerfile: "dockerfile", tf: "hcl", hcl: "hcl",
  env: "bash", gitignore: "bash", txt: "text",
  pdf: "pdf", docx: "word",
};

function getLanguage(filePath: string): string {
  const base = path.basename(filePath).toLowerCase();
  // Special full-name matches
  if (base === "dockerfile" || base.startsWith("dockerfile.")) return "dockerfile";
  if (base === ".env" || base.startsWith(".env.")) return "bash";
  if (base === "makefile" || base === "gnumakefile") return "makefile";
  const ext = base.split(".").pop() ?? "";
  return EXT_TO_LANGUAGE[ext] ?? "text";
}

export async function handleFileRead(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  try {
    const { path: segments } = await params;
    const requestedPath = filePathFromSegments(segments);
    // Transcripts from before the profile moved hosts keep their Windows paths. The explicit local map
    // (absent on an unmoved host) rewrites them; root, realpath and file checks run on the local path,
    // while the session-reference check matches the path as the transcript wrote it.
    const filePath = mapLegacyWindowsPath(requestedPath, readLegacyPathMap());
    const rawType = request.nextUrl.searchParams.get("type") ?? "list";
    const type = parseFileRequestType(rawType);
    if (!type) {
      return NextResponse.json({ error: "Invalid file request type" }, { status: 400 });
    }
    const sessionId = request.nextUrl.searchParams.get("sessionId");
    const ticket = request.nextUrl.searchParams.get("mediaTicket");
    if (ticket !== null && (type !== "read" || !validMediaTicket(ticket, requestedPath, sessionId))) {
      return NextResponse.json({ error: "Invalid media ticket" }, { status: 403 });
    }

    const allowedRoots = await getAllowedFileRoots();
    const allowedByRoot = isFilePathAllowed(filePath, allowedRoots);
    const allowedBySessionReference =
      !allowedByRoot &&
      type !== "list" &&
      await isFilePathReferencedBySession(requestedPath, sessionId);
    if (!allowedByRoot && !allowedBySessionReference) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }

    // A session-referenced path must be opened as written: a symlink at or along it would let the session's mention
    // of one path read another file.
    const check = allowedBySessionReference ? "exact" : allowedRoots;
    const opened = openAllowedPath(filePath, check);
    if (opened === "not-found") return NextResponse.json({ error: "Not found" }, { status: 404 });
    if (opened === "denied") return NextResponse.json({ error: "Access denied" }, { status: 403 });
    if (opened === "not-regular") {
      return NextResponse.json({ error: type === "list" ? "Not a directory" : "Not a file" }, { status: 400 });
    }
    const { fd, stat, realPath } = opened;
    // Every read below goes through `fd`, the file that passed the check. streamFile takes the descriptor over.
    let streaming = false;
    try {
      if (type === "read") {
        if (!stat.isFile()) {
          return NextResponse.json({ error: "Not a file" }, { status: 400 });
        }
        const mediaMime = getMediaMime(filePath);
        if (mediaMime) {
          if (getImageMime(filePath) && stat.size > IMAGE_PREVIEW_MAX_BYTES) {
            return NextResponse.json({ error: "Image too large (>10MB)" }, { status: 413 });
          }
          const response = streamFile(filePath, fd, stat, mediaMime, request.headers.get("range"));
          streaming = true;
          return response;
        }
        const bytes = readWithinLimit(fd, stat, TEXT_PREVIEW_MAX_BYTES);
        if (!bytes) {
          return NextResponse.json({ error: "File too large for preview (>256KB)" }, { status: 413 });
        }
        const content = bytes.toString("utf-8");
        const language = getLanguage(filePath);
        const origin = request.headers.get("x-cuelo-preview-origin");
        if (origin && language === "html") {
          const preview = htmlMediaPreview(content, requestedPath, sessionId, origin);
          return NextResponse.json({ content, language, size: stat.size, preview }, { headers: { "Cache-Control": "no-store" } });
        }
        return NextResponse.json({ content, language, size: stat.size });
      }

      if (type === "download") {
        if (!stat.isFile()) {
          return NextResponse.json({ error: "Not a file" }, { status: 400 });
        }
        const mime = getMediaMime(filePath) || "application/octet-stream";
        const response = streamFile(filePath, fd, stat, mime, request.headers.get("range"), true);
        streaming = true;
        return response;
      }

      if (type === "meta") {
        if (!stat.isFile()) {
          return NextResponse.json({ error: "Not a file" }, { status: 400 });
        }
        return NextResponse.json({
          size: stat.size,
          language: getLanguage(filePath),
          mime: getMediaMime(filePath) || "text/plain",
          previewKind: documentPreviewKind(filePath),
        });
      }

      if (type === "preview") {
        if (!stat.isFile()) {
          return NextResponse.json({ error: "Not a file" }, { status: 400 });
        }
        if (getFileExt(filePath) !== "docx") {
          return NextResponse.json({ error: "Preview not available for this file type" }, { status: 400 });
        }
        const docx = readWithinLimit(fd, stat, DOCX_PREVIEW_MAX_BYTES);
        if (!docx) {
          return NextResponse.json({ error: "DOCX too large for preview (>10MB)" }, { status: 413 });
        }

        const mammoth = await import("mammoth");
        const result = await mammoth.convertToHtml(
          { buffer: docx },
          {
            externalFileAccess: false,
            convertImage: mammoth.images.dataUri,
          }
        );
        const html = wrapDocxPreviewHtml(result.value, path.basename(filePath));
        return new Response(html, {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-cache",
            "Content-Security-Policy": "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
            "Referrer-Policy": "no-referrer",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }

      if (type === "watch") {
        if (!stat.isFile()) {
          return NextResponse.json({ error: "Not a file" }, { status: 400 });
        }
        // Watched by name so replace-on-save keeps working; each change event re-applies this request's check.
        return watchFile(filePath, stat, () => statAllowedPath(filePath, check), request.signal);
      }

      // type === "list" (never admitted by session reference)
      if (!stat.isDirectory()) {
        return NextResponse.json({ error: "Not a directory" }, { status: 400 });
      }

      // List the opened directory itself (Linux); elsewhere the checked symlink-free path.
      const listPath = descriptorPath(fd, realPath);
      // Avoid per-entry stat calls for normal files and directories. Symlinks and
      // filesystems without directory type information use the stat fallback.
      const dirents = fs.readdirSync(listPath, { withFileTypes: true });
      const entries = dirents
        .filter((d) => !IGNORED_NAMES.has(d.name) && !IGNORED_SUFFIXES.some((s) => d.name.endsWith(s)))
        .flatMap((d) => {
          const isDir = resolveDirentIsDirectory(d, path.join(listPath, d.name));
          return isDir === null
            ? []
            : [{ name: d.name, isDir, size: 0, modified: "" }];
        })
        .sort((a, b) => {
          // Dirs first, then files, both alphabetically
          if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
          return a.name.localeCompare(b.name);
        });

      return NextResponse.json({ entries, path: filePath });
    } finally {
      if (!streaming) fs.closeSync(fd);
    }
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
