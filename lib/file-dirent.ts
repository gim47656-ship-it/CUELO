import fs from "fs";
import { join } from "path";

type DirentType = Pick<fs.Dirent, "name" | "isDirectory" | "isFile">;

export function resolveDirentIsDirectory(
  dirent: DirentType,
  directory: string,
): boolean | null {
  if (dirent.isDirectory()) return true;
  if (dirent.isFile()) return false;

  try {
    return fs.statSync(join(directory, dirent.name)).isDirectory();
  } catch {
    return null;
  }
}
