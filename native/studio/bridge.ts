// The platform adapters keep credentials, SDK objects and operating-system
// handles out of the view. A key is opaque and unique across accounts/hosts.
export interface StudioSession {
  key: string;
  title: string;
  project?: string;
  projectKey?: string;
  host?: string;
  time?: string;
  subtitle?: string;
  running?: boolean;
  waiting?: boolean;
  pinned?: boolean;
  unread?: boolean;
}

export interface StudioMessage {
  id: string;
  role: "user" | "assistant" | "tool" | "system" | "error" | "thinking";
  text: string;
  /** Only the question rail uses this shorter label. Copy and search still read text. */
  questionPreview?: string;
  /** Shown instead of a long automatic notice until expanded. The body stays searchable and copyable. */
  foldPreview?: string;
  label?: string;
  time?: string;
  live?: boolean;
  /** Optional command to inspect a rich object (file, image, diff, tool output). */
  detail?: string;
}

export interface StudioTool {
  id: string;
  label: string;
  hint?: string;
  shortcut?: string;
  place?: "toolbar" | "menu" | "composer" | "sidebar" | "inspector";
  /** A child is visible only in its parent's picker. IDs are never row offsets. */
  group?: string;
  chosen?: boolean;
  /** Result of a host-side history query, never a permanent command. */
  searchQuery?: string;
  disabled?: boolean;
}

export interface StudioPalette {
  canvas: string;
  rail: string;
  field: string;
  raised: string;
  ink: string;
  muted: string;
  alert?: string;
}

export interface StudioArt {
  /** These are the adapter's static theme assets, never chat or model URLs. */
  image?: string;
  background?: string;
  portrait?: string;
  title?: string;
  subtitle?: string;
  imageTool?: string;
  portraitTool?: string;
}

/** Providers return data only. The Rune editor retains the original token,
 * caret and ticket; cursor is a UTF-16 offset within insert. */
export interface StudioCompletion {
  ticket: string;
  items: { label: string; hint?: string; insert: string; cursor?: number; command?: string }[];
  notice?: string;
  retry?: boolean;
}

export interface StudioFrame {
  title: string;
  locale?: string;
  dark?: boolean;
  accent?: string;
  palette?: StudioPalette;
  art?: StudioArt;
  mode?: string;
  branch?: string;
  usage?: { label: string; fraction?: number };
  inspector?: {
    title: string;
    rows: { label: string; value?: string; tool?: string }[];
    /** A bounded, display-safe page. Documents cannot launch links or fetch images. */
    block?: { kind: "code" | "diff" | "markdown" | "text"; text: string; language?: string };
  }[];
  openInspector?: boolean;
  status?: string;
  error?: string;
  /** An enabled command in this frame that can recover the indicated error. */
  recovery?: { label: string; tool: string };
  /** A single native window activation requested by a tray or deep link. */
  raise?: boolean;
  loading?: boolean;
  canSearch?: boolean;
  canComplete?: boolean;
  completion?: StudioCompletion;
  escapeStops?: boolean;
  escapeTool?: string;
  /** null for a host dashboard. Supply a stable draft key for a new conversation. */
  active: string | null;
  sessions: StudioSession[];
  messages: StudioMessage[];
  heading?: string;
  context?: string;
  draft?: string;
  /** Compare-and-set an SDK edit without replacing newer keyboard input. */
  draftPatch?: { before: string; after: string; cursor?: number };
  touch?: boolean;
  steerOnEnter?: boolean;
  canSteer?: boolean;
  canSendFiles?: boolean;
  attachments?: { id: string; label: string; hint?: string; pending?: boolean; error?: string; removable?: boolean }[];
  placeholder?: string;
  model?: string;
  running?: boolean;
  canSend?: boolean;
  canStop?: boolean;
  canQueue?: boolean;
  queued?: string[];
  /** Desktop only. A present list enables durable, per-ticket text reservations. */
  outbox?: { ticket: string; text: string }[];
  tools: StudioTool[];
  question?: {
    id: string; title: string; text: string; choices: { id: string; label: string; local?: boolean }[];
    escapeCancels?: boolean;
    input?: {
      placeholder: string; submit: string; prefill?: string; multiline?: boolean;
      allowEmpty?: boolean; enterSubmits?: boolean;
    };
    ask?: {
      timed?: boolean;
      /** Ordered SDK form snapshots. Plain ask activity never carries answers. */
      form?: boolean;
      questions: {
        id: string; header?: string; question: string; multi?: boolean; recommended?: number;
        required?: boolean; initial?: number[]; other?: boolean; select?: boolean;
        prefill?: string; placeholder?: string; multiline?: boolean;
        options: { label: string; description?: string; preview?: string; disabled?: boolean }[];
      }[];
    };
  } | null;
  /** Acknowledge the exact send ticket. Keep an uncertain outcome explicit. */
  delivery?: { ticket: string; ok: boolean; error?: string } | null;
}

export type StudioAction =
  | { type: "focus"; key: string; focused: boolean }
  | { type: "open"; key: string }
  | { type: "search"; key: string; query: string }
  | { type: "complete"; key: string; ticket: string; kind: "slash" | "file" | "history" | "prompt"; query: string; quoted: boolean; start: number; end: number }
  | { type: "dismissFiles"; key: string; ticket: string }
  | { type: "pick"; key: string; ticket: string; command: string }
  | { type: "back" | "new" | "reload" | "stop"; key: string }
  | { type: "draft"; key: string; text: string }
  | { type: "reserve"; key: string; ticket: string; text: string }
  | { type: "recall"; key: string; ticket: string }
  | { type: "retire"; key: string; ticket: string }
  | { type: "send"; key: string; text: string; ticket: string; queue: boolean; steer?: boolean; attachmentIds?: string[]; reserved?: boolean }
  | { type: "removeAttachment"; key: string; id: string }
  | { type: "tool"; key: string; id: string }
  | { type: "answer"; key: string; id: string; choice: string; text?: string;
      answers?: { id: string; selected: number[]; custom?: string }[] }
  | { type: "detail"; key: string; id: string }
  | { type: "link"; key: string; url: string };

export interface StudioHandle {
  update(frame: StudioFrame): void;
  back(): void;
  unmount(): void;
}

interface Island {
  update(json: string): void;
  event(event: Event): void;
  take_draft(ticket: string): void;
  resize(dark: boolean, refresh: boolean): void;
  actions(): string[];
  copy_text(): string | undefined;
  copy_failed(manualSelection: boolean): void;
  unmount(): void;
  free(): void;
}
interface Module {
  default(): Promise<unknown>;
  mount_rune_island(host: HTMLElement, json: string, dark: boolean): Island;
}

let boot: Promise<Module> | undefined;
async function load() {
  const url = new URL("/studio/studio.js", document.baseURI);
  const renderer: Module = await import(/* webpackIgnore: true */ /* @vite-ignore */ url.href);
  await renderer.default();
  return renderer;
}

function rendererReady() {
  return boot ??= load().catch(error => { boot = undefined; throw error; });
}

export async function warmStudio(): Promise<void> {
  await rendererReady();
}

function unchanged(a: StudioMessage | undefined, b: StudioMessage | undefined) {
  if (!a || !b) return false;
  return a === b || a.id === b.id && a.role === b.role && a.text === b.text && a.live === b.live &&
    a.questionPreview === b.questionPreview && a.foldPreview === b.foldPreview &&
    a.label === b.label && a.detail === b.detail && a.time === b.time;
}

/** Rows and tools hold only primitive fields. A session change rebuilds their
 * arrays, usually with the same contents. */
function sameRows<T extends object>(a: readonly T[] | undefined, b: readonly T[]) {
  if (a === b) return true;
  return a?.length === b.length && b.every((row, i) => {
    const old = a[i];
    if (old === row) return true;
    for (const key in row) if (old[key] !== row[key]) return false;
    for (const key in old) if (!(key in row)) return false;
    return true;
  });
}

/** One encoder per ordered connection. Only encode at the point of actual write,
 * after backpressure/coalescing. Published records are immutable snapshots. */
export function studioEncoder() {
  let previous: StudioFrame | undefined;
  return (frame: StudioFrame, touch?: boolean): string => {
    let prefix = 0;
    const prior = previous?.active === frame.active ? previous : undefined;
    if (prior) {
      const end = Math.min(prior.messages.length, frame.messages.length);
      if (prior.messages === frame.messages) prefix = end;
      else while (prefix < end && unchanged(prior.messages[prefix], frame.messages[prefix])) prefix++;
    }
    // The list and the tools do not belong to a conversation. Messages do.
    const reuse = frame.sessions.length > 0 && sameRows(previous?.sessions, frame.sessions);
    const reuseTools = frame.tools.length > 0 && sameRows(previous?.tools, frame.tools);
    const json = JSON.stringify({
      ...frame, touch: frame.touch ?? touch,
      completion: frame.completion === prior?.completion ? undefined : frame.completion,
      sessions: reuse ? [] : frame.sessions, keepSessions: reuse || undefined,
      tools: reuseTools ? [] : frame.tools, keepTools: reuseTools || undefined,
      messages: prefix ? frame.messages.slice(prefix) : frame.messages, keepMessages: prefix || undefined,
    });
    previous = frame;
    return json;
  };
}

/** A send can release its editor synchronously once the host takes ownership
 * of that exact draft. Its eventual delivery is separate from that handoff. */
export async function mountStudio(
  host: HTMLElement, initial: StudioFrame, onAction: (action: StudioAction, takeDraft?: () => void) => void,
  offerSelection: (text: string) => boolean,
): Promise<StudioHandle> {
  const renderer = await rendererReady();
  if (!host.isConnected) throw new Error("Workspace closed before renderer startup");
  const coarse = window.matchMedia("(pointer: coarse)");
  let encode = studioEncoder();
  const scheme = window.matchMedia("(prefers-color-scheme: dark)");
  const handle = renderer.mount_rune_island(host, encode(initial, coarse.matches), scheme.matches);
  const controller = new AbortController();
  const { signal } = controller;
  let active = true;
  let repaint = 0;
  let session = initial.active;
  let copyRequest = 0;
  const writeClipboard = async (text: string) => {
    const request = ++copyRequest;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Never show an older rejection over a new copy, session or renderer.
      if (active && request === copyRequest) handle.copy_failed(offerSelection(text));
    }
  };
  // A host callback may change the active session or destroy this island.
  // Enter JS only once the Rust transaction has released its mutable borrow.
  const flush = () => {
    const copy = handle.copy_text();
    if (copy !== undefined) void writeClipboard(copy);
    for (const json of handle.actions()) {
      if (!active) break;
      const action: StudioAction = JSON.parse(json);
      if (action.type !== "send") {
        onAction(action);
        continue;
      }
      let available = true;
      try {
        onAction(action, () => {
          if (!active || !available) throw new Error("Draft handoff expired");
          available = false;
          handle.take_draft(action.ticket);
        });
      } finally {
        available = false;
      }
    }
  };
  const forward = (event: Event) => {
    if (!active) return;
    try { handle.event(event); }
    catch (error) {
      host.dispatchEvent(new Event("runepanic", { bubbles: true }));
      throw error;
    }
    flush();
  };
  const resize = () => {
    if (active) { handle.resize(scheme.matches, false); flush(); }
  };
  const observer = new ResizeObserver(resize);
  observer.observe(host);
  scheme.addEventListener("change", resize, { signal });
  window.addEventListener("studio-syntax-ready", () => {
    if (!repaint) repaint = requestAnimationFrame(() => {
      repaint = 0;
      if (active) { handle.resize(scheme.matches, true); flush(); }
    });
  }, { signal });
  window.addEventListener("keydown", forward, { capture: true, signal });
  for (const type of ["focus", "blur"]) window.addEventListener(type, forward, { signal });
  for (const type of ["click", "input", "compositionstart", "compositionend", "selectionchange"]) host.addEventListener(type, forward, { signal });
  host.addEventListener("scroll", forward, { capture: true, passive: true, signal });
  host.dispatchEvent(new Event("runepresent"));
  flush();
  return {
    update(frame) {
      if (!active) return;
      if (frame.active !== session) {
        session = frame.active;
        copyRequest++;
      }
      try {
        handle.update(encode(frame, coarse.matches));
      } catch (error) {
        // Neither the previous nor the rejected snapshot is a safe prefix
        // after a parse/paint failure. The next update must be a full frame.
        encode = studioEncoder();
        throw error;
      }
      flush();
    },
    back() { if (active) { handle.update('{"navigation":"back"}'); flush(); } },
    unmount() {
      if (!active) return;
      active = false;
      controller.abort();
      observer.disconnect();
      if (repaint) cancelAnimationFrame(repaint);
      try { handle.unmount(); } finally { handle.free(); }
    },
  };
}
