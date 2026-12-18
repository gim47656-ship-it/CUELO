import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { Ready, Run } from "./setup";

// 화면 OCR 워커는 호출 사이에 살아 있다. 요청은 한 번에 하나씩 JSONL로 보내고,
// 120초 제한·유휴 종료·중단/종료 정리·비정상 종료 뒤 재기동을 여기서 맡는다.
// 실패한 요청(특히 클릭)은 다시 보내지 않는다. 다음 호출은 새 워커에서 시작한다.

export type WorkerResult = Run & { failedStep?: number };

interface Job {
  ready: Ready;
  params: object;
  signal?: AbortSignal;
  resolve: (result: WorkerResult) => void;
  done: boolean;
  onAbort?: () => void;
}

interface ActiveRequest {
  job: Job;
  settled: boolean;
  timer?: ReturnType<typeof setTimeout>;
  finish(result: WorkerResult, kill: boolean): Promise<void>;
}

const failure = (stderr: string): WorkerResult => ({ code: -1, stdout: "", stderr });

export class ScreenWorker {
  private readonly env: NodeJS.ProcessEnv;
  private readonly idleMs: number;
  private readonly script: string;
  private readonly timeoutMs: number;
  private readonly killGraceMs: number;
  private child?: ChildProcessWithoutNullStreams;
  private workerKey?: string;
  private active?: ActiveRequest;
  private readonly queue: Job[] = [];
  private running = false;
  private stopping?: Promise<void>;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private stdoutBuffer = "";
  private stdoutDecoder = new StringDecoder("utf8");
  private stderrDecoder = new StringDecoder("utf8");
  private workerStderr = "";

  constructor(
    env: Record<string, string | undefined>,
    idleMs = 60_000,
    script = join(import.meta.dir, "screen_find.py"),
    timeoutMs = 120_000,
    killGraceMs = 2_000,
  ) {
    this.env = env as NodeJS.ProcessEnv;
    this.idleMs = idleMs;
    this.script = script;
    this.timeoutMs = timeoutMs;
    this.killGraceMs = killGraceMs;
  }

  run(ready: Ready, params: object, signal?: AbortSignal): Promise<WorkerResult> {
    if (signal?.aborted) return Promise.resolve(failure("lab_screen_find worker: aborted"));
    return new Promise<WorkerResult>((resolve) => {
      const job: Job = { ready, params, signal, resolve, done: false };
      if (signal) {
        job.onAbort = () => {
          if (job.done) return;
          const active = this.active;
          if (active && active.job === job) {
            if (!active.settled) void active.finish(failure("lab_screen_find worker: aborted"), true);
            return;
          }
          const index = this.queue.indexOf(job);
          if (index >= 0) {
            this.queue.splice(index, 1);
            this.settleJob(job, failure("lab_screen_find worker: aborted"));
          }
        };
        signal.addEventListener("abort", job.onAbort, { once: true });
      }
      this.queue.push(job);
      void this.pump();
    });
  }

  close(): void {
    this.clearIdle();
    for (const job of this.queue.splice(0)) this.settleJob(job, failure("lab_screen_find worker: closed"));
    const active = this.active;
    if (active && !active.settled) {
      void active.finish(failure("lab_screen_find worker: closed"), true);
    } else if (!active) {
      void this.terminateChild();
    }
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.clearIdle();
    try {
      while (this.queue.length > 0) {
        if (this.stopping) await this.stopping;
        const job = this.queue.shift();
        if (!job || job.done) continue;
        if (job.signal?.aborted) {
          this.settleJob(job, failure("lab_screen_find worker: aborted"));
          continue;
        }
        let result: WorkerResult;
        try {
          result = await this.execute(job);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          result = failure(`lab_screen_find worker: ${message}`);
          await this.terminateChild();
        }
        this.settleJob(job, result);
      }
    } finally {
      this.running = false;
      if (this.queue.length > 0) void this.pump();
      else this.scheduleIdle();
    }
  }

  private execute(job: Job): Promise<WorkerResult> {
    const { promise, resolve } = Promise.withResolvers<WorkerResult>();
    const active: ActiveRequest = {
      job,
      settled: false,
      finish: async (result, kill) => {
        if (active.settled) return;
        active.settled = true;
        if (active.timer) clearTimeout(active.timer);
        if (kill) await this.terminateChild();
        if (this.active === active) this.active = undefined;
        resolve(result);
      },
    };
    this.active = active;
    active.timer = setTimeout(() => {
      void active.finish(failure(`lab_screen_find worker: timed out after ${this.timeoutMs}ms`), true);
    }, this.timeoutMs);
    let line: string;
    try {
      const serialized = JSON.stringify(job.params);
      if (typeof serialized !== "string") throw new Error("params are not JSON serializable");
      line = serialized;
    } catch (error) {
      void active.finish(failure(`lab_screen_find worker: ${error instanceof Error ? error.message : String(error)}`), false);
      return promise;
    }
    if (active.settled) return promise;
    if (job.signal?.aborted) {
      void active.finish(failure("lab_screen_find worker: aborted"), true);
      return promise;
    }
    void this.dispatch(active, job, line);
    return promise;
  }

  private async dispatch(active: ActiveRequest, job: Job, line: string): Promise<void> {
    try {
      if (this.stopping) await this.stopping;
      if (active.settled) return;
      const key = `${job.ready.python}\u0000${job.ready.modelsDir}`;
      if (this.child && this.workerKey !== key) {
        await this.terminateChild();
        if (active.settled) return;
      }
      const child = this.child ?? this.startWorker(job.ready, key);
      child.stdin.write(`${line}\n`);
    } catch (error) {
      void active.finish(failure(`lab_screen_find worker: ${error instanceof Error ? error.message : String(error)}`), true);
    }
  }

  private settleJob(job: Job, result: WorkerResult): void {
    if (job.done) return;
    job.done = true;
    if (job.signal && job.onAbort) job.signal.removeEventListener("abort", job.onAbort);
    job.resolve(result);
  }

  private startWorker(ready: Ready, key: string): ChildProcessWithoutNullStreams {
    this.stdoutBuffer = "";
    this.workerStderr = "";
    this.stdoutDecoder = new StringDecoder("utf8");
    this.stderrDecoder = new StringDecoder("utf8");
    const child = spawn(ready.python, ["-B", "-u", this.script, "--models", ready.modelsDir, "--worker"], {
      env: this.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.workerKey = key;
    child.stdout.on("data", (chunk: Buffer) => this.handleStdout(child, chunk));
    child.stderr.on("data", (chunk: Buffer) => this.handleStderr(child, chunk));
    child.on("close", (code, signal) => this.handleExit(child, code, signal));
    child.on("error", (error) => this.failWorker(child, `lab_screen_find worker failed to start: ${error.message}`));
    child.stdin.on("error", (error) => this.failWorker(child, `lab_screen_find worker stdin failed: ${error.message}`));
    return child;
  }

  private handleStdout(child: ChildProcessWithoutNullStreams, chunk: Buffer): void {
    if (this.child !== child) return;
    this.stdoutBuffer += this.stdoutDecoder.write(chunk);
    let newline = this.stdoutBuffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.stdoutBuffer.slice(0, newline).replace(/\r$/, "");
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (line.trim()) this.handleReply(line);
      newline = this.stdoutBuffer.indexOf("\n");
    }
  }

  private handleReply(line: string): void {
    const active = this.active;
    if (!active || active.settled) return;
    let reply: unknown;
    let invalid = "";
    try {
      reply = JSON.parse(line);
    } catch {
      invalid = "not JSON";
    }
    if (!invalid) {
      const data = reply as Record<string, unknown> | null;
      if (!data || typeof data !== "object" || Array.isArray(data)) invalid = "not an object";
      else if (!Number.isInteger(data.code)) invalid = "code must be an integer";
      else if (typeof data.stdout !== "string") invalid = "stdout must be a string";
      else if (typeof data.stderr !== "string") invalid = "stderr must be a string";
      else if (data.failedStep !== undefined && !Number.isInteger(data.failedStep)) invalid = "failedStep must be an integer";
    }
    if (invalid) {
      // 응답 원문에는 OCR한 화면 글자가 들어 있을 수 있으므로 오류에 싣지 않는다.
      void active.finish(failure(`lab_screen_find worker: invalid reply (${invalid})`), true);
      return;
    }
    const data = reply as { code: number; stdout: string; stderr: string; failedStep?: number };
    const result: WorkerResult = { code: data.code, stdout: data.stdout, stderr: data.stderr };
    if (data.failedStep !== undefined) result.failedStep = data.failedStep;
    void active.finish(result, false);
  }

  private handleStderr(child: ChildProcessWithoutNullStreams, chunk: Buffer): void {
    if (this.child !== child) return;
    this.workerStderr += this.stderrDecoder.write(chunk);
    if (this.workerStderr.length > 8_000) this.workerStderr = this.workerStderr.slice(-8_000);
  }

  private handleExit(child: ChildProcessWithoutNullStreams, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.child !== child) return;
    this.child = undefined;
    this.workerKey = undefined;
    this.clearIdle();
    const active = this.active;
    if (!active || active.settled) return;
    const detail = this.workerStderr.trim().slice(-400);
    const why = `worker exited before replying (code ${code ?? "null"}, signal ${signal ?? "null"})`;
    void active.finish(failure(`lab_screen_find ${why}${detail ? `: ${detail}` : ""}`), false);
  }

  private failWorker(child: ChildProcessWithoutNullStreams, message: string): void {
    if (this.child !== child) return;
    const active = this.active;
    if (active && !active.settled) {
      void active.finish(failure(message), true);
      return;
    }
    void this.terminateChild();
  }

  private terminateChild(): Promise<void> {
    const child = this.child;
    if (!child) return this.stopping ?? Promise.resolve();
    this.child = undefined;
    this.workerKey = undefined;
    const promise = new Promise<void>((resolve) => {
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      let finished = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (finished) return;
        finished = true;
        if (killTimer) clearTimeout(killTimer);
        resolve();
      };
      child.once("exit", finish);
      child.once("close", finish);
      child.once("error", finish);
      try {
        child.kill("SIGTERM");
      } catch {
        finish();
        return;
      }
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          finish();
        }
      }, this.killGraceMs);
      try {
        child.stdin.end();
      } catch {
        // 이미 닫힌 파이프는 종료 신호만으로 정리한다.
      }
    });
    let tracked: Promise<void>;
    tracked = promise.finally(() => {
      if (this.stopping === tracked) this.stopping = undefined;
    });
    this.stopping = tracked;
    return tracked;
  }

  private scheduleIdle(): void {
    this.clearIdle();
    if (!this.child || this.active || this.queue.length > 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.active || this.queue.length > 0) return;
      void this.terminateChild();
    }, this.idleMs);
  }

  private clearIdle(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }
}
