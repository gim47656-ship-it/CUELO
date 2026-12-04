/**
 * 요청별 MCP 선택의 순수 로직. core `mcp_select` 이벤트(패치된 core만 발생)가 넘긴 후보 중 요청에 이름이
 * 그대로 나온 서버만 연결하고, 노출 범위와 사용자 안내 문장을 만든다. 모델 판정은 부르지 않는다.
 */

export interface McpServerInfo {
  name: string;
  level: string;
  provider: string;
  transport: string;
  tools: ReadonlyArray<{ name: string; description?: string }>;
  /** 연결된 서버만: per-request 선택이 연결했으면 true, 사용자가 직접 연결했으면 false. */
  selected?: boolean;
}

/** 설정에 있지만 꺼진 서버. 이름과 scope만 안다. */
export interface DisabledServer {
  name: string;
  scope: "user" | "project";
}

/**
 * 공식 출처로 확인한 설치 후보(Streamable HTTP). 이 선택기는 설치·인증·권한 부여를 하지 않는다. 설치·인증·권한은
 * 먼저 사용자 승인을 요청하고 승인 후 Main 에이전트가 실행하며, 사용자 본인 로그인·제공자 안전 동의만 사용자가 한다.
 */
export interface CatalogEntry {
  name: string;
  source: string;
  url: string;
  authDescription: string;
}

/**
 * 2026-09-29 각 공식 README로 확인했다. 설치 범위(전역/프로젝트)는 고정하지 않고 사용자가 고른다.
 */
export const VERIFIED_CATALOG: readonly CatalogEntry[] = [
  {
    name: "microsoft-learn",
    source: "https://github.com/MicrosoftDocs/mcp",
    url: "https://learn.microsoft.com/api/mcp",
    authDescription: "인증 없음(공식 README)",
  },
  {
    name: "github",
    source: "https://github.com/github/github-mcp-server",
    url: "https://api.githubcopilot.com/mcp/",
    authDescription: "GitHub OAuth 또는 PAT 필요 — 토큰 발급·권한 범위는 승인 요청 대상, 본인 로그인·제공자 동의는 사용자",
  },
  {
    name: "cloudflare-docs",
    source: "https://github.com/cloudflare/mcp-server-cloudflare",
    url: "https://docs.mcp.cloudflare.com/mcp",
    authDescription: "공식 README에 인증 요구가 명시돼 있지 않다 — 연결 시 로그인을 요구하면 그 로그인만 사용자 본인",
  },
];

export function installCommand(entry: CatalogEntry, scope: "user" | "project"): string {
  return `/mcp add ${entry.name} --scope ${scope} --url ${entry.url} --transport http`;
}

const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, "[redacted]"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "[redacted]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, "[redacted]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[redacted]"],
  [/\bBearer\s+\S+/gi, "Bearer [redacted]"],
  [/\b(api[_-]?key|token|secret|password|passwd|pwd|connection\s*string)\s*[:=]\s*\S+/gi, "$1=[redacted]"],
  [/[A-Za-z0-9+/_-]{32,}={0,2}/g, "[redacted]"],
];

/** 알려진 자격 증명 모양만 가린다. 패턴 밖의 비밀은 걸러지지 않는다. */
export function redactKnownSecrets(text: string): string {
  let result = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) result = result.replace(pattern, replacement);
  return result;
}

/** 서버가 준 문구는 지시가 아닌 데이터다. 알려진 비밀을 가리고 제어 문자·태그 기호를 지운 뒤 자른다. */
function untrustedText(text: string, limit: number): string {
  const cleaned = redactKnownSecrets(text).replace(/[\u0000-\u001f\u007f<>`]/g, " ").replace(/\s+/g, " ").trim();
  return cleaned.length > limit ? `${cleaned.slice(0, limit)}…` : cleaned;
}

/** 요청에 이름이 그대로 나온 서버. 연결 여부를 정하는 유일한 근거다. */
export function mentionedServers(prompt: string, names: readonly string[]): Set<string> {
  const lower = prompt.toLowerCase();
  const mentioned = new Set<string>();
  for (const name of names) {
    const escaped = name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(?:^|[^a-z0-9_-])${escaped}(?:$|[^a-z0-9_-])`).test(lower)) mentioned.add(name);
  }
  return mentioned;
}

export type CandidateKind = "deferred" | "connected" | "disabled" | "catalog";

export interface Candidate {
  kind: CandidateKind;
  name: string;
  scope: string;
  selected?: boolean;
}

export function buildCandidates(input: {
  deferred: readonly McpServerInfo[];
  connected: readonly McpServerInfo[];
  disabled: readonly DisabledServer[];
  catalog: readonly CatalogEntry[];
}): Candidate[] {
  const candidates: Candidate[] = [];
  const push = (candidate: Candidate) => candidates.push(candidate);
  for (const server of input.deferred) push({ kind: "deferred", name: server.name, scope: server.level });
  for (const server of input.connected) push({ kind: "connected", name: server.name, scope: server.level, selected: server.selected === true });
  for (const server of input.disabled) push({ kind: "disabled", name: server.name, scope: server.scope });
  for (const entry of input.catalog) push({ kind: "catalog", name: entry.name, scope: "not installed" });
  return candidates;
}

export interface SelectionPlan {
  connect: string[];
  expose: string[];
  lines: string[];
}

/**
 * 요청에 이름이 나온 서버만 연결·안내로 바꾼다. 새 연결은 이름이 나온 deferred 후보뿐이고, 연결 결과 문구는 core의
 * 실제 결과로 따로 만든다({@link renderOutcomeLines}). per-request 선택이 연결한 서버만 이름이 없으면 도구를
 * 숨기고(연결은 유지), 사용자가 직접 연결한 서버는 항상 노출한다.
 */
export function planSelection(input: {
  candidates: readonly Candidate[];
  mentioned: ReadonlySet<string>;
  catalog: readonly CatalogEntry[];
}): SelectionPlan {
  const connect: string[] = [];
  const expose: string[] = [];
  const lines: string[] = [];
  for (const candidate of input.candidates) {
    const named = input.mentioned.has(candidate.name);
    switch (candidate.kind) {
      case "deferred":
        if (named) connect.push(candidate.name);
        break;
      case "connected":
        if (!candidate.selected || named) expose.push(candidate.name);
        break;
      case "disabled":
        if (named) {
          lines.push(`- 꺼진 서버라 자동 연결 안 함: \`${candidate.name}\` (${candidate.scope}) — 켜려면 먼저 사용자 승인을 요청하고 승인 후 Main 에이전트가 \`/mcp enable ${candidate.name}\` 실행(설정 파일 변경)`);
        }
        break;
      case "catalog": {
        const entry = named ? input.catalog.find((item) => item.name === candidate.name) : undefined;
        if (!entry) break;
        lines.push(
          `- 설치 제안(아직 실행 안 함): \`${entry.name}\` — 공식 출처 ${entry.source}. 설치·인증·권한은 먼저 사용자 승인을 요청하고 승인 후 Main 에이전트가 실행: 전역 \`${installCommand(entry, "user")}\` 또는 프로젝트 \`${installCommand(entry, "project")}\` 중 선택 (${entry.authDescription})`,
        );
        break;
      }
    }
  }
  return { connect, expose, lines };
}

/** core가 실제로 연결한 결과만 문구로 만든다. 실패는 자동 재시도하지 않고 수동 경로만 안내한다. */
export function renderOutcomeLines(outcome: { connected: readonly string[]; failed: ReadonlyArray<{ name: string; error: string }> }): string[] {
  const lines = outcome.connected.map((name) => `- 연결됨: \`${name}\``);
  for (const { name, error } of outcome.failed) {
    const reason = untrustedText(error, 160);
    lines.push(`- 연결 실패: \`${name}\` (${reason}) — 자동 재시도하지 않음, 필요하면 \`/mcp reconnect ${name}\``);
  }
  return lines;
}

export function renderReport(lines: readonly string[]): string {
  return ["[MCP 선택] 요청에 이름이 나온 서버", ...lines].join("\n");
}
