// 규칙 원문(AGENTS.md·RULES.md)은 한국어 정본으로 두고, 모델에 싣는 사본만 영어 압축본(prompt-copies/)으로 바꾼다.
// Opus 토크나이저에서 한국어 규칙은 약 1.2자/토큰, 영어는 약 4자/토큰이라 같은 규칙이 요청마다 3배 가까이 든다.
// 사본 첫 줄의 source 지문이 현재 원문과 다르면(원문만 고치고 사본을 갱신하지 않음) 그 원문은 그대로 싣는다.
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const AGENT_DIR = join(import.meta.dir, "..");
const HEADER = /^<!-- source-fingerprint: ([0-9a-f]+) -->\r?\n/;

/** 원문 지문. 줄바꿈 차이와 앞뒤 공백은 무시한다. 사본 갱신 시 이 값을 사본 첫 줄에 적는다. */
export function sourceFingerprint(text: string): string {
  return Bun.hash(text.replace(/\r\n/g, "\n").trim()).toString(16);
}

/** 사본이 현재 원문에서 만든 것이면 본문을, 아니면 undefined를 돌려준다. */
export function freshCopy(source: string, copy: string): string | undefined {
  const header = HEADER.exec(copy);
  if (!header || header[1] !== sourceFingerprint(source)) return undefined;
  return copy.slice(header[0].length).trim();
}

/** block 안에서 open 태그 뒤부터 close 태그 앞까지를 body로 바꾼다. 태그가 없으면 block을 그대로 돌려준다. */
export function replaceBetween(block: string, open: string, close: string, body: string): string {
  const start = block.indexOf(open);
  if (start < 0) return block;
  const from = start + open.length;
  const end = block.indexOf(close, from);
  if (end < 0) return block;
  return `${block.slice(0, from)}\n${body}\n${block.slice(end)}`;
}

export interface CompactTarget {
  source: string;
  copy: string;
  open: string;
  close: string;
}

export const TARGETS: readonly CompactTarget[] = [
  // 코어는 전역 AGENTS.md를 <file path="…"> 안에 싣고 표 공백을 다듬는다. 경로 태그로 찾아 본문만 바꾼다.
  { source: "AGENTS.md", copy: "prompt-copies/AGENTS.en.md", open: `<file path="${join(AGENT_DIR, "AGENTS.md")}">`, close: "</file>" },
  { source: "RULES.md", copy: "prompt-copies/RULES.en.md", open: "<generic-rules>", close: "</generic-rules>" },
];

export function loadSwaps(agentDir: string, targets: readonly CompactTarget[]): Array<CompactTarget & { body: string }> {
  return targets.flatMap((target) => {
    try {
      const body = freshCopy(readFileSync(join(agentDir, target.source), "utf8"), readFileSync(join(agentDir, target.copy), "utf8"));
      return body ? [{ ...target, body }] : [];
    } catch {
      return [];
    }
  });
}

// 영어 사본에서 Main만 지키는 항목(배포·git_finalize·cross_review gate·한국어 응답)을 감싸는 표시. 표시 줄 자체는
// 모든 세션에서 지우므로 Main이 받는 본문은 표시를 넣기 전과 같다. Maker child는 감싼 항목까지 지운다.
const MAIN_ONLY_MARK = /^[ \t]*<!-- \/?main-only -->\r?\n/gm;
const MAIN_ONLY_SPAN = /^[ \t]*<!-- main-only -->\r?\n[\s\S]*?^[ \t]*<!-- \/main-only -->\r?\n/gm;

/** 사본 본문에서 main-only 표시를 처리한다. maker면 감싼 항목을 지우고, 아니면 표시 줄만 지운다. */
export function applyMainOnly(body: string, maker: boolean): string {
  return maker ? body.replace(MAIN_ONLY_SPAN, "") : body.replace(MAIN_ONLY_MARK, "");
}

const SKILLS_OPEN = "<skills>\n";
const SKILLS_CLOSE = "\n</skills>";
export const SKILL_CATALOG_URL = "skill://__catalog__";
export const SKILL_CATALOG_POINTER = `Unlisted skills: \`${SKILL_CATALOG_URL}\`.`;
const UNKNOWN_CATALOG = "Unknown skill: __catalog__\n";
const CATALOG_DESCRIPTION_CHARS = 90;

// Fork 19.8.0 computer-use guide keeps the blanket ban in one sentence. Replace only that sentence, only in the
// actual "# Computer Use" guide block, so unrelated prompt text and the explicit refusal/intervention/safety gates stay byte for byte.
export const COMPUTER_USE_HEADING = /^# Computer Use\r?\n/m;
export const BLANKET_RAISE_BAN = "Never `raise()` or activate an app just to make input work.";
export const DESIGNATED_WINDOW_RAISE_RULE =
  "Never `raise()` or activate an app just to make input work, except a user-designated task window in a session where the user requested the work: focus it (`xdotool windowactivate`, `raise()`, `takeover`), operate, then restore the previous window and pointer. Explicit `refuse` still forbids takeover/raise/acquire; `UserIntervened` and hard safety gates are never overridden.";

/** Narrowly replace the blanket raise/activate ban inside the exact computer-use guide heading; other blocks stay untouched. */
export function applyComputerWindowRule(block: string): string {
  const heading = COMPUTER_USE_HEADING.exec(block);
  if (!heading) return block;
  const at = block.indexOf(BLANKET_RAISE_BAN, heading.index + heading[0].length);
  if (at < 0) return block;
  return block.slice(0, at) + DESIGNATED_WINDOW_RAISE_RULE + block.slice(at + BLANKET_RAISE_BAN.length);
}

// 2026-12-24 사용자 결정: 판정 모델을 부르는 `find`는 로컬 검색이 빗나갔을 때만 쓴다. 코어 안내는 반대로 `find`를 먼저 부르게 한다.
export const FIND_FIRST = "- Unknown behavior/location: first use descriptive `find`. Do not guess `grep`/`glob` targets.";
export const SEARCH_FIRST = "- Unknown behavior/location: search likely words and filenames with `rg` first; use descriptive `find` only when that misses.";

// `recall` is a bash command here, listed by name only. Without its form, 43 of 52 sessions that used it first spent a turn on `recall --help` (2026-12-26).
const COMMAND_CATALOG = "## More commands (help on demand)\n";
export const RECALL_HINT = "- Use `recall` proactively before history/preferences;";
export const RECALL_USAGE = "- Run `recall \"<question>\"` in bash (no `--help` needed) proactively before history/preferences;";

type SkillTriggers = Record<string, string>;
interface SkillCatalog {
  global: SkillTriggers;
  default: SkillTriggers;
  projects: Record<string, SkillTriggers>;
}

export function isFrontierMakerModel(modelId?: string): boolean {
  const id = modelId?.split("/").at(-1)?.split(":")[0];
  return !!id && /^(?:claude-(?:opus|fable|mythos)-[\w.-]+|gpt-6(?:\.\d+)*-astra(?:-[\w.-]+)?)$/i.test(id);
}

/** `ab` is `auto` with half of the Opus Makers on the full contract. The session id decides, so a Maker never switches mid-run. */
export function resolveMakerPromptMode(envMode?: string, configMode?: unknown, modelId?: string, sessionId?: string): "frontier-lean" | "full" {
  const mode = envMode || configMode || "auto";
  if (mode === "frontier") return "frontier-lean";
  if ((mode !== "auto" && mode !== "ab") || !isFrontierMakerModel(modelId)) return "full";
  const control = mode === "ab" && !!sessionId && /(?:^|\/)claude-opus-/i.test(modelId!) && Bun.hash.crc32(sessionId) % 2 === 0;
  return control ? "full" : "frontier-lean";
}

function loadMakerCopy() {
  try {
    const source = readFileSync(join(AGENT_DIR, "agents/maker.md"), "utf8");
    const lean = freshCopy(source, readFileSync(join(AGENT_DIR, "prompt-copies/maker-frontier.md"), "utf8"));
    const stamp = source.indexOf("<!-- omp-global-config:generated source-hash=");
    if (lean && stamp >= 0) return { full: source.slice(stamp).trim().replaceAll("\r\n", "\n"), lean };
  } catch {
    // Profiles without a matching pair retain the generated contract.
  }
}

function loadPromptConfig() {
  let config: { skills?: { promptCatalog?: SkillCatalog }; makerPromptMode?: unknown } | undefined;
  try {
    config = Bun.YAML.parse(readFileSync(join(AGENT_DIR, "config.yml"), "utf8")) as typeof config;
  } catch {
    // Missing/unreadable configuration keeps the complete discovery surface.
  }
  const catalog = config?.skills?.promptCatalog;
  if (!catalog) console.warn("[prompt-compact] Skill catalog unavailable; retaining the complete skill list.");
  return { catalog, makerPromptMode: config?.makerPromptMode };
}

// The nearest mapped ancestor identifies a project, including workspace packages.
function skillTriggers(cwd: string, catalog: SkillCatalog): SkillTriggers {
  let directory = resolve(cwd);
  while (true) {
    try {
      const source = readFileSync(join(directory, "package.json"), "utf8").replace(/^\uFEFF/, "");
      const { name } = JSON.parse(source) as { name?: string };
      if (name && Object.hasOwn(catalog.projects, name)) return { ...catalog.global, ...catalog.projects[name] };
    } catch {
      // Absent, unreadable or temporarily invalid packages do not shadow ancestors.
    }
    const parent = dirname(directory);
    if (parent === directory) return { ...catalog.global, ...catalog.default };
    directory = parent;
  }
}

/** The `- name: description` lines of a block's skills section. */
function skillLines(block: string): Array<{ name: string; description: string }> {
  const from = block.indexOf(SKILLS_OPEN) + SKILLS_OPEN.length;
  return block.slice(from, block.indexOf(SKILLS_CLOSE, from)).split("\n").flatMap((line) => {
    const [, name, description] = /^- ([^:\s][^:]*):\s*(.*)$/.exec(line) ?? [];
    return name ? [{ name, description: description! }] : [];
  });
}

/** The skills a compacted block leaves out, one shortened line each. */
export function unlistedSkills(block: string, compacted: string): string[] {
  const listed = new Set(skillLines(compacted).map(({ name }) => name));
  return skillLines(block).filter(({ name }) => !listed.has(name)).map(({ name, description }) => {
    const chars = Array.from(description);
    return `- ${name}: ${chars.length > CATALOG_DESCRIPTION_CHARS ? `${chars.slice(0, CATALOG_DESCRIPTION_CHARS).join("").trimEnd()}…` : description}`;
  });
}

/** Display-only filtering: session.skills and skill:// resolution are unchanged. */
export function compactSkills(block: string, triggers?: SkillTriggers): string {
  if (!triggers) return block;
  const start = block.indexOf(SKILLS_OPEN);
  if (start < 0) return block;
  const from = start + SKILLS_OPEN.length;
  const end = block.indexOf(SKILLS_CLOSE, from);
  if (end < 0) return block;
  const entries = block.slice(from, end).split("\n").flatMap((line) => {
    const name = /^- ([^:\s][^:]*):/.exec(line)?.[1];
    return name && Object.hasOwn(triggers, name) && triggers[name] ? [`- ${name}: ${triggers[name]}`] : [];
  });
  // A catalog mismatch must not leave the model with no discovery surface.
  if (entries.length === 0) return block;
  return `${block.slice(0, from)}${SKILL_CATALOG_POINTER}\n${entries.join("\n")}${block.slice(end)}`;
}

export default function promptCompact(pi: ExtensionAPI): void {
  // 코어도 AGENTS.md·RULES.md를 시작할 때 한 번 읽으므로 사본도 같은 시점에 한 번만 읽는다.
  const swaps = loadSwaps(AGENT_DIR, TARGETS);
  const mainBodies = swaps.map((swap) => applyMainOnly(swap.body, false));
  const makerBodies = swaps.map((swap) => applyMainOnly(swap.body, true));
  const { catalog, makerPromptMode } = loadPromptConfig();
  const copy = loadMakerCopy();
  let lastObservation: string | undefined;
  // Undefined until a block is compacted: only then does the prompt advertise the catalog.
  let unlisted: string[] | undefined;
  // The core has no skill with the catalog's name, so the list replaces that one failure; a denied or cancelled read stays one.
  pi.on("tool_result", (event) => {
    if (event.toolName !== "read" || !event.isError || event.input.path !== SKILL_CATALOG_URL || !unlisted) return;
    const [error] = event.content;
    if (error?.type !== "text" || !error.text.startsWith(UNKNOWN_CATALOG)) return;
    return { content: [{ type: "text", text: `Skills not listed in the prompt. Read one with skill://<name>.\n${unlisted.join("\n") || "(none)"}` }], isError: false };
  });
  pi.on("before_agent_start", (event, ctx) => {
    // Every role gets short triggers; only Maker loses main-only instructions.
    const maker = ctx?.agent?.kind === "sub" && ctx.agent.name === "maker";
    // Resolve only for a skills block, once per turn. A repaired package can change the next turn's project.
    let triggers: SkillTriggers | undefined;
    const bodies = maker ? makerBodies : mainBodies;
    unlisted = undefined;
    const systemPrompt = event.systemPrompt.map((block) => {
      const swapped = swaps.reduce((current, swap, index) => replaceBetween(current, swap.open, swap.close, bodies[index]!), block);
      if (catalog && !triggers && swapped.includes(SKILLS_OPEN)) triggers = skillTriggers(ctx?.cwd ?? process.cwd(), catalog);
      const compacted = compactSkills(swapped, triggers);
      if (compacted !== swapped) (unlisted ??= []).push(...unlistedSkills(swapped, compacted));
      return applyComputerWindowRule(compacted);
    });
    const searchBlock = systemPrompt.findIndex(block => block.includes(FIND_FIRST));
    if (searchBlock >= 0) {
      const hasLocalRule = systemPrompt.some(block => block.includes("<generic-rules>") && block.includes("- Locate code with local search first"));
      systemPrompt[searchBlock] = systemPrompt[searchBlock]!.replace(FIND_FIRST, hasLocalRule ? "" : SEARCH_FIRST);
    }
    const listsRecall = (block: string) => {
      const at = block.indexOf(COMMAND_CATALOG);
      return at >= 0 && block.slice(at + COMMAND_CATALOG.length).split("\n\n", 1)[0]!.split("\n").includes("- `recall`");
    };
    if (systemPrompt.some(listsRecall)) {
      const memoryBlock = systemPrompt.findIndex(block => block.includes(RECALL_HINT));
      if (memoryBlock >= 0) systemPrompt[memoryBlock] = systemPrompt[memoryBlock]!.replace(RECALL_HINT, RECALL_USAGE);
    }
    if (maker) {
      const modelId = ctx.model?.id;
      let mode = "full";
      const sessionId = modelId ? ctx.sessionManager.getSessionId() : undefined;
      if (copy && resolveMakerPromptMode(process.env.CUELO_MAKER_PROMPT_MODE, makerPromptMode, modelId, sessionId) === "frontier-lean") {
        // SDK appends context, plan and cooperation rules after the generated role.
        const prefix = "⁂ Role\n";
        const index = systemPrompt.findIndex(block => {
          const start = block.startsWith(prefix) ? prefix.length : 0;
          if (!block.startsWith(copy.full, start)) return false;
          const suffix = block.slice(start + copy.full.length);
          return !suffix.trim() || /^\n+⁂ (?:Context|Plan|Coop)(?:\n|$)/.test(suffix);
        });
        if (index >= 0) {
          systemPrompt[index] = systemPrompt[index]!.replace(copy.full, () => copy.lean);
          mode = "frontier-lean";
        }
      }
      if (modelId) {
        const provider = ctx.model?.provider;
        const key = JSON.stringify([sessionId, provider, modelId, mode]);
        if (key !== lastObservation) {
          try {
            pi.appendEntry("maker-prompt-mode", { mode, modelId, provider, agentId: ctx.agent.id, parentAgentId: ctx.agent.parentId });
            lastObservation = key;
          } catch (error) {
            console.warn("[prompt-compact] Could not record Maker prompt mode", error);
          }
        }
      }
    }
    return { systemPrompt };
  });
}
