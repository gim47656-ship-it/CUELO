import { expect, test } from "bun:test";

import { isCheckCommand } from "./check-output-hint";

test("isCheckCommand counts runner checks and tools, not dev servers, help calls or plain commands", () => {
  for (const command of ["bun test", "bun run typecheck", "npm run lint", "tsc --noEmit", "cd x && node --test a.test.ts", "bunx vitest run",
    "cargo +nightly test --offline", "cargo --color always test", "go -C pkg test .", "dotnet build App.csproj -v q",
    "./gradlew -p android :app:testDebugUnitTest", "python3 -m unittest discover -s tests", "javac --release 17 A.java", "javac -h headers A.java"]) {
    expect(isCheckCommand(command), command).toBe(true);
  }
  for (const command of ["ls -la", "bun run dev", "git status", "bun test --help", "echo bun test", "npm install",
    "cargo run test", "cargo help test", "cargo test -h", "dotnet --version", "./gradlew --stop", "./gradlew help --task test", "python3 -m http.server", "javac -version"]) {
    expect(isCheckCommand(command), command).toBe(false);
  }
});
