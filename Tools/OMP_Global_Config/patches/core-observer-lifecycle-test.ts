// Public issue #52 regression: the observer lifecycle -> TODO auto-accept protection in InteractiveMode.
//
// Contract: a Maker (child) lifecycle event is evidence for Main's review, never Main's acceptance, so the
// observer UI flush must not call `#reconcileTodosWithSubagents()` (it would complete TODOs behind Main's back).
//
// [1] the source has no `#reconcileTodosWithSubagents()` call and still carries upstream's redraw gating.
// [2] the real `#scheduleObserverUiSync` + `#flushObserverUiSync` text is executed against a fake `this`:
//     lifecycle never reconciles; badge/todo/HUD flags still gate the redraw; progress-only ticks do not re-sync the HUD.
//
// The target is only read. Nothing here touches a real session.
//   OMP_CORE_PATCH_TARGET=<core> bun run patches/core-observer-lifecycle-test.ts
import { readFileSync } from "node:fs";
import { join } from "node:path";

const target = process.env.OMP_CORE_PATCH_TARGET;
if (!target) throw new Error("OMP_CORE_PATCH_TARGET is required; never test the live core");
const patched = readFileSync(join(target, "src/modes/interactive-mode.ts"), "utf8");

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = ""): void {
	console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : ` ${detail}`}`);
	ok ? pass++ : fail++;
}

let exitCode = 1;
{

	console.log("\n[1] 코어 소스");
	check("lifecycle 경로에 #reconcileTodosWithSubagents() 호출이 없다", !/this\.#reconcileTodosWithSubagents\(/.test(patched));
	const upstreamOwnsTodos = !patched.includes("#observerUiSyncNeedsTodoReconcile");
	const optimized = patched.includes("const badgeChanged = this.syncRunningSubagentBadge(");
	const reactiveTodoHud = patched.includes("todo.descriptions.set(descriptions);");

	console.log("\n[2] flush·schedule 본문 실행");
	const method = (name: string): string => {
		const start = patched.indexOf(`\t${name}(`);
		if (start < 0) throw new Error(`${name} 본문을 찾지 못했다`);
		const end = patched.indexOf("\n\t}\n", start);
		return patched.slice(start, end + 3);
	};
	// Strip the TS-only bits: `#private` names become plain fields, parameter/return annotations go away.
	const toJs = (src: string): string => src.replace(/this\.#/g, "this.$_").replace(/\):\s*(void|boolean)\s*\{/, ") {").replace(/\(kind: SessionObserverChangeKind\)/, "(kind)").replace(/^\t#?(\w+)\(/, "function $1(");
	const flushSrc = toJs(method("#flushObserverUiSync")).replace(/^function \w+/, "function flush");
	const scheduleSrc = toJs(method("#scheduleObserverUiSync")).replace(/^function \w+/, "function schedule");
	const build = new Function("setTimeout", "SUBAGENT_OBSERVER_UI_COALESCE_MS", `${flushSrc}\n${scheduleSrc}\nreturn { flush, schedule };`) as (
		timer: unknown,
		ms: number,
	) => { flush: (this: Fake) => void; schedule: (this: Fake, kind: string) => void };

	type Fake = Record<string, unknown> & { calls: Record<string, number> };
	const timers: Array<() => void> = [];
	const fakeTimer = (fn: () => void) => {
		timers.push(fn);
		return { unref() {} };
	};
	const { flush, schedule } = build(fakeTimer, 100);
	const makeFake = (opts: { needsReconcile?: boolean; badge?: boolean; hud?: boolean; descs?: string[]; key?: string }): Fake => {
		const calls: Record<string, number> = { reconcile: 0, syncHud: 0, renderTodo: 0, renderSubagent: 0, requestRender: 0 };
		const fake: Fake = {
			calls,
			$_observerUiSyncNeedsTodoReconcile: opts.needsReconcile ?? false,
			$_observerUiSyncTimer: undefined,
			$_todoHudSubagentKey: opts.key ?? "",
			$_todoPhasesOwner: undefined,
			$_trayShown: () => false,
			session: {},
			ui: { requestRender: () => void calls.requestRender!++ },
			syncRunningSubagentBadge: () => opts.badge ?? false,
			$_getActiveSubagentDescriptions: () => opts.descs ?? [],
			$_reconcileTodosWithSubagents: () => void calls.reconcile!++,
			$_syncTodoHudState: () => void calls.syncHud!++,
			$_renderTodoList: () => void calls.renderTodo!++,
			$_renderSubagentList: () => {
				calls.renderSubagent!++;
				return opts.hud ?? false;
			},
		};
		fake.$_flushObserverUiSync = () => flush.call(fake);
		return fake;
	};

	{
		const f = makeFake({ needsReconcile: true });
		flush.call(f);
		check("lifecycle flush 는 reconciler 를 호출하지 않는다", f.calls.reconcile === 0);
		if (upstreamOwnsTodos) {
			check("lifecycle leaves todo visibility and its auto-clear timer untouched", f.calls.syncHud === 0 && f.calls.renderTodo === 0 && f.calls.requestRender === 0, JSON.stringify(f.calls));
		} else {
			check("lifecycle flush 는 HUD 상태를 한 번 동기화하고 todo 목록을 다시 그린다", f.calls.syncHud === 1 && f.calls.renderTodo === 1, JSON.stringify(f.calls));
			check("lifecycle flush 는 flag 를 내린다", f.$_observerUiSyncNeedsTodoReconcile === false);
			check("lifecycle flush 는 오래된 todo 를 남기지 않도록 다시 그리기를 요청한다", f.calls.requestRender === 1);
		}
	}
	{
		const f = makeFake({ descs: ["a"], key: "a" });
		flush.call(f);
		check("같은 상태의 progress tick 은 HUD 재동기화(auto-clear timer 재설정)와 todo 다시 그림을 하지 않는다", f.calls.syncHud === 0 && f.calls.renderTodo === 0, JSON.stringify(f.calls));
		check("같은 상태의 progress tick 은 reconciler 를 호출하지 않는다", f.calls.reconcile === 0);
		if (optimized) check("바뀐 것이 없으면 다시 그리기를 요청하지 않는다", f.calls.requestRender === 0, JSON.stringify(f.calls));
	}
	{
		const f = makeFake({ descs: ["a", "b"], key: "a" });
		flush.call(f);
		check("활성 subagent 설명이 바뀌면 HUD 는 재동기화 없이 갱신한다", f.calls.syncHud === 0 && f.calls.renderTodo === 1 &&
			f.calls.requestRender === (reactiveTodoHud ? 0 : 1), JSON.stringify(f.calls));
	}
	if (optimized) {
		const badge = makeFake({ badge: true });
		flush.call(badge);
		check("badge(실행 중 subagent 수·비용)만 바뀌어도 다시 그린다", badge.calls.requestRender === 1 && badge.calls.renderTodo === 0, JSON.stringify(badge.calls));
		const hud = makeFake({ hud: true });
		flush.call(hud);
		check("subagent HUD 만 바뀌어도 다시 그린다", hud.calls.requestRender === 1 && hud.calls.renderTodo === 0, JSON.stringify(hud.calls));
	}
	{
		const f = makeFake({});
		timers.length = 0;
		schedule.call(f, "progress");
		check("progress 변화는 reconcile flag 를 세우지 않는다", f.$_observerUiSyncNeedsTodoReconcile === false && timers.length === 1);
		schedule.call(f, "completed");
		check("lifecycle changes coalesce into one timer without accepting todos", f.$_observerUiSyncNeedsTodoReconcile === !upstreamOwnsTodos && timers.length === 1);
		timers[0]!();
		check("coalesced flush never reconciles and preserves upstream visibility ownership", f.calls.reconcile === 0 && f.calls.syncHud === (upstreamOwnsTodos ? 0 : 1) && f.$_observerUiSyncNeedsTodoReconcile === false, JSON.stringify(f.calls));
	}
	console.log(`\nRESULT: ${pass} pass, ${fail} fail`);
	exitCode = fail === 0 ? 0 : 1;
}
process.exit(exitCode);
