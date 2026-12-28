import { createHash, randomUUID } from "node:crypto";
import { guardCell, LOOKUP } from "./cell";

const REMOTE = /any\s*desk|[애에]니\s*데스크|원격(?!\s*(?:저장소|브랜치|리포지토리|git))|remote\s+(?:desktop|server|screen|pc|computer|machine|host)|\b(?:x?free|tiger|tight|real|ultra|x)?(?:rdp|vnc)(?:viewer)?\b|remmina|rustdesk|teamviewer/i;
const VM = /win\s*boat|윈\s*보트/i;
const SHARED = /공유(?:된|한|해\s*둔)?\s*(?:브라우저\s*)?탭|shared\s*(?:user\s*)?tab/i;
const WEB = /브라우저|엣지|에지창|크롬|웹\s*(?:페이지|사이트|자동화)|ego[_ -]?(?:lite|browser)|\b(?:chrome|browser|website|firefox|chromium)\b|\b(?:microsoft|open|launch|in|using|close)\s+edge\b(?![- ](?:cases?|functions?|to-edge)\b)|\bedge\s+(?:window|tab|browser)\b/i;
const PIXEL = /픽셀|캔버스|pixel.only|lab_screen_find/i;
const LOCAL = /리눅스\s*(?:앱|프로그램)|linux (?:app|desktop)|AT-SPI/i;
// Asks to operate or capture a window, whatever the target is.
const OPERATE = new RegExp([
  /컴퓨터\s*유[즈스]|computer[ _-]?use|(?:브라우저|웹)\s*자동화|윈도우\s*창|클릭해|눌러\s*줘|click (?:the|on)|press the .*? button/,
  /(?:스크린샷|스샷)\s*(?:[을를]\s*)?(?:좀\s*)?(?:찍|캡[처쳐]|떠|보여)|(?:화면|표시줄|창)\s*(?:[을를]\s*)?(?:좀\s*)?(?:찍|캡[처쳐])/,
  // As a verb only: a word such as "attached" or "that" before it means a picture ("in the attached screenshot the menu is off").
  /\btake (?:\w+ )?screen ?shots?\b|\b(?:capture|grab) (?:\w+ ){0,3}(?:screen(?: ?shots?)?|window)\b|(?<!\b(?:an?|the|this|that|my|your|above|below|previous|last|first|second|new|old|same|\w+ed) )\bscreen ?shot (?:the|this|my|current)\b/,
].map((part) => part.source).join("|"), "i");
const VISUAL = /(?:스크린샷|스샷)\s*(?:을\s*)?(?:찍|캡[처쳐]|보여)|화면\s*(?:캡[처쳐]|디자인|배치)|take a screenshot/i;
const FRAME = /제목\s*표시줄|타이틀\s*바|창\s*(?:테두리|버튼|왼쪽\s*위|좌측\s*상단)|\b(?:title\s*bar|window (?:controls|frame))\b/i;
const PAGE = /<chrome-tab\b|https?:\/\/|웹\s*사이트|페이지|탭\s*(?:내용|안)|\b(?:page|website|dom)\b/i;
const STOP = /UserIntervened|PermissionDenied|permission (?:denied|refused)|not authorized|refused by|intervention|access denied|focus or target changed|identity changed|권한 거부|사용자 개입/i;
const DENIED = /PermissionDenied|permission (?:denied|refused)|not authorized|refused by|access denied|권한 거부/i;
const INTERVENED = /UserIntervened|intervention|사용자 개입/i;
const MAX_INTERVENTIONS = 3;
const PIXELS = /(?:\.\s*|\[\s*['"])(?:screenshot|zoom|observe|frames|click|doubleClick|double_click|mouseDown|drag|scroll|move)(?:['"]\s*\])?\s*\(/i;
const INPUT = /(?:\.\s*|\[\s*['"])(?:click|doubleClick|double_click|mouseDown|press|paste|type|setValue|set_value|perform|focus|drag|scroll|move|select|act|gesture|startGesture|start_gesture|holdMouse|hold_mouse|holdKeys|hold_keys|raise_?|acquire|clipboard\s*\.\s*write)(?:['"]\s*\])?\s*\(/;
const BROWSER = /\b(?:web)?browser\s*(?:\.|\[)|\b(?:playwright|puppeteer|selenium)\b|\b(?:chromium(?:-browser)?|google-chrome(?:-stable)?|firefox(?:-esr)?|microsoft-edge(?:-stable)?|msedge|sensible-browser|xdg-open|gio\s+open|webbrowser)(?=[\s'",]|$)/i;
// An open with one argument written out in full (no variable, substitution, glob or brace), followed only by redirections.
const OPEN = new RegExp(String.raw`\b(?:xdg-open|gio[ \t]+open)[ \t]+((?:"[^"\n$\\` + "`" + String.raw`]*"|'[^'\n]*'|\\.|[^\s;&|()<>"'\\$*?[{` + "`" + String.raw`])+)`
  + String.raw`(?=(?:[ \t]*(?:\d|&)?(?:>>?|<)&?[ \t]*(?:"[^"\n]*"|'[^'\n]*'|\\.|[^\s;&|()<>"'\\])+)*[ \t]*(?:$|[;|)\n]|&(?!>)))`, "g");
const NATIVE_INPUT = /\b(?:xdo|ydo|wdo)tool\b[^\n]*\b(?:key(?:up|down)?|type|click|mouse(?:up|down|move)|windowactivate)\b|\bpyautogui\b/i;
// In bash only a browser that is run counts, not its name in a path, a search pattern or test data.
const BROWSER_RUN = /(?:^|[\n;&|(`]|-\w*c[ \t]+["']|\b(?:then|do|else|exec|command(?![ \t]+-[vV])|time|nice|setsid|nohup|env|sudo|timeout[ \t]+\S+)[ \t](?:[ \t]*-\S+)*)[ \t]*(?:\w+=\S*[ \t]+)*["']?(?:[^\s;&|"'`()]*\/)?(?:chromium(?:-browser)?|google-chrome(?:-stable)?|firefox(?:-esr)?|microsoft-edge(?:-stable)?|msedge|sensible-browser|xdg-open|gio[ \t]+open)(?=[\s"');&|`]|$)/i;
const BROWSER_LIB = /(?:\b(?:import|from|npx|bunx)\s+|\brequire\(\s*|\s-m\s+)["']?(?:playwright|puppeteer|selenium|webbrowser)\b/i;
const SHELL = "(?:ba|da|z)?sh";
// Blanks quoted text that runs nothing. Kept: a script given to `runner` -c or -e, a quoted command at the start of a
// command, the module name of an import, and double quotes with a command substitution.
function withoutQuotedData(command: string, runner: string) {
  const quoted = new RegExp(String.raw`(\b(?:${runner})[ \t](?:[^\n;&|'"]*[ \t])?-\w*[ce][ \t]+)?('[^']*'|"(?:[^"\\$` + "`" + String.raw`]|\\.|\$(?!\())*")`, "g");
  return command.replace(quoted, (text, script: string | undefined, word: string, at: number) => {
    const before = command.slice(Math.max(0, at - 300), at);
    const runs = script && !READS_FILE.test(before.slice(before.search(/[^\n;&|(`]*$/)));
    return runs || /^.(?:playwright|puppeteer|selenium)[\w/-]*.$/i.test(word) || /(?:^|[\n;&|])[ \t]*$/.test(before.slice(-40)) ? text : "''";
  });
}
const runsBrowser = (command: string) => BROWSER_LIB.test(withoutQuotedData(command, String.raw`${SHELL}|python[\d.]*|node|bun`))
  || BROWSER_RUN.test(withoutQuotedData(withoutPictureOpens(command), SHELL));
// A cell that can run a program may name the browser in text.
const SPAWNS = /\b(?:subprocess|child_process|pty)\b|\bos\s*\.\s*(?:system|popen|exec|spawn|posix_spawn)|\bspawn|\$\s*`/;
const VM_REF = /@[\w-]+:e\d+\b/g;
const VM_CALL = /(?:^|[\n;&|(`])([^\n;&|(`]*?)vm-desktop\.sh["']?[ \t]+([\w-]+)(?![\w=-])/g;
// The rest of one shell command, quoted separators included.
const COMMAND_REST = /^(?:'[^']*'|"(?:[^"\\]|\\[\s\S])*"|\\[\s\S]|[^'"\\\n;&|])*/;
const READS_FILE = /^\s*(?:rg|grep|sed|cat|head|tail|less|nl|ls|wc|stat|file|diff|cp|git|chmod|shellcheck|echo|printf)(?![\w=-])/;
// Subcommands that touch no existing window: they need no ref, and show nothing of the target either.
const VM_FREE = /^(?:-h|--help|--version|version|status|skills|wait|launch|list-[\w-]+)$/;
const VM_LOOK = /^(?:snapshot|get|is)$/;
// Window-scoped control only: root capture/input, focusedWindow and aliases of the root object stay blocked.
const ROOT = /\b(?:computer|desktop)\s*(?:\?\.|\.|\[)(?!\s*(?:windows?|run|clipboard|capabilities)\b)|=\s*(?:computer|desktop)\s*(?:[;,\n]|$)/;
// Comments, quoted text (page code handed to a helper, source being edited) and JavaScript regular expressions.
const TEXT_IN = {
  js: /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\[\s\S])*`|(?<=[(,=>:[!&|?{;]\s*)\/(?:[^/\\\n[]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\//g,
  py: /#[^\n]*|(?:\b[a-z]{1,2})?(?:'''[\s\S]*?'''|"""[\s\S]*?"""|'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*")/gi,
};
// What scripts do to pictures, files and queries: `sheet.paste(im, (x, y))`, `shutil.move(a, b)`, `db.select(...)`. A window pastes with
// named options and selects from its menu.
const SCRIPT_CALL = /\bshutil\s*\.\s*move\s*\(|(?<!\bmenu\s*)\.\s*select\s*\(|\.\s*paste\s*\((?:[^(),{]|\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))+,\s*(?=[([\d]|(?:box|mask|pos\w*|xy|offset)\b)/g;
// `desktop` exists only as the argument of a computer.run callback; any other variable of that name is the cell's own.
const callsDesktop = (bare: string) => /\bcomputer\s*[.[]|\.run_bound\s*\(/.test(bare) || /\bdesktop\s*[.[]/.test(bare) && /[{(,]\s*desktop\s*[,})]/.test(bare);
// The code inside a template or an f-string. One value that is more than a plain expression makes the whole text count.
const INNER = String.raw`(?:[^{}"'` + "`" + String.raw`\\]|\[(?:'\w*'|"\w*")\])*\}`;
const TEMPLATE = { all: /\$\{/g, plain: new RegExp(String.raw`\$\{${INNER}`, "g") };
const F_STRING = { all: /(?<!\{)\{(?!\{)|\{{3}/g, plain: new RegExp(String.raw`(?<!\{)\{(?!\{)${INNER}`, "g") };
function inserted(text: string, { all, plain }: typeof TEMPLATE) {
  const values = text.match(plain) ?? [];
  return values.length === (text.match(all)?.length ?? 0) ? values.join(" ") : text;
}
// The code a cell runs itself: comments, regular expressions and text are blanked, such as a path "native/desktop.ts" or notes naming a
// browser. A name a call goes by stays, as in win['click'](x, y) or import("playwright").
const NAMED_CALL = /[\w$)\]](?:\?\.)?\[\s*$|(?:\bfrom|\bimport\s*\(?|\b(?:require|import_module|__import__)\s*\()\s*$/;
function bareCode(code: string, language: unknown) {
  return code.replace(/\?\.\s*(?=\()/g, "").replace(TEXT_IN[language === "py" ? "py" : "js"], (text: string, at: number, all: string) =>
    text[0] === "`" ? inserted(text, TEMPLATE) : /^\w?f/i.test(text) ? inserted(text, F_STRING)
      : NAMED_CALL.test(all.slice(Math.max(0, at - 40), at)) ? text : "''");
}
// The calls a cell makes itself. Text counts too where the cell may run it as code.
function ownCalls(code: string, bare: string) {
  const runsText = callsDesktop(bare) || /(?<!\.)\b(?:eval|exec)\s*\(|\bFunction\s*\(/.test(bare);
  return (runsText ? code.replace(/\?\.\s*(?=\()/g, "") : bare).replace(SCRIPT_CALL, "");
}
const TEXT = String.raw`(?:"[^"\\\n]*"|'[^'\\\n]*'|` + "`[^`$\\\\\\n]*`)";
const FIELD = String.raw`(?:app|title|wait)\s*`;
// Only literals: the guard evaluates the same lookup before the cell runs.
const TARGET = new RegExp(String.raw`^(["'` + "`" + String.raw`]?\d+["'` + "`" + String.raw`]?|\{\s*(?:${FIELD}:\s*(?:${TEXT}|/(?:[^/\\\n]|\\.)+/[a-z]*|\d+)\s*,?\s*)+\}|(?:${FIELD}=\s*(?:${TEXT}|re\.compile\(\s*r?${TEXT}(?:\s*,\s*re\.I\w*)?\s*\)|\d+)\s*,?\s*)+)\s*\)`);
const VIEWERS = `${REMOTE.source}|${VM.source}`;
// Kinds of viewer windows, matched against "app\ntitle". An RDP client on WinBoat's port of this PC shows the VM, not another PC.
const KINDS = { winboat: String.raw`^[^\n]*(?:${VM.source})|^[^\n]*rdp[^\n]*\n(?:windows vm|(?:freerdp: ?)?(?:127\.0\.0\.1|localhost):473\d\d)$`, remote: String.raw`^[^\n]*(?:${REMOTE.source})` };
// What a script calls to look at a page. Dismissing a dialog only cancels it, and a page it has stopped cannot be read before that.
const EGO_LOOK = /^(?:dismissDialog|\w*snapshot\w*|screenshot|title|url|info|text|textContent|innerText|inputValue|getAttribute|isVisible|isEnabled|isChecked|count|content|allTextContents|allInnerTexts|evaluate)$/i;
// None of these sends input to a page: finding and waiting, opening an address, reading the DOM, handling values, saving what was read
// and passing the TaskSpace between the agent and the user.
const EGO_PLAIN = new Set(`locator first last nth waitFor waitForSelector waitForTimeout waitForLoadState waitForURL waitForFunction goto page
  pages tabs userPage listTaskSpaces listSharedUserTabs takeOverTaskSpace takeOver handOff finish querySelector querySelectorAll getElementById
  getElementsByClassName getElementsByTagName closest matches contains getComputedStyle getPropertyValue getBoundingClientRect getClientRects
  getEntriesByType getEntriesByName elementFromPoint elementsFromPoint checkVisibility scrollTo scrollBy scrollIntoView
  scrollIntoViewIfNeeded log error warn stringify parse slice trim join map filter find findIndex findLast some every includes startsWith
  endsWith indexOf lastIndexOf split replace replaceAll match matchAll test forEach reduce sort reverse flat flatMap concat push at keys
  values entries fromEntries from isArray has get add round floor ceil abs max min toFixed toString toISOString toLowerCase toUpperCase
  toLocaleString padStart padEnd repeat now all race resolve then catch finally setTimeout parseInt parseFloat readFile readFileSync
  writeFile writeFileSync copyFile copyFileSync mkdir mkdirSync existsSync statSync assert equal deepEqual ok if for while switch await async
  return function of in typeof String Number Boolean Array Object Set Map Date RegExp Error Promise`.split(/\s+/));
const EGO_ASSIGN = /[\w$\])]\s*\.\s*[\w$]+\s*(?:[-+*/%&|^]|\*\*|\|\||&&|\?\?)?=(?![=>])/;
// A page of the agent's own test server or a local file. The user's own CUELO and AGY servers answer on this PC too.
const ADDRESS = /\b(?:https?|file):\/\/(?!www\.w3\.org\/)(?:\[[\da-f:]+\])?[^\s"'`\\)>,\]]*/gi;
const TEST_PAGE = /^(?:file:|https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::(?!(?:30141|3015[12])(?!\d))\d+)?(?:[/?#]|$))/i;
type Environment = "remote" | "pixel" | "linux" | "winboat" | "web" | "shared";
type Route = "ego-lite" | "AX" | "UIA" | "template" | "ocr" | "clipboard" | "general" | "bound";
type Status = "verified" | "observed" | "miss" | "uncertain" | "stopped";
type Log = (record: Record<string, unknown>) => void;
type Call = { toolName: string; toolCallId: string; input: Record<string, unknown> };
type Receipt = { route: Route; input: boolean; start: number; result?: string; key?: string; handle?: string; from?: Environment; guard?: { marker: string; lookup: string }; opensTest?: boolean };
const isViewer = (env?: Environment) => env === "remote" || env === "winboat";
const opaque = (lookup: string) => createHash("sha256").update(lookup).digest("hex");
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

// Whether the guide goes in before the first call. The word 화면 or a browser name alone is about code or the web: of 151 sessions given the
// guide up front in eight days, 28 drove a window. Every other session gets it with its first window call.
export function screenRequest(prompt: string) {
  const target = environment(prompt);
  return (target !== undefined && target !== "web") || OPERATE.test(prompt);
}

// Every call must be a known look, a plain helper or a function the script itself defines; anything unknown counts as input. Without a look,
// as when it only hands the TaskSpace over or lists tabs, a script shows nothing of a page either.
function egoAct(script: string): "input" | "look" | "neither" {
  const code = script.replace(/\bimport\s*\(\s*(["'`])node:[\w/]+\1\s*\)/g, "").replace(/\?\.\s*(?=\()/g, "");
  const own = new Set(Array.from(code.matchAll(/\bfunction\s+([\w$]+)|(?<![\w$.])([\w$]+)\s*=\s*(?:async\b\s*)?(?:function\b|\([^()]*\)\s*=>|[\w$]+\s*=>)/g), m => m[1] ?? m[2]));
  // Not the `text` of the selector button:has-text("…").
  const calls = Array.from(code.matchAll(/(?<![:\w$-])([\w$]+)\s*\(/g), m => m[1]);
  const known = calls.every(name => EGO_LOOK.test(name) || EGO_PLAIN.has(name) || /^getBy\w+$/.test(name) || own.has(name));
  // page["click"](…) and (page.click)(…) hide the name.
  if (!known || /\]\s*\(|\([^()]*\.[\w$]+\s*\)\s*\(/.test(code) || EGO_ASSIGN.test(code)) return "input";
  return calls.some(name => EGO_LOOK.test(name)) ? "look" : "neither";
}

// Showing the user a saved picture in the desktop viewer replaces no browser. Drops those opens so the rest of the
// command is judged as before. Shell variables are not traced, except HOME when the command never sets it.
function withoutPictureOpens(command: string) {
  const text = /(?<!\$|\$\{)\bHOME\b/.test(command) ? command : command.replace(/\$HOME\b|\$\{HOME\}/g, "~");
  return text.replace(OPEN, (open, word: string) =>
    /^(?!\s*[a-z][\w+.-]*:).*\.(?:png|jpe?g|gif|webp|bmp)$/i.test(word.replace(/\\(.)|["']/g, "$1")) ? " " : open);
}

// "계속해" or "올려" after a remote request continues it, with its restrictions as well as its consent.
function continues(prompt: string) {
  return prompt.trim().length <= 40 && !environment(prompt) && !VISUAL.test(prompt) && !/이미지|사진|그림|파일|image|photo|file/i.test(prompt);
}

function blocked(reason: string) { return { block: true as const, reason: `screen-fast-path: ${reason}` }; }
const LOCK = "Target locked. Keep the original app, viewer, profile and tab. Never substitute another browser.";
const FAST = "Use ego_browser for web, AX or window-scoped computer calls for Linux, vm-desktop.sh for WinBoat, lab_screen_find window+xid+pid and steps ending in verify for pixels.";
const SCOPE = "Window-scoped computer calls only, never the whole screen. In the same cell resolve one window with a literal: computer.window({app:'anydesk'}) or computer.window('<xid>'); then win.screenshot(), win.click/doubleClick(x,y), win.press, win.type. One window per cell.";
const UNREAD = "Input goes only to the window read last. Read this window first in its own cell with the same computer.window(...) lookup and win.screenshot() or win.ax(), or use computer.window('<xid>') of the window lab_screen_find just read.";
const VM_NEXT = "This vm-desktop.sh action needs a target from the latest snapshot. Run snapshot --window-id w-123 (list-windows shows the ids), then act with refs from its output. launch, list-windows, status, wait and --help need neither.";
const isId = (id: unknown): id is number => typeof id === "number" && Number.isSafeInteger(id) && id > 0;
const isInput = (step: Step) => !!(step.type || step.click || step.clickTemplate);
const isVerify = (step: Step) => !step.type && !!(step.verify || step.verifyTemplate);

// A single request owns one binding. No title, DOM selector, command, OCR text or error enters a receipt.
export class Automation {
  private readonly job = randomUUID();
  private readonly started = performance.now();
  private readonly begun = Date.now();
  // The earlier remote work a short follow-up continues, by wall clock.
  private readonly captures?: { from: number; until: number };
  private readonly counts: Partial<Record<Route, number>> = {};
  private readonly transitions: string[] = [];
  private pending?: Receipt & { id: string };
  private last?: Route;
  private status?: Status;
  private retries = 0;
  private interventions = 0;
  private denied = false;
  // xid:pid of the window read last, and which window each literal lookup (hashed, titles stay out) resolved to.
  private viewer?: string;
  private readonly lookups = new Map<string, string>();
  private tab?: string;
  private profile?: string;
  private vmWindow?: string;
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

  // True when the request names a local kind of target (a Linux app, pixels, a shared tab). Otherwise the target is only the agent's choice so far.
  private readonly named: boolean;
  // The request names a remote viewer, has listed or looked at one, or briefly continues such a request. That locks no tool, but input without a window lookup stays out.
  private nearRemote: boolean;
  // The session has listed or looked at a remote viewer, so a variable of its kernel may hold that window.
  private viewerSeen: boolean;
  // The session has called computer, so a variable of its kernel may hold a window.
  private windowSeen: boolean;
  // Per profile, whether its TaskSpace shows the agent's own test pages and local files only. Missing: not used yet.
  private readonly testSpaces: Map<string, boolean>;

  constructor(prompt: string, private log: Log, previous?: Automation) {
    const frame = FRAME.test(prompt);
    this.visual = VISUAL.test(prompt) || (frame && /캡[처쳐]|찍어|\b(?:capture|screenshot)\b/i.test(prompt));
    this.page = PAGE.test(prompt);
    this.selectEnvironment(prompt, frame);
    const before = previous && continues(prompt) ? previous : undefined;
    this.nearRemote = isViewer(this.env) || !!before?.nearRemote;
    // A viewer becomes the target once this request looks its window up, never because the words mention one ("원격" is
    // also a git remote) or because the request before used one.
    if (isViewer(this.env)) this.env = undefined;
    this.captures = before?.showsRemote ? { from: before.captures?.from ?? before.begun, until: this.begun } : before?.captures;
    this.viewerSeen = !!previous?.viewerSeen;
    this.windowSeen = !!previous?.windowSeen;
    this.testSpaces = new Map(previous?.testSpaces);
    this.attached = /<chrome-tab target=/.test(prompt);
    this.named = !!this.env && this.env !== "web";
  }

  // A target the user did not name may change with the next lookup. Input still goes only to the window read last.
  private get movable() { return !this.named && !this.frozen && !this.frameOnly; }

  get remote() { return this.env === "remote" || this.env === "winboat"; }
  get web() { return this.env === "web" || this.env === "shared"; }
  get frozen() { return this.status === "stopped" || this.status === "uncertain"; }
  get active() { return Boolean(this.pending || this.status); }

  summary() {
    return { event: "automation", job: this.job, environment: this.env ?? "unknown",
      target: this.tab ? "shared-tab" : this.web ? "task-space" : this.env === "winboat" ? "vm-window" : "window",
      strategy: "auto", counts: { ...this.counts }, transitions: [...this.transitions], retries: this.retries,
      durationMs: Math.round(performance.now() - this.started), status: this.pending ? "running" : this.status ?? "pending",
      verification: this.status === "verified" && !this.pending ? "PASS" : "FAIL" };
  }

  // Leaving a remote target takes a completed look elsewhere: a call that was refused, failed or looked at nothing lifts no limit.
  private guarded<T extends object>(id: string, route: () => T | undefined) {
    const { env, pending } = this;
    const outcome = route();
    if (this.pending && this.pending !== pending && this.pending.id === id) this.pending.from = env;
    else if (isViewer(env)) this.env = env;
    return outcome;
  }

  // The WinBoat VM runs on this PC: its pictures are the agent's own test runs, not another PC's screen.
  private get showsRemote() { return this.env === "remote" || this.pending?.from === "remote"; }

  /** Whether a picture saved then (undefined: unknown) may show more of another PC's screen than the window looked at. */
  mayShowRemote(savedAt?: number) {
    const span = this.showsRemote ? { from: this.captures?.from ?? this.begun, until: Infinity } : this.captures;
    return !!span && (savedAt === undefined || savedAt >= span.from && savedAt < span.until);
  }

  private start(id: string, route: Route, input: boolean, extra: Pick<Receipt, "result" | "key" | "guard" | "handle"> = {}) {
    if (this.pending) return blocked("Wait for the previous operation. Do not replay it.");
    if (this.denied) return blocked("Permission denied or the user kept intervening. Stop and report; do not retry in this request.");
    if (this.frozen && input) return blocked("The last input was interrupted or its delivery is uncertain. Read the target window once (window screenshot, lab_screen_find without find to list all text, or a page snapshot), then decide the next input from what it shows.");
    if (this.status === "miss") this.retries++;
    if (this.last && this.last !== route) this.transitions.push(`${this.last}->${route}:${this.status ?? "pending"}`);
    this.pending = { id, route, input, start: performance.now(), ...extra };
  }

  private finish(status: Status, routes?: Route[], reason = "") {
    const p = this.pending!;
    this.pending = undefined;
    for (const route of routes ?? [p.route]) this.counts[route] = (this.counts[route] ?? 0) + 1;
    this.last = p.route;
    if (status === "stopped") {
      if (INTERVENED.test(reason)) this.interventions++;
      this.denied = DENIED.test(reason) || this.interventions >= MAX_INTERVENTIONS;
    }
    // Listing windows, waiting or a failed read shows nothing of the target: only a completed look binds it and reopens input.
    const looked = (status === "observed" || status === "verified") && p.result !== "list" && !VM_FREE.test(p.result ?? "") && (!routes || routes.length > 0) && (!p.guard || !!p.key);
    if (looked && p.key) this.viewer = p.key;
    // The VM and a desktop window are different targets, unless the window is the VM's own: reading one ends input to the other.
    if (looked && p.key && !this.named && this.env !== "winboat") this.bindVm();
    if (looked && this.remote) this.nearRemote = this.viewerSeen = true;
    // Whatever showed nothing elsewhere leaves the viewer the target. After input that may not have arrived the target is where
    // it went: the window read last, or else the VM it was sent to.
    if (!looked && (status !== "uncertain" || p.guard) && isViewer(p.from)) this.env = p.from;
    if (!this.frozen || status === "stopped" || looked && !p.input) this.status = status;
    this.log({ ...this.summary(), route: p.route, elapsedMs: Math.round(performance.now() - p.start) });
    if (this.denied) return { additionalContext: "Stop and report. Do not repeat input or switch targets." };
    if (this.frozen) return { additionalContext: "Do not repeat the input blindly. If the user is using the mouse or keyboard, wait for a pause. Read the same target once, then continue from what it shows." };
    if (status === "miss") return { additionalContext: "No input confirmed sent. Recheck the same target using another permitted route." };
  }

  // Reads may move to another window (a new remote session, a dialog); input stays on the window read last.
  private conflict(key: string, input: boolean) {
    if (!this.viewer || this.viewer === key) return;
    if (this.frameOnly || this.viewer.split(":")[0] === key.split(":")[0]) return blocked(LOCK);
    if (input) return blocked(UNREAD);
  }

  private bindVm(handle?: string, refs: Iterable<string> = []) {
    this.vmWindow = handle;
    this.vmRefs = new Set(refs);
    if (handle && !this.named && this.pending?.from !== "winboat") this.viewer = undefined;
  }

  screen(id: string, p: Screen) { return this.guarded(id, () => this.routeScreen(id, p)); }

  private routeScreen(id: string, p: Screen) {
    if (p.window && this.movable) {
      if (VM.test(p.window)) this.env = "winboat";
      else if (REMOTE.test(p.window)) this.env = "remote";
      else if (this.web || this.remote) this.env = undefined;
    }
    if (this.web) return blocked(LOCK);
    if (this.frameOnly) return blocked(FAST);
    const steps = p.steps ?? [p];
    const input = steps.some(isInput);
    if (this.env || input || p.xid || p.pid) {
      if (!p.window || !isId(p.xid) || !isId(p.pid)) return blocked("Use computer.windows() first. Supply the original window title, xid and pid.");
      const viewer = REMOTE.test(p.window) || VM.test(p.window);
      if (this.remote && !viewer || !viewer && (WEB.test(p.window) || /\bedge\b/i.test(p.window)) || this.env === "linux" && viewer) return blocked(LOCK);
      if (input && !isVerify(steps.at(-1)!)) return blocked("End input steps with verify or verifyTemplate on the same window.");
      const conflict = this.conflict(`${p.xid}:${p.pid}`, input);
      if (conflict) return conflict;
      if (viewer && !this.remote) this.env = "remote";
      this.env ??= "pixel";
    }
    const route = steps.some(s => s.clickTemplate || s.findTemplate || s.verifyTemplate) ? "template" : "ocr";
    return this.start(id, route, input, p.xid && p.pid ? { key: `${p.xid}:${p.pid}` } : {});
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
    if (STOP.test(run.stderr) || (run.code === 5 && !lookup)) return this.finish("stopped", routes, run.stderr);
    if (!run.code) return this.finish(isVerify(steps.at(-1)!) ? "verified" : "observed", routes);
    const failed = run.failedStep ?? (steps.length === 1 ? 0 : -1);
    const beforeDispatch = run.code === 3 || /ambiguous: multiple matches|nth outside matches|typing requires one exact guard/.test(run.stderr);
    const sent = attempted.some((s, i) => isInput(s) && !(beforeDispatch && i === failed));
    return this.finish(sent ? "uncertain" : "miss", routes);
  }

  // Records what a script leaves open. Only opening a test page makes a space one: an address may also be text for a form of another site.
  // True: the space showed something else, so it counts once the script has run through. Until then its input may have gone to that page.
  private noteTestPage(profile: string, script: string) {
    const addresses = script.match(ADDRESS);
    const local = !!addresses?.every(address => TEST_PAGE.test(address));
    const opens = script.search(/\b(?:goto|navigate)\b/);
    const known = this.testSpaces.get(profile);
    if (known && (local || !addresses && opens < 0)) return false;
    const arrives = local && opens >= 0;
    this.testSpaces.set(profile, arrives && known === undefined && egoAct(script.slice(0, opens)) !== "input");
    return arrives;
  }

  call(call: Call) { return this.guarded(call.toolCallId, () => this.route(call)); }

  private route({ toolName, toolCallId: id, input }: Call) {
    const relay = this.attached && !this.remote && this.env !== "shared" && !this.profile;
    if (toolName === "browser" && this.env && !relay) return blocked(LOCK);
    if (toolName === "computer" && (this.env || this.nearRemote)) return blocked(FAST);
    if (toolName === "ego_browser") {
      // Some models fill every optional field: an intent without actions beside a script asks for nothing.
      const given = input.intent as { targetId?: string; actions?: unknown[] } | undefined;
      const script = String(input.script ?? "");
      const intent = script.trim() && Array.isArray(given?.actions) && !given.actions.length ? undefined : given;
      const act = intent ? "input" : egoAct(script);
      const profile = String(input.profile ?? "user");
      const tab = intent?.targetId;
      // Looking something up on the web replaces no window, and settles nothing about it either.
      if (this.env && !this.web && !this.movable) return act === "input" ? blocked(LOCK) : undefined;
      const list = act === "neither" && /\blistSharedUserTabs\s*\(/.test(script);
      const switched = !!this.profile && profile !== this.profile && (this.named || this.frozen || !!this.tab);
      if (/useSharedUserTab/.test(script) || !list && (switched || this.tab && this.tab !== tab || this.env === "shared" && !tab)) return blocked(LOCK + " Use intent.targetId for a shared tab.");
      const denied = this.start(id, "ego-lite", act === "input", act === "neither" ? { result: "list" } : {});
      // A list of the shared tabs chooses none of them.
      if (denied || list) return denied;
      this.pending!.opensTest = this.noteTestPage(profile, script);
      this.profile = profile;
      this.tab = tab;
      this.env = tab ? "shared" : "web";
      return;
    }
    if (toolName !== "eval" && toolName !== "bash") return;
    const code = String(toolName === "eval" ? input.code : input.command);
    if ((this.env || this.nearRemote || this.frozen) && NATIVE_INPUT.test(code)) return blocked(FAST);
    const bare = toolName === "eval" ? bareCode(code, input.language) : code;
    // command-guard lets a headless run through only with a stated reason, for what ego cannot do; it shows no page of the user's.
    const headless = this.env === "web" && /\bCUELO_HEADLESS_REASON=["']?[^\s"']/.test(code) && /--headless\b/.test(code);
    if (this.env && !relay && !headless && (toolName === "bash" ? runsBrowser(code) : BROWSER.test(SPAWNS.test(code) ? code : bare))) {
      return blocked(LOCK + " Use ego_browser only for web. To show the user a saved picture, run xdg-open in bash with the path written out, not in a variable.");
    }
    if (relay && toolName === "eval" && code.startsWith("// cuelo-ax ")) return blocked(LOCK);
    const desktop = callsDesktop(bare);
    if (relay && !desktop) return;
    if (toolName === "bash") {
      const calls = this.vmCalls(code);
      if (!calls.length) return;
      if (this.env && this.env !== "winboat" && !this.movable) return blocked(LOCK);
      const refusal = this.vmRefusal(calls);
      if (refusal) return refusal;
      // An action decides what a lost result means, then a look, then whatever runs last.
      const action = calls.find(c => !VM_FREE.test(c.op) && !VM_LOOK.test(c.op));
      const { op, handles } = action ?? calls.find(c => VM_LOOK.test(c.op)) ?? calls.at(-1)!;
      const handle = calls.findLast(c => c.op === "snapshot")?.handles[0] ?? (op === "fast-batch" ? handles[0] : undefined);
      const denied = this.start(id, "UIA", !!action, { result: op, handle });
      if (denied) return denied;
      this.env = "winboat";
      // The refs of a new snapshot replace the old ones, also when it fails.
      if (op === "snapshot") this.bindVm();
      return;
    }
    if (input.actions) return blocked(FAST);
    // The window a cell looks up picks the target. Other words in the cell do not, and a list of windows is no look at one.
    const lookups = Array.from(code.matchAll(LOOKUP), m => m[1].match(TARGET)?.[1].trim() ?? "");
    if (lookups.length) {
      if (!this.env || this.movable) this.selectEnvironment(lookups.join(" "), true);
    } else if (/\bcomputer\.windows\s*\(/.test(code) && (!this.env || this.movable && this.web)) {
      this.selectEnvironment(code, true);
      if (!this.frameOnly) this.env = undefined;
    }
    if (code.startsWith("// cuelo-ax ")) return this.ax(id, input, code.slice(12));
    const calls = ownCalls(code, bare);
    if (desktop && isViewer(environment(code))) this.nearRemote = this.viewerSeen = true;
    if (/\bcomputer\b/.test(bare)) this.windowSeen = true;
    // Without a computer call a cell may still reach a window through a variable of an earlier cell. Near a target every capture and
    // input call counts as that, whatever it is called on. Input does for the rest of the session once a remote viewer came up.
    const near = this.nearRemote || !!this.env && this.windowSeen;
    const pixels = (desktop || near || this.windowSeen && /\b(?:win|w|ad|window|screen)\s*\??[.[]/.test(bare)) && PIXELS.test(calls);
    const acts = (desktop || near || this.viewerSeen) && INPUT.test(calls);
    if (!desktop && !pixels && !acts) return;
    // A list of windows shows and touches none of them.
    if (!pixels && !acts && !/\bcomputer\s*(?:\?\.|[.[])(?!\s*windows\s*\()|\bdesktop\s*[.[]|\.run_bound\s*\(/.test(bare)) return;
    if (this.web && (!this.attached || pixels || acts)) return blocked(LOCK + " Use ego_browser.");
    if (/\.run_bound\s*\(/.test(code)) {
      const match = code.match(/^await ([^\n]+\.run_bound\(computer,\s*(\w+),[^\n]+\))\s*$/m);
      if (!this.viewer || input.language !== "py" || !match || acts || pixels || ROOT.test(code) || code.split(".run_bound").length !== 2) {
        return blocked("First bind via lab_screen_find. End Python with one line: await reader.run_bound(computer, win, steps, identity=label)");
      }
      const [xid, pid] = this.viewer.split(":");
      const marker = randomUUID();
      const denial = this.start(id, /['"]paste['"]/.test(code) ? "clipboard" : "bound", true, { result: marker });
      if (denial) return denial;
      const guarded = `if str(${match[2]}.id) != '${xid}' or ${match[2]}.pid != ${pid}: raise RuntimeError('identity changed')\nawait ${match[1]}\nprint('${marker}:verified')`;
      return { input: { ...input, code: code.replace(match[0], () => guarded) } };
    }
    const axRead = /\.(?:ax|find|ref|value|expect)\s*\(/.test(code) && /\.\s*(?:window|focusedWindow|focusedElement|elementAt)\s*\(/.test(code);
    if (!pixels && !acts && !axRead) return;
    if (this.frameOnly && acts) return blocked(FAST);
    const lookup = this.windowScope(code, lookups, acts);
    if (typeof lookup !== "string") return lookup;
    // A cell variable is not visible inside computer.run, so a selector there could resolve twice.
    if (!acts && !/^["'`]?\d/.test(lookup) && /\bdesktop\s*\.|\.\s*run\s*\(/.test(code)) return blocked("Inside computer.run read a window by its id: computer.window('<xid>') from computer.windows().");
    if (!this.remote && this.env !== "pixel") this.env = "linux";
    const marker = randomUUID();
    const denied = this.start(id, pixels || acts ? "general" : "AX", acts, { guard: { marker, lookup: opaque(lookup) }, ...(acts ? { key: this.viewer } : {}) });
    if (denied) return denied;
    // An id or a title alone hides the app, and an RDP client may show the VM: the receipt then tells the kind of window.
    const hidden = this.movable && (/^["'`]?\d/.test(lookup) || !this.remote && !/\bapp\s*[:=]/.test(lookup));
    const kinds = hidden || this.movable && /rdp/i.test(lookup);
    const guard = { python: input.language === "py", lookup, marker, permitted: this.permitted(hidden), ...(kinds ? { viewers: KINDS } : {}), ...(acts ? { viewer: this.viewer } : {}) };
    return { input: { ...input, code: guardCell(code, guard) } };
  }

  // Each vm-desktop.sh command with its own arguments. Searching, reading or printing the script's name is none.
  private vmCalls(code: string) {
    return Array.from(code.matchAll(VM_CALL)).map((m, i, all) => ({ m, end: all[i + 1]?.index })).filter(({ m }) => !READS_FILE.test(m[1])).map(({ m, end }) => {
      const args = code.slice(m.index + m[0].length, end).match(COMMAND_REST)![0];
      const flags = withoutQuotedData(args, SHELL).replaceAll("''", "_");
      const help = /(?:^|\s)(?:--help|-h)(?:\s|$)/.test(flags) && !/["'\\]/.test(flags);
      const handles = Array.from(args.matchAll(/--window-id\s+([\w-]+)|"(?:hwnd|window_id)"\s*:\s*"?([\w-]+)/g), h => (h[1] ?? h[2]).replace(/^w-/, ""));
      return { op: help ? "--help" : m[2], args, handles };
    });
  }

  private vmRefusal(calls: { op: string; args: string; handles: string[] }[]) {
    let fresh = false;
    for (const { op, args, handles } of calls) {
      if (VM_FREE.test(op)) continue;
      if (op === "snapshot") {
        // A fresh snapshot may move to a dialog or another window.
        if (!handles.length) return blocked("Write the window id out: vm-desktop.sh snapshot --window-id w-123 (list-windows shows the ids).");
        if (fresh || handles.some(h => h !== handles[0])) return blocked("One snapshot of one window per command.");
        fresh = true;
        continue;
      }
      if (fresh && !VM_LOOK.test(op)) return blocked("Read the new snapshot first, then act on it in the next command.");
      const handle = this.vmWindow ?? handles[0];
      if (handles.some(h => h !== handle)) return blocked(LOCK);
      if (op === "fast-batch") {
        if (!handles.length || !/"hwnd"\s*:/.test(args)) return blocked(LOCK);
        continue;
      }
      const refs = args.match(VM_REF) ?? [];
      const onWindow = !!this.vmWindow && handles.length > 0 && op !== "steps";
      if (!handle || !refs.length && !onWindow || refs.some(r => !this.vmRefs.has(r))) return blocked(VM_NEXT);
      if (op !== "steps") continue;
      try {
        const steps = JSON.parse(args.trim().match(/^'([^']*)'/)?.[1] ?? "");
        if (!Array.isArray(steps) || !steps.length || steps.some(s => !this.vmRefs.has(s?.args?.ref_id))) return blocked(LOCK);
      } catch { return blocked("Supply a literal single-quoted UIA steps array."); }
    }
  }

  // Which window apps this request may see: only its viewer when remote, otherwise neither viewers nor browsers. A lookup
  // that hides the app excludes only browsers.
  private permitted(hidden = false) {
    if (hidden) return { match: false, pattern: String.raw`${WEB.source}|\bedge\b` };
    if (this.remote) return { match: true, pattern: this.env === "winboat" ? `${VM.source}|rdp` : REMOTE.source };
    return { match: false, pattern: this.frameOnly ? VIEWERS : String.raw`${VIEWERS}|${WEB.source}|\bedge\b` };
  }

  // Text heuristic against capturing or driving the wrong window, not a sandbox. Returns the cell's one literal lookup.
  private windowScope(code: string, targets: string[], input: boolean) {
    const lookup = targets[0];
    if (ROOT.test(code) || !lookup || targets.some(t => t !== lookup)) return blocked(SCOPE);
    const xid = lookup.match(/^["'`]?(\d+)["'`]?$/)?.[1];
    // A lookup this request already resolved needs no app name: the cell still checks the window's real app.
    if (!xid && !this.lookups.has(opaque(lookup))) {
      const name = lookup.match(/\bapp\s*[:=]\s*(?:re\.compile\(\s*r?)?["'`/]([^"'`/]*)/)?.[1] ?? lookup;
      const { match, pattern } = this.permitted();
      if (new RegExp(pattern, "i").test(name) !== match) return blocked(LOCK + (this.remote ? "" : " Use ego_browser for web pages."));
    }
    if (input && (!this.viewer || (xid ? this.viewer.split(":")[0] !== xid : this.lookups.get(opaque(lookup)) !== this.viewer))) return blocked(UNREAD);
    return lookup;
  }

  private ax(id: string, input: Record<string, unknown>, json: string) {
    let p;
    try { p = JSON.parse(json); } catch { return blocked("Expected // cuelo-ax followed by JSON."); }
    const inspect = p?.action === "inspect";
    // After web work of the agent's own a window may be looked at, not operated.
    if (input.language !== "js" || !isId(p?.xid) || !isId(p.pid) || this.web && !(inspect && this.movable && this.profile) || this.remote) return blocked(LOCK);
    if (this.frameOnly && !inspect && p.action !== "verify") return blocked(FAST);
    if (!inspect && (this.env === "pixel" || !["press", "verify"].includes(p.action) || typeof p.verify !== "string" || !p.verify.trim() || (p.action === "press" && (typeof p.target !== "string" || !p.target.trim())))) return blocked(FAST);
    const conflict = this.conflict(`${p.xid}:${p.pid}`, p.action === "press");
    if (conflict) return conflict;
    this.env ??= "linux";
    const marker = randomUUID();
    const denied = this.start(id, inspect ? "general" : "AX", p.action === "press", { result: marker, key: `${p.xid}:${p.pid}` });
    if (denied) return denied;
    // The SDK revalidates and approves the actual generated eval input. No arbitrary suffix is executed.
    const code = `await computer.run(async ({desktop,wait}, p, viewers) => {
      const window = async () => {
        const w = await desktop.window(String(p.xid));
        if (w.pid !== p.pid) throw Error('identity changed');
        if (new RegExp(viewers, 'i').test(w.app)) throw Error('remote viewer window: use the remote route');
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
    }, {args:[${JSON.stringify(p)}, ${JSON.stringify(VIEWERS)}]}).then(r => console.log('${marker}:' + (typeof r === 'string' ? r : 'observed')))`;
    return { input: { ...input, code } };
  }

  result(id: string, error: boolean, output: () => string, details: unknown) {
    const p = this.pending;
    if (!p || p.id !== id) return;
    const text = output();
    const d = details as { automation?: {status: Status}; refused?: unknown; scriptError?: boolean; ran?: boolean; exitCode?: number } | undefined;
    const failed = error || !!d?.scriptError || !!d?.exitCode;
    if (p.route === "ego-lite" && !d?.refused) {
      // A script that does not parse, refused arguments or no browser: nothing ran. A run that started names its TaskSpace.
      if (d?.ran === false || error && /^ego_browser: /.test(text) && !/\bTaskSpace \S/.test(text)) return this.finish("miss", []);
      if (p.opensTest && !failed) this.testSpaces.set(this.profile ?? "", true);
      // On a test page the words are the page's own, and a failed script says itself where it stopped: nothing there needs a second look first.
      if (!this.tab && this.testSpaces.get(this.profile ?? "")) return this.finish(d?.automation && d.automation.status !== "uncertain" ? d.automation.status : "observed");
    }
    // Text a read shows ("access denied" in a dialog) is content; only failures and input receipts are verdicts.
    if (d?.refused || (failed || p.input) && STOP.test(text)) {
      return this.finish("stopped", undefined, d?.refused ? "PermissionDenied" : failed || p.route === "UIA" ? text : text.match(INTERVENED)?.[0]);
    }
    if (!error && p.route === "ego-lite" && d?.automation) return this.finish(d.automation.status);
    // The input arrived and opened a dialog whose text this error quotes: the target is known and the dialog can be answered.
    if (p.route === "ego-lite" && /\bPageDialogOpenedError\b/.test(text)) return this.finish("observed");
    if ((p.route === "bound" || p.route === "clipboard") && error && /step \d+: verification timeout\b/.test(text) && !/uncertain/i.test(text)) return this.finish("miss");
    // Those words in what a successful read shows ("Connection timed out" in a dialog) are content, like a denial above.
    if (failed || p.input && /AxUnconfirmed|partial delivery|\[aborted\]|timed out|delivery uncertain/i.test(text)) return this.finish(p.input ? "uncertain" : "miss");
    if (p.guard) {
      const window = text.match(new RegExp(`${p.guard.marker}:(\\d+):(\\d+)(?::(remote|winboat))?`));
      if (window?.[3]) this.env = window[3] as Environment;
      if (!window) return this.finish(p.input ? "uncertain" : "miss");
      // Resolving a window is not reading it: the output must show its screenshot or accessibility tree.
      if (!p.input && (new RegExp(`\\bscreenshot ${window[1]} `).test(text) || /\[ref=e\d+\]/.test(text))) {
        const moved = this.viewer !== `${window[1]}:${window[2]}`;
        p.key = `${window[1]}:${window[2]}`;
        this.lookups.set(p.guard.lookup, p.key);
        return this.finish("observed") ?? (moved ? { additionalContext: `Window ${window[1]} is read. Act on it with computer.window('${window[1]}').` } : undefined);
      }
    }
    if (p.route === "ego-lite") return this.finish("observed");
    if (p.route === "UIA" && p.handle && p.result !== "fast-batch") {
      // Only what the output shows was read: new refs, or an empty window's successful answer when nothing else ran.
      const refs = (text.match(VM_REF) ?? []).filter(r => !this.vmRefs.has(r));
      if (/"ok"\s*:\s*false/.test(text) || !p.input && !refs.length && !/"ok"\s*:\s*true/.test(text)) return this.finish(p.input ? "uncertain" : "miss");
      this.bindVm(refs.length || !p.input ? p.handle : undefined, refs);
    }
    if (p.route === "AX" && p.result) {
      if (text.includes(`${p.result}:verified`)) return this.finish("verified");
      if (text.includes(`${p.result}:miss`)) return this.finish("miss");
      return this.finish(p.input ? "uncertain" : "observed");
    }
    if (p.route === "UIA" && p.result === "fast-batch") {
      try {
        const r = JSON.parse(text.split("\nCommand exited")[0]);
        if (r.ok === true && r.command === "fast-batch" && r.steps?.length && r.steps.every((s: {ok: boolean}) => s.ok === true)) {
          this.bindVm(p.handle, this.vmRefs);
          return this.finish("verified");
        }
      } catch { /* incomplete receipt */ }
      return this.finish("uncertain");
    }
    if (p.route === "bound" || p.route === "clipboard") return this.finish(text.includes(`${p.result}:verified`) ? "verified" : "uncertain");
    return this.finish("observed");
  }
}
