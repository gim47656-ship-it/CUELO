import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Exec } from "./index";

/**
 * 이 세션이 만든 공식 ego TaskSpace의 기록과 정리(사용자 결정 2026-12-22: 답변이 끝나면 닫는다).
 * `claim-prelude.js`가 ego 런타임의 `createTaskSpace`를 감싸 공간이 생기는 순간 세션 파일에 한 줄을 남기고, 사용자에게 넘기는 순간
 * (`handOff()`, `finish({ keep })`)에도 한 줄을 더한다. 이름이나 소유 표시로 고르면 동시에 도는 다른 세션의 공간까지 닫으므로 이 기록만 근거로 쓴다.
 * `ego_browser`는 스크립트 앞에, 셸 호출은 `linux/bin/ego-browser` 래퍼가 앞에 붙인다. 그 파일은 오류 줄 번호가 밀리지 않게 한 줄이어야 한다.
 */
export interface SpaceClaim {
  id: number;
  /** 이 세션이 만들지 않은 공간을 넘기면 `handed` 줄만 남아 이름이 없다. */
  name?: string;
  /** 공간을 만든 ego 브라우저 프로세스. 번호는 이 프로세스 안에서만 유일하다. */
  host: number;
  /** 공간과 함께 생긴 첫 탭. `useOrCreateTaskSpace()`처럼 저수준으로 만든 공간에서는 ego가 이 탭의 주인을 `unknown`으로 두고, `finish()`가 닫지 않고 사용자에게 넘긴다. */
  tab?: string;
  /** 사용자에게 넘긴 횟수. 넘길 때마다 1인 줄이 붙고 읽을 때 더한다. */
  handed?: number;
  /** 넘긴 답변이 끝났을 때의 `handed`. 지금 값과 다르면 그 뒤에 다시 넘긴 것이다. */
  ended?: number;
  /** 그다음 답변까지 끝났을 때의 `handed`. 지금 값과 같고 아직 열려 있으면 알린다. */
  due?: number;
  /** 사용자에게 알렸다. */
  told?: boolean;
}

export interface KeptSpace {
  claim: SpaceClaim;
  titles: string[];
  /** unsaved: 저장하지 않은 입력이 있다. unknown: 페이지가 답하지 않아 확인하지 못했다. left: 사용자에게 넘어가 있다. */
  reason: "unsaved" | "unknown" | "left";
}

export const claimsDir = (): string => process.env.CUELO_EGO_CLAIMS_DIR || join(homedir(), ".omp", "agent", "ego-spaces");
export const claimsPath = (key: string): string => join(claimsDir(), `${key}.jsonl`);

/** 이름이 같은 하위 에이전트(`<부모 대화>/Maker.jsonl`)가 여럿이라 대화 파일의 전체 경로를 폴더째 옮겨 쓴다. 래퍼도 같은 규칙으로 만든다. */
const fileKey = (sessionFile: string): string => resolve(sessionFile).replace(/\.jsonl$/, "").replace(/^\//, "");

/** 기록 파일 이름. 셸은 세션 id(`PI_SESSION_ID`)를, eval Python은 대화 파일(`PI_SESSION_FILE`)만 받아 둘 다 본다. */
export const claimKeys = (sessionId: string, sessionFile?: string): string[] => [sessionId, ...(sessionFile ? [fileKey(sessionFile)] : [])];

/** 하위 에이전트 대화 파일은 `<부모 대화 이름>/<이름>.jsonl`이다. 그 부모의 기록 이름. */
export const parentClaimKey = (sessionFile: string): string => fileKey(dirname(sessionFile));

const hook = readFileSync(join(import.meta.dir, "claim-prelude.js"), "utf8").trim();
export const claimPrelude = (key: string): string => `globalThis.__cueloEgoClaims=${JSON.stringify(claimsPath(key))};${hook}`;

function readLines(key: string): SpaceClaim[] {
  try {
    return readFileSync(claimsPath(key), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as SpaceClaim);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** 한 공간의 줄은 여러 개이고, 셸로 만들어 eval Python으로 넘기면 파일도 갈린다. 합쳐서 공간마다 하나로 돌려준다. 파일끼리는 순서가 없어 횟수는 더하거나 큰 쪽을 쓴다. */
export function readClaims(...keys: string[]): SpaceClaim[] {
  const claims = new Map<string, SpaceClaim>();
  for (const line of keys.flatMap(readLines)) {
    const at = `${line.host} ${line.id}`;
    const before = claims.get(at);
    const claim = { ...before, ...line };
    if (before?.handed) claim.handed = before.handed + (line.handed ?? 0);
    for (const mark of ["ended", "due"] as const) if (before?.[mark]) claim[mark] = Math.max(before[mark], line[mark] ?? 0);
    claims.set(at, claim);
  }
  return [...claims.values()];
}

const same = (a: SpaceClaim, b: SpaceClaim) => a.id === b.id && a.host === b.host;

export function dropClaims(key: string, gone: readonly SpaceClaim[]): void {
  const left = readClaims(key).filter((claim) => !gone.some((item) => same(item, claim)));
  if (left.length === 0) return rmSync(claimsPath(key), { force: true });
  const next = `${claimsPath(key)}.${process.pid}`;
  writeFileSync(next, left.map((claim) => `${JSON.stringify(claim)}\n`).join(""));
  renameSync(next, claimsPath(key));
}

export function addClaims(key: string, claims: readonly SpaceClaim[]): void {
  mkdirSync(dirname(claimsPath(key)), { recursive: true });
  appendFileSync(claimsPath(key), claims.map((claim) => `${JSON.stringify(claim)}\n`).join(""));
}

/**
 * 페이지 안에서 돈다. 사용자나 에이전트가 고친 입력이 남았는지 본다. `:user-valid`/`:user-invalid`는 실제 입력을 거친 칸에만 붙어,
 * 값이 미리 채워진 화면이나 `defaultValue`를 함께 바꾸는 React 화면에서도 맞는다. 아직 포커스가 있는 칸에는 붙지 않아 따로 본다.
 * 편집기(`contenteditable`)에는 그 표시가 없어, 포커스가 있거나 페이지가 클릭이나 키 입력을 받은 적 있으면 그 안의 글을 남은 것으로 본다. 검색 칸은 저장할 입력이 아니다. 페이지가 스스로 이탈을 막으면(`beforeunload`) 그 판단을 따른다. 다른 출처의 iframe 안은 볼 수 없다.
 */
export function hasUnsavedInput(): boolean {
  const SKIP = /^(?:hidden|submit|button|reset|image|search)$/;
  const edited = (root: Document | ShadowRoot): boolean => {
    const focused = root.activeElement;
    for (const element of root.querySelectorAll<HTMLElement>("*")) {
      if (element.shadowRoot && edited(element.shadowRoot)) return true;
      if (element.tagName === "IFRAME") {
        const inner = (element as HTMLIFrameElement).contentDocument;
        if (inner && edited(inner)) return true;
        continue;
      }
      if (element.isContentEditable && element.textContent?.trim()
        && (element === focused || element.ownerDocument.defaultView?.navigator.userActivation.hasBeenActive)) return true;
      if (!/^(?:INPUT|TEXTAREA|SELECT)$/.test(element.tagName)) continue;
      const field = element as HTMLInputElement;
      if (SKIP.test(field.type) || element.closest('[role="search"],[role="searchbox"],[role="combobox"]')) continue;
      const choice = /^(?:checkbox|radio|select-one|select-multiple)$/.test(field.type);
      if (!choice && !field.value) continue;
      if (element.matches(":user-valid,:user-invalid") || (!choice && element === focused)) return true;
    }
    return false;
  };
  if (edited(document)) return true;
  const leave = document.createEvent("BeforeUnloadEvent") as BeforeUnloadEvent;
  leave.initEvent("beforeunload", false, true);
  window.dispatchEvent(leave);
  return leave.defaultPrevented || Boolean(leave.returnValue);
}

const MARK = "cuelo-ego-sweep: ";

/** ego 런타임에서 돈다. 공간을 새로 만들거나 되찾지 않고, 기록에 있으며 에이전트가 아직 쥔 공간만 닫는다.
 * 넘긴 공간에 명령을 보내면 ego가 스크립트 전체를 멈추므로 목록에 있는 제목만 읽는다(0.6.6.20 실측). */
export function buildSweep(claims: readonly SpaceClaim[]): string {
  return `const claims = ${JSON.stringify(claims)};
const unsaved = ${hasUnsavedInput.toString()};
const within = (work, ms, otherwise) => {
  let timer;
  return Promise.race([
    Promise.resolve(work).catch(() => otherwise),
    new Promise((resolve) => { timer = setTimeout(resolve, ms, otherwise); }),
  ]).finally(() => clearTimeout(timer));
};
const spaces = await listTaskSpaces();
const gone = [], kept = [];
for (const claim of claims) {
  const space = claim.host === process.ppid ? spaces.find((item) => item.id === claim.id && item.name === claim.name) : undefined;
  if (!space) { gone.push(claim); continue; }
  if (space.createdBy !== "agent") continue;
  if (space.ownership !== "agent") { kept.push({ claim, titles: space.recentTabTitles ?? [], reason: "left" }); continue; }
  try {
    const task = await taskSpace(space.id);
    const tabs = await task.tabs();
    const found = [];
    for (const tab of tabs) {
      if (tab.openedBy === "user") continue;
      // 열린 confirm이나 alert는 페이지를 멈춰 아래 확인이 답을 받지 못한다(2026-12-27 집 PC). 취소로 닫고, 이어서 뜨는 창도 세 번까지 닫는다.
      if (tab.page && (tab.openedBy === "agent" || tab.targetId === claim.tab)) {
        for (let i = 0; i < 3 && await within(tab.page.dismissDialog(), 5000, false); i++);
      }
      const state = tab.page ? await within(tab.page.evaluate(unsaved).then((dirty) => dirty ? "unsaved" : ""), 3000, "unknown") : "unknown";
      if (state) found.push({ state, title: tab.title });
    }
    if (found.length > 0) {
      kept.push({ claim, titles: found.map((tab) => tab.title), reason: found.some((tab) => tab.state === "unsaved") ? "unsaved" : "unknown" });
      continue;
    }
    const first = tabs.find((tab) => tab.openedBy === "unknown" && tab.targetId === claim.tab);
    if (first) await first.page.close();
    // 마지막 탭이 닫히면 공간도 사라진다.
    if (!first || (await listTaskSpaces()).some((item) => item.id === space.id)) await task.finish({ keep: [] });
    gone.push(claim);
  } catch (error) {
    console.error("cuelo: TaskSpace " + space.id + " was not closed:", error);
  }
}
console.log(${JSON.stringify(MARK)} + JSON.stringify({ gone, kept }));
`;
}

/** 기록된 공간을 정리하고 남긴 공간을 돌려준다. ego가 꺼져 있거나 실패하면 기록을 그대로 두고 다음 기회에 다시 본다. */
export async function sweepSpaces(exec: Exec, keys: readonly string[]): Promise<KeptSpace[]> {
  const claims = readClaims(...keys);
  if (claims.length === 0) return [];
  const result = await exec(["nodejs"], buildSweep(claims), { timeoutMs: 60_000, allowLaunch: false });
  // ego-browser nodejs는 console.log를 stderr로 보낼 수 있다.
  const line = `${result.stdout}\n${result.stderr}`.split("\n").find((text) => text.startsWith(MARK));
  if (result.code !== 0 || !line) return [];
  const { gone, kept } = JSON.parse(line.slice(MARK.length)) as { gone: SpaceClaim[]; kept: KeptSpace[] };
  if (gone.length > 0) for (const key of keys) dropClaims(key, gone);
  return kept;
}

/** 이 세션이 띄운 `ego-browser` 명령이 아직 도는지(이름 붙인 서비스, `nohup`, 백그라운드 작업). */
export function egoCommandRunning(sessionId: string, sessionFile?: string): boolean {
  return readdirSync("/proc").some((pid) => {
    if (!/^\d+$/.test(pid)) return false;
    try {
      if (!readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("ego-browser")) return false;
      const env = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
      return env.includes(`PI_SESSION_ID=${sessionId}`) || (sessionFile !== undefined && env.includes(`PI_SESSION_FILE=${sessionFile}`));
    } catch {
      // 읽는 사이 끝났거나 다른 사용자의 프로세스다. 이 세션이 띄운 것이 아니다.
      return false;
    }
  });
}
