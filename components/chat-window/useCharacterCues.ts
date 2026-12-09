import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AgentMessage } from "@/lib/types";
import { resolveLiveAccountFace } from "@/hooks/useAccountFaces";
import type { AgentCompletionResult } from "@/hooks/useAgentSession";
import { captureCueAnchor, cueForOutcome, resolveCueAnchor, type CueAnchorCapture, type CueAnchorIntent, type CuePresentation, type CueTag } from "@/lib/completion-audio";

/** 큐를 부른 순간 — 어느 세션의 몇 번째 턴이었나. 소리·표시 직전에 아직 그대로인지 본다. */
interface CueTrigger {
  sessionId: string;
  turn: number;
}

/** 대화에 박힌 캐릭터 알림 하나. 메신저 이모티콘처럼 그 턴 뒤에 남는다. */
interface AnchoredCue {
  id: number;
  anchorEntryId: string;
  sticker: string | null;
  text: string | null;
  tag: CueTag;
}

/**
 * 화면에 뜬 큐. 붙을 메시지가 아직 기록 id를 받지 못했으면 `anchorEntryId`가 null이고,
 * 그동안은 트리거 순간의 라이브 위치(`liveIndex`)에 뜬다. 그 메시지가 기록된 것을 확인한
 * 뒤에야(`intent`) id로 확정해 저장한다 — 직전 턴이나 다음 턴 끝에 잘못 박히지 않도록.
 */
export interface LiveCue extends Omit<AnchoredCue, "anchorEntryId"> {
  anchorEntryId: string | null;
  sessionId: string;
  liveIndex?: number;
  intent?: CueAnchorIntent;
}

const CUE_STORE_LIMIT = 200;
function cueStoreKey(sessionId: string): string {
  return `omp-cues:${sessionId}`;
}
function readStoredCues(sessionId: string | undefined): LiveCue[] {
  if (!sessionId || typeof window === "undefined") return [];
  try {
    const raw = JSON.parse(window.localStorage.getItem(cueStoreKey(sessionId)) ?? "[]");
    if (!Array.isArray(raw)) return [];
    // 스티커가 PNG에서 WebP로 바뀌기 전에 저장된 경로는 새 파일로 옮겨 붙인다.
    return raw
      .filter((c) => c && typeof c.anchorEntryId === "string")
      .map((c) => ({
        ...(typeof c.sticker === "string" ? { ...c, sticker: c.sticker.replace(/^(\/stickers\/.+)\.png$/, "$1.webp") } : c),
        sessionId,
      }));
  } catch {
    return [];
  }
}
/** 자리가 확정된 이 세션의 큐만 남긴다. 기다리는 큐는 새로고침하면 사라지는 편이 틀린 자리보다 낫다. */
function writeStoredCues(sessionId: string, cues: readonly LiveCue[]): void {
  const stored: AnchoredCue[] = [];
  for (const cue of cues) {
    if (cue.sessionId !== sessionId || cue.anchorEntryId === null) continue;
    stored.push({ id: cue.id, anchorEntryId: cue.anchorEntryId, sticker: cue.sticker, text: cue.text, tag: cue.tag });
  }
  try {
    window.localStorage.setItem(cueStoreKey(sessionId), JSON.stringify(stored.slice(-CUE_STORE_LIMIT)));
  } catch {
    // 저장 공간이 없으면 이 탭에서만 보인다.
  }
}

interface CueTriggerOptions {
  playCueSound: (alias?: string | null, tag?: CueTag | null, isCurrent?: () => boolean) => Promise<CuePresentation>;
  preloadCueSound?: (alias: string | null | undefined) => Promise<void>;
  onAgentEnd?: (completion: AgentCompletionResult) => void;
}

/** Character cues: the turn they belong to, the sound, and the sticker that stays after the turn. */
export function useCueTriggers({ playCueSound, preloadCueSound, onAgentEnd }: CueTriggerOptions) {
  // Wrap onAgentEnd to play the completion sound. This is more reliable than
  // wrapping handleAgentEventRef because useAgentSession overwrites that ref
  // on every render (it syncs the latest callback), which would blow away an
  // externally-installed wrapper after the first re-render.
  const playCueSoundRef = useRef(playCueSound);
  useLayoutEffect(() => { playCueSoundRef.current = playCueSound; });
  const preloadCueSoundRef = useRef(preloadCueSound);
  useLayoutEffect(() => { preloadCueSoundRef.current = preloadCueSound; });

  // 캐릭터 큐가 화면에 내는 것 — 스티커와 그 대사. 메신저 이모티콘처럼 그 턴의 메시지 뒤에
  // 박혀 남는다. 지우지 않고 쌓으며, 자리가 확정된 큐는 새로고침해도 세션별로 다시 붙는다.
  const [cues, setCues] = useState<LiveCue[]>([]);
  const cuesRef = useRef(cues);
  useLayoutEffect(() => { cuesRef.current = cues; });
  const cueIdRef = useRef(0);
  // 트리거 순간 화면의 메시지·기록 id와 세션. useAgentSession보다 먼저 선언돼야 하므로 아래에서 채운다.
  const cueMessagesRef = useRef<readonly AgentMessage[]>([]);
  const cueEntryIdsRef = useRef<readonly string[]>([]);
  const agentSessionIdRef = useRef<{ readonly current: string | null } | null>(null);
  // 턴 번호. 실행이 시작될 때와 끝날 때 오른다 — 끝난 턴의 늦은 큐와 다음 턴의 큐를 가른다.
  const cueTurnRef = useRef(0);
  // 착수(`working`)는 한 턴에 한 번이고, 같은 턴에 사용자를 부르는 알림이 먼저 났으면 생략한다.
  const workingCueTurnRef = useRef(-1);
  const priorityCueTurnRef = useRef(-1);

  const currentCueTrigger = useCallback((): CueTrigger | null => {
    const sessionId = agentSessionIdRef.current?.current;
    return sessionId ? { sessionId, turn: cueTurnRef.current } : null;
  }, []);
  const isCueTriggerCurrent = useCallback(
    (trigger: CueTrigger) => agentSessionIdRef.current?.current === trigger.sessionId && cueTurnRef.current === trigger.turn,
    [],
  );

  const showCue = useCallback((presentation: CuePresentation, tag: CueTag, trigger: CueTrigger, capture: CueAnchorCapture) => {
    if (!presentation.sticker && !presentation.text) return;
    cueIdRef.current = Math.max(cueIdRef.current + 1, Date.now());
    const base = { id: cueIdRef.current, sticker: presentation.sticker, text: presentation.text, tag, sessionId: trigger.sessionId };
    const cue: LiveCue = capture.kind === "entry"
      ? { ...base, anchorEntryId: capture.entryId }
      : { ...base, anchorEntryId: null, liveIndex: capture.liveIndex, intent: capture.intent };
    setCues((current) => {
      const next = [...current, cue];
      if (cue.anchorEntryId !== null) writeStoredCues(trigger.sessionId, next);
      return next;
    });
  }, []);

  // 음소거는 재생만 막는다. 소리를 끈 사용자야말로 화면에서 읽어야 하므로 큐 자체는 낸다.
  // `tag`가 null이면 무슨 일인지 단정하지 못한 중립음이라 화면에 띄울 것도 없다.
  const playCue = useCallback((alias: string | null, tag: CueTag | null, trigger: CueTrigger, capture: CueAnchorCapture | null) => {
    // 착수 큐는 같은 턴에 사용자를 부르는 알림이 이미 났으면 낡은 것이다. 캐릭터를 늦게 알아낸
    // 착수 큐가 재생 중인 승인·선택 음성을 끊거나 그 뒤에 「시작」을 붙이지 않도록, 소리를 내기
    // 전과 재개·디코딩 뒤 모두 같은 검사를 한다.
    const isCurrent = () => isCueTriggerCurrent(trigger)
      && !(tag === "working" && priorityCueTurnRef.current === trigger.turn);
    if (!isCurrent()) return;
    void playCueSoundRef.current(alias, tag, isCurrent)
      .then((presentation) => {
        if (tag === null || capture === null || !isCurrent()) return;
        showCue(presentation, tag, trigger, capture);
      })
      .catch(() => {});
  }, [isCueTriggerCurrent, showCue]);

  /**
   * 큐를 낼 캐릭터. 메시지가 기록한 계정이 없으면(스트리밍 중 착수·대화상자) 런타임에 지금 계정을
   * 묻는다 — 계정이 회전한 턴에서 직전 턴의 pin 으로 얼굴을 고르지 않게.
   */
  const resolveCueAlias = useCallback(async (sessionId: string, provider: string | undefined, credentialId: number | undefined, model: string | undefined): Promise<string | null> => {
    const alias = (await resolveLiveAccountFace(sessionId, provider, credentialId, model))?.alias ?? null;
    if (alias) void preloadCueSoundRef.current?.(alias);
    return alias;
  }, []);

  /** 지금 화면의 마지막 메시지 뒤를 자리로 잡고, 캐릭터를 정한 뒤 큐를 낸다. */
  const requestCue = useCallback((tag: CueTag | null, trigger: CueTrigger, provider: string | undefined, credentialId: number | undefined, model?: string) => {
    const capture = captureCueAnchor(cueMessagesRef.current, cueEntryIdsRef.current);
    void resolveCueAlias(trigger.sessionId, provider, credentialId, model).then((alias) => {
      playCue(alias, tag, trigger, capture);
    });
  }, [playCue, resolveCueAlias]);

  // 턴 종료는 이벤트 처리 중에 불려 화면이 아직 마지막 메시지를 받기 전일 수 있다. 여기서는
  // 트리거만 잡아 두고, 다음 커밋에서 그 메시지까지 본 뒤 자리를 정한다.
  const [completionTick, setCompletionTick] = useState(0);
  const pendingCompletionsRef = useRef<{ completion: AgentCompletionResult; trigger: CueTrigger | null }[]>([]);
  const wrappedOnAgentEnd = useCallback((completion: AgentCompletionResult) => {
    // 턴이 끝났다. 이 턴에서 아직 디코딩 중인 착수·승인 큐는 이제 낡은 것이다.
    cueTurnRef.current += 1;
    // 중단(`aborted`)은 사용자가 방금 자기 손으로 멈춘 것이라 되돌려줄 정보가 없다 — 알리지 않는다.
    if (cueForOutcome(completion.outcome) !== null) {
      const sessionId = completion.sessionId;
      pendingCompletionsRef.current.push({ completion, trigger: sessionId ? { sessionId, turn: cueTurnRef.current } : null });
      setCompletionTick((tick) => tick + 1);
    }
    onAgentEnd?.(completion);
  }, [onAgentEnd]);
  useEffect(() => {
    for (const { completion, trigger } of pendingCompletionsRef.current.splice(0)) {
      const outcomeCue = cueForOutcome(completion.outcome);
      const tag = outcomeCue === "neutral" ? null : outcomeCue;
      if (trigger) requestCue(tag, trigger, completion.provider, completion.credentialId, completion.model);
      else void playCueSoundRef.current(null, tag).catch(() => {});
    }
  }, [completionTick, requestCue]);

  return {
    cues, setCues, cuesRef, cueMessagesRef, cueEntryIdsRef, agentSessionIdRef, cueTurnRef,
    workingCueTurnRef, priorityCueTurnRef, preloadCueSoundRef, currentCueTrigger, requestCue, wrappedOnAgentEnd,
  };
}

interface CueAnchorOptions {
  sessionId: string | undefined;
  messages: readonly AgentMessage[];
  entryIds: string[];
  sessionIdRef: { readonly current: string | null };
  autoFollowPaused: boolean;
  agentRunning: boolean;
}

/** Follows the session's transcript: pins waiting cues to their recorded entry and reloads stored ones. Returns whether new cues may pull the view. */
export function useCueAnchors(
  { setCues, cuesRef, cueMessagesRef, cueEntryIdsRef, agentSessionIdRef, cueTurnRef }: ReturnType<typeof useCueTriggers>,
  { sessionId, messages, entryIds, sessionIdRef, autoFollowPaused, agentRunning }: CueAnchorOptions,
) {
  useLayoutEffect(() => {
    cueMessagesRef.current = messages;
    cueEntryIdsRef.current = entryIds;
    agentSessionIdRef.current = sessionIdRef;
  });
  const cueFollowRef = useRef(!autoFollowPaused);
  useLayoutEffect(() => { cueFollowRef.current = !autoFollowPaused; });
  // 실행이 새로 시작되면 새 턴이다.
  const cueRunningRef = useRef(false);
  useEffect(() => {
    if (agentRunning && !cueRunningRef.current) cueTurnRef.current += 1;
    cueRunningRef.current = agentRunning;
  }, [agentRunning, cueTurnRef]);
  // 세션을 바꾸면 이 창은 내려간다(AppShell이 key로 새로 띄운다). 소리는 앱 전체가 함께 쓰므로,
  // 내려간 창에서 아직 디코딩 중인 큐가 다른 세션 화면 위로 늦게 말하지 않게 트리거를 낡게 만든다.
  useEffect(() => () => {
    cueTurnRef.current += 1;
  }, [cueTurnRef]);
  // 세션이 바뀌면 그 세션에 박혀 있던 스티커를 다시 불러온다. 다음 턴이 시작돼도 지우지 않는다.
  // 새 대화의 첫 턴처럼 세션이 화면에 알려지기 전에 뜬 큐는 자리를 기다리는 채로 이어 둔다.
  useEffect(() => {
    setCues((current) => [
      ...readStoredCues(sessionId),
      ...current.filter((cue) => cue.anchorEntryId === null && cue.sessionId === sessionId),
    ]);
  }, [sessionId, setCues]);
  // 기다리는 큐의 메시지가 기록된 것을 확인하면 그 id로 확정해 저장한다. 기준 항목이 사라졌으면
  // (브랜치 이동·압축) 붙일 근거가 없으니 버린다.
  useEffect(() => {
    const sessionId = sessionIdRef.current;
    if (!sessionId || !cuesRef.current.some((cue) => cue.anchorEntryId === null && cue.sessionId === sessionId)) return;
    setCues((current) => {
      let changed = false;
      const next: LiveCue[] = [];
      for (const cue of current) {
        if (cue.anchorEntryId !== null || !cue.intent || cue.sessionId !== sessionId) {
          next.push(cue);
          continue;
        }
        const resolved = resolveCueAnchor(cue.intent, messages, entryIds);
        if (resolved === null) {
          next.push(cue);
          continue;
        }
        changed = true;
        if (resolved.kind === "drop") continue;
        // 한 메시지 뒤의 착수 큐는 하나다 — 실행 중 새로고침으로 다시 붙은 턴이 두 번 「시작」하지 않게.
        const duplicateWorking = cue.tag === "working"
          && [...current, ...next].some((other) => other.tag === "working" && other.anchorEntryId === resolved.entryId);
        if (duplicateWorking) continue;
        next.push({ id: cue.id, anchorEntryId: resolved.entryId, sticker: cue.sticker, text: cue.text, tag: cue.tag, sessionId: cue.sessionId });
      }
      if (!changed) return current;
      writeStoredCues(sessionId, next);
      return next;
    });
  }, [messages, entryIds, sessionIdRef, cuesRef, setCues]);
  return cueFollowRef;
}
