const MARKER = "[repeat previous ";
const SIMILAR = "[similar lines: ";
export const HASHLINE_HEADER = /^\[[^\]\n]+#[0-9A-Z]{4}\]$/m;

// A fixed lookahead bounds work on unique logs. Extend only whole, identical blocks, then advance
// past the entire run even if it is too short to save space. Never normalize whitespace or CRLF.
export function foldRepeatedLines(text: string, url: string): string | undefined {
  if (text.includes(MARKER) || HASHLINE_HEADER.test(text)) return;
  const lines = text.split("\n");
  let folded: string[] | undefined;
  let kept = 0;
  for (let at = 0; at < lines.length; at++) {
    for (let width = 1; width <= 8 && at + 3 * width <= lines.length; width++) {
      let end = at + width;
      while (end < lines.length && lines[end] === lines[end - width]) end++;
      const copies = Math.floor((end - at) / width);
      if (copies < 3) continue;
      end = at + copies * width;
      let removed = 0;
      for (let i = at + width; i < end; i++) removed += lines[i]!.length + 1;
      if (removed >= 256) {
        folded ??= [];
        for (let i = kept; i < at + width; i++) folded.push(lines[i]!);
        folded.push(`${MARKER}${width} line(s) ${copies - 1} more times; original: ${url}:raw]`);
        kept = end;
      }
      at = end - 1;
      break;
    }
  }
  if (!folded) return;
  for (let i = kept; i < lines.length; i++) folded.push(lines[i]!);
  return folded.join("\n");
}

// Timestamps, UUIDs and hex addresses only. Plain counters stay significant, so `step 1..N` never folds.
const VARIABLE = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?|\b\d{2}:\d{2}:\d{2}(?:[.,]\d+)?\b|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\b0x[0-9a-f]+\b|\b[0-9a-f]{16,}\b/gi;

/** Fold 3+ consecutive lines sharing one template; keep the first and last line of each run. */
export function foldSimilarLines(text: string, url: string): string | undefined {
  const lines = text.split("\n");
  const templates = lines.map(line => line.startsWith(MARKER) ? undefined : line.replace(VARIABLE, "\0"));
  const out: string[] = [];
  let changed = false;
  for (let at = 0; at < lines.length;) {
    const template = templates[at];
    let end = at + 1;
    if (template?.includes("\0")) while (end < lines.length && templates[end] === template) end++;
    let removed = 0;
    for (let i = at + 1; i < end - 1; i++) removed += lines[i]!.length + 1;
    if (end - at >= 3 && removed >= 256) {
      out.push(lines[at]!, `${SIMILAR}${end - at - 2} more line(s) differing only in timestamps, ids or addresses; original: ${url}]`, lines[end - 1]!);
      changed = true;
    } else for (let i = at; i < end; i++) out.push(lines[i]!);
    at = end;
  }
  return changed ? out.join("\n") : undefined;
}

// ---- Command shape ------------------------------------------------------------------------------

const SILENT = new Set(["cd", "export", "set", "unset", "source", ".", "true", "false", ":"]);
const WRAPPERS = new Set(["command", "builtin", "exec", "sudo", "doas", "nice", "nohup", "time", "timeout", "stdbuf", "ionice", "taskset", "unbuffer", "xargs", "env"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish", "eval", "watch"]);
// Any occurrence of these reads file bodies; the filters only when they start a pipeline or are wrapped.
const CAT_LIKE = new Set(["cat", "bat", "batcat", "nl", "less", "more", "xxd", "od", "hexdump", "strings", "tac", "zcat", "bzcat", "xzcat", "zless", "zmore",
  "read", "mapfile", "readarray"]);
const FILE_FILTERS = new Set(["head", "tail", "sed", "awk"]);
const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
// Per-wrapper options whose value is the next word (`env -u NAME`, `timeout -s KILL`, `xargs -n 1`, `sudo -u root`).
const WRAPPER_OPTION_ARGS: Partial<Record<string, readonly string[]>> = {
  env: ["-u", "--unset", "-C", "--chdir"],
  timeout: ["-s", "--signal", "-k", "--kill-after"],
  nice: ["-n", "--adjustment"],
  sudo: ["-u", "-g", "-C", "-D", "-h", "-p", "-U", "-r", "-t"],
  doas: ["-u", "-C"],
  xargs: ["-I", "-L", "-n", "-P", "-d", "-a", "-s", "-E"],
  ionice: ["-c", "-n", "-p"],
  taskset: ["-c", "-p"],
  stdbuf: ["-i", "-o", "-e"],
};
const base = (word: string) => word.slice(word.lastIndexOf("/") + 1);

export interface CommandShape {
  /** Segments joined by `&&`, `||` or `;`; each is pipeline stages of raw words. */
  segments: string[][][];
  /** Every word of the command with quotes, brackets and operators removed, basenamed. */
  tokens: string[];
  /** Command substitution, heredoc, process substitution, newline, background `&` or a nested shell. */
  complex: boolean;
  /** False when `||` can turn a failing command into exit code 0. */
  exitTrusted: boolean;
}

/** Drop leading `VAR=x`, wrappers and their options; `skipEnv` keeps `env` so its dump form stays visible. */
function unwrap(words: string[], skipEnv = true): string[] {
  let i = 0;
  for (;;) {
    while (i < words.length && ASSIGN.test(words[i]!)) i++;
    const word = words[i] === undefined ? undefined : base(words[i]!);
    if (word === undefined || !WRAPPERS.has(word) || (word === "env" && !skipEnv)) break;
    i++;
    while (i < words.length && (words[i]!.startsWith("-") || /^\d+(?:\.\d+)?[smhd]?$/.test(words[i]!) || ASSIGN.test(words[i]!))) {
      i += WRAPPER_OPTION_ARGS[word]?.includes(words[i]!) ? 2 : 1;
    }
  }
  return words.slice(i).map((word, at) => at === 0 ? base(word) : word);
}

export function parseCommand(command: string): CommandShape {
  const segments = command.split(/&&|\|\||;/).map(segment => segment.split("|")
    .map(stage => stage.trim().split(/\s+/).filter(Boolean)).filter(words => words.length > 0)).filter(stages => stages.length > 0);
  const tokens = command.split(/[\s|&;()`{}<>'"\\=]+/).filter(Boolean).map(base);
  const complex = /[`\n]|\$\(|<<|<\(|>\(|(?<![&>])&(?![&>])/.test(command) ||
    segments.some(stages => stages.some(words => SHELLS.has(unwrap(words)[0] ?? "")));
  return { segments, tokens, complex, exitTrusted: !command.includes("||") };
}

/** `read`/`cat`-style file bodies are never rewritten, not even by line folding. */
export function readsFileBody(shape: CommandShape): boolean {
  if (shape.tokens.some(token => CAT_LIKE.has(token))) return true;
  if (shape.complex && shape.tokens.some(token => FILE_FILTERS.has(token))) return true;
  return shape.segments.some(stages => stages.some((words, index) => {
    const name = unwrap(words)[0];
    if (name !== undefined && FILE_FILTERS.has(name) && (index === 0 || name !== base(words[0]!))) return true;
    // Behind a wrapper, option parsing may misjudge where the command starts: any filter word counts.
    const first = words.find(word => !ASSIGN.test(word));
    if (first !== undefined && WRAPPERS.has(base(first)) && words.some(word => FILE_FILTERS.has(base(word)))) return true;
    return words.some((word, at) => FILE_FILTERS.has(base(word)) && /^-(?:exec|execdir|ok|okdir)$/.test(words[at - 1] ?? ""));
  }));
}

// A segment is silent only when every pipeline stage is: `: | npm run build` still prints.
function loudSegments(shape: CommandShape): string[][][] {
  return shape.segments.filter(stages => !stages.every(words => SILENT.has(unwrap(words)[0] ?? "")));
}

// ---- Secrets ------------------------------------------------------------------------------------

const SENSITIVE_KEY = /KEY|SECRET|TOKEN|PASSWORD|PASSWD|API|AUTH|CREDENTIAL|PRIVATE|COOKIE|SESSION/i;
const SENSITIVE_WORDS = new Set(["key", "keys", "secret", "secrets", "token", "tokens", "password", "passwd", "pwd", "passphrase", "api", "apikey",
  "auth", "authorization", "credential", "credentials", "private", "privatekey", "cookie"]);
// Starts only at a token boundary, so a long token is scanned once rather than from every offset. The value is
// a lookahead so `debug: dbPassword=x` still reaches `dbPassword` after matching `debug:`.
const ASSIGNMENT = /(?<![A-Za-z0-9_.-])([A-Za-z_][A-Za-z0-9_.-]*)["']?\s*[:=](?=\s*["']?[^\s"'])/g;

/** Env-style UPPER_CASE keys match any sensitive substring; other keys match whole snake/camel/kebab words. */
function sensitiveKey(key: string): boolean {
  if (/^[A-Z0-9_]+$/.test(key)) return SENSITIVE_KEY.test(key);
  return key.split(/[_.-]|(?<=[a-z0-9])(?=[A-Z])/).some(word => SENSITIVE_WORDS.has(word.toLowerCase()));
}

/** A `KEY=value` / `key: value` assignment whose key names a credential. Such output is never stored. */
export function hasSensitiveAssignment(text: string): boolean {
  for (const match of text.matchAll(ASSIGNMENT)) if (sensitiveKey(match[1]!)) return true;
  return false;
}

type EnvDump = { kind: "pairs" } | { kind: "values"; names: string[] };

function envDump(words: string[]): EnvDump | undefined {
  const [name, ...args] = unwrap(words, false);
  // `env`, `env -i`, `env -u NAME`, `env -C DIR`, `env A=1`: no command left after its options and assignments.
  if (name === "env" && unwrap(["env", ...args]).length === 0) return { kind: "pairs" };
  if (name === "printenv") {
    const names = args.filter(arg => !arg.startsWith("-"));
    return names.length ? { kind: "values", names } : { kind: "pairs" };
  }
  if ((name === "export" || name === "declare" || name === "typeset") && args.every(arg => /^-[a-zA-Z]+$/.test(arg))) return { kind: "pairs" };
  if (name === "set" && args.length === 0) return { kind: "pairs" };
}

/**
 * Whether the command can print environment variables: a dump form (`env`, `printenv`, `export -p`, `set`),
 * or `env`/`printenv`/`environ` anywhere else than as a plain `env VAR=x command` prefix.
 */
export function dumpsEnvironment(shape: CommandShape): boolean {
  if (shape.segments.some(stages => stages.some(words => envDump(words)))) return true;
  if (shape.tokens.some(token => token === "printenv" || token === "environ")) return true;
  if (!shape.tokens.includes("env")) return false;
  if (shape.complex) return true;
  // Every `env` must be the prefix form with a command after it.
  const prefixes = shape.segments.flat().filter(words => unwrap(words, false)[0] === "env").length;
  return shape.tokens.filter(token => token === "env").length !== prefixes;
}

/** Character spans holding a credential-like assignment, from its key to the end of its value's first word. */
export function* sensitiveSpans(text: string): Generator<[number, number]> {
  for (const match of text.matchAll(ASSIGNMENT)) {
    if (!sensitiveKey(match[1]!)) continue;
    const end = match.index + match[0].length;
    // The value may start on a later line.
    yield [match.index, end + /^\s*/.exec(text.slice(end, end + 200))![0].length];
  }
}

const MASK_NOTICE = /^\[compact-tool-output: masked \d+ sensitive line\(s\) of an environment dump; the original output was not stored\]$/;

/**
 * Mask an environment dump. Values of sensitive keys, their continuation lines, secret-like lines and every
 * line of an ambiguous `printenv NAME` output are hidden. NUL-separated records (`env -0`) keep their own
 * boundaries; lone CR separators become newlines.
 * Returns undefined when nothing needed masking. Callers must never store the original.
 */
export function maskEnvironment(text: string, shape: CommandShape, secret: RegExp): string | undefined {
  const stages = shape.segments.flat();
  const dumps = stages.map(words => envDump(words));
  const single = shape.segments.length === 1 && stages.length === 1 && !shape.complex ? dumps[0] : undefined;
  // A `-0`/`--null` dump emits NUL records that may hold newlines of their own value. Only a lone pairs dump is
  // split on NUL; any other NUL dump (compound, `printenv -0 NAME`) cannot be attributed and is hidden whole.
  // Without a NUL dump, NUL, CR and LF all separate, so a NUL from another command cannot merge env lines.
  const nulDump = text.includes("\0") && stages.some((words, i) => dumps[i] && words.some(word => word === "-0" || word === "--null"));
  const nul = nulDump && single?.kind === "pairs";
  const lines = nul ? text.split("\0") : text.split(/\r\n|[\n\r\0]/);
  // Merely mentioning environ (e.g. in a search) blocks storage, not display of unrelated lines.
  // Only opaque value dumps need whole-output masking; environment pairs are handled below.
  const opaque = (nulDump && !nul) || dumps.some(dump => dump?.kind === "values") ||
    (shape.tokens.includes("printenv") && !stages.some(words => unwrap(words, false)[0] === "printenv"));
  let masked = 0;
  // Always the fixed placeholder. An already-masked line or this function's own exact notice is not counted,
  // so a second pass is a no-op; neither is trusted as safe, both are still replaced.
  const hide = (line: string) => { if (line !== "[masked]" && !MASK_NOTICE.test(line)) masked++; return "[masked]"; };
  let out: string[];
  if (single?.kind === "values" && !/[\0\r]/.test(text) && single.names.length === lines.length - (lines.at(-1) === "" ? 1 : 0)) {
    // One plain `printenv A B`: line i is the value of name i, never parsed as KEY=value.
    out = lines.map((line, i) => line && (sensitiveKey(single.names[i]!) || SENSITIVE_KEY.test(single.names[i]!) || secret.test(line) || hasSensitiveAssignment(line)) ? hide(line) : line);
  } else if (opaque) {
    out = lines.map(line => line ? hide(line) : line);
  } else {
    let continuation = false;
    out = lines.map(line => {
      const pair = /^((?:declare -[a-zA-Z-]+ |typeset -[a-zA-Z-]+ |export )?([A-Za-z_][A-Za-z0-9_]*)=)([\s\S]*)$/.exec(line);
      if (pair && !(continuation && !/^[A-Z_][A-Z0-9_]*$/.test(pair[2]!))) {
        const sensitive = SENSITIVE_KEY.test(pair[2]!) || sensitiveKey(pair[2]!);
        // A NUL record is complete, so its value never continues into the next one.
        continuation = !nul && sensitive;
        if (pair[3] && (sensitive || secret.test(line) || hasSensitiveAssignment(pair[3]))) {
          if (pair[3] !== "[masked]") masked++;
          return `${pair[1]}[masked]`;
        }
        return line;
      }
      // A multi-line value continues its key: hidden when that key is sensitive.
      return line && (continuation || secret.test(line) || hasSensitiveAssignment(line)) ? hide(line) : line;
    });
  }
  if (!masked) return;
  return `${out.join("\n")}\n[compact-tool-output: masked ${masked} sensitive line(s) of an environment dump; the original output was not stored]`;
}

// ---- Semantic filters ---------------------------------------------------------------------------

const header = (what: string, url: string) => `[compact-tool-output: ${what}. Read ${url} for full output]`;

const RUNNERS = [
  /^(?:(?:bunx|npx|pnpm(?: exec| dlx)?|yarn(?: dlx)?|uv run|poetry run|pipenv run)\s+)?(?:vitest|jest|pytest)\b/,
  /^python3? -m pytest\b/,
  /^bun (?:run )?test\b/,
  /^(?:npm|pnpm|yarn)(?: run)? test\b/,
  /^cargo (?:test|nextest run)\b/,
  /^go test\b/,
];
// Upper-case `FAIL` anywhere. Lower-case words only when not preceded by a zero count: bun prints ` 0 fail`,
// cargo `0 failed`. Labelled counts (`failed: 1`, `errors=2`) and `error:` match in any case.
export const FAILURE_SIGNAL = new RegExp([
  /\bFAIL(?:ED|URES?|ING)?\b|\bFailed\b|AssertionError|Traceback|panic:|panicked|Unhandled|Uncaught|\(fail\)|[✗✕]/.source,
  /\btimeout: |\b[Tt]imed out\b|\bTerminated\b|\bKilled\b|\bSIG(?:TERM|KILL|INT|ABRT|SEGV)\b|\bsignal (?:TERM|KILL|INT)\b|\bAborted\b/.source,
  /\b[Ee][Rr][Rr][Oo][Rr]:/.source,
  /(?<!\b0\s{0,3})\b(?:[Ff]ailed|[Ff]ailing|[Ff]ailures?|[Ee]rrors)\b/.source,
  /\b[1-9]\d*\s+(?:[Ff]ail|[Ee]rror)\b/.source,
  /\b(?:[Ff]ail(?:ed|ures?|s)?|[Ee]rrors?)\s*[:=]\s*[1-9]/.source,
].join("|"));
const PASS_SIGNAL = /\b[1-9]\d* (?:pass|passed|passing)\b|^test result: ok\b|^ok\s|^PASS\b/m;
const CORE_STAT = /^\s*\d+ (?:pass|fail|skip|todo|snapshots?|expect\(\) calls)\b|^Ran \d+ tests?|^\s*(?:Test Files|Tests|Test Suites|Snapshots|Time|Duration)(?::|\s{2,})|^test result:|\b\d+ (?:passed|skipped|deselected|xfailed|xpassed|warnings?)\b/;
const NOISY_STAT = /^(?:ok|PASS)\b|^--- PASS\b|\bwarn(?:ing)?\b|deprecat/i;

function summarizeTests(name: string, body: string): ((url: string) => string) | undefined {
  if (FAILURE_SIGNAL.test(body) || !PASS_SIGNAL.test(body)) return;
  const lines = body.split("\n");
  const keep = new Set<number>();
  let noisy = 0;
  for (let i = 0; i < lines.length; i++) {
    if (CORE_STAT.test(lines[i]!)) keep.add(i);
    else if (noisy < 20 && NOISY_STAT.test(lines[i]!)) { keep.add(i); noisy++; }
  }
  for (let i = Math.max(0, lines.length - 3); i < lines.length; i++) keep.add(i);
  const kept = [...keep].sort((a, b) => a - b).map(i => lines[i]!);
  return url => [header(`\`${name}\` passed with no failure signals; kept ${kept.length} summary line(s) of ${lines.length}`, url), ...kept].join("\n");
}

const GIT_STATUS_ENTRY = /^(?:\t|[ MADRCUT?!]{2} )/;

function compressGitStatus(body: string): ((url: string) => string) | undefined {
  const lines = body.split("\n");
  if (lines.length <= 30) return;
  return url => {
    const out = [header("git status with long file lists; showing the first 8 entries per section", url)];
    for (let at = 0; at < lines.length;) {
      if (!GIT_STATUS_ENTRY.test(lines[at]!)) { out.push(lines[at++]!); continue; }
      let end = at;
      while (end < lines.length && GIT_STATUS_ENTRY.test(lines[end]!)) end++;
      for (let i = at; i < Math.min(end, at + 8); i++) out.push(lines[i]!);
      if (end - at > 8) {
        const counts = new Map<string, number>();
        for (let i = at; i < end; i++) {
          const line = lines[i]!;
          const kind = line.startsWith("\t") ? (/^\t([a-z ]+):/.exec(line)?.[1]?.trim() ?? "untracked") : line.slice(0, 2).trim();
          counts.set(kind, (counts.get(kind) ?? 0) + 1);
        }
        out.push(`\t[${end - at - 8} more of ${end - at} entries: ${[...counts].map(([kind, n]) => `${n} ${kind}`).join(", ")}]`);
      }
      at = end;
    }
    return out.join("\n");
  };
}

function compressGitLog(body: string): ((url: string) => string) | undefined {
  const commits: { hash: string; author: string; date: string; subject: string }[] = [];
  for (const line of body.split("\n")) {
    const commit = /^commit ([0-9a-f]{7,64})\b/.exec(line);
    if (commit) { commits.push({ hash: commit[1]!.slice(0, 12), author: "", date: "", subject: "" }); continue; }
    const last = commits.at(-1);
    if (!last) return;
    const meta = /^(Author|AuthorDate|Commit|CommitDate|Date|Merge):\s*(.*)$/.exec(line);
    if (meta) {
      if (meta[1] === "Author") last.author = meta[2]!.replace(/\s*<[^>]*>$/, "");
      else if (meta[1] === "Date" || meta[1] === "AuthorDate") last.date = meta[2]!;
    } else if (line.startsWith("    ")) last.subject ||= line.trim();
    else if (line.trim() !== "") return;
  }
  if (commits.length < 2) return;
  return url => [header(`git log, ${commits.length} commit(s) one per line (hash, date, author, subject; bodies omitted)`, url),
    ...commits.map(c => `${c.hash} ${c.date} ${c.author} ${c.subject}`)].join("\n");
}

function compressListing(name: string, body: string): ((url: string) => string) | undefined {
  const lines = body.split("\n");
  const entries = lines.filter(line => line.trim() !== "");
  if (entries.length <= 30) return;
  const sample = (n: number) => lines.slice(0, n);
  if (name === "ls") {
    const kinds = { dirs: 0, files: 0, links: 0 };
    for (const line of entries) {
      if (/^d[rwxsStT-]{9}/.test(line)) kinds.dirs++;
      else if (/^-[rwxsStT-]{9}/.test(line)) kinds.files++;
      else if (/^l[rwxsStT-]{9}/.test(line)) kinds.links++;
    }
    const long = kinds.dirs + kinds.files + kinds.links > 0;
    return url => [header(`ls, ${entries.length} line(s)${long ? ` (${kinds.dirs} dirs, ${kinds.files} files, ${kinds.links} links)` : ""}; showing the first 20`, url), ...sample(20)].join("\n");
  }
  if (name === "tree") {
    const summary = /^\d+ director(?:y|ies)(?:, \d+ files?)?$/.test(entries.at(-1)!) ? [entries.at(-1)!] : [];
    return url => [header(`tree, ${entries.length} line(s); showing the first 25`, url), ...sample(25), ...summary].join("\n");
  }
  // find / rg / grep: group by top-level directory (find) or by file (search hits).
  const groups = new Map<string, number>();
  let grouped = 0;
  for (const line of entries) {
    const key = name === "find" ? line.split("/").slice(0, line.startsWith("./") || line.startsWith("/") ? 2 : 1).join("/")
      : /^((?:[^\s:]*[/.])[^\s:]*):/.exec(line)?.[1];
    if (key === undefined) continue;
    grouped++;
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  const useGroups = grouped >= entries.length * 0.9 && groups.size > 1;
  const top = [...groups].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 15);
  const unit = name === "find" ? "path(s)" : "line(s)";
  const what = useGroups
    ? `${name}, ${entries.length} ${unit} in ${groups.size} ${name === "find" ? "top-level group(s)" : "file(s)"}; top ${top.length} counts, then the first 20 lines`
    : `${name}, ${entries.length} ${unit}; showing the first 20`;
  return url => [header(what, url), ...(useGroups ? [...top.map(([key, n]) => `${String(n).padStart(6)}  ${key}`), "---"] : []), ...sample(20)].join("\n");
}

function semanticFilter(body: string, stages: string[][], exitTrusted: boolean): ((url: string) => string) | undefined {
  if (stages.length !== 1) return;
  const words = unwrap(stages[0]!);
  // A runner under `timeout` or behind `||` may exit 0 without finishing; never call that a pass.
  const runnerTrusted = exitTrusted && !stages[0]!.slice(0, stages[0]!.length - words.length).some(word => base(word) === "timeout");
  const joined = words.join(" ");
  for (const runner of RUNNERS) {
    const match = runner.exec(joined);
    if (match) return runnerTrusted ? summarizeTests(match[0], body) : undefined;
  }
  const git = words[0] === "git" ? words.slice(1).find(word => !word.startsWith("-")) : undefined;
  if (git === "status") return compressGitStatus(body);
  if (git === "log") return words.some(word => /^(?:-p|-u|--patch|--stat|--numstat|--shortstat|--name-status|--name-only|--graph|--format.*|--pretty.*|--oneline)$/.test(word)) ? undefined : compressGitLog(body);
  if (words[0] === "find" && words.some(word => /^-(?:exec|execdir|ok|okdir|print0|printf|fprint.*|ls|fls)$/.test(word))) return;
  if (["ls", "find", "tree", "rg", "grep"].includes(words[0]!)) return compressListing(words[0]!, body);
}

// The model-facing bash exit notice; never a match, a path or a log line.
const EXIT_NOTICE = /\n*Command exited with code 0\n*$/;

/**
 * Plan a deterministic rewrite of a successful command's output. The returned renderer takes the
 * recovery URL so callers can measure savings before storing the original. Multi-command lines get
 * repeated-line folding only; file bodies and anchored (hashline) output get nothing.
 */
export function planCompaction(text: string, shape: CommandShape): ((url: string) => string) | undefined {
  if (HASHLINE_HEADER.test(text) || readsFileBody(shape)) return;
  const notice = EXIT_NOTICE.exec(text)?.[0] ?? "";
  const body = text.slice(0, text.length - notice.length);
  const loud = loudSegments(shape);
  const semantic = !shape.complex && loud.length === 1 ? semanticFilter(body, loud[0]!, shape.exitTrusted) : undefined;
  if (semantic) return url => semantic(url) + notice;
  const fold = (url: string) => {
    const exact = foldRepeatedLines(text, url) ?? text;
    return foldSimilarLines(exact, url) ?? exact;
  };
  return fold("local://0.log") === text ? undefined : fold;
}
