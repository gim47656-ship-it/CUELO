import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "./index";
import { runProcess, type Runner } from "./remote";
import { Blocked, vmStatus } from "./sync";

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

const git = (cwd: string, ...args: string[]) => {
  const out = Bun.spawnSync({ cmd: ["git", ...args], cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x.invalid" } });
  if (out.exitCode !== 0) throw new Error(out.stderr.toString());
  return out.stdout.toString().trim();
};

/** ssh 대신 받은 `-EncodedCommand`를 이 PC의 pwsh로 돌린다. VM 쪽 PowerShell과 git 동작을 그대로 확인한다. */
const localPwsh: Runner = async (command, args, options) => {
  if (command !== "ssh") return runProcess(command, args, options);
  const encoded = String(args.at(-1)).split(" ").at(-1) ?? "";
  return runProcess("pwsh", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], options);
};

describe("vm_build ignoreDirty", () => {
  test("parseConfig keeps repo-relative globs and rejects absolute, magic, backslash and parent paths", () => {
    const base = (ignore: unknown) => JSON.stringify({ host: "winboat", repos: [{ linux: "/srv/r", vm: "D:\\r", ignoreDirty: ignore }] });
    expect(parseConfig(base(["a/**/Temp.cfg"]), "c").repos[0]).toEqual({ linux: "/srv/r", vm: "D:\\r", ignoreDirty: ["a/**/Temp.cfg"] });
    expect(parseConfig(base([]), "c").repos[0]).toEqual({ linux: "/srv/r", vm: "D:\\r" });
    for (const bad of [["/abs"], [":(top)x"], ["!x"], ["a\\b"], ["a/../b"], [""], "x", [1]]) {
      expect(() => parseConfig(base(bad), "c")).toThrow(Blocked);
    }
  });

  test.skipIf(!Bun.which("pwsh"))("the VM status check leaves out only the listed paths", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "vm-ignore-")));
    dirs.push(dir);
    const repo = join(dir, "repo");
    mkdirSync(join(repo, "한글 폴더", "cfg"), { recursive: true });
    writeFileSync(join(repo, "한글 폴더", "cfg", "TempDataSave.cfg"), "0\n");
    writeFileSync(join(repo, "a.txt"), "0\n");
    git(repo, "init", "-q", "--initial-branch=main");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "m0");
    writeFileSync(join(repo, "한글 폴더", "cfg", "TempDataSave.cfg"), "1\n");
    const deps = { run: localPwsh, host: "vm", now: () => 0 };

    const ignored = await vmStatus(deps, repo, { linux: repo, vm: repo, ignoreDirty: ["*/cfg/TempDataSave.cfg"] }, "main");
    expect(ignored.statusError).toBeUndefined();
    expect(ignored.dirty).toEqual([]);

    const plain = await vmStatus(deps, repo, { linux: repo, vm: repo }, "main");
    expect(plain.dirty).toEqual(["M \"한글 폴더/cfg/TempDataSave.cfg\""]);

    writeFileSync(join(repo, "a.txt"), "1\n");
    const other = await vmStatus(deps, repo, { linux: repo, vm: repo, ignoreDirty: ["*/cfg/TempDataSave.cfg"] }, "main");
    expect(other.dirty).toEqual(["M a.txt"]);
  }, 60_000);
});
