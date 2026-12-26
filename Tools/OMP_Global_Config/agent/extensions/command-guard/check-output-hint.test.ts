import { expect, test } from "bun:test";

import { isCheckCommand } from "./check-output-hint";

test("isCheckCommand counts runner checks and tools, not dev servers, help calls or plain commands", () => {
  for (const command of ["bun test", "bun run typecheck", "npm run lint", "tsc --noEmit", "cd x && node --test a.test.ts", "bunx vitest run"]) {
    expect(isCheckCommand(command), command).toBe(true);
  }
  for (const command of ["ls -la", "bun run dev", "git status", "bun test --help", "echo bun test", "npm install"]) {
    expect(isCheckCommand(command), command).toBe(false);
  }
});
