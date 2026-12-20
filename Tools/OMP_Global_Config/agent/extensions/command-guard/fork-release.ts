import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { chainOf, passedResolvesInRoot } from "../lib/cross-review";
import { readCrossReviewRecords, type CrossReviewLedgerRecord } from "../lib/routing-ledger";

export const repository = "gim47656-ship-it/oh-my-pi-cuelo";
export const ticketPath = "Tools/CUELO_Setup/files/fork-release.json";
const packages = ["pi-agent-core", "pi-ai", "pi-catalog", "pi-coding-agent", "pi-mnemopi", "pi-utils"];
const supplemental = new Set([
  "packages/catalog/src/compat/rules.json", "packages/catalog/src/models.json",
  "packages/catalog/src/compat/rules/providers/openai-codex.kdl",
  "packages/coding-agent/src/prompts/system/persistent-thinking.md",
]);
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
export interface Ticket {
  version: string; revision: number; commit: string; parent: string; review: string | string[];
  branch?: string;
  manifest: string; data: Record<string, string>;
}
export function releaseTag(t: Ticket): string {
  if (!/^\d+\.\d+\.\d+$/.test(t.version) || !Number.isSafeInteger(t.revision) || t.revision < 1 ||
      (t.branch !== undefined && t.branch !== `cuelo-${t.version}-release`) ||
      ![t.commit, t.parent].every(s => /^[a-f0-9]{40}$/.test(s)) || !/^[a-f0-9]{64}$/.test(t.manifest)) throw Error("Invalid fork release ticket");
  return `v${t.version}-cuelo.${t.revision}`;
}

// A post-cap Main resolution is a PASS, not a waiver. Keep the same live coverage checks.
function releasePasses(records: CrossReviewLedgerRecord[], root: string) {
  return passedResolvesInRoot(records, root).filter(pass =>
    !pass.inputs?.length && (pass.acceptedBy === undefined || pass.acceptedBy === "main"));
}

export function ticketApproved(records: CrossReviewLedgerRecord[], repo: string, blob: string) {
  return records.some(r => r.type === "cross-review" && r.highRisk && "repo" in r && r.repo === repo &&
    r.files.some(f => f.path === ticketPath && f.blob === blob) && releasePasses(records, r.root).some(pass =>
      pass.reviewId === r.reviewId && pass.files.some(f => f.path === ticketPath && f.blob === blob && !f.symlink)));
}

// The trusted host provides both the installed ticket and the ledger, never tool arguments.
export async function verifyReview(t: Ticket, home: string, git: (dir: string, ...args: string[]) => Promise<string>) {
  releaseTag(t);
  const root = join(home, "src/oh-my-pi-cuelo");
  const records = readCrossReviewRecords(join(home, ".omp/agent/routing-ledger.jsonl"), true);
  const ids = typeof t.review === "string" ? [t.review] : t.review;
  if (typeof t.review !== "string" && (!Array.isArray(ids) || ids.length < 2 || ids.length > 8 ||
      new Set(ids).size !== ids.length || Object.keys(t.data).length !== 0)) throw Error("Invalid split fork reviews");
  const passes = releasePasses(records, root);
  const approved = new Map<string, string>();
  for (const id of ids) {
    if (typeof id !== "string" || !id.trim()) throw Error("Invalid fork review ID");
    const chain = chainOf(records, id);
    const first = chain?.[0];
    const pass = passes.find(r => r.reviewId === id);
    if (!first?.highRisk || !("diffBase" in first) || first.diffBase !== t.parent ||
        !chain?.every(r => r.root === root) || !pass?.files.length) throw Error("No matching fork review PASS");
    for (const file of pass.files) {
      if (file.symlink || approved.has(file.path)) throw Error(`Invalid fork review coverage: ${file.path}`);
      approved.set(file.path, file.blob);
    }
  }
  if ((await git(root, "show", "-s", "--format=%P", t.commit)).trim() !== t.parent) throw Error("Unexpected fork parent");
  const diff = await git(root, "diff", "--raw", "--no-ext-diff", "--no-renames", "--no-abbrev", "-z", t.parent, t.commit, "--");
  const entries = diff.split("\0");
  for (const [name, blob] of Object.entries(t.data)) {
    if (!supplemental.has(name) || approved.has(name)) throw Error("Unexpected supplemental file");
    approved.set(name, blob);
  }
  if (entries.pop() !== "" || entries.length !== approved.size * 2) throw Error("Incomplete fork review");
  for (let i = 0; i < entries.length; i += 2) {
    const match = /^:(?:100644|000000) 100644 [a-f0-9]{40} ([a-f0-9]{40}) [AM]$/.exec(entries[i]);
    if (!match || approved.get(entries[i+1]) !== match[1]) throw Error(`Unreviewed fork change: ${entries[i+1]}`);
    approved.delete(entries[i+1]);
  }
}

async function verifiedFile(path: string, hash: string, size?: number) {
  const fd = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const st = await fd.stat();
    if (!st.isFile() || st.size > (size ?? 65536) || (size !== undefined && st.size !== size)) throw Error("Invalid release file");
    const bytes = await fd.readFile();
    if (sha256(bytes) !== hash) throw Error("Release SHA-256 mismatch");
    return bytes;
  } finally { await fd.close(); }
}

export async function verifiedBundle(t: Ticket, home: string) {
  const dir = join(home, `.cache/cuelo-fork-${t.commit.slice(0,10)}`, releaseTag(t));
  const name = "cuelo-fork.json";
  const manifest = await verifiedFile(join(dir, name), t.manifest);
  const m = JSON.parse(manifest.toString("utf8"));
  if (m.commit !== t.commit || m.base !== `v${t.version}` || m.revision !== t.revision || !Array.isArray(m.packages) ||
      m.packages.length !== packages.length) throw Error("Manifest does not match ticket");
  const assets = [{name, bytes: manifest, hash: t.manifest}];
  for (const pkg of packages) {
    const file = `oh-my-pi-${pkg}-${t.version}.tgz`;
    const row = m.packages.find((p: {name: string}) => p.name === `@oh-my-pi/${pkg}`);
    if (row?.file !== file || row.version !== t.version || !Number.isSafeInteger(row.bytes) || row.bytes < 1 || row.bytes > 100_000_000) throw Error(`Invalid package: ${pkg}`);
    assets.push({ name: file, bytes: await verifiedFile(join(dir,file), row.sha256, row.bytes), hash: row.sha256 });
  }
  return assets;
}

type Asset = {name: string; digest: string; state: string};
type Release = {id: number; tag_name: string; draft: boolean; target_commitish: string; assets: Asset[]};
type Request = (path: string, method?: "POST" | "PATCH", body?: Buffer | object) => Promise<unknown>;

// Only the ID returned by this invocation's draft creation may receive assets or be published.
export async function createNewRelease(t: Ticket, assets: Awaited<ReturnType<typeof verifiedBundle>>, request: Request, publish: boolean) {
  const tag = releaseTag(t);
  const repo = await request("") as {id: number; full_name: string; permissions: {push: boolean}};
  if (repo.id !== 1489572708 || repo.full_name !== repository || repo.permissions?.push !== true) throw Error("Unexpected fork or missing write access");
  const head = t.branch ?? `cuelo-${t.version}`;
  const branch = await request(`git/ref/heads/${head}`) as {object: {sha: string}};
  if (branch.object.sha !== t.commit) throw Error("Remote fork branch moved");
  const tags = await request(`git/matching-refs/tags/${tag}`);
  if (!Array.isArray(tags) || tags.length) throw Error("Tag already exists or cannot be checked");
  for (let page = 1; ; page++) {
    if (page > 100) throw Error("Release inventory too large");
    const releases = await request(`releases?per_page=100&page=${page}`) as Release[];
    if (!Array.isArray(releases) || releases.some(r => !r.tag_name || r.tag_name === tag)) throw Error("Existing or unknown release");
    if (releases.length < 100) break;
  }
  if (!publish) return `READY ${repository} ${tag} ${t.commit} (${assets.length} assets)`;
  // Atomic create only: a racing tag creator wins without us touching their tag or release.
  const ref = `refs/tags/${tag}`;
  const reserved = await request("git/refs", "POST", { ref, sha: t.commit }) as {ref: string; object: {sha: string}};
  if (reserved.ref !== ref || reserved.object.sha !== t.commit) throw Error("Tag reservation failed");
  const draft = await request("releases", "POST", {tag_name: tag, target_commitish: t.commit, name: tag, draft: true}) as Release;
  if (!Number.isSafeInteger(draft.id) || draft.id <= 0 || draft.draft !== true || draft.tag_name !== tag || draft.assets.length) throw Error("Expected new empty draft");
  const path = `releases/${draft.id}`;
  for (const file of assets) {
    const uploaded = await request(`${path}/assets?name=${encodeURIComponent(file.name)}`, "POST", file.bytes) as Asset;
    if (uploaded.name !== file.name || uploaded.state !== "uploaded" || uploaded.digest !== `sha256:${file.hash}`) throw Error(`Upload verification failed: ${file.name}`);
  }
  async function check(isDraft: boolean) {
    const r = await request(path) as Release;
    const current = await request(`git/ref/tags/${tag}`) as {object: {sha: string}};
    if (current.object.sha !== t.commit || r.id !== draft.id || r.draft !== isDraft || r.tag_name !== tag ||
        r.assets.length !== assets.length || !assets.every(f => r.assets.some(a => a.name === f.name && a.state === "uploaded" && a.digest === `sha256:${f.hash}`))) throw Error(`Check release ${draft.id} before continuing`);
  }
  await check(true);
  await request(path, "PATCH", {draft: false});
  await check(false);
  return `https://github.com/${repository}/releases/tag/${tag}`;
}
