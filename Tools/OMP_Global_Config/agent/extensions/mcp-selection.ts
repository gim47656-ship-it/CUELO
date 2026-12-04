import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import {
  buildCandidates,
  type CatalogEntry,
  type DisabledServer,
  type McpServerInfo,
  mentionedServers,
  planSelection,
  renderOutcomeLines,
  renderReport,
  VERIFIED_CATALOG,
} from "./lib/mcp-selection";
import { onSessionLifecycle } from "./lib/session-identity";

/**
 * 요청별 MCP 선택(`mcp.selection: per-request`). 패치된 core가 매 사용자 요청의 system prompt를 만들기
 * 전에 `mcp_select`를 보내면, 이미 허용된 서버 중 요청에 이름이 그대로 나온 것만 연결하게 이름을 돌려준다.
 * 모델 판정은 부르지 않는다.
 * 꺼진 서버·미설치 추천은 안내만 하고 이 선택기는 켜거나 설치하지 않는다. 설치·인증·권한은 먼저 사용자 승인을 요청하고
 * 승인 후 Main 에이전트가 실행하며, 사용자 본인 로그인·제공자 안전 동의만 사용자가 한다. 설정 파일은 읽기만 하고,
 * 한 번 보여 준 설치 제안 이름만 `mcp-suggested.json`에 남겨 다음 세션부터는 요청에 그 이름이 있을 때만 다시 안내한다.
 * `mcp_select`를 모르는 core(standalone omp 등)에서는 핸들러가 호출되지 않아 아무 일도 하지 않는다.
 */

export interface McpSelectionDeps {
  /** user `mcp.json`이 있는 agent 루트. 기본은 이 확장이 설치된 프로필 루트다. */
  agentDir?: string;
  catalog?: readonly CatalogEntry[];
}

interface McpSelectOutcomeLike {
  connected: string[];
  failed: Array<{ name: string; error: string }>;
}

interface McpSelectEventLike {
  prompt: string;
  deferred: McpServerInfo[];
  connected: McpServerInfo[];
  signal?: AbortSignal;
  outcome?: Promise<McpSelectOutcomeLike>;
}

const CUSTOM_TYPE = "mcp-selection";
const SUGGESTED_FILE = "mcp-suggested.json";
const SERVER_ALIASES: Readonly<Record<string, readonly string[]>> = {
  figma: ["피그마"], github: ["깃허브"], "microsoft-learn": ["Microsoft Learn"], "cloudflare-docs": ["Cloudflare Docs"],
};
async function readJson(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

async function readSuggested(agentDir: string): Promise<Set<string>> {
  const names = (await readJson(join(agentDir, SUGGESTED_FILE)))?.names;
  return new Set(Array.isArray(names) ? names.filter((name): name is string => typeof name === "string") : []);
}

/** 다른 세션이 남긴 이름과 합쳐 원자적으로 바꾼다. */
async function writeSuggested(agentDir: string, names: ReadonlySet<string>): Promise<void> {
  const merged = new Set([...(await readSuggested(agentDir)), ...names]);
  const path = join(agentDir, SUGGESTED_FILE);
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify({ names: [...merged].sort() }, null, 2)}\n`);
  await rename(temp, path);
}

/** 사용자가 끈 서버 이름만 읽는다(command·url·env·headers는 읽지 않는다). */
async function readDisabledServers(agentDir: string, cwd: string): Promise<DisabledServer[]> {
  const found = new Map<string, DisabledServer>();
  const collect = (config: Record<string, unknown> | undefined, scope: DisabledServer["scope"]) => {
    const servers = config?.mcpServers;
    if (servers && typeof servers === "object") {
      for (const [name, server] of Object.entries(servers)) {
        if (server && typeof server === "object" && "enabled" in server && server.enabled === false) {
          found.set(name, { name, scope });
        }
      }
    }
  };
  const user = await readJson(join(agentDir, "mcp.json"));
  collect(user, "user");
  for (const name of Array.isArray(user?.disabledServers) ? user.disabledServers : []) {
    if (typeof name === "string") found.set(name, { name, scope: "user" });
  }
  collect(await readJson(join(cwd, ".omp", "mcp.json")), "project");
  return [...found.values()];
}

export function createMcpSelection(deps: McpSelectionDeps = {}) {
  const agentDir = deps.agentDir ?? join(import.meta.dir, "..");
  const catalog = deps.catalog ?? VERIFIED_CATALOG;

  return function mcpSelection(pi: ExtensionAPI): void {
    /** 이미 보여 준 설치 제안. 세션을 넘어 반복하지 않도록 agentDir 파일과 함께 유지한다. */
    let suggestedPromise: Promise<Set<string>> | undefined;
    /** 진행 중 선택. before_agent_start가 닫으면 늦게 끝난 선택은 상태를 바꾸지 못한다. */
    let current: { done: boolean } | undefined;
    let pending: { lines: string[]; requested: boolean; outcome?: Promise<McpSelectOutcomeLike> } | undefined;
    /**
     * agent_start~agent_end 사이. core는 직접 요청의 mcp_select를 agent_start 전에 보내고, 실행 중 steering·queued
     * 입력은 같은 run 안에서 다시 보낸다. run 안의 재요청은 run 시작 때 이미 처리했으므로 노출을 유지한다.
     */
    let inRun = false;

    const onSelect = async (event: McpSelectEventLike, ctx: ExtensionContext) => {
      pending = undefined;
      if (inRun) {
        current = undefined;
        return undefined;
      }
      const token = { done: false };
      current = token;
      const finish = (value: typeof pending) => {
        if (current !== token) return false;
        token.done = true;
        pending = value;
        return true;
      };

      // Pasted artifacts are context, not instructions to connect a server.
      const requestText = event.prompt
        .replace(/```[\s\S]*?(?:```|$)/g, " ")
        .replace(/<([A-Za-z][\w:-]*)\b[^>]*>[\s\S]*?<\/\1>/g, " ")
        .replace(/\bhttps?:\/\/\S+/gi, " ")
        .replace(/(?:[A-Za-z]:)?(?:[^\s\\/:]+[\\/])+[^\s\\/]+/g, " ");
      const known = new Set([...event.deferred, ...event.connected].map((server) => server.name));
      const disabled = (await readDisabledServers(agentDir, ctx.cwd)).filter((server) => !known.has(server.name));
      const suggested = await (suggestedPromise ??= readSuggested(agentDir));
      const namedCatalog = mentionedServers(requestText, catalog.map((entry) => entry.name));
      const pendingCatalog = catalog.filter(
        (entry) =>
          !known.has(entry.name) &&
          !disabled.some((server) => server.name === entry.name) &&
          (!suggested.has(entry.name) || namedCatalog.has(entry.name)),
      );
      const candidates = buildCandidates({ deferred: event.deferred, connected: event.connected, disabled, catalog: pendingCatalog });
      if (candidates.length === 0) {
        finish(undefined);
        return undefined;
      }
      const mentioned = mentionedServers(requestText, candidates.map((candidate) => candidate.name));
      for (const server of [...event.deferred, ...event.connected]) {
        // 정확한 이름이 우선이고, 접두 이름(`github-work`)은 그 별칭에 해당하는 서버가 하나뿐일 때만 따른다.
        const aliases = Object.entries(SERVER_ALIASES).flatMap(([name, aliases]) => {
          if (server.name === name) return aliases;
          if (!server.name.startsWith(`${name}-`)) return [];
          const all = [...event.deferred, ...event.connected, ...disabled];
          if (all.some(other => other.name === name)) return [];
          return all.filter(other => other.name.startsWith(`${name}-`)).length === 1 ? aliases : [];
        });
        const toolNames = server.tools.map(tool => tool.name).filter(name =>
          !/^[a-z]+$/i.test(name) ||
          (/[a-z][A-Z]/.test(name) && new RegExp(`(?:^|[^a-zA-Z0-9_-])${name}(?:$|[^a-zA-Z0-9_-])`).test(requestText)) ||
          [["`", "`"], ["'", "'"], ["\"", "\""], ["“", "”"], ["‘", "’"]].some(([open, close]) =>
            requestText.toLowerCase().includes(`${open}${name.toLowerCase()}${close}`)));
        if (mentionedServers(requestText, [...aliases, ...toolNames]).size > 0) mentioned.add(server.name);
      }
      if (event.signal?.aborted) {
        finish(undefined);
        return undefined;
      }

      const plan = planSelection({ candidates, mentioned, catalog: pendingCatalog });
      if (!finish({ lines: plan.lines, requested: plan.connect.length > 0, outcome: event.outcome })) return undefined;
      const shown = pendingCatalog.filter((entry) => !suggested.has(entry.name) && plan.lines.some((line) => line.includes(`\`${entry.name}\``)));
      if (shown.length > 0) {
        for (const entry of shown) suggested.add(entry.name);
        await writeSuggested(agentDir, suggested).catch((error) =>
          pi.logger.warn("mcp-selection: 설치 제안 기록 실패", { error: error instanceof Error ? error.message : String(error) }),
        );
      }
      // 설치 제안 기록을 쓰는 사이 취소되거나 새 요청이 이 선택을 대체했으면 옛 연결 계획을 돌려주지 않는다.
      if (current !== token || event.signal?.aborted) return undefined;
      return { connect: plan.connect, expose: plan.expose };
    };

    // 18.4.3 upstream·standalone 타입에는 `mcp_select` overload가 없어 문자열 이벤트로 등록한다.
    (pi.on as unknown as (event: string, handler: (event: McpSelectEventLike, ctx: ExtensionContext) => unknown) => void)(
      "mcp_select",
      onSelect,
    );

    pi.on("before_agent_start", async () => {
      const token = current;
      const result = pending;
      current = undefined;
      pending = undefined;
      if (!token) return undefined;
      let content: string | undefined;
      // 선택이 아직 끝나지 않았으면 늦은 결과는 버린다(current를 비웠으므로 finish가 거부한다).
      if (token.done && result) {
        const lines = [...result.lines];
        if (result.requested && result.outcome) lines.unshift(...renderOutcomeLines(await result.outcome));
        if (lines.length > 0) content = lines[0]!.startsWith("[MCP 선택]") ? lines.join("\n") : renderReport(lines);
      }
      if (!content) return undefined;
      return { message: { customType: CUSTOM_TYPE, content, display: true, attribution: "agent" } };
    });

    pi.on("agent_start", () => {
      inRun = true;
    });
    // willContinue 여부와 관계없이 끝으로 본다. 다음 loop 전에 들어온 queued 입력은 새 요청처럼 처리한다.
    pi.on("agent_end", () => {
      inRun = false;
    });

    onSessionLifecycle(pi, { start: () => {
      current = undefined;
      pending = undefined;
      inRun = false;
    } });
  };
}

export default createMcpSelection();
