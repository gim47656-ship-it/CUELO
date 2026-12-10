import fs from "fs";
import path from "path";
import { isExistingFilePathAllowed } from "@/lib/file-access";
import { isResolvedPathWithinRoots } from "@/lib/path-security";

export interface OpenedPath {
  fd: number;
  stat: fs.Stats;
  /** Symlink-free path of the opened file, the one that passed the check. */
  realPath: string;
}

/**
 * What the opened file must be: inside one of these roots, or, for a path admitted because a session referenced it
 * ("exact"), the referenced path itself with no symlink anywhere along it. The session named that path, not
 * whatever a symlink at it points to now.
 */
export type OpenCheck = Set<string> | "exact";

// O_NONBLOCK keeps a FIFO from hanging the request; the caller rejects anything that is not a file or directory.
const OPEN_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK;
const PROC_FD = fs.existsSync("/proc/self/fd");

/** A path that names the open descriptor itself on Linux; elsewhere the checked path. */
export function descriptorPath(fd: number, fallback: string): string {
  return PROC_FD ? `/proc/self/fd/${fd}` : fallback;
}

/**
 * The symlink-free path of the opened file when it passes `check`, else null. On Linux this is the kernel's path of
 * the descriptor, so no second lookup can be redirected by a swapped path component. Without /proc it is best
 * effort: the requested path resolved again must be the same file (dev and inode) as the descriptor.
 */
export function authorizeOpened(fd: number, stat: fs.Stats, filePath: string, check: OpenCheck): string | null {
  try {
    let opened: string;
    if (PROC_FD) {
      opened = fs.readlinkSync(`/proc/self/fd/${fd}`);
      if (!path.isAbsolute(opened)) return null;
    } else {
      opened = fs.realpathSync(filePath);
      const current = fs.statSync(opened);
      if (current.dev !== stat.dev || current.ino !== stat.ino) return null;
    }
    if (check === "exact") {
      // A second name for a file (a hard link, or a name deleted since the open, which the kernel path then shows with
      // " (deleted)") would let the session's mention of one path read a file it never named. So the file has this one
      // name, and that name, looked up again without following links, is still this file.
      if (opened !== path.resolve(filePath) || (stat.isFile() && stat.nlink !== 1)) return null;
      const named = fs.lstatSync(opened);
      return named.dev === stat.dev && named.ino === stat.ino ? opened : null;
    }
    const inside = PROC_FD ? isResolvedPathWithinRoots(opened, check) : isExistingFilePathAllowed(opened, check);
    return inside ? opened : null;
  } catch {
    return null;
  }
}

/**
 * Opens the requested path first and authorizes what was opened, so a path swapped between the check and the read
 * cannot point the read elsewhere; callers then read only through `fd` and own it. An existing object that cannot be
 * opened for reading is "not-regular" (a socket: 400) or "denied" (no permission); nothing is read from it either way.
 */
export function openAllowedPath(filePath: string, check: OpenCheck): OpenedPath | "not-found" | "not-regular" | "denied" {
  let fd: number;
  try {
    fd = fs.openSync(filePath, OPEN_FLAGS);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") return "not-found";
    // Only the status code depends on this path-based check: the object is not read.
    if (check !== "exact" && !isExistingFilePathAllowed(filePath, check)) return "denied";
    return code === "ENXIO" || code === "EOPNOTSUPP" ? "not-regular" : "denied";
  }
  let opened: OpenedPath | null = null;
  try {
    const stat = fs.fstatSync(fd);
    const realPath = authorizeOpened(fd, stat, filePath, check);
    if (realPath) opened = { fd, stat, realPath };
  } finally {
    if (!opened) fs.closeSync(fd);
  }
  return opened ?? "denied";
}

/**
 * Stats of whatever `filePath` names now, only if it passes the same check; for change events of a watched path.
 * "not-found" while the path is missing (an editor between delete and rename); "denied" once it names something the
 * check refuses or that cannot be checked.
 */
export function statAllowedPath(filePath: string, check: OpenCheck): fs.Stats | "not-found" | "denied" {
  try {
    const opened = openAllowedPath(filePath, check);
    if (opened === "not-found") return "not-found";
    if (typeof opened === "string") return "denied";
    fs.closeSync(opened.fd);
    return opened.stat;
  } catch {
    return "denied";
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
