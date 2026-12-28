import { describe, expect, mock, test } from "bun:test";

import { createRestartNoticeGate, IDLE_UPDATE_NOTICE, liveRestartTarget, RESTART_NOTICE_TYPE, UPDATE_NOTICE } from "./restart-notice";

// Same loader boundary as runtime-guard.test.ts: the mirror has no OMP runtime package.
mock.module("@oh-my-pi/pi-coding-agent", () => ({
  isToolCallEventType: (toolName: string, event: { toolName?: string }) => event.toolName === toolName,
}));
const { createCommandGuard } = await import("./index");

type Handler = (event: unknown, ctx: unknown) => unknown;

function wired(agent: Record<string, unknown>) {
  const handlers: Record<string, Handler[]> = {};
  const sent: unknown[] = [];
  const pi = { on: (name: string, handler: Handler) => void (handlers[name] ??= []).push(handler), sendMessage: (message: unknown) => void sent.push(message) };
  createCommandGuard({ buildReservationStore: { reserve: () => undefined, release: () => {} } })(pi as never);
  const ctx = { cwd: process.cwd(), agent, sessionManager: { getSessionId: () => "wired" } };
  const emit = async (name: string, event: unknown) => {
    let result: unknown;
    for (const handler of handlers[name] ?? []) result = (await handler(event, ctx)) ?? result;
    return result;
  };
  return { bash: (command: string) => emit("tool_call", { toolName: "bash", toolCallId: "restart-notice", input: { command } }), emit, sent };
}


const SYSTEMD_RUN =
  'systemd-run --user --unit=cuelo-update-$(date +%s) --collect --setenv=PATH="$PATH" bash ~/cuelo-run/Tools/CUELO_Setup/linux/update.sh abc123 "$PI_SESSION_ID"';

describe("restart notice gate", () => {
  test("(1) the documented systemd-run command is announced once and never blocked", () => {
    const gate = createRestartNoticeGate();
    expect(gate.check("s", SYSTEMD_RUN)).toEqual({ notice: UPDATE_NOTICE });
    expect(UPDATE_NOTICE).toContain("cuelo-30141");
    expect(UPDATE_NOTICE).toContain("재시작");
    expect(gate.check("s", SYSTEMD_RUN)).toBeUndefined();
    // An announced update must not let an immediate stop through.
    expect(gate.check("s", "systemctl --user stop cuelo-30141")).toHaveProperty("block");
  });

  test("an update that waits for other sessions says so", () => {
    const command = SYSTEMD_RUN.replace("update.sh abc123", "update.sh --after-ci --when-idle abc123");
    expect(createRestartNoticeGate().check("s", command)).toEqual({ notice: IDLE_UPDATE_NOTICE });
  });

  test("(2) direct bash and direct execution are triggers", () => {
    expect(liveRestartTarget("bash ~/cuelo-run/Tools/CUELO_Setup/wsl/update.sh abc")).toBeDefined();
    expect(liveRestartTarget("sh -x /home/user/cuelo-run/Tools/CUELO_Setup/wsl/update.sh abc")).toBeDefined();
    expect(liveRestartTarget("~/cuelo-run/Tools/CUELO_Setup/wsl/update.sh abc")).toBeDefined();
  });

  test("the linux path and the old wsl link both name the linux script", () => {
    const live = "Tools/CUELO_Setup/linux/update.sh";
    expect(liveRestartTarget("bash ~/cuelo-run/Tools/CUELO_Setup/linux/update.sh abc")).toBe(live);
    expect(liveRestartTarget("bash ~/cuelo-run/Tools/CUELO_Setup/wsl/update.sh abc")).toBe(live);
    expect(liveRestartTarget("cd ~/cuelo-run/Tools/CUELO_Setup/linux && ./update.sh r")).toBe(live);
    expect(liveRestartTarget("cd ~/cuelo-run/Tools/CUELO_Setup && bash linux/update.sh r")).toBe(live);
    expect(liveRestartTarget("cat Tools/CUELO_Setup/linux/update.sh")).toBeUndefined();
    expect(liveRestartTarget("bash -n Tools/CUELO_Setup/linux/update.sh")).toBeUndefined();
    expect(liveRestartTarget("cd /tmp && bash linux/update.sh")).toBeUndefined();
  });

  test("(3) reading, searching and testing the paths are not triggers", () => {
    expect(liveRestartTarget("cat Tools/CUELO_Setup/wsl/update.sh")).toBeUndefined();
    expect(liveRestartTarget("rg update.sh")).toBeUndefined();
    expect(liveRestartTarget("bun test wsl/update.test.mjs")).toBeUndefined();
    expect(liveRestartTarget("bash -n Tools/CUELO_Setup/wsl/update.test.sh")).toBeUndefined();
  });

  test("review fixes: syntax-only runs, option values, spelled-out paths, multi-unit and look-alike directories", () => {
    const script = "Tools/CUELO_Setup/wsl/update.sh";
    expect(liveRestartTarget(`bash -n ${script}`)).toBeUndefined();
    expect(liveRestartTarget(`bash -O extglob ${script}`)).toBeDefined();
    expect(liveRestartTarget(`bash -o pipefail -- ${script}`)).toBeDefined();
    expect(liveRestartTarget("sh Tools/CUELO_Setup/wsl/./update.sh")).toBeDefined();
    expect(liveRestartTarget("bash Tools//CUELO_Setup/cloud/../wsl/update.sh")).toBeDefined();
    expect(liveRestartTarget("systemctl --user restart worker.service cuelo-30141.service")).toBeDefined();
    expect(liveRestartTarget("sh /tmp/fixtures/CUELO_Setup/wsl/update.sh")).toBeUndefined();
    const gate = createRestartNoticeGate();
    expect(gate.check("s", `bash -n ${script}`)).toBeUndefined();
    expect(gate.check("s", `bash ${script}`)).toBeDefined();
  });

  test("verifier V1: no-exec shell forms never trigger or consume the allowance", () => {
    const script = "Tools/CUELO_Setup/wsl/update.sh";
    expect(liveRestartTarget(`bash -o noexec ${script}`)).toBeUndefined();
    expect(liveRestartTarget(`bash -nc 'bash ${script} r'`)).toBeUndefined();
    expect(liveRestartTarget(`bash -cn 'bash ${script} r'`)).toBeUndefined();
    expect(liveRestartTarget(`bash -c 'bash ${script} r'`)).toBeDefined();
    const gate = createRestartNoticeGate();
    expect(gate.check("s", `bash -o noexec ${script}`)).toBeUndefined();
    expect(gate.check("s", `bash -nc 'bash ${script} r'`)).toBeUndefined();
    expect(gate.check("s", `bash ${script}`)).toBeDefined();
  });

  test("verifier V2: try-restart of the live unit is deliberately a trigger (it restarts a running unit)", () => {
    expect(liveRestartTarget("systemctl --user try-restart cuelo-30141")).toContain("try-restart cuelo-30141");
  });

  test("verifier V3: the notice is true for stop as well as restart", () => {
    const outcome = createRestartNoticeGate().check("s", "systemctl --user stop cuelo-30141");
    const reason = outcome && "block" in outcome ? outcome.block : "";
    expect(reason).toContain("will restart or stop");
    expect(reason).toContain("running sessions will be interrupted");
  });

  test("(4) systemctl restart/stop of the live unit is a trigger, status is not", () => {
    expect(liveRestartTarget("systemctl --user restart cuelo-30141")).toContain("restart cuelo-30141");
    expect(liveRestartTarget("systemctl --user stop cuelo-30141.service")).toBeDefined();
    expect(liveRestartTarget("systemctl --user status cuelo-30141")).toBeUndefined();
    expect(liveRestartTarget("systemctl --user restart other-unit")).toBeUndefined();
    expect(liveRestartTarget("systemctl restart cuelo-30141")).toBeUndefined();
  });

  test("(5) a command inside a compound line is a trigger", () => {
    expect(liveRestartTarget("cd x && bash ~/cuelo-run/Tools/CUELO_Setup/wsl/update.sh r")).toBeDefined();
    expect(liveRestartTarget("echo hi; bash -c 'bash Tools/CUELO_Setup/wsl/update.sh r'")).toBeDefined();
  });

  test("(7) a new user input re-arms the block, per session", () => {
    const gate = createRestartNoticeGate();
    expect(gate.check("a", SYSTEMD_RUN)).toBeDefined();
    expect(gate.check("a", SYSTEMD_RUN)).toBeUndefined();
    expect(gate.check("b", SYSTEMD_RUN)).toBeDefined();
    gate.noteUserInput("a");
    expect(gate.check("a", SYSTEMD_RUN)).toBeDefined();
    expect(gate.check("a", SYSTEMD_RUN)).toBeUndefined();
  });

  test("(8) another update.sh directory is not a trigger", () => {
    expect(liveRestartTarget("bash Tools/CUELO_Setup/cloud/update.sh")).toBeUndefined();
    expect(liveRestartTarget("Tools/CUELO_Setup/cloud/update.sh")).toBeUndefined();
  });

  test("(9) mentions inside quotes or heredoc text are not triggers", () => {
    expect(liveRestartTarget('echo "bash ~/cuelo-run/Tools/CUELO_Setup/wsl/update.sh abc"')).toBeUndefined();
    expect(liveRestartTarget("echo 'systemctl --user restart cuelo-30141'")).toBeUndefined();
    expect(liveRestartTarget("cat <<'EOF'\nbash Tools/CUELO_Setup/wsl/update.sh r\nsystemctl --user restart cuelo-30141\nEOF")).toBeUndefined();
  });

  test("a non-triggering command leaves the block armed", () => {
    const gate = createRestartNoticeGate();
    expect(gate.check("s", "ls")).toBeUndefined();
    expect(gate.check("s", SYSTEMD_RUN)).toBeDefined();
  });

  test("(6) wired into command-guard: an update runs with a visible notice, a direct restart is blocked once, a Maker gets neither", async () => {
    const main = wired({ kind: "main", id: "Main", name: "main", depth: 0 });
    const notice = expect.objectContaining({ customType: RESTART_NOTICE_TYPE, content: UPDATE_NOTICE, display: true });
    expect(await main.bash(SYSTEMD_RUN)).toBeUndefined();
    expect(await main.bash(SYSTEMD_RUN)).toBeUndefined();
    expect(main.sent).toEqual([notice]);
    await main.emit("input", { source: "rpc", text: "go ahead" });
    expect(await main.bash(SYSTEMD_RUN)).toBeUndefined();
    expect(main.sent).toEqual([notice, notice]);
    expect(await main.bash("systemctl --user restart cuelo-30141")).toMatchObject({ block: true, reason: expect.stringContaining("[RestartNoticeGuard]") });
    expect(await main.bash("systemctl --user restart cuelo-30141")).toBeUndefined();
    expect(await main.bash("systemctl --user status cuelo-30141")).toBeUndefined();
    const maker = wired({ kind: "sub", id: "Maker-1", name: "maker", depth: 1 });
    expect(await maker.bash(SYSTEMD_RUN)).toBeUndefined();
    expect(await maker.bash("systemctl --user restart cuelo-30141")).toBeUndefined();
    expect(maker.sent).toEqual([]);
  });

  test("relative script paths resolve against earlier literal cd/pushd; unknown cd fails toward announcing", () => {
    const live = "Tools/CUELO_Setup/linux/update.sh";
    expect(liveRestartTarget("cd ~/cuelo-run/Tools/CUELO_Setup/wsl && ./update.sh r")).toBe(live);
    expect(liveRestartTarget("cd ~/cuelo-run/Tools/CUELO_Setup && bash wsl/update.sh r")).toBe(live);
    expect(liveRestartTarget("pushd /home/user/cuelo-run/Tools/CUELO_Setup/wsl && ./update.sh r")).toBe(live);
    expect(liveRestartTarget("cd /home/user/cuelo-run && cd Tools/CUELO_Setup/wsl && ./update.sh")).toBe(live);
    expect(liveRestartTarget('cd "$X" && ./update.sh')).toBe(live);
    expect(liveRestartTarget("cd wsl && ./update.sh r")).toBe(live);
    expect(liveRestartTarget('cd "$X" && bash wsl/./update.sh r')).toBe(live);
    expect(liveRestartTarget("cd ~/cuelo-run/Tools/CUELO_Setup/wsl && bash -c 'cd /tmp' && ./update.sh r")).toBe(live);
    expect(liveRestartTarget("cd Tools && bash CUELO_Setup/wsl/update.sh")).toBe(live);
    expect(liveRestartTarget("cd /tmp && bash -c 'cd /repo/Tools/CUELO_Setup/wsl && ./update.sh'")).toBe(live);
    // A parenthesized cd does not leak out, in either direction.
    expect(liveRestartTarget("cd /tmp; (cd /example/Tools/CUELO_Setup/wsl); ./update.sh")).toBeUndefined();
    expect(liveRestartTarget("cd /example/Tools/CUELO_Setup/wsl; (cd /tmp); ./update.sh")).toBe(live);
    expect(liveRestartTarget("cd /example/Tools/CUELO_Setup/wsl; (cd /tmp && ./update.sh)")).toBeUndefined();
    expect(liveRestartTarget("(cd /example/Tools/CUELO_Setup/wsl && ./update.sh)")).toBe(live);
    expect(liveRestartTarget("cd /example/Tools/CUELO_Setup/wsl && (./update.sh)")).toBe(live);
    expect(liveRestartTarget("cd /tmp && ./update.sh")).toBeUndefined();
    expect(liveRestartTarget("cd /tmp && bash wsl/update.sh")).toBeUndefined();
    expect(liveRestartTarget("./update.sh")).toBeUndefined();
  });

  test("the block reason demands a same-response sentence and re-arms after 10 minutes", () => {
    let clock = 0;
    const gate = createRestartNoticeGate(() => clock);
    const command = "systemctl --user restart cuelo-30141";
    const block = expect.stringMatching(/running sessions will be interrupted[\s\S]*Do not claim an earlier announcement/);
    expect(gate.check("s", command)).toEqual({ block });
    clock = 9 * 60 * 1000;
    expect(gate.check("s", command)).toBeUndefined();
    clock = 11 * 60 * 1000;
    expect(gate.check("s", command)).toEqual({ block });
  });
});
