import { existsSync, readFileSync, readlinkSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { hasBackgroundCommand, invokedCommandLines } from "./matcher";
import { BUILD_RESERVATION_MS, type BuildReservationStore } from "./build-reservations";

// Main's 2026-11-06 home observation: one verify build on 30.5 GiB RAM under MemoryMax=8G
// peaked at 7,703,035,904 B (~7.17 GiB, including page cache); system MemAvailable reached 4,895,664 kB.
// Keep 6 GiB admission headroom (not a build cap): above the known-failing 4 GiB cap, below that ~7.2 GiB peak.
// On the 8 GiB cloud host, refusal protects the live CUELO server rather than capping a build into OOM.
export const MIN_BUILD_AVAILABLE_BYTES = 6 * 1024 ** 3;

export interface BuildResourceReaders {
  listPids(): string[];
  readFile(path: string): string;
  readLink(path: string): string;
  currentPid: number;
  log(message: string): void;
}

const procReaders: BuildResourceReaders = {
  listPids: () => readdirSync("/proc"),
  readFile: (path) => readFileSync(path, "utf8"),
  readLink: readlinkSync,
  currentPid: process.pid,
  log: (message) => console.warn(message),
};

export interface RunningBuild {
  pid: number;
  command: string;
  cwd: string;
  startedAt: string;
  distDir?: string;
}

export interface BuildResources {
  availableBytes: number;
  builds: RunningBuild[];
}

function name(word: string): string {
  return basename(word.replace(/\\/g, "/")).replace(/\.(?:exe|cmd|bat)$/i, "");
}

const isNext = (word: string): boolean => /^next(?:@[^/]+)?$/.test(name(word));

// Runner CLI arguments, not shell syntax: shell wrappers/quoting/chains belong to matcher.ts.
function runnerArgs(args: string[], runner: string): string[] {
  let index = 0;
  while (index < args.length) {
    const arg = args[index]!;
    if (arg === "--") return args.slice(index + 1);
    if (!arg.startsWith("-")) break;
    if (/^(?:-e|--eval|-c|--command)$/.test(arg)) return [];
    const takesValue = /^(?:-r|--require|--import|--loader|--cwd|--prefix|-C|--dir|-p|--package|--workspace|--filter|-F)$/.test(arg)
      || (arg === "-w" && (runner === "npm" || runner === "npx"));
    index += takesValue ? 2 : 1;
  }
  return args.slice(index);
}

function isBuildInvocation(word: string, args: string[]): boolean {
  const program = name(word);
  if (isNext(word)) return args[0] === "build";
  if (!/^(?:bun|bunx|npx|node|npm|pnpm|yarn)$/.test(program)) return false;
  const command = runnerArgs(args, program);
  if (program === "yarn" && command[0] === "workspace" && command[1]) {
    return isBuildInvocation("yarn", command.slice(2));
  }
  if (command[0] === "run" || command[0] === "run-script") {
    const script = runnerArgs(command.slice(1), program);
    // The script's own text decides below whether it is heavy.
    if (script[0] === "build") return true;
    return program === "bun" && script[0] !== undefined && isBuildInvocation(script[0], script.slice(1));
  }
  if (/^(?:pnpm|yarn)$/.test(program) && command[0] === "build") return true;
  if (command[0] === "exec" || command[0] === "x" || (program === "pnpm" && command[0] === "dlx")) {
    const nested = runnerArgs(command.slice(1), program);
    return nested[0] !== undefined && isBuildInvocation(nested[0], nested.slice(1));
  }
  return command[0] !== undefined && isNext(command[0]) && command[1] === "build";
}

interface Manifest {
  directory: string;
  scripts: Record<string, unknown>;
  usesNext: boolean;
}

function readManifest(directory: string): Manifest | undefined {
  try {
    const manifest: Record<string, Record<string, unknown> | undefined> = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
    const usesNext = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].some((field) => manifest[field]?.next !== undefined);
    return { directory, scripts: manifest.scripts ?? {}, usesNext };
  } catch {
    return undefined; // Missing or unreadable: the caller keeps the memory rules.
  }
}

// Workspace filters, monorepo runners and `run-s build:*` choose packages this file does not follow.
const PICKS_PACKAGES = /(?:^|\s)(?:--filter|--workspaces?|--recursive|workspaces?|turbo|nx|lerna)(?=[\s=]|$)|\bp?npm\s[^;&|]*-(?:r|w|ws|F)\s|:\*/;
// What comes after one of these is a folder the script runs its commands in.
const ENTERS = /^(?:cd|pushd|--cwd|--prefix|-C|--dir)$/;

/**
 * Whether the `build` script a runner finds in `directory` never reaches `next build`, the one build the rules below were measured on.
 * Over 8 days they refused 107 builds, 92 of them 5-6 s Vite builds and the like (doc/history/2026/12/29-work-friction). Every script the text names
 * is followed, also into packages it points at. A package that cannot be read or picks workspaces keeps the rules, and so does one that depends
 * on Next whatever its script says: OpenNext, Vercel's CLI or a file of its own may start `next build` unnamed.
 */
function buildsWithoutNext(directory: string | undefined): boolean {
  if (directory === undefined || !existsSync(directory)) return false;
  let nearest = directory;
  while (!existsSync(join(nearest, "package.json")) && nearest !== dirname(nearest)) nearest = dirname(nearest);
  const root = readManifest(nearest);
  if (typeof root?.scripts.build !== "string") return false;
  const scripts: [Manifest, string][] = [[root, "build"]];
  const seen = new Set<string>();
  for (const [manifest, script] of scripts) {
    const key = `${manifest.directory}\0${script}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const text = [`pre${script}`, script, `post${script}`].map((hook) => manifest.scripts[hook]).filter((value) => typeof value === "string").join(" ; ");
    const words = text.split(/[\s"'`;&|()=]+/).filter(Boolean);
    if (manifest.usesNext || PICKS_PACKAGES.test(text) || words.some(isNext)) return false;
    const targets: (Manifest | undefined)[] = [manifest];
    // The word scan splits quoted paths and sees `--`, not `cd`, before the destination.
    if (/\bcd\s+--\s/.test(text)) {
      for (const { word, args, at } of invokedCommandLines(text, manifest.directory)) {
        if (word !== "cd" || args[0] !== "--" || !args[1]) continue;
        const path = at(args[1]);
        if (!path) return false;
        if (!existsSync(join(path, "package.json"))) continue;
        const target = readManifest(path);
        if (!target || target.usesNext) return false;
        targets.push(target);
      }
    }
    for (const [index, word] of words.entries()) {
      const path = resolve(manifest.directory, word);
      const target = readManifest(path);
      if (!target && ENTERS.test(words[index - 1] ?? "") && existsSync(join(path, "package.json"))) return false;
      targets.push(target);
    }
    for (const target of targets) {
      for (const word of words) if (typeof target?.scripts[word] === "string") scripts.push([target, word]);
    }
  }
  return true;
}

/** `at` resolves a path argument from the directory the runner starts in, or returns undefined when that is not known. */
function isLightPackageBuild(word: string, args: string[], at: (path: string) => string | undefined): boolean {
  if ([word, ...args].some(isNext) || PICKS_PACKAGES.test([word, ...args, ""].join(" "))) return false;
  let directory = ".";
  args.forEach((arg, index) => {
    const option = /^(?:--cwd|--prefix|-C|--dir)(?:=([\s\S]*))?$/.exec(arg);
    if (option) directory = option[1] ?? args[index + 1] ?? ".";
  });
  return buildsWithoutNext(at(directory));
}

/** A `next build`, or a package `build` script that runs one or cannot be read from `cwd`. */
export function isHeavyBuildCommand(command: string, cwd?: string): boolean {
  return invokedCommandLines(command, cwd).some(({ word, args, at }) => isBuildInvocation(word, args) && !isLightPackageBuild(word, args, at));
}

// A process title may replace argv. Only the explicit Next build title is accepted, not next-server/dev/start.
const isBuildTitle = (argv: string[]): boolean => /^next build(?: \(v[^)]+\))?$/.test(argv[0] ?? "");

function vanished(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" || code === "ESRCH";
}

// Other users' cwd and environ can be private even on a healthy procfs.
function pidMetadata(readers: BuildResourceReaders, root: string, name: "cwd" | "environ"): string | undefined {
  try {
    return name === "cwd" ? readers.readLink(`${root}/cwd`) : readers.readFile(`${root}/environ`);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "EACCES" || code === "EPERM") return undefined;
    throw error;
  }
}

/** Read-only machine-wide snapshot. Inaccessible procfs fails open; processes exiting during the scan are normal. */
export function readBuildResources(readers: BuildResourceReaders = procReaders): BuildResources | undefined {
  if (readers === procReaders && process.platform !== "linux") return undefined;
  try {
    const available = /^MemAvailable:\s+(\d+)\s+kB\s*$/m.exec(readers.readFile("/proc/meminfo"));
    if (!available) throw new Error("MemAvailable is missing from /proc/meminfo");
    const builds: RunningBuild[] = [];
    let bootSeconds: number | undefined;
    for (const entry of readers.listPids()) {
      if (!/^\d+$/.test(entry) || Number(entry) === readers.currentPid) continue;
      const root = `/proc/${entry}`;
      try {
        const argv = readers.readFile(`${root}/cmdline`).split("\0").filter(Boolean);
        const [word, ...args] = argv;
        const titled = isBuildTitle(argv);
        if (!titled && (word === undefined || !isBuildInvocation(word, args))) continue;
        const directory = pidMetadata(readers, root, "cwd");
        if (!titled && directory !== undefined && isLightPackageBuild(word!, args, (path) => resolve(directory, path))) continue;
        const stat = readers.readFile(`${root}/stat`);
        // comm may contain spaces and ')'; fields following its final ')' start at field 3.
        const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/)[19]);
        if (!Number.isFinite(ticks)) throw new Error(`Invalid process start time: ${root}/stat`);
        if (bootSeconds === undefined) {
          const boot = /^btime\s+(\d+)$/m.exec(readers.readFile("/proc/stat"));
          if (!boot) throw new Error("btime is missing from /proc/stat");
          bootSeconds = Number(boot[1]);
        }
        // Linux procfs exposes starttime in USER_HZ (100 ticks/second), including WSL.
        const startedAt = new Date((bootSeconds + ticks / 100) * 1000).toISOString();
        const environ = pidMetadata(readers, root, "environ");
        const inaccessible = directory === undefined || environ === undefined;
        const cwd = inaccessible ? "<inaccessible>" : directory;
        const distDir = inaccessible ? undefined : environ.split("\0")
          .find((value) => /^(?:CUELO_DIST_DIR|NEXT_DIST_DIR)=/.test(value))?.split("=").slice(1).join("=");
        builds.push({ pid: Number(entry), command: argv.join(" "), cwd, startedAt, ...(distDir ? { distDir } : {}) });
      } catch (error) {
        if (!vanished(error)) throw error;
      }
    }
    return { availableBytes: Number(available[1]) * 1024, builds };
  } catch (error) {
    readers.log(`[BuildConcurrencyGuard] /proc 조회 실패로 빌드 검사를 건너뜁니다: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

export function buildConcurrencyBlockReason(
  command: string,
  readers?: BuildResourceReaders,
  reservation?: { cwd: string; sessionId: string; callId: string; store: BuildReservationStore },
): string | undefined {
  if (!isHeavyBuildCommand(command, reservation?.cwd)) return undefined;
  // A build left running in the background outlives its call, so it is claimed under an id the call's end does not release: it expires instead.
  const outlives = reservation && hasBackgroundCommand(command, isHeavyBuildCommand);
  const claim = `${outlives ? "background:" : ""}${reservation?.callId}`;
  // Claim before looking: the claim of a dead process is void, and only a later look at /proc shows a build it left running.
  const pending = reservation?.store.reserve({ cwd: reservation.cwd, sessionId: reservation.sessionId }, claim);
  const resources = readBuildResources(readers);
  if (!pending) {
    if (resources?.builds.length === 0 && resources.availableBytes >= MIN_BUILD_AVAILABLE_BYTES) return undefined;
    reservation?.store.release(claim);
  }
  if (!resources) return undefined;
  const { builds, availableBytes } = resources;
  const running = builds.length > 0
    ? builds.map((build) => `- pid=${build.pid} cwd=${build.cwd} 시작=${build.startedAt}${build.distDir ? ` dist=${build.distDir}` : ""} 명령=${build.command}`).join("\n")
    : pending
      ? `- 빌드 시작 예약 session=${pending.sessionId} cwd=${pending.cwd} 시작=${new Date(pending.createdAt).toISOString()} 만료=${new Date(pending.createdAt + BUILD_RESERVATION_MS).toISOString()}`
      : "- 실행 중인 프로덕션 빌드 없음";
  const minimumGiB = MIN_BUILD_AVAILABLE_BYTES / 1024 ** 3;
  return `[BuildConcurrencyGuard] 프로덕션 빌드 명령을 차단했습니다: ${command}\n` +
    `${running}\nMemAvailable=${(availableBytes / 1024 ** 3).toFixed(2)} GiB (최소 ${minimumGiB} GiB).\n` +
    (pending && builds.length === 0
      ? `표시된 예약은 그 빌드 명령이 끝나면 바로, 늦어도 만료 시각에 풀립니다. 그 뒤 가용 메모리가 ${minimumGiB} GiB 이상일 때 다시 실행하세요. `
      : `실행 중인 빌드가 끝나고 가용 메모리가 ${minimumGiB} GiB 이상일 때 다시 실행하세요. `) +
    (builds[0] ? `끝나기를 기다리려면 \`pidwait -p ${builds[0].pid}\`를 쓰세요. ` : "") +
    "여러 Maker는 프로덕션 빌드를 한 번에 하나만 실행하도록 조율하세요.";
}
