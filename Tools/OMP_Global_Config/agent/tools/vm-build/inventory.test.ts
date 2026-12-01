import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createVmInventory } from "./inventory";
import { RESULT_MARKER, runProcess, type Runner } from "./remote";

test("linked worktree inventory is scoped, capped, cached and fails quietly", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "vm-inventory-")));
  try {
    const main = join(dir, "main");
    const linked = join(dir, "linked");
    const project = "한글 (fixture)";
    mkdirSync(main);
    function git(...args: string[]) {
      const result = Bun.spawnSync(["git", "-C", main, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args]);
      expect(result.exitCode, result.stderr.toString()).toBe(0);
    }
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "fixture");
    git("worktree", "add", "-q", "--detach", linked);
    const cwd = join(linked, project);
    mkdirSync(join(cwd, "output/operation-manuals"), { recursive: true });
    mkdirSync(join(cwd, "build/bin/Debug/CFG"), { recursive: true });
    writeFileSync(join(cwd, "output/operation-manuals/shared.pdf"), "fixture");
    writeFileSync(join(cwd, "local.cfg"), "fixture");
    writeFileSync(join(cwd, "HANDOFF.md"), "- Check `Soft_Set.cfg` and `output/operation-manuals/`.\n");
    let calls = 0;
    let now = 0;
    let fail = false;
    let onlyLocal = false;
    const run: Runner = (cmd, args, opts) => {
      if (cmd !== "ssh") return runProcess(cmd, args, opts);
      calls++;
      expect(args).toContain("ProxyCommand=docker exec -i WinBoat nc %h %p");
      const script = Buffer.from(args.at(-1)!.split(" ").at(-1)!, "base64").toString("utf16le");
      const params = JSON.parse(Buffer.from(script.match(/FromBase64String\('([^']+)'\)/)![1], "base64").toString());
      expect(params.scope).toBe(`${project}/`);
      const paths = ["/outside.cfg", "local.cfg", "../escape.cfg", "a/b/c/d/e/f/g/h/deep.txt",
        ...Array.from({ length: 15 }, (_, i) => `build/bin/Debug/CFG/${i}.cfg`),
        "build/bin/Debug/CFG/Soft_Set.cfg", "build/bin/Debug/CFG/ModelSpec.cfg",
        "output/operation-manuals/shared.pdf", "output/operation-manuals/VM-only.pdf",
      ];
      const reply = onlyLocal ? { paths: ["local.cfg"], truncated: true } : { paths };
      return Promise.resolve({ code: fail ? 255 : 0, stdout: fail ? "" : RESULT_MARKER + Buffer.from(JSON.stringify(reply)).toString("base64"), stderr: "", killed: false });
    };
    const readConfig = async () => ({ host: "winboat", repos: [{ linux: main, vm: "D:\\test" }] });
    const load = createVmInventory({ readConfig, run, now: () => now });
    const a = load(cwd);
    expect(load(cwd)).toBe(a);
    const text = (await a)!;
    expect(text).toContain('"build/bin/Debug/CFG/" (17개:');
    expect(text).toContain('"Soft_Set.cfg"');
    expect(text).toContain('"output/operation-manuals/" (1개: "VM-only.pdf")');
    expect(text).toContain("생략");
    expect(text.length).toBeLessThanOrEqual(900);
    for (const hidden of ["outside.cfg", "local.cfg", "escape.cfg", "deep.txt", "shared.pdf"]) expect(text).not.toContain(hidden);
    expect(calls).toBe(1);
    expect(await load(dir)).toBeUndefined();
    expect(calls).toBe(1);
    fail = true;
    now += 61_000;
    expect(await load(cwd)).toBeUndefined();
    expect(await load(cwd)).toBeUndefined();
    expect(calls).toBe(2);
    fail = false;
    onlyLocal = true;
    now += 5_001;
    expect(await load(cwd)).toContain("목록이 불완전함");

    // Entire output tree absent; the live regression was a literal directory label, not a sample path.
    const clean = join(main, project);
    mkdirSync(clean);
    writeFileSync(join(clean, "HANDOFF.md"), "- Check `Soft_Set.cfg` and `output/operation-manuals/`.\n");
    onlyLocal = false;
    const absentTree = await load(clean);
    expect(absentTree).toContain('"output/operation-manuals/"');
    expect(absentTree).toContain('"Soft_Set.cfg"');

    let sshSignal: AbortSignal | undefined;
    let hangs = 0;
    const hung = createVmInventory({ readConfig, timeoutMs: 500, run: (cmd, args, options) => {
      if (cmd !== "ssh") return runProcess(cmd, args, options);
      sshSignal = options?.signal;
      hangs++;
      return new Promise(() => {});
    } });
    expect(await Promise.race([hung(cwd), Bun.sleep(1_200).then(() => "hung")])).toBeUndefined();
    expect(sshSignal?.aborted).toBe(true);
    expect(await hung(cwd)).toBeUndefined();
    expect(hangs).toBe(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
