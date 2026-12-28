import { invokedCommandLines } from "./matcher";

const RUNNERS: Record<string, true> = { bun: true, npm: true, pnpm: true, yarn: true, npx: true, bunx: true };
const CHECKS = /^(?:test|tests|typecheck|lint|build|check|verify|smoke)(?::|$)/;
const TOOLS: Record<string, true> = { vitest: true, jest: true, pytest: true, tsc: true, eslint: true, javac: true };
/** Build tools whose first word after the options is the task. */
const TASKS: Record<string, RegExp> = { cargo: /^(?:test|check|clippy|build)$/, dotnet: /^(?:test|build)$/, go: /^(?:test|vet|build)$/ };
/** The options of those tools that stand before the task and take the next word. */
const TASK_OPTION = /^(?:-C|-Z|--color|--config)$/;
const GRADLE_TASK = /(?:^|:)(?:test|check|build|lint|assemble|compile)\w*$/;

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

/** The word naming the check that `name` runs with `args`, or undefined when it runs none. */
function checkTask(name: string, args: string[]): string | undefined {
  // javac's -h names the folder for native headers.
  if (args.some((arg) => /^--?(?:help|version)$/.test(arg) || (arg === "-h" && name !== "javac"))) return undefined;
  if (Object.hasOwn(TOOLS, name) || (name === "node" && args.includes("--test"))) return name;
  if (Object.hasOwn(TASKS, name)) {
    const task = args.find((arg, index) => !/^[-+]/.test(arg) && !TASK_OPTION.test(args[index - 1] ?? ""));
    return TASKS[name]!.test(task ?? "") ? task : undefined;
  }
  // Gradle takes any number of tasks between its options.
  if (name === "gradle" || name === "gradlew") return args.includes("help") ? undefined : args.find((arg) => GRADLE_TASK.test(arg));
  if (/^python[\d.]*$/.test(name)) return args[0] === "-m" && /^(?:unittest|pytest|py_compile|mypy)$/.test(args[1] ?? "") ? args[1] : undefined;
  if (!Object.hasOwn(RUNNERS, name)) return undefined;
  const target = runnerTarget(args, name);
  return target !== undefined && (CHECKS.test(target) || Object.hasOwn(TOOLS, target)) ? target : undefined;
}

function commandName(word: string): string {
  return word.replace(/\\/g, "/").split("/").at(-1)?.replace(/\.exe$/i, "").toLowerCase() ?? "";
}

/** The checks `command` invokes when it starts in `cwd`: their words, the one naming the check, and the directory each runs in, undefined when the text does not say. */
export function invokedChecks(command: string, cwd?: string): { words: string[]; task: string; dir: string | undefined }[] {
  return invokedCommandLines(command, cwd).flatMap(({ word, args, at }) => {
    const task = checkTask(commandName(word), args);
    return task === undefined ? [] : [{ words: [word, ...args], task, dir: at(".") }];
  });
}

/** Whether this bash command invokes a check. Help and version calls are not checks. */
export function isCheckCommand(command: string): boolean {
  return invokedChecks(command).length > 0;
}
