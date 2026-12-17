import { fork, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const agentDir = process.env.PI_CODING_AGENT_DIR || process.env.OMP_AGENT_DIR;
const dir = process.env.OMP_DELEGATION_MODEL_DIR
  || join(agentDir ? dirname(agentDir) : join(homedir(), '.omp'), 'cache/delegation-router/minilm-2c4055b');
const guidance = {
  solo: 'Use Main alone for optional work.',
  owner: 'Consider one Maker owning the full eligible scope, only if Auto savings justify it. Otherwise stay solo.',
  parallel: 'Compare independent parallel scopes against solo and one owner. Split only if Auto savings justify it.',
};
type Route = keyof typeof guidance;

// An explicit assignment (including a prohibition) belongs to Main, not the classifier.
const assignment = /메이커|(?:서브|하위)\s*에이전트|에이전트\s*\d+\s*명|위임(?:해|하|하지|금지)|(?:혼자|단독으로|병렬로|병렬\s*처리|병렬\s*진행)|\b(?:makers?|sub[- ]?agents?|delegate|in parallel|solo)\b/iu;
let child: ChildProcess | undefined;
let ready = false, retryAt = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let turnTimer: ReturnType<typeof setTimeout> | undefined;
let pending: ((route: Route | undefined) => void) | undefined;
let onReady: (() => void) | undefined;

function stop(failed = true) {
  clearTimeout(timer);
  clearTimeout(turnTimer);
  const proc = child;
  child = undefined;
  ready = false;
  onReady = undefined;
  if (failed) retryAt = performance.now() + 60000;
  pending?.(undefined);
  pending = undefined;
  proc?.kill('SIGKILL');
}

export function warmDelegationRouter() {
  if (child || performance.now() < retryAt || !existsSync(join(dir, 'model_quantized.onnx')) || !existsSync(join(dir, 'tokenizer.json'))) return;
  try {
    const proc = child = fork(join(import.meta.dir, 'delegation-model.ts'), [dir], {
      execPath: process.execPath, execArgv: ['--no-install'], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    proc.unref();
    timer = setTimeout(stop, 10000);
    timer.unref();
    const lost = () => { if (child === proc) stop(); };
    proc.once('error', lost).once('exit', lost).once('disconnect', lost);
    proc.on('message', value => {
      if (child !== proc) return;
      clearTimeout(timer);
      clearTimeout(turnTimer);
      if (!ready && value === 'ready') {
        ready = true;
        if (onReady) {
          const send = onReady;
          onReady = undefined;
          send();
          return;
        }
      } else if (pending && (value === 'solo' || value === 'owner' || value === 'parallel' || value === 'abstain')) {
        pending(value === 'abstain' ? undefined : value);
        pending = undefined;
      } else { stop(); return; }
      timer = setTimeout(() => stop(false), 300000);
      timer.unref();
    });
  } catch { stop(); }
}

export async function delegationHint(text: string) {
  if (assignment.test(text)) return undefined;
  warmDelegationRouter();
  if (!child) return undefined;
  // Busy, over-long, timed-out or failed classification injects nothing: the original Auto decision stays.
  let route: Route | undefined;
  if (!pending && text.length <= 2048) {
    route = await new Promise<Route | undefined>(resolve => {
      pending = resolve;
      const send = () => {
        clearTimeout(turnTimer);
        timer = setTimeout(() => stop(true), 150);
        try { child!.send(text); } catch { stop(); }
      };
      if (ready) {
        clearTimeout(timer);
        send();
      } else {
        onReady = send;
        // A turn that arrives during warmup gives up without killing the worker, whose 10 s warmup may still finish.
        turnTimer = setTimeout(() => {
          if (pending !== resolve) return;
          pending = undefined;
          onReady = undefined;
          resolve(undefined);
        }, 1200);
      }
    });
  }
  if (!route) return undefined;
  return {
    customType: 'cuelo-auto-route', display: false, attribution: 'agent' as const, details: { route },
    content: `This turn only, unless the user specified how to divide work: ${guidance[route]} Keep all required checks and safety gates.`,
  };
}
