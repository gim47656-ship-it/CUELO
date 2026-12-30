import { describe, expect, test } from "bun:test";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import toolRecoveryHint, { ENOBUFS_HINT, LINUX_OPEN_HINT, PRIVATE_TMP_HINT, READ_TEXT_JSON_HINT, recoveryHint } from "../../cuelo-plugins/tool-recovery-hint";

type Handler = (event: Record<string, unknown>, ctx: unknown) => unknown;

function emit(toolName: string, text: string, isError = true, sessionId?: string) {
  let handler: Handler | undefined;
  toolRecoveryHint({ on: (_name: string, h: Handler) => { handler = h; } } as unknown as ExtensionAPI);
  const out = handler!({ type: "tool_result", toolCallId: "c1", input: {}, toolName, isError, content: [{ type: "text", text }] },
    { sessionManager: { getSessionId: () => sessionId } }) as
    | { content?: { type: string; text: string }[] }
    | undefined;
  return out?.content?.[0]?.text;
}

// 2026-11-02~09 세션에 실제로 돌아온 문구 그대로다.
const JOB = "Background job or service not found: ScreenGlitchFix";
const ENOBUFS = "Error: spawnSync git ENOBUFS (stdout or stderr buffer reached maxBuffer size limit)\n    at spawnSync (node:child_process:287:35)";
const SHOWING = 'SyntaxError: JSON Parse error: Unexpected identifier "Showing"\n    at <parse> (:0)';

describe("tool-recovery-hint", () => {
  test("사라진 job id는 그 id의 agent://·history://와 proc:// 목록을 안내하고 원래 문구를 남긴다", () => {
    const text = emit("read", JOB) ?? "";
    expect(text).toStartWith(JOB);
    expect(text).toContain("agent://ScreenGlitchFix");
    expect(text).toContain("history://ScreenGlitchFix");
    expect(text).toContain("read proc://");
    const viaEval = emit("eval", `Error: ${JOB.replace("ScreenGlitchFix", "bg_34")}\n    at wrappedExecute`) ?? "";
    expect(viaEval).toContain("agent://bg_34");
    const servicesDown = emit("read", "Background job or service not found: bg_16 (services unavailable: broker down)") ?? "";
    expect(servicesDown).toContain("agent://bg_16");
  });

  test("eval ENOBUFS와 read 텍스트 JSON 파싱은 각자 고칠 방법을 덧붙인다", () => {
    expect(emit("eval", ENOBUFS)).toBe(`${ENOBUFS}\n\n${ENOBUFS_HINT}`);
    expect(emit("eval", SHOWING)).toBe(`${SHOWING}\n\n${READ_TEXT_JSON_HINT}`);
  });

  // 2026-12-21~23 사무실 세션에 돌아온 문구. 앞에 셀 출력이 붙은 경우도 있었다.
  test("Linux에서 폴더나 파일을 못 연 오류는 xdg-open을 안내하고, 다른 OS와 다른 도구에는 붙이지 않는다", () => {
    const folder = "[]\n\nToolError: InvalidTarget: Linux application paths must be absolute .desktop files\n    at computer.call (js-cell.js)\n\nCommand exited with code 1";
    const file = "ToolError: Unsupported: apps.open opens files, folders and URLs (app, reveal) on macOS only; here it takes an application ID, name or path";
    for (const text of [folder, file]) {
      expect(recoveryHint("eval", text, "linux")).toBe(LINUX_OPEN_HINT);
      expect(recoveryHint("eval", text, "win32")).toBeUndefined();
      expect(recoveryHint("bash", text, "linux")).toBeUndefined();
    }
    // 실행 파일 경로와 폴더 경로는 같은 문구로 거절되므로 두 방법이 모두 있어야 한다.
    expect(LINUX_OPEN_HINT).toContain("computer.apps.list(");
    expect(LINUX_OPEN_HINT).toContain("setsid xdg-open");
  });

  // 2026-12-27~28 집 세션에 돌아온 문구.
  test("격리된 Maker에서 못 찾은 /tmp 경로에만 전용 /tmp를 안내한다", () => {
    const key = Symbol.for("@cuelo/scope-worker/directory-session");
    const before = Reflect.get(globalThis, key);
    Reflect.set(globalThis, key, (id: string) => id === "confined");
    try {
      const file = "Path '/tmp/ade-sheet.png' not found — folder exists but has no similar name; list /tmp first";
      const folder = "Working directory does not exist: /tmp/agym";
      expect(emit("read", file, true, "confined")).toBe(`${file}\n\n${PRIVATE_TMP_HINT}`);
      expect(emit("bash", folder, true, "confined")).toBe(`${folder}\n\n${PRIVATE_TMP_HINT}`);
      expect(emit("read", file, true, "main")).toBeUndefined();
      expect(emit("bash", folder)).toBeUndefined();
      expect(emit("read", file.replaceAll("/tmp", "/srv/tmp"), true, "confined")).toBeUndefined();
      expect(emit("read", "Path '/tmp/../var/tmp/missing.png' not found", true, "confined")).toBeUndefined();
      expect(emit("bash", "Working directory does not exist: /tmp/../srv", true, "confined")).toBeUndefined();
      expect(emit("bash", `log line\n${folder}`, true, "confined")).toBeUndefined();
    } finally {
      if (before === undefined) Reflect.deleteProperty(globalThis, key);
      else Reflect.set(globalThis, key, before);
    }
  });

  test("다른 JSON 오류, 다른 도구의 같은 문구, 성공 결과, 이미 붙은 안내는 그대로 둔다", () => {
    expect(emit("eval", 'SyntaxError: JSON Parse error: Expected "}"')).toBeUndefined();
    expect(emit("bash", ENOBUFS)).toBeUndefined();
    expect(emit("bash", SHOWING)).toBeUndefined();
    expect(emit("read", JOB, false)).toBeUndefined();
    expect(emit("eval", `${ENOBUFS}\n\n${ENOBUFS_HINT}`)).toBeUndefined();
  });
});
