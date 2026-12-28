import type { CustomToolFactory } from "@oh-my-pi/pi-coding-agent";
import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { claimPrelude } from "./spaces";

export type EgoProfile = "user" | "verify";
/** official: 공식 ego lite(Windows 앱, Linux .deb)의 `ego-browser nodejs`. linux: 공식판이 없는 Linux PC에서 자체 Electron ego 앱의 Agent Space에 붙는 SDK(앱이 꺼져 있으면 띄운다, 앱 런처가 없는 PC만 ego Chromium 격리 창). */
export type EgoHost = "official" | "linux";

export interface EgoBrowserParams {
  /** 일반 스크립트. `intent`와 둘 중 하나만 준다. */
  script?: string;
  /** 정해진 DOM 동작과 같은 페이지의 사후 조건. 임의 코드를 받지 않는다. */
  intent?: EgoIntent;
  profile?: EgoProfile;
  finish?: boolean;
  timeoutMs?: number;
}

/** CSS 선택자만 받는다(공유 탭은 querySelectorAll로 찾으므로 `@N`·`loc=`를 못 쓴다). */
export type EgoIntentAction =
  | { kind: "click"; selector: string }
  | { kind: "fill"; selector: string; text: string }
  | { kind: "type"; text: string; selector?: string }
  | { kind: "press"; key: string; selector?: string }
  | { kind: "waitFor"; selector: string };

export type EgoPostcondition =
  | { kind: "selector"; selector: string }
  | { kind: "text"; selector: string; includes: string }
  | { kind: "url"; includes: string };

export interface EgoIntent {
  /** 사용자가 공유한 탭의 targetId. 없으면 이 세션 TaskSpace의 현재 페이지. */
  targetId?: string;
  actions: EgoIntentAction[];
  postcondition: EgoPostcondition;
  /** 선택자 대기와 사후 조건 대기의 한도(ms). */
  waitMs?: number;
}

export type AutomationStatus = "verified" | "miss" | "uncertain" | "stopped";

export interface AutomationResult {
  status: AutomationStatus;
  reason: string;
  mode: "shared" | "managed";
  targetId?: string;
  /** 실패한 동작의 0부터 센 위치. */
  step?: number;
  code?: string;
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  killed: boolean;
}

export interface ExecOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  /**
   * `false`면 이 호출은 꺼진 ego 앱을 새로 띄우지 않는다. 세션 종료 정리처럼 사용자가 끝낸 앱을 다시 켜면 안 되는 호출이 준다.
   * 생략(undefined)하면 일반 실행과 같다. 붙을 앱이 없으면 그 브라우저로 대신하지 않고 최선 노력 실패를 돌려준다.
   */
  allowLaunch?: boolean;
}

/** `ego-browser <args>`를 실행하고 `input`을 stdin으로 넘긴다. 실행 파일이 없으면 code ENOENT로 throw한다. */
export type Exec = (args: string[], input: string, options: ExecOptions) => Promise<ExecResult>;

export interface EgoDeps {
  exec: Exec;
  sessionId: string;
  host?: EgoHost;
}

/**
 * 프로필 정본: "user"는 ego 기본 프로필(사용자 로그인), "verify"는 사용자가 CUELO 화면 검증 전용으로 만든, 어디에도 로그인하지 않은 프로필.
 * 디렉터리 id(`Profile 2` 등)는 PC마다 다르다(10-22 집은 `Profile 2`가 사용자 프로필이었다). 그래서 표시 이름으로 찾는다.
 */
export const VERIFY_PROFILE_NAME = "CUELO 검증";
/** 검증 프로필이 없을 때의 오류 표지. 다른 프로필로 넘어가지 않는다(사용자 로그인이 든 프로필로 검증하지 않는다). */
export const VERIFY_PROFILE_MISSING = "ego_browser: 검증 프로필이 없다";
export const DEFAULT_TIMEOUT_MS = 120_000;
export const MAX_TIMEOUT_MS = 600_000;
const MAX_HEAD = 20_000;
const MAX_TAIL = 8_000;

const UNAVAILABLE =
  "ego_browser: 이 PC에는 ego lite가 없다(ego-browser 래퍼가 127로 끝났다). 이 PC에서는 ego_browser를 쓸 수 없으니 기존 `browser` 도구(OMP Relay)를 쓴다.";
const LINUX_UNAVAILABLE =
  "ego_browser: 이 PC의 ego 브라우저에 붙지 못했다. `browser.open`으로 대신한다(사용자 브라우저는 `app: { cdp_url: \"http://127.0.0.1:32899\" }`, 검증은 `app: { relay: false }` headless).";
/**
 * Linux SDK는 TaskSpace마다 기본 프로필의 쿠키를 복사한다(ego-browser.mjs copyDefaultCookies). 로그아웃 검증 프로필을 보장할 수 없어 verify는 실행 전에 거절한다.
 */
export const LINUX_VERIFY_UNSUPPORTED =
  "ego_browser: 이 Linux PC에는 검증 프로필이 없다(ego TaskSpace가 사용자 쿠키를 복사한다). CUELO 화면 검증도 profile \"user\"로 하고, 로그아웃 상태가 필요한 확인만 미확인으로 남긴다.";

/** 세션·프로필마다 고정된 TaskSpace 이름. 같은 이름은 ego가 새로 만들지 않고 이어 쓴다. 세션 id를 자르지 않아 다른 세션이 공간을 공유하지 않는다. */
export function spaceName(sessionId: string, profile: EgoProfile): string {
  return `cuelo-${sessionId}-${profile}`;
}

/** 이미 있는 공간에 profileId를 주면 ego가 거절한다. 그 거절만 profileId 없이 이어 쓰기로 바꾼다(그 밖의 오류는 그대로 던진다). */
export const RESUME_ERROR_MARKER = "only applies when creating";

const LINUX_MANAGED_API = 'typeof taskSpace === "function" && typeof ego !== "undefined" && typeof ego.taskPages === "function"';

// Electron removes a Space record when its final tab closes. The Linux SDK can
// then report a failed registry commit despite having closed every managed tab.
const LINUX_FINISH_MANAGED = `const __egoFinishManaged = async (managed, keep, id) => {
  try {
    const result = await managed.finish({ keep });
    return { ...result, done: result.finished };
  } catch (error) {
    const missing = "task space not found: " + id;
    if (keep.length !== 0 || error?.message !== "taskPages.finish: " + missing) throw error;
    // The legacy list can still be stale. Native tab inventory rechecks the bound ID and cannot create, activate or claim anything.
    try { await managed.tabs(); }
    catch (check) {
      if (check?.error_code === "EGO_TASK_SPACE_NOT_FOUND" && check.message === "taskPages.list: " + missing) {
        return { done: true, finished: true, kept: [] };
      }
    }
    throw error;
  }
};
`;

/**
 * 모델 스크립트 앞에 붙이는 머리말. `task`와 `page`(p1)를 묶는다. profileId는 공간을 처음 만들 때만 적용된다.
 * verify는 ego `profiles()`에서 이름이 VERIFY_PROFILE_NAME인 프로필의 id를 쓴다. 없으면 공간을 만들지 않고 던진다.
 */
export function buildPrelude(name: string, profile: EgoProfile, host: EgoHost = "official"): string {
  const quoted = JSON.stringify(name);
  if (host === "linux") {
    // Keep the Linux current-tab facade for existing scripts; only the SDK can bind a named managed page.
    return `const __egoSpace = await taskSpaces.useOrCreate(${quoted});
const __egoNativeSpace = ${LINUX_MANAGED_API} ? taskSpace : undefined;
let __egoManaged;
let __egoBinding;
const __egoBindManaged = async () => {
  if (!__egoNativeSpace) throw new Error("Managed pages require the ego TaskSpace/Page SDK.");
  return __egoManaged ??= await (__egoBinding ??= __egoNativeSpace(__egoSpace.id));
};
${LINUX_FINISH_MANAGED}
const __egoWait = (ms) => {
  const { promise, resolve } = Promise.withResolvers();
  setTimeout(resolve, ms);
  return promise;
};
const __egoAddWait = (p) => {
  try { if (p && typeof p.waitForTimeout !== "function") p.waitForTimeout = __egoWait; } catch {}
  return p;
};
// SDK shared-tab pages differ from managed Pages: text(selector) needs a selector and screenshot(path) takes a path
// string (12-04 home sessions: "Expected a CSS selector", "path" ERR_INVALID_ARG_TYPE). A Proxy over the SDK page swaps in
// only those two methods (and waitForTimeout when the page lacks it); every other read, write, key listing and freeze goes
// to the SDK page unchanged, and the page object itself is never modified by the adapter. text() reads "body"; screenshot
// forwards the original arguments and retries once with a path string only after the SDK rejected them by type. The
// generated path carries a random part so captures from concurrent scripts never share a file. A non-configurable own
// property cannot be substituted by a Proxy, so it is returned as is (the SDK defines these methods on its
// SharedUserPage class, not on the instance).
const __egoAdaptShared = (p) => {
  if (!p) return p;
  const text = (...args) => p.text(...(args[0] === undefined ? ["body", ...args.slice(1)] : args));
  const knownPath = (target) => {
    if (typeof target === "string") return target;
    const path = target?.path;
    return typeof path === "string" ? path : undefined;
  };
  const screenshot = async (...args) => {
    // Read the path the caller asked for once, before the SDK runs, so a later change to the options cannot alter it.
    // A path getter that throws only means the path is unknown; the SDK still gets the original arguments.
    let known;
    try {
      known = knownPath(args[0]);
    } catch {
      known = undefined;
    }
    let result;
    try {
      result = await p.screenshot(...args);
    } catch (error) {
      if (typeof args[0] === "string" || error?.code !== "ERR_INVALID_ARG_TYPE") throw error;
      const path = known ?? "/tmp/ego-shared-tab-" + Date.now() + "-" + crypto.randomUUID() + ".png";
      return (await p.screenshot(path)) ?? path;
    }
    return result ?? known ?? result;
  };
  return new Proxy(p, {
    get: (target, key) => {
      const value = Reflect.get(target, key);
      // Proxy invariants: a non-configurable own property must be reported as is when it is a non-writable value or an
      // accessor without a getter. Sealed but writable methods can still be adapted.
      const own = Reflect.getOwnPropertyDescriptor(target, key);
      if (own && !own.configurable && ("value" in own ? !own.writable : own.get === undefined)) return value;
      if (key === "text" && typeof value === "function") return text;
      if (key === "screenshot" && typeof value === "function") return screenshot;
      if (key === "waitForTimeout" && typeof value !== "function") return __egoWait;
      return typeof value === "function" ? value.bind(target) : value;
    },
    has: (target, key) => key === "waitForTimeout" || Reflect.has(target, key),
  });
};
const __egoFindBound = async () => (await taskSpaces.list()).find((space) => space.id === __egoSpace.id);
let __egoFinished;
const task = {
  id: __egoSpace.id,
  spaceId: __egoSpace.id,
  name: __egoSpace.name,
  page: (label = "p1") => {
    if (label === "p1") return page;
    if (!__egoManaged) throw new Error("Call await task.pages() before looking up a managed Page by label.");
    return __egoAddWait(__egoManaged.page(label));
  },
  newPage: async () => __egoAddWait(await (await __egoBindManaged()).newPage()),
  pages: async () => (await __egoBindManaged()).pages(),
  tabs: async () => (await __egoBindManaged()).tabs(),
  useSharedUserTab: async (targetId, ...rest) => {
    const managed = await __egoBindManaged();
    if (typeof managed.useSharedUserTab !== "function") throw new Error("task.useSharedUserTab requires an ego app SDK with shared-tab support (ego 1.3.24+); the selected host lacks it.");
    return __egoAdaptShared(await managed.useSharedUserTab(targetId, ...rest));
  },
  handOff: () => taskSpaces.handOff(__egoSpace.id),
  takeOver: async () => {
    const resumed = await taskSpaces.takeOver(__egoSpace.id);
    __egoManaged = __egoBinding = undefined;
    return resumed;
  },
  finish: (options = {}) => (__egoFinished ??= (async () => {
    const current = await __egoFindBound();
    if (!current) return { done: true, finished: true, kept: [] };
    if (current.createdBy !== "agent" || current.ownership !== "agent") {
      throw new Error("TaskSpace cleanup refused: the bound space is under user control or was not created by the agent. It was left open; do not replay the script.");
    }
    // Native finish does not reclaim user-owned Spaces or close unmanaged tabs.
    const managed = await __egoBindManaged();
    const keep = options.keep === true ? (await managed.pages()).map(({label}) => label) : options.keep === false ? [] : options.keep ?? [];
    return __egoFinishManaged(managed, keep, __egoSpace.id);
  })()),
};
const __egoPage = __egoAddWait(globalThis.page);
if (__egoPage && typeof __egoPage.locator === "function") {
  for (const method of ["click", "fill", "press", "setInputFiles"]) {
    try { if (typeof __egoPage[method] !== "function") __egoPage[method] = (selector, ...args) => __egoPage.locator(selector)[method](...args); } catch {}
  }
}
`;
  }
  if (profile !== "verify") return `const task = await taskSpace(${quoted});\nconst page = task.page("p1");\n`;
  const wanted = JSON.stringify(VERIFY_PROFILE_NAME);
  const missing = JSON.stringify(`${VERIFY_PROFILE_MISSING}(이름 「${VERIFY_PROFILE_NAME}」). ego lite에서 로그인하지 않은 새 프로필을 이 이름으로 만들어야 한다. 사용자 프로필로 대신 검증하지 않는다.`);
  return `const verifyProfile = (await profiles()).find((item) => item.name === ${wanted});
if (!verifyProfile) throw new Error(${missing});
const task = await taskSpace(${quoted}, { profileId: verifyProfile.id }).catch((error) => {
  if (String(error?.message).includes(${JSON.stringify(RESUME_ERROR_MARKER)})) return taskSpace(${quoted});
  throw error;
});
const page = task.page("p1");
`;
}

const BODY_FAILURE_PREFIX = "cuelo-ego-body-failure: ";
/** 공식 CLI는 스크립트를 모듈로 돌린다. 본문은 함수 안에 들어가므로 맨 앞에 적은 정적 import만 모듈 바깥 수준에 둔다. */
const LEADING_IMPORTS = /^(?:\s*(?:\/\/[^\n]*\n|import\b\s*(?:[\w$*{][^;"'`()]*\bfrom\s*)?(?:"[^"\n]*"|'[^'\n]*')[ \t]*;?))+/;
const HANDED_OFF = "TaskSpace는 닫지 않았다: `task.handOff()`로 사용자에게 넘겼다.";

/**
 * 본문은 머리말과 다른 블록에서 돈다. 11-14~11-19 Linux 9세션이 ego 가이드 예제대로 첫 호출에
 * `const task = await taskSpace(...)`·`const page = task.page("p1")`를 써서 머리말과 겹쳐
 * `SyntaxError: Identifier 'task' has already been declared`로 한 턴씩 버렸다. 블록이면 본문 선언은 가리기만 한다.
 * 이름(문자열)만 준 `taskSpace`는 이 세션 공간을 돌려준다. 그대로 SDK에 넘기면 세션 정리가 모르는 공간이 남는다.
 * 숫자 id(사용자가 넘긴 공간 재개 등)나 값이 있는 옵션(profileId 등)이 붙은 호출은 명시한 요청이라 SDK에 그대로 넘긴다.
 * 본문은 `taskSpace`를 매개변수로 받는 안쪽 함수의 블록에서 돈다. 본문의 `const`·`let`·`var` 선언(`task`, `page`, `taskSpace` 포함)이
 * 머리말과 겹치지 않고, 대체 함수는 머리말 범위에 묶여 본문 선언에 흔들리지 않는다. 본문의 `return` 값은 Linux 앱 SDK에는 그대로 돌려주고,
 * 공식 ego lite에는 출력한다. 공식 Linux CLI(0.6.6.20)는 바깥 수준 `return`이 있으면 스크립트를 모듈로 못 읽어 `await`부터 SyntaxError를 낸다.
 * finish가 true면 스크립트가 던져도 공간을 정리한다. 공식 SDK에서는 본문이 `task.finish`로 이미 끝냈거나 `task.handOff`로 사용자에게 넘긴 공간을
 * 다시 닫지 않는다(끝낸 공간에는 없는 공간이라고, 넘긴 공간에는 사용자 차례라고 던진다).
 */
export function buildScript(name: string, profile: EgoProfile, body: string, finish: boolean, host: EgoHost = "official", reportFailure = false): string {
  const imports = host === "official" ? LEADING_IMPORTS.exec(body)?.[0] ?? "" : "";
  const prelude = `${imports && `${imports}\n`}${buildPrelude(name, profile, host)}const __egoTask = task;
const __egoTaskSpace = typeof taskSpace === "function" ? taskSpace : undefined;
const __egoNamedTaskSpace = (nameOrId, ...rest) => typeof nameOrId === "string" && rest.every((value) => value === undefined || (typeof value === "object" && value !== null && Object.values(value).every((option) => option === undefined)))
  ? Promise.resolve(__egoTask)
  : __egoTaskSpace(nameOrId, ...rest);
`;
  const result = host === "official"
    ? "const __egoReturned = await __egoUserScript(__egoNamedTaskSpace);\nif (__egoReturned !== undefined) console.log(__egoReturned);"
    : "return await __egoUserScript(__egoNamedTaskSpace);";
  const bodyCall = `const __egoUserScript = async (taskSpace) => {\n{\n${body.slice(imports.length)}\n}\n};\n${result}`;
  const run = reportFailure
    ? `try {\n${bodyCall}\n} catch (error) { __egoFailure = { error }; throw error; }\n`
    : bodyCall;
  const finishCall = `await task.finish({ keep: [] }); __egoEnded = "finish";`;
  const scoped = !finish ? run
    : host === "official" ? `for (const method of ["finish", "handOff"]) {
  const end = task[method]?.bind(task);
  if (end) task[method] = async (...args) => { const ended = await end(...args); __egoEnded = method; return ended; };
}
try {\n${run}\n} finally {
  if (!__egoEnded) await task.finish({ keep: [] });
  if (__egoEnded === "handOff") console.log(${JSON.stringify(HANDED_OFF)});
}\n`
    : `let __egoBodyFailed = false;
try {
  ${run}
} catch (error) {
  __egoBodyFailed = true;
  throw error;
} finally {
  try { ${finishCall} }
  catch (error) {
    if (!__egoBodyFailed) throw error;
    ${reportFailure ? "__egoFailure = undefined;" : ""}
    console.error("TaskSpace cleanup failed:", error);
  }
}
`;
  if (!reportFailure) return `${prelude}let __egoEnded;\n${scoped}\n`;
  // Report only the terminal body exception. A startup/cleanup failure has no
  // record; keeping the original stack in it also preserves SDK diagnostics.
  return `${prelude}let __egoFailure, __egoEnded;
try {
  ${scoped}
} catch (error) {
  if (__egoFailure && Object.is(error, __egoFailure.error) && (!${finish} || __egoEnded)) {
    const diagnostic = error?.stack || error?.message || String(error);
    const value = error === null || (typeof error !== "object" && typeof error !== "function");
    const code = typeof error?.error_code === "string" ? error.error_code : undefined;
    const stack = ${JSON.stringify(BODY_FAILURE_PREFIX)} + JSON.stringify({ diagnostic, value, code, finished: __egoEnded === "finish" });
    throw Object.assign(new Error(stack), { stack });
  }
  throw error;
}
`;
}

/**
 * 세션 종료 때 쓰는 정리 스크립트. 공간을 새로 만들지 않고 ego의 목록(listTaskSpaces)에서 이름으로 찾는다.
 * `task.handOff()` 뒤에는 ownership이 "agentDelegatedToUser"로 바뀌고(0.6.0.16 실측), 사용자 소유 공간도 "agent"가 아니다.
 * 에이전트가 만들고 아직 에이전트가 쥔 공간만 닫고, 나머지는 사용자 몫이라 그대로 둔다.
 */
export function buildCleanup(name: string, host: EgoHost = "official"): string {
  const quoted = JSON.stringify(name);
  const list = host === "linux" ? "taskSpaces.list()" : "listTaskSpaces()";
  const finish = host === "linux"
    ? `if (!(${LINUX_MANAGED_API})) { console.log("skipped: managed TaskSpace API unavailable"); return; }
  ${LINUX_FINISH_MANAGED}
  await __egoFinishManaged(await taskSpace(found.id), [], found.id);`
    : "await (await taskSpace(found.id)).finish({ keep: [] });";
  return `const found = (await ${list}).find((space) => space.name === ${quoted});
if (found && found.createdBy === "agent" && found.ownership === "agent") {
  ${finish}
  console.log("closed", found.id);
} else {
  console.log("skipped", found ? found.ownership : "not found");
}
`;
}

function clip(text: string): string {
  if (text.length <= MAX_HEAD + MAX_TAIL) return text;
  return `${text.slice(0, MAX_HEAD)}\n… ${text.length - MAX_HEAD - MAX_TAIL}자 생략 …\n${text.slice(-MAX_TAIL)}`;
}

export function isUnavailable(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

type EgoOutcome = { scriptError: true; ran?: false } | { refused: { by: "ego-profile" | "ego-user-control" } };

export interface EgoRun {
  text: string;
  spaceName: string;
  profile: EgoProfile;
  finished: boolean;
  result?: ExecResult;
  outcome?: EgoOutcome;
  /** intent 호출에만 있다. */
  automation?: AutomationResult;
}

function clampTimeout(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(Math.floor(value), MAX_TIMEOUT_MS);
}

/**
 * 10-27~11-02 ego_browser 실패 중 스크립트 API 오용이 반복됐다(Node 본문에서 `location` 사용, 없는 `page.fill`·`page.on` 호출).
 * SDK 가이드에 답이 있지만 실패한 자리에서는 보이지 않으므로, 오류 원문이 그 모양일 때만 바른 호출을 붙인다.
 */
export function misuseHint(raw: string, host: EgoHost = "official"): string {
  const hints: string[] = [];
  const global = /ReferenceError: (document|window|location|navigator|localStorage|sessionStorage) is not defined/.exec(raw)?.[1];
  if (global) hints.push(`스크립트 본문은 Node에서 돈다. 페이지의 \`${global}\`는 \`page.evaluate(...)\` 안에서만 쓴다(주소는 \`await page.evaluate('location.href')\`).`);
  const missing = /TypeError: page\.([\w$]+) is not a function/.exec(raw)?.[1];
  if (missing === "cdp" && host === "linux") hints.push("Linux ego의 `page`에는 `cdp`가 없다. raw CDP는 전역 `cdp(method, params)`로 부른다(TaskSpace 탭에 적용된다). Linux ego 앱에는 `Page.printToPDF`가 없다.");
  else if (missing && host === "linux") hints.push(`\`page\`에는 \`${missing}\`가 없다. 요소 입력·클릭은 \`page.locator('@N' 또는 CSS 선택자)\`의 \`click\`·\`fill\`·\`press\`로 하고, 다른 API는 도구 설명의 ego-browser 가이드에서 이름을 확인한 뒤 쓴다.`);
  // 공식 SDK(0.6.6.20)의 Page에는 locator가 없다. 예전 안내가 그 이름을 권해 같은 실패가 되풀이됐다.
  else if (missing) hints.push(`\`page\`에는 \`${missing}\`가 없다. 선택자(CSS나 snapshot의 \`@N\`)를 바로 넘긴다: \`page.click(선택자)\`, \`page.fill(선택자, 글)\`, \`page.press(선택자, 키)\`, dblclick, hover, focus, selectOption, setInputFiles. 보기와 기다리기는 snapshot, screenshot, evaluate, waitForSelector, waitForFunction, waitForTimeout이다.`);
  if (host === "linux" && raw.includes("SyntaxError: Cannot use import statement outside a module")) {
    hints.push('Linux scripts run in a Node async function, not a module. Use `const fs = await import("node:fs")` instead of a static import. Do not replay side effects from earlier calls.');
  }
  if (/^Error: Object reference chain is too long\s*$/m.test(raw)) {
    hints.push("In `page.evaluate`, return strings, numbers or shallow plain objects, not DOM nodes, windows or event objects. For a page action with no result, use a function block without `return`. Verify any earlier action before retrying.");
  }
  if (host === "linux" && /^Error: task space not found:/m.test(raw)) {
    hints.push("A guide example's name is not the actual TaskSpace name. Log `task.spaceId` before handoff, and use that same numeric ID only after the user confirms continue. Check `taskSpaces.list()` if the saved ID is missing; never take over a different space.");
  }
  return hints.length ? `\n${hints.join("\n")}` : "";
}

// SDK 판마다 문구가 다르다. 0.6.6.20은 「Control of this task space is with the user, …」로 시작한다.
const USER_CONTROL = /^(?:The user has taken control of this task space(?:, so browser commands are paused\.| and ended the task, so it is no longer assigned to the agent and browser commands are paused\.)|Control of this task space is with the user, [^\r\n]*, so browser commands are paused\.)\r?\nThis is a hard stop,/;

function prefixOutcome(outcome: EgoOutcome, reason: string): string {
  if ("refused" in outcome) return `[refused by ${outcome.refused.by}] Not executed.\n${reason}`;
  return `[script error] ${outcome.ran === false ? "The script does not parse, so nothing ran." : "The script threw; the tool itself worked."}\n${reason}`;
}

/** 스크립트가 파싱되지 않을 때 공식 CLI가 stderr에 남기는 전부. 모듈로 못 읽어 CommonJS로 다시 읽다 난 오류라 실제 원인을 말하지 않는다. */
const UNPARSED = /^SyntaxError: [^\r\n]* at node:internal\/vm:\d+$/;

/** 본문을 실행하지 않고 파싱만 해서 실제 문법 오류와 그 줄을 찾는다. 맨 앞 import는 `buildScript`가 본문 밖에 두므로 빈칸으로 바꾼다. */
function syntaxError(body: string): string | undefined {
  try {
    const inside = body.replace(LEADING_IMPORTS, (imports) => imports.replace(/[^\n]/g, " "));
    new Bun.Transpiler({ loader: "js" }).transformSync(`async () => {\n${inside}\n}`);
  } catch (error) {
    const first = ((error as AggregateError).errors?.[0] ?? error) as { message: string; position?: { line: number; lineText: string } | null };
    const at = first.position && ` (line ${first.position.line - 1}: ${first.position.lineText.trim().slice(0, 200)})`;
    return `SyntaxError: ${first.message}${at || ""}${/^\s*import\b/.test(first.position?.lineText ?? "") ? ". A static import works only at the top of the script; elsewhere use await import(...)." : ""}`;
  }
}

type BodyFailure = { diagnostic: string; value: boolean; finished: boolean; code?: string };

// 뒤에는 Node 판 표시(Linux 앱)나 종료 안내(공식 CLI 0.6.6.20)가 붙는다.
function readBodyFailure(stderr: string): { failure: BodyFailure; stderr: string } | undefined {
  const end = stderr.trimEnd().match(/(?:^|\r?\n)cuelo-ego-body-failure: ([^\r\n]+)(?:(?:\r?\n)+(?:Node\.js v[^\r\n]+|ego's nodejs process exited with code \d+\.))*$/);
  if (!end) return;
  let value: BodyFailure;
  try { value = JSON.parse(end[1]); } catch { return; }
  if (!value || typeof value.diagnostic !== "string" || typeof value.value !== "boolean" ||
      typeof value.finished !== "boolean" || (value.code !== undefined && typeof value.code !== "string")) return;
  const start = end.index! + (end[0].startsWith("\r\n") ? 2 : end[0].startsWith("\n") ? 1 : 0);
  return { failure: value, stderr: stderr.slice(0, start) + value.diagnostic + stderr.slice(start + BODY_FAILURE_PREFIX.length + end[1].length) };
}

function isUserControl(diagnostic: string): boolean {
  return USER_CONTROL.test(diagnostic.replace(/^Error: (?:\w+(?:\.\w+)*: )?/, ""));
}

function classifyExit(result: ExecResult, failure?: BodyFailure): EgoOutcome | undefined {
  const { code, stdout, stderr } = result;
  const userControl = { refused: { by: "ego-user-control" } } as const;
  // If the script caught the SDK's hard stop, the SDK flushes its owned
  // message instead of buffered script output and can exit normally.
  if (code === 0) return USER_CONTROL.test(stdout.trimStart()) ? userControl : undefined;
  if (code !== 1) return;
  if (!failure) {
    if (isUserControl(stderr.trimStart()) ||
        stderr.startsWith("Error: TaskSpace cleanup refused: the bound space is under user control or was not created by the agent.")) return userControl;
    // Linux compiles the submitted string before invoking it. An SDK/host
    // module parse failure does not have the SDK's AsyncFunction call site.
    if (/^SyntaxError:[^\r\n]*\r?\n +at new AsyncFunction \(<anonymous>\)\r?\n +at execute \([^\r\n]*[/\\]ego-browser[/\\]/m.test(stderr)) return { scriptError: true };
    return;
  }
  const { diagnostic, value, code: errorCode } = failure;
  if (errorCode === "EGO_TASK_SPACE_USER_IN_CONTROL" || errorCode === "EGO_TASK_SPACE_INACTIVE" || isUserControl(diagnostic)) return userControl;
  const message = diagnostic.split(/\r?\n/, 1)[0];
  if (/^Error: (?:Object reference chain is too long$|JavaScript evaluation failed(?: at line \d+, column \d+)?:|invalid mouse target:|task\.page\(.+\): no managed Page with that label)|^ElementResolutionError: /.test(message)) return { scriptError: true };
  if (errorCode) return;
  const firstFrame = /^ +at (.+)$/m.exec(diagnostic)?.[1];
  const scriptFrame = /^(?:async )?__egoUserScript \(/;
  if (value || (firstFrame && (scriptFrame.test(firstFrame) ||
      (firstFrame.includes("eval at execute") && /^ +at (?:async )?__egoUserScript \(/m.test(diagnostic))))) return { scriptError: true };
}

export const DEFAULT_INTENT_WAIT_MS = 5_000;
export const MAX_INTENT_WAIT_MS = 30_000;
const MAX_INTENT_ACTIONS = 20;
/** 공유 탭 press가 받는 키(ego 앱 SHARED_TAB_KEYS). 글자는 type으로 넣는다. */
const SHARED_TAB_KEYS = new Set(["Backspace", "Tab", "Enter", "Escape", "Home", "End", "ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown", "Delete"]);
const INTENT_MARKER = "cuelo-ego-intent: ";

function cssSelector(value: unknown, where: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`ego_browser: ${where}.selector must be a non-empty CSS selector.`);
  if (/^\s*(?:@|loc=)/.test(value)) throw new Error(`ego_browser: ${where}.selector must be CSS; snapshot refs (@N) and loc= locators are not accepted in intent.`);
  return value;
}

function intentText(value: unknown, where: string): string {
  if (typeof value !== "string") throw new Error(`ego_browser: ${where} must be a string.`);
  return value;
}

/** 모양이 틀린 intent는 ego를 띄우기 전에 거절한다. 알려진 필드만 골라 담아 스크립트에 다른 값이 들어가지 않게 한다. */
export function parseIntent(raw: unknown): EgoIntent {
  const intent = raw as Partial<EgoIntent> | undefined;
  if (!intent || typeof intent !== "object") throw new Error("ego_browser: intent must be an object.");
  const shared = intent.targetId !== undefined;
  if (shared && (typeof intent.targetId !== "string" || !intent.targetId)) throw new Error("ego_browser: intent.targetId must be a non-empty string.");
  if (!Array.isArray(intent.actions) || intent.actions.length === 0 || intent.actions.length > MAX_INTENT_ACTIONS) {
    throw new Error(`ego_browser: intent.actions must hold 1-${MAX_INTENT_ACTIONS} actions.`);
  }
  // Array.from visits holes, so a sparse array fails validation instead of reaching the script as null.
  const actions = Array.from(intent.actions, (action, index): EgoIntentAction => {
    const where = `intent.actions[${index}]`;
    const optionalSelector = action?.selector === undefined ? {} : { selector: cssSelector(action.selector, where) };
    switch (action?.kind) {
      case "click": return { kind: "click", selector: cssSelector(action.selector, where) };
      case "waitFor": return { kind: "waitFor", selector: cssSelector(action.selector, where) };
      case "fill": return { kind: "fill", selector: cssSelector(action.selector, where), text: intentText(action.text, `${where}.text`) };
      case "type": return { kind: "type", text: intentText(action.text, `${where}.text`), ...optionalSelector };
      case "press": {
        const key = intentText(action.key, `${where}.key`);
        if (!key) throw new Error(`ego_browser: ${where}.key must not be empty.`);
        if (shared && !SHARED_TAB_KEYS.has(key)) throw new Error(`ego_browser: ${where}.key on a shared tab must be one of ${[...SHARED_TAB_KEYS].join(", ")}; use type for text.`);
        return { kind: "press", key, ...optionalSelector };
      }
      default: throw new Error(`ego_browser: ${where}.kind must be click, fill, type, press or waitFor.`);
    }
  });
  if (!actions.some((action) => action.kind !== "waitFor")) throw new Error("ego_browser: intent.actions needs at least one input action.");
  const post = intent.postcondition as Partial<{ kind: string; selector: unknown; includes: unknown }> | undefined;
  let postcondition: EgoPostcondition;
  if (post?.kind === "selector") postcondition = { kind: "selector", selector: cssSelector(post.selector, "intent.postcondition") };
  else if (post?.kind === "text" || post?.kind === "url") {
    const includes = intentText(post.includes, "intent.postcondition.includes");
    if (!includes) throw new Error("ego_browser: intent.postcondition.includes must not be empty.");
    postcondition = post.kind === "url" ? { kind: "url", includes } : { kind: "text", selector: cssSelector(post.selector, "intent.postcondition"), includes };
  } else throw new Error("ego_browser: intent.postcondition is required: {kind:\"selector\"|\"text\"|\"url\", ...}.");
  const wait = intent.waitMs;
  const waitMs = wait === undefined || !Number.isFinite(wait) || wait <= 0 ? DEFAULT_INTENT_WAIT_MS : Math.min(Math.floor(wait), MAX_INTENT_WAIT_MS);
  return { ...(shared && { targetId: intent.targetId }), actions, postcondition, waitMs };
}

/**
 * intent를 실행하는 고정 본문. 값은 JSON으로만 들어가고, 쓰는 API는 공유 탭(SharedUserPage)과 관리 Page에 모두 있는 것뿐이다.
 * 공유 탭은 listSharedUserTabs()에 그 targetId가 있을 때만 붙고, 실패해도 다른 탭이나 현재 페이지로 넘어가지 않는다.
 * 첫 입력 직전(앞선 대기가 끝난 뒤)에 사후 조건이 이미 참이면 입력하지 않는다. 그 조건으로는 이번 입력의 효과를 증명할 수 없다.
 * 대기 한도가 지난 뒤 끝난 읽기는 참이어도 세지 않는다. 공유 핸들 해제까지 끝낸 뒤 결과를 한 줄로 남긴다.
 * 오류는 본문 안에서 종류(lookup|user-control|permission|other)와 `EGO_*` 코드로만 줄인다. 오류 문구·입력 문자열·페이지 글·이미지는 남기지 않는다.
 */
export function buildIntentBody(intent: EgoIntent): string {
  return `const __in = ${JSON.stringify(intent)};
const __shared = __in.targetId !== undefined;
// A wait timeout proves a missing target only outside dispatch; SDK resolution errors are raised before input in either case.
const __error = (error, dispatching = false) => {
  const message = String(error?.message ?? error);
  const kind = /(?:^|: )The user has taken control of this task space/.test(message) ? "user-control"
    : /permission prompt for .+ has appeared/i.test(message) ? "permission"
    : (!dispatching && (error?.code === "EGO_SHARED_TAB_TIMEOUT" || /^page\\.waitForSelector timed out after /.test(message))) || error?.name === "ElementResolutionError" ||
      /^(?:Expected one element for |The element is not clickable in the viewport\\.|The element could not be focused\\.)/.test(message) ? "lookup"
    : "other";
  const code = typeof error?.code === "string" ? error.code : error?.error_code;
  return typeof code === "string" && /^EGO_[A-Z0-9_]+$/.test(code) ? { kind, code } : { kind };
};
const __sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let __target, __phase = "target", __step, __inputs = 0, __dispatching = false;
const __run = async () => {
  if (__shared) {
    if (typeof listSharedUserTabs !== "function" || typeof task.useSharedUserTab !== "function") return { phase: "target", inputs: 0, target: "unsupported" };
    const listed = await listSharedUserTabs();
    const tabs = Array.isArray(listed) ? listed : Array.isArray(listed?.tabs) ? listed.tabs : [];
    if (!tabs.some((tab) => tab?.targetId === __in.targetId)) return { phase: "target", inputs: 0, target: "not-shared" };
    __target = await task.useSharedUserTab(__in.targetId);
    if (__target?.targetId !== __in.targetId) return { phase: "target", inputs: 0, target: "mismatch" };
  } else {
    __target = page;
  }
  const waitSelector = (selector) => __shared
    ? __target.waitForSelector(selector, { timeout: __in.waitMs })
    : __target.waitForSelector(selector, { timeout: __in.waitMs, state: "attached" });
  const holds = async (post) => {
    if (post.kind === "url") return String(__shared ? (await __target.info())?.url : await __target.url()).includes(post.includes);
    if (!__shared) {
      return await __target.evaluate(({ kind, selector, includes }) => {
        const found = document.querySelectorAll(selector);
        if (kind === "selector") return found.length > 0;
        return found.length === 1 && String(found[0].innerText ?? found[0].textContent).includes(includes);
      }, post);
    }
    if (post.kind === "selector") {
      // SharedUserPage.waitForSelector asks the page once before it compares the deadline.
      try { await __target.waitForSelector(post.selector, { timeout: 1 }); return true; }
      catch (error) { if (error?.code === "EGO_SHARED_TAB_TIMEOUT") return false; throw error; }
    }
    try { return String(await __target.text(post.selector)).includes(post.includes); }
    catch (error) { if (/^Expected one element for /.test(String(error?.message))) return false; throw error; }
  };
  const unproven = async () => {
    __phase = "precheck";
    const met = await holds(__in.postcondition);
    __phase = "action";
    return met;
  };
  __phase = "action";
  for (__step = 0; __step < __in.actions.length; __step++) {
    const action = __in.actions[__step];
    __dispatching = false;
    if (action.selector !== undefined) await waitSelector(action.selector);
    if (action.kind === "waitFor") continue;
    // Read before focus so focus handlers can neither hide an already-true condition nor move focus before typing.
    if (__inputs === 0 && await unproven()) return { phase: "precheck", inputs: 0, met: true };
    if ((action.kind === "type" || (action.kind === "press" && __shared)) && action.selector !== undefined) {
      await __target.focus(action.selector);
      // Focus alone may satisfy the condition. Read again, then focus again so the key input follows focus with no read between.
      if (__inputs === 0) {
        if (await unproven()) return { phase: "precheck", inputs: 0, met: true };
        await __target.focus(action.selector);
      }
    }
    __dispatching = true;
    if (action.kind === "click") await __target.click(action.selector);
    else if (action.kind === "fill") await __target.fill(action.selector, action.text);
    else if (action.kind === "type") await (__shared ? __target.type(action.text) : __target.keyboard.insertText(action.text));
    else if (__shared || action.selector === undefined) await (__shared ? __target.press(action.key) : __target.keyboard.press(action.key));
    else await __target.press(action.selector, action.key);
    __dispatching = false;
    __inputs++;
  }
  __step = undefined;
  __phase = "post";
  const deadline = Date.now() + __in.waitMs;
  while (true) {
    const met = await holds(__in.postcondition);
    if (Date.now() > deadline) return { phase: "post", inputs: __inputs, met: false };
    if (met) return { phase: "post", inputs: __inputs, met: true };
    await __sleep(Math.min(100, Math.max(0, deadline - Date.now())));
  }
};
let __result;
try {
  __result = await __run();
} catch (error) {
  __result = { phase: __phase, step: __step, inputs: __inputs, dispatching: __dispatching, error: __error(error, __dispatching) };
}
if (__shared && typeof __target?.release === "function") {
  try { await __target.release(); } catch (error) { __result.release = __error(error); }
}
console.log(${JSON.stringify(INTENT_MARKER)} + JSON.stringify(__result));`;
}

interface IntentError {
  kind: "lookup" | "user-control" | "permission" | "other";
  code?: string;
}

interface IntentFact {
  phase: "target" | "precheck" | "action" | "post";
  inputs: number;
  step?: number;
  target?: "unsupported" | "not-shared" | "mismatch";
  met?: boolean;
  dispatching?: boolean;
  error?: IntentError;
  release?: IntentError;
}

function isIntentError(value: unknown): value is IntentError {
  const error = value as IntentError | undefined;
  return !!error && ["lookup", "user-control", "permission", "other"].includes(error.kind) && (error.code === undefined || typeof error.code === "string");
}

/** 스크립트가 남긴 마지막 결과 줄. 두 스트림에서 찾는다(Linux ego는 console.log를 stderr로 보낸다). 모양이 틀리면 결과가 없는 것으로 본다. */
export function readIntentFact(result: ExecResult): IntentFact | undefined {
  const last = `${result.stdout}\n${result.stderr}`.split(/\r?\n/).filter((line) => line.startsWith(INTENT_MARKER)).at(-1);
  if (!last) return;
  let fact: IntentFact;
  try { fact = JSON.parse(last.slice(INTENT_MARKER.length)); } catch { return; }
  if (!fact || !["target", "precheck", "action", "post"].includes(fact.phase) || !Number.isSafeInteger(fact.inputs) || fact.inputs < 0) return;
  if (fact.met !== undefined && typeof fact.met !== "boolean") return;
  if (fact.step !== undefined && !Number.isSafeInteger(fact.step)) return;
  if (fact.target !== undefined && !["unsupported", "not-shared", "mismatch"].includes(fact.target)) return;
  if ((fact.error !== undefined && !isIntentError(fact.error)) || (fact.release !== undefined && !isIntentError(fact.release))) return;
  return fact;
}

/** 사용자 제어·공유 종료·공간 비활성. 다른 탭이나 브라우저로 이어 가지 않고 멈춘다. */
const STOP_CODES = new Set(["EGO_TAB_NOT_SHARED", "EGO_SHARED_TAB_SPACE_INACTIVE", "EGO_TASK_SPACE_USER_IN_CONTROL", "EGO_TASK_SPACE_INACTIVE", "EGO_SHARED_TABS_UNAVAILABLE"]);
const PERMISSION_PROMPT = /permission prompt for .+ has appeared/i;

const MISS_NEXT = "No input was sent. Look for another path on the same page or tab; do not switch tabs or browsers.";
const UNCERTAIN_NEXT = "Input may have landed. Re-observe this same page before anything else; do not resend the input.";
const STOP_NEXT = "Stop. Do not retry on another tab, profile or browser; tell the user what blocked it.";

type IntentVerdict = Pick<AutomationResult, "status" | "reason" | "step" | "code">;

export function classifyIntent(fact: IntentFact | undefined, result: ExecResult, outcome: EgoOutcome | undefined): IntentVerdict {
  const raw = `${result.stdout}\n${result.stderr}`;
  if (outcome && "refused" in outcome) return { status: "stopped", reason: `The user took control of the TaskSpace. ${STOP_NEXT}` };
  if (PERMISSION_PROMPT.test(raw)) return { status: "stopped", reason: `A browser permission prompt needs the user. ${STOP_NEXT}` };
  if (result.killed) return { status: "uncertain", reason: `The run timed out before a result was reported. ${UNCERTAIN_NEXT}` };
  if (!fact) {
    if (raw.includes(VERIFY_PROFILE_MISSING)) return { status: "stopped", reason: `The verify profile is missing. ${STOP_NEXT}` };
    return { status: "uncertain", reason: `The run ended (exit ${result.code}) without a valid intent result. ${UNCERTAIN_NEXT}` };
  }
  const { step, error, release } = fact;
  const tag = (failure?: IntentError) => ({ ...(step !== undefined && { step }), ...(failure?.code && { code: failure.code }) });
  const stop = [error, release].find((failure) => failure && (failure.kind === "user-control" || failure.kind === "permission" || STOP_CODES.has(failure.code ?? "")));
  if (stop) {
    const why = stop.kind === "permission" ? "A browser permission prompt needs the user." : stop.kind === "user-control" ? "The user took control of the TaskSpace." : `ego reported ${stop.code}.`;
    return { status: "stopped", reason: `${why} ${STOP_NEXT}`, ...tag(stop) };
  }
  const failed = (what: string) => ({ status: "uncertain" as const, reason: `${what}${error?.code ? ` (${error.code})` : ""}. ${UNCERTAIN_NEXT}`, ...tag(error) });
  if (fact.phase === "target") {
    if (fact.target === "not-shared") return { status: "stopped", reason: `The target tab is not shared with the agent (anymore). ${STOP_NEXT}` };
    if (fact.target === "unsupported") return { status: "stopped", reason: `This ego host cannot drive shared tabs. ${STOP_NEXT}` };
    if (fact.target === "mismatch") return { status: "stopped", reason: `ego attached a tab other than the requested targetId; nothing was sent. ${STOP_NEXT}` };
    return failed("Attaching the target failed");
  }
  if (fact.phase === "precheck") {
    if (fact.met === true && !error) return { status: "miss", reason: `The postcondition already held right before the first input, so it cannot prove this action. ${MISS_NEXT}` };
    return failed("Reading the postcondition before input failed");
  }
  if (fact.phase === "action") {
    if (fact.inputs === 0 && error?.kind === "lookup") return { status: "miss", reason: `Step ${step} could not find its target. ${MISS_NEXT}`, ...tag(error) };
    return failed(`Step ${step} failed after ${fact.inputs} input(s)${fact.dispatching ? " while dispatching" : ""}`);
  }
  if (error) return failed("Reading the postcondition after input failed");
  if (release) return { status: "uncertain", reason: `Releasing the shared tab failed${release.code ? ` (${release.code})` : ""}. ${UNCERTAIN_NEXT}` };
  if (fact.met === true && fact.inputs > 0 && result.code === 0 && !outcome) {
    return { status: "verified", reason: "The postcondition was false right before the first input and true afterwards on the same page, within the wait." };
  }
  if (fact.met === true) return { status: "uncertain", reason: `The postcondition held, but the run did not end cleanly (exit ${result.code}). ${UNCERTAIN_NEXT}` };
  return { status: "uncertain", reason: `The postcondition did not hold within the wait. ${UNCERTAIN_NEXT}` };
}

async function runIntent(params: EgoBrowserParams, deps: EgoDeps, profile: EgoProfile, signal?: AbortSignal): Promise<EgoRun> {
  const intent = parseIntent(params.intent);
  const host: EgoHost = deps.host ?? "official";
  const name = spaceName(deps.sessionId, profile);
  const mode = intent.targetId === undefined ? "managed" : "shared";
  const done = (automation: IntentVerdict, extra: Partial<EgoRun> = {}): EgoRun => {
    const full: AutomationResult = { ...automation, mode, ...(intent.targetId !== undefined && { targetId: intent.targetId }) };
    return { text: `[automation ${full.status}] ${full.reason}`, spaceName: name, profile, finished: false, automation: full, ...extra };
  };
  if (host === "linux" && profile === "verify") return done({ status: "stopped", reason: `${LINUX_VERIFY_UNSUPPORTED} ${STOP_NEXT}` });
  if (host === "official" && mode === "shared") return done({ status: "stopped", reason: `Shared user tabs need the self-built Linux ego app (1.3.24+); official ego lite has no shared-tab API. ${STOP_NEXT}` });
  const finish = params.finish === true;
  const timeoutMs = clampTimeout(params.timeoutMs);
  let result: ExecResult;
  try {
    result = await deps.exec(["nodejs"], buildScript(name, profile, buildIntentBody(intent), finish, host, true), { timeoutMs, signal });
  } catch (error) {
    if (isUnavailable(error)) return done({ status: "stopped", reason: `ego is not available on this PC. ${STOP_NEXT}` });
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return done({ status: "uncertain", reason: `Running ego failed${typeof code === "string" ? ` (${code})` : ""} before a result was reported. ${UNCERTAIN_NEXT}` });
  }
  if (result.code === 127) return done({ status: "stopped", reason: `ego is not available on this PC. ${STOP_NEXT}` }, { result });
  const reported = result.code === 1 && !result.killed ? readBodyFailure(result.stderr) : undefined;
  const outcome = result.killed ? undefined : classifyExit(result, reported?.failure);
  const automation = classifyIntent(readIntentFact(result), result, outcome);
  return done(automation, { result, finished: finish && result.code === 0 && !result.killed && !outcome, ...(outcome && { outcome }) });
}

/** 동작이 하나도 없는 intent는 아무 입력도 요청하지 않는다. */
const isBlankIntent = (intent: unknown) => Array.isArray((intent as EgoIntent | null)?.actions) && (intent as EgoIntent).actions.length === 0;

export async function runEgoBrowser(params: EgoBrowserParams, deps: EgoDeps, signal?: AbortSignal): Promise<EgoRun> {
  const profile: EgoProfile = params.profile ?? "user";
  if (profile !== "user" && profile !== "verify") throw new Error(`ego_browser: profile은 "user" 또는 "verify"다: ${String(profile)}`);
  // 선택 항목을 모두 채워 보내는 모델이 있다. 빈 intent와 빈 script는 주지 않은 것으로 본다.
  const scripted = !!params.script?.trim();
  if (params.intent !== undefined && !(scripted && isBlankIntent(params.intent))) {
    if (scripted) throw new Error("ego_browser: give either script or intent, not both.");
    return runIntent(params, deps, profile, signal);
  }
  if (!params.script || !scripted) throw new Error("ego_browser: script가 비어 있다.");
  const host: EgoHost = deps.host ?? "official";
  const name = spaceName(deps.sessionId, profile);
  if (host === "linux" && profile === "verify") {
    const outcome = { refused: { by: "ego-profile" } } as const;
    return { text: prefixOutcome(outcome, LINUX_VERIFY_UNSUPPORTED), spaceName: name, profile, finished: false, outcome };
  }
  const unavailable = host === "linux" ? LINUX_UNAVAILABLE : UNAVAILABLE;
  const finish = params.finish === true;
  const input = buildScript(name, profile, params.script, finish, host, true);
  const timeoutMs = clampTimeout(params.timeoutMs);
  let result: ExecResult;
  try {
    result = await deps.exec(["nodejs"], input, { timeoutMs, signal });
  } catch (error) {
    if (isUnavailable(error)) throw new Error(unavailable);
    throw error;
  }
  if (result.code === 127) {
    const detail = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n");
    throw new Error(`${unavailable}${detail ? `\n${detail}` : ""}`);
  }
  const reported = result.code === 1 && !result.killed ? readBodyFailure(result.stderr) : undefined;
  if (reported) result = { ...result, stderr: reported.stderr };
  const label = `TaskSpace ${name} (${profile === "verify" ? `${VERIFY_PROFILE_NAME}, 검증 전용` : "사용자 기본 프로필"})`;
  // ego-browser nodejs는 console.log를 stderr로 보낸다. 성공 때는 두 스트림이 모두 스크립트 출력이다.
  const clean = (text: string) => clip(text.trim());
  const failed = result.killed || result.code !== 0;
  const body = failed
    ? [result.stdout.trim() && clean(result.stdout), result.stderr.trim() && `[stderr]\n${clean(result.stderr)}`].filter(Boolean).join("\n")
    : [result.stdout.trim() && clean(result.stdout), result.stderr.trim() && clean(result.stderr)].filter(Boolean).join("\n");
  if (result.killed) {
    throw new Error(`ego_browser: ${Math.round(timeoutMs / 1000)}초 안에 끝나지 않아 중단했다(또는 취소됨). ${label}은 남아 있을 수 있다. 같은 공간에서 다시 시도하거나 finish: true로 정리한다.${body ? `\n${body}` : ""}`);
  }
  const unparsed = host === "official" && result.code === 1 && UNPARSED.test(result.stderr.trim());
  const outcome: EgoOutcome | undefined = unparsed ? { scriptError: true, ran: false } : classifyExit(result, reported?.failure);
  if (result.code !== 0) {
    // 권한 팝업은 브라우저가 띄운 것이라 사용자만 처리할 수 있다(ego-browser skill 「User control and completion」).
    // 10-30 감사: 같은 스크립트 4회 재전송과 takeOverTaskSpace 우회 3회가 모두 실패했다.
    // 표시용 body는 앞뒤만 남기므로 가운데 묻힌 문구를 놓치지 않게 원문 두 스트림에서 찾는다.
    const raw = `${result.stdout}\n${result.stderr}`;
    const hint = /permission prompt for .+ has appeared/i.test(raw)
      ? "\n권한 팝업은 사용자가 허용·거부해야 한다. 같은 스크립트를 다시 보내거나 우회하지 않는다. `await task.handOff()`로 넘기고 사용자에게 무엇을 눌러야 하는지 알린 뒤, 사용자가 계속하라고 하면 이어 간다."
      : "";
    const shown = unparsed ? syntaxError(params.script) ?? body : body;
    const reason = `ego_browser: exit ${result.code}. ${label}${shown ? `\n${shown}` : ""}${hint}${misuseHint(raw, host)}`;
    if (!outcome) throw new Error(reason);
    return { text: prefixOutcome(outcome, reason), spaceName: name, profile, finished: reported?.failure.finished ?? false, result, outcome };
  }
  const finished = finish && !outcome && !body.includes(HANDED_OFF);
  const text = `${label}${finished ? " — 정리됨" : ""}\n${body || "(출력 없음)"}`;
  return { text: outcome ? prefixOutcome(outcome, text) : text, spaceName: name, profile, finished, result, outcome };
}

/**
 * `command args`를 띄우고 스크립트를 stdin으로 보낸다(pi.exec는 stdin이 없다).
 * 시간 초과·취소 때는 자식 프로세스 그룹 전체를 죽이고 close를 기다리지 않고 바로 끝낸다. 래퍼가 만든 하위 프로세스가
 * 파이프를 쥐고 있으면 close가 한참 늦게 오기 때문이다.
 */
function spawnScript(
  command: string,
  args: string[],
  input: string,
  options: { timeoutMs: number; signal?: AbortSignal },
  env?: NodeJS.ProcessEnv,
): Promise<ExecResult> {
  const { promise, resolve, reject } = Promise.withResolvers<ExecResult>();
  let stdout = "";
  let stderr = "";
  let settled = false;
  const finish = (code: number, killed: boolean) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
    resolve({ code, stdout, stderr, killed });
  };
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], detached: true, env });
  const kill = () => {
    try {
      if (child.pid) process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
    finish(-1, true);
  };
  const abort = () => kill();
  const timer = setTimeout(kill, options.timeoutMs);
  if (options.signal?.aborted) abort();
  else options.signal?.addEventListener("abort", abort, { once: true });
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  child.on("error", (error: NodeJS.ErrnoException) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
    reject(error);
  });
  child.on("close", (code) => finish(code ?? -1, code === null));
  child.stdin.on("error", () => {});
  child.stdin.end(input);
  return promise;
}

/** 답변이 끝날 때 공간을 닫는 PC인지. ego가 꺼졌는지 확인할 수 있어야 하므로 공식판을 쓰는 Linux만이다. */
export const closesSpacesAfterReply = (): boolean => process.platform === "linux" && !usesLinuxApp();

/** 공식 ego lite 브라우저가 떠 있는지. CLI는 꺼진 브라우저를 띄우므로 정리 전용 호출은 먼저 본다. Linux 밖에서는 확인할 방법이 없어 떠 있다고 본다. */
export function officialAppRunning(): boolean {
  if (process.platform !== "linux") return true;
  let app: string;
  try {
    app = join(dirname(realpathSync(officialCliPath())), "ego");
  } catch {
    return false;
  }
  return readdirSync("/proc").some((pid) => {
    if (!/^\d+$/.test(pid)) return false;
    try {
      return readlinkSync(`/proc/${pid}/exe`) === app;
    } catch {
      return false;
    }
  });
}

/** 공식 ego lite 실행기: PATH의 `ego-browser nodejs`(Linux는 CUELO 래퍼 → 공식 CLI `/opt/citrolabs/ego-lite/ego-browser`). */
export const defaultExec: Exec = async (args, input, options) => {
  if (options.allowLaunch === false && !officialAppRunning()) {
    return { code: 127, stdout: "", stderr: "ego lite가 꺼져 있다. 정리 전용 호출이라 앱을 띄우지 않는다.", killed: false };
  }
  return spawnScript("ego-browser", args, input, options);
};

/** WSL이 아닌 Linux인지. WSL 커널의 /proc/version에는 microsoft가 들어 있다. */
export function isNativeLinux(): boolean {
  if (process.platform !== "linux") return false;
  try {
    return !/microsoft/i.test(readFileSync("/proc/version", "utf8"));
  } catch {
    return true;
  }
}

/** 공식 ego lite .deb의 CLI. `EGO_LITE_OFFICIAL_CLI`로 바꿀 수 있다. */
export function officialCliPath(): string {
  return process.env.EGO_LITE_OFFICIAL_CLI || "/opt/citrolabs/ego-lite/ego-browser";
}

/** 공식 ego lite CLI가 실행 가능한 일반 파일인지. CUELO 래퍼(`linux/bin/ego-browser`)도 같은 조건(`-f`, `-x`)이면 PATH보다 먼저 그 CLI를 실행한다. */
function officialCliInstalled(): boolean {
  const cli = officialCliPath();
  try {
    accessSync(cli, constants.X_OK);
    return statSync(cli).isFile();
  } catch {
    // 없거나 실행 권한이 없으면 설치되지 않은 것이다. 래퍼도 그때 PATH 후보로 넘어가므로 두 판정이 같은 CLI를 가리킨다.
    return false;
  }
}

/** 자체 Electron 앱 경로를 쓰는 PC인지: 네이티브 Linux이고 공식 ego lite가 설치되지 않았다. 공식판이 있으면 그쪽을 쓴다(사용자 결정 2026-12-21). */
export function usesLinuxApp(): boolean {
  return isNativeLinux() && !officialCliInstalled();
}

/**
 * 오픈소스 ego-browser SDK의 Linux 호스트 모듈. 우선순위: `EGO_LITE_HOST` > 떠 있는 ego 앱에 묶인 호스트(브리지 pid의 실행 파일 옆
 * resources/ego-lite/linux) > 소스 트리. 소스 트리는 앱보다 오래돼 listSharedUserTabs/useSharedUserTab이 없을 수 있다.
 */
export function linuxHostPath(appRunning = true, pid: number | null = readBridge(join(linuxAppProfileRoot(), "chromium-profile"))?.pid ?? null): string {
  if (process.env.EGO_LITE_HOST) return process.env.EGO_LITE_HOST;
  const source = process.env.EGO_LITE_SOURCE_DIR || join(homedir(), "Applications", "ego-lite-linux-source");
  return (appRunning && pid ? hostForPid(pid) : undefined) ?? join(source, "platform", "linux", "ego-browser.mjs");
}

interface Bridge {
  raw: Buffer;
  /** JSON 숫자인 양의 안전한 정수일 때만 pid. 그 밖(없음, true, 문자열 등)은 null. */
  pid: number | null;
}

/** 브리지 파일 원문과 pid. 파일이 없거나 읽을 수 없거나 JSON이 아니면 undefined. */
function readBridge(profileDir: string): Bridge | undefined {
  try {
    const raw = readFileSync(join(profileDir, "ego-lite-bridge.json"));
    const bridge: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
    const pid = bridge && typeof bridge === "object" && "pid" in bridge ? bridge.pid : undefined;
    return { raw, pid: typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 ? pid : null };
  } catch {
    return undefined;
  }
}

/** /proc/<pid>/exe의 실제 실행 파일 이름이 정확히 `ego-lite`일 때만 그 옆 `resources/ego-lite/linux/ego-browser.mjs`. exe 링크를 못 읽으면 앱 호스트를 고르지 않는다. */
function hostForPid(pid: number): string | undefined {
  try {
    const exe = readlinkSync(`/proc/${pid}/exe`);
    if (!exe.startsWith("/") || basename(exe) !== "ego-lite") return undefined;
    const host = join(dirname(exe), "resources", "ego-lite", "linux", "ego-browser.mjs");
    return existsSync(host) ? host : undefined;
  } catch {
    return undefined;
  }
}

/** 브리지 파일의 pid가 가리키는 살아 있는 앱 실행 파일에 묶인 `linux/ego-browser.mjs`. 없으면 undefined. */
export function runningAppHostPath(): string | undefined {
  const pid = readBridge(join(linuxAppProfileRoot(), "chromium-profile"))?.pid;
  return pid ? hostForPid(pid) : undefined;
}

/** 호스트 배치에 맞는 가이드. 앱은 `<ego-lite>/ego-browser/SKILL.md`, 소스 트리는 `skills/ego-browser/SKILL.md`. */
export function linuxGuidePath(host: string): string {
  const bundled = join(dirname(host), "..", "ego-browser", "SKILL.md");
  return existsSync(bundled) ? bundled : join(dirname(host), "..", "..", "skills", "ego-browser", "SKILL.md");
}

/** Electron판 ego 앱의 프로필 루트(`~/.local/bin/ego-lite` 런처와 같은 값). `EGO_LITE_APP_PROFILE_ROOT`로 바꿀 수 있다. */
export function linuxAppProfileRoot(): string {
  return process.env.EGO_LITE_APP_PROFILE_ROOT || join(homedir(), ".local", "share", "ego-lite-gui");
}

/** `/json/version`이 답하면 브라우저 엔드포인트 경로를, 아니면 오류를 돌려준다. */
async function cdpBrowserPath(port: number): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(3_000) });
  const version: unknown = await response.json();
  const endpoint = version && typeof version === "object" && "webSocketDebuggerUrl" in version ? version.webSocketDebuggerUrl : undefined;
  if (typeof endpoint !== "string") throw new Error("/json/version에 webSocketDebuggerUrl이 없다");
  return new URL(endpoint).pathname;
}

interface RunningApp {
  profileDir: string;
  pid: number;
}

/** Electron 앱이 떠 있으면(브리지 파일과 살아 있는 DevToolsActivePort) 그 프로필 폴더와, 같은 브리지에서 읽은 pid를 돌려준다. 검증 중 브리지가 바뀌면 거절한다. */
async function runningAppProfileDir(): Promise<RunningApp | undefined> {
  const profileDir = join(linuxAppProfileRoot(), "chromium-profile");
  const bridge = readBridge(profileDir);
  if (!bridge || bridge.pid === null) return undefined;
  try {
    const [portText, browserPath] = readFileSync(join(profileDir, "DevToolsActivePort"), "utf8").split(/\r?\n/);
    const port = Number(portText);
    if (!Number.isInteger(port) || port <= 0 || !browserPath?.trim()) return undefined;
    if (await cdpBrowserPath(port) !== browserPath) return undefined;
    if (!readBridge(profileDir)?.raw.equals(bridge.raw)) return undefined;
    return { profileDir, pid: bridge.pid };
  } catch {
    return undefined;
  }
}

/** Electron판 ego 앱 런처. `EGO_LITE_APP_LAUNCHER`로 바꿀 수 있다. 이 파일이 없는 PC만 ego Chromium 경로를 쓴다. */
export function linuxAppLauncher(): string {
  return process.env.EGO_LITE_APP_LAUNCHER || join(homedir(), ".local", "bin", "ego-lite");
}

/**
 * ego 앱을 자기 systemd 사용자 유닛으로 띄운다. CUELO 서버 유닛(KillMode=control-group)의 자식으로 띄우면
 * 서버를 다시 시작할 때 사용자 브라우저도 함께 꺼진다.
 */
export async function launchLinuxApp(launcher: string): Promise<void> {
  const setenv = ["DISPLAY", "XAUTHORITY", "WAYLAND_DISPLAY"].flatMap((key) => (process.env[key] ? [`--setenv=${key}=${process.env[key]}`] : []));
  const unit = `ego-lite-gui-${Date.now()}-${process.pid}`;
  const result = await spawnScript("systemd-run", ["--user", "--collect", `--unit=${unit}`, ...setenv, launcher, "--launch"], "", { timeoutMs: 10_000 });
  if (result.code !== 0) throw new Error(`systemd-run exit ${result.code}: ${result.stderr.trim()}`);
}

export interface LinuxExecDeps {
  launchApp: (launcher: string) => Promise<void>;
  appStartTimeoutMs: number;
}

/**
 * Linux 실행기. SDK 호스트 모듈을 node로 직접 돌린다.
 * Electron판 ego 앱에 붙는다. 공간은 앱 안의 Agent Space로 열리고 사용자 탭은 앞에 그대로 남는다(사용자 결정 2026-11-07).
 * 앱이 꺼져 있으면 띄우고 연결될 때까지 기다린다. 띄우지 못하면 다른 브라우저로 넘어가지 않고 실패한다(사용자 결정 2026-11-08).
 * 앱 런처가 없는 PC만 사용자 ego Chromium(CDP)에 붙는다. 호스트가 읽는 `DevToolsActivePort`를 그 CDP로 써 두고,
 * 공간은 Target.createBrowserContext로 격리된 새 창에 열린다(사용자 결정 2026-11-02).
 * 어느 쪽이든 연결 직전에 브라우저가 꺼지면 호스트가 빈 Chromium을 새로 띄우려 한다. `/bin/false`로 그 실행을 막는다.
 */
export function createLinuxExec(deps: LinuxExecDeps = { launchApp: launchLinuxApp, appStartTimeoutMs: 30_000 }): Exec {
  return async (_args, input, options) => {
    const fail = (stderr: string, code = 127): ExecResult => ({ code, stdout: "", stderr, killed: false });
    const missingHost = (host: string) => fail(`ego-browser SDK 호스트가 없다: ${host} (EGO_LITE_HOST로 지정할 수 있다)`);
    // 지정한 호스트가 없으면 앱을 띄워도 달라지지 않는다. 불필요한 실행 전에 거절한다.
    if (process.env.EGO_LITE_HOST && !existsSync(process.env.EGO_LITE_HOST)) return missingHost(process.env.EGO_LITE_HOST);
    let app = await runningAppProfileDir();
    const launcher = linuxAppLauncher();
    if (!app && existsSync(launcher)) {
      // A call cancelled before it starts must not leave a new app behind.
      if (options.signal?.aborted) return { code: -1, stdout: "", stderr: "", killed: true };
      // 세션 종료 정리는 사용자가 끝낸 앱을 다시 켜지 않는다(이슈 #75). 앱이 없으면 최선 노력으로 끝내고 Chromium으로도 넘어가지 않는다.
      if (options.allowLaunch === false) return fail(`ego 앱이 꺼져 있다. 정리 전용 호출이라 앱을 띄우지 않는다: ${launcher}`);
      try {
        await deps.launchApp(launcher);
      } catch (error) {
        return fail(`ego 앱(${launcher})을 띄우지 못했다: ${error instanceof Error ? error.message : String(error)}. 다른 브라우저로 대신하지 않는다.`, 1);
      }
      const deadline = Date.now() + deps.appStartTimeoutMs;
      while (!app && Date.now() < deadline) {
        if (options.signal?.aborted) return { code: -1, stdout: "", stderr: "", killed: true };
        await new Promise((resolve) => setTimeout(resolve, 300));
        app = await runningAppProfileDir();
      }
      if (!app) {
        return fail(`ego 앱(${launcher})을 띄웠지만 ${Math.round(deps.appStartTimeoutMs / 1000)}초 안에 연결되지 않았다. 다른 브라우저로 대신하지 않는다.`, 1);
      }
    }
    if (app) {
      // 앱 자신의 프로필·Space 기록을 쓰게, 상속된 개별 경로 지정은 넘기지 않는다.
      const { EGO_LITE_PROFILE_DIR: _profileDir, EGO_LITE_STATE_PATH: _statePath, ...inherited } = process.env;
      // 앱을 방금 띄웠을 수 있어 연결 뒤에 호스트를 다시 고른다.
      const host = linuxHostPath(true, app.pid);
      if (!existsSync(host)) return missingHost(host);
      return spawnScript("node", [host], input, options, {
        ...inherited,
        EGO_LITE_PROFILE_ROOT: linuxAppProfileRoot(),
        EGO_BROWSER_EXECUTABLE: "/bin/false",
        EGO_LITE_LAUNCH_TIMEOUT_MS: "1000",
      });
    }
    // 앱이 없는 PC: 사용자의 ego Chromium(`ego-profile-browser`)이 여는 CDP 포트. opencue도 여기에 붙는다.
    const configuredPort = Number(process.env.EGO_LITE_CDP_PORT || 32899);
    const port = Number.isInteger(configuredPort) && configuredPort > 0 ? configuredPort : 32899;
    let browserPath: string;
    try {
      browserPath = await cdpBrowserPath(port);
    } catch (error) {
      return fail(`ego 브라우저 CDP 127.0.0.1:${port}에 연결할 수 없다(ego 앱 런처도 ego-profile-browser도 없다): ${error instanceof Error ? error.message : String(error)}`);
    }
    // 호스트가 없으면 상태 파일을 건드리기 전에 끝낸다. 앱이 없는 경로는 낡은 브리지 pid로 호스트를 고르지 않는다.
    const host = linuxHostPath(false);
    if (!existsSync(host)) return missingHost(host);
    const stateDir = join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "cuelo-ego-browser");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "DevToolsActivePort"), `${port}\n${browserPath}\n`);
    return spawnScript("node", [host], input, options, {
      ...process.env,
      EGO_LITE_PROFILE_DIR: stateDir,
      EGO_LITE_STATE_PATH: join(stateDir, "state.json"),
      EGO_BROWSER_EXECUTABLE: "/bin/false",
      EGO_LITE_LAUNCH_TIMEOUT_MS: "1000",
    });
  };
}

export const linuxExec: Exec = createLinuxExec();

function toolDescription(host: EgoHost): string {
  if (host === "linux") {
    const guide = linuxGuidePath(linuxHostPath());
    return "Isolated ego TaskSpace; never user's Space/PWA, unshared user tabs, or a substitute browser after failure. "
      + "Exception: tabs the user shared (tab menu 「에이전트와 공유」, ego 1.3.24+): find with listSharedUserTabs(), drive in place with task.useSharedUserTab(targetId); never close or move them, and stop when sharing ends. "
      + `Read \`${guide}\` first; recipes: skill://ego-browser-verify-recipes. `
      + 'script: Node async body with await (use `await import("node:fs")`, not static imports); task/page bound; global cdp(), not page.cdp; no Page.printToPDF. '
      + "Use task.newPage()/pages()/tabs() for managed Pages; list with await task.pages() before looking up a saved label. page and task.page('p1') use the selected tab. Space persists, variables do not. "
      + "profile:user only; logged-out checks unverified. Never clear cookies/cache/storage. Login/permission/CAPTCHA: record task.spaceId, await task.handOff(), end script, tell user; takeOver() only after continue. Do not finish when handing off. Run one call at a time; last call finish:true.";
  }
  return "Isolated ego lite TaskSpaces. Read API with `ego-browser skill` before first use; recipes: skill://ego-browser-verify-recipes. script: Node ESM/top-level await; task/page(p1) bound; use page.evaluate for page JS and page.cdp for raw CDP. Space persists between calls, variables do not. When the reply ends CUELO closes every space this session made, however it was named; to leave a page for the user to view, call task.finish({ keep: ['p1'] }) in script. "
    + `profile:verify needs the ego profile 「${VERIFY_PROFILE_NAME}」 and fails without it (never silently becomes user); where ego has none, run CUELO UI checks with profile:user and leave logged-out checks unverified. `
    + "No shared user tabs. Never clear cookies/cache/storage. Login/permission/CAPTCHA: task.handOff() and tell user; resume only after continue. Last call finish:true. Relay browser.open only for an already-open user-named tab.";
}

/**
 * 세션마다 한 번 불리는 팩토리. 상태는 클로저에 두고, ego 실행기와 host는 주입할 수 있다.
 * `claimSpaces`면 만든 공간을 세션 기록에 남기고 정리는 `extensions/ego-space-cleanup.ts`에 맡긴다. 아니면 세션 종료 때 이름으로 닫는다.
 */
export function createFactory(exec: Exec, host: EgoHost = "official", claimSpaces = false): CustomToolFactory {
  return (pi) => {
    // 이 세션이 시작했을 수 있는 공간의 프로필. 호출이 중간에 실패해도 공간은 이미 생겼을 수 있어 실행 전에 넣는다.
    const open = new Set<EgoProfile>();
    let sessionId = "";
    return {
      name: "ego_browser",
      label: "ego Browser",
      loadMode: "discoverable",
      description: toolDescription(host),
      parameters: pi.zod.object({
        script: pi.zod.string().optional(),
        intent: pi.zod.object({
          targetId: pi.zod.string().optional().describe("shared tab targetId; omit for this session's TaskSpace page"),
          actions: pi.zod.array(pi.zod.object({
            kind: pi.zod.enum(["click", "fill", "type", "press", "waitFor"]),
            selector: pi.zod.string().optional().describe("CSS only"),
            text: pi.zod.string().optional(),
            key: pi.zod.string().optional(),
          })),
          postcondition: pi.zod.object({
            kind: pi.zod.enum(["selector", "text", "url"]),
            selector: pi.zod.string().optional(),
            includes: pi.zod.string().optional(),
          }),
          waitMs: pi.zod.number().optional(),
        }).optional().describe("instead of script: fixed DOM actions, then a postcondition checked on the same page"),
        profile: pi.zod.enum(host === "linux" ? ["user"] : ["user", "verify"]).optional(),
        finish: pi.zod.boolean().optional(),
        timeoutMs: pi.zod.number().optional().describe(`ms; default ${DEFAULT_TIMEOUT_MS}, max ${MAX_TIMEOUT_MS}`),
      }),

      async execute(_toolCallId, params, _onUpdate, ctx, signal) {
        const p = params as EgoBrowserParams;
        sessionId = ctx.sessionManager.getSessionId();
        const profile: EgoProfile = p.profile ?? "user";
        if (!(host === "linux" && profile === "verify")) open.add(profile);
        const claimed: Exec = claimSpaces ? (args, input, options) => exec(args, claimPrelude(sessionId) + input, options) : exec;
        const run = await runEgoBrowser(p, { exec: claimed, sessionId, host }, signal);
        if (run.finished) open.delete(profile);
        const details = { spaceName: run.spaceName, profile: run.profile, finished: run.finished, ...run.outcome, ...(run.automation && { automation: run.automation }) };
        return { content: [{ type: "text", text: run.text }], details, ...((run.outcome || run.automation) && { isError: false }) };
      },

      async onSession(event) {
        if (claimSpaces || event.reason !== "shutdown" || open.size === 0) return;
        for (const profile of [...open]) {
          open.delete(profile);
          try {
            // 종료 정리는 attach-only다. 앱이 이미 꺼졌으면 띄우지 않고 최선 노력으로 끝난다(이슈 #75).
            await exec(["nodejs"], buildCleanup(spaceName(sessionId, profile), host), { timeoutMs: 30_000, allowLaunch: false });
          } catch {
            // 종료 중 정리는 최선 노력이다. ego가 없거나 이미 닫혔으면 할 일이 없다.
          }
        }
      },
    };
  };
}

export default usesLinuxApp() ? createFactory(linuxExec, "linux") : createFactory(defaultExec, "official", closesSpacesAfterReply());
