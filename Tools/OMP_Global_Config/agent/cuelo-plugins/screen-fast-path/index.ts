import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls/local-protocol";
import { appendFileSync, existsSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { allowingFailure, asksCoordinates, blockReason, displayProblem, imageQuestion, SYSTEM_BLOCK, type FindFailure } from "./policy";
import { ensureReady, realSetupDeps, type Ready } from "./setup";
import { ScreenWorker } from "./worker";
import { Automation, screenRequest } from "./automation";
import { authoredMessages } from "./cell";
import { superModeTask } from "../../extensions/lib/super-mode";

const MAX_LINES = 150;
export const EVENTS_FILE = "cuelo-screen-fast-path-events.jsonl";
const GUIDE_TYPE = "screen-fast-path-guide";
const COMPUTER_CALL = /\bcomputer\s*(?:\.|\[)/;
const IMAGE_READ = /\.(?:png|jpe?g|gif|webp|bmp|tiff?|avif)(?:$|\?)/i;

/** A saved picture that may show more of another PC's screen than the target window. */
function mayBeCapture(address: string, ctx: ExtensionContext, automation: Automation): boolean {
  const name = address.trim().replace(/\?[\s\S]*$/, "").replace(/^~(?=\/)/, homedir());
  if (!automation.mayShowRemote() || /^https?:/i.test(name)) return false;
  // Where the picture really is: a link inside the project may lead out of it.
  const real = (path: string) => existsSync(path) ? realpathSync(path) : path;
  let savedAt: number | undefined;
  try {
    const file = real(name.startsWith("local://") ? resolveLocalUrlToPath(name, ctx.sessionManager) : resolve(ctx.cwd, name));
    // The project's own pictures, and the computer tool's window shots: its whole-screen calls are refused.
    if (!name.includes("://") && !/^\.\.(?:\/|$)/.test(relative(real(ctx.cwd), file))) return false;
    if (dirname(file) === tmpdir() && /^omp-computer-\w+\.png$/.test(basename(file))) return false;
    savedAt = statSync(file).ctimeMs;
  } catch {
    // Its age stays unknown.
  }
  return automation.mayShowRemote(savedAt);
}

// 두 훅 모두 활성 브랜치에서 같은 안내를 찾는다. 압축이나 /clear 뒤에 안내가 없으면 다음 화면 작업에서 다시 넣는다.
function hasGuide(manager: ExtensionContext["sessionManager"]): boolean {
  for (let entry = manager.getLeafEntry(); entry; entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined) {
    if (entry.type === "compaction" || entry.type === "reset_boundary") return false;
    if (entry.type === "custom_message" && entry.customType === GUIDE_TYPE && entry.content === SYSTEM_BLOCK) return true;
    if (entry.type !== "message") continue;
    const { message } = entry;
    if (message.role === "developer" && Array.isArray(message.content)
      && message.content.some((part) => part.type === "text" && part.text.includes(SYSTEM_BLOCK))) return true;
  }
  return false;
}

type Log = (record: Record<string, unknown>) => void;

const defaultLog: Log = (record) => {
  try {
    // 설치된 플러그인 폴더(cuelo-plugins/<id>)에서 두 단계 위가 에이전트 폴더다. 정식 폴더는 프로필 동기화가 덮는다.
    appendFileSync(join(import.meta.dir, "..", "..", EVENTS_FILE), `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`);
  } catch {
    // 기록 실패는 동작을 막지 않는다.
  }
};

export interface ScreenFastPathOptions {
  env?: Record<string, string | undefined>;
  platform?: string;
  /** OCR 실행 환경 준비. 기본은 ~/.omp 아래 실제 설치·다운로드다. */
  prepare?: (signal?: AbortSignal) => Promise<Ready>;
  find?: ScreenWorker["run"];
  log?: Log;
}

export function createScreenFastPath(options: ScreenFastPathOptions = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const log = options.log ?? defaultLog;

  return function screenFastPath(pi: ExtensionAPI): void {
    const z = pi.zod;
    const worker = new ScreenWorker(env);
    const runFind = options.find ?? worker.run.bind(worker);
    const text = z.string().trim().min(1);
    const roi = z.object({
      x: z.number().int().nonnegative(), y: z.number().int().nonnegative(),
      width: z.number().int().positive(), height: z.number().int().positive(),
    }).strict();
    const action = {
      find: text.optional(), click: text.optional(),
      findTemplate: text.optional(), clickTemplate: text.optional(),
      threshold: z.number().min(0.5).max(0.99).optional(),
      nth: z.number().int().positive().optional(), roi: roi.optional(),
    };
    const step = z.object({
      ...action, verify: text.optional(), waitMs: z.number().int().min(1).max(30_000).optional(),
      verifyTemplate: text.optional(), waitChange: z.boolean().optional(),
      timeoutMs: z.number().int().min(1).max(30_000).optional(),
      type: z.string().regex(/^[a-z0-9 ]{1,64}$/).optional(),
    }).strict();
    const parameters = z.object({
      window: z.string().min(1).optional(), png: z.string().min(1).optional(),
      xid: z.number().int().positive().optional(), pid: z.number().int().positive().optional(),
      summary: z.boolean().optional(),
      ...action, steps: z.array(step).min(1).max(16).optional(),
    }).strict();
    let closed = false;
    pi.on("session_shutdown", () => { closed = true; worker.close(); });
    pi.on("session_start", () => { closed = false; automation = new Automation("", log); });
    const failures = new Map<string, FindFailure[]>();
    let automation = new Automation("", log);
    let prompted = false;
    let previous = automation.summary();
    let preparing: Promise<Ready> | undefined;
    const sessionOf = (ctx: ExtensionContext | undefined) => ctx?.sessionManager?.getSessionId?.() ?? "";
    const recordFailure = (ctx: ExtensionContext | undefined, failure: FindFailure) => {
      const session = sessionOf(ctx);
      failures.set(session, [...(failures.get(session) ?? []), failure]);
    };

    pi.on("before_agent_start", (event, ctx) => {
      if (event.reason !== "prompt") return;
      // The super mode header itself mentions screens; only the user's own text picks the route.
      const prompt = superModeTask(event.prompt);
      prompted = true;
      if (automation.active) previous = automation.summary();
      automation = new Automation(prompt, log, automation);
      failures.clear();
      if (!screenRequest(prompt) || hasGuide(ctx.sessionManager)) return;
      return { message: { customType: GUIDE_TYPE, content: SYSTEM_BLOCK, display: false, attribution: "agent" } };
    });

    // The same rewrite on every request, so the cached prefix stays put.
    pi.on("context", (event) => {
      const messages = authoredMessages(event.messages);
      return messages ? { messages } : undefined;
    });

    pi.on("tool_result", (event, ctx) => {
      const { toolName, input } = event;
      const outcome = automation.result(event.toolCallId, event.isError,
        () => event.content?.map(c => c.type === "text" ? c.text : "").join("\n") ?? "", event.details);
      if (outcome) return outcome;
      const screenWork = toolName === "lab_screen_find"
        || (toolName === "read" && typeof input.path === "string" && IMAGE_READ.test(input.path.trim()))
        || (toolName === "eval" && typeof input.code === "string" && COMPUTER_CALL.test(input.code));
      if (!screenWork || hasGuide(ctx.sessionManager)) return;
      return { additionalContext: SYSTEM_BLOCK };
    });

    pi.on("tool_call", (event, ctx) => {
      if (event.toolName !== "read") return automation.call({ ...event, input: { ...event.input } });
      const input: unknown = event.input;
      if (typeof event.input.path === "string" && IMAGE_READ.test(event.input.path.trim()) && mayBeCapture(event.input.path, ctx, automation)) {
        log({ event: "blocked" });
        return { block: true, reason: "This picture was saved outside the project during remote work, so it may show more than the target window. Use win.screenshot() on that one window (computer.window({app:'anydesk'})), or lab_screen_find." };
      }
      const question = imageQuestion(input && typeof input === "object" && "path" in input ? input.path : undefined);
      if (!question || !asksCoordinates(question.question)) return;
      const allowed = !automation.remote && !automation.frozen && allowingFailure(failures.get(sessionOf(ctx)) ?? [], question);
      if (allowed) {
        log({ event: "allowed" });
        return { additionalContext: "screen-fast-path: 같은 대상의 탐색 실패 후 좌표 질문을 허용했다." };
      }
      log({ event: "blocked" });
      return { block: true, reason: blockReason(question) };
    });

    pi.registerTool({
      name: "lab_screen_find",
      label: "Screen find (local OCR / icons)",
      loadMode: "discoverable",
      description:
        "Linux X11 local OCR and templates. Live actions: supply window title regex + numeric xid and pid from computer.windows(); steps end in verify or verifyTemplate. After an input step, find/verify steps keep looking up to 5s for the repaint (timeoutMs overrides); put a verify before a click on something the input opens. find is one plain substring, not a regex; omit find to list all text in the window at once. roi window pixels; nth 1-based. type requires verify + step roi and next verification. No secrets. png read-only. summary:true returns automation counts.",
      parameters,
      async execute(callId, rawParams, signal, _onUpdate, ctx) {
        const reply = (text: string) => ({ content: [{ type: "text" as const, text }] });
        const parsed = parameters.safeParse(rawParams);
        if (!parsed.success) return reply(`lab_screen_find: ${parsed.error.message}`);
        const params = parsed.data;
        if (params.summary) return reply(JSON.stringify(automation.active ? automation.summary() : previous));
        if (params.png && (params.xid || params.pid)) return reply("png cannot bind a live window");
        const template = params.findTemplate ?? params.clickTemplate;
        if (params.steps && (params.find || params.click || params.nth || params.png || template || params.threshold)) {
          return reply("lab_screen_find: steps accepts only window and roi at the top level");
        }
        if ((params.threshold && !template) || (template && (params.find || params.click ||
            (params.findTemplate && params.clickTemplate) || (params.nth && !params.clickTemplate)))) {
          return reply("lab_screen_find: one template action; threshold requires template; nth requires click");
        }
        for (const item of params.steps ?? []) {
          if ((item.timeoutMs && !item.verify && !item.verifyTemplate && !item.waitChange) ||
              (item.type && (!item.verify || !params.window || !item.roi))) {
            return reply("lab_screen_find: timeoutMs needs verification or waitChange; type needs window, verify and step roi");
          }
          const templates = [item.findTemplate, item.verifyTemplate, item.clickTemplate];
          if ([item.find, item.verify, item.click, item.waitMs, item.waitChange, ...templates].filter(Boolean).length !== 1 ||
              item.waitChange === false || (item.nth && !item.click && !item.clickTemplate) ||
              (item.waitMs && item.roi) || (item.threshold && !templates.some(Boolean))) {
            return reply("lab_screen_find: one action per step; nth requires click; threshold requires template");
          }
        }
        const localOnly = template || params.steps?.some(s => s.findTemplate || s.clickTemplate || s.verifyTemplate || s.waitChange);
        const target: FindFailure = {
          ...(params.window ? { window: params.window } : {}),
          ...(params.click ?? params.find ? { find: params.click ?? params.find } : {}),
          ...(params.png ? { png: params.png } : {}),
          ...(localOnly ? { localOnly: true } : {}),
        };
        if (platform !== "linux") {
          recordFailure(ctx, { ...target, environment: true });
          return reply(`lab_screen_find: 이 PC(${platform})는 지원하지 않는다. 화면 캡처, XTEST 클릭, OCR 실행 환경 준비가 모두 Linux 기준이다.`);
        }
        if (params.png && (params.click || params.clickTemplate)) return reply("lab_screen_find: png 좌표는 이미지 픽셀이라 click과 함께 쓸 수 없다. 화면에서 누르려면 window를 준다.");
        if (params.png && params.roi) return reply("lab_screen_find: roi requires live capture");
        if (signal?.aborted || closed) return reply("lab_screen_find: cancelled");
        const job = automation;
        const routed = !params.png && (prompted || job.env || params.xid !== undefined || params.pid !== undefined);
        const denial = routed ? job.screen(callId, params) : undefined;
        if (denial) return reply(denial.reason);
        if (!params.png) {
          const problem = displayProblem(env);
          if (problem) {
            if (routed) job.setupMiss(callId);
            recordFailure(ctx, { ...target, environment: true });
            return reply(`lab_screen_find: ${problem}`);
          }
        }
        let ready: Ready;
        try {
          // 준비는 같은 프로세스의 호출이 함께 기다리므로 첫 호출자의 중단 신호에 묶지 않는다.
          preparing ??= (options.prepare ?? (() => ensureReady(realSetupDeps())))();
          ready = await preparing;
        } catch (error) {
          preparing = undefined;
          if (routed) job.setupMiss(callId);
          if (job === automation) recordFailure(ctx, { ...target, environment: true });
          log({ event: "setup-failed" });
          return reply(`lab_screen_find: OCR 실행 환경 준비에 실패했다. ${error instanceof Error ? error.message : String(error)}`);
        }
        if (signal?.aborted || closed || job !== automation) {
          if (routed) job.screenResult(callId, params, { code: 5, stderr: "cancelled" });
          return reply("lab_screen_find: cancelled");
        }
        const started = performance.now();
        let run;
        try {
          run = await runFind(ready, params, signal);
        } catch (error) {
          if (routed) job.screenResult(callId, params, { code: -1, stderr: String(error) });
          throw error;
        }
        if (routed) job.screenResult(callId, params, run);
        const seconds = ((performance.now() - started) / 1000).toFixed(3);
        const prepared = ready.steps.length ? `\n(처음 사용 준비: ${ready.steps.join(", ")})` : "";
        ready.steps = [];
        const lines = run.stdout.trim().split("\n").filter(Boolean);
        const shown: string[] = [];
        let remaining = MAX_LINES;
        for (const line of lines) {
          if (line.startsWith("step ")) remaining = MAX_LINES;
          if (/^(?:step \d+:|clicked )/.test(line) || remaining-- > 0) shown.push(line);
        }
        const more = lines.length > shown.length ? `\n… ${lines.length - shown.length}개 더 있음. find로 좁힌다.` : "";
        if (run.code !== 0) {
          if (run.code === 5 || signal?.aborted || closed) {
            return reply([`lab_screen_find: stopped (${seconds}s). ${run.stderr.trim().slice(-400)}`,
              ...shown].join("\n") + more + prepared);
          }
          const failed = run.failedStep === undefined ? undefined : params.steps?.[run.failedStep];
          if (failed) target.find = failed.click ?? failed.find ?? failed.verify;
          const icon = failed?.clickTemplate ?? failed?.findTemplate ?? failed?.verifyTemplate ?? template;
          if (icon) target.template = icon;
          if (!job.frozen && !job.remote && job === automation) recordFailure(ctx, target);
          const why = run.code === 3 ? "결과 없음" : "실패";
          const narrowed = Boolean(target.window || target.find || target.png);
          return reply([
            `lab_screen_find: ${why} (${seconds}s). ${run.stderr.trim().slice(-400)}`,
            ...shown,
            job.frozen ? "입력을 반복하지 않는다. 결과가 불확실하면 같은 대상만 다시 확인한다." :
            job.remote ? "find는 정규식이 아닌 부분 문자열이다. find를 빼면 창의 글자 전체를 한 번에 본다. 그래도 없으면 그 창만 win.screenshot()으로 본다." :
            localOnly ? "로컬 이미지와 검색 영역을 확인한다." : narrowed
              ? "이 대상의 좌표는 이제 `read <이미지>?q=` 질문으로도 물을 수 있다."
              : "대상을 좁히지 않은 실패라 좌표 질문은 열리지 않는다. window나 find로 대상을 정해 다시 찾는다.",
          ].join("\n") + more + prepared);
        }
        const privacy = params.steps || params.find || params.click || template ? "" : "\n(화면의 모든 글자가 담길 수 있다. 다음에는 find나 click으로 좁힌다.)";
        const boxes = lines.filter((line) => /^-?\d+ -?\d+ /.test(line)).length;
        return reply(`lab_screen_find: ${boxes}개 (${seconds}s, x y score text)\n${shown.join("\n")}${more}${privacy}${prepared}`);
      },
    });
  };
}

export default createScreenFastPath();
