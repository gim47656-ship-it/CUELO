import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { createPreflightCheck, opinionText, STRUCTURE_SYSTEM } from "../../extensions/lib/preflight-check";
import { CrossReviewRefusal, ledgerPath, runPrecheck, snapshotRoot, spawnExec } from "../../extensions/lib/cross-review";
import { createRoutingLedger, readCrossReviewRecords } from "../../extensions/lib/routing-ledger";

const ASYNC_TIMEOUT_MS = 120_000;

export default function argonPreflight(pi: ExtensionAPI): void {
  const z = pi.zod;
  const state = createPreflightCheck(pi);
  const { ask, note } = state;

  pi.registerTool({
    name: "lab_preflight",
    label: "사전 점검",
    loadMode: "discoverable",
    description: "Main-only check by one model from the opposite-family preflight slot. Without files: optional advice on a plan for high-risk or large cross-boundary design changes, never approval or a review gate. With files: the structural pre-check (round 0) a first high-risk cross_review requires, asking only whether the design of those code files is sound (resource ownership, races, wrong-target effects, failure paths); it runs once per review work unit and is recorded. Content goes to that provider: no secrets.",
    parameters: z.object({
      plan: z.string().describe("Full plan/brief, or for a structural pre-check the design of the code"),
      question: z.string().optional().describe("Specific question (optional)"),
      files: z.array(z.string()).optional().describe("Structural pre-check: cwd-relative code files of the coming high-risk review (all of them, in one call)"),
    }),
    async execute(_callId, params, signal, _onUpdate, ctx) {
      const { plan, question, files } = params as { plan: string; question?: string; files?: string[] };
      if (!state.main) throw new Error("사전 점검은 Main 세션에서만 쓴다.");
      const mySession = state.session;
      const myGen = state.gen;
      const live = () => mySession === state.session && myGen === state.gen;
      const abort = new AbortController();
      state.inflight.add(abort);
      const askOnce = (extra: string, system?: string) => ask(ctx, `# 계획\n${plan}`, extra, ASYNC_TIMEOUT_MS, {
        signal: signal ? AbortSignal.any([signal, abort.signal]) : abort.signal, live, system,
      });
      try {
        if (files !== undefined) {
          const path = ledgerPath();
          const ledger = createRoutingLedger(path);
          let result: Awaited<ReturnType<typeof runPrecheck>>;
          try {
            result = await runPrecheck(files, {
              cwd: ctx.cwd, sessionId: ctx.sessionManager.getSessionId(), exec: spawnExec(signal),
              readAll: () => readCrossReviewRecords(path), append: (record) => ledger.append(record),
              snapshotRoot: snapshotRoot(), reviewLedgerPath: path,
            }, async (code) => {
              const advice = await askOnce(`${question ? `# 특히 묻는 것\n${question}\n\n` : ""}${code}`, STRUCTURE_SYSTEM);
              return advice.ok ? { ok: true, text: advice.opinion.text, model: advice.opinion.model } : { ok: false, why: advice.why };
            });
          } catch (error) {
            if (error instanceof CrossReviewRefusal) return { content: [{ type: "text", text: `[refused by lab_preflight] Not executed.\n${error.message}` }] };
            throw error;
          }
          const { record, answer, omitted } = result;
          const head = `구조 사전 점검 ${record.precheckId} (${record.files.map(({ path: file }) => file).join(", ")})${omitted.length ? `\n일부 생략: ${omitted.join(", ")}` : ""}`;
          if (!answer.ok) {
            note(ctx, `구조 사전 점검 실패: ${answer.why}`);
            return { content: [{ type: "text", text: `${head}\n점검 호출이 실패했다(${answer.why}). 이 작업 단위의 0회차는 쓴 것으로 기록됐고, 첫 검토 기록에 구조 의견 없음으로 남는다.` }] };
          }
          note(ctx, `구조 사전 점검:\n${answer.model}\n${answer.text}`);
          return { content: [{ type: "text", text: `${head}\n${answer.model}\n${answer.text}\n\n사전 점검 의견은 결함 후보다. 현재 코드·호출자·수용 조건으로 확인된 구조 결함만 최소 수정한 뒤 cross_review review를 부른다. 확인된 결함이 없으면 바로 부른다.` }] };
        }
        const advice = await askOnce(question ? `# 특히 묻는 것\n${question}` : "");
        if (!live()) throw new Error("사전 점검 실패: 사용자 지시나 세션이 바뀌어 이전 답을 버렸다.");
        note(ctx, advice.ok ? `직접 점검:\n${opinionText(advice.opinion)}` : `직접 점검 실패: ${advice.why}`);
        if (!advice.ok) throw new Error(`사전 점검 실패: ${advice.why}`);
        return { content: [{ type: "text", text: `사전 점검 조언 — 참고 의견:\n\n${opinionText(advice.opinion)}` }] };
      } finally {
        state.inflight.delete(abort);
      }
    },
  });
}
