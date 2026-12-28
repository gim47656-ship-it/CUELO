/**
 * 라이브 CUELO를 재시작하는 명령(`Tools/CUELO_Setup/linux/update.sh`나 옛 경로 `wsl/update.sh` 실행, `systemctl --user restart|stop cuelo-30141`)을
 * Main이 실행하려 할 때, 재시작을 사용자에게 먼저 알린다.
 * - `update.sh`: 미리 빌드가 끝난 뒤에야 재시작하므로 막지 않고 알림을 직접 띄운다. 2026-12-13~22 사무실 PC에서 모델에게 문장을 쓰게 하던 차단이
 *   59번 걸렸고, 모두 같은 호출을 한 번 더 부르는 데서 끝났다.
 * - `systemctl`: 그 자리에서 꺼지므로 첫 호출을 막고, 알린 뒤 같은 호출을 다시 하면 실행한다.
 *
 * 근거: 2026-12-01 방향 실패 「배포 전에 재시작을 알리지 않았어요」.
 * 상태는 세션별 메모리이고, 새 사용자 입력이 다시 무장한다. 읽기·검색·편집·테스트·`status`는 호출이 아니므로 대상이 아니다.
 */

import { posix } from "node:path";

import { invokedCommandLines } from "./matcher";

const LIVE_UNIT = "cuelo-30141";
// 이 저장소에는 linux/update.sh만 있다. 2026-12-08 전에 설치된 `~/cuelo-run`에는 wsl/update.sh만 있어 그 경로도 라이브 갱신으로 본다.
const UPDATE_TARGETS = ["Tools/CUELO_Setup/linux/update.sh", "Tools/CUELO_Setup/wsl/update.sh"];
const RENOTICE_MS = 10 * 60 * 1000;
const SHELLS = new Set(["bash", "sh", "dash", "zsh"]);
const STOPPING_VERBS = new Set(["restart", "stop", "try-restart", "reload-or-restart", "try-reload-or-restart"]);
// 값을 하나 받는 셸 옵션. 값이 스크립트로 읽히지 않도록 건너뛴다(`bash -O extglob script`).
const SHELL_OPTIONS_WITH_VALUE = new Set(["-O", "+O", "-o", "+o", "--rcfile", "--init-file"]);

const baseName = (word: string): string => word.replace(/\\/g, "/").split("/").pop() ?? "";
/** `./`·`//`·`..`로 달리 쓴 같은 경로를 하나로 맞춘 뒤 라이브 update 스크립트인지 본다. */
const isUpdateScript = (path: string): boolean => /(?:^|\/)Tools\/CUELO_Setup\/(?:linux|wsl)\/update\.sh$/.test(posix.normalize(path.replace(/\\/g, "/")));

const UNKNOWN_DIR = Symbol("unknown-dir");
const LITERAL = /^[A-Za-z0-9_.~\/+@:,=-]+$/;

/** `cd`·`pushd` 인자가 가리키는 위치. 변수·치환·`-`·인자 없음은 알 수 없는 위치다. */
function nextDirectory(current: string | typeof UNKNOWN_DIR | undefined, args: string[]): string | typeof UNKNOWN_DIR {
  const target = args.filter((arg) => arg !== "--" && !/^-[LPe@]+$/.test(arg))[0];
  if (target === undefined || target === "-" || !LITERAL.test(target)) return UNKNOWN_DIR;
  if (target.startsWith("/") || target.startsWith("~")) return target;
  if (current === undefined) return posix.normalize(target); // 시작 위치를 모르는 상대 위치: 끝부분만 안다
  return current === UNKNOWN_DIR ? UNKNOWN_DIR : posix.join(current, target);
}

/** 스크립트 경로를 앞선 `cd` 위치로 풀어 라이브 update 스크립트인지 본다. 위치를 모르면 `./update.sh`·`linux/update.sh`·`wsl/update.sh` 꼴을 알린다. */
function isUpdateScriptFrom(script: string, cwd: string | typeof UNKNOWN_DIR | undefined): boolean {
  if (isUpdateScript(script)) return true;
  if (script.startsWith("/") || script.startsWith("~") || cwd === undefined) return false;
  if (cwd !== UNKNOWN_DIR && !cwd.startsWith("/") && !cwd.startsWith("~")) {
    // 시작 위치를 모르는 상대 위치: 합친 경로가 라이브 스크립트 경로의 끝부분이면 그 위치에서 시작했을 수 있다.
    const joined = posix.join(cwd, script.replace(/\\/g, "/")).replace(/^(?:\.\.\/)+/, "");
    return UPDATE_TARGETS.some((target) => `/${target}`.endsWith(`/${joined}`));
  }
  if (cwd === UNKNOWN_DIR) return /^(?:\.\.\/)*(?:(?:linux|wsl)\/)?update\.sh$/.test(posix.normalize(script.replace(/\\/g, "/")));
  return isUpdateScript(posix.join(cwd, script));
}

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
  // 같은 명령줄 앞쪽의 `cd`·`pushd`가 가리킨 위치: 문자 그대로 알면 경로, 변수 등이라 모르면 UNKNOWN_DIR, 없으면 undefined.
  // 괄호 subshell마다 한 칸씩 쌓인다: 안쪽 `cd`는 닫히면 사라지고, 바깥 위치는 안쪽으로 이어진다.
  const cwds: (string | typeof UNKNOWN_DIR | undefined)[] = [undefined];
  let level = 0;
  // 품은 셸(`bash -c '…'`, 하위 셸)은 바깥 위치에서 시작하되 안에서의 이동은 밖에 영향을 주지 않는다.
  const nested = new Map<string, string | typeof UNKNOWN_DIR | undefined>();
  for (const { word, args, pipeline, depth, outer } of lines) {
    if (dormant.has(outer.pipeline)) continue;
    if (pipeline === outer.pipeline) {
      for (let at = level + 1; at <= depth; at += 1) cwds[at] = cwds[at - 1];
      cwds.length = depth + 1;
      level = depth;
    }
    const cwd = cwds[level];
    const name = baseName(word);
    const here = pipeline === outer.pipeline ? cwd : nested.has(outer.pipeline) ? nested.get(outer.pipeline) : cwd;
    if (name === "cd" || name === "pushd") {
      if (pipeline === outer.pipeline) cwds[level] = nextDirectory(cwd, args);
      else nested.set(outer.pipeline, nextDirectory(nested.has(outer.pipeline) ? nested.get(outer.pipeline) : cwd, args));
      continue;
    }
    if (name === "update.sh" && isUpdateScriptFrom(word, here)) return UPDATE_TARGETS[0];
    if (SHELLS.has(name)) {
      const { script, noExec } = shellScript(args);
      if (!noExec && script !== undefined && isUpdateScriptFrom(script, here)) return UPDATE_TARGETS[0];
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
    `Before reissuing this call, write one sentence in this response that names the unit (${LIVE_UNIT}), says live CUELO will restart or stop and running sessions will be interrupted. ` +
    "Do not claim an earlier announcement that is not in this response: an announcement from an earlier turn does not count. " +
    `Then issue the same call again; it will run if it comes within ${RENOTICE_MS / 60000} minutes. The notice repeats after that, and for each new user input.`
  );
}

export const RESTART_NOTICE_TYPE = "restart-notice";
export const UPDATE_NOTICE =
  `라이브 CUELO(${LIVE_UNIT})를 업데이트한다. 새 버전 준비가 끝나면 서버가 잠깐 재시작되고, 실행 중인 세션은 멈췄다가 이어진다. 준비가 실패하면 지금 버전이 그대로 돈다.`;
export const IDLE_UPDATE_NOTICE =
  `라이브 CUELO(${LIVE_UNIT})를 업데이트한다. 새 버전 준비가 끝나고 다른 세션이 모두 쉬면 서버가 잠깐 재시작된다. 준비가 실패하거나 4시간 안에 쉬지 않으면 지금 버전이 그대로 돈다.`;

/** 세션별로 이번 사용자 입력에서 이미 알렸는지 기억한다. 알린 지 10분이 지나 다시 부르면 다시 알린다. */
export function createRestartNoticeGate(now: () => number = Date.now): {
  noteUserInput(sessionId: string | undefined): void;
  check(sessionId: string | undefined, command: string): { block: string } | { notice: string } | undefined;
} {
  const noticedAt = new Map<string, number>();
  return {
    noteUserInput: (sessionId = "") => {
      for (const kind of ["update", "stop"]) noticedAt.delete(`${kind}\0${sessionId}`);
    },
    check: (sessionId = "", command) => {
      const target = liveRestartTarget(command);
      if (target === undefined) return undefined;
      const update = UPDATE_TARGETS.includes(target);
      // A shown update notice must not let an immediate stop through.
      const key = `${update ? "update" : "stop"}\0${sessionId}`;
      const at = noticedAt.get(key);
      if (at !== undefined && now() - at <= RENOTICE_MS) return undefined;
      noticedAt.set(key, now());
      return update ? { notice: /\s--when-idle\s/.test(command) ? IDLE_UPDATE_NOTICE : UPDATE_NOTICE } : { block: restartNoticeReason(target) };
    },
  };
}
