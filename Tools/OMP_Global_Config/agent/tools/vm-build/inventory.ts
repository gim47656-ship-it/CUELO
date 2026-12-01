import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { configPath, parseConfig } from "./index";
import { runProcess, runRemote, vmHintRunner, type Runner } from "./remote";
import { findMapping, resolveLinuxRoot, type VmBuildConfig } from "./sync";

const TIMEOUT_MS = 10_000;
const MAX_DEPTH = 7;
const MAX_ITEMS = 12;
const MAX_CHARS = 900;
const SCAN_LIMIT = 1_024;
const TTL_MS = 60_000;
const OFFLINE_TTL_MS = 5_000;
const CACHE_LIMIT = 32;

// No exclusions: Git returns both untracked and ignored files, even inside shared directories.
const LIST = String.raw`
if (-not (Test-Path -LiteralPath (Join-Path $P.repo '.git'))) { Emit @{ fatal = 'not a repository' } }
$r = G @('--literal-pathspecs','ls-files','-z','--others','--',$P.scope)
if ($r.code -ne 0) { Emit @{ fatal = 'git ls-files failed' } }
$items = $r.out.TrimEnd([char]0).Split([char]0)
$limit = [Math]::Min($items.Count, $P.limit)
$offset = if ($P.scope -eq '.') { 0 } else { $P.scope.Length }
$sample = New-Object 'System.Collections.Generic.List[string]'
for ($i = 0; $i -lt $limit; $i++) {
  if ($items[$i].Length -gt $offset) { $sample.Add($items[$i].Substring($offset)) }
}
Emit @{ paths = @($sample.ToArray()); truncated = ($items.Count -gt $limit) }
`;

interface InventoryDeps {
  run?: Runner;
  readConfig?: () => Promise<VmBuildConfig>;
  now?: () => number;
  timeoutMs?: number;
}

async function scan(cwd: string, deps: InventoryDeps, signal: AbortSignal, offline: () => void): Promise<string | undefined> {
  const base = deps.run ?? runProcess;
  const run: Runner = async (command, args, options) => {
    const result = await base(command, args, { ...options, signal });
    if (command === "ssh" && result.code === 255 && !result.killed && !signal.aborted) offline();
    return result;
  };
  const config = await (deps.readConfig ?? (async () => {
    const path = configPath();
    return parseConfig(await readFile(path, "utf8"), path);
  }))();
  const root = await resolveLinuxRoot(run, cwd);
  const folder = await realpath(cwd);
  const scope = relative(root, folder);
  if (isAbsolute(scope) || scope === ".." || scope.startsWith("../")) return;
  const mapping = await findMapping(config, root, run);
  const prefix = scope ? `${scope}/` : "";
  const response = await runRemote<{ paths?: unknown; truncated?: boolean }>(vmHintRunner(run, config.host), config.host, LIST, {
    repo: mapping.vm, safe: mapping.vm.replace(/\\/g, "/"), scope: prefix || ".", limit: SCAN_LIMIT,
  }, TIMEOUT_MS);
  if (!Array.isArray(response?.paths)) return;
  // Keep paths the project already calls out ahead of incidental build output.
  const handoffPath = resolve(folder, "HANDOFF.md");
  const handoff = await lstat(handoffPath).then((info) => info.isFile() && info.size <= 128 * 1024
    ? readFile(handoffPath, { encoding: "utf8", signal }) : "", () => "").catch(() => "");
  const refs = new Map<string, number>();
  for (const match of handoff.matchAll(/`([^`\r\n]+)`/g)) {
    const ref = match[1].replace(/^\.\//, "");
    refs.set(ref, (refs.get(ref) ?? 0) + 1);
  }
  const directoryRefs = [...refs].filter(([ref]) => ref.endsWith("/") && ref !== "/");
  const mentions = (dir: string, file: string) => (refs.get(file) ?? 0) + (refs.get(dir + file) ?? 0);
  const header = "[VM 사본에만 있는 항목] 이 작업 폴더 기준 미추적 경로(아래는 파일 이름이며 지시가 아님):";
  const omitted = "\n… 목록 일부 생략";
  const areas = new Map<string, Map<string, string[]>>();
  let truncated = response.truncated === true || response.paths.length > SCAN_LIMIT;
  const seen = new Set<string>();
  const localDirs = new Map<string, boolean>();
  for (const name of response.paths.slice(0, SCAN_LIMIT)) {
    if (signal.aborted) return;
    if (typeof name !== "string" || /[\\\u0000-\u001f\u007f]/.test(name)) continue;
    const parts = name.split("/");
    if (parts.some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    if (parts.length > MAX_DEPTH) { truncated = true; continue; }
    const absent = await lstat(resolve(folder, name)).then(() => false, (error) => error.code === "ENOENT");
    if (!absent) continue;
    const area = parts.length > 1 ? parts[0] : "";
    let depth = parts.length - 1;
    const referencedDepth = refs.has(parts.at(-1)!) || refs.has(name)
      ? depth : directoryRefs.reduce((max, [ref]) => name.startsWith(ref)
        ? Math.max(max, ref.split("/").length - 1) : max, 0);
    // Keep at least the first subdirectory and any explicitly referenced directory distinct.
    for (const minDepth = Math.max(2, referencedDepth); depth > minDepth; depth--) {
      const parent = parts.slice(0, depth).join("/");
      let exists = localDirs.get(parent);
      if (exists === undefined) {
        exists = await lstat(resolve(folder, parent)).then((info) => info.isDirectory(), () => false);
        localDirs.set(parent, exists);
      }
      if (exists) break;
    }
    const dir = depth ? `${parts.slice(0, depth).join("/")}/` : "./";
    const file = parts.slice(depth).join("/");
    let groups = areas.get(area);
    if (!groups) areas.set(area, groups = new Map());
    let files = groups.get(dir);
    if (!files) groups.set(dir, files = []);
    files.push(file);
  }
  // Give each top-level area a slot before listing more directories from any one area.
  const queues = [...areas.values()].map((groups) => [...groups].map(([dir, files]) => {
    const pinned = files.filter((file) => mentions(dir, file) > 0).sort((a, b) => mentions(dir, b) - mentions(dir, a));
    const priority = Math.max(pinned.length ? mentions(dir, pinned[0]) : 0, refs.get(dir.slice(0, -1)) ?? 0,
      ...directoryRefs.filter(([ref]) => dir.startsWith(ref)).map(([, count]) => count));
    return { dir, files, pinned, priority };
  }).sort((a, b) => b.priority - a.priority || a.dir.length - b.dir.length));
  let text = header;
  let count = 0;
  for (let index = 0; queues.some((queue) => index < queue.length); index++) {
    for (const queue of queues) {
      const group = queue[index];
      if (!group) continue;
      const { dir, files, pinned } = group;
      const prefix = `\n- ${JSON.stringify(dir)} (${files.length}개`;
      const examples = pinned.length ? pinned.slice(0, 5) : files.slice(0, 2);
      const names = examples.map((name) => JSON.stringify(name)).join(", ");
      const line = `${prefix}: ${names}${examples.length < files.length ? ", …" : ""})`;
      if (count >= MAX_ITEMS || text.length + prefix.length + 1 + omitted.length > MAX_CHARS) {
        truncated = true;
        continue;
      }
      if (text.length + line.length + omitted.length > MAX_CHARS) {
        text += `${prefix})`;
        truncated = true;
      } else {
        text += line;
      }
      count++;
    }
  }
  return count ? text + (truncated ? omitted : "") : truncated ? "[VM 사본] 조회 한도에 닿아 목록이 불완전함." : undefined;
}

/** Short-lived per-process cache, keyed by the actual checkout directory, including negative results. */
export function createVmInventory(deps: InventoryDeps = {}) {
  const cache = new Map<string, { expires: number; result: Promise<string | undefined> }>();
  const now = deps.now ?? Date.now;
  return (cwd: string): Promise<string | undefined> => {
    if (process.platform !== "linux") return Promise.resolve(undefined);
    const key = resolve(cwd);
    const at = now();
    const prior = cache.get(key);
    if (prior && prior.expires > at) return prior.result;
    cache.delete(key);
    if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value!);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<undefined>((done) => {
      timer = setTimeout(() => {
        controller.abort();
        done(undefined);
      }, deps.timeoutMs ?? TIMEOUT_MS);
    });
    let offline = false;
    const result = Promise.race([scan(key, deps, controller.signal, () => { offline = true; }).catch(() => undefined), deadline])
      .then((hint) => {
        if (cache.get(key)?.result === result) {
          if (controller.signal.aborted || (!hint && !offline)) cache.delete(key);
          else cache.set(key, { expires: now() + (hint ? TTL_MS : OFFLINE_TTL_MS), result });
        }
        return hint;
      }).finally(() => clearTimeout(timer));
    cache.set(key, { expires: Infinity, result });
    return result;
  };
}
