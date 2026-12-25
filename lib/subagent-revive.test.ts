import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createRootDispatchFactory, registerRootReviver, restoreReleasedChildren } from "./subagent-revive";
import { AgentRegistry, type AgentRef } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentLifecycleManager, type PersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { ensurePersistedRoster } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import * as fs from "node:fs";
import * as os from "node:os";

type SessionHandle = NonNullable<Parameters<AgentRegistry["register"]>[0]["session"]>;
/** The tests drive reviving and IRC delivery with the few methods those paths call, so the handle is deliberately partial. */
const fakeHandle = (handle: Partial<SessionHandle>) => ({ getToolByName: () => undefined, ...handle }) as unknown as SessionHandle;
/** Dispatch reads only `id` and `sessionFile` from a ref. */
const refOf = (id: string, sessionFile: AgentRef["sessionFile"]) => ({ id, sessionFile }) satisfies Pick<AgentRef, "id" | "sessionFile"> as unknown as AgentRef;
/** `rootOf` comes from CUELO's core patch and is absent from the published type declarations. */
const rootOf = (registry: AgentRegistry, id: string) => (registry as AgentRegistry & { rootOf(id: string): string }).rootOf(id);

/** Throws when the value is missing, so a missing lookup fails the test as direct access did. */
function must<T>(value: T | null | undefined, label = "value"): T {
  assert.ok(value !== null && value !== undefined, `${label} must exist`);
  return value;
}

const dir = path.resolve("sessions", "proj");
const rootA = path.join(dir, "2026-09-30_s1.jsonl");
const rootB = path.join(dir, "2026-09-30_s10.jsonl");
const childOf = (root: string, ...rest: string[]) => path.join(root.slice(0, -".jsonl".length), ...rest);

function recorder(label: string, calls: [string, string][]): PersistedSubagentReviverFactory {
  return async (ref) => {
    calls.push([label, ref.id]);
    return async () => fakeHandle({ dispose: async () => {} });
  };
}

test("a parked child revives through the root session whose artifact directory holds its transcript", async () => {
  const calls: [string, string][] = [];
  const roots = new Map([[rootA, recorder("A", calls)], [rootB, recorder("B", calls)]]);
  const dispatch = createRootDispatchFactory(roots);
  // s1 and s10 share a name prefix; only the directory boundary decides ownership.
  assert.ok(await dispatch(refOf("0-Fix", childOf(rootB, "0-Fix.jsonl"))));
  assert.ok(await dispatch(refOf("1-Nested", childOf(rootA, "0-Fix", "1-Nested.jsonl"))));
  assert.deepEqual(calls, [["B", "0-Fix"], ["A", "1-Nested"]]);
});

test("a child of a root that is not open, the root transcript itself, or a ref without a file stays transcript-only", async () => {
  const calls: [string, string][] = [];
  const dispatch = createRootDispatchFactory(new Map([[rootA, recorder("A", calls)]]));
  assert.equal(await dispatch(refOf("0-Fix", childOf(rootB, "0-Fix.jsonl"))), undefined);
  assert.equal(await dispatch(refOf("self", rootA)), undefined);
  assert.equal(await dispatch(refOf("none", null)), undefined);
  assert.deepEqual(calls, []);
});

test("unregistering a torn-down session leaves a newer registration for the same root in place", async () => {
  const calls: [string, string][] = [];
  const first = recorder("old", calls);
  const second = recorder("new", calls);
  const registry = new AgentRegistry();
  const scope = { registry, lifecycle: new AgentLifecycleManager(registry) };
  const dropFirst = registerRootReviver(rootA, "Main", first, () => 0, scope);
  registerRootReviver(rootA, "Main", second, () => 0, scope);
  dropFirst();
  const rootRevivers = globalThis.__cueloRootRevivers;
  assert.ok(rootRevivers);
  const dispatch = createRootDispatchFactory(rootRevivers);
  await dispatch(refOf("0-Fix", childOf(rootA, "0-Fix.jsonl")));
  assert.deepEqual(calls, [["new", "0-Fix"]]);
});

// --- 재시작 뒤 복원된 child의 소유 root ---------------------------------------------------
// core는 복원한 직속 child를 그 transcript를 가진 등록 root에 붙이고, 그 root가 아직 없고 `Main`을 다른 세션이
// 쥐고 있으면 주인 없이 둔다. 그런 child는 자기 root가 reviver를 등록할 때 그 root의 실제 agent id로 붙는다.

interface TranscriptEntry { type: string; timestamp: string; id?: string; parentId?: string | null; task?: string; message?: { role: string; content: string } }

function writeTranscript(file: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const at = "2026-10-05T00:00:00.000Z";
  const entries: TranscriptEntry[] = [
    { type: "session", timestamp: at, id: "s" },
    { type: "session_init", timestamp: at, task: "t" },
    { type: "message", id: "m1", parentId: null, timestamp: at, message: { role: "user", content: "hi" } },
  ];
  fs.writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join("\n"));
}

function twoRoots() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "revive-owner-"));
  const A = path.join(base, "A.jsonl");
  const B = path.join(base, "B.jsonl");
  for (const file of [A, B, childOf(A, "ChildA.jsonl"), childOf(B, "Maker.jsonl"), childOf(B, "Maker", "Nested.jsonl")]) writeTranscript(file);
  const registry = new AgentRegistry();
  const lifecycle = new AgentLifecycleManager(registry);
  const delivered: [string, string][] = [];
  const stub = (id: string) => fakeHandle({ deliverIrcMessage: async (m: { from: string }) => { delivered.push([id, m.from]); return "injected"; }, dispose: async () => {} });
  const factory: PersistedSubagentReviverFactory = async (ref) => async () => stub(ref.id);
  registry.register({ id: "Main", displayName: "Main", kind: "main", session: null, sessionFile: A, status: "idle" });
  registry.register({ id: "Main#3", displayName: "Main", kind: "main", session: null, sessionFile: B, status: "idle" });
  const scope = { registry, lifecycle };
  registerRootReviver(A, "Main", factory, () => 0, scope);
  registerRootReviver(B, "Main#3", factory, () => 0, scope);
  return { A, B, registry, lifecycle, delivered, bus: new IrcBus(registry, lifecycle) };
}

test("a restored child is owned by the root whose artifact directory holds it, so its own Main can write and another Main cannot", async () => {
  const { A, B, registry, bus, delivered } = twoRoots();
  await ensurePersistedRoster(registry, A);
  await ensurePersistedRoster(registry, B);
  assert.equal(rootOf(registry, "Maker"), "Main#3");
  assert.equal(rootOf(registry, "Nested"), "Main#3");
  assert.equal(rootOf(registry, "ChildA"), "Main");

  const own = await bus.send({ from: "Main#3", to: "Maker", body: "이어서" });
  assert.equal(own.outcome, "revived");
  const nested = await bus.send({ from: "Main#3", to: "Nested", body: "이어서" });
  assert.equal(nested.outcome, "revived");
  const cross = await bus.send({ from: "Main", to: "Maker", body: "침범" });
  assert.equal(cross.outcome, "failed");
  assert.match(must(cross.error), /different top-level session/);
  const crossBack = await bus.send({ from: "Main#3", to: "ChildA", body: "침범" });
  assert.equal(crossBack.outcome, "failed");
  assert.deepEqual(delivered, [["Maker", "Main#3"], ["Nested", "Main#3"]]);
});

test("children restored before the owning root registers are re-parented, and a repeated send revives only once", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "revive-owner-"));
  const A = path.join(base, "A.jsonl");
  const B = path.join(base, "B.jsonl");
  for (const file of [B, childOf(B, "Maker.jsonl")]) writeTranscript(file);
  const registry = new AgentRegistry();
  const lifecycle = new AgentLifecycleManager(registry);
  const bus = new IrcBus(registry, lifecycle);
  // 다른 top-level 세션이 `Main`을 쥔 채로, B의 root가 등록되기 전에 B의 child가 복원된다.
  const other = registry.register({ id: "Main", displayName: "Main", kind: "main", session: null, sessionFile: A, status: "idle" });
  await ensurePersistedRoster(registry, B);
  assert.notEqual(rootOf(registry, "Maker"), other.id);
  const cross = await bus.send({ from: other.id, to: "Maker", body: "침범" });
  assert.equal(cross.outcome, "failed");
  assert.match(must(cross.error), /different top-level session/);
  const owner = registry.register({ id: "Main#3", displayName: "Main", kind: "main", session: null, sessionFile: B, status: "idle" });
  let revives = 0;
  registerRootReviver(B, owner.id, async () => async () => { revives++; return fakeHandle({ deliverIrcMessage: async () => "injected", dispose: async () => {} }); }, () => 0, { registry, lifecycle });
  assert.equal(rootOf(registry, "Maker"), owner.id);
  const [first, second] = await Promise.all([
    bus.send({ from: owner.id, to: "Maker", body: "a" }),
    bus.send({ from: owner.id, to: "Maker", body: "b" }),
  ]);
  assert.equal(first.outcome, "revived");
  assert.notEqual(second.outcome, "failed");
  assert.equal(revives, 1);
});

test("a completed idle child is re-parented without being woken", async () => {
  const { B, registry, delivered } = twoRoots();
  await ensurePersistedRoster(registry, B);
  assert.equal(must(registry.get("Maker")).status, "parked");
  assert.equal(must(registry.get("Maker")).session, null);
  assert.deepEqual(delivered, []);
});

test("only direct children are re-parented, nested parents stay, and a sibling root with a shared name prefix is never claimed", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "revive-owner-"));
  const s1 = path.join(base, "s1.jsonl");
  const s10 = path.join(base, "s10.jsonl");
  for (const file of [s1, s10, childOf(s1, "Maker.jsonl"), childOf(s1, "Maker", "Nested.jsonl"), childOf(s10, "Other.jsonl")]) writeTranscript(file);
  const registry = new AgentRegistry();
  const lifecycle = new AgentLifecycleManager(registry);
  registry.register({ id: "Main", displayName: "Main", kind: "main", session: null, sessionFile: s10, status: "idle" });
  registry.register({ id: "Main#2", displayName: "Main", kind: "main", session: null, sessionFile: s1, status: "idle" });
  const seen: [string, string | undefined][] = [];
  const factory: PersistedSubagentReviverFactory = async (ref) => { seen.push([ref.id, ref.parentId]); return undefined; };
  // 등록 순서가 파일 이름 순서와 달라도 경계는 디렉터리 단위다.
  registerRootReviver(s1, "Main#2", factory, () => 0, { registry, lifecycle });
  registerRootReviver(s10, "Main", factory, () => 0, { registry, lifecycle });
  await ensurePersistedRoster(registry, s10);
  await ensurePersistedRoster(registry, s1);
  assert.equal(must(registry.get("Maker")).parentId, "Main#2");
  assert.equal(must(registry.get("Nested")).parentId, "Maker");
  assert.equal(must(registry.get("Other")).parentId, "Main");
  // 부활 factory도 registry의 실제 parent를 본다(depth는 core patch의 revivedTaskDepth가 top-level에서 멈춘다).
  await lifecycle.ensureLive("Maker").catch(() => {});
  await lifecycle.ensureLive("Nested").catch(() => {});
  assert.deepEqual(seen, [["Maker", "Main#2"], ["Nested", "Maker"]]);
  assert.equal(must(registry.get("Maker")).parentId, "Main#2");
});

test("after the owning root is unregistered its restored children are no longer revivable by another root", async () => {
  const { B, registry, lifecycle } = twoRoots();
  await ensurePersistedRoster(registry, B);
  const lateFactory: PersistedSubagentReviverFactory = async () => async () => fakeHandle({ dispose: async () => {} });
  const drop = registerRootReviver(B, "Main#3", lateFactory, () => 0, { registry, lifecycle });
  drop();
  await assert.rejects(() => lifecycle.ensureLive("Maker"), /no reviver registered/);
});

test("a revived child's reply to Main reaches its own root, and the factory copy never changes the registry parent", async () => {
  const { A, B, registry, bus, delivered } = twoRoots();
  const inbox: Record<string, string[]> = { Main: [], "Main#3": [] };
  for (const [id, file] of [["Main", A], ["Main#3", B]]) {
    registry.attachSession(id, fakeHandle({ deliverIrcMessage: async (m: { from: string }) => { must(inbox[id]).push(m.from); return "injected"; }, dispose: async () => {} }), file);
  }
  await ensurePersistedRoster(registry, A);
  await ensurePersistedRoster(registry, B);
  assert.equal((await bus.send({ from: "Main#3", to: "Maker", body: "이어서" })).outcome, "revived");
  assert.equal(must(registry.get("Maker")).parentId, "Main#3");
  assert.equal(must(registry.get("Maker")).status, "idle");
  // 부활한 Maker가 약속된 이름 `Main`으로 결과를 보내면 자기 root의 Main#3이 받는다.
  assert.equal((await bus.send({ from: "Maker", to: "Main", body: "결과" })).outcome, "injected");
  assert.deepEqual(inbox, { Main: [], "Main#3": ["Maker"] });
  // 다른 root의 child는 같은 이름으로 보내도 자기 Main으로만 간다.
  assert.equal((await bus.send({ from: "Main", to: "ChildA", body: "이어서" })).outcome, "revived");
  assert.equal((await bus.send({ from: "ChildA", to: "Main", body: "결과" })).outcome, "injected");
  assert.deepEqual(inbox, { Main: ["ChildA"], "Main#3": ["Maker"] });
  assert.deepEqual(delivered.map(([id]) => id), ["Maker", "ChildA"]);
});

test("a child cut by an update drain is revivable again in the server that kept running, and a still-running child is left alone", async () => {
  const { B, registry, lifecycle, bus, delivered } = twoRoots();
  // 발주 때 roster를 훑은 뒤에 child가 태어난다. 그 훑기는 이 child들을 본 적이 없다.
  await ensurePersistedRoster(registry, B);
  const spawn = (id: string) => {
    writeTranscript(childOf(B, `${id}.jsonl`));
    return registry.register({ id, displayName: id, kind: "sub", parentId: "Main#3", session: fakeHandle({ dispose: async () => {} }), sessionFile: childOf(B, `${id}.jsonl`), status: "running" });
  };
  const cut = spawn("Cut");
  const busy = spawn("Busy");
  // drain: core는 종료 사유로 끊은 child를 tombstone 없이 registry에서 내린다. 프로세스는 그대로다.
  await lifecycle.release("Cut", cut);
  assert.equal(registry.get("Cut"), undefined);

  await restoreReleasedChildren(B, registry);

  // Main이 실패 통지대로 보내는 `write agent://Cut`은 core의 roster 확인을 거쳐 bus로 간다.
  await ensurePersistedRoster(registry, B);
  const sent = await bus.send({ from: "Main#3", to: "Cut", body: "이어서" });
  assert.equal(sent.outcome, "revived", sent.error);
  assert.deepEqual(delivered, [["Cut", "Main#3"]]);
  assert.equal(registry.get("Busy"), busy);
  assert.equal(busy.status, "running");
});
