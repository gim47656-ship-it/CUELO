import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { AuditClient } from "./http";
import { findSecrets } from "./patterns";
import { hostOf } from "./scope";
import type { Severity } from "./types";
import { SkipCheck, type CheckContext } from "./web-checks";

const MAX_FILES = 20_000;
const MAX_FILE_BYTES = 1024 * 1024;
const SKIP_DIRS = new Set(["node_modules", ".git", ".next", "dist", "build", "vendor", ".venv", "venv", "target", "coverage", ".cuelo-security"]);
const SKIP_FILES = /(?:^|\/)(?:package-lock\.json|bun\.lockb?|yarn\.lock|pnpm-lock\.yaml|[^/]+\.min\.js|[^/]+\.map)$/;

function run(command: string, args: string[], cwd: string, signal: AbortSignal, timeout: number): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { cwd, signal, timeout, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (signal.aborted) return reject(signal.reason);
      if (error && (error as NodeJS.ErrnoException).code === "ENOENT") return reject(new SkipCheck(`이 PC에 ${path.basename(command)}이(가) 없습니다.`));
      if (error?.killed) return reject(new Error(`${path.basename(command)} 실행이 끝나지 않아 중단했습니다.`));
      resolve({ code: typeof error?.code === "number" ? error.code : error ? null : 0, stdout, stderr });
    });
  });
}

async function walk(root: string, signal: AbortSignal): Promise<string[]> {
  const files: string[] = [];
  const pending = [""];
  for (let dir = pending.pop(); dir !== undefined && files.length <= MAX_FILES; dir = pending.pop()) {
    signal.throwIfAborted();
    for (const entry of await readdir(path.join(root, dir), { withFileTypes: true })) {
      const relative = path.join(dir, entry.name);
      if (entry.isDirectory() && !SKIP_DIRS.has(entry.name)) pending.push(relative);
      else if (entry.isFile()) files.push(relative);
    }
  }
  return files;
}

/** The project's own files. Git-ignored files are left out: they are not published with it. */
async function projectFiles(cwd: string, signal: AbortSignal): Promise<{ files: string[]; inGit: boolean }> {
  const listed = await run("git", ["ls-files", "-co", "--exclude-standard", "-z"], cwd, signal, 30_000).catch((error: unknown) => {
    if (error instanceof SkipCheck) return null;
    throw error;
  });
  const inGit = listed?.code === 0;
  const files = (inGit ? listed.stdout.split("\0").filter(Boolean) : await walk(cwd, signal))
    .filter((file) => !SKIP_FILES.test(file) && !file.split("/").some((part) => SKIP_DIRS.has(part)));
  return { files, inGit };
}

/** A text file's content, or why there is none: over the size limit, or not a text file. */
async function readText(file: string): Promise<{ content: string } | "large" | "other"> {
  const info = await lstat(file).catch(() => null);
  if (!info?.isFile()) return "other";
  if (info.size > MAX_FILE_BYTES) return "large";
  const content = await readFile(file);
  return content.subarray(0, 8192).includes(0) ? "other" : { content: content.toString("utf8") };
}

/** Public targets whose host no file of the project names. The audit's own settings do not count. */
export async function findUnlinkedTargets(cwd: string, { guard, signal }: AuditClient): Promise<string[]> {
  const wanted = new Map<string, RegExp>();
  for (const target of guard.targets) {
    if (await guard.isPrivate(target)) continue;
    const host = hostOf(target).replace(/^www\./i, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // The whole host, not the tail or the head of a longer one.
    wanted.set(target.origin, new RegExp(`(?<![a-z\\d.-])(?:www\\.)?${host}(?![a-z\\d-]|\\.[a-z\\d])`, "i"));
  }
  if (!wanted.size) return [];
  const { files } = await projectFiles(cwd, signal);
  // An ignored settings file often holds the address of the live site.
  for (const file of [".env", ".env.local", ".env.production", ...files.slice(0, MAX_FILES)]) {
    signal.throwIfAborted();
    if (file === "cuelo-security.json") continue;
    const read = await readText(path.join(cwd, file));
    if (typeof read === "string") continue;
    for (const [origin, pattern] of wanted) if (pattern.test(read.content)) wanted.delete(origin);
    if (!wanted.size) return [];
  }
  return [...wanted.keys()];
}

/** Look for keys in the project's own files. */
export async function checkSourceSecrets({ cwd, client, report, note }: CheckContext) {
  const { signal } = client;
  const { files, inGit } = await projectFiles(cwd, signal);
  if (inGit) {
    const tracked = await run("git", ["ls-files", "-z"], cwd, signal, 30_000);
    for (const file of tracked.stdout.split("\0")) {
      if (/(?:^|\/)\.env(?:\.[\w-]+)?$/.test(file) && !/\.(?:example|sample|template|dist)$/.test(file)) report({
        ruleId: "env-tracked", severity: "high", cwe: "CWE-538", target: file, title: "환경변수 파일이 Git에 들어 있음",
        evidence: "Git이 추적하는 파일입니다. 내용은 저장하지 않았습니다.",
        remediation: "`git rm --cached`로 추적을 끄고 .gitignore에 추가하세요. 이미 올린 적이 있다면 안의 키를 새로 발급하세요.",
      });
    }
  }
  let large = 0;
  for (const file of files.slice(0, MAX_FILES)) {
    signal.throwIfAborted();
    const read = await readText(path.join(cwd, file));
    if (read === "large") large += 1;
    if (typeof read === "string") continue;
    for (const match of findSecrets(read.content)) report({
      ruleId: `source-secret:${match.kind}`, severity: /(?:^|[/.])(?:tests?|__tests__|fixtures?|spec)(?:[/.]|$)/i.test(file) ? "low" : "high", cwe: "CWE-798", target: file,
      title: `소스에 ${match.label}가 적혀 있음`, evidence: `${match.count}건 (예: ${match.sample})`,
      remediation: "키를 폐기하고 새로 발급한 뒤 환경변수나 비밀 저장소에서 읽게 하세요. Git 기록에도 남아 있습니다.",
    });
  }
  if (large) note(`1MB가 넘는 파일 ${large}개는 읽지 않았습니다.`);
  if (files.length > MAX_FILES) throw new Error(`파일이 많아 앞의 ${MAX_FILES}개만 읽었습니다.`);
}

interface Advisory { title: string; url: string; severity: string }
const SEVERITY: Record<string, Severity> = { critical: "critical", high: "high", moderate: "medium", low: "low", info: "info" };
const RANK = ["info", "low", "moderate", "high", "critical"];

/** Both formats as package → advisories. Throws when the tool did not give a usable report. */
export function readAdvisories(tool: "bun" | "npm", stdout: string): Map<string, Advisory[]> {
  let report: Record<string, unknown>;
  try {
    report = JSON.parse(stdout.slice(Math.max(0, stdout.indexOf("{")))) as Record<string, unknown>;
  } catch {
    throw new Error(`${tool} audit 결과를 읽지 못했습니다.`);
  }
  if (report === null || typeof report !== "object" || (tool === "npm" && (typeof report.vulnerabilities !== "object" || report.vulnerabilities === null))) {
    throw new Error(`${tool} audit이 결과를 주지 않았습니다.`);
  }
  const packages = new Map<string, Advisory[]>();
  const entries = tool === "npm"
    ? Object.entries(report.vulnerabilities as Record<string, { via?: unknown[] }>).map(([name, value]) => [name, value.via] as const)
    : Object.entries(report);
  for (const [name, list] of entries) {
    if (!Array.isArray(list)) throw new Error(`${tool} audit 결과 형식이 예상과 다릅니다.`);
    // npm repeats a dependent package with the name of the vulnerable one; only the source is listed.
    const advisories = list.filter((item): item is Advisory => typeof item === "object" && item !== null && typeof (item as Advisory).severity === "string");
    if (advisories.length) packages.set(name, advisories);
  }
  return packages;
}

/** Fixed, so a registry set in the project's .npmrc or bunfig.toml cannot receive the package list. */
const REGISTRY = "https://registry.npmjs.org/";

/** The one check that talks to a server outside the scope: the package names and versions go to npm's advisory API. */
export async function checkDependencies({ cwd, client, report, note }: CheckContext) {
  const hasBun = existsSync(path.join(cwd, "bun.lock"));
  if (!hasBun && !existsSync(path.join(cwd, "package-lock.json"))) throw new SkipCheck("bun.lock이나 package-lock.json이 없습니다.");
  const tool = hasBun ? "bun" : "npm";
  note(`패키지 이름과 버전을 ${REGISTRY}에 보내 확인했습니다.`);
  const { stdout } = hasBun
    ? await run(process.versions.bun ? process.execPath : "bun", ["audit", "--json", `--registry=${REGISTRY}`], cwd, client.signal, 90_000)
    : await run("npm", ["audit", "--json", "--package-lock-only", `--registry=${REGISTRY}`], cwd, client.signal, 90_000);
  for (const [name, advisories] of readAdvisories(tool, stdout)) {
    const worst = advisories.reduce((a, b) => (RANK.indexOf(b.severity) > RANK.indexOf(a.severity) ? b : a));
    report({
      ruleId: `dependency:${name}`, severity: SEVERITY[worst.severity] ?? "medium", cwe: "CWE-1395", target: `${hasBun ? "bun.lock" : "package-lock.json"} · ${name}`,
      title: `알려진 취약점이 있는 패키지: ${name}`,
      evidence: advisories.slice(0, 5).map((item) => `${item.severity}: ${item.title} ${item.url}`).join("\n") + (advisories.length > 5 ? `\n외 ${advisories.length - 5}건` : ""),
      remediation: `\`${tool} audit\`으로 고친 버전을 확인하고 패키지를 올린 뒤 테스트하세요.`,
    });
  }
}
