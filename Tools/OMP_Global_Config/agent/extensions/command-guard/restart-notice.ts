/**
 * 라이브 CUELO를 재시작하는 명령(`Tools/CUELO_Setup/wsl/update.sh` 실행, `systemctl --user restart|stop cuelo-30141`)을
 * Main이 사용자 입력 하나당 처음 실행하려 할 때 한 번 막아, 재시작을 먼저 사용자에게 알리게 한다.
 *
 * 근거: 2026-12-01 방향 실패 「배포 전에 재시작을 알리지 않았어요」. 사용자 결정(2026-12-01): 첫 호출만 막고 같은 호출을 다시 하면 실행한다.
 * 상태는 세션별 메모리이고, 새 사용자 입력이 다시 무장한다. 읽기·검색·편집·테스트·`status`는 호출이 아니므로 대상이 아니다.
 */

import { posix } from "node:path";

import { invokedCommandLines } from "./matcher";

const LIVE_UNIT = "cuelo-30141";
const UPDATE_TARGET = "Tools/CUELO_Setup/wsl/update.sh";
const SHELLS = new Set(["bash", "sh", "dash", "zsh"]);
const STOPPING_VERBS = new Set(["restart", "stop", "try-restart", "reload-or-restart", "try-reload-or-restart"]);
// 값을 하나 받는 셸 옵션. 값이 스크립트로 읽히지 않도록 건너뛴다(`bash -O extglob script`).
const SHELL_OPTIONS_WITH_VALUE = new Set(["-O", "+O", "-o", "+o", "--rcfile", "--init-file"]);

const baseName = (word: string): string => word.replace(/\\/g, "/").split("/").pop() ?? "";
/** `./`·`//`·`..`로 달리 쓴 같은 경로를 하나로 맞춘 뒤 라이브 update 스크립트인지 본다. */
const isUpdateScript = (path: string): boolean => /(?:^|\/)Tools\/CUELO_Setup\/wsl\/update\.sh$/.test(posix.normalize(path.replace(/\\/g, "/")));

/** 셸 인자에서 실제로 읽는 스크립트, 실행하지 않는 형태(`-n`·`-o noexec`)인지, `-c` 명령 문자열을 받는지. */
function shellScript(args: string[]): { script: string | undefined; noExec: boolean; inline: boolean } {
  let noExec = false;
  let inline = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--") return { script: args[index + 1], noExec, inline };
    if (SHELL_OPTIONS_WITH_VALUE.has(arg)) {
      if (arg === "-o" && args[index + 1] === "noexec") noExec = true;
      index += 1;
    } else if (/^-[A-Za-z]+$/.test(arg)) {
      noExec ||= arg.includes("n");
      inline ||= arg.includes("c");
    } else if (!arg.startsWith("-") && !arg.startsWith("+")) return { script: arg, noExec, inline };
  }
  return { script: undefined, noExec, inline };
}

/** 명령이 라이브 CUELO를 재시작하면 그 호출을 `update.sh`·`systemctl restart cuelo-30141`처럼 설명하고, 아니면 undefined를 돌려준다. */
export function liveRestartTarget(command: string): string | undefined {
  const lines = invokedCommandLines(command);
  // `bash -nc '…'`처럼 실행하지 않는 셸이 품은 문자열 안의 호출은 실행되지 않는다. 같은 맨 바깥 세그먼트의 중첩 호출을 함께 뺀다.
  const dormant = new Set(
    lines.flatMap(({ word, args, pipeline }) => {
      if (!SHELLS.has(baseName(word))) return [];
      const { noExec, inline } = shellScript(args);
      return noExec && inline ? [pipeline] : [];
    }),
  );
  for (const { word, args, outer } of lines) {
    if (dormant.has(outer.pipeline)) continue;
    const name = baseName(word);
    if (name === "update.sh" && isUpdateScript(word)) return UPDATE_TARGET;
    if (SHELLS.has(name)) {
      const { script, noExec } = shellScript(args);
      if (!noExec && script !== undefined && isUpdateScript(script)) return UPDATE_TARGET;
    }
    if (name === "systemctl" && args.includes("--user")) {
      const [verb, ...units] = args.filter((arg) => !arg.startsWith("-"));
      if (verb !== undefined && STOPPING_VERBS.has(verb) && units.some((unit) => unit.replace(/\.service$/, "") === LIVE_UNIT)) {
        return `systemctl --user ${verb} ${LIVE_UNIT}`;
      }
    }
  }
  return undefined;
}

export function restartNoticeReason(target: string): string {
  return (
    `[RestartNoticeGuard] \`${target}\` restarts or stops live CUELO (unit ${LIVE_UNIT}). ` +
    `Before running it, tell the user in this same response that live CUELO (unit ${LIVE_UNIT}) will restart or stop and running sessions will be interrupted. ` +
    "Then issue the same call again; it will run. This notice appears once per user input."
  );
}

/** 세션별로 이번 사용자 입력에서 예고를 이미 막았는지 기억한다. */
export function createRestartNoticeGate(): {
  noteUserInput(sessionId: string | undefined): void;
  check(sessionId: string | undefined, command: string): string | undefined;
} {
  const announced = new Set<string>();
  const key = (sessionId: string | undefined): string => sessionId ?? "";
  return {
    noteUserInput: (sessionId) => {
      announced.delete(key(sessionId));
    },
    check: (sessionId, command) => {
      const target = liveRestartTarget(command);
      if (target === undefined || announced.has(key(sessionId))) return undefined;
      announced.add(key(sessionId));
      return restartNoticeReason(target);
    },
  };
}
