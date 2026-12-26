import { createHash } from "node:crypto";
import { appendFile } from "node:fs/promises";
import path from "node:path";
import { writePrivateFileAtomic } from "../atomic-file";
import { AuditClient, loggableUrl } from "./http";
import { maskSensitive } from "./patterns";
import { buildReport } from "./report";
import { ScopeError, ScopeGuard, parseTarget } from "./scope";
import { checkDependencies, checkSourceSecrets, findUnlinkedTargets } from "./source-checks";
import { ScopeConflictError, auditDir, createAuditDir, listAuditIds, loadScope, readRecord, readRegularFile, summarize } from "./store";
import { SEVERITIES, checksForMode, type AccessControlInput, type AuditMode, type AuditRecord, type AuditSummary, type CheckId, type SecurityScope } from "./types";
import {
  SkipCheck, checkAccessControl, checkBaseline, checkClientSecrets, checkExposedFiles, checkHeaders, checkPii, checkTls,
  newSiteVisits, parseSignInHeader, signInSecrets, type CheckContext,
} from "./web-checks";

interface LiveAudit {
  record: AuditRecord;
  controller: AbortController;
  finished: Promise<void>;
}

declare global {
  // One running audit per project; on globalThis so every route bundle sees the same map.
  var __cueloSecurityAudits: Map<string, LiveAudit> | undefined;
  var __cueloSecurityStarting: Set<string> | undefined;
}
const live = () => (globalThis.__cueloSecurityAudits ??= new Map());
const starting = () => (globalThis.__cueloSecurityStarting ??= new Set());

export class AuditBusyError extends Error {}

const RUN: Record<CheckId, (context: CheckContext) => Promise<void>> = {
  headers: checkHeaders,
  tls: checkTls,
  exposed_files: checkExposedFiles,
  owasp_baseline: checkBaseline,
  pii_exposure: checkPii,
  secrets: async (context) => {
    // A site that does not answer must not hide what is in the source.
    const results = await Promise.allSettled([checkSourceSecrets(context), checkClientSecrets(context)]);
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
  },
  deps: checkDependencies,
  access_control: checkAccessControl,
};

function validateAccessControl(guard: ScopeGuard, input: AccessControlInput): AccessControlInput {
  const hasResources = input.urls.length > 0;
  if (!hasResources && !input.walkSignedIn) throw new ScopeError("B 계정 자료 주소는 1개에서 20개까지 넣을 수 있습니다.");
  if (!hasResources && input.headerB.trim()) throw new ScopeError("B 계정의 자료 주소도 적어 주세요. 계정 하나로 점검하려면 B 계정을 비워 주세요.");
  try {
    parseSignInHeader(input.headerA);
    if (hasResources) parseSignInHeader(input.headerB);
  } catch (error) {
    throw new ScopeError((error as Error).message);
  }
  if (input.headerA.trim() === input.headerB.trim()) throw new ScopeError("A 계정과 B 계정의 로그인 헤더가 같습니다.");
  if (input.urls.length > 20) throw new ScopeError("B 계정 자료 주소는 1개에서 20개까지 넣을 수 있습니다.");
  if (input.walkSignedIn) {
    // The sign-in header goes to every page that is read, so there must be exactly one site to send it to.
    if (guard.targets.length !== 1) throw new ScopeError("로그인한 화면을 점검할 때는 점검할 주소를 하나만 적어 주세요.");
    const [target] = guard.targets;
    if (target.protocol !== "https:" && !/^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(target.hostname)) throw new ScopeError("로그인 정보는 HTTPS 주소에만 보낼 수 있습니다.");
  }
  const urls = input.urls.map((value) => {
    const url = parseTarget(value);
    if (!guard.contains(url)) throw new ScopeError(`점검 범위 밖 주소입니다: ${loggableUrl(url)}`);
    return url.href;
  });
  return { ...input, urls };
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
/** What the web checks looked at. Two audits are compared, or one repeated, only when this is the same. */
const coverageOf = (scope: SecurityScope) => digest([scope.targets, scope.out_of_scope, scope.pii_paths]);

/** `rerunOf` names the audit being repeated; it is refused when the saved scope has changed since. */
export async function startAudit(cwd: string, mode: AuditMode, accessControl: AccessControlInput | null, rerunOf: string | null = null, revision?: string): Promise<AuditRecord> {
  if (live().has(cwd) || starting().has(cwd)) throw new AuditBusyError("이 프로젝트의 점검이 이미 진행 중입니다.");
  starting().add(cwd);
  try {
    const saved = await loadScope(cwd);
    if (!saved.exists) throw new ScopeError("점검 범위를 먼저 저장해 주세요.");
    if (saved.error) throw new ScopeError(saved.error);
    if (revision !== undefined && revision !== saved.revision) {
      throw new ScopeConflictError("저장한 뒤 점검 설정이 바뀌었습니다. 파일을 다시 불러와 확인한 뒤 시작해 주세요.");
    }
    const scope = { ...saved.scope, mode };
    if (rerunOf !== null && (await getAudit(cwd, rerunOf))?.audit.coverage.scope !== coverageOf(scope)) {
      throw new ScopeError("이 점검 뒤에 점검 범위가 바뀌었습니다. 「새 점검」에서 지금 범위를 확인하고 시작해 주세요.");
    }
    const guard = new ScopeGuard(scope);
    const accounts = mode === "active" && accessControl ? validateAccessControl(guard, accessControl) : null;
    const available = checksForMode(mode);
    const chosen = scope.allowed_checks.length ? available.filter((id) => scope.allowed_checks.includes(id)) : available;
    if (!chosen.length) throw new ScopeError("이 모드에서 실행할 점검 항목이 없습니다.");
    if (chosen.includes("access_control") && !accounts) throw new ScopeError("심층 점검에는 테스트 계정의 로그인 헤더가 필요합니다.");

    const now = new Date();
    const { id, dir } = await createAuditDir(cwd, now);
    const record: AuditRecord = {
      version: 1, id, project: maskSensitive(scope.project || path.basename(cwd)), mode, status: "running", startedAt: now.toISOString(), finishedAt: null,
      targets: scope.targets, coverage: { scope: coverageOf(scope), access: accounts ? digest(accounts.walkSignedIn ? [accounts.urls, "signed-in pages"] : accounts.urls) : null },
      folder: maskSensitive(path.basename(cwd)), requests: 0, checks: chosen.map((check) => ({ id: check, state: "pending" })), findings: [],
    };
    const snapshot = { ...scope, project: maskSensitive(scope.project), owner: maskSensitive(scope.owner) };
    await writePrivateFileAtomic(path.join(dir, "scope.json"), `${JSON.stringify(snapshot, null, 2)}\n`);
    await save(dir, record);
    const controller = new AbortController();
    const finished = execute(cwd, dir, record, guard, accounts, controller.signal)
      .catch((error: unknown) => {
        record.status = "failed";
        record.error = `결과를 저장하지 못했습니다: ${error instanceof Error ? error.message : String(error)}`;
        console.error("[security-audit]", error);
      })
      .finally(() => { live().delete(cwd); });
    live().set(cwd, { record, controller, finished });
    return record;
  } finally {
    starting().delete(cwd);
  }
}

const save = (dir: string, record: AuditRecord) => writePrivateFileAtomic(path.join(dir, "findings.json"), `${JSON.stringify(record, null, 2)}\n`);

async function execute(cwd: string, dir: string, record: AuditRecord, guard: ScopeGuard, accessControl: AccessControlInput | null, signal: AbortSignal) {
  const secrets = accessControl ? [accessControl.headerA, accessControl.headerB].filter((line) => line.trim()).flatMap(signInSecrets).sort((a, b) => b.length - a.length) : [];
  const clean = (text: string) => maskSensitive(text, secrets);
  const log = (event: string) => appendFile(path.join(dir, "audit.log"), `${new Date().toISOString()} ${clean(event)}\n`, { mode: 0o600 });
  const client = new AuditClient(guard, signal, async (entry) => {
    record.requests = client.requests;
    const masked = Object.fromEntries(Object.entries(entry).map(([key, value]) => [key, typeof value === "string" ? clean(value) : value]));
    await appendFile(path.join(dir, "evidence", "requests.jsonl"), `${JSON.stringify(masked)}\n`, { mode: 0o600 });
    await log(`GET ${entry.url} -> ${entry.status ?? entry.error}`);
  });
  const site = newSiteVisits();
  let outcome: Pick<AuditRecord, "status" | "error">;
  try {
    await log(`start mode=${record.mode} rate=${guard.scope.rate_limit_rps}rps targets=${guard.targets.map(loggableUrl).join(",")}`);
    await guard.verifyOwnership(async (url) => {
      const response = await client.get(url, { maxBytes: 4096, requireTrustedTls: false });
      if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
      return response.body.toString("utf8");
    });
    await log(`ownership ok method=${guard.scope.authorization.method}`);
    if (record.checks.some((check) => check.id === "deps" || check.id === "secrets")) {
      record.unlinkedTargets = await findUnlinkedTargets(cwd, client).catch(async (error: unknown) => {
        signal.throwIfAborted();
        // Only a hint is lost; the checks themselves say what they could not read.
        await log(`project link unknown: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
      });
    }
    for (const check of record.checks) {
      signal.throwIfAborted();
      check.state = "running";
      const notes: string[] = [];
      await log(`check ${check.id} start`);
      try {
        await RUN[check.id]({
          client, cwd, mode: record.mode, accessControl, site,
          note: (text) => notes.push(clean(text)),
          report: (finding) => {
            const id = createHash("sha256").update(`${check.id}\n${finding.ruleId}\n${finding.target}`).digest("hex").slice(0, 16);
            if (record.findings.some((known) => known.id === id)) return;
            record.findings.push({
              ...finding, id, check: check.id, ruleId: clean(finding.ruleId), title: clean(finding.title), target: clean(finding.target), evidence: clean(finding.evidence),
            });
          },
        });
        check.state = "done";
      } catch (error) {
        signal.throwIfAborted();
        check.state = error instanceof SkipCheck ? "skipped" : "error";
        notes.unshift(clean(error instanceof Error ? error.message : String(error)));
      }
      if (notes.length) check.note = notes.join(" ");
      record.requests = client.requests;
      record.reach = {
        pages: site.pages.size, signedInPages: site.signedIn.size, signIn: [...site.signIn],
        isPartial: (await Promise.all(site.walks.values())).some((walk) => walk.isPartial),
      };
      record.findings.sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
      await log(`check ${check.id} ${check.state}`);
      await save(dir, record);
    }
    await compare(cwd, record);
    outcome = { status: "completed" };
  } catch (error) {
    if (signal.aborted) {
      outcome = { status: "cancelled" };
      for (const check of record.checks) if (check.state === "running") check.state = "pending";
    } else outcome = { status: "failed", error: clean(error instanceof Error ? error.message : String(error)) };
  }
  // The live record stays "running" until both files are written, so nobody sees an ended audit without its report.
  const ended: AuditRecord = { ...record, ...outcome, requests: client.requests, finishedAt: new Date().toISOString() };
  await log(`end status=${ended.status} findings=${ended.findings.length} requests=${ended.requests}`);
  await writePrivateFileAtomic(path.join(dir, "report.md"), buildReport(ended));
  await save(dir, ended);
}

/** Mark what is new since the last completed audit of the same scope, and list what went away. */
async function compare(cwd: string, record: AuditRecord) {
  for (const id of await listAuditIds(cwd)) {
    if (id === record.id) continue;
    const dir = await auditDir(cwd, id);
    const previous = dir ? await readRecord(dir, false) : null;
    if (previous?.status !== "completed" || previous.coverage?.scope !== record.coverage.scope) continue;
    const finished = (audit: AuditRecord) => audit.checks.filter((check) => check.state === "done").map((check) => check.id);
    const before = finished(previous);
    // Passive and the other modes read different file lists, so that check is compared only like for like.
    const comparable = new Set(finished(record).filter((check) => before.includes(check)
      && (check !== "exposed_files" || (previous.mode === "passive") === (record.mode === "passive"))
      && (check !== "access_control" || previous.coverage.access === record.coverage.access)));
    const known = new Set(previous.findings.map((finding) => finding.id));
    const current = new Set(record.findings.map((finding) => finding.id));
    for (const finding of record.findings) if (comparable.has(finding.check)) finding.isNew = !known.has(finding.id);
    record.comparison = {
      previousId: id,
      resolved: previous.findings.filter((finding) => comparable.has(finding.check) && !current.has(finding.id))
        .map(({ id: findingId, ruleId, severity, title, target }) => ({ id: findingId, ruleId, severity, title, target })),
    };
    return;
  }
}

export async function listAudits(cwd: string, limit = 30): Promise<AuditSummary[]> {
  const running = live().get(cwd)?.record;
  const records = await Promise.all((await listAuditIds(cwd)).slice(0, limit).map(async (id) => {
    if (running?.id === id) return running;
    const dir = await auditDir(cwd, id);
    return dir ? readRecord(dir, false) : null;
  }));
  return records.filter((record) => record !== null).map(summarize);
}

export async function getAudit(cwd: string, id: string): Promise<{ audit: AuditRecord; report: string | null } | null> {
  const running = live().get(cwd)?.record;
  if (running?.id === id) return { audit: running, report: null };
  const dir = await auditDir(cwd, id);
  const audit = dir ? await readRecord(dir, false) : null;
  if (!dir || !audit) return null;
  return { audit, report: await readRegularFile(path.join(dir, "report.md")).catch(() => null) };
}

/** Stop a running audit and wait until its record is written. False when it is not running. */
export async function cancelAudit(cwd: string, id: string): Promise<boolean> {
  const running = live().get(cwd);
  if (running?.record.id !== id) return false;
  running.controller.abort(new Error("사용자가 점검을 중지했습니다."));
  await running.finished;
  return true;
}

