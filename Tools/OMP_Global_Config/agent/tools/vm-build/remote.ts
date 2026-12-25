/**
 * Linux에서 SSH로 Windows VM(PowerShell 5.1 기본 셸)에 스크립트를 보내고 결과를 받는 부분.
 *
 * 스크립트는 UTF-16LE base64(`-EncodedCommand`)로, 매개변수는 UTF-8 JSON base64로 보낸다. 한글 경로가 셸 따옴표와
 * 코드페이지를 거치지 않게 하려는 것이다. 결과도 UTF-8 JSON을 base64로 한 줄에 담아 돌려받는다. sshd 기본 셸(바깥
 * PowerShell)이 안쪽 PowerShell 출력을 OEM 코드페이지로 다시 읽어도 ASCII만 지나가므로 한글이 깨지지 않는다.
 */
import { execFileSync, spawn } from "node:child_process";
import { accessSync, constants, createWriteStream, existsSync } from "node:fs";

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  /** 주면 stdout을 이 파일에 쓰고 문자열로는 모으지 않는다(pack처럼 큰 바이너리). */
  stdoutFile?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface RunResult { code: number; stdout: string; stderr: string; killed: boolean }
export type Runner = (command: string, args: string[], options?: RunOptions) => Promise<RunResult>;

const SG_PROXY = "proxycommand /usr/bin/sg docker -c 'docker exec -i WinBoat nc %h %p'";
// OpenBSD nc otherwise keeps the socket alive after ssh exits. Orphan sessions eventually stall the VM's SSH banner.
const DIRECT_PROXY = "ProxyCommand=docker exec -i WinBoat nc -q 0 -w 90 %h %p";

/** Re-read the effective profile for each connection. An Include or Match can change even when ~/.ssh/config did not. */
function sgWrapperUnneeded(): boolean {
  try {
    accessSync("/var/run/docker.sock", constants.W_OK);
    return execFileSync("ssh", ["-G", "winboat"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 }).split("\n").includes(SG_PROXY);
  } catch { return false; }
}

/**
 * `winboat`로 가는 ssh·scp(낮은 우선순위로 감싼 것 포함)의 인자. setgid가 막힌 세션에서는 설정의 `sg docker` 감싸기가
 * exit 255로 끝나므로, 소켓 권한이 이미 있으면 처음부터 감싸기 없이 붙는다. 다른 host와 다르게 정한 ProxyCommand는 그대로 둔다.
 */
export function winboatRoute(command: string, args: string[], unneeded: () => boolean = sgWrapperUnneeded): string[] {
  const wrapped = command === "/usr/bin/ionice" || command === "nice";
  const at = wrapped ? args.indexOf("scp") + 1 : 0;
  if (at === 0 && command !== "ssh" && command !== "scp") return args;
  // The VM tools pass just two operands: ssh host + one command, or scp local + host:destination.
  // Don't guess which operand is the host for any other invocation.
  let operand = at;
  while (operand < args.length - 2) {
    const option = args[operand++];
    if (option === "-q") continue;
    if (option !== "-o" && option !== "-L") return args;
    if (/^(?:proxycommand|proxyjump)[= ]/i.test(args[operand++] ?? "")) return args;
  }
  if (operand !== args.length - 2) return args;
  const target = command === "ssh" ? args[operand] === "winboat" : args[operand + 1]?.startsWith("winboat:");
  if (!target || !unneeded()) return args;
  const keepalive = command === "ssh" ? [] : ["-o", "ServerAliveInterval=30"];
  return [...args.slice(0, at), "-o", DIRECT_PROXY, ...keepalive, ...args.slice(at)];
}

const MAX_CAPTURE = 64 * 1024 * 1024;

export const runProcess: Runner = (command, args, options = {}) => {
  // 이미 취소된 신호에는 abort 이벤트가 다시 오지 않으므로 띄우기 전에 거른다.
  if (options.signal?.aborted) return Promise.resolve({ code: 128, stdout: "", stderr: "", killed: true });
  const { promise, resolve, reject } = Promise.withResolvers<RunResult>();
  const child = spawn(command, winboatRoute(command, args), { cwd: options.cwd, env: options.env ?? process.env, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  let killed = false;
  let settled = false;
  const kill = () => {
    if (child.exitCode === null) {
      killed = true;
      child.kill("SIGTERM");
    }
  };
  const timer = options.timeoutMs ? setTimeout(kill, options.timeoutMs) : undefined;
  options.signal?.addEventListener("abort", kill, { once: true });
  const finish = () => {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", kill);
  };
  let fileDone = Promise.resolve();
  if (options.stdoutFile) {
    const written = Promise.withResolvers<void>();
    const out = createWriteStream(options.stdoutFile);
    out.on("finish", written.resolve).on("error", written.reject);
    child.stdout.pipe(out);
    fileDone = written.promise;
  } else {
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (stdout.length < MAX_CAPTURE) stdout += chunk;
    });
  }
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    if (stderr.length < MAX_CAPTURE) stderr += chunk;
  });
  child.on("error", (error) => {
    if (settled) return;
    settled = true;
    finish();
    reject(error);
  });
  child.on("close", (code, signal) => {
    if (settled) return;
    settled = true;
    finish();
    fileDone.then(() => resolve({ code: code ?? (signal ? 128 : 1), stdout, stderr, killed }), reject);
  });
  child.stdin.on("error", () => {});
  child.stdin.end(options.input ?? "");
  return promise;
};

/** vm_build가 취소를 관찰했다. `started`면 끊긴 명령이 이미 돌고 있었고, `duringApply`면 그 명령이 VM 사본을 바꾸는 반영이었다. */
export class Cancelled extends Error {
  constructor(readonly started: boolean, readonly duringApply = false) {
    super(started ? "cancelled a running command" : "cancelled before the next command");
  }
}

/**
 * 한 번의 vm_build가 띄우는 모든 명령(로컬 git·scp·ssh)에 같은 취소 신호를 붙인다. 취소된 뒤에는 새 명령을 시작하지 않고,
 * 취소로 끊긴 명령은 실패 결과 대신 Cancelled로 바꾼다. 그래서 단계마다 따로 검사하지 않아도 취소 뒤 다음 단계로 넘어가지
 * 않는다. 취소 전에 정상으로 끝난 명령의 결과는 그대로 쓴다.
 */
export function cancellable(run: Runner, signal: AbortSignal | undefined): Runner {
  if (!signal) return run;
  return async (command, args, options) => {
    if (signal.aborted) throw new Cancelled(false);
    const result = await run(command, args, { ...options, signal });
    if (signal.aborted && result.killed) throw new Cancelled(true);
    return result;
  };
}

/**
 * 무거운 Linux 쪽 명령(큰 저장소 status·add·pack)을 낮은 CPU·I/O 우선순위로 감싼다. 화면 끊김의 원인이 밝혀지지 않아
 * 효과를 주장하지 않는다. 다른 일을 덜 방해하게 하는 보수적 기본값일 뿐이다.
 */
export function lowPriority(command: string, args: string[]): [string, string[]] {
  if (existsSync("/usr/bin/ionice")) return ["/usr/bin/ionice", ["-c", "3", "nice", "-n", "10", command, ...args]];
  return ["nice", ["-n", "10", command, ...args]];
}

export const RESULT_MARKER = "__CUELO_VM_RESULT__";
/** Windows 명령줄 한도 32767자 안에 바깥 셸 명령까지 들어가도록 남긴 여유. */
const MAX_ENCODED = 30000;

const PRELUDE = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}
$OutputEncoding = [Text.Encoding]::UTF8
try { (Get-Process -Id $PID).PriorityClass = 'BelowNormal' } catch {}
$P = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__PARAMS__')) | ConvertFrom-Json
function Emit($obj) {
  $json = $obj | ConvertTo-Json -Compress -Depth 8
  [Console]::Out.WriteLine('${RESULT_MARKER}' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json)))
  exit 0
}
function G {
  param([string[]]$A)
  $ErrorActionPreference = 'Continue'
  $o = & git -c "safe.directory=$($P.safe)" -c core.quotepath=false -C $P.repo @A 2>&1 | ForEach-Object { "$_" }
  [pscustomobject]@{ code = $LASTEXITCODE; out = ((@($o) -join "` + "`n" + String.raw`").Trim()) }
}
# Working tree status without the $P.exclude pathspecs (config ignoreDirty).
function St {
  G (@('status','--porcelain','--untracked-files=normal','--','.') + @($P.exclude | Where-Object { $_ }))
}
trap { Emit @{ fatal = "$_" } }
`;

/** 매개변수를 끼운 전체 스크립트를 `-EncodedCommand` 값(UTF-16LE base64)으로 만든다. */
export function encodeRemoteScript(body: string, params: unknown): string {
  const payload = Buffer.from(JSON.stringify(params), "utf8").toString("base64");
  const script = `${PRELUDE.replace("__PARAMS__", payload)}\n${body}\n`;
  return Buffer.from(script, "utf16le").toString("base64");
}

/** ssh 출력에서 마지막 결과 줄을 찾아 JSON으로 푼다. 결과 줄이 없으면 ssh·PowerShell이 그 전에 끝난 것이다. */
export function parseRemoteResult<T>(result: RunResult): T {
  const line = result.stdout.split(/\r?\n/).reverse().find((item) => item.startsWith(RESULT_MARKER));
  if (!line) {
    const detail = (result.stderr.trim() || result.stdout.trim()).slice(-2000) || "출력 없음";
    throw new Error(`VM 명령이 결과를 돌려주지 않았다(ssh exit ${result.code}${result.killed ? ", 시간 초과 또는 취소" : ""}): ${detail}`);
  }
  return JSON.parse(Buffer.from(line.slice(RESULT_MARKER.length).trim(), "base64").toString("utf8")) as T;
}

export function sshArgs(host: string, encoded: string): string[] {
  return [
    "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=30",
    host, `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${encoded}`,
  ];
}

/** `run`은 취소 신호가 붙은 runner다(`cancellable`). */
export async function runRemote<T>(run: Runner, host: string, body: string, params: unknown, timeoutMs: number): Promise<T> {
  const encoded = encodeRemoteScript(body, params);
  if (encoded.length > MAX_ENCODED) throw new Error(`VM 스크립트가 Windows 명령줄 한도를 넘는다(${encoded.length}자)`);
  return parseRemoteResult<T>(await run("ssh", sshArgs(host, encoded), { timeoutMs }));
}
