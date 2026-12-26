import { invokedCommandLines } from "./matcher";

const RUNNERS: Record<string, true> = { bun: true, npm: true, pnpm: true, yarn: true, npx: true, bunx: true };
const CHECKS = /^(?:test|tests|typecheck|lint|build|check|verify|smoke)(?::|$)/;
const TOOLS: Record<string, true> = { vitest: true, jest: true, pytest: true, tsc: true, eslint: true };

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
