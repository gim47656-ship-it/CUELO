import { fork, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { cache, names, release } from './release';
import { compactStep, judgeText, packable, type Input } from './input';
import { decide, type Bounds, type Verdict } from './ladder';
export type { Input, Step, Turn } from './input';
export type { Bounds, Effort, Verdict } from './ladder';

/** No I/O at construction. Only session turns wait for a cold host.
 * Call warmup() in the background ahead of the first request, dispose() on close. */
export function createJudge(root = cache) {
  let child: ChildProcess | undefined, ready = false, closed = false, retryAt = 0;
  let compact = false;
  const dir = join(root, release);
  const installed = () => names.every(name => existsSync(join(dir, name)));
  let active: Promise<Verdict | null> | undefined;
  let queued: AbortController | undefined;
  let warming: Promise<boolean> | undefined, loaded: ((ok: boolean) => void) | undefined;
  let pending: ((p: number[] | null) => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function stop(retry: boolean) {
    const proc = child;
    child = undefined; ready = false; warming = undefined;
    clearTimeout(timer);
    if (retry) retryAt = performance.now() + 60000;
    loaded?.(false); loaded = undefined; pending?.(null); pending = undefined;
    proc?.kill('SIGKILL');
  }
  function idle() { timer = setTimeout(() => stop(false), 300000); timer.unref(); }
  function warmup(): Promise<boolean> {
    if (closed || performance.now() < retryAt || (!child && !installed())) return Promise.resolve(false);
    if (ready) return Promise.resolve(true);
    if (warming) return warming;
    const promise = warming = new Promise<boolean>(resolve => { loaded = resolve; });
    try {
      const proc = child = fork(join(import.meta.dir, 'host.ts'), [dir], {
        execPath: process.execPath, execArgv: ['--no-install'], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
      proc.unref();
      timer = setTimeout(() => stop(true), 30000);
      const lost = () => { if (proc === child) stop(true); };
      proc.once('exit', lost).once('error', lost).once('disconnect', lost);
      proc.on('message', msg => {
        if (proc !== child) return;
        clearTimeout(timer);
        if (!ready && (msg === 'ready' || msg === 'compact')) {
          compact = msg === 'compact';
          ready = true; loaded?.(true); loaded = undefined; warming = undefined;
        } else if (ready && pending) {
          const finish = pending; pending = undefined;
          finish(Array.isArray(msg) ? msg : null);
        } else { stop(true); return; }
        idle();
      });
    } catch { stop(true); }
    return promise;
  }
  function infer(input: Input, bounds: Bounds, timeoutMs: number, liveStep = false): Promise<Verdict | null> | undefined {
    const deadline = performance.now() + timeoutMs;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647 || !child || !ready || pending) return;
    if (!packable(input)) return;
    const text = liveStep && 'step' in input && (compact || input.failed) ? compactStep(input) : judgeText(input);
    const remaining = deadline - performance.now();
    if (remaining <= 0) return;
    const result = new Promise<Verdict | null>(resolve => {
      clearTimeout(timer);
      pending = p => resolve(p && performance.now() < deadline ? decide(p, bounds) : null);
      // Drop this generation, not just its promise: a stuck inference cannot
      // occupy the slot forever or publish a stale response into a later ask.
      timer = setTimeout(() => stop(false), Math.ceil(remaining));
      try { child!.send(text); } catch { stop(true); }
    });
    active = result;
    void result.then(() => { if (active === result) active = undefined; });
    return result;
  }
  async function judge(input: Input, bounds: Bounds, timeoutMs?: number): Promise<Verdict | null> {
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647)) return null;
    if (!ready) {
      const deadline = performance.now() + 4000;
      const startup = warmup();
      // Session turns include prev even on the first message. Stateless
      // reviewers omit it and must never wait behind a session or cold start.
      if (!('prev' in input) || queued) return null;
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) return null;
      let limit: ReturnType<typeof setTimeout> | undefined;
      try {
        const expired = new Promise<false>(resolve => { limit = setTimeout(() => resolve(false), remaining); });
        // After a stall, ready IPC can beat an overdue timer. Don't let an
        // expired turn take the only inference slot from a newer waiter.
        if (!await Promise.race([startup, expired]) || performance.now() >= deadline) return null;
      } finally {
        clearTimeout(limit);
      }
    }
    if (queued) return null;
    // Keep full context for session turns. A slow CPU can need more than
    // 500 ms for all 256 tokens; explicit deadlines and reviewers never widen.
    return infer(input, bounds, timeoutMs ?? (compact && 'prev' in input ? 1000 : 500)) ?? null;
  }

  /**
   * The newest queued step supersedes an older waiter. An inference already
   * inside ONNX drains normally, so dropping a result never cools the host.
   * Absence is synchronous: callers must not wait for a nonexistent model.
   */
  function startStep(build: () => Input, bounds: Bounds, signal: AbortSignal): Promise<Verdict | null> | undefined {
    if (closed || signal.aborted || performance.now() < retryAt || (!child && !installed())) return;
    queued?.abort();
    const run = () => infer(build(), bounds, 500, true)?.then(verdict => signal.aborted ? null : verdict);
    if (ready && !active) return run();
    const slot = queued = new AbortController();
    const canceled = AbortSignal.any([signal, slot.signal]);
    const work = ready ? active! : warmup();
    return new Promise(resolve => {
      const abort = () => {
        if (queued === slot) queued = undefined;
        resolve(null);
      };
      canceled.addEventListener('abort', abort, { once: true });
      void work.then(() => {
        canceled.removeEventListener('abort', abort);
        if (canceled.aborted || queued !== slot) return;
        queued = undefined;
        try { resolve(ready ? run() ?? null : null); }
        catch { resolve(null); }
      });
    });
  }

  return { warmup, judge, startStep, hasWeights: installed, get compact() { return compact; },
    dispose() { closed = true; queued?.abort(); stop(false); } };
}
