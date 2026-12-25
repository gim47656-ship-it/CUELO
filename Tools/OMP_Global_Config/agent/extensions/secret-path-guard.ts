import { lstatSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { secretPaths, SANDBOX_HINT, within } from "./lib/sandbox-policy";

const FILE_TOOLS: Record<string, true> = { read: true, grep: true, find: true, glob: true, edit: true, write: true, ast_grep: true, ast_edit: true, lsp: true };
const PATH_KEYS: Record<string, true> = { path: true, paths: true, file: true, files: true, directory: true, cwd: true, new_name: true, newUri: true, oldUri: true, uri: true };
const separator = sep === "\\" ? /[\\/]/ : /\//;
const credential = /\.omp[\\/]agent[\\/](?:[^/]*-api-key|aistudio2api-key|agent\.db|mcp\.json|cuelo-api-credits|cuelo-company-mode|\.env)/;

// Follow each component before consuming "..", including links whose target does not exist yet.
function canonical(file: string, cwd: string): string | undefined {
  if (!isAbsolute(file)) file = `${resolve(cwd)}${sep}${file}`;
  let current = parse(file).root;
  const pending = file.slice(current.length).split(separator).reverse();
  let hops = 0;
  while (pending.length) {
    const part = pending.pop()!;
    if (!part || part === ".") continue;
    if (part === "..") { current = dirname(current); continue; }
    const next = join(current, part);
    try {
      if (!lstatSync(next, { throwIfNoEntry: false })?.isSymbolicLink()) {
        current = next;
        continue;
      }
      if (++hops > 40) return undefined;
      const target = readlinkSync(next);
      const root = parse(target).root;
      if (root) current = root;
      pending.push(...target.slice(root.length).split(separator).reverse());
    } catch (error) {
      // An unsplit multi-file selector can exceed the component length limit.
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOTDIR" || (code === "ENAMETOOLONG" && Buffer.byteLength(part) > 255 && /[;,\n]/.test(part))) {
        current = next;
        continue;
      }
      return undefined;
    }
  }
  return current;
}

export function secretPathViolation(toolName: string, input: unknown, cwd: string, home = homedir(), agentDir = process.env.PI_CODING_AGENT_DIR || join(home, ".omp/agent")): string | undefined {
  const codeTool = toolName === "eval" || toolName === "python";
  const writing = toolName === "edit" || toolName === "write" || toolName === "ast_edit" || (toolName === "lsp" && Boolean(input && typeof input === "object" && /^(?:rename|rename_file|code_actions|request)$/.test(String((input as Record<string, unknown>).action)) && (input as Record<string, unknown>).apply !== false));
  if (!FILE_TOOLS[toolName] && !codeTool) return;
  const hidden = secretPaths(home, agentDir);
  const strings: string[] = [];
  function collect(value: unknown, key = "") {
    if (typeof value === "string" && (codeTool || PATH_KEYS[key])) strings.push(value);
    else if (toolName === "edit" && typeof value === "string" && (key === "" || key === "patch")) {
      for (const match of value.matchAll(/^\[([^#\r\n]+)#[a-f0-9]{4}\]$/gim)) strings.push(match[1]!);
    }
    else if (Array.isArray(value)) value.forEach(item => collect(item, key));
    else if (value && typeof value === "object") Object.entries(value).forEach(([key, child]) => collect(child, key));
  }
  collect(input);
  if (toolName === "lsp" && input && typeof input === "object" && "payload" in input && typeof input.payload === "string") {
    try { collect(JSON.parse(input.payload)); }
    catch { return "invalid LSP payload"; }
  }
  for (const text of strings) {
    // Eval text matching is advisory defense, not a security boundary: computed JS/Python paths can evade it.
    if (codeTool) {
      const compact = text.replace(/["'`\s+]/g, "").replaceAll("\\", "/");
      for (const file of hidden) {
        const name = file.split("/").pop()!;
        if (text.includes(file) || compact.includes(file) || compact.includes(file.replace(home, "~")) || compact.includes(file.replace(home, "$HOME")) || (name !== ".env" && compact.includes(name))) return file;
      }
      continue;
    }
    const candidates = new Set([text, ...text.split(/[;,\n]/)]);
    for (let file of candidates) {
      file = file.trim();
      if (toolName === "read") file = file.replace(/:(?:(?:raw:?)?[\d,+-]+(?::raw)?|raw(?::[\d,+-]+)?)$/, "");
      if (/^file:\//i.test(file)) {
        try {
          const url = new URL(file);
          // Bun's fileURLToPath accepts malformed escapes that Node rejects.
          decodeURIComponent(url.pathname);
          file = fileURLToPath(url);
        } catch { return "invalid file URL"; }
      }
      file = file.replace(/^~(?=\/|$)|^\$\{?HOME\}?(?=\/|$)/, home);
      // Tools may normalize ".." lexically before opening; check both interpretations.
      const lexical = resolve(cwd, file);
      if (file.split(separator).includes("..")) candidates.add(lexical);
      const absolute = canonical(file, cwd);
      if (!absolute) return "unresolved file path";
      const wildcard = file.search(/[*?[{]/);
      const globBase = wildcard >= 0 ? canonical(file.slice(0, wildcard).replace(/[^/]*$/, ""), cwd) : undefined;
      if (wildcard >= 0 && !globBase) return "unresolved glob path";
      if (writing) for (const protectedRoot of [join(home, ".omp/agent"), agentDir, join(home, "cuelo-run")]) {
        const root = canonical(protectedRoot, cwd);
        if (!root || within(lexical, resolve(cwd, protectedRoot)) || within(absolute, root) || (globBase && within(root, globBase))) return `${absolute} (live profile/runtime writes require Main's approved maintenance path)`;
      }
      for (const secret of hidden) {
        if (within(lexical, secret) || within(absolute, secret) || ((toolName === "grep" || toolName === "glob" || toolName === "find" || toolName.startsWith("ast_")) && (within(secret, absolute) || (globBase && within(secret, globBase))))) return secret;
      }
      if (credential.test(file) || credential.test(absolute)) return file;
    }
  }
}

export default function secretPathGuard(pi: ExtensionAPI): void {
  pi.on("tool_call", (event, ctx) => {
    const secret = secretPathViolation(event.toolName, event.input, ctx.cwd);
    if (secret) return { block: true, reason: `${SANDBOX_HINT} secret-path-guard refused access to ${secret}. Do not retry with another in-process tool.` };
  });
}
