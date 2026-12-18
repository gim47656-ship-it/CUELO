import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Ready } from "../../cuelo-plugins/screen-fast-path/setup";
import { ScreenWorker } from "../../cuelo-plugins/screen-fast-path/worker";

const PYTHON = Bun.which("python3") ?? Bun.which("python");
// sys.orig_argv로 -B -u 전달을 확인하므로 3.10 이상만 쓴다. 없거나 오래된 파이썬이면 이 묶음은 건너뛴다.
const PYTHON_SUPPORTED = (() => {
  if (!PYTHON) return false;
  const probe = Bun.spawnSync([PYTHON, "-c", "import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)"], {
    stdout: "ignore",
    stderr: "ignore",
  });
  return probe.exitCode === 0;
})();

// 실제 파이썬 프로세스를 띄우는 시험용 워커. 요청에 담긴 mode로 정상 응답·실패·크래시·지연·SIGTERM 무시를 흉내 낸다.
const FAKE_WORKER = `import json, os, signal, sys, time

def reply(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\\n")
    sys.stdout.flush()

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    log_path = os.environ.get("WORKER_REQUEST_LOG")
    if log_path:
        with open(log_path, "a", encoding="utf-8") as f:
            f.write(json.dumps(req, ensure_ascii=False) + "\\n")
    mode = req.get("mode", "ok")
    marker = req.get("marker")
    if mode == "crash":
        os._exit(7)
    if mode == "garbage":
        sys.stdout.write("not json SECRET-FRAME-TEXT\\n")
        sys.stdout.flush()
        continue
    if mode == "malformed":
        reply({"code": 0, "stdout": None, "stderr": {"message": "failed"}})
        continue
    if mode == "hang":
        if marker:
            with open(marker, "w") as f:
                f.write(str(os.getpid()))
        time.sleep(30)
    if mode == "slow":
        if marker:
            with open(marker, "w") as f:
                f.write(str(os.getpid()))
        time.sleep(float(req.get("seconds", 5)))
    if mode == "ignore-term":
        def on_term(signum, frame):
            with open(marker + ".term", "w") as f:
                f.write(str(os.getpid()))
        signal.signal(signal.SIGTERM, on_term)
        if marker:
            with open(marker, "w") as f:
                f.write(str(os.getpid()))
        time.sleep(30)
    if mode == "failed":
        reply({"code": 4, "stdout": req.get("stdout", "partial"), "stderr": req.get("stderr", "click failed"), "failedStep": req.get("failedStep", 0)})
        continue
    out = json.dumps({
        "pid": os.getpid(),
        "orig_argv": sys.orig_argv[1:],
        "dont_write_bytecode": bool(sys.flags.dont_write_bytecode),
        "env": os.environ.get("WORKER_TEST_ENV"),
        "requests": req,
    }, ensure_ascii=False)
    if req.get("reply_stdout") is not None:
        out = str(req["reply_stdout"])
    reply({"code": int(req.get("code", 0)), "stdout": out, "stderr": str(req.get("reply_stderr", ""))})
    if req.get("exit_after_reply"):
        os._exit(0)
`;

const scratch: string[] = [];
const workers: ScreenWorker[] = [];

afterEach(() => {
  for (const worker of workers.splice(0)) worker.close();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "screen-worker-"));
  scratch.push(dir);
  return dir;
}

function writeScript(dir: string): string {
  const script = join(dir, "fake_worker.py");
  writeFileSync(script, FAKE_WORKER);
  return script;
}

function makeReady(dir: string): Ready {
  return { python: PYTHON ?? "python3", modelsDir: join(dir, "models"), steps: [] };
}

function envFor(dir: string, extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    ...process.env,
    WORKER_TEST_ENV: "provided",
    WORKER_REQUEST_LOG: join(dir, "requests.log"),
    ...extra,
  };
}

function createWorker(
  env: Record<string, string | undefined>,
  idleMs: number,
  script: string,
  timeoutMs?: number,
  killGraceMs?: number,
): ScreenWorker {
  const worker = new ScreenWorker(env, idleMs, script, timeoutMs, killGraceMs);
  workers.push(worker);
  return worker;
}

function requestLog(dir: string): Record<string, unknown>[] {
  const path = join(dir, "requests.log");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitFor(predicate: () => boolean, ms = 3_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(10);
  }
  throw new Error("timed out waiting for condition");
}

async function waitDead(pid: number, ms = 3_000): Promise<void> {
  await waitFor(() => !alive(pid), ms);
}

async function waitMarker(path: string): Promise<number> {
  let pid = 0;
  await waitFor(() => {
    if (!existsSync(path)) return false;
    const text = readFileSync(path, "utf8").trim();
    if (!text) return false;
    pid = Number(text);
    return Number.isInteger(pid) && pid > 0;
  });
  return pid;
}

const describeWorker = PYTHON_SUPPORTED ? describe : describe.skip;
const testPosix = process.platform === "win32" ? test.skip : test;

describeWorker("ScreenWorker protocol and lifecycle", () => {
  test("spawns python with -B -u and the worker args, forwards env, and reuses one process", async () => {
    const dir = tempDir();
    const script = writeScript(dir);
    const ready = makeReady(dir);
    const worker = createWorker(envFor(dir), 60_000, script);

    const first = await worker.run(ready, { tag: "one" });
    expect(first.code).toBe(0);
    expect(first.stderr).toBe("");
    expect("failedStep" in first).toBe(false);
    const payload = JSON.parse(first.stdout) as {
      pid: number;
      orig_argv: string[];
      dont_write_bytecode: boolean;
      env: string;
      requests: unknown;
    };
    expect(payload.requests).toEqual({ tag: "one" });
    expect(payload.orig_argv).toEqual(["-B", "-u", script, "--models", ready.modelsDir, "--worker"]);
    expect(payload.dont_write_bytecode).toBe(true);
    expect(payload.env).toBe("provided");
    expect(existsSync(join(dir, "__pycache__"))).toBe(false);

    const second = await worker.run(ready, { tag: "two" });
    expect(second.code).toBe(0);
    expect((JSON.parse(second.stdout) as { pid: number }).pid).toBe(payload.pid);
    expect(requestLog(dir)).toEqual([{ tag: "one" }, { tag: "two" }]);

    worker.close();
    await waitDead(payload.pid);
  });

  test("returns failedStep and failure output without replaying the request", async () => {
    const dir = tempDir();
    const script = writeScript(dir);
    const ready = makeReady(dir);
    const worker = createWorker(envFor(dir), 60_000, script);

    const first = await worker.run(ready, { tag: "one" });
    const pid = (JSON.parse(first.stdout) as { pid: number }).pid;
    const failedParams = { mode: "failed", failedStep: 2, click: "OK" };
    const failed = await worker.run(ready, failedParams);
    expect(failed).toEqual({ code: 4, stdout: "partial", stderr: "click failed", failedStep: 2 });
    expect(requestLog(dir)).toEqual([{ tag: "one" }, failedParams]);

    const next = await worker.run(ready, { tag: "next" });
    expect(next.code).toBe(0);
    expect((JSON.parse(next.stdout) as { pid: number }).pid).toBe(pid);
    expect(requestLog(dir)).toEqual([{ tag: "one" }, failedParams, { tag: "next" }]);

    worker.close();
    await waitDead(pid);
  });

  test("recovers after an abnormal exit without replaying the crashed click", async () => {
    const dir = tempDir();
    const script = writeScript(dir);
    const ready = makeReady(dir);
    const worker = createWorker(envFor(dir), 60_000, script);

    const first = await worker.run(ready, { tag: "one" });
    const pid1 = (JSON.parse(first.stdout) as { pid: number }).pid;
    const crashParams = { mode: "crash", click: "OK" };
    const crashed = await worker.run(ready, crashParams);
    expect(crashed.code).toBe(-1);
    expect(crashed.stderr).toContain("exited before replying");
    expect(crashed.stderr).toContain("code 7");
    await waitDead(pid1);
    expect(requestLog(dir)).toEqual([{ tag: "one" }, crashParams]);

    const next = await worker.run(ready, { tag: "two" });
    expect(next.code).toBe(0);
    const pid2 = (JSON.parse(next.stdout) as { pid: number }).pid;
    expect(pid2).not.toBe(pid1);
    expect(requestLog(dir)).toEqual([{ tag: "one" }, crashParams, { tag: "two" }]);

    worker.close();
    await waitDead(pid2);
  });

  test("aborts an active request, terminates the worker, and starts fresh on the next call", async () => {
    const dir = tempDir();
    const script = writeScript(dir);
    const ready = makeReady(dir);
    const worker = createWorker(envFor(dir), 60_000, script);
    const marker = join(dir, "started");
    const slowParams = { mode: "slow", seconds: 10, marker };
    const controller = new AbortController();

    const pending = worker.run(ready, slowParams, controller.signal);
    const pid = await waitMarker(marker);
    controller.abort();
    const aborted = await pending;
    expect(aborted.code).toBe(-1);
    expect(aborted.stderr).toContain("aborted");
    await waitDead(pid);
    expect(requestLog(dir)).toEqual([slowParams]);

    const next = await worker.run(ready, { tag: "after" });
    expect(next.code).toBe(0);
    const nextPid = (JSON.parse(next.stdout) as { pid: number }).pid;
    expect(nextPid).not.toBe(pid);
    expect(requestLog(dir)).toEqual([slowParams, { tag: "after" }]);

    worker.close();
    await waitDead(nextPid);
  });

  test("does not spawn or write to the worker when the signal is already aborted", async () => {
    const dir = tempDir();
    const script = writeScript(dir);
    const ready = makeReady(dir);
    const worker = createWorker(envFor(dir), 60_000, script);
    const controller = new AbortController();
    controller.abort();

    const result = await worker.run(ready, { tag: "never" }, controller.signal);
    expect(result.code).toBe(-1);
    expect(result.stderr).toContain("aborted");
    expect(requestLog(dir)).toEqual([]);
  });

  testPosix("escalates to SIGKILL after the bounded TERM grace", async () => {
    const dir = tempDir();
    const script = writeScript(dir);
    const ready = makeReady(dir);
    const worker = createWorker(envFor(dir), 60_000, script, 120_000, 150);
    const marker = join(dir, "started");
    const controller = new AbortController();

    const pending = worker.run(ready, { mode: "ignore-term", marker }, controller.signal);
    const pid = await waitMarker(marker);
    const started = Date.now();
    controller.abort();
    const result = await pending;
    const elapsed = Date.now() - started;
    expect(result.code).toBe(-1);
    expect(result.stderr).toContain("aborted");
    expect(elapsed).toBeGreaterThanOrEqual(100);
    expect(elapsed).toBeLessThan(1_500);
    expect(existsSync(`${marker}.term`)).toBe(true);
    await waitDead(pid);
  });

  test("times out a stuck request and restarts cleanly for the next call", async () => {
    const dir = tempDir();
    const script = writeScript(dir);
    const ready = makeReady(dir);
    const worker = createWorker(envFor(dir), 60_000, script, 1_000, 150);
    const marker = join(dir, "started");
    const stuckParams = { mode: "hang", marker };

    const started = Date.now();
    const pending = worker.run(ready, stuckParams);
    const pid = await waitMarker(marker);
    const stuck = await pending;
    expect(Date.now() - started).toBeGreaterThanOrEqual(800);
    expect(stuck.code).toBe(-1);
    expect(stuck.stderr).toContain("timed out after 1000ms");
    await waitDead(pid);
    expect(requestLog(dir)).toEqual([stuckParams]);

    const next = await worker.run(ready, { tag: "after" });
    expect(next.code).toBe(0);
    const nextPid = (JSON.parse(next.stdout) as { pid: number }).pid;
    expect(nextPid).not.toBe(pid);
    expect(requestLog(dir)).toEqual([stuckParams, { tag: "after" }]);

    worker.close();
    await waitDead(nextPid);
  });

  test("shuts down an idle worker and resets the idle timer on activity", async () => {
    const dir = tempDir();
    const script = writeScript(dir);
    const ready = makeReady(dir);
    const worker = createWorker(envFor(dir), 400, script);

    const first = await worker.run(ready, { tag: "one" });
    const pid = (JSON.parse(first.stdout) as { pid: number }).pid;
    await Bun.sleep(220);
    const second = await worker.run(ready, { tag: "two" });
    expect(second.code).toBe(0);
    expect((JSON.parse(second.stdout) as { pid: number }).pid).toBe(pid);
    await Bun.sleep(220);
    const third = await worker.run(ready, { tag: "three" });
    expect(third.code).toBe(0);
    expect((JSON.parse(third.stdout) as { pid: number }).pid).toBe(pid);
    expect(alive(pid)).toBe(true);

    // 유휴 시간이 지나면 close를 부르지 않아도 스스로 끝난다.
    await waitDead(pid, 2_000);
  });

  test("cancels a queued request on abort without killing the active worker", async () => {
    const dir = tempDir();
    const script = writeScript(dir);
    const ready = makeReady(dir);
    const worker = createWorker(envFor(dir), 60_000, script);
    const marker = join(dir, "started");
    const activeParams = { mode: "slow", seconds: 0.35, marker };

    const active = worker.run(ready, activeParams);
    const pid = await waitMarker(marker);
    const queuedController = new AbortController();
    const queuedPending = worker.run(ready, { tag: "never" }, queuedController.signal);
    queuedController.abort();
    const queued = await queuedPending;
    expect(queued.code).toBe(-1);
    expect(queued.stderr).toContain("aborted");

    const first = await active;
    expect(first.code).toBe(0);
    expect((JSON.parse(first.stdout) as { pid: number }).pid).toBe(pid);
    const third = await worker.run(ready, { tag: "after" });
    expect(third.code).toBe(0);
    expect((JSON.parse(third.stdout) as { pid: number }).pid).toBe(pid);
    expect(requestLog(dir)).toEqual([activeParams, { tag: "after" }]);

    worker.close();
    await waitDead(pid);
  });

  test("close terminates the active worker, cancels queued work, and allows a fresh call", async () => {
    const dir = tempDir();
    const script = writeScript(dir);
    const ready = makeReady(dir);
    const worker = createWorker(envFor(dir), 60_000, script);
    const marker = join(dir, "started");
    const active = worker.run(ready, { mode: "slow", seconds: 10, marker });
    const pid = await waitMarker(marker);
    const queued = worker.run(ready, { tag: "queued" });

    worker.close();
    const [activeResult, queuedResult] = await Promise.all([active, queued]);
    expect(activeResult.code).toBe(-1);
    expect(activeResult.stderr).toContain("closed");
    expect(queuedResult.code).toBe(-1);
    expect(queuedResult.stderr).toContain("closed");
    await waitDead(pid);
    worker.close();

    const next = await worker.run(ready, { tag: "after" });
    expect(next.code).toBe(0);
    const nextPid = (JSON.parse(next.stdout) as { pid: number }).pid;
    expect(nextPid).not.toBe(pid);
    worker.close();
    await waitDead(nextPid);
  });

  test("accepts a reply written just before the worker exits and respawns next call", async () => {
    const dir = tempDir();
    const script = writeScript(dir);
    const ready = makeReady(dir);
    const worker = createWorker(envFor(dir), 60_000, script);

    const last = await worker.run(ready, { tag: "last", exit_after_reply: true });
    expect(last.code).toBe(0);
    const pid1 = (JSON.parse(last.stdout) as { pid: number }).pid;
    await waitDead(pid1);

    const next = await worker.run(ready, { tag: "after" });
    expect(next.code).toBe(0);
    const pid2 = (JSON.parse(next.stdout) as { pid: number }).pid;
    expect(pid2).not.toBe(pid1);
    worker.close();
    await waitDead(pid2);
  });

  test("kills a worker that emits malformed replies without leaking reply text, then recovers", async () => {
    const dir = tempDir();
    const script = writeScript(dir);
    const ready = makeReady(dir);
    const worker = createWorker(envFor(dir), 60_000, script);

    const garbage = await worker.run(ready, { mode: "garbage" });
    expect(garbage.code).toBe(-1);
    expect(garbage.stderr).toContain("invalid reply");
    expect(garbage.stderr).not.toContain("SECRET-FRAME-TEXT");

    const malformed = await worker.run(ready, { mode: "malformed" });
    expect(malformed.code).toBe(-1);
    expect(malformed.stderr).toContain("invalid reply");
    expect(malformed.stderr).toContain("stdout must be a string");

    const next = await worker.run(ready, { tag: "after" });
    expect(next.code).toBe(0);
    worker.close();
    await waitDead((JSON.parse(next.stdout) as { pid: number }).pid);
  });

  test("restarts the worker when the Ready configuration changes", async () => {
    const dir = tempDir();
    const script = writeScript(dir);
    const firstReady = makeReady(dir);
    const secondReady: Ready = { ...firstReady, modelsDir: join(dir, "other-models") };
    const worker = createWorker(envFor(dir), 60_000, script);

    const first = await worker.run(firstReady, { tag: "one" });
    expect(first.code).toBe(0);
    const firstPayload = JSON.parse(first.stdout) as { pid: number; orig_argv: string[] };
    expect(firstPayload.orig_argv).toContain(firstReady.modelsDir);
    const second = await worker.run(secondReady, { tag: "two" });
    expect(second.code).toBe(0);
    const secondPayload = JSON.parse(second.stdout) as { pid: number; orig_argv: string[] };
    expect(secondPayload.pid).not.toBe(firstPayload.pid);
    expect(secondPayload.orig_argv).toContain(secondReady.modelsDir);
    await waitDead(firstPayload.pid);

    worker.close();
    await waitDead(secondPayload.pid);
  });

  test("does not dispatch a request aborted during parameter serialization", async () => {
    const dir = tempDir();
    const script = writeScript(dir);
    const ready = makeReady(dir);
    const worker = createWorker(envFor(dir), 60_000, script);
    const controller = new AbortController();
    const params = {
      toJSON() {
        controller.abort();
        return { click: "OK", tag: "cancelled" };
      },
    };

    const result = await worker.run(ready, params, controller.signal);
    expect(result.code).toBe(-1);
    expect(result.stderr).toContain("aborted");
    await Bun.sleep(50);
    expect(requestLog(dir)).toEqual([]);
  });
});
