import { randomUUID } from "node:crypto";

const REMOTE = /any\s*desk|[애에]니\s*데스크|원격(?!\s*(?:저장소|브랜치|리포지토리|git))|remote\s+(?:desktop|server|screen|pc|computer|machine|host)|\b(?:x?free|tiger|tight|real|ultra|x)?(?:rdp|vnc)(?:viewer)?\b|remmina|rustdesk|teamviewer/i;
const VM = /win\s*boat|윈\s*보트/i;
const SHARED = /공유(?:된|한|해\s*둔)?\s*(?:브라우저\s*)?탭|shared\s*(?:user\s*)?tab/i;
const WEB = /브라우저|엣지|에지창|크롬|웹\s*(?:페이지|사이트|자동화)|ego[_ -]?(?:lite|browser)|\b(?:chrome|browser|website|firefox|chromium)\b|\b(?:microsoft|open|launch|in|using|close)\s+edge\b(?![- ](?:cases?|functions?|to-edge)\b)|\bedge\s+(?:window|tab|browser)\b/i;
const PIXEL = /픽셀|캔버스|pixel.only|lab_screen_find/i;
const LOCAL = /리눅스\s*(?:앱|프로그램)|linux (?:app|desktop)|AT-SPI/i;
const SCREEN_REQUEST = /컴퓨터\s*유[즈스]|computer[ _-]?use|\bscreen(?:shot)?\b|click (?:the|on)|press the .*? button|화면|스크린샷|윈도우\s*창|클릭해|눌러\s*줘/i;
const VISUAL = /(?:스크린샷|스샷)\s*(?:을\s*)?(?:찍|캡[처쳐]|보여)|화면\s*(?:캡[처쳐]|디자인|배치)|take a screenshot/i;
const FRAME = /제목\s*표시줄|타이틀\s*바|창\s*(?:테두리|버튼|왼쪽\s*위|좌측\s*상단)|\b(?:title\s*bar|window (?:controls|frame))\b/i;
const PAGE = /<chrome-tab\b|https?:\/\/|웹\s*사이트|페이지|탭\s*(?:내용|안)|\b(?:page|website|dom)\b/i;
const STOP = /UserIntervened|PermissionDenied|permission (?:denied|refused)|not authorized|refused by|intervention|access denied|focus or target changed|identity changed|권한 거부|사용자 개입/i;
const PIXELS = /(?:\.\s*|\[\s*['"])(?:screenshot|zoom|observe|frames|click|doubleClick|double_click|mouseDown|drag|scroll|move)(?:['"]\s*\])?\s*\(/i;
const INPUT = /(?:\.\s*|\[\s*['"])(?:click|doubleClick|press|paste|type|setValue|set_value|perform|focus|drag|scroll|select|raise_?|acquire|clipboard\s*\.\s*write)(?:['"]\s*\])?\s*\(/;
const BROWSER = /\b(?:web)?browser\s*(?:\.|\[)|\b(?:playwright|puppeteer|selenium)\b|\b(?:chromium(?:-browser)?|google-chrome(?:-stable)?|firefox(?:-esr)?|microsoft-edge(?:-stable)?|msedge|sensible-browser|xdg-open|gio\s+open|webbrowser)(?=[\s'",]|$)/i;
const NATIVE_INPUT = /\b(?:xdo|ydo|wdo)tool\b[^\n]*\b(?:key(?:up|down)?|type|click|mouse(?:up|down|move)|windowactivate)\b|\bpyautogui\b/i;
const VM_REF = /@[\w-]+:e\d+\b/g;
type Environment = "remote" | "pixel" | "linux" | "winboat" | "web" | "shared";
type Route = "ego-lite" | "AX" | "UIA" | "template" | "ocr" | "clipboard" | "general" | "bound";
type Status = "verified" | "observed" | "miss" | "uncertain" | "stopped";
type Log = (record: Record<string, unknown>) => void;
type Call = { toolName: string; toolCallId: string; input: Record<string, unknown> };
type Receipt = { route: Route; input: boolean; start: number; result?: string };
type Step = { type?: string; click?: string; clickTemplate?: string; verify?: string; verifyTemplate?: string; findTemplate?: string; waitChange?: boolean; waitMs?: number };
type Screen = Step & { window?: string; xid?: number; pid?: number; steps?: Step[] };

function environment(prompt: string): Environment | undefined {
  if (VM.test(prompt)) return "winboat";
  if (REMOTE.test(prompt)) return "remote";
  if (SHARED.test(prompt)) return "shared";
  if (PIXEL.test(prompt)) return "pixel";
  if (WEB.test(prompt)) return "web";
  if (LOCAL.test(prompt)) return "linux";
}

export function screenRequest(prompt: string) {
  return Boolean(environment(prompt) || SCREEN_REQUEST.test(prompt) || VISUAL.test(prompt));
}

function blocked(reason: string) { return { block: true as const, reason: `screen-fast-path: ${reason}` }; }
const LOCK = "Target locked. Keep the original app, viewer, profile and tab. Never substitute another browser.";
const FAST = "Use ego_browser for web, AX for Linux, vm-desktop.sh for WinBoat, lab_screen_find window+xid+pid and steps ending in verify for pixels. No direct coordinate input.";
const isId = (id: unknown): id is number => typeof id === "number" && Number.isSafeInteger(id) && id > 0;
const isInput = (step: Step) => !!(step.type || step.click || step.clickTemplate);
const isVerify = (step: Step) => !step.type && !!(step.verify || step.verifyTemplate);

// A single request owns one binding. No title, DOM selector, command, OCR text or error enters a receipt.
export class Automation {
  private readonly job = randomUUID();
  private readonly started = performance.now();
  private readonly counts: Partial<Record<Route, number>> = {};
  private readonly transitions: string[] = [];
  private pending?: Receipt & { id: string };
  private last?: Route;
  private status?: Status;
  private retries = 0;
  private misses = 0;
  private viewer?: string;
  private tab?: string;
  private profile?: string;
  private vmWindow?: string;
  private readonly anydesk: boolean;
  private readonly visual: boolean;
  private readonly page: boolean;
  private frameOnly = false;
  private readonly attached: boolean;
  private vmRefs = new Set<string>();
  env?: Environment;

  private selectEnvironment(text: string, windowTarget: boolean) {
    this.env = environment(text);
    if (this.env === "web" && this.visual && windowTarget && !this.page) {
      this.env = "linux";
      this.frameOnly = true;
    }
  }

  constructor(prompt: string, private log: Log) {
    const frame = FRAME.test(prompt);
    this.visual = VISUAL.test(prompt) || (frame && /캡[처쳐]|찍어|\b(?:capture|screenshot)\b/i.test(prompt));
    this.page = PAGE.test(prompt);
    this.selectEnvironment(prompt, frame);
    this.anydesk = /any\s*desk|[애에]니\s*데스크/i.test(prompt);
    this.attached = /<chrome-tab target=/.test(prompt);
  }

  get remote() { return this.env === "remote" || this.env === "winboat"; }
  get web() { return this.env === "web" || this.env === "shared"; }
  get frozen() { return this.status === "stopped" || this.status === "uncertain"; }
  get active() { return Boolean(this.pending || this.status); }

  summary() {
    return { event: "automation", job: this.job, environment: this.env ?? "unknown",
      target: this.tab ? "shared-tab" : this.web ? "task-space" : this.anydesk ? "anydesk" : this.env === "winboat" ? "vm-window" : "window",
      strategy: "auto", counts: { ...this.counts }, transitions: [...this.transitions], retries: this.retries,
      durationMs: Math.round(performance.now() - this.started), status: this.pending ? "running" : this.status ?? "pending",
      verification: this.status === "verified" && !this.pending ? "PASS" : "FAIL" };
  }

  private start(id: string, route: Route, input: boolean, result?: string) {
    if (this.pending) return blocked("Wait for the previous operation. Do not replay it.");
    if (this.status === "stopped" || (this.status === "uncertain" && input)) return blocked("Stopped or delivery uncertain. Never resend input; only reobserve after uncertain delivery.");
    if (this.status === "miss") this.retries++;
    if (this.last && this.last !== route) this.transitions.push(`${this.last}->${route}:${this.status ?? "pending"}`);
    this.pending = { id, route, input, start: performance.now(), result };
  }

  private finish(status: Status, routes?: Route[]) {
    const p = this.pending!;
    this.pending = undefined;
    for (const route of routes ?? [p.route]) this.counts[route] = (this.counts[route] ?? 0) + 1;
    this.last = p.route;
    if (this.status !== "uncertain" || status === "stopped") this.status = status;
    this.log({ ...this.summary(), route: p.route, elapsedMs: Math.round(performance.now() - p.start) });
    if (this.frozen) return { additionalContext: "Stop. Do not repeat input or switch targets. If delivery is uncertain reobserve only." };
    if (status === "miss") return { additionalContext: "No input confirmed sent. Recheck the same target using the next permitted route." };
  }

  private bind(xid: number, pid: number) {
    const key = `${xid}:${pid}`;
    if (this.viewer && this.viewer !== key) return blocked(LOCK);
    this.viewer = key;
  }

  screen(id: string, p: Screen) {
    if (this.web) return blocked(LOCK);
    if (this.frameOnly) return blocked(FAST);
    if ((this.env === "linux" || this.env === "winboat") && !this.viewer && this.status !== "miss") return blocked(FAST);
    if (this.env === "linux" && !this.counts.AX || this.env === "winboat" && !this.counts.UIA) return blocked(FAST);
    if (this.last === "AX" && this.status !== "miss") return blocked(FAST);
    if (!this.env && p.window && VM.test(p.window)) return blocked(FAST);
    const steps = p.steps ?? [p];
    const input = steps.some(isInput);
    if (!this.env && p.window && REMOTE.test(p.window)) this.env = "remote";
    if (this.env || input || p.xid || p.pid) {
      if (!p.window || !isId(p.xid) || !isId(p.pid) || (this.anydesk && !/^\^?anydesk\$?$/i.test(p.window))) return blocked("Use computer.windows() first. Supply the original window title, xid and pid.");
      const viewer = REMOTE.test(p.window) || VM.test(p.window);
      if (this.remote && !viewer || !viewer && (WEB.test(p.window) || /\bedge\b/i.test(p.window)) || this.env === "linux" && viewer) return blocked(LOCK);
      if (input && !isVerify(steps.at(-1)!)) return blocked("End input steps with verify or verifyTemplate on the same window.");
      const conflict = this.bind(p.xid, p.pid);
      if (conflict) return conflict;
      if (viewer && !this.remote) this.env = "remote";
      this.env ??= "pixel";
    }
    const route = steps.some(s => s.clickTemplate || s.findTemplate || s.verifyTemplate) ? "template" : "ocr";
    return this.start(id, route, input);
  }

  setupMiss(id: string) {
    if (this.pending?.id === id) this.finish("miss", []);
  }

  screenResult(id: string, p: Screen, run: { code: number; failedStep?: number; stderr: string }) {
    if (this.pending?.id !== id) return;
    const steps = p.steps ?? [p];
    const attempted = steps.slice(0, run.failedStep === undefined ? steps.length : run.failedStep + 1);
    const routes = attempted.filter(s => !s.waitMs && !s.waitChange).map((s): Route => s.findTemplate || s.verifyTemplate || s.clickTemplate ? "template" : "ocr");
    const lookup = run.code === 3 || run.code === 5 && /ambiguous: multiple matches|nth outside matches|verification timeout|change timeout|typing requires one exact guard/.test(run.stderr);
    if (STOP.test(run.stderr) || (run.code === 5 && !lookup)) return this.finish("stopped", routes);
    if (!run.code) return this.finish(isVerify(steps.at(-1)!) ? "verified" : "observed", routes);
    const failed = run.failedStep ?? (steps.length === 1 ? 0 : -1);
    const beforeDispatch = run.code === 3 || /ambiguous: multiple matches|nth outside matches|typing requires one exact guard/.test(run.stderr);
    const sent = attempted.some((s, i) => isInput(s) && !(beforeDispatch && i === failed));
    if (!sent && lookup && this.viewer) this.misses++;
    return this.finish(sent ? "uncertain" : "miss", routes);
  }

  call({ toolName, toolCallId: id, input }: Call) {
    const relay = this.attached && !this.remote && this.env !== "shared" && !this.profile;
    if (toolName === "browser" && this.env && !relay) return blocked(LOCK);
    if (toolName === "computer" && this.env) return blocked(FAST);
    if (toolName === "ego_browser") {
      if (this.env && !this.web) return blocked(LOCK);
      const intent = input.intent as { targetId?: string } | undefined;
      const profile = String(input.profile ?? "user");
      const tab = intent?.targetId;
      const list = /^\s*(?:console\.log\(\s*)?await listSharedUserTabs\(\)\s*\)?;?\s*$/.test(String(input.script));
      if (this.profile && profile !== this.profile || this.tab && this.tab !== tab || this.env === "shared" && !tab && !list || /useSharedUserTab/.test(String(input.script))) return blocked(LOCK + " Use intent.targetId for a shared tab.");
      const denied = this.start(id, "ego-lite", !list);
      if (denied) return denied;
      this.profile = profile;
      this.tab = tab;
      this.env = tab || list ? "shared" : "web";
      return;
    }
    if (toolName !== "eval" && toolName !== "bash") return;
    const code = String(toolName === "eval" ? input.code : input.command);
    if ((this.env || this.frozen) && NATIVE_INPUT.test(code)) return blocked(FAST);
    if (this.env && !relay && BROWSER.test(code)) return blocked(LOCK + " Use ego_browser only for web.");
    if (relay && toolName === "eval" && code.startsWith("// cuelo-ax ")) return blocked(LOCK);
    if (relay && !/\b(?:computer|desktop)\s*[.[]/.test(code)) return;
    if (toolName === "bash") {
      const vm = code.match(/vm-desktop\.sh["']?\s+([\w-]+)/);
      if (!vm) return;
      if (this.env && this.env !== "winboat") return blocked(LOCK);
      this.env = "winboat";
      const handles = Array.from(code.matchAll(/--window-id\s+([\w-]+)|"(?:hwnd|window_id)"\s*:\s*"?([\w-]+)/g), m => (m[1] ?? m[2]).replace(/^w-/, ""));
      const handle = this.vmWindow ?? handles[0];
      if (handles.some(h => h !== handle)) return blocked(LOCK);
      const op = vm[1];
      const read = /^(list-windows|status|snapshot|get|skills)$/.test(op);
      if (op === "snapshot" && !handles.length) return blocked(LOCK);
      if (op === "fast-batch") {
        if (!handles.length || !/"hwnd"\s*:/.test(code)) return blocked(LOCK);
      } else if (!read || op === "get") {
        const refs = code.match(VM_REF) ?? [];
        if (!handle || !refs.length || refs.some(r => !this.vmRefs.has(r))) return blocked("Use only refs from the locked vm-desktop.sh snapshot --window-id.");
        if (op === "steps") {
          try {
            const steps = JSON.parse(code.slice(vm.index! + vm[0].length).trim().replace(/^'(.*)'$/s, "$1"));
            if (!Array.isArray(steps) || !steps.length || steps.some(s => !this.vmRefs.has(s?.args?.ref_id))) return blocked(LOCK);
          } catch { return blocked("Supply a literal single-quoted UIA steps array."); }
        }
      }
      const denied = this.start(id, "UIA", !read, op);
      if (denied) return denied;
      this.vmWindow = handle;
      if (op === "snapshot") this.vmRefs.clear();
      return;
    }
    if (input.actions) return blocked(FAST);
    if (!this.env && /\bcomputer\.windows?\s*\(/.test(code)) this.selectEnvironment(code, true);
    if (code.startsWith("// cuelo-ax ")) return this.ax(id, input, code.slice(12));
    const direct = code.replace(/\?\.\s*(?=\()/g, "");
    const desktop = /\b(?:computer|desktop)\s*[.[]|\.run_bound\s*\(/.test(code);
    const pixels = PIXELS.test(direct) && (desktop || !!this.env || /\b(?:win|w|ad|window|screen)\s*[.[]/.test(code));
    const acts = INPUT.test(direct);
    if (!desktop && !pixels && !(this.env && acts)) return;
    if (this.web && !this.attached) return blocked(LOCK + " Use ego_browser.");
    if (pixels || /clipboard\s*\.\s*write/.test(code)) return blocked(FAST + " After a scoped miss use // cuelo-ax inspect; never transmit remote pixels.");
    if (/\.run_bound\s*\(/.test(code)) {
      const match = code.match(/^await ([^\n]+\.run_bound\(computer,\s*(\w+),[^\n]+\))\s*$/m);
      if (!this.viewer || input.language !== "py" || !match || acts || code.split(".run_bound").length !== 2) {
        return blocked("First bind via lab_screen_find. End Python with one line: await reader.run_bound(computer, win, steps, identity=label)");
      }
      const [xid, pid] = this.viewer.split(":");
      const marker = randomUUID();
      const denial = this.start(id, /['"]paste['"]/.test(code) ? "clipboard" : "bound", true, marker);
      if (denial) return denial;
      const guarded = `if str(${match[2]}.id) != '${xid}' or ${match[2]}.pid != ${pid}: raise RuntimeError('identity changed')\nawait ${match[1]}\nprint('${marker}:verified')`;
      return { input: { ...input, code: code.replace(match[0], () => guarded) } };
    }
    if (acts) return blocked(FAST + " Use // cuelo-ax for semantic input or Reader.run_bound for remote input.");
    if (/\.(?:ax|find|ref|value)\s*\(/.test(code) && desktop) {
      if (this.remote || this.env === "pixel") return blocked(FAST);
      this.env = "linux";
      return this.start(id, "AX", false);
    }
  }

  private ax(id: string, input: Record<string, unknown>, json: string) {
    let p;
    try { p = JSON.parse(json); } catch { return blocked("Expected // cuelo-ax followed by JSON."); }
    if (input.language !== "js" || !isId(p?.xid) || !isId(p.pid) || this.web || this.remote) return blocked(LOCK);
    const inspect = p.action === "inspect";
    if (this.frameOnly && !inspect && p.action !== "verify") return blocked(FAST);
    if (inspect && !this.visual && this.misses < (this.env === "pixel" ? 2 : 1)) return blocked(FAST);
    if (!inspect && (this.env === "pixel" || !["press", "verify"].includes(p.action) || typeof p.verify !== "string" || !p.verify.trim() || (p.action === "press" && (typeof p.target !== "string" || !p.target.trim())))) return blocked(FAST);
    const conflict = this.bind(p.xid, p.pid);
    if (conflict) return conflict;
    this.env ??= "linux";
    const marker = randomUUID();
    const denied = this.start(id, inspect ? "general" : "AX", p.action === "press", marker);
    if (denied) return denied;
    // The SDK revalidates and approves the actual generated eval input. No arbitrary suffix is executed.
    const code = `await computer.run(async ({desktop,wait}, p) => {
      const window = async () => {
        const w = await desktop.window(String(p.xid));
        if (w.pid !== p.pid) throw Error('identity changed');
        return w;
      };
      const w = await window();
      if (p.action === 'inspect') return await w.screenshot();
      const match = async title => (await (await window()).find({title})).filter(el => el.title === title);
      if (p.action === 'press') {
        if ((await match(p.verify)).length) return 'miss';
        const found = await match(p.target);
        if (!found.length) return 'miss';
        if (found.length !== 1 || !found[0].enabled) throw Error('identity changed');
        await found[0].press();
        await wait(async () => (await match(p.verify)).length === 1, {timeout:5000});
      } else if ((await match(p.verify)).length !== 1) return 'miss';
      return 'verified';
    }, {args:[${JSON.stringify(p)}]}).then(r => console.log('${marker}:' + (typeof r === 'string' ? r : 'observed')))`;
    return { input: { ...input, code } };
  }

  result(id: string, error: boolean, output: () => string, details: unknown) {
    const p = this.pending;
    if (!p || p.id !== id) return;
    const text = output();
    const d = details as { automation?: {status: Status}; refused?: unknown; scriptError?: boolean; exitCode?: number } | undefined;
    if (d?.refused || STOP.test(text)) return this.finish("stopped");
    if (!error && p.route === "ego-lite" && d?.automation) return this.finish(d.automation.status);
    if ((p.route === "bound" || p.route === "clipboard") && error && /step \d+: verification timeout\b/.test(text) && !/uncertain/i.test(text)) return this.finish("miss");
    if (error || d?.scriptError || d?.exitCode || /AxUnconfirmed|partial delivery|\[aborted\]|timed out|delivery uncertain/i.test(text)) return this.finish(p.input ? "uncertain" : "miss");
    if (p.route === "ego-lite") return this.finish("observed");
    if (p.route === "UIA" && p.result === "snapshot") this.vmRefs = new Set(text.match(VM_REF) ?? []);
    if (p.route === "AX" && p.result) {
      if (text.includes(`${p.result}:verified`)) return this.finish("verified");
      if (text.includes(`${p.result}:miss`)) return this.finish("miss");
      return this.finish(p.input ? "uncertain" : "observed");
    }
    if (p.route === "UIA" && p.result === "fast-batch") {
      try {
        const r = JSON.parse(text.split("\nCommand exited")[0]);
        if (r.ok === true && r.command === "fast-batch" && r.steps?.length && r.steps.every((s: {ok: boolean}) => s.ok === true)) return this.finish("verified");
      } catch { /* incomplete receipt */ }
      return this.finish("uncertain");
    }
    if (p.route === "bound" || p.route === "clipboard") return this.finish(text.includes(`${p.result}:verified`) ? "verified" : "uncertain");
    return this.finish("observed");
  }
}
