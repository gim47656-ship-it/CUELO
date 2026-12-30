import { redactSecrets } from "@/lib/redact-secrets.mjs";
import type { GitFileDiffResponse } from "@/lib/git-types";

// Only repository source and prose changes from successful SDK writes are
// offered. A menu ID, model argument or link is never accepted as a path.
const SOURCE = /\.(?:[cm]?[jt]sx?|rs|rn|py|go|java|kt|css|scss|html|vue|svelte|md|mdx|txt|sql|c|cpp|h|hpp|cs|swift|rb|dart)$/i;
const PRIVATE = /(?:credentials?|secrets?|tokens?|passwd|passwords?|cookies?|id_rsa|localstorage|vault|oauth|(?:api|access|private)[-_]?key|(?:^|[^a-z0-9])(?:auth|keys?|private|certs?|sessions?|node_modules)(?:$|[^a-z0-9])|[a-z0-9_/-]{36,})/i;
const MAX_PATCH = 64 * 1024;
const PAGE = 30;

export function safeChange(cwd: string | undefined, path: string) {
  if (!cwd || !SOURCE.test(path) || /[\x00-\x1f\x7f?#%\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(path)) return false;
  const root = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  const file = path.replace(/\\/g, "/");
  if (!/^(?:[a-z]:)?\/[^/]/i.test(root) || !file.startsWith(root + "/")) return false;
  return file.slice(root.length + 1).split("/").every(part => !!part && part.length <= 160 && !part.startsWith(".")
    && !part.includes(":") && !PRIVATE.test(part) && redactSecrets(part) === part);
}

function pages(patch: string) {
  if (patch.length > MAX_PATCH || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(patch)) return [];
  const output: string[] = [];
  let hunk = false;
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("@@ ")) {
      if (output.length >= 600) return [];
      const range = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.exec(line);
      if (!range) return [];
      hunk = true;
      output.push(range[0]);
      continue;
    }
    if (!hunk || !line || line.startsWith("\\ No newline")) continue;
    if (!/^[+ -]/.test(line) || line.length > 420 || output.length >= 600) return [];
    // Refuse the entire excerpt, not a partial credential or a header with
    // a local machine path. The full file tool keeps its own authorization.
    if (PRIVATE.test(line) || /(?:bearer\s|authorization|passphrase|-----BEGIN|[a-z]:[\\/]|(?:^|[\s"'=+\-:(])(?:~?\/[\w.-]+\/|\\\\)|https?:\/\/\S*[?@])/i.test(line)
      || redactSecrets(line) !== line.replace(/\s+/g, " ")) return [];
    output.push(line);
  }
  if (!output.some(line => /^[+-]/.test(line))) return [];
  const result: string[] = [];
  for (let i = 0; i < output.length; i += PAGE) result.push(output.slice(i, i + PAGE).join("\n"));
  return result;
}

export async function readChange(cwd: string, path: string, signal: AbortSignal): Promise<string[]> {
  if (signal.aborted || !safeChange(cwd, path)) return [];
  const query = new URLSearchParams({ cwd, path, view: "worktree" });
  const response = await fetch(`/api/git/diff?${query}`, { cache: "no-store", signal });
  if (signal.aborted || !response.ok) return [];
  const result: GitFileDiffResponse = await response.json();
  return !signal.aborted && result.supported && typeof result.patch === "string" ? pages(result.patch) : [];
}
