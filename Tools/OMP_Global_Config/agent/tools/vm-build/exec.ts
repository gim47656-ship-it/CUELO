/**
 * Runs a PowerShell script in the mapped Windows build VM (`host` in ~/.omp/agent/vm-build.json) over the same SSH route
 * vm_build uses, and optionally keeps it running with local port forwards (vm_serve).
 *
 * Why not `ssh host 'powershell -Command -' < file`: PowerShell reading commands from stdin silently skips a multi-line
 * block that has no blank line after it, a tty breaks the redirect, and Korean text passes through the OEM code page of
 * the sshd default shell. Here the script travels as a file (scp), is re-saved in the VM as UTF-8 with BOM so Windows
 * PowerShell 5.1 parses it as UTF-8, and runs with `-File`. Its output comes back one base64 line per output line, so only
 * ASCII crosses the outer shell.
 *
 * Every run has a unique id. A run is ended only by the VM-side bootstrap that started it, when its stop file appears;
 * nothing looks processes up by id or command line (see RUN_FILES).
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { encodeRemoteScript, RESULT_MARKER, runRemote, winboatRoute, type Runner } from "./remote";
import { Blocked, blocked, type VmBuildConfig } from "./sync";

export const LINE_MARKER = "__CUELO_VM_LINE__";
/** The wrapper's first line. It only tells this side that the script is about to run. */
export const STARTED_MARKER = "__CUELO_VM_PID__";
/** Folder under the VM user's %TEMP% that holds the script and wrapper while they run. */
const VM_DIR = "cuelo-vm-exec";
/** After a stop was asked for, how long the VM side gets to report its end before the ssh client is ended. */
const STOP_GRACE_MS = 5_000;

const DEFAULT_TIMEOUT_SECONDS = 300;
const MAX_TIMEOUT_SECONDS = 3600;
const DEFAULT_MAX_OUTPUT_CHARS = 200_000;
const MAX_OUTPUT_CHARS = 2_000_000;

export interface VmScriptParams {
  /** Linux path of a .ps1 file (relative to the session cwd). */
  script?: string;
  /** PowerShell source to run instead of a file. */
  command?: string;
  /** Positional arguments passed to the script. */
  args?: string[];
  /** Working directory in the VM (absolute Windows path). */
  cwd?: string;
}

export interface VmExecParams extends VmScriptParams {
  timeoutSeconds?: number;
  maxOutputChars?: number;
}

export interface VmServeParams extends VmScriptParams {
  /** `local:remote` TCP ports, forwarded from 127.0.0.1 here to 127.0.0.1 in the VM. */
  forward?: string[];
  /** Names the run in the VM, so a later vm_serve with the same name first stops a leftover run. */
  name?: string;
}

export interface VmExecResult {
  ok: boolean;
  status: "ran" | "blocked" | "cancelled";
  host?: string;
  exitCode?: number;
  timedOut?: boolean;
  /** Output and error lines in the order the VM produced them; error lines carry the `[stderr] ` prefix. */
  output?: string;
  truncated?: boolean;
  reason?: string;
  /** Set when the VM process could not be confirmed stopped after a timeout, a cancel or a lost connection. */
  stopError?: string;
}

export interface StreamEvents {
  onLine: (line: string) => void;
  signal?: AbortSignal;
}

/** Spawns a command and reports its stdout line by line. */
export type StreamRunner = (command: string, args: string[], events: StreamEvents) => Promise<{ code: number; stderr: string }>;

export const streamProcess: StreamRunner = (command, args, events) => {
  const { promise, resolve: done, reject } = Promise.withResolvers<{ code: number; stderr: string }>();
  const child = spawn(command, winboatRoute(command, args), { stdio: ["ignore", "pipe", "pipe"] });
  let pending = "";
  let stderr = "";
  const stop = () => { if (child.exitCode === null) child.kill("SIGTERM"); };
  // A throwing line handler must fail this run, not the process: data events run outside the awaited promise.
  const deliver = (line: string) => {
    try { events.onLine(line); } catch (error) { stop(); reject(error); }
  };
  events.signal?.addEventListener("abort", stop, { once: true });
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    const lines = (pending + chunk).split(/\r?\n/);
    pending = lines.pop() ?? "";
    for (const line of lines) deliver(line);
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { if (stderr.length < 1_000_000) stderr += chunk; });
  child.on("error", reject);
  child.on("close", (code, signal) => {
    events.signal?.removeEventListener("abort", stop);
    if (pending) deliver(pending);
    done({ code: code ?? (signal ? 128 : 1), stderr });
  });
  return promise;
};

export interface ExecDeps {
  run: Runner;
  stream: StreamRunner;
  cwd: string;
  readConfig: () => Promise<VmBuildConfig>;
  signal?: AbortSignal;
  /** Receives each decoded output line as it arrives. */
  onOutput?: (line: string) => void;
}

/**
 * The script the VM runs with `-File`. It leaves at once when a stop was already asked for (the stop file), reports that
 * it started, then runs the user script and writes every output line as one base64 line. A script's `exit N` gives N; an
 * uncaught error gives 1; otherwise the exit code of the last native command the script ran (0 when it ran none).
 */
export function wrapperScript(id: string, args: string[]): string {
  const encodedArgs = Buffer.from(JSON.stringify(args), "utf8").toString("base64");
  return [
    `if (Test-Path -LiteralPath (Join-Path $PSScriptRoot '${id}.stop')) { exit 130 }`,
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
    "$OutputEncoding = [Text.Encoding]::UTF8",
    `[Console]::Out.WriteLine('${STARTED_MARKER}' + $PID)`,
    // Windows PowerShell 5.1 returns a JSON array as one object; the parentheses make the pipe enumerate it into separate arguments.
    `$cueloArgs = @((ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedArgs}')))) | ForEach-Object { "$_" })`,
    "function CueloEmit($kind, $text) {",
    "  foreach ($line in (\"$text\" -split \"`r?`n\")) {",
    `    [Console]::Out.WriteLine('${LINE_MARKER}' + $kind + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($line)))`,
    "  }",
    "}",
    "$global:LASTEXITCODE = 0",
    "try {",
    // Error records are reported at once; everything else goes through one Out-String so Format-* output renders as a whole.
    `  & (Join-Path $PSScriptRoot '${id}.ps1') @cueloArgs 2>&1 |`,
    "    ForEach-Object { if ($_ -is [Management.Automation.ErrorRecord]) { CueloEmit 'E' (($_ | Out-String).TrimEnd()) } else { $_ } } |",
    "    Out-String -Stream | ForEach-Object { CueloEmit 'O' $_ }",
    "} catch { CueloEmit 'E' (($_ | Out-String).TrimEnd()); exit 1 }",
    "exit $LASTEXITCODE",
    "",
  ].join("\r\n");
}

/**
 * How a run is stopped. Nothing searches for processes: the bootstrap that started the wrapper is the only thing that
 * ends it, through the process handle it holds, so no other process can be hit. Everyone else only writes the run's stop
 * file (`<id>.stop`) and waits. The bootstrap polls for that file, and checks it before launching, so a stop that arrives
 * before the launch starts nothing.
 * Whether a bootstrap is alive is read from marker files it keeps open with delete-on-close (`<id>.live`, and
 * `<name>.<id>.run` for a named run): Windows removes them when the process ends, however it ends.
 * Limits: a bootstrap killed from outside leaves its wrapper running with nothing to stop it, and a process the script
 * detached that outlives the wrapper is not tracked.
 */
const RUN_FILES = String.raw`
$dir = Join-Path $env:TEMP '${VM_DIR}'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
if ($P.id -notmatch '^[a-z0-9-]+$') { throw "bad run id" }
$upload = Join-Path $HOME $P.upload
$live = Join-Path $dir ($P.id + '.live')
$stop = Join-Path $dir ($P.id + '.stop')
`;

/**
 * Runs after PRELUDE (`$P`, `Emit`). Asks older runs of the same name to stop and waits for them, stores the script and
 * wrapper, runs the wrapper as a child whose output goes straight to ssh, and ends it when the stop file appears.
 * Whatever fails, the uploaded script, the staged files and the stop file are removed before the markers are released.
 */
const BOOTSTRAP = String.raw`${RUN_FILES}
$script = Join-Path $dir ($P.id + '.ps1')
$wrapper = Join-Path $dir ($P.id + '.run.ps1')
$runPath = if ($P.runName) { Join-Path $dir ($P.runName + '.' + $P.id + '.run') } else { $null }
$fatal = $null
$code = $null
$held = @()
function Hold-Marker([string]$path) {
  return New-Object IO.FileStream $path, ([IO.FileMode]::Create), ([IO.FileAccess]::Write), ([IO.FileShare]'ReadWrite,Delete'), 1, ([IO.FileOptions]::DeleteOnClose)
}
try {
  $held += Hold-Marker $live
  Get-ChildItem -LiteralPath $dir -Filter '*.stop' -ErrorAction SilentlyContinue |
    Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-1) } | Remove-Item -Force -ErrorAction SilentlyContinue
  if ($P.cwd -and -not (Test-Path -LiteralPath $P.cwd -PathType Container)) { throw "cwd does not exist in the VM: $($P.cwd)" }
  if ($runPath) {
    # Publish this run before waiting: a run that arrives meanwhile then sees it and asks it to stop as well, so at most
    # the newest of several contenders goes on (two that arrive together stop each other and neither starts).
    $held += Hold-Marker $runPath
    $others = @(Get-ChildItem -LiteralPath $dir -Filter ($P.runName + '.*.run') -ErrorAction SilentlyContinue | Where-Object { $_.FullName -ne $runPath })
    foreach ($old in $others) {
      $oldId = $old.BaseName.Substring($P.runName.Length + 1)
      if ($oldId -match '^[a-z0-9-]+$') { [IO.File]::WriteAllText((Join-Path $dir ($oldId + '.stop')), '') }
    }
    $deadline = (Get-Date).AddSeconds(20)
    while (-not (Test-Path -LiteralPath $stop) -and @($others | Where-Object { Test-Path -LiteralPath $_.FullName }).Count -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 200 }
    if (-not (Test-Path -LiteralPath $stop) -and @($others | Where-Object { Test-Path -LiteralPath $_.FullName }).Count) { throw "an earlier run named $($P.runName) did not stop within 20 s" }
  }
  $bom = New-Object Text.UTF8Encoding $true
  [IO.File]::WriteAllText($script, [IO.File]::ReadAllText($upload, [Text.Encoding]::UTF8), $bom)
  [IO.File]::WriteAllText($wrapper, [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($P.wrapper)), $bom)
  if ($P.cwd) { Set-Location -LiteralPath $P.cwd }
  if (Test-Path -LiteralPath $stop) {
    $code = 130
  } else {
    # Both programs are named by full path: the script's working directory must not be able to supply its own.
    $taskkill = Join-Path $env:SystemRoot 'System32\taskkill.exe'
    $ErrorActionPreference = 'Continue'
    $proc = Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -NoNewWindow -PassThru -ArgumentList ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $wrapper + '"')
    # Reading the handle now keeps it open, so the exit code stays readable and the process id cannot be reused meanwhile.
    $null = $proc.Handle
    $asked = $false
    while (-not $proc.WaitForExit(200)) {
      if (-not $asked -and (Test-Path -LiteralPath $stop)) {
        $asked = $true
        & $taskkill /T /F /PID $proc.Id *> $null
      }
    }
    $code = $proc.ExitCode
  }
} catch {
  $fatal = "$_"
} finally {
  Remove-Item -LiteralPath $upload, $script, $wrapper, $stop -Force -ErrorAction SilentlyContinue
  foreach ($marker in $held) { $marker.Dispose() }
}
# A script may have left the console mid-line: the result goes on a line of its own.
[Console]::Out.WriteLine('')
if ($fatal) { Emit @{ fatal = $fatal } } else { Emit @{ code = $code } }
`;

/**
 * Asks this run to stop and waits for its bootstrap to end. `found` says a bootstrap was running, `alive` that it still is
 * after the wait. The stop file is removed only when the run can no longer start: its bootstrap is gone and so is the
 * upload a bootstrap needs. Otherwise it stays for a bootstrap that has yet to begin, which then starts nothing.
 */
const KILL = String.raw`${RUN_FILES}
[IO.File]::WriteAllText($stop, '')
$found = [int](Test-Path -LiteralPath $live)
$deadline = (Get-Date).AddSeconds(10)
while ((Test-Path -LiteralPath $live) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 200 }
$alive = [int](Test-Path -LiteralPath $live)
if (-not $alive -and -not (Test-Path -LiteralPath $upload)) { Remove-Item -LiteralPath $stop -Force -ErrorAction SilentlyContinue }
Emit @{ found = $found; alive = $alive }
`;

/** Removes the uploaded script of a run whose bootstrap never ran (ssh failed first). Without it a late bootstrap fails. */
const CLEAN = String.raw`
Remove-Item -LiteralPath (Join-Path $HOME $P.upload) -Force -ErrorAction SilentlyContinue
Emit @{ cleaned = $true }
`;

const SSH_OPTIONS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=30"];

function validateScriptParams(params: VmScriptParams): void {
  if ((params.script === undefined) === (params.command === undefined)) blocked("script(파일 경로)와 command(PowerShell 본문) 중 정확히 하나를 준다");
  if (params.command !== undefined && !params.command.trim()) blocked("command가 비어 있다");
  if (params.cwd !== undefined && !/^[A-Za-z]:\\[^"*?<>|]*$/.test(params.cwd)) blocked(`cwd는 드라이브로 시작하는 Windows 절대 경로여야 한다: ${params.cwd}`);
  if (params.args?.some((item) => typeof item !== "string")) blocked("args는 문자열 목록이어야 한다");
}

/** `local:remote` → ssh -L arguments bound to loopback on both sides. */
export function forwardArgs(forward: string[] | undefined): string[] {
  const args: string[] = [];
  for (const item of forward ?? []) {
    const match = /^(\d{1,5}):(\d{1,5})$/.exec(item);
    const local = Number(match?.[1]);
    const remote = Number(match?.[2]);
    if (!match || local < 1024 || local > 65535 || remote < 1 || remote > 65535) blocked(`forward는 <이 PC 포트 1024-65535>:<VM 포트> 형식이어야 한다: ${item}`);
    args.push("-L", `127.0.0.1:${local}:127.0.0.1:${remote}`);
  }
  return args;
}

interface Started { host: string; exitCode: number; timedOut: boolean; cancelled: boolean; stopError?: string }

/**
 * Uploads the script, runs it and forwards decoded lines to `onLine`. A timeout, a cancel, a lost connection or a failing
 * output handler stops the run in the VM through a second connection: ending the ssh client alone leaves a foreground
 * Windows process running. The stop is repeated once the ssh client has ended; `stopError` says when the VM could not be
 * reached, answered something else, or a process survived.
 */
async function runInVm(params: VmScriptParams, deps: ExecDeps, options: { timeoutMs?: number; sshExtra?: string[]; runName?: string; onLine: (kind: "O" | "E", text: string) => void }): Promise<Started> {
  validateScriptParams(params);
  const { host } = await deps.readConfig();
  let text = params.command;
  if (text === undefined) {
    const path = isAbsolute(params.script!) ? params.script! : resolve(deps.cwd, params.script!);
    text = await readFile(path, "utf8").catch(() => blocked(`스크립트 파일을 읽지 못했다: ${path}`));
  }
  if (deps.signal?.aborted) return { host, exitCode: -1, timedOut: false, cancelled: true };
  const id = `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
  const upload = `${VM_DIR}-${id}.ps1`;
  const removeUpload = () => runRemote<{ cleaned: boolean }>(deps.run, host, CLEAN, { upload }, 30_000).catch(() => undefined);
  const dir = await mkdtemp(join(tmpdir(), "cuelo-vm-exec-"));
  let copied: Awaited<ReturnType<Runner>>;
  try {
    const local = join(dir, upload);
    await writeFile(local, text.replace(/^\uFEFF/, ""), "utf8");
    // A relative scp target lands in the VM user's profile folder, which the bootstrap reads as $HOME.
    copied = await deps.run("scp", ["-q", "-o", "BatchMode=yes", local, `${host}:${upload}`], { timeoutMs: 120_000, signal: deps.signal });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  // A failed copy may have left part of the file in the VM.
  if (copied.code !== 0 && !deps.signal?.aborted) await removeUpload();
  // A cancel during the upload ends scp and must not start anything in the VM; a partly copied file is removed.
  if (deps.signal?.aborted) {
    await removeUpload();
    return { host, exitCode: -1, timedOut: false, cancelled: true };
  }
  if (copied.code !== 0) blocked(`스크립트 전송 실패(scp exit ${copied.code}): ${copied.stderr.trim()}`);

  const encoded = encodeRemoteScript(BOOTSTRAP, {
    id, upload, cwd: params.cwd ?? null, runName: options.runName ?? null,
    wrapper: Buffer.from(wrapperScript(id, params.args ?? []), "utf8").toString("base64"),
  });
  let started = false;
  let exitCode: number | undefined;
  let fatal: string | undefined;
  /** The latest well-formed result line. Only the last one is the real result; an earlier one was printed by the script. */
  let resultLine: string | undefined;
  let timedOut = false;
  let stopRequested = false;
  let stopError: string | undefined;
  /** One stop attempt in the VM. A later attempt replaces the verdict of an earlier one. */
  const stopInVm = async (): Promise<void> => {
    try {
      const result = await runRemote<{ found?: unknown; alive?: unknown }>(deps.run, host, KILL, { id, upload }, 30_000);
      if (typeof result.found !== "number" || typeof result.alive !== "number") stopError = `VM의 중지 단계가 알 수 없는 답을 돌려줬다(실행 id ${id})`;
      else stopError = result.alive > 0 ? `VM의 이 실행이 중지 요청 10초 뒤에도 남아 있다(실행 id ${id})` : undefined;
    } catch (error) {
      stopError = `VM의 스크립트 프로세스를 끝냈는지 확인하지 못했다(실행 id ${id}): ${error instanceof Error ? error.message : String(error)}`;
    }
  };
  const abort = new AbortController();
  let firstStop: Promise<void> | undefined;
  let grace: ReturnType<typeof setTimeout> | undefined;
  const requestStop = () => {
    if (stopRequested) return;
    stopRequested = true;
    firstStop = stopInVm().finally(() => { grace = setTimeout(() => abort.abort(), STOP_GRACE_MS); });
  };
  const timer = options.timeoutMs ? setTimeout(() => { timedOut = true; requestStop(); }, options.timeoutMs) : undefined;
  deps.signal?.addEventListener("abort", requestStop, { once: true });
  try {
    const result = await deps.stream("ssh", [
      ...SSH_OPTIONS, ...(options.sshExtra ?? []), host,
      `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${encoded}`,
    ], {
      signal: abort.signal,
      onLine: (line) => {
        // The real result is the last line of the stream. A result-shaped line followed by anything else was printed by
        // the script: it goes back into the output at its own place.
        const releaseCandidate = () => {
          if (resultLine === undefined) return;
          const printed = resultLine;
          resultLine = undefined;
          fatal = undefined;
          exitCode = undefined;
          options.onLine("O", printed);
        };
        if (line.startsWith(STARTED_MARKER) && /^\d+$/.test(line.slice(STARTED_MARKER.length).trim())) started = true;
        else if (line.startsWith(LINE_MARKER)) {
          releaseCandidate();
          const kind = line[LINE_MARKER.length] === "E" ? "E" : "O";
          options.onLine(kind, Buffer.from(line.slice(LINE_MARKER.length + 1).trim(), "base64").toString("utf8"));
        } else if (line.startsWith(RESULT_MARKER)) {
          releaseCandidate();
          // A script can print anything straight to the console, this prefix included: only a well-formed result counts.
          let value: { code?: unknown; fatal?: unknown } | undefined;
          try { value = JSON.parse(Buffer.from(line.slice(RESULT_MARKER.length).trim(), "base64").toString("utf8")) as { code?: unknown; fatal?: unknown }; } catch { value = undefined; }
          const isFatal = typeof value?.fatal === "string";
          const isCode = typeof value?.code === "number" || (value !== undefined && value !== null && value.code === null);
          if (!isFatal && !isCode) { options.onLine("O", line); return; }
          resultLine = line;
          fatal = isFatal ? String(value!.fatal) : undefined;
          exitCode = isFatal ? undefined : typeof value!.code === "number" ? value!.code : 1;
        } else if (line.trim()) {
          releaseCandidate();
          options.onLine("O", line);
        }
      },
    }).catch(async (error: unknown) => {
      // The stream itself failed (an output handler threw, ssh could not be spawned): the run may be alive in the VM.
      clearTimeout(grace);
      await firstStop;
      await stopInVm();
      if (!started) await removeUpload();
      throw error;
    });
    // From here on only this function stops the run: a late timeout or cancel must not start a stop of its own.
    stopRequested = true;
    clearTimeout(timer);
    clearTimeout(grace);
    await firstStop;
    // A result counts only when ssh itself ended cleanly: after a lost connection a result-shaped line is the script's own.
    if (result.code !== 0 && resultLine !== undefined) {
      const printed = resultLine;
      resultLine = undefined;
      fatal = undefined;
      exitCode = undefined;
      options.onLine("O", printed);
    }
    const ended = exitCode !== undefined || fatal !== undefined;
    // No result means the VM side may still be running (stop asked for, or the connection was lost): stop it now that ssh is gone.
    if (!ended) await stopInVm();
    // ssh failed before the bootstrap ran (a forward that could not bind, a refused connection): the upload is still there.
    if (!ended && !started) await removeUpload();
    // Text a native program wrote straight to stderr bypasses the wrapper's pipeline and arrives on ssh's stderr.
    for (const line of result.stderr.split(/\r?\n/)) if (line.trim()) options.onLine("E", line);
    const cancelled = Boolean(deps.signal?.aborted);
    if (fatal) blocked(`VM에서 스크립트를 시작하지 못했다: ${fatal}`);
    if (!ended && !timedOut && !cancelled) {
      blocked(`VM 명령이 결과를 돌려주지 않았다(ssh exit ${result.code}): ${result.stderr.trim().slice(-2000) || "출력 없음"}. ${stopError ?? "VM에 남은 이 실행의 프로세스는 없다."}`);
    }
    return { host, exitCode: exitCode ?? -1, timedOut, cancelled, stopError };
  } finally {
    clearTimeout(timer);
    clearTimeout(grace);
    deps.signal?.removeEventListener("abort", requestStop);
  }
}

const clamp = (value: number | undefined, fallback: number, max: number) =>
  Math.min(max, Math.max(1, Math.floor(Number.isFinite(value) ? value! : fallback)));

const filled = (value: string | undefined) => value === "" ? undefined : value;

/** Tool clients can send empty strings for unused optional fields. Never choose between two real sources. */
function normalizeVm<T extends VmScriptParams>(params: T): Omit<T, keyof VmScriptParams> & VmScriptParams {
  return { ...params, script: filled(params.script), command: filled(params.command), cwd: filled(params.cwd) };
}

export async function runVmExec(params: VmExecParams, deps: ExecDeps): Promise<VmExecResult> {
  const max = clamp(params.maxOutputChars, DEFAULT_MAX_OUTPUT_CHARS, MAX_OUTPUT_CHARS);
  let output = "";
  let truncated = false;
  const trim = () => { if (output.length > max) { output = output.slice(-max); truncated = true; } };
  try {
    const started = await runInVm(normalizeVm(params), deps, {
      timeoutMs: clamp(params.timeoutSeconds, DEFAULT_TIMEOUT_SECONDS, MAX_TIMEOUT_SECONDS) * 1000,
      onLine: (kind, text) => {
        const line = kind === "E" ? `[stderr] ${text}` : text;
        deps.onOutput?.(line);
        output += `${line}\n`;
        // Keep the tail: the end of a failing run says why it failed.
        if (output.length > max * 2) trim();
      },
    });
    trim();
    const common = { host: started.host, output, truncated, ...(started.stopError ? { stopError: started.stopError } : {}) };
    if (started.cancelled) {
      return { ok: false, status: "cancelled", ...common, reason: started.stopError ?? "취소됐다. VM의 스크립트 프로세스를 끝냈다." };
    }
    return { ok: started.exitCode === 0 && !started.timedOut && !started.stopError, status: "ran", exitCode: started.exitCode, timedOut: started.timedOut, ...common };
  } catch (error) {
    trim();
    // Output that arrived before the failure is part of the answer.
    if (error instanceof Blocked) return { ok: false, status: "blocked", reason: error.message, ...(output ? { output, truncated } : {}) };
    throw error;
  }
}

/** Runs until the script ends or `deps.signal` aborts; on abort the VM process tree is stopped before this returns. */
export async function runVmServe(params: VmServeParams, deps: ExecDeps): Promise<VmExecResult> {
  try {
    const input = { ...normalizeVm(params), name: filled(params.name) };
    const sshExtra = forwardArgs(input.forward);
    if (input.name !== undefined && !/^[A-Za-z0-9_-]{1,40}$/.test(input.name)) blocked("name은 영문, 숫자, _, - 1~40자여야 한다");
    const name = input.name ?? ((input.forward ?? []).join("_").replaceAll(":", "-") || "default");
    for (const item of input.forward ?? []) {
      const [local, remote] = item.split(":");
      deps.onOutput?.(`FORWARD 127.0.0.1:${local} -> VM 127.0.0.1:${remote}`);
    }
    const started = await runInVm(input, deps, {
      sshExtra: sshExtra.length ? ["-o", "ExitOnForwardFailure=yes", ...sshExtra] : [],
      runName: `serve-${name}`,
      onLine: (kind, text) => deps.onOutput?.(kind === "E" ? `[stderr] ${text}` : text),
    });
    if (started.cancelled) {
      return started.stopError
        ? { ok: false, status: "cancelled", host: started.host, reason: started.stopError, stopError: started.stopError }
        : { ok: true, status: "cancelled", host: started.host, reason: "중지됐다. VM의 스크립트 프로세스를 끝냈다." };
    }
    return { ok: started.exitCode === 0, status: "ran", host: started.host, exitCode: started.exitCode };
  } catch (error) {
    if (error instanceof Blocked) return { ok: false, status: "blocked", reason: error.message };
    throw error;
  }
}

export function formatVmExecResult(result: VmExecResult): string {
  const body = result.output?.trimEnd();
  if (result.status === "blocked") return [`VM 실행 실패: ${result.reason}`, ...(body ? [body] : [])].join("\n");
  const head = result.status === "cancelled"
    ? result.reason!
    : result.timedOut ? `시간 초과. ${result.stopError ?? "VM의 스크립트 프로세스를 끝냈다."}` : `exit ${result.exitCode}${result.stopError ? `. ${result.stopError}` : ""}`;
  return [head + (result.truncated ? " (출력 앞부분 생략)" : ""), ...(body ? [body] : [])].join("\n");
}
