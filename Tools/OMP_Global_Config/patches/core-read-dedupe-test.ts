// 재읽기 참조화(2026-11-29, 믹스독 비교 ③) 회귀. 실제 ReadTool 출력, 실제 SessionManager 브랜치, 실제 pruner·compaction 으로
// extensions/read-dedupe.ts 와 apply-core-patch.mjs 의 pruning.ts 항목을 함께 본다. 실행:
//   OMP_CORE_PATCH_TARGET=<patched-core copy> bun run patches/core-read-dedupe-test.ts
// [참조] 바뀌지 않은 파일의 같은 경로 재읽기는 hashline 머리줄 + 짧은 참조가 된다.
// [본문] 내용이 바뀌거나 앞 범위에 포함되지 않거나 compaction 뒤면, 오류면, 코어 반복 안내가 붙으면 본문 그대로다.
// [고아 없음] supersede·나이 prune·shake·compaction 어느 것이 대상을 지워도, 보내는 context 에서 참조가 대상보다 오래 남지 않는다.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import readDedupe, { MIN_DEDUPE_CHARS } from "../agent/extensions/read-dedupe";

const core = process.env.OMP_CORE_PATCH_TARGET;
if (!core) throw new Error("OMP_CORE_PATCH_TARGET required (scratch core only)");
const { Settings } = await import(`${core}/src/config/settings.ts`);
const { ReadTool } = await import(`${core}/src/tools/read.ts`);
const { postProcessToolResult } = await import(`${core}/src/tools/output-meta.ts`);
const { SessionManager } = await import(`${core}/src/session/session-manager.ts`);
const { isCompleteReadResult } = await import(`${core}/src/tools/read-supersede.ts`);
const { pruneSupersededToolResults, pruneToolOutputs, readToolSupersedeKey } = await import(`${core}/../pi-agent-core/src/compaction/pruning.ts`);
const { applyShakeRegion } = await import(`${core}/../pi-agent-core/src/compaction/shake.ts`);

type Text = { type: "text"; text: string };
type Msg = { role: string; toolCallId?: string; prunedAt?: number; content: Text[]; details?: { readReference?: string; readReferenceBody?: string } };
type Entry = { id: string; type: string; message?: Msg };
type Handler = (event: Record<string, unknown>, ctx: unknown) => unknown;

const dir = mkdtempSync(join(tmpdir(), "omp-read-dedupe-"));
try {
	const settings = Settings.isolated({ "edit.mode": "hashline" });
	const session = new Proxy({ cwd: dir, hasUI: false, settings } as Record<string, unknown>, {
		get: (target, key) => (key in target ? target[key as string] : undefined),
	});
	const tool = new ReadTool(session as never);
	const toolContext = { sessionManager: { saveArtifact: async () => "1" }, settings } as never;
	const realRead = async (path: string) => {
		const result = await postProcessToolResult(await tool.execute("call", { path }, undefined, undefined, toolContext), "read", toolContext);
		return { content: result.content as Text[], details: result.details };
	};
	const handlers: Record<string, Handler> = {};
	readDedupe({ on: (name: string, fn: Handler) => { handlers[name] = fn; } } as never);

	let seq = 0;
	let clock = 1_000;
	const fresh = () => SessionManager.inMemory(dir);
	/** One read through the extension, persisted like the agent loop does (call, then possibly replaced result). */
	const read = async (sm: ReturnType<typeof fresh>, path: string, isError = false) => {
		const id = `call-${++seq}`;
		sm.appendMessage({ role: "assistant", content: [{ type: "toolCall", id, name: "read", arguments: { path } }], timestamp: clock++ } as never);
		const raw = await realRead(path);
		const ctx = { agent: { kind: "main", id: "Main" }, sessionManager: sm };
		const replaced = handlers.tool_result!({ type: "tool_result", toolName: "read", toolCallId: id, input: { path }, content: raw.content, details: raw.details, isError }, ctx) as
			| { content: Text[]; details: unknown }
			| undefined;
		const content = replaced?.content ?? raw.content;
		const details = (replaced?.details ?? raw.details) as Msg["details"];
		sm.appendMessage({ role: "toolResult", toolCallId: id, toolName: "read", content, details, isError, timestamp: clock++ } as never);
		return { id, raw: raw.content.map(block => block.text).join("\n"), text: content.map(block => block.text).join("\n"), details: details ?? {} };
	};
	const entryOf = (sm: ReturnType<typeof fresh>, id: string) =>
		(sm.getBranch() as Entry[]).find(entry => entry.type === "message" && entry.message?.toolCallId === id)!;
	const tokenizer = { countMessage: (message: unknown) => Math.ceil(JSON.stringify(message).length / 4) };
	const superseding = { supersedeKey: readToolSupersedeKey, supersedeComplete: isCompleteReadResult, protectedTools: [], idleFlushMs: 0 };
	/** The outgoing context after the extension's context hook, and the orphan invariant on it. */
	const outgoing = (sm: ReturnType<typeof fresh>) => {
		const messages = sm.buildSessionContext().messages as Msg[];
		const changed = handlers.context!({ type: "context", messages }, {}) as { messages: Msg[] } | undefined;
		const sent = changed?.messages ?? messages;
		const byId = new Map(sent.filter(m => m.role === "toolResult").map(m => [m.toolCallId, m]));
		for (const message of sent) {
			const target = message.details?.readReference;
			if (message.role !== "toolResult" || target === undefined || message.prunedAt !== undefined) continue;
			const live = byId.get(target);
			const shown = message.content.map(block => block.text).join("\n") === message.details?.readReferenceBody;
			assert.ok((live && live.prunedAt === undefined) || shown, `reference ${message.toolCallId} outlives its target ${target}`);
		}
		return sent;
	};
	const bodyText = (n: number) => Array.from({ length: 60 }, (_, i) => `export const value${i} = ${i + n}; // ${"pad ".repeat(4)}`).join("\n") + "\n";
	const pair = async (name: string) => {
		writeFileSync(join(dir, name), bodyText(0));
		const sm = fresh();
		const first = await read(sm, name);
		const second = await read(sm, name);
		assert.equal(second.details.readReference, first.id, `${name}: second read is a reference`);
		return { sm, first, second };
	};

	console.log("[1] 실제 ReadTool 재읽기 출력은 바이트 그대로이고, 두 번째 읽기는 머리줄 + 참조다");
	const { sm: a, first, second } = await pair("a.ts");
	assert.ok(first.raw.length >= MIN_DEDUPE_CHARS && first.text === first.raw);
	assert.equal(second.raw, first.raw, "real tool output repeats byte for byte");
	const header = first.raw.split("\n", 1)[0]!;
	assert.match(header, /^\[a\.ts#[0-9A-Z]{4}\]$/);
	assert.equal(second.text, `${header}\nUnchanged since your last read of a.ts; that result above is current.`);
	assert.equal(second.details.readReferenceBody, first.raw);
	outgoing(a);
	console.log("  PASS");

	console.log("[2] 참조는 앞 본문을 supersede 하지 않는다(pruning.ts 패치)");
	assert.equal(pruneSupersededToolResults(a.getBranch(), tokenizer, superseding).prunedCount, 0);
	console.log("  PASS");

	console.log("[3] 포함 범위는 앞 본문을 참조하고, 변경 후 새 본문은 앞 본문과 참조를 함께 supersede 한다");
	const ranged = await read(a, "a.ts:1-30");
	assert.equal(ranged.details.readReference, first.id);
	assert.equal(ranged.details.readReferenceBody, ranged.raw);
	assert.ok(ranged.text.length < ranged.raw.length);
	assert.equal(outgoing(a).find(m => m.toolCallId === ranged.id)!.content[0]!.text, ranged.text);
	assert.equal(pruneSupersededToolResults(a.getBranch(), tokenizer, superseding).prunedCount, 0);
	writeFileSync(join(dir, "a.ts"), bodyText(100));
	const changed = await read(a, "a.ts");
	assert.equal(changed.text, changed.raw);
	pruneSupersededToolResults(a.getBranch(), tokenizer, superseding);
	assert.notEqual(entryOf(a, first.id).message!.prunedAt, undefined, "first body superseded");
	assert.notEqual(entryOf(a, second.id).message!.prunedAt, undefined, "its reference superseded with it");
	assert.equal(entryOf(a, changed.id).message!.prunedAt, undefined);
	outgoing(a);
	console.log("  PASS");

	console.log("[4] 되돌린 파일은 마지막 읽기(바뀐 판)와 달라 본문이다");
	writeFileSync(join(dir, "a.ts"), bodyText(0));
	const restored = await read(a, "a.ts");
	assert.equal(restored.text, restored.raw);
	console.log("  PASS");

	console.log("[5] 오류 결과는 참조로 바꾸지 않고, 코어 반복 안내가 붙은 세 번째 동일 읽기도 본문이다");
	writeFileSync(join(dir, "b.ts"), bodyText(0));
	const b = fresh();
	await read(b, "b.ts");
	const failed = await read(b, "b.ts", true);
	assert.equal(failed.text, failed.raw);
	const third = await read(b, "b.ts");
	assert.match(third.raw, /\n\n\[You have received this identical output 3 times\./, "fixture reaches the core repeat hint");
	assert.equal(third.text, third.raw);
	console.log("  PASS");

	console.log("[6] compaction 뒤 읽기는 본문이고, compaction 이 대상만 요약하면 참조가 본문으로 돌아간다");
	writeFileSync(join(dir, "c.ts"), bodyText(0));
	const c = fresh();
	await read(c, "c.ts");
	c.appendCompaction("summary", undefined, c.getLeafId()!, 1000);
	const afterCompaction = await read(c, "c.ts");
	assert.equal(afterCompaction.text, afterCompaction.raw);
	const { sm: d, second: dRef } = await pair("d.ts");
	d.appendCompaction("summary", undefined, entryOf(d, dRef.id).id, 1000);
	const dSent = outgoing(d);
	assert.equal(dSent.find(m => m.toolCallId === dRef.id)!.content[0]!.text, dRef.details.readReferenceBody);
	console.log("  PASS");

	console.log("[7] 나이 prune(pruneToolOutputs)이 대상만 지우면 참조가 본문으로 돌아간다");
	const { sm: e, first: eBody, second: eRef } = await pair("e.ts");
	const filler = await read(e, "a.ts:1-60");
	// Walking newest first, the filler and the reference stay inside the window; the older body falls just outside it.
	const protect = tokenizer.countMessage(entryOf(e, filler.id).message) + tokenizer.countMessage(entryOf(e, eRef.id).message);
	pruneToolOutputs(e.getBranch(), tokenizer, { protectTokens: protect, minimumSavings: 0, protectedTools: [], pruneUseless: false });
	assert.notEqual(entryOf(e, eBody.id).message!.prunedAt, undefined, "age prune reached the target body");
	assert.equal(entryOf(e, eRef.id).message!.prunedAt, undefined, "the reference itself survived");
	assert.equal(outgoing(e).find(m => m.toolCallId === eRef.id)!.content[0]!.text, eRef.details.readReferenceBody);
	console.log("  PASS");

	console.log("[8] shake(applyShakeRegion)가 대상을 지우면 참조가 본문으로 돌아가고, 다음 읽기는 본문이다");
	const { sm: f, first: fBody, second: fRef } = await pair("f.ts");
	applyShakeRegion({ kind: "toolResult", entry: entryOf(f, fBody.id) } as never, "[shaken]", 1);
	assert.equal(outgoing(f).find(m => m.toolCallId === fRef.id)!.content[0]!.text, fRef.details.readReferenceBody);
	writeFileSync(join(dir, "f2.ts"), bodyText(0));
	const g = fresh();
	const gBody = await read(g, "f2.ts");
	applyShakeRegion({ kind: "toolResult", entry: entryOf(g, gBody.id) } as never, "[shaken]", 1);
	const gNext = await read(g, "f2.ts");
	assert.equal(gNext.text, gNext.raw, "a pruned body is never a reference target");
	console.log("  PASS");
} finally {
	rmSync(dir, { recursive: true, force: true });
}
console.log("ALL PASS");
