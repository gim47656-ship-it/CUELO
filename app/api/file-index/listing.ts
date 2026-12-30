import { execFile } from "child_process";
import type fs from "fs";
import { readdir } from "fs/promises";
import path from "path";
import { promisify } from "util";
import { buildEntriesFromFiles, filterFileEntries, type FileIndexEntry } from "@/lib/file-fuzzy";

const execFileAsync = promisify(execFile);
const MAX_FILES = 5000;
const GIT_HARD_CAP = 200_000;
const WALK_HARD_CAP = 50_000;
const MAX_WALK_DEPTH = 8;
const CACHE_TTL_MS = 10_000;
const CACHE_MAX_ENTRIES = 20;

// Only the readdir fallback uses these exclusions. Git applies its own ignore rules.
const IGNORED_NAMES = new Set([
  "node_modules", ".git", ".next", "dist", "build", "__pycache__",
  ".turbo", ".cache", "coverage", ".pytest_cache", ".mypy_cache",
  "target", "vendor", ".DS_Store",
]);

interface CacheEntry {
  files: string[];
  entries?: FileIndexEntry[];
  expiresAt: number;
}

interface PendingListing {
  controller: AbortController;
  result: Promise<CacheEntry>;
  readers: number;
}

// Reuse completed listings across Next.js reloads, never a pending operation.
declare global {
  var __cueloFileListings: Map<string, CacheEntry> | undefined;
}
const cache = globalThis.__cueloFileListings ??= new Map<string, CacheEntry>();
const pending = new Map<string, PendingListing>();

async function listWithGit(cwd: string, signal: AbortSignal) {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", cwd, "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      { signal, timeout: 10_000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" } },
    );
    return stdout.split("\0", GIT_HARD_CAP).filter(Boolean);
  } catch {
    signal.throwIfAborted();
    return null;
  }
}

async function listWithWalk(cwd: string, signal: AbortSignal) {
  const files: string[] = [];
  // BFS so shallow files win when the cap truncates the listing.
  const queue = [{ abs: cwd, rel: "", depth: 0 }];
  while (queue.length > 0) {
    signal.throwIfAborted();
    const { abs, rel, depth } = queue.shift()!;
    let dirents: fs.Dirent[];
    try {
      dirents = await readdir(abs, { withFileTypes: true });
    } catch {
      if (!depth) throw new Error("Directory listing failed");
      continue;
    }
    for (const d of dirents) {
      if (IGNORED_NAMES.has(d.name) || d.name.endsWith(".pyc")) continue;
      const childRel = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory() && depth < MAX_WALK_DEPTH) {
        queue.push({ abs: path.join(abs, d.name), rel: childRel, depth: depth + 1 });
      } else if (d.isFile()) {
        files.push(childRel);
        if (files.length === WALK_HARD_CAP) return files;
      }
    }
  }
  return files;
}

async function collect(cwd: string, signal: AbortSignal): Promise<CacheEntry> {
  const files = (await listWithGit(cwd, signal)) ?? (await listWithWalk(cwd, signal));
  signal.throwIfAborted();
  const now = Date.now();
  for (const [key, entry] of cache) {
    if (entry.expiresAt <= now) cache.delete(key);
  }
  if (cache.size >= CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value!);
  const entry = { files, expiresAt: now + CACHE_TTL_MS };
  cache.set(cwd, entry);
  return entry;
}

async function listing(cwd: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const cached = cache.get(cwd);
  if (cached) {
    cache.delete(cwd);
    if (cached.expiresAt > Date.now()) {
      cache.set(cwd, cached);
      return cached;
    }
  }

  let read = pending.get(cwd);
  if (!read) {
    const controller = new AbortController();
    read = { controller, result: collect(cwd, controller.signal), readers: 0 };
    pending.set(cwd, read);
  }
  // The first client does not own the scan. Detach each cancelled request
  // immediately, stopping Git or the walk only when the last reader leaves.
  read.readers++;
  const cancelled = Promise.withResolvers<never>();
  const abort = () => cancelled.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([read.result, cancelled.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
    if (--read.readers === 0) {
      pending.delete(cwd);
      if (signal.aborted) read.controller.abort();
    }
  }
}

/** The caller must first authorize the directory on every request, including cache hits. */
export async function fileIndex(cwd: string, query: string, signal: AbortSignal) {
  const entry = await listing(cwd, signal);
  signal.throwIfAborted();
  if (query) {
    entry.entries ??= buildEntriesFromFiles(entry.files);
    return { matches: filterFileEntries(entry.entries, query) };
  }
  const truncated = entry.files.length > MAX_FILES;
  return { files: truncated ? entry.files.slice(0, MAX_FILES) : entry.files, truncated };
}
