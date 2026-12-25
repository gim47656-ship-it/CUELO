import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { withFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { writePrivateFileAtomic } from "../atomic-file";
import { overviewOf } from "./guide";
import { ScopeError, parseScope } from "./scope";
import { countSeverities, checksForMode, type AuditRecord, type AuditSummary, type ScopeResponse, type SecurityScope } from "./types";

export const SCOPE_FILE = "cuelo-security.json";
const AUDIT_ID = /^\d{8}-\d{6}(?:-[0-9a-f]{4})?$/;

const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const revisionOf = (raw: string) => createHash("sha256").update(raw).digest("hex").slice(0, 16);

/** A regular file's text, or null when it is missing. A link is refused, so nothing outside the project is read. */
export async function readRegularFile(file: string): Promise<string | null> {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (isMissing(error)) return null;
    if ((error as NodeJS.ErrnoException).code === "ELOOP") throw new ScopeError(`${path.basename(file)}이(가) 링크라서 읽지 않습니다.`);
    throw error;
  }
  try {
    if (!(await handle.stat()).isFile()) throw new ScopeError(`${path.basename(file)}이(가) 일반 파일이 아닙니다.`);
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

const readScopeText = (cwd: string) => readRegularFile(path.join(cwd, SCOPE_FILE));

function parseJson(raw: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new ScopeError(`${SCOPE_FILE}이 올바른 JSON이 아닙니다. 파일을 고치거나 지운 뒤 다시 열어 주세요.`);
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new ScopeError(`${SCOPE_FILE}의 내용이 JSON 객체가 아닙니다.`);
  return value as Record<string, unknown>;
}

function defaultScope(cwd: string): SecurityScope {
  return {
    project: path.basename(cwd), owner: "",
    authorization: { method: "well_known", proof: `cuelo-verify=${randomBytes(16).toString("hex")}`, verified_at: null },
    mode: "safe", targets: [], include_subdomains: false, out_of_scope: [], allowed_checks: checksForMode("active"),
    rate_limit_rps: 2, allow_private: false, pii_paths: [],
  };
}

/** The saved scope for the form. A file that fails validation still fills the form, with the reason. */
export async function loadScope(cwd: string): Promise<ScopeResponse> {
  const raw = await readScopeText(cwd);
  const fallback = defaultScope(cwd);
  if (raw === null) return { cwd, exists: false, revision: null, scope: fallback };
  const revision = revisionOf(raw);
  const value = parseJson(raw);
  try {
    return { cwd, exists: true, revision, scope: parseScope(value) };
  } catch (error) {
    if (!(error instanceof ScopeError)) throw error;
    const list = (item: unknown) => (Array.isArray(item) ? item.filter((entry): entry is string => typeof entry === "string") : []);
    return {
      cwd, exists: true, revision, error: error.message,
      scope: { ...fallback, targets: list(value.targets), out_of_scope: list(value.out_of_scope), pii_paths: list(value.pii_paths) },
    };
  }
}

export class ScopeConflictError extends Error {}

/** Save the form over the file, keeping fields it does not know. */
export async function saveScope(cwd: string, input: unknown, revision: string | null, attested: boolean): Promise<ScopeResponse> {
  const scope = parseScope(input);
  if (scope.authorization.method === "manual" && !attested) throw new ScopeError("소유한 사이트인지 직접 확인해 주세요.");
  // Only the user's own statement dates the proof; the other methods are checked at every start.
  scope.authorization.verified_at = scope.authorization.method === "manual" ? new Date().toISOString() : null;
  const file = path.join(cwd, SCOPE_FILE);
  return withFileLock(file, async () => {
    const raw = await readScopeText(cwd);
    if ((raw === null ? null : revisionOf(raw)) !== revision) throw new ScopeConflictError("다른 곳에서 점검 범위 파일이 바뀌었습니다. 다시 불러온 뒤 저장해 주세요.");
    const next = `${JSON.stringify({ ...(raw === null ? {} : parseJson(raw)), ...scope }, null, 2)}\n`;
    await writePrivateFileAtomic(file, next);
    return { cwd, exists: true, revision: revisionOf(next), scope };
  });
}

/** `<project>/.cuelo-security/audits`, refused when any part is a link to somewhere else. */
async function auditsRoot(cwd: string, create: boolean): Promise<string | null> {
  const base = path.join(cwd, ".cuelo-security");
  const root = path.join(base, "audits");
  // Each level is checked before anything is written below it.
  for (const dir of [base, root]) {
    if (create) await mkdir(dir, { mode: 0o700 }).catch(ignoreExisting);
    let info;
    try {
      info = await lstat(dir);
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
    if (!info.isDirectory()) throw new ScopeError(".cuelo-security 폴더가 다른 위치로 연결돼 있어 사용할 수 없습니다.");
  }
  // Results name weak points, so they stay out of Git without touching the project's own .gitignore.
  if (create) await writeFile(path.join(base, ".gitignore"), "*\n", { flag: "wx" }).catch(ignoreExisting);
  const real = await realpath(root);
  if (real !== path.join(await realpath(cwd), ".cuelo-security", "audits")) throw new ScopeError(".cuelo-security 폴더가 다른 위치로 연결돼 있어 사용할 수 없습니다.");
  return real;
}

function ignoreExisting(error: unknown) {
  if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
}

export async function createAuditDir(cwd: string, now: Date): Promise<{ id: string; dir: string }> {
  const root = await auditsRoot(cwd, true);
  if (!root) throw new Error("점검 결과 폴더를 만들지 못했습니다.");
  const stamp = new Date(now.getTime() + 9 * 3_600_000).toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  const id = `${stamp}-${randomBytes(2).toString("hex")}`;
  const dir = path.join(root, id);
  await mkdir(path.join(dir, "evidence"), { recursive: true, mode: 0o700 });
  return { id, dir };
}

export async function auditDir(cwd: string, id: string): Promise<string | null> {
  const root = AUDIT_ID.test(id) ? await auditsRoot(cwd, false) : null;
  if (!root) return null;
  const dir = path.join(root, id);
  return (await lstat(dir).catch(() => null))?.isDirectory() ? dir : null;
}

/** A saved record, or null when the folder holds something else (the skill writes there too). */
export async function readRecord(dir: string, isLive: boolean): Promise<AuditRecord | null> {
  let value: AuditRecord;
  try {
    const raw = await readRegularFile(path.join(dir, "findings.json"));
    if (raw === null) return null;
    value = JSON.parse(raw) as AuditRecord;
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof ScopeError) return null;
    throw error;
  }
  if (value?.version !== 1 || !Array.isArray(value.findings) || !Array.isArray(value.checks)) return null;
  return value.status === "running" && !isLive ? { ...value, status: "interrupted" } : value;
}

export async function listAuditIds(cwd: string): Promise<string[]> {
  const root = await auditsRoot(cwd, false);
  return root ? (await readdir(root)).filter((name) => AUDIT_ID.test(name)).sort().reverse() : [];
}

export function summarize(record: AuditRecord): AuditSummary {
  const { id, mode, status, startedAt, finishedAt } = record;
  return { id, mode, status, startedAt, finishedAt, counts: countSeverities(record.findings), unfinished: record.checks.filter((check) => check.state === "error").length, overview: overviewOf(record) };
}
