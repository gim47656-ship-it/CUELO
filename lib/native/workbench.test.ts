import { expect, test } from "bun:test";
import { deliveryPlan, SessionRun, Navigation, composerKey, graceAction, inspectorActions, workbench, workspaceActions } from "./workbench";

test("an RPC ending before its injected stage cannot hide it; a duplicate completion does not re-notify", () => {
  const a = new SessionRun();
  const b = new SessionRun();
  expect(a.step("submit")).toEqual(["resetAnswer", "cancelGrace"]);
  const id = a.id;
  expect(a.step("submit")).toEqual([]);
  expect(a.id).toBe(id);
  expect(a.step("agent_start")).toEqual(["cancelGrace", "showRunning", "start"]);
  expect(a.step("prompt_done")).toEqual(["clearEcho", "reload", "notify"]);
  expect(a.running).toBe(true);
  expect(b.running).toBe(false);
  expect(a.step("prompt_done")).toEqual(["clearEcho"]);
  expect(a.step("agent_end")).toEqual(["endSegment"]);
  expect(a.step("agent_settled")).toEqual(["settle", "clearCompaction", "reload", "scheduleClose"]);
  expect(a.step("agent_settled")).toEqual([]);
  expect(a.step("update", true)).toEqual([]);
  expect(a.step("message_end")).toEqual([]);
  expect(a.running).toBe(false);
  a.step("submit");
  expect(a.failure(id, true, true, false, true)).toBe("stale");
  expect(a.failure(a.id, true, false, false, true)).toBe("poll");
  expect(a.failure(a.id, true, false, true, true)).toBe("return");
  expect(a.step("reconciled")).toEqual(["clearEcho", "forgetSuccess", "settle", "notify", "scheduleClose"]);
});

test("terminal SDK and RPC completions settle in either order; a pause still accepts updates", () => {
  for (const earlier of ["agent_end", "prompt_done"] as const) {
    const run = new SessionRun();
    run.step("submit");
    run.step("agent_start");
    run.step("agent_end", false);
    expect(run.step("update", true)).toEqual(["update"]);
    const later = earlier === "agent_end" ? "prompt_done" : "agent_end";
    const effects = [...run.step(earlier, earlier === "agent_end")];
    expect(run.running).toBe(true);
    effects.push(...run.step(later, later === "agent_end"), ...run.step("agent_settled"), ...run.step("prompt_done"));
    expect(run.running).toBe(false);
    expect(effects.filter(e => e === "notify")).toEqual(["notify"]);
    run.step("agent_start");
    expect(run.step("agent_end", true)).toContain("notify");
    expect(run.running).toBe(false);
  }
});

test("reconnect restores tools and read cursors independently; grace cannot drop server work", () => {
  const run = new SessionRun();
  expect(run.receive(true, { type: "connected" }, false, false, true)).toBe("reload");
  expect(run.receive(false, { type: "connected" }, true, true, false)).toBe("refreshEntries");
  expect(run.step("connected", true)).toEqual(["cancelGrace", "resetAnswer", "showRunning", "restoreTools", "start"]);
  expect(run.receive(true, { type: "connected" }, false, false, true)).toBe("skip");
  expect(run.step("connected", true)).toEqual(["restoreTools", "start"]);
  expect(run.step("update", false)).toEqual([]);
  expect(run.step("update", true)).toEqual(["update"]);
  expect(graceAction(true, { isHandoffRunning: true, isCompacting: true })).toBe("adopt");
  expect(graceAction(true, { isCompacting: true, subagents: [{}] })).toBe("compacting");
  expect(graceAction(true, { subagents: [{}] })).toBe("agents");
  expect(graceAction(false, { subagents: [{}] })).toBe("inspectDialogs");
});

test("a sidebar cwd sync invalidates restoration but not the selected preload; leaving invalidates both", () => {
  const nav = new Navigation();
  const a = { id: "a", cwd: "/one" };
  const b = { id: "b", cwd: "/two" };
  const first = nav.ticket;
  expect(nav.select(a, true, null)).toBe("commit");
  expect(nav.select(b, false, a)).toBe("preload");
  expect(nav.accepts(first, true)).toBe(false);
  const pending = nav.ticket;
  expect(nav.project(false, true)).toBe("ignore");
  expect(nav.accepts(pending)).toBe(true);
  expect(nav.accepts(pending, true)).toBe(false);
  expect(nav.select(b, false, a, "b")).toBe("ignore");
  expect(nav.accepts(pending)).toBe(true);
  expect(nav.select(a, false, a)).toBe("cancel");
  expect(nav.accepts(pending)).toBe(false);
  expect(nav.select(b, false, a, undefined, "b", true)).toBe("promote");
  const beforeLeave = nav.ticket;
  expect(nav.project(false, false)).toBe("leave");
  expect(nav.accepts(beforeLeave)).toBe(false);
});

test("Escape releases one layer at a time, with separate focus handoffs for a drawer and expanded inspector", () => {
  const vm = workbench();
  expect(workspaceActions(vm.dismiss(false, true, true, true, true, true, true, true, true, false))).toEqual(["settings", "focus"]);
  expect(workspaceActions(vm.dismiss(false, false, false, false, true, true, true, true, true, false))).toEqual(["closeDrawer", "closeLayer", "focus"]);
  expect(workspaceActions(vm.dismiss(false, false, false, false, false, false, true, true, true, false))).toEqual(["collapse"]);
  expect(workspaceActions(vm.activate(true, false, true))).toEqual(["select", "clearPanel", "hideStack", "focus", "closeDrawer"]);
  expect(inspectorActions("toggle", true, true, true, false)).toEqual(["focusChat", "unpin"]);
  expect(inspectorActions("close", true, false, false, true)).toEqual(["unpin", "unstack", "chat"]);
  const narrow = vm.split(false, false, true, false, 1047, true);
  const wide = vm.split(false, false, true, false, 1048, true);
  expect(vm.drag(narrow, 0, true, false)).toBe(3);
  expect(vm.drag(wide, 2, true, false)).toBe(4);
  expect(vm.drag(wide, 2, false, false)).toBe(0);
  expect(vm.drag(wide, 1, false, true)).toBe(0);
});

test("a composing Enter cannot select a slash item, submit or abort; a declined popup continues to slash selection", () => {
  const state = { shift: false, composing: true, elapsed: 200, history: false, historyItem: false, saved: true,
    slash: true, slashItem: true, at: false, atItem: false, hasHistory: false, blank: false, phone: true,
    streaming: true, abort: true, superMode: false, modified: false, steer: true, follow: true };
  const unexpected = () => { throw Error("unexpected popup"); };
  expect(composerKey("Enter", state, unexpected)).toBe("pass");
  state.composing = false;
  expect(composerKey("Enter", { ...state, elapsed: 99 }, unexpected)).toBe("suppress");
  expect(composerKey("Enter", state, () => false)).toBe("acceptSlash");
  state.saved = state.slash = false;
  expect(composerKey("Enter", state, unexpected)).toBe("pass");
  expect(composerKey("Enter", { ...state, modified: true }, unexpected)).toBe("followup");
  expect(composerKey("Enter", { ...state, phone: false }, unexpected)).toBe("steer");
});

test("completion selection respects wrapped rows, empty menus and columns without a node", () => {
  const vm = workbench();
  const ptr = vm.slash_centres(5);
  new Float64Array(vm.memory.buffer, ptr, 10).set([10, 20, 100, 20, 20, 55, 90, 55, NaN, NaN]);
  expect(vm.slash_target(1, 5, true, true)).toBe(3);
  expect(vm.slash_target(2, 5, false, true)).toBe(0);
  expect(vm.slash_target(4, 5, false, true)).toBe(3);
  expect(vm.slash_target(0, 0, false, false)).toBe(0);
  expect(vm.resize_pointer(true, true, 2, 2, false, false)).toBe(0);
  expect(vm.resize_pointer(true, false, 0, 1, false, false)).toBe(1);
  expect(vm.resize_pointer(false, false, 0, 0, true, false)).toBe(0);
  expect(vm.resize_pointer(false, false, 0, 0, true, true)).toBe(3);
  expect(vm.resize_pointer(false, true, 0, 0, true, true)).toBe(4);
  expect(vm.resize_key(1, false, true)).toBe(32);
  expect(vm.resize_key(1, true, false)).toBe(-12);
});

test("deferred dialogs, retries and off-window hits do not steal focus on replay", () => {
  const vm = workbench();
  expect(vm.dialog(true, true, true)).toBe(0);
  expect(vm.dialog(true, false, true)).toBe(1);
  expect(vm.close_dialog(true, true, false, true)).toBe(10);
  expect(vm.close_dialog(true, true, true, false)).toBe(5);
  expect(vm.respond(true, true, true, true)).toBe(0);
  expect(vm.respond(true, true, false, true)).toBe(2);
  expect(vm.find_hit(4, 1, 10, 20, -1, -1, false, false)).toBe(1);
  expect(vm.find_hit(4, 1, 0, 10, 4, 1, true, false)).toBe(3);
  expect(vm.find_hit(4, 1, 0, 10, 4, 1, true, true)).toBe(2);
  expect(vm.find_step(5, 0, true)).toBe(4);
  expect(vm.find_step(5, 4, false)).toBe(0);
  expect(vm.find_step(0, -1, false)).toBe(-1);
});

test("delivery plans register before POST, acknowledge by id and return failed attachments to the original draft", () => {
  expect(deliveryPlan("begin", false, "steer")).toEqual(["notReady", "restore"]);
  expect(deliveryPlan("begin", true, "steer")).toEqual(["submitSteer", "steer"]);
  expect(deliveryPlan("begin", true, "followUp")).toEqual(["submitFollow", "follow_up"]);
  expect(deliveryPlan("begin", true, "steer", true)).toEqual(["submitSteer", "promptSteer"]);
  expect(deliveryPlan("begin", true, "followUp", true)).toEqual(["submitFollow", "promptFollow"]);
  expect(deliveryPlan("accepted")).toEqual(["ack"]);
  expect(deliveryPlan("failed")).toEqual(["fail", "explain", "restore"]);
  expect(deliveryPlan("recalled")).toEqual(["withdraw", "clearQueue", "restoreQueue"]);
  const vm = workbench();
  expect(vm.draft_target(false, true, true, false)).toBe(2);
  expect(vm.draft_target(false, true, true, true)).toBe(3);
  expect(vm.recovery(true, false, false, true, false, true, false, false)).toBe(1);
  expect(vm.recovery(true, true, false, true, true, true, true, false)).toBe(11);
  expect(vm.recovery(true, false, false, true, true, true, false, false)).toBe(7);
});
