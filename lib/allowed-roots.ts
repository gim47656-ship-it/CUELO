import { realpathSync } from "fs";
import { homedir, tmpdir } from "os";
import path from "path";

// In-memory roots that should be browsable in addition to roots derived from
// persisted sessions. Stored on globalThis so Next.js hot-reload keeps them.
declare global {
  var __ompAllowedRootsCache: { roots: Set<string>; expiresAt: number } | undefined;
  var __ompAdditionalAllowedRoots: Set<string> | undefined;
}

/** Oldest additional roots are forgotten past this many; session-derived roots are unaffected. */
export const MAX_ADDITIONAL_ALLOWED_ROOTS = 128;

/** Folders that are never a project as a whole: the parents of every user's files. */
const EXACT_POSIX_ROOTS = ["/", "/home", "/usr", "/usr/local", "/var", "/opt", "/srv", "/mnt", "/media", "/tmp"];
/** System trees nobody works in and whose files are secrets or live kernel state. */
const POSIX_SYSTEM_TREES = [
  "/etc", "/proc", "/sys", "/dev", "/boot", "/run", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32",
  "/usr/bin", "/usr/sbin", "/usr/lib", "/usr/lib64", "/usr/libexec", "/usr/include", "/usr/share",
  "/var/lib", "/var/log", "/var/run", "/var/spool", "/var/cache", "/var/backups", "/root",
];
/** Home folders that hold credentials or the agent profile (`~/.omp/agent` keeps auth and sessions). */
const HOME_SECRET_TREES = [
  ".omp", ".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".password-store",
  ".config/gh", ".config/gcloud", ".local/share/keyrings",
];
const WINDOWS_SYSTEM_TREES = ["windows", "program files", "program files (x86)", "programdata"];
/** WSL shows drive `c:` as `/mnt/c`; `normalizeDirectory` maps pasted drive paths there. */
const WSL_DRIVE_RE = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/;

function isWithin(target: string, root: string, pathApi: typeof path.posix): boolean {
  const relative = pathApi.relative(root, target);
  // `..data` is a child; only a whole `..` segment leaves the root.
  return relative === "" || (relative.split(pathApi.sep, 1)[0] !== ".." && !pathApi.isAbsolute(relative));
}

/** `candidate` lies in `tree`, or contains it: granting a parent would grant the tree as well. */
function overlaps(candidate: string, tree: string, pathApi: typeof path.posix = path.posix): boolean {
  return isWithin(candidate, tree, pathApi) || isWithin(tree, candidate, pathApi);
}

function realpathOrSelf(value: string): string {
  try {
    return realpathSync(value);
  } catch {
    return value;
  }
}

/** A path and, when it exists, the real path it resolves to. */
function withRealpath(value: string): string[] {
  const real = realpathOrSelf(value);
  return real === value ? [value] : [value, real];
}

/**
 * A Windows path (native, or WSL's `/mnt/<drive>` view of it): drive and share roots, system
 * trees, the Users folder and each whole profile in it, and the credential folders of a profile.
 */
function isSensitiveWindowsPath(target: string): boolean {
  const win = path.win32;
  const resolved = win.resolve(target).toLowerCase();
  const { root } = win.parse(resolved);
  if (resolved === root) return true;
  if (WINDOWS_SYSTEM_TREES.some((tree) => isWithin(resolved, win.join(root, tree), win))) return true;
  const users = win.join(root, "users");
  if (!isWithin(resolved, users, win)) return false;
  const profileName = win.relative(users, resolved).split(win.sep, 1)[0];
  if (!profileName) return true;
  const profile = win.join(users, profileName);
  return resolved === profile
    || HOME_SECRET_TREES.some((tree) => overlaps(resolved, win.join(profile, tree.toLowerCase()), win));
}

function isWindowsPath(target: string): boolean {
  return /^[a-zA-Z]:([\\/]|$)/.test(target) || target.startsWith("\\\\");
}

/** `$HOME` first as in Node's `os.homedir()`, plus Bun's cached value that `~` expands to. */
function currentHomes(): string[] {
  return [process.env.HOME, homedir()].filter((home): home is string => Boolean(home && path.posix.isAbsolute(home)));
}

/**
 * A predicate that is true when a path may not become a project root: the filesystem root and the
 * parents of everyone's files, the home folder, system trees and credential folders, and every
 * folder that contains one of them (granting `~/.config` would grant `~/.config/gh`). Paths and
 * protected trees are compared both as given and resolved, so a symlink cannot launder either.
 * Build it once to check many paths; the protected trees are resolved when it is built.
 */
export function createSensitiveRootCheck(userHomes = currentHomes()): (target: string) => boolean {
  const homes = [...new Set(userHomes.flatMap((home) => withRealpath(path.posix.resolve(home))))];
  const exact = new Set([...EXACT_POSIX_ROOTS, ...withRealpath(tmpdir())]);
  const secretTrees = homes.flatMap((home) => HOME_SECRET_TREES.flatMap((tree) => withRealpath(path.posix.join(home, tree))));
  const systemTrees = POSIX_SYSTEM_TREES.flatMap(withRealpath);

  return (target) => {
    if (isWindowsPath(target)) return isSensitiveWindowsPath(target);
    for (const candidate of withRealpath(path.posix.resolve(target))) {
      if (exact.has(candidate)) return true;
      const drive = WSL_DRIVE_RE.exec(candidate);
      if (drive && isSensitiveWindowsPath(`${drive[1]}:\\${drive[2] ?? ""}`)) return true;
      // The home folder and every folder above it (such as /home) hold more than one project.
      if (homes.some((home) => isWithin(home, candidate, path.posix))) return true;
      if (secretTrees.some((tree) => overlaps(candidate, tree))) return true;
      // A home inside a system tree (root's /root, a service account's /var/lib/<name>) keeps its
      // own projects usable; the rest of that tree, and any tree the home does not sit in, stays protected.
      if (systemTrees.some((tree) => overlaps(candidate, tree)
        && !homes.some((home) => isWithin(home, tree, path.posix) && isWithin(candidate, home, path.posix)))) {
        return true;
      }
    }
    return false;
  };
}

export function isSensitiveWorkspaceRoot(target: string, userHomes = currentHomes()): boolean {
  return createSensitiveRootCheck(userHomes)(target);
}

export function normalizeSlashes(filePath: string): string {
  return filePath.replace(/\\/g, "/");
}

export function getAdditionalAllowedRoots(): Set<string> {
  if (!globalThis.__ompAdditionalAllowedRoots) {
    globalThis.__ompAdditionalAllowedRoots = new Set();
  }
  return globalThis.__ompAdditionalAllowedRoots;
}

/**
 * Make `root` browsable for this process. Refuses sensitive roots and returns whether the root
 * is now allowed. Re-allowing a root marks it most recent; past the cap the oldest is forgotten.
 */
export function allowFileRoot(root: string): boolean {
  if (!root) return false;
  const normalizedRoot = normalizeSlashes(root);
  // The stored form is what later grants access, so it is the one that must pass.
  if (isSensitiveWorkspaceRoot(normalizedRoot) || isSensitiveWorkspaceRoot(root)) return false;
  const roots = getAdditionalAllowedRoots();
  roots.delete(normalizedRoot);
  roots.add(normalizedRoot);
  if (roots.size > MAX_ADDITIONAL_ALLOWED_ROOTS) {
    for (const oldest of roots) {
      if (roots.size <= MAX_ADDITIONAL_ALLOWED_ROOTS) break;
      roots.delete(oldest);
    }
    // The cached set may still hold the evicted roots; rebuild it on the next lookup.
    globalThis.__ompAllowedRootsCache = undefined;
    return true;
  }
  globalThis.__ompAllowedRootsCache?.roots.add(normalizedRoot);
  return true;
}
