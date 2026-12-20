import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCrossReviewRecords } from "../lib/routing-ledger";
import { createNewRelease, releaseTag, repository, ticketApproved, ticketPath, verifiedBundle, verifyReview } from "./fork-release";

const ticket = {version: "1.2.3", revision: 2, commit: "a".repeat(40), parent: "b".repeat(40), manifest: "c".repeat(64), review: "absent", data: {}};
const tag = releaseTag(ticket);
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

test("post-cap Main PASS covers the installed ticket and fork tip, not HOLD or other blobs", async () => {
  const home = await mkdtemp(join(tmpdir(), "fork-cap-"));
  try {
    const root = join(home, "src/oh-my-pi-cuelo");
    const repo = join(home, "src/CUELO-private/.git");
    const ledger = join(home, ".omp/agent/routing-ledger.jsonl");
    await mkdir(join(home, ".omp/agent"), {recursive:true});
    const files = [{path:"src/index.ts", blob:"d".repeat(40)}];
    const installed = [{path:ticketPath, blob:"e".repeat(40)}];
    const first = {type:"cross-review", root, reviewId:"first", highRisk:true, diffBase:ticket.parent, files};
    const tip = {type:"cross-review", root, reviewId:"tip", highRisk:true, previousReviewId:"first", files};
    const approval = {type:"cross-review", root:home, repo, reviewId:"ticket", highRisk:true, files:installed};
    const candidate = {...ticket, review:"tip"};
    const git = async (_dir:string, cmd:string) => cmd === "show" ? ticket.parent :
      `:100644 100644 ${ticket.parent} ${files[0].blob} M\0${files[0].path}\0`;
    for (const pass of [false, true]) {
      const resolve = {type:"cross-review-resolve", acceptedBy:"main", pass};
      const rows = [first, tip, approval, {...resolve, reviewId:"tip", files}, {...resolve, reviewId:"ticket", files:installed}];
      await writeFile(ledger, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
      const records = readCrossReviewRecords(ledger, true);
      expect(ticketApproved(records, repo, installed[0].blob)).toBe(pass);
      expect(ticketApproved(records, repo, files[0].blob)).toBe(false);
      if (!pass) await expect(verifyReview(candidate, home, git)).rejects.toThrow("review PASS");
      else {
        await verifyReview(candidate, home, git);
        await expect(verifyReview({...candidate, parent:ticket.commit}, home, git)).rejects.toThrow("review PASS");
        files[0].blob = ticket.commit;
        await expect(verifyReview(candidate, home, git)).rejects.toThrow("Unreviewed fork change");
      }
    }
  } finally { await rm(home,{recursive:true,force:true}); }
});

test("paired reviews require disjoint complete passes on the same fork parent", async () => {
  const home = await mkdtemp(join(tmpdir(), "fork-pair-"));
  try {
    const root = join(home, "src/oh-my-pi-cuelo");
    const ledger = join(home, ".omp/agent/routing-ledger.jsonl");
    await mkdir(join(home, ".omp/agent"), {recursive:true});
    const files = ["auth", "affinity", "test", "sqlite"].map((name, i) => ({
      path: `src/${name}.ts`, blob: String(i + 1).repeat(40),
    }));
    const candidate = {...ticket, review: ["main", "store"] as [string, string]};
    const git = async (_dir:string, cmd:string) => cmd === "show" ? ticket.parent :
      files.map(f => `:100644 100644 ${ticket.parent} ${f.blob} M\0${f.path}\0`).join("");
    for (const fault of ["none", "parent", "root", "risk", "hold", "overlap", "missing", "blob"]) {
      const rows = candidate.review.flatMap((reviewId, i) => {
        const part = i === 0 ? files.slice(0, fault === "missing" ? 2 : 3) :
          fault === "overlap" ? files.slice(2) : fault === "blob" ? [{...files[3], blob:ticket.commit}] : files.slice(3);
        return [
          {type:"cross-review", root:i && fault === "root" ? home : root, reviewId,
            highRisk:!(i && fault === "risk"), diffBase:i && fault === "parent" ? ticket.commit : ticket.parent, files:part},
          {type:"cross-review-resolve", reviewId, pass:!(i && fault === "hold"), files:part},
        ];
      });
      await writeFile(ledger, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
      if (fault === "none") await verifyReview(candidate, home, git);
      else await expect(verifyReview(candidate, home, git)).rejects.toThrow();
    }
    for (const count of [3, 8]) {
      const parts = Array.from({length:count}, (_, i) => ({path:`src/${i}.ts`, blob:String(i+1).repeat(40)}));
      const review = parts.map(file => file.path);
      const rows = review.flatMap((reviewId, i) => [
        {type:"cross-review", root, reviewId, highRisk:true, diffBase:ticket.parent, files:[parts[i]]},
        {type:"cross-review-resolve", reviewId, pass:true, files:[parts[i]]},
      ]);
      await writeFile(ledger, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
      const diff = async (_dir:string, cmd:string) => cmd === "show" ? ticket.parent :
        parts.map(f => `:100644 100644 ${ticket.parent} ${f.blob} M\0${f.path}\0`).join("");
      await verifyReview({...ticket, review}, home, diff);
      await expect(verifyReview({...ticket, review:review.slice(1)}, home, diff)).rejects.toThrow("Incomplete");
      for (const ids of [review.slice(0,1), [...review, review[1]], [...review, ...Array.from({length:6}, (_,i) => `extra${i}`)]])
        await expect(verifyReview({...ticket, review:ids}, home, diff)).rejects.toThrow("Invalid split");
      await expect(verifyReview({...ticket, review, data:{"packages/catalog/src/models.json":ticket.commit}}, home, diff)).rejects.toThrow("Invalid split");
      rows.at(-1)!.files = [parts[0]];
      await writeFile(ledger, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
      await expect(verifyReview({...ticket, review}, home, diff)).rejects.toThrow("coverage");
    }
  } finally { await rm(home,{recursive:true,force:true}); }
});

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

function scenario(failure = "", branch?: string) {
  const writes: string[] = [];
  const asset = {name:"file",bytes:Buffer.from("one"),hash:hash("one")};
  const ref = {ref:`refs/tags/${tag}`,object:{sha:ticket.commit}};
  const release = {id:42,tag_name:tag,draft:true,assets:[] as {name:string;digest:string;state:string}[]};
  const request = async (path: string, method?: string, body?: object) => {
    if (method) writes.push(`${method} ${path}`);
    if (!path) return {id:1489572708,full_name:failure === "repo" ? "other" : repository,permissions:{push:true}};
    if (path === `git/ref/heads/${branch ?? "cuelo-1.2.3"}`) return failure === "head" ? {object:{sha:ticket.parent}} : ref;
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
  return {writes, run:(publish=true) => createNewRelease({...ticket, branch},[asset],request,publish)};
}

test("a reviewed release branch must match the version and exact remote tip", async () => {
  const branch = "cuelo-1.2.3-release";
  expect(await scenario("", branch).run(false)).toContain("READY");
  const moved = scenario("head", branch);
  await expect(moved.run()).rejects.toThrow("Remote fork branch moved");
  expect(moved.writes).toEqual([]);
  for (const wrong of ["main", "cuelo-1.2.4-release", `${branch}/other`]) {
    const s = scenario("", wrong);
    await expect(s.run()).rejects.toThrow("Invalid fork release ticket");
    expect(s.writes).toEqual([]);
  }
});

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
