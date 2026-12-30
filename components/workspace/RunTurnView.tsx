"use client";

import { useCallback, useState } from "react";
import { ActionButton, Badge, ToggleButton } from "@seed-design/react";
import { formatDurationMs, formatNumber, formatTokens } from "@/components/workspace/efficiency-format";
import { useI18n } from "@/hooks/useI18n";
import { useWorkspaceRead } from "@/hooks/useWorkspaceRead";
import { EFFICIENCY_RUNS_BASE } from "@/lib/hanse-efficiency-client";
import {
  RUN_TURN_PAGE_DEFAULT,
  RUN_TURN_PAGE_MAX,
  type RunDetail,
  type RunPrelude,
  type RunTurn,
  type RunTurnEntryText,
  type RunTurnEvent,
  type RunTurnEventKind,
  type RunTurnsPage,
  type RunTurnToolCall,
  type RunTurnToolStatus,
} from "@/lib/run-xray-types";

type Translate = (key: string, params?: Record<string, string | number>) => string;

const KIND_KEYS: Record<RunTurnEventKind, string> = {
  injection: "efficiency.sawKindInjection",
  developer: "efficiency.sawKindDeveloper",
  user: "efficiency.sawKindUser",
  compaction: "efficiency.sawKindCompaction",
  model: "efficiency.sawKindModel",
  effort: "efficiency.sawKindEffort",
  prompt: "efficiency.sawKindPrompt",
  rules: "efficiency.sawKindRules",
  memory: "efficiency.sawKindMemory",
};

const STATUS_KEYS: Record<RunTurnToolStatus, string> = {
  ok: "efficiency.sawToolOk",
  failed: "efficiency.sawToolFailed",
  refused: "toolRun.refused",
  scriptError: "toolRun.scriptError",
  noMatch: "efficiency.sawToolNoMatch",
  cancelled: "efficiency.sawToolCancelled",
  missing: "efficiency.sawToolMissing",
};

/** 성공은 배지를 달지 않는다. 실패만 강한 색을 쓰고 나머지는 중립이다. */
const STATUS_TONES: Record<Exclude<RunTurnToolStatus, "ok">, "critical" | "neutral" | "warning"> = {
  failed: "critical",
  refused: "neutral",
  scriptError: "warning",
  noMatch: "neutral",
  cancelled: "neutral",
  missing: "warning",
};

/** 본문이 JSON이 아니면 상태 코드와 상관없이 오류다. 200에서 `null`을 돌려주면 화면이 불러오는 중에 멈춘다. */
async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, { method: "GET", signal });
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error(`HTTP ${response.status}: invalid JSON`);
  }
  if (!response.ok) {
    const message = body && typeof body === "object" && "error" in body && typeof body.error === "string"
      ? body.error
      : `HTTP ${response.status}`;
    throw new Error(message);
  }
  if (body === null) throw new Error(`HTTP ${response.status}: empty body`);
  return body as T;
}

function runUrl(runId: string, path: "turns" | "prelude", params: Record<string, string>): string {
  return `${EFFICIENCY_RUNS_BASE}/${encodeURIComponent(runId)}/${path}?${new URLSearchParams(params).toString()}`;
}

function clockTime(at: number): string {
  return at > 0 ? new Date(at).toLocaleTimeString(undefined, { hour12: false }) : "—";
}

/** 버튼을 누를 때만 전체 글을 읽는다. 목록에는 미리보기만 싣는다. */
function FullText({ runId, role, entryId, call, label, t }: {
  runId: string;
  role: string;
  entryId: string;
  call: string | null;
  label: string;
  t: Translate;
}) {
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<{ status: "idle" | "loading" | "ready" | "error"; value: RunTurnEntryText | null; error: string | null }>(
    { status: "idle", value: null, error: null },
  );
  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (!next || state.status === "ready" || state.status === "loading") return;
    setState({ status: "loading", value: null, error: null });
    const params: Record<string, string> = { role, entry: entryId };
    if (call) params.call = call;
    getJson<RunTurnEntryText>(runUrl(runId, "turns", params))
      .then((value) => setState({ status: "ready", value, error: null }))
      .catch((error: unknown) => setState({ status: "error", value: null, error: error instanceof Error ? error.message : String(error) }));
  };
  return (
    <div className="run-saw-full-wrap">
      <button type="button" className="run-saw-link" aria-expanded={open} onClick={toggle}>
        {open ? t("efficiency.sawHideFull") : label}
      </button>
      {open ? (
        state.status === "ready" && state.value ? (
          <>
            <pre className="run-saw-full">{state.value.text}</pre>
            {state.value.truncated ? (
              <p className="run-saw-dim">{t("efficiency.sawTruncated", { value: formatNumber(state.value.text.length) })}</p>
            ) : null}
          </>
        ) : state.status === "error" ? (
          <p className="run-saw-dim" role="alert">{state.error}</p>
        ) : (
          <p className="run-saw-dim" role="status">{t("efficiency.sawLoading")}</p>
        )
      ) : null}
    </div>
  );
}

function EventRow({ event, runId, role, t }: { event: RunTurnEvent; runId: string; role: string; t: Translate }) {
  let preview = event.preview;
  if (event.kind === "compaction" && (event.tokensBefore != null || event.tokensAfter != null)) {
    const tokens = t("efficiency.sawCompactionValue", {
      before: formatTokens(event.tokensBefore ?? null),
      after: formatTokens(event.tokensAfter ?? null),
    });
    preview = preview ? `${tokens} · ${preview}` : tokens;
  } else if (event.memoryIds !== undefined) {
    preview = t("efficiency.sawMemoryIds", { value: event.memoryIds });
  }
  return (
    <li className="run-saw-event">
      <div className="run-saw-event-head">
        <span className="run-saw-kind">{t(KIND_KEYS[event.kind])}</span>
        <span className="run-saw-source">{event.source}</span>
        <span className="run-saw-dim">{clockTime(event.at)}</span>
        {event.hiddenFromChat ? <span className="run-saw-dim">{t("efficiency.sawHiddenFromChat")}</span> : null}
        {event.sentToModel ? null : <span className="run-saw-dim">{t("efficiency.sawNotSent")}</span>}
      </div>
      {preview ? <p className="run-saw-preview">{preview}</p> : null}
      {event.chars > event.preview.length ? (
        <FullText runId={runId} role={role} entryId={event.entryId} call={null} label={t("efficiency.sawShowFull")} t={t} />
      ) : null}
    </li>
  );
}

function ToolCallRow({ call, runId, role, turnEntryId, t }: {
  call: RunTurnToolCall;
  runId: string;
  role: string;
  turnEntryId: string;
  t: Translate;
}) {
  return (
    <li className="run-saw-tool">
      <div className="run-saw-tool-head">
        <span className="run-saw-tool-name">{call.name}</span>
        <span className="run-saw-num">{formatDurationMs(call.durationMs)}</span>
        {call.resultChars !== null ? (
          <span className="run-saw-dim">{t("efficiency.sawResultChars", { value: formatNumber(call.resultChars) })}</span>
        ) : null}
        {call.status !== "ok" ? (
          <Badge tone={STATUS_TONES[call.status]} variant="weak" size="medium">{t(STATUS_KEYS[call.status])}</Badge>
        ) : null}
      </div>
      <code className="run-saw-args">{call.argsPreview}</code>
      <div className="run-saw-tool-actions">
        {call.argsChars > call.argsPreview.length ? (
          <FullText runId={runId} role={role} entryId={turnEntryId} call={call.toolCallId} label={t("efficiency.sawShowArgs")} t={t} />
        ) : null}
        {call.resultEntryId ? (
          <FullText runId={runId} role={role} entryId={call.resultEntryId} call={null} label={t("efficiency.sawShowResult")} t={t} />
        ) : null}
      </div>
    </li>
  );
}

function TurnItem({ turn, runId, role, t }: { turn: RunTurn; runId: string; role: string; t: Translate }) {
  const meta = [
    turn.model,
    turn.generationMs != null
      ? t("efficiency.sawGeneration", { value: formatDurationMs(turn.generationMs) })
      : t("efficiency.sawElapsed", { value: formatDurationMs(turn.durationMs) }),
    turn.ttftMs != null ? t("efficiency.sawFirstToken", { value: formatDurationMs(turn.ttftMs) }) : null,
    turn.usage
      ? t("efficiency.sawUsage", {
          input: formatTokens(turn.usage.input),
          output: formatTokens(turn.usage.output),
          cacheRead: formatTokens(turn.usage.cacheRead),
          cacheWrite: formatTokens(turn.usage.cacheWrite),
        })
      : t("efficiency.sawUsageMissing"),
    turn.stopReason ? t("efficiency.sawStop", { value: turn.stopReason }) : null,
  ].filter(Boolean).join(" · ");
  return (
    <li className="run-saw-turn">
      <div className="run-saw-turn-head">
        <span className="run-saw-turn-label">{t("efficiency.sawTurnLabel", { index: turn.index })}</span>
        <span className="run-saw-dim">{clockTime(turn.at)}</span>
      </div>
      <p className="run-saw-turn-meta">{meta}</p>
      {turn.toolsAdded.length > 0 || turn.toolsRemoved.length > 0 ? (
        <p className="run-saw-dim" title={[...turn.toolsAdded.map((name) => `+${name}`), ...turn.toolsRemoved.map((name) => `−${name}`)].join(" ")}>
          {t("efficiency.sawToolsChanged", { added: turn.toolsAdded.join(", ") || "0", removed: turn.toolsRemoved.join(", ") || "0" })}
        </p>
      ) : null}
      {turn.before.length > 0 ? (
        <div className="run-saw-group">
          <p className="run-saw-group-label">{t("efficiency.sawBefore")}</p>
          <ul className="run-saw-events">
            {turn.before.map((event) => <EventRow key={event.entryId} event={event} runId={runId} role={role} t={t} />)}
          </ul>
        </div>
      ) : null}
      {turn.toolCalls.length > 0 ? (
        <ul className="run-saw-tools">
          {turn.toolCalls.map((call) => (
            <ToolCallRow key={call.toolCallId} call={call} runId={runId} role={role} turnEntryId={turn.entryId} t={t} />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

type RunSnapshot = Pick<RunDetail, "runId" | "roles">;

function ReadError({ error, retry, t }: { error: Error; retry: () => void; t: Translate }) {
  return (
    <div className="run-saw-actions" role="alert">
      <span className="run-saw-dim">{error.message}</span>
      <ActionButton variant="neutralWeak" size="xsmall" onClick={retry}>{t("efficiency.sawRetry")}</ActionButton>
    </div>
  );
}

function PreludeSection({ detail, role, t }: { detail: RunSnapshot; role: string; t: Translate }) {
  const { runId } = detail;
  // A fresh run detail refreshes the recorded prelude, never an on-demand reconstruction.
  const [rebuildFor, setRebuildFor] = useState<RunSnapshot | null>(null);
  const read = useCallback((signal: AbortSignal, request: RunSnapshot | "rebuild") =>
    getJson<RunPrelude>(runUrl(runId, "prelude", request === "rebuild" ? { role, rebuild: "1" } : { role }), signal),
  [runId, role]);
  const { data: prelude, error, retry, loading } = useWorkspaceRead(read, true, rebuildFor === detail ? "rebuild" : detail);

  const lastDigest = prelude?.recorded.digests.at(-1) ?? null;
  const rebuilt = prelude?.rebuilt;
  return (
    <section className="run-saw-prelude" aria-label={t("efficiency.sawPreludeTitle")}>
      <h4 className="run-saw-subtitle">{t("efficiency.sawPreludeTitle")}</h4>
      {error ? <ReadError error={error} retry={retry} t={t} /> : null}
      {!prelude && loading ? <p className="run-saw-dim" role="status">{t("efficiency.sawLoading")}</p> : null}
      {prelude ? (
        <>
          <p className="run-saw-group-label">{t("efficiency.sawPreludeRecorded")}</p>
          <p className="run-saw-line">
            {lastDigest
              ? t("efficiency.sawPreludeDigest", { value: lastDigest.digest })
              : t("efficiency.sawPreludeDigestNone")}
          </p>
          {prelude.recorded.activeTools ? (
            <>
              <p className="run-saw-line">{t("efficiency.sawPreludeTools", { value: prelude.recorded.activeTools.length })}</p>
              <p className="run-saw-names">{prelude.recorded.activeTools.join(" · ")}</p>
            </>
          ) : null}
          {prelude.recorded.memoryRecall ? (
            <div className="run-saw-group">
              <p className="run-saw-line">{t("efficiency.sawPreludeMemory")}</p>
              <p className="run-saw-preview">{prelude.recorded.memoryRecall.preview}</p>
              {prelude.recorded.memoryRecall.chars > prelude.recorded.memoryRecall.preview.length ? (
                <FullText
                  runId={runId}
                  role={role}
                  entryId={prelude.recorded.memoryRecall.entryId}
                  call={null}
                  label={t("efficiency.sawShowFull")}
                  t={t}
                />
              ) : null}
            </div>
          ) : null}
          {rebuilt?.status === "not-loaded" ? (
            <p className="run-saw-approx">{t("efficiency.sawPreludeNotLoaded")}</p>
          ) : rebuilt?.status === "available" && !error ? (
            <div className="run-saw-actions">
              <ActionButton variant="neutralWeak" size="xsmall" onClick={() => setRebuildFor(detail)} disabled={loading}>
                {loading ? t("efficiency.sawPreludeLoading") : t("efficiency.sawPreludeReconstruct")}
              </ActionButton>
            </div>
          ) : rebuilt?.status === "rebuilt" ? (
            <>
              <p className="run-saw-approx">{t("efficiency.sawPreludeApprox")}</p>
              {rebuilt.matchesRecorded !== null ? (
                <p className="run-saw-line">
                  {t(rebuilt.matchesRecorded ? "efficiency.sawPreludeMatch" : "efficiency.sawPreludeMismatch")}
                </p>
              ) : null}
              <pre className="run-saw-full">{rebuilt.text}</pre>
              {rebuilt.truncated ? (
                <p className="run-saw-dim">{t("efficiency.sawTruncated", { value: formatNumber(rebuilt.text.length) })}</p>
              ) : null}
            </>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

interface TurnRequest {
  detail: RunSnapshot;
  role: string;
  injectedOnly: boolean;
  previous: RunTurnsPage | null;
  limit: number;
}

/**
 * Run X-Ray 상세의 "모델이 본 것". 세션 기록으로 다시 맞춘 근사치이며, 사용자가 열 때만
 * 한 쪽(기본 30개)씩 읽는다. 전체 글은 항목마다 따로 읽는다.
 */
export function RunTurnView({ detail }: { detail: RunSnapshot }) {
  const { t } = useI18n();
  const { runId } = detail;
  const [open, setOpen] = useState(false);
  const [request, setRequest] = useState<TurnRequest>({
    detail, role: "main", injectedOnly: false, previous: null, limit: RUN_TURN_PAGE_DEFAULT,
  });
  // Refresh the entire visible range, not just its last page. Never append to a stale snapshot.
  if (request.detail !== detail) setRequest({ ...request, detail, previous: null });
  const { role, injectedOnly } = request;
  const read = useCallback(async (signal: AbortSignal, { previous, limit }: TurnRequest) => {
    const turns = previous ? previous.turns.slice() : [];
    let page: RunTurnsPage;
    do {
      const params: Record<string, string> = {
        role, offset: String(turns.length), limit: String(Math.min(RUN_TURN_PAGE_MAX, limit - turns.length)),
      };
      if (injectedOnly) params.injectedOnly = "1";
      page = await getJson<RunTurnsPage>(runUrl(runId, "turns", params), signal);
      signal.throwIfAborted();
      turns.push(...page.turns);
    } while (page.turns.length && turns.length < Math.min(limit, page.total));
    return { ...page, offset: 0, turns };
  }, [runId, role, injectedOnly]);
  const { data: page, previous, loading, error, retry } = useWorkspaceRead(read, open, request);
  const roles = new Set(["main", ...(previous?.roles ?? detail.roles.map(item => item.id)), role]);
  const remaining = page ? page.total - page.turns.length : 0;
  const topSources = page
    ? Object.entries(page.counts.bySource).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    : [];

  return (
    <section className="run-saw" aria-label={t("efficiency.sawSection")}>
      <h3 className="efficiency-section-title">{t("efficiency.sawSection")}</h3>
      <p className="run-saw-approx">{t("efficiency.sawApproxNote")}</p>
      <div className="run-saw-controls">
        <ActionButton variant="neutralWeak" size="xsmall" aria-expanded={open} onClick={() => {
          setOpen(!open);
          if (open) setRequest({ ...request, previous: null });
        }}>
          {t(open ? "efficiency.sawClose" : "efficiency.sawOpen")}
        </ActionButton>
        {open ? (
          <>
            {roles.size > 1 ? (
              <label className="run-saw-role">
                <span>{t("efficiency.sawRole")}</span>
                <select className="efficiency-folder-select" value={role} onChange={event =>
                  setRequest({ detail, role: event.target.value, injectedOnly, previous: null, limit: RUN_TURN_PAGE_DEFAULT })}>
                  {Array.from(roles, item => <option key={item} value={item}>{item}</option>)}
                </select>
              </label>
            ) : null}
            <ToggleButton variant="neutralWeak" size="xsmall" pressed={injectedOnly} onPressedChange={pressed =>
              setRequest({ detail, role, injectedOnly: pressed, previous: null, limit: RUN_TURN_PAGE_DEFAULT })}>
              {t("efficiency.sawOnlyInjected")}
            </ToggleButton>
          </>
        ) : null}
      </div>
      {open ? (
        <>
          {loading && !request.previous ? <p className="efficiency-empty" role="status">{t("efficiency.sawLoading")}</p> : null}
          {error && !request.previous ? (
            <>
              <p className="efficiency-empty">{t("efficiency.sawError")}</p>
              <ReadError error={error} retry={retry} t={t} />
            </>
          ) : null}
          {page ? (
            <>
              <p className="run-saw-summary">
                {t("efficiency.sawSummary", {
                  turns: page.counts.turns,
                  injections: page.counts.injections,
                  tools: page.counts.toolCalls,
                  failed: page.counts.toolFailures,
                })}
              </p>
              {page.counts.refused > 0 && <Badge tone="neutral" variant="weak" size="medium">{t("toolRun.refused")} {page.counts.refused}</Badge>}
              {page.counts.scriptError > 0 && <Badge tone="warning" variant="weak" size="medium">{t("toolRun.scriptError")} {page.counts.scriptError}</Badge>}
              {topSources.length > 0 ? (
                <p className="run-saw-names">{topSources.map(([source, count]) => `${source} ${count}`).join(" · ")}</p>
              ) : null}
              <p className="run-saw-dim run-saw-pad">{t("efficiency.sawSecretsMasked")}</p>
              {page.turns.length === 0 ? (
                <p className="efficiency-empty">{t(injectedOnly ? "efficiency.sawFilterEmpty" : "efficiency.sawEmpty")}</p>
              ) : (
                <ol className="run-saw-turns">
                  {page.turns.map((turn) => <TurnItem key={turn.entryId} turn={turn} runId={runId} role={page.role} t={t} />)}
                </ol>
              )}
              {page.trailing.length > 0 && remaining <= 0 ? (
                <div className="run-saw-group run-saw-trailing">
                  <p className="run-saw-group-label">{t("efficiency.sawTrailing")}</p>
                  <ul className="run-saw-events">
                    {page.trailing.map((event) => <EventRow key={event.entryId} event={event} runId={runId} role={page.role} t={t} />)}
                  </ul>
                </div>
              ) : null}
              <div className="run-saw-actions">
                <span className="run-saw-dim">{t("efficiency.sawShown", { shown: page.turns.length, total: page.total })}</span>
                {remaining > 0 && !error ? (
                  <ActionButton variant="neutralWeak" size="xsmall" disabled={loading} onClick={() =>
                    setRequest({ ...request, previous: page, limit: page.turns.length + RUN_TURN_PAGE_DEFAULT })}>
                    {loading && request.previous ? t("efficiency.sawLoading") : t("efficiency.sawMore", { value: Math.min(remaining, RUN_TURN_PAGE_DEFAULT) })}
                  </ActionButton>
                ) : null}
              </div>
              {error && request.previous ? <ReadError error={error} retry={retry} t={t} /> : null}
              <PreludeSection key={page.role} detail={detail} role={page.role} t={t} />
            </>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
