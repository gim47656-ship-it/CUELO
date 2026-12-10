import fs from "fs";
import path from "path";
import { isExistingFilePathAllowed } from "@/lib/file-access";
import { isResolvedPathWithinRoots } from "@/lib/path-security";

export interface OpenedPath {
  fd: number;
  stat: fs.Stats;
  /** Symlink-free path checked against the roots; null when the session-reference rule admitted the path. */
  realPath: string | null;
}

// O_NONBLOCK keeps a FIFO from hanging the request; the caller rejects anything that is not a file or directory.
const OPEN_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK;
const PROC_FD = fs.existsSync("/proc/self/fd");

/** A path that names the open descriptor itself on Linux; elsewhere the checked path. */
export function descriptorPath(fd: number, fallback: string): string {
  return PROC_FD ? `/proc/self/fd/${fd}` : fallback;
}

/**
 * The symlink-free path of the opened file when it lies inside `allowedRoots`, else null. On Linux this is the
 * kernel's path of the descriptor, so no second lookup can be redirected by a swapped path component. Without
 * /proc it is best effort: the requested path resolved again must be the same file (dev and inode) as the descriptor.
 */
export function authorizeOpened(fd: number, stat: fs.Stats, filePath: string, allowedRoots: Set<string>): string | null {
  try {
    if (PROC_FD) {
      const opened = fs.readlinkSync(`/proc/self/fd/${fd}`);
      return path.isAbsolute(opened) && isResolvedPathWithinRoots(opened, allowedRoots) ? opened : null;
    }
    const realPath = fs.realpathSync(filePath);
    const current = fs.statSync(realPath);
    if (current.dev !== stat.dev || current.ino !== stat.ino) return null;
    return isExistingFilePathAllowed(realPath, allowedRoots) ? realPath : null;
  } catch {
    return null;
  }
}

/**
 * Opens the requested path first and authorizes what was opened, so a path swapped between the check and the read
 * cannot point the read elsewhere; callers then read only through `fd` and own it. With `allowedRoots` null (the
 * session-reference rule) the path is not checked against roots. An existing object that cannot be opened for
 * reading is "not-regular" (a socket: 400) or "denied" (no permission); nothing is read from it either way.
 */
export function openAllowedPath(filePath: string, allowedRoots: Set<string> | null): OpenedPath | "not-found" | "not-regular" | "denied" {
  let fd: number;
  try {
    fd = fs.openSync(filePath, OPEN_FLAGS);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") return "not-found";
    // Only the status code depends on this path-based check: the object is not read.
    if (allowedRoots && !isExistingFilePathAllowed(filePath, allowedRoots)) return "denied";
    return code === "ENXIO" || code === "EOPNOTSUPP" ? "not-regular" : "denied";
  }
  let opened: OpenedPath | null = null;
  try {
    const stat = fs.fstatSync(fd);
    const realPath = allowedRoots ? authorizeOpened(fd, stat, filePath, allowedRoots) : null;
    if (!allowedRoots || realPath) opened = { fd, stat, realPath };
  } finally {
    if (!opened) fs.closeSync(fd);
  }
  return opened ?? "denied";
}

/** Stats of whatever `filePath` names now, only if it passes the same check; for change events of a watched path. */
export function statAllowedPath(filePath: string, allowedRoots: Set<string> | null): fs.Stats | null {
  try {
    const opened = openAllowedPath(filePath, allowedRoots);
    if (typeof opened === "string") return null;
    fs.closeSync(opened.fd);
    return opened.stat;
  } catch {
    return null;
  }
}

const READ_CHUNK = 64 * 1024;

/**
 * The open file's bytes up to end of file or `maxBytes`, whichever comes first. Reads to end of file rather than to
 * the checked size, so pseudo-files that report size 0 (procfs) still return their text, while a file that grows
 * after the check is never read past the request's limit.
 */
export function readOpened(fd: number, maxBytes: number): Buffer {
  const chunks: Buffer[] = [];
  let total = 0;
  while (total < maxBytes) {
    const chunk = Buffer.alloc(Math.min(READ_CHUNK, maxBytes - total));
    const read = fs.readSync(fd, chunk, 0, chunk.length, total);
    if (read === 0) break;
    chunks.push(chunk.subarray(0, read));
    total += read;
  }
  return Buffer.concat(chunks, total);
}

/**
 * The bytes a preview may return: exactly the checked size, so content appended after the check is not included,
 * or, for pseudo-files that report size 0, everything up to end of file. Null when that exceeds `limit` (413).
 */
export function readWithinLimit(fd: number, stat: fs.Stats, limit: number): Buffer | null {
  if (stat.size > limit) return null;
  const bytes = readOpened(fd, stat.size > 0 ? stat.size : limit + 1);
  return bytes.length > limit ? null : bytes;
}
