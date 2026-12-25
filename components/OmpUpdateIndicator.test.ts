import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import type { TestContext } from "node:test";
import type { CueloUpdateResponse } from "../lib/api-types";

const must = <T,>(value: T | null | undefined, what = "value"): T => {
  if (value === null || value === undefined) throw new Error(`${what} is missing`);
  return value;
};

// The harness stubs these browser globals and restores them afterwards; only these keys are reachable through the accessors below.
interface HarnessGlobals {
  window: unknown;
  document: unknown;
  fetch: unknown;
  setTimeout: unknown;
  clearTimeout: unknown;
  [rendererKey]: unknown;
}
const setGlobal = <K extends keyof HarnessGlobals>(key: K, value: HarnessGlobals[K] | undefined) => {
  if (value === undefined) Reflect.deleteProperty(globalThis, key);
  else Reflect.set(globalThis, key, value);
};
// Reflect.get returns any; the single assertion narrows it to the harness slot type.
const getGlobal = <K extends keyof HarnessGlobals>(key: K): HarnessGlobals[K] | undefined => Reflect.get(globalThis, key) as HarnessGlobals[K] | undefined;

type Slot = { value?: unknown; set?: (next: unknown) => void; deps?: readonly unknown[]; effect?: boolean; cleanup?: () => void; current?: unknown };
type Deps = readonly unknown[] | undefined;


/**
 * 실제 컴포넌트를 effect까지 돌리는 최소 React 대역(hooks/useAgentSession.test.mjs와 같은 방식).
 * 상태가 바뀌면 microtask에서 다시 그리고, deps가 바뀐 effect만 cleanup 뒤 다시 실행한다.
 */
function createEffectRenderer() {
  let cells: (Slot | undefined)[] = [];
  let cursor = 0;
  let pending: (() => void)[] = [];
  let render: (() => void) | null = null;
  let scheduled = false;
  const sameDeps = (previous: Deps, next: Deps) => Array.isArray(previous) && Array.isArray(next)
    && previous.length === next.length && previous.every((value, index) => Object.is(value, next[index]));
  const schedule = () => {
    if (scheduled || !render) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      render?.();
    });
  };
  const cell = (create: () => Slot): Slot => {
    const index = cursor++;
    let slot = cells[index];
    if (!slot) {
      slot = create();
      cells[index] = slot;
    }
    return slot;
  };
  const react = {
    useState(initial: unknown) {
      const state = cell(() => ({ value: typeof initial === "function" ? initial() : initial }));
      state.set ??= (next: unknown) => {
        const value = typeof next === "function" ? next(state.value) : next;
        if (Object.is(value, state.value)) return;
        state.value = value;
        schedule();
      };
      return [state.value, state.set];
    },
    useRef: (initial: unknown) => cell(() => ({ current: initial })),
    useCallback(callback: unknown, deps: Deps) {
      const memo = cell(() => ({}));
      if (!sameDeps(memo.deps, deps)) Object.assign(memo, { value: callback, deps });
      return memo.value;
    },
    useMemo(factory: () => unknown, deps: Deps) {
      const memo = cell(() => ({}));
      if (!sameDeps(memo.deps, deps)) Object.assign(memo, { value: factory(), deps });
      return memo.value;
    },
    useEffect(effect: () => unknown, deps: Deps) {
      const slot = cell(() => ({ effect: true }));
      if (deps !== undefined && sameDeps(slot.deps, deps)) return;
      slot.deps = deps;
      pending.push(() => {
        slot.cleanup?.();
        const cleanup = effect();
        slot.cleanup = typeof cleanup === "function" ? (cleanup as () => void) : undefined;
      });
    },
  };
  return {
    react,
    mount(renderComponent: () => void) {
      render = () => {
        cursor = 0;
        pending = [];
        renderComponent();
        const effects = pending;
        pending = [];
        for (const run of effects) run();
      };
      render();
    },
    unmount() {
      render = null;
      for (const slot of cells) if (slot?.effect) slot.cleanup?.();
      cells = [];
    },
  };
}

const rendererKey = "__ompUpdateIndicatorEffectRenderer";
const HOUR = 60 * 60 * 1000;
/** 탭 복귀 신호가 겹친 것으로 보지 않을 만큼 지난 시간. */
const LATER = 60_000;

const settle = async () => {
  for (let round = 0; round < 30; round += 1) await new Promise((resolve) => setImmediate(resolve));
};

const statusFor = (latest: string, current = "0.10.120"): CueloUpdateResponse => ({
  currentAppVersion: current,
  latestRelease: {
    version: latest,
    tagName: `v${latest}`,
    name: `CUELO v${latest}`,
    body: "release notes",
    htmlUrl: `https://github.com/example/cuelo/releases/tag/v${latest}`,
    publishedAt: "2026-11-02T10:06:25Z",
  },
  updateAvailable: latest !== current,
  checkedAt: "2026-11-02T10:00:00Z",
});

async function loadIndicator(directory: string) {
  const sourceRoot = new URL("../", import.meta.url);
  // The copy compiles its JSX with the real runtime, so it must resolve react from the app's node_modules.
  await symlink(fileURLToPath(new URL("../node_modules", import.meta.url)), join(directory, "node_modules"));
  const fakeReactPath = join(directory, "react.mjs");
  await writeFile(fakeReactPath, [
    `const react = () => globalThis.${rendererKey}.react;`,
    ...["useState", "useRef", "useCallback", "useMemo", "useEffect"]
      .map((name) => `export const ${name} = (...args) => react().${name}(...args);`),
    "export const useLayoutEffect = (...args) => react().useEffect(...args);",
  ].join("\n"));
  const i18nPath = join(directory, "useI18n.mjs");
  await writeFile(i18nPath, [
    "const value = { locale: \"en\", t: (key, params) => params ? `${key} ${JSON.stringify(params)}` : key };",
    "export function useI18n() { return value; }",
  ].join("\n"));
  const mobilePath = join(directory, "useIsMobile.mjs");
  await writeFile(mobilePath, "export function useIsMobile() { return false; }\n");
  const markdownPath = join(directory, "MarkdownBody.mjs");
  await writeFile(markdownPath, "export function MarkdownBody() { return null; }\n");

  const href = (path: string) => JSON.stringify(pathToFileURL(path).href);
  const source = await readFile(new URL("./OmpUpdateIndicator.tsx", import.meta.url), "utf8");
  const subjectPath = join(directory, "OmpUpdateIndicator.tsx");
  await writeFile(subjectPath, source
    .replace('from "react";', `from ${href(fakeReactPath)};`)
    .replace('from "react-dom";', `from ${JSON.stringify(import.meta.resolve("react-dom"))};`)
    .replace('from "@/hooks/useI18n";', `from ${href(i18nPath)};`)
    .replace('from "@/hooks/useIsMobile";', `from ${href(mobilePath)};`)
    .replace('from "./MarkdownBody";', `from ${href(markdownPath)};`)
    .replace('from "./workspace/WorkbenchIcon";', `from ${JSON.stringify(new URL("components/workspace/WorkbenchIcon", sourceRoot).href)};`)
    .replace(/from "@\/([^"]+)";/g, (_match: string, path: string) => `from ${JSON.stringify(new URL(path, sourceRoot).href)};`));
  // A fresh copy per test: the directory is new, so the module is evaluated again with this test's fake React.
  const { OmpUpdateIndicator } = (await import(subjectPath)) as typeof import("./OmpUpdateIndicator");
  return OmpUpdateIndicator;
}

/**
 * 브라우저 대신 쓰는 탭·시계·네트워크. `/api/updates` 응답은 `server`가 정하고, 시계는 `advance`로만
 * 흐른다. 업데이트 적용 상태(`/api/updates/apply`)는 이 시험의 관심 밖이라 404로 답한다.
 */
async function setup(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "cuelo-update-indicator-"));
  const OmpUpdateIndicator = await loadIndicator(directory);
  const globalKeys = ["window", "document", "fetch", "setTimeout", "clearTimeout", rendererKey] as const;
  const originals = Object.fromEntries(globalKeys.map((key) => [key, getGlobal(key)]));
  const originalNow = Date.now;
  const renderer = createEffectRenderer();
  let mounted = false;
  t.after(async () => {
    if (mounted) renderer.unmount();
    Date.now = originalNow;
    for (const key of globalKeys) {
      setGlobal(key, originals[key]);
    }
    await rm(directory, { recursive: true, force: true });
  });

  const clock = { now: 1_800_000_000_000, nextId: 1, timers: new Map<number, { at: number; run: () => void }>() };
  Date.now = () => clock.now;
  setGlobal("setTimeout", (callback: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => {
    const id = clock.nextId++;
    clock.timers.set(id, { at: clock.now + ms, run: () => callback(...args) });
    return id;
  });
  setGlobal("clearTimeout", (id: number) => {
    clock.timers.delete(id);
  });
  const advance = async (ms: number) => {
    const target = clock.now + ms;
    for (;;) {
      const [due] = [...clock.timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at);
      if (!due) break;
      clock.timers.delete(due[0]);
      clock.now = due[1].at;
      due[1].run();
      await settle();
    }
    clock.now = target;
    await settle();
  };

  let reloads = 0;
  const fakeWindow = Object.assign(new EventTarget(), {
    innerWidth: 1280,
    innerHeight: 800,
    location: { reload: () => { reloads += 1; } },
  });
  setGlobal("window", fakeWindow);
  const fakeDocument = Object.assign(new EventTarget(), { visibilityState: "visible" });
  setGlobal("document", fakeDocument);

  const net: { server: (init: RequestInit) => Response | Promise<Response>; checks: (AbortSignal | null | undefined)[] } = { server: () => Response.json(statusFor("0.10.120")), checks: [] };
  setGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    if (url !== "/api/updates") return new Response("{}", { status: 404 });
    net.checks.push(init.signal);
    return net.server(init);
  });

  setGlobal(rendererKey, renderer);
  let output: ReturnType<typeof OmpUpdateIndicator> | null = null;
  renderer.mount(() => {
    output = OmpUpdateIndicator();
  });
  mounted = true;
  await settle();

  return {
    net,
    clock,
    advance,
    reloads: () => reloads,
    markup: () => (output ? renderToStaticMarkup(output) : ""),
    showsUpdate(version: string) {
      const html = this.markup();
      return html.includes(">updates.available<") && html.includes(`>v${version}<`);
    },
    setVisibility(state: string) {
      fakeDocument.visibilityState = state;
      fakeDocument.dispatchEvent(new Event("visibilitychange"));
    },
    fire(type: string) {
      fakeWindow.dispatchEvent(new Event(type));
    },
    unmount() {
      mounted = false;
      renderer.unmount();
    },
  };
}

// 2026-11-02 사용자 관측: "왜업데이트는또안뜨냐". 0.10.121이 나온 뒤에도 그 전에 열어 둔 화면은
// 업데이트 버튼을 띄우지 않았다. 처음 열 때 한 번만 물었기 때문이다.
test("릴리스 전에 연 화면이 탭으로 돌아오면 새로 고침 없이 업데이트 버튼을 띄운다", async (t) => {
  const page = await setup(t);
  assert.equal(page.markup(), "", "처음에는 새 버전이 없어 아무것도 그리지 않는다");
  assert.equal(page.net.checks.length, 1);

  page.net.server = () => Response.json(statusFor("0.10.121"));
  page.clock.now += LATER;
  page.setVisibility("hidden");
  page.setVisibility("visible");
  page.fire("focus");
  await settle();

  assert.ok(page.showsUpdate("0.10.121"), `업데이트 버튼이 보여야 한다: ${page.markup()}`);
  assert.equal(page.net.checks.length, 2, "같이 오는 visibilitychange·focus는 한 번만 묻는다");
  assert.equal(page.reloads(), 0);

  page.fire("online");
  await settle();
  assert.equal(page.net.checks.length, 2, "방금 물었으면 겹쳐 온 복귀 신호로 다시 묻지 않는다");

  for (const [type, version] of [["focus", "0.10.122"], ["online", "0.10.123"]]) {
    page.net.server = () => Response.json(statusFor(version));
    page.clock.now += LATER;
    page.fire(type);
    await settle();
    assert.ok(page.showsUpdate(version), `${type} 복귀도 다시 묻는다`);
  }
});

test("다시 묻다 실패하면 이미 알고 있던 업데이트 버튼을 그대로 둔다", async (t) => {
  const page = await setup(t);
  page.net.server = () => Response.json(statusFor("0.10.121"));
  page.clock.now += LATER;
  page.fire("focus");
  await settle();
  assert.ok(page.showsUpdate("0.10.121"));

  page.net.server = () => Response.json({ error: "Update source returned HTTP 502" }, { status: 502 });
  page.clock.now += LATER;
  page.fire("focus");
  await settle();
  assert.ok(page.showsUpdate("0.10.121"), "HTTP 오류 응답 뒤에도 남아야 한다");

  page.net.server = () => { throw new TypeError("Failed to fetch"); };
  page.clock.now += LATER;
  page.fire("online");
  await settle();
  assert.ok(page.showsUpdate("0.10.121"), "네트워크 오류 뒤에도 남아야 한다");
  assert.equal(page.net.checks.length, 4);
});

test("보이는 동안에는 한 시간마다 다시 묻고, 숨겨진 화면과 닫힌 화면은 묻지 않는다", async (t) => {
  const page = await setup(t);
  page.net.server = () => Response.json(statusFor("0.10.121"));
  await page.advance(HOUR);
  assert.ok(page.showsUpdate("0.10.121"), "계속 열어 둔 화면도 한 시간 안에 알아차린다");
  assert.equal(page.net.checks.length, 2);

  page.setVisibility("hidden");
  await page.advance(3 * HOUR);
  assert.equal(page.net.checks.length, 2, "숨겨진 동안에는 묻지 않는다");

  page.setVisibility("visible");
  await settle();
  assert.equal(page.net.checks.length, 3, "다시 보이면 바로 묻는다");
  await page.advance(HOUR);
  assert.equal(page.net.checks.length, 4, "돌아온 뒤에도 한 시간 주기가 이어진다");

  page.net.server = (init) => new Promise<Response>((_resolve, reject) => {
    must(init.signal).addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  });
  page.clock.now += LATER;
  page.fire("focus");
  await settle();
  assert.equal(page.net.checks.length, 5);
  const inFlight = page.net.checks[4];
  assert.ok(inFlight);
  assert.equal(inFlight.aborted, false);

  page.unmount();
  await settle();
  assert.equal(inFlight.aborted, true, "닫히면 진행 중인 요청을 끊는다");
  page.clock.now += LATER;
  page.setVisibility("hidden");
  page.setVisibility("visible");
  page.fire("focus");
  page.fire("online");
  await page.advance(2 * HOUR);
  assert.equal(page.net.checks.length, 5, "닫힌 뒤에는 어떤 신호로도 묻지 않는다");
  assert.equal(page.clock.timers.size, 0, "닫힌 뒤 남은 타이머가 없다");
});
