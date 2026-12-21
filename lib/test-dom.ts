import { Window } from "happy-dom";

// The globals React DOM and the components read while mounted. bun runs test files in one process, so a mount test
// installs them for its own file and puts back whatever was there before.
const KEYS = [
  "window", "document", "navigator", "location", "Node", "Element", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement",
  "HTMLButtonElement", "Event", "KeyboardEvent", "MouseEvent", "PointerEvent", "FocusEvent", "InputEvent", "CompositionEvent",
  "MutationObserver", "ResizeObserver", "IntersectionObserver", "getComputedStyle", "matchMedia", "localStorage", "sessionStorage",
  "requestAnimationFrame", "cancelAnimationFrame",
] as const;

export interface MountedDom {
  window: Window;
  /** Puts back the previous globals and closes the window. */
  restore: () => Promise<void>;
}

export function installDom({ width = 1440, height = 900 } = {}): MountedDom {
  const window = new Window({ url: "http://127.0.0.1:30163/", width, height });
  const scope = globalThis as Record<string, unknown>;
  const saved = [...KEYS, "IS_REACT_ACT_ENVIRONMENT"].map((key) => [key, Object.getOwnPropertyDescriptor(scope, key)] as const);
  for (const key of KEYS) {
    const value = key === "window" ? window : (window as unknown as Record<string, unknown>)[key];
    Object.defineProperty(scope, key, { value: typeof value === "function" && /^[a-z]/.test(key) ? value.bind(window) : value, configurable: true, writable: true });
  }
  scope.IS_REACT_ACT_ENVIRONMENT = true;
  return {
    window,
    restore: async () => {
      await window.happyDOM.close();
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(scope, key, descriptor);
        else delete scope[key];
      }
    },
  };
}

/**
 * Runs `work` and lets React finish what it scheduled. A development React provides act(); the production build has none,
 * and a test run inherits NODE_ENV=production from a CUELO server's environment (git_finalize), so there the work runs
 * and the scheduler's macrotasks drain instead.
 */
export async function settle(work: () => unknown): Promise<void> {
  const { act } = (await import("react")) as { act?: (callback: () => Promise<void>) => Promise<void> };
  if (act) {
    await act(async () => {
      await work();
    });
    return;
  }
  await work();
  for (let turn = 0; turn < 3; turn++) await new Promise((done) => setTimeout(done, 0));
}

/** Types into a React-controlled field the way a browser does: the native value setter, then an input event. */
export function typeInto(field: HTMLInputElement | HTMLTextAreaElement, text: string): void {
  const prototype = Object.getPrototypeOf(field) as object;
  Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(field, text);
  field.dispatchEvent(new (field.ownerDocument.defaultView as unknown as typeof globalThis).Event("input", { bubbles: true }));
}

/** Dispatches a bubbling keydown, as a key press on the focused element does. */
export function pressKey(target: Element, key: string, init: KeyboardEventInit = {}): void {
  const view = target.ownerDocument.defaultView as unknown as typeof globalThis;
  target.dispatchEvent(new view.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
}
