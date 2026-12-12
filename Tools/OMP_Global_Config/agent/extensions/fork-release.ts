import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { createNewRelease, releaseTag, repository, ticketPath, verifiedBundle, verifyReview, type Ticket } from "./command-guard/fork-release";
import { passedResolvesInRoot } from "./lib/cross-review";
import { readCrossReviewRecords } from "./lib/routing-ledger";

const home = homedir();
const install = join(home, "cuelo-run");
const env = { HOME: home, PATH: "/usr/bin:/bin", GH_PROMPT_DISABLED: "1", GIT_NO_REPLACE_OBJECTS: "1" };

async function run(cwd: string, cmd: string[], signal: AbortSignal, input?: Buffer) {
  signal.throwIfAborted();
  const limit = AbortSignal.timeout(input && input.length > 65536 ? 600_000 : 60_000);
  const child = Bun.spawn(cmd, { cwd, env, signal: AbortSignal.any([signal, limit]), stdin: input ?? "ignore", stdout: "pipe", stderr: "ignore" });
  const [text, status] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (status !== 0) throw Error(`${cmd[0]} failed (${status}): ${cmd[1]} ${cmd[2] ?? ""}. Inspect remote state before retrying.`);
  return text;
}

// Only the deployed, independently reviewed ticket grants authority. No working-tree paths, tokens,
// targets, release IDs, asset lists or GitHub flags are accepted from the caller.
export default function forkRelease(pi: ExtensionAPI) {
  const z = pi.zod;
  pi.registerTool({
    name: "cuelo_fork_release", label: "CUELO fork release", loadMode: "discoverable", approval: "exec",
    description: "Main only. Check or publish the installed, reviewed oh-my-pi-cuelo release ticket. Publish only on explicit user request. Never edits an existing release. See rule://deploy-ops.",
    parameters: z.object({ action: z.enum(["check", "publish"]), tag: z.string(), commit: z.string() }).strict() as never,
    async execute(_id, params, signal, _update, ctx) {
      if (ctx.agent?.kind !== "main" || process.platform !== "linux") throw Error("Linux Main required");
      const { action, tag, commit } = params as {action: string; tag: string; commit: string};
      if (action !== "check" && action !== "publish") throw Error("Unknown release operation");
      if (action === "publish" && import.meta.dir !== join(home, ".omp/agent/extensions")) throw Error("Use the installed release tool");
      const abort = signal ?? new AbortController().signal;
      const git = (dir: string, ...args: string[]) => run(dir, ["/usr/bin/git", ...args], abort);
      const repo = join(home, "src/CUELO-private/.git");
      if ((await git(ctx.cwd, "rev-parse", "--path-format=absolute", "--git-common-dir")).trim() !== repo) throw Error("Not a CUELO source session");
      const blob = (await git(install, "rev-parse", `HEAD:${ticketPath}`)).trim();
      const ledger = readCrossReviewRecords(join(home, ".omp/agent/routing-ledger.jsonl"), true);
      const approved = ledger.some(r => r.type === "cross-review" && r.highRisk && "repo" in r && r.repo === repo &&
        r.files.some(f => f.path === ticketPath && f.blob === blob) && passedResolvesInRoot(ledger, r.root).some(pass =>
          pass.reviewId === r.reviewId && !pass.acceptedBy && !pass.inputs?.length && pass.files.some(f => f.path === ticketPath && f.blob === blob && !f.symlink)));
      if (!approved) throw Error("Installed release ticket has no high-risk review PASS");
      const ticket: Ticket = JSON.parse(await git(install, "cat-file", "blob", blob));
      if (tag !== releaseTag(ticket) || commit !== ticket.commit) throw Error("Release does not match installed ticket");
      await verifyReview(ticket, home, git);
      const assets = await verifiedBundle(ticket, home);
      const text = await createNewRelease(ticket, assets, async (path, method, body) => {
        const upload = Buffer.isBuffer(body);
        const endpoint = `${upload ? "https://uploads.github.com/" : ""}repos/${repository}${path && "/"}${path}`;
        const args = ["/usr/bin/gh", "api", endpoint, "--hostname", "github.com"];
        if (method) args.push("--method", method, "--input", "-", "-H", `Content-Type: ${upload ? "application/octet-stream" : "application/json"}`);
        const payload = upload ? body : body ? Buffer.from(JSON.stringify(body)) : undefined;
        if (payload) args.push("-H", `Content-Length: ${payload.length}`);
        return JSON.parse(await run(home, args, abort, payload));
      }, action === "publish");
      return { content: [{type: "text", text}], details: {action, tag, commit} };
    },
  });
}
