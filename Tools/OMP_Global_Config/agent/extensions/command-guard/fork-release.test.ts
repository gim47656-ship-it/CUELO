import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNewRelease, releaseTag, repository, verifiedBundle, verifyReview } from "./fork-release";

const ticket = {version: "1.2.3", revision: 2, commit: "a".repeat(40), parent: "b".repeat(40), manifest: "c".repeat(64), review: "absent", data: {}};
const tag = releaseTag(ticket);
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

test("missing review and substitutions of equal length fail before publication", async () => {
  const home = await mkdtemp(join(tmpdir(), "fork-check-"));
  try {
    await expect(verifyReview(ticket, home, async () => { throw Error("unexpected git"); })).rejects.toThrow("review PASS");
    const dir = join(home, ".cache", `cuelo-fork-${ticket.commit.slice(0,10)}`, tag);
    await mkdir(dir, {recursive:true});
    const packages = ["agent-core", "ai", "catalog", "coding-agent", "mnemopi", "utils"].map(pkg => ({
      name: `@oh-my-pi/pi-${pkg}`, version: ticket.version, file: `oh-my-pi-pi-${pkg}-${ticket.version}.tgz`, bytes: 3, sha256: hash("one"),
    }));
    const manifest = JSON.stringify({base: `v${ticket.version}`, commit: ticket.commit, revision: ticket.revision, packages});
    await writeFile(join(dir, "cuelo-fork.json"), manifest);
    for (const p of packages) await writeFile(join(dir,p.file), "one");
    const authorized = {...ticket,manifest:hash(manifest)};
    const assets = await verifiedBundle(authorized,home);
    await writeFile(join(dir, packages[0].file), "two");
    expect(assets[1].bytes.toString()).toBe("one");
    await expect(verifiedBundle(authorized,home)).rejects.toThrow("SHA-256");
    await expect(verifiedBundle(ticket,home)).rejects.toThrow("SHA-256");
  } finally { await rm(home,{recursive:true,force:true}); }
});

function scenario(failure = "") {
  const writes: string[] = [];
  const asset = {name:"file",bytes:Buffer.from("one"),hash:hash("one")};
  const ref = {ref:`refs/tags/${tag}`,object:{sha:ticket.commit}};
  const release = {id:42,tag_name:tag,draft:true,assets:[] as {name:string;digest:string;state:string}[]};
  const request = async (path: string, method?: string, body?: object) => {
    if (method) writes.push(`${method} ${path}`);
    if (!path) return {id:1489572708,full_name:failure === "repo" ? "other" : repository,permissions:{push:true}};
    if (path === "git/ref/heads/cuelo-1.2.3") return failure === "head" ? {object:{sha:ticket.parent}} : ref;
    if (path.startsWith("git/matching-refs/")) return failure === "tag" ? [ref] : [];
    if (path.startsWith("releases?")) return failure === "draft" ? [release] : [];
    if (path === "git/refs") {
      if (failure === "race") throw Error("already created");
      expect(body).toEqual({ref:ref.ref,sha:ticket.commit});
      return ref;
    }
    if (path === "releases") return release;
    if (path === "releases/42/assets?name=file") {
      expect(body).toEqual(asset.bytes);
      const result = {name:asset.name,state:"uploaded",digest:`sha256:${failure === "hash" ? hash("two") : asset.hash}`};
      release.assets.push(result);
      return result;
    }
    if (path === "releases/42") {
      if (method === "PATCH") { expect(body).toEqual({draft:false}); release.draft=false; }
      return release;
    }
    if (path === `git/ref/tags/${tag}`) return failure === "moved" ? {object:{sha:ticket.parent}} : ref;
    throw Error(`unexpected ${path}`);
  };
  return {writes, run:(publish=true) => createNewRelease(ticket,[asset],request,publish)};
}

test("wrong target, existing tag or draft and check-only cause no writes", async () => {
  for (const failure of ["repo","head","tag","draft"]) {
    const s = scenario(failure);
    await expect(s.run()).rejects.toThrow();
    expect(s.writes).toEqual([]);
  }
  const check = scenario();
  expect(await check.run(false)).toContain("READY");
  expect(check.writes).toEqual([]);
});

test("only the new verified draft can become public; never replace or delete on failure", async () => {
  const steps = ["POST git/refs", "POST releases", "POST releases/42/assets?name=file", "PATCH releases/42"];
  for (const failure of ["race","hash","moved"]) {
    const s = scenario(failure);
    await expect(s.run()).rejects.toThrow();
    expect(s.writes).toEqual(steps.slice(0,failure === "race" ? 1 : 3));
  }
  const ok = scenario();
  expect(await ok.run()).toBe(`https://github.com/${repository}/releases/tag/${tag}`);
  expect(ok.writes).toEqual(steps);
});
