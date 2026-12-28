import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILD_RESERVATION_MS, createBuildReservationStore } from "./build-reservations";
import {
  buildConcurrencyBlockReason,
  MIN_BUILD_AVAILABLE_BYTES,
  readBuildResources,
  type BuildResourceReaders,
} from "./build-concurrency";

function fakeProc(options: { bytes?: number; argv?: string[][]; cwd?: string; fail?: string; code?: string; currentPid?: number } = {}) {
  const denied = Object.assign(new Error("proc read failed"), { code: options.code ?? "EACCES" });
  const files = new Map<string, string>([
    ["/proc/meminfo", `MemTotal: 32000000 kB\nMemAvailable: ${(options.bytes ?? MIN_BUILD_AVAILABLE_BYTES) / 1024} kB\n`],
    ["/proc/stat", "cpu 1 2 3\nbtime 1700000000\n"],
  ]);
  const pids = (options.argv ?? []).map((argv, index) => {
    const pid = String(100 + index);
    files.set(`/proc/${pid}/cmdline`, argv.join("\0") + "\0");
    files.set(`/proc/${pid}/stat`, `${pid} (next (build)) S ${Array(18).fill("0").join(" ")} 12300 0`);
    files.set(`/proc/${pid}/environ`, "OTHER=value\0CUELO_DIST_DIR=.next-verify-owner\0");
    return pid;
  });
  const logs: string[] = [];
  let reads = 0;
  const readers: BuildResourceReaders = {
    currentPid: options.currentPid ?? 999,
    listPids: () => {
      if (options.fail === "/proc") throw new Error("proc unavailable");
      return ["self", ...pids];
    },
    readFile: (path) => {
      reads += 1;
      if (path === options.fail) throw denied;
      const value = files.get(path);
      if (value === undefined) throw Object.assign(new Error("exited"), { code: "ENOENT" });
      return value;
    },
    readLink: (path) => {
      if (path === options.fail) throw denied;
      return options.cwd ?? "/work/other-maker";
    },
    log: (message) => logs.push(message),
  };
  return { readers, logs, files, reads: () => reads };
}

const buildArgv = ["/usr/bin/node", "/work/node_modules/next/dist/bin/next", "build", "--webpack"];

describe("machine-wide production build guard", () => {
  test("another build refuses and identifies PID, cwd, start time, dist and memory", () => {
    const proc = fakeProc({ argv: [buildArgv] });
    const reason = buildConcurrencyBlockReason("bun --bun next build --webpack", proc.readers);
    expect(reason).toContain("[BuildConcurrencyGuard]");
    expect(reason).toContain("pid=100 cwd=/work/other-maker");
    expect(reason).toContain("시작=2023-11-14T22:15:23.000Z");
    expect(reason).toContain("dist=.next-verify-owner");
    expect(reason).toContain("MemAvailable=6.00 GiB");
    expect(reason).toContain("한 번에 하나만");
    expect(proc.logs).toEqual([]);
  });

  test("low memory refuses without a build, exact threshold and above allow", () => {
    const low = fakeProc({ bytes: MIN_BUILD_AVAILABLE_BYTES - 1024 });
    expect(buildConcurrencyBlockReason("next build", low.readers)).toContain("프로덕션 빌드 명령을 차단");
    expect(buildConcurrencyBlockReason("next build", fakeProc().readers)).toBeUndefined();
    expect(buildConcurrencyBlockReason("next build", fakeProc({ bytes: MIN_BUILD_AVAILABLE_BYTES + 1024 }).readers)).toBeUndefined();
  });

  for (const command of [
    "npm --offline exec --call='next build'",
    "npm --prefix web exec --call='next build'",
    "npx -c='next build'",
    "npm exec -c='next build'",
    "npm --offline --prefix=web exec --call 'next build'",
    "npm --cache /tmp/cache --registry=https://registry.npmjs.org exec -c 'next build'",
    "npm --workspace web --yes exec --package=next -c='next build'",
    "env CI=1 nice npm --prefix web exec -c='next build'",
    "bash -lc \"npm --offline exec -c='next build'\"",
    "npm --scope @org exec -c='next build'",
    "npm --proxy http://localhost:8080 --cafile cert.pem exec -c='next build'",
    "npm --color always --depth 1 --auth-type legacy exec -c='next build'",
    "npm x -c='next build'",
    "npm --offline x --call='next build'",
    "npm --offline false --color exec -c='next build'",
    "npm --color always exec --offline false -c='next build'",
    "npm -L project --userconfig config -C web exec -c='next build'",
    "npm --reg https://registry.npmjs.org exec -c='next build'",
    "npm --enjoy-by 2024-01-01 exec -c='next build'",
    "npm -reg https://registry.npmjs.org x -c='next build'",
    "npm -enjoy-by 2024-01-01 x -c='next build'",
  ]) {
    test(`call form enters low-memory and active-process checks: ${command}`, () => {
      expect(buildConcurrencyBlockReason(command, fakeProc({ bytes: 1024 }).readers)).toContain("MemAvailable=0.00 GiB");
      expect(buildConcurrencyBlockReason(command, fakeProc({ argv: [buildArgv] }).readers)).toContain("pid=100");
    });
  }

  test("runners, env, wrappers, nested shells and chains reach the same refusal", () => {
    const proc = fakeProc({ argv: [buildArgv] });
    for (const command of [
      "next build", "./node_modules/.bin/next build", "bun --bun next build --webpack",
      "bunx next@16 build", "npx --yes next build", "node ./node_modules/next/dist/bin/next build",
      "bun run build", "npm run build", "pnpm build", "pnpm run build", "yarn build",
      "npm exec -- next build", "pnpm exec next build", "bun run next build",
      "pnpm --filter web build", "npm -w web run build", "yarn workspace web build", "pnpm dlx next build",
      "pnpm -w build", "pnpm --workspace-root build", "pnpm -w run build",
      "npx -w web next build", "npx -w web -c 'next build'",
      "npx -c 'next build'", "npm exec --call='next build'",
      "npx --package next -c 'next build'", "npm exec --package next --call 'next build'",
      "CUELO_DIST_DIR=.next-verify-1 bun --bun next build --webpack",
      "env CUELO_DIST_DIR=.next-verify-2 bun run build",
      "systemd-run --user --scope -p MemoryMax=8G --unit verify -- bun --bun next build",
      "systemd-run --user --scope --property=MemoryMax=8G -- bun run build",
      "systemd-run --user --scope --nice 10 next build",
      "systemd-run --user --on-active 1m --timer-property AccuracySec=1s -- next build",
      "bash -lc 'CUELO_DIST_DIR=.next-verify-3 bun --bun next build --webpack'",
      "bun test && bun run build",
    ]) {
      expect(buildConcurrencyBlockReason(command, proc.readers), command).toContain("pid=100");
    }
  });

  test("tests/typecheck/dev/start and quoted mentions never probe or refuse even under pressure", () => {
    const proc = fakeProc({ bytes: 1024, argv: [buildArgv] });
    // Positive control: removing the guard must not make this collection silently pass.
    expect(buildConcurrencyBlockReason("next build", proc.readers)).toContain("pid=100");
    const before = proc.reads();
    for (const command of [
      "bun test", "bun run typecheck", "npm run lint", "next dev", "next start",
      "bun --bun next start", "npx next dev", "pnpm test", "echo 'next build'",
      "printf '%s' 'bun run build'", "# next build\necho ok", "node -e 'console.log(\"next build\")'",
      "npx jest -c 'next build'", "npx -- jest -c 'next build'", "npm exec -- eslint -c 'next build'",
      "npx jest -c='next build'", "npm exec jest -c='next build'",
      "npm --prefix web exec -- jest -c='next build'",
      "npm --offline exec -- -c='next build'", "npx -- -c='next build'",
      "npm --prefix exec echo --call='next build'",
      "npm --cache exec echo --call='next build'",
      "npm run echo --call='next build'",
      "npm --offline exec --call=\"echo 'next build'\"",
      "echo \"npm --offline exec --call='next build'\"",
      "npm --scope exec echo --call='next build'",
      "npm --offline x jest -c='next build'",
      "npm --scope @org x -- jest -c='next build'",
    ]) expect(buildConcurrencyBlockReason(command, proc.readers), command).toBeUndefined();
    expect(proc.reads()).toBe(before);
  });

  test("running servers, tests and shell arguments are not builds; current process is excluded", () => {
    const proc = fakeProc({ argv: [
      ["next-server (v16.0.0)"], ["next-render-worker-app"], ["node", "next", "start"], ["next", "dev"],
      ["bun", "test", "build.test.ts"], ["bash", "-lc", "next build"], buildArgv,
    ], currentPid: 106 });
    expect(buildConcurrencyBlockReason("next build", fakeProc({ argv: [buildArgv] }).readers)).toContain("pid=100");
    expect(readBuildResources(proc.readers)).toEqual({ availableBytes: MIN_BUILD_AVAILABLE_BYTES, builds: [] });
    expect(buildConcurrencyBlockReason("next build", proc.readers)).toBeUndefined();
  });

  test("explicit Next build titles and package build processes refuse, multiple PIDs are listed", () => {
    const proc = fakeProc({ argv: [["next build (v16.0.0)"], ["bun", "run", "build"]] });
    const reason = buildConcurrencyBlockReason("next build", proc.readers);
    expect(reason).toContain("pid=100");
    expect(reason).toContain("pid=101");
  });

  test("private metadata still blocks builds without taking a reservation or skipping memory checks", () => {
    for (const fail of ["/proc/100/cwd", "/proc/100/environ"]) for (const code of ["EPERM", "EACCES"]) {
      const proc = fakeProc({ argv: [buildArgv, buildArgv], fail, code });
      expect(buildConcurrencyBlockReason("next build", proc.readers)).toContain("pid=101");
      expect(proc.logs).toEqual([]);
      const low = fakeProc({ argv: [buildArgv], fail, code, bytes: 5 * 1024 ** 3 });
      expect(buildConcurrencyBlockReason("next build", low.readers)).toContain("MemAvailable=5.00 GiB");
      const dir = mkdtempSync(join(tmpdir(), "build-guard-"));
      try {
        const reservation = { cwd: dir, sessionId: "first", callId: "call", store: createBuildReservationStore(dir) };
        const active = fakeProc({ argv: [buildArgv], fail, code });
        const reason = buildConcurrencyBlockReason("next build", active.readers, reservation);
        expect(reason).toContain("pid=100 cwd=<inaccessible>");
        expect(reason).not.toContain(" dist=");
        const next = { ...reservation, sessionId: "second" };
        const idle = fakeProc().readers;
        expect(buildConcurrencyBlockReason("next build", idle, next)).toBeUndefined();
        expect(buildConcurrencyBlockReason("next build", idle, reservation)).toContain("session=second");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test("call end releases quoted build examples but not background builds in executable scripts", () => {
    const root = mkdtempSync(join(tmpdir(), "build-claims-"));
    try {
      for (const [command, background] of [
        ["next build && echo 'next build --webpack &'", false],
        [`printf '%s' "next build &"; next build >log 2>&1`, false],
        [`bash -c 'next build && echo "next build &"'`, false],
        ["next build &", true],
        ["(next build >log 2>&1) & sleep 1", true],
        ["bash -c 'next build >log 2>&1 &'", true],
        [`next build && cmd='next build &' && bash -c "$cmd"`, true],
        ["npm exec --call='next build &'", true],
        ["echo 'next build &' | bash", true],
      ] as const) {
        let now = 1000;
        const dir = mkdtempSync(join(root, "claim-"));
        const store = createBuildReservationStore(dir, () => now);
        const first = { cwd: dir, sessionId: "first", callId: "a", store };
        const second = { cwd: dir, sessionId: "second", callId: "b", store: createBuildReservationStore(dir, () => now) };
        const idle = fakeProc().readers;
        expect(buildConcurrencyBlockReason(command, idle, first), command).toBeUndefined();
        expect(buildConcurrencyBlockReason("next build", idle, second), command).toContain("session=first");
        store.release(first.callId);
        if (background) {
          now += BUILD_RESERVATION_MS - 1;
          expect(buildConcurrencyBlockReason("next build", idle, second), command).toContain("session=first");
          now += 1;
        }
        expect(buildConcurrencyBlockReason("next build", idle, second), command).toBeUndefined();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a build left running by a session that died just now still holds the next one back", () => {
    const dir = mkdtempSync(join(tmpdir(), "build-guard-"));
    try {
      const store = createBuildReservationStore(dir);
      let proc = fakeProc();
      const readers = { ...proc.readers, listPids: () => proc.readers.listPids(), readFile: (path: string) => proc.readers.readFile(path) };
      const reserve: typeof store.reserve = (build, callId) => {
        // The other session claims, starts its build and dies right before this one asks for its claim.
        writeFileSync(join(dir, "1.json"), JSON.stringify({ cwd: "/other", sessionId: "died", pid: Bun.spawnSync(["true"]).pid, createdAt: Date.now() }));
        proc = fakeProc({ argv: [buildArgv] });
        return store.reserve(build, callId);
      };
      expect(buildConcurrencyBlockReason("next build", readers, { cwd: dir, sessionId: "next", callId: "call", store: { ...store, reserve } })).toContain("pidwait -p 100");
      proc = fakeProc();
      expect(buildConcurrencyBlockReason("next build", readers, { cwd: dir, sessionId: "third", callId: "call", store: createBuildReservationStore(dir) })).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("vanished PID metadata does not block a new build", () => {
    for (const fail of ["/proc/100/cwd", "/proc/100/environ"]) for (const code of ["ENOENT", "ESRCH"]) {
      const proc = fakeProc({ argv: [buildArgv], fail, code });
      expect(buildConcurrencyBlockReason("next build", proc.readers)).toBeUndefined();
      expect(proc.logs).toEqual([]);
    }
  });

  test("proc listing, meminfo, cmdline or metadata failure logs and allows", () => {
    expect(buildConcurrencyBlockReason("next build", fakeProc({ argv: [buildArgv] }).readers)).toContain("pid=100");
    for (const fail of ["/proc", "/proc/meminfo", "/proc/100/cmdline", "/proc/100/cwd", "/proc/100/stat", "/proc/stat", "/proc/100/environ"]) {
      const code = fail.endsWith("/cwd") || fail.endsWith("/environ") ? "EIO" : "EACCES";
      const proc = fakeProc({ argv: [buildArgv], fail, code });
      expect(buildConcurrencyBlockReason("next build", proc.readers), fail).toBeUndefined();
      expect(proc.logs).toHaveLength(1);
      expect(proc.logs[0]).toContain("/proc 조회 실패");
    }
  });

  test("missing MemAvailable fails open; an exited process does not hide another live build", () => {
    const missing = fakeProc();
    missing.files.set("/proc/meminfo", "MemTotal: 32000000 kB\n");
    expect(buildConcurrencyBlockReason("next build", missing.readers)).toBeUndefined();
    expect(missing.logs[0]).toContain("MemAvailable");
    const exited = fakeProc({ argv: [buildArgv, buildArgv] });
    exited.files.delete("/proc/100/cmdline");
    const reason = buildConcurrencyBlockReason("next build", exited.readers);
    expect(reason).toContain("pid=101");
    expect(reason).not.toContain("pid=100");
  });
});

describe("package build scripts", () => {
  const root = mkdtempSync(join(tmpdir(), "package-build-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const projects: Record<string, object> = {
    app: { scripts: { build: "bun run --cwd apps/desktop build", typecheck: "tsc" } },
    "app/apps/desktop": { scripts: { build: "bun run build:renderer && bun run build:main", "build:renderer": "vite build", "build:main": "bun build main.ts" } },
    web: { scripts: { build: "bun --bun next build --webpack" }, dependencies: { next: "16" } },
    outer: { scripts: { build: "npm --prefix ../web run build" } },
    wrapped: { scripts: { build: "node build.mjs" }, devDependencies: { next: "16" } },
    hook: { scripts: { build: "vite build", postbuild: "npx next build" } },
    filter: { scripts: { build: "bun run --filter '*' build" } },
    turbo: { scripts: { build: "turbo run build" } },
    unbuilt: { scripts: { test: "bun test" } },
    moved: { scripts: { build: "cd -- ../app && bun run build" } },
    rewrite: { scripts: { build: "cd -- ../unreadable && cp package.next.json package.json && npm run build" } },
    "quoted-rewrite": { scripts: { build: "cd -- '../bad manifest' && cp package.next.json package.json && npm run build" } },
    "bad manifest": {},
    "moved-next": { scripts: { build: "cd -- ../wrapped && bun run build" } },
    broken: { scripts: { build: "npm --prefix ../unreadable run build" } },
    unreadable: {},
    output: { scripts: { build: "vite build --outDir ../unreadable" } },
  };
  for (const [path, manifest] of Object.entries(projects)) {
    mkdirSync(join(root, path), { recursive: true });
    writeFileSync(join(root, path, "package.json"), path === "unreadable" || path === "bad manifest" ? "{" : JSON.stringify(manifest));
  }
  // A running Next build and 1 GiB left: every heavy build is refused here, and nothing may stay reserved.
  const reason = (command: string, project: string) => {
    let claims = 0;
    const result = buildConcurrencyBlockReason(command, fakeProc({ bytes: 1024 ** 3, argv: [buildArgv] }).readers, {
      cwd: join(root, project), sessionId: "s", callId: "c",
      store: { reserve: () => { claims += 1; return undefined; }, release: () => { claims -= 1; } },
    });
    expect(claims).toBe(0);
    return result;
  };

  for (const [command, project] of [
    ["bun run build", "app"],
    ["npm run build", "app/apps/desktop"],
    ["bun run --cwd=apps/desktop build", "app"],
    ["cd apps/desktop && bun run build 2>&1 | tail -5", "app"],
    [`cd ${root}/app; bun run build`, "web"],
    [`d=${root}/app; (cd "$d" && bun run build) & wait`, "web"],
    ["(cd ../web && ls); (bun run build)", "app"],
    ["bun run build", "output"],
    ["bun run build", "moved"],
  ] as const) {
    test(`a build that never reaches Next runs beside one and on low memory: ${project}: ${command.replace(root, "<root>")}`, () => {
      expect(reason(command, project)).toBeUndefined();
    });
  }

  for (const [command, project] of [
    ["bun run build", "web"],
    ["cd ../web && bun run build", "app"],
    ["bun run --cwd ../web build", "app"],
    ["bun --bun next build", "app"],
    ["bun run build", "outer"],
    ["bun run build", "wrapped"],
    ["bun run build", "hook"],
    ["bun run build", "filter"],
    ["bun run build", "turbo"],
    ["bun run --filter web build", "app"],
    ["npm -w web run build", "app"],
    ["bun run build", "unbuilt"],
    ["bun run build", "broken"],
    ["bun run build", "rewrite"],
    ["bun run build", "quoted-rewrite"],
    ["bun run build", "moved-next"],
    ["cd \"$SOMEWHERE\" && bun run build", "app"],
    ["cd not-created-yet && bun run build", "app"],
  ] as const) {
    test(`Next, or a build that cannot be read, keeps the rules: ${project}: ${command}`, () => {
      expect(reason(command, project)).toContain("pidwait -p 100");
    });
  }

  test("only a running package build that reaches Next holds others back", () => {
    const runner = [["bun", "run", "build"]];
    expect(buildConcurrencyBlockReason("next build", fakeProc({ argv: runner, cwd: join(root, "app") }).readers)).toBeUndefined();
    expect(buildConcurrencyBlockReason("next build", fakeProc({ argv: runner, cwd: join(root, "web") }).readers)).toContain("pid=100");
  });
});
