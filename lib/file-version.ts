import type { Stats } from "node:fs";

/** Appends change size, in-place rewrites change mtime/ctime, and replacing a file changes its inode. */
export function fileVersion(stats: Stats): string {
  return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
}
