import { invokedCommandLines } from "./matcher";

const RUNNERS: Record<string, true> = { bun: true, npm: true, pnpm: true, yarn: true, npx: true, bunx: true };
const CHECKS = /^(?:test|tests|typecheck|lint|build|check|verify|smoke)(?::|$)/;
const TOOLS: Record<string, true> = { vitest: true, jest: true, pytest: true, tsc: true, eslint: true };
const FILTERS: Record<string, true> = { tail: true, head: true, grep: true, rg: true, tee: true };

function runnerTarget(args: string[], runner: string): string | undefined {
  let position = 0;
  while (position < args.length) {
    const arg = args[position]!;
    if (arg === "--") return args[position + 1];
    if (arg.startsWith("-")) {
      const takesValue = /^(?:--require|--import|--loader|--cwd|--prefix|-C|--dir|-p|--package|--workspace|--filter|-F|--loglevel|--env-file|--userconfig|--globalconfig|--cache|--registry|--include|--exclude|--from|--jobs|-j)$/.test(arg)
        || (arg === "-r" && runner !== "pnpm")
        || (arg === "-w" && (runner === "npm" || runner === "npx"));
      position += takesValue ? 2 : 1;
      continue;
    }
    if (/^(?:run|run-script|exec|x|dlx)$/.test(arg)) {
      position++;
      continue;
    }
    if (runner === "yarn" && arg === "workspaces" && /^(?:foreach|run)$/.test(args[position + 1] ?? "")) {
      position += 2;
      continue;
    }
    if (runner === "yarn" && arg === "workspace") {
      position += 2;
      continue;
    }
    return arg;
  }
  return undefined;
}

function isCheck(name: string, args: string[]): boolean {
  if (args.includes("--help") || args.includes("--version")) return false;
  if (Object.hasOwn(TOOLS, name) || (name === "node" && args.includes("--test"))) return true;
  if (!Object.hasOwn(RUNNERS, name)) return false;
  const target = runnerTarget(args, name);
  return target !== undefined && (CHECKS.test(target) || Object.hasOwn(TOOLS, target));
}

function commandName(word: string): string {
  return word.replace(/\\/g, "/").split("/").at(-1)?.replace(/\.exe$/i, "").toLowerCase() ?? "";
}

/** Whether this bash command invokes a check. `--help` and `--version` calls are not checks. */
export function isCheckCommand(command: string): boolean {
  return invokedCommandLines(command).some(({ word, args }) => isCheck(commandName(word), args));
}

const PIPE_STATUS = /\$\{?PIPESTATUS\b/;
const STATUS = /\$\?|\$\{?PIPESTATUS\b/;
const SHELLS: Record<string, true> = { bash: true, sh: true, zsh: true, dash: true };

/** `set -o pipefail` (also `set -euo pipefail`) turns it on and `set +o pipefail` off; undefined when the call leaves it alone. */
function pipefailSetting(name: string, args: string[]): boolean | undefined {
  if (name !== "set") return undefined;
  let setting: boolean | undefined;
  args.forEach((arg, position) => {
    if (/^[-+][A-Za-z]*o$/.test(arg) && args[position + 1] === "pipefail") setting = arg.startsWith("-");
  });
  return setting;
}

/**
 * Detect checks whose status may be masked by an output filter. A pipeline is safe only when
 * `set -o pipefail` ran earlier in that script or the following segment expands `PIPESTATUS`.
 * Nested checks (`bash -c '…' | tail`) are judged the same way on the outermost pipeline.
 *
 * A later filter is safe when the segment right after the check captures `$?` or
 * `PIPESTATUS` in the same shell. This inspects command text, not executed commands.
 */
export function hasMaskedCheckExit(command: string): boolean {
  const lines = invokedCommandLines(command);
  const pipelineSize = new Map<string, number>();
  for (const line of lines) pipelineSize.set(line.pipeline, (pipelineSize.get(line.pipeline) ?? 0) + 1);
  const pipefail = new Map<string, boolean>();
  const script = (pipeline: string): string => pipeline.slice(0, pipeline.indexOf("."));
  const calls = lines.map(({ word, args, pipeline, after, outer }) => {
    const name = commandName(word);
    const setting = pipefailSetting(name, args);
    // A `set` inside a pipeline runs in a subshell and leaves the script's own option alone.
    if (setting !== undefined && pipelineSize.get(pipeline) === 1) pipefail.set(script(pipeline), setting);
    const base = {
      pipeline,
      after,
      outer,
      filter: Object.hasOwn(FILTERS, name),
      pipefail: pipefail.get(script(pipeline)) === true,
      outerPipefail: pipefail.get(script(outer.pipeline)) === true,
    };
    return { ...base, check: isCheck(name, args) };
  });
  // A child shell in the next segment (`bash -c 'echo $?'`) reads its own status, not this shell's.
  const reads = (after: readonly string[], pattern: RegExp): boolean =>
    !Object.hasOwn(SHELLS, after[0]?.split("/").at(-1) ?? "") && after.some((value) => pattern.test(value));
  return calls.some((call, index) => call.check && calls.slice(index + 1).some((later) => {
    if (!later.filter) return false;
    if (later.pipeline === call.pipeline) return !call.pipefail && !reads(call.after, PIPE_STATUS);
    if (script(later.pipeline) !== script(call.pipeline) && later.outer.pipeline === call.outer.pipeline) {
      return !call.outerPipefail && !reads(call.outer.after, PIPE_STATUS);
    }
    return !reads(call.after, STATUS) && !reads(call.outer.after, STATUS);
  }));
}
