import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as zod from "@oh-my-pi/omptype/zod";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createToolCommandHandler } from "@oh-my-pi/pi-coding-agent/exec/tool-command-host";
import { createToolCommandState, type Tool, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { forwardArgs, LINE_MARKER, runVmExec, runVmServe, STARTED_MARKER, wrapperScript, type ExecDeps, type StreamRunner } from "./exec";
import vmTools, { readPinnedVmConfig } from "./index";
import { RESULT_MARKER, type RunResult, type Runner } from "./remote";
import { Blocked } from "./sync";

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
const out = (text: string) => `${LINE_MARKER}O${b64(text)}`;
const err = (text: string) => `${LINE_MARKER}E${b64(text)}`;
const done = (code: number) => `${RESULT_MARKER}${b64(JSON.stringify({ code }))}`;
const started = `${STARTED_MARKER}4242`;
const reply = (value: object): RunResult => ({ code: 0, stdout: `${RESULT_MARKER}${b64(JSON.stringify(value))}\n`, stderr: "", killed: false });
/** The PowerShell a remote ssh call carries, decoded from its -EncodedCommand argument. */
const remoteScript = (args: string[]) => Buffer.from(args.at(-1)!.split("-EncodedCommand ")[1]!, "base64").toString("utf16le");
/** The parameters object that script receives (`$P`). */
const remoteParams = (args: string[]): Record<string, unknown> =>
  JSON.parse(Buffer.from(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(remoteScript(args))![1]!, "base64").toString("utf8")) as Record<string, unknown>;

interface Call { kind: "upload" | "run" | "stop" | "clean"; args: string[]; params?: Record<string, unknown> }

/**
 * A VM that accepts the upload and answers the stop and clean steps; `stream` plays the script run.
 * `stopped` settles when the first stop step arrives. `stopReply` replaces the VM's answer to a stop step.
 */
function fakeVm(stream: StreamRunner, options: { stopReply?: () => RunResult; duringUpload?: () => void } = {}) {
  const calls: Call[] = [];
  let uploaded: string | undefined;
  const stopped = Promise.withResolvers<void>();
  let uploadSignal: AbortSignal | undefined;
  const run: Runner = async (command, args, runOptions) => {
    if (command === "scp") {
      calls.push({ kind: "upload", args });
      uploadSignal = runOptions?.signal;
      uploaded = await Bun.file(args.at(-2)!).text();
      options.duringUpload?.();
      return { code: 0, stdout: "", stderr: "", killed: false };
    }
    const params = remoteParams(args);
    if (!("id" in params)) {
      calls.push({ kind: "clean", args, params });
      return reply({ cleaned: true });
    }
    calls.push({ kind: "stop", args, params });
    stopped.resolve();
    return options.stopReply?.() ?? reply({ found: 1, alive: 0 });
  };
  const counted: StreamRunner = (command, args, events) => {
    calls.push({ kind: "run", args, params: remoteParams(args) });
    return stream(command, args, events);
  };
  const deps: ExecDeps = { run, stream: counted, cwd: tmpdir(), readConfig: async () => ({ host: "buildvm", repos: [] }) };
  return { deps, calls, uploaded: () => uploaded, uploadSignal: () => uploadSignal, stopped: stopped.promise, kinds: () => calls.map((call) => call.kind) };
}

describe("vm_exec", () => {
  test("returns the script's exit code and its output and error lines in order, decoded from UTF-8", async () => {
    const vm = fakeVm(async (_command, _args, events) => {
      for (const line of [started, out("안녕 세계"), err("의도한 오류"), out("끝"), done(7)]) events.onLine(line);
      return { code: 0, stderr: "" };
    });
    const result = await runVmExec({ command: "Write-Output '안녕 세계'", args: ["a b", "3"] }, vm.deps);
    expect(result).toMatchObject({ ok: false, status: "ran", host: "buildvm", exitCode: 7, timedOut: false });
    expect(result.output).toBe("안녕 세계\n[stderr] 의도한 오류\n끝\n");
    expect(vm.uploaded()).toBe("Write-Output '안녕 세계'");
    // A run that reported its end needs no stop and leaves nothing to clean.
    expect(vm.kinds()).toEqual(["upload", "run"]);
  });

  test("uploads the script file to the configured host only and passes the working directory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vm-exec-test-"));
    try {
      await writeFile(join(dir, "k.ps1"), "\uFEFFif ($true) {\n  '블록'\n}\n'다음'\n");
      const vm = fakeVm(async (_command, _args, events) => { events.onLine(done(0)); return { code: 0, stderr: "" }; });
      const result = await runVmExec({ script: "k.ps1", cwd: "D:\\tmp\\작업" }, { ...vm.deps, cwd: dir });
      expect(result.ok).toBe(true);
      // The body travels as a file, unchanged apart from the BOM the VM side adds back itself.
      expect(vm.uploaded()).toBe("if ($true) {\n  '블록'\n}\n'다음'\n");
      const [upload, run] = vm.calls;
      expect(upload!.args.at(-1)).toMatch(/^buildvm:cuelo-vm-exec-[a-z0-9-]+\.ps1$/);
      expect(run!.args).toContain("buildvm");
      expect(run!.params).toMatchObject({ upload: upload!.args.at(-1)!.slice("buildvm:".length), cwd: "D:\\tmp\\작업", runName: null });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a timeout stops this run's process tree in the VM by run id and lets the run report its end", async () => {
    let sshEnded = false;
    // Stand in for the VM: the script sleeps until the stop step arrives, then the remote side reports its exit code.
    const vm = fakeVm(async (_command, _args, events) => {
      events.signal?.addEventListener("abort", () => { sshEnded = true; });
      events.onLine(started);
      events.onLine(out("sleeping"));
      await vm.stopped;
      events.onLine(done(1));
      return { code: 0, stderr: "" };
    });
    const result = await runVmExec({ command: "Start-Sleep 60", timeoutSeconds: 1 }, vm.deps);
    expect(result).toMatchObject({ ok: false, status: "ran", timedOut: true });
    expect(result.output).toBe("sleeping\n");
    const [, run, stop] = vm.calls;
    // The stop step only asks: it writes the stop file and never ends a process itself.
    expect(remoteScript(stop!.args)).toContain("WriteAllText($stop");
    expect(remoteScript(stop!.args)).not.toContain("taskkill");
    expect(stop!.params).toEqual({ id: run!.params!.id, upload: run!.params!.upload });
    // The ssh client was not cut off: the VM side ended by itself once its process tree was gone.
    expect(sshEnded).toBe(false);
  });

  test("empty optional fields leave the selected source and default directory intact", async () => {
    const vm = fakeVm(async (_command, _args, events) => { events.onLine(done(0)); return { code: 0, stderr: "" }; });
    const command = "  Write-Output '확인'  ";
    expect((await runVmExec({ script: "", command, cwd: "" }, vm.deps)).ok).toBe(true);
    expect(vm.uploaded()).toBe(command);
    expect(vm.calls[1]!.params?.cwd).toBeNull();
    const dir = await mkdtemp(join(tmpdir(), "vm-exec-source-"));
    try {
      await writeFile(join(dir, "a.ps1"), command);
      expect((await runVmExec({ script: "a.ps1", command: "" }, { ...vm.deps, cwd: dir })).ok).toBe(true);
      expect(vm.uploaded()).toBe(command);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("refuses bad input before touching the VM", async () => {
    const vm = fakeVm(async () => { throw new Error("must not run"); });
    for (const params of [{}, { script: "", command: "" }, { script: "a.ps1", command: "x" }, { command: "  " }, { command: "x", cwd: "relative\\dir" }, { script: "missing-file.ps1" }]) {
      expect((await runVmExec(params, vm.deps)).status).toBe("blocked");
    }
    expect(vm.calls).toEqual([]);
  });

  test("when ssh fails before the script starts, the uploaded file is removed and no exit code is invented", async () => {
    const vm = fakeVm(async () => ({ code: 255, stderr: "bind [127.0.0.1]:15076: Address already in use" }));
    const result = await runVmExec({ command: "x" }, vm.deps);
    expect(result.status).toBe("blocked");
    expect(result.reason).toContain("Address already in use");
    expect(result.exitCode).toBeUndefined();
    expect(vm.kinds()).toEqual(["upload", "run", "stop", "clean"]);
    expect(vm.calls.at(-1)!.params).toEqual({ upload: vm.calls[0]!.args.at(-1)!.slice("buildvm:".length) });
  });

  test("when the connection is lost mid-run, the VM process is stopped and the output so far is returned", async () => {
    const vm = fakeVm(async (_command, _args, events) => {
      events.onLine(started);
      events.onLine(out("started"));
      return { code: 255, stderr: "Connection reset by peer" };
    });
    const result = await runVmExec({ command: "Start-Sleep 600" }, vm.deps);
    expect(result).toMatchObject({ ok: false, status: "blocked", output: "started\n[stderr] Connection reset by peer\n" });
    expect(result.reason).toContain("Connection reset by peer");
    expect(vm.kinds()).toEqual(["upload", "run", "stop"]);
  });

  test("a failed copy removes what it may have left in the VM and starts nothing", async () => {
    const vm = fakeVm(async () => { throw new Error("must not run"); });
    const run: Runner = (command, args, options) => command === "scp"
      ? vm.deps.run(command, args, options).then(() => ({ code: 1, stdout: "", stderr: "partial transfer", killed: false }))
      : vm.deps.run(command, args, options);
    const result = await runVmExec({ command: "x" }, { ...vm.deps, run });
    expect(result.status).toBe("blocked");
    expect(result.reason).toContain("partial transfer");
    expect(vm.kinds()).toEqual(["upload", "clean"]);
  });

  test("a result-shaped line printed before the connection was lost is not taken as the result", async () => {
    const vm = fakeVm(async (_command, _args, events) => {
      events.onLine(started);
      events.onLine(done(0));
      return { code: 255, stderr: "Connection reset by peer" };
    });
    const result = await runVmExec({ command: "x" }, vm.deps);
    expect(result).toMatchObject({ ok: false, status: "blocked" });
    expect(result.output).toContain(done(0));
    expect(vm.kinds()).toEqual(["upload", "run", "stop"]);
  });

  test("a cancel during the upload interrupts the copy, starts nothing in the VM and removes the upload", async () => {
    const stop = new AbortController();
    const vm = fakeVm(async () => { throw new Error("must not run"); }, { duringUpload: () => stop.abort() });
    const result = await runVmExec({ command: "x" }, { ...vm.deps, signal: stop.signal });
    expect(result.status).toBe("cancelled");
    expect(vm.kinds()).toEqual(["upload", "clean"]);
    // The copy itself was given the caller's signal, so a stalled transfer ends with the cancel.
    expect(vm.uploadSignal()).toBe(stop.signal);
  });

  test("a result-shaped line the script printed before the real result is output, not the result", async () => {
    const printed = `${RESULT_MARKER}${b64(JSON.stringify({ fatal: "sample" }))}`;
    const vm = fakeVm(async (_command, _args, events) => {
      for (const line of [started, printed, out("다음 줄"), done(0)]) events.onLine(line);
      return { code: 0, stderr: "" };
    });
    const result = await runVmExec({ command: "x" }, vm.deps);
    expect(result).toMatchObject({ ok: true, status: "ran", exitCode: 0, output: `${printed}\n다음 줄\n` });
  });

  test("a failing output handler stops the run in the VM before the failure is passed on", async () => {
    const vm = fakeVm(async (_command, _args, events) => {
      events.onLine(started);
      events.onLine(out("line"));
      return { code: 0, stderr: "" };
    });
    const failing = runVmExec({ command: "Start-Sleep 600" }, { ...vm.deps, onOutput: () => { throw new Error("sink closed"); } });
    await expect(failing).rejects.toThrow("sink closed");
    expect(vm.kinds()).toEqual(["upload", "run", "stop"]);
  });

  test("a stop step that answers without a survivor count is not taken as a confirmed stop", async () => {
    const vm = fakeVm(async (_command, _args, events) => {
      events.onLine(started);
      await vm.stopped;
      return { code: 255, stderr: "" };
    }, { stopReply: () => reply({}) });
    const result = await runVmExec({ command: "Start-Sleep 60", timeoutSeconds: 1 }, vm.deps);
    expect(result).toMatchObject({ ok: false, timedOut: true });
    expect(result.stopError).toContain("알 수 없는 답");
  });


  test("a line the script printed that only looks like the result marker is returned as output", async () => {
    const fake = `${RESULT_MARKER}not a result`;
    const vm = fakeVm(async (_command, _args, events) => {
      for (const line of [started, fake, `${RESULT_MARKER}${b64("{\"other\":1}")}`, done(3)]) events.onLine(line);
      return { code: 0, stderr: "" };
    });
    const result = await runVmExec({ command: "x" }, vm.deps);
    expect(result).toMatchObject({ status: "ran", exitCode: 3 });
    expect(result.output).toBe(`${fake}\n${RESULT_MARKER}${b64("{\"other\":1}")}\n`);
  });

  test("a timeout whose stop could not be confirmed says so instead of claiming the process ended", async () => {
    const vm = fakeVm(async (_command, _args, events) => {
      events.onLine(started);
      await vm.stopped;
      return { code: 255, stderr: "" };
    }, { stopReply: () => reply({ found: 1, alive: 1 }) });
    const result = await runVmExec({ command: "Start-Sleep 60", timeoutSeconds: 1 }, vm.deps);
    expect(result).toMatchObject({ ok: false, timedOut: true });
    expect(result.stopError).toContain("남아 있다");
  });
});

describe("vm_serve", () => {
  test("forwards loopback ports, names the run and stops the VM process when cancelled", async () => {
    const stop = new AbortController();
    const lines: string[] = [];
    const vm = fakeVm(async (_command, _args, events) => {
      events.onLine(started);
      events.onLine(out("listening 5076"));
      queueMicrotask(() => stop.abort());
      await vm.stopped;
      events.onLine(done(1));
      return { code: 0, stderr: "" };
    });
    const result = await runVmServe({ command: "dotnet run", forward: ["15076:5076"], name: "erp" }, { ...vm.deps, signal: stop.signal, onOutput: (line) => lines.push(line) });
    expect(result).toMatchObject({ ok: true, status: "cancelled" });
    expect(lines).toEqual(["FORWARD 127.0.0.1:15076 -> VM 127.0.0.1:5076", "listening 5076"]);
    const [, run, stopCall] = vm.calls;
    expect(run!.args.join(" ")).toContain("-o ExitOnForwardFailure=yes -L 127.0.0.1:15076:127.0.0.1:5076 buildvm");
    expect(run!.params).toMatchObject({ runName: "serve-erp", cwd: null });
    expect(stopCall!.params).toEqual({ id: run!.params!.id, upload: run!.params!.upload });
  });

  test("empty optional fields keep the selected command and default run name", async () => {
    const vm = fakeVm(async (_command, _args, events) => { events.onLine(done(0)); return { code: 0, stderr: "" }; });
    const command = "  dotnet run  ";
    const result = await runVmServe({ script: "", command, cwd: "", name: "" }, vm.deps);
    expect(result.ok).toBe(true);
    expect(vm.uploaded()).toBe(command);
    expect(vm.calls[1]!.params).toMatchObject({ cwd: null, runName: "serve-default" });
  });

  test("a stop that arrives before the script reports its start still stops the run, again after ssh has ended", async () => {
    const stop = new AbortController();
    const vm = fakeVm(async (_command, _args, events) => {
      stop.abort();
      await vm.stopped;
      // The wrapper starts only now, after the first stop found nothing.
      events.onLine(started);
      return { code: 255, stderr: "" };
    }, { stopReply: () => reply({ found: 0, alive: 0 }) });
    const result = await runVmServe({ command: "dotnet run" }, { ...vm.deps, signal: stop.signal });
    expect(result).toMatchObject({ ok: true, status: "cancelled" });
    expect(vm.kinds()).toEqual(["upload", "run", "stop", "stop"]);
  });

  test("a stop whose VM connection failed is not reported as a successful stop", async () => {
    const stop = new AbortController();
    const vm = fakeVm(async (_command, _args, events) => {
      events.onLine(started);
      stop.abort();
      await vm.stopped;
      return { code: 255, stderr: "" };
    }, { stopReply: () => ({ code: 255, stdout: "", stderr: "ssh: connect to host buildvm: Connection refused", killed: false }) });
    const result = await runVmServe({ command: "dotnet run" }, { ...vm.deps, signal: stop.signal });
    expect(result).toMatchObject({ ok: false, status: "cancelled" });
    expect(result.reason).toContain("확인하지 못했다");
    expect(result.reason).toContain("Connection refused");
  });

  test("accepts only local:remote port pairs on unprivileged local ports", () => {
    expect(forwardArgs(["15076:5076", "18080:80"])).toEqual(["-L", "127.0.0.1:15076:127.0.0.1:5076", "-L", "127.0.0.1:18080:127.0.0.1:80"]);
    for (const bad of ["80:5076", "15076", "0.0.0.0:15076:5076", "15076:70000", "a:b"]) expect(() => forwardArgs([bad])).toThrow(Blocked);
  });
});

test("the wrapper passes each argument separately, leaves at once when its stop file exists and never puts script text on a command line", () => {
  const wrapper = wrapperScript("abc-1", ["세계", "a b"]);
  expect(wrapper).toContain(b64(JSON.stringify(["세계", "a b"])));
  expect(wrapper).toContain("(Join-Path $PSScriptRoot 'abc-1.ps1') @cueloArgs");
  expect(wrapper.split("\r\n")[0]).toBe("if (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'abc-1.stop')) { exit 130 }");
});

test("vm_exec and vm_serve read their host from the installed mapping even when vm_build's config override is set", async () => {
  const home = await mkdtemp(join(tmpdir(), "vm-exec-home-"));
  const previous = process.env.CUELO_VM_BUILD_CONFIG;
  try {
    await mkdir(join(home, ".omp", "agent"), { recursive: true });
    await writeFile(join(home, ".omp", "agent", "vm-build.json"), JSON.stringify({ host: "buildvm", repos: [{ linux: "/src/a", vm: "D:\\a" }] }));
    await writeFile(join(home, "other.json"), JSON.stringify({ host: "elsewhere.example", repos: [{ linux: "/src/a", vm: "D:\\a" }] }));
    process.env.CUELO_VM_BUILD_CONFIG = join(home, "other.json");
    expect((await readPinnedVmConfig(home)).host).toBe("buildvm");
  } finally {
    if (previous === undefined) delete process.env.CUELO_VM_BUILD_CONFIG;
    else process.env.CUELO_VM_BUILD_CONFIG = previous;
    await rm(home, { recursive: true, force: true });
  }
});

// 2026-12-23 office: `cd <folder>; vm_exec --command …` was refused because the omitted VM `cwd` was taken for a local path.
test("vm_exec and vm_serve run as shell commands from another folder without --cwd", async () => {
  const tools = await vmTools({ zod, cwd: "/session" } as never) as unknown as Tool[];
  for (const name of ["vm_exec", "vm_serve"]) {
    const calls: unknown[] = [];
    const tool = { ...tools.find((entry) => entry.name === name)!, execute: async (_id: string, params: unknown) => {
      calls.push(params);
      return { content: [{ type: "text", text: "ran" }] };
    } } as unknown as Tool;
    const session = { cwd: "/", isToolActive: (id: string) => id === "bash", settings: Settings.isolated() } as unknown as ToolSession;
    session.toolCommands = createToolCommandState(session, new Map([[name, tool]]), new Set(), new Set([name]));
    const run = createToolCommandHandler({ session, toolCallId: "call" });
    const shell = (argv: string[]) => run({ name, argv, cwd: tmpdir(), stdin: "" } as never);
    expect(await shell(["--command", "hostname"])).toMatchObject({ exitCode: 0, stdout: expect.stringContaining("ran") });
    expect(await shell(["--command", "hostname", "--cwd", "D:\\build"])).toMatchObject({ exitCode: 0 });
    expect(calls).toEqual([{ command: "hostname" }, { command: "hostname", cwd: "D:\\build" }]);
  }
});
