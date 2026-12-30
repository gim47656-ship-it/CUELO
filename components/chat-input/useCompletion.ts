import { workbench } from "@/lib/native/workbench";
import React, { useCallback, useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { useI18n } from "@/hooks/useI18n";
import { usePopupPlacement } from "@/hooks/usePopupPlacement";
import { useWorkspaceRead } from "@/hooks/useWorkspaceRead";
import { loadSkillDormancy } from "./completion-data";
import { FileLookup, type FileSuggestions } from "./file-suggestions";
import {
  buildAtInsertText, extractAtQuery,
  type AtQueryMatch, type FileIndexEntry,
} from "@/lib/file-fuzzy";
import type { SlashCommandInfo } from "@/lib/omp-types";
import { findSavedPromptToken, type SavedPromptToken } from "@/lib/saved-prompts";
import type { SavedPromptMenuHandle } from "../SavedPromptMenu";
import { buildSlashCommandLayout, filterSlashCommands, type SlashCommandPaletteItem } from "./slash-commands";

// Full file matches and skill badges can reorder a menu after the user navigates it.
// Until then, follow the best match rather than pinning the first partial result.
function useSuggestionIndex<T>(
  items: readonly T[], query: string | null, draftKey: string | undefined, same: (a: T, b: T) => boolean,
) {
  const [pick, setPick] = useState<{ item: T; query: string | null; draftKey?: string }>();
  const locate = (choice: typeof pick) => choice && choice.query === query && choice.draftKey === draftKey
    ? items.findIndex(item => same(item, choice.item)) : -1;
  const index = locate(pick);
  if (pick && index < 0) setPick(undefined);

  const select = (next: SetStateAction<number>) => setPick(previous => {
    const position = typeof next === "function" ? next(Math.max(0, locate(previous))) : next;
    const item = items[position];
    return item === undefined ? undefined : { item, query, draftKey };
  });
  return [Math.max(0, index), select] as const;
}

/**
 * Slash, @ file, saved-prompt and input-history completion for the composer: what each popup
 * offers, where it opens, and how a pick rewrites the text.
 */
export function useCompletion({
  value, setValue, valueRef, commandValue, draftKey, draftKeyRef, textareaRef, composerAnchorRef,
  cwd, isStreaming, slashCommands, onLoadSlashCommands, inputHistory, atQuery, setAtQuery, historyMenuOpen, setHistoryMenuOpen, t,
}: {
  value: string;
  setValue: Dispatch<SetStateAction<string>>;
  valueRef: RefObject<string>;
  commandValue: string;
  draftKey: string | undefined;
  draftKeyRef: RefObject<string | undefined>;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  composerAnchorRef: RefObject<HTMLDivElement | null>;
  cwd: string | null | undefined;
  isStreaming: boolean;
  slashCommands: SlashCommandInfo[] | undefined;
  onLoadSlashCommands: (() => Promise<SlashCommandInfo[]> | SlashCommandInfo[]) | undefined;
  inputHistory: string[];
  atQuery: AtQueryMatch | null;
  setAtQuery: Dispatch<SetStateAction<AtQueryMatch | null>>;
  historyMenuOpen: boolean;
  setHistoryMenuOpen: Dispatch<SetStateAction<boolean>>;
  t: ReturnType<typeof useI18n>["t"];
}) {
  const [slashMenuOpen, setSlashMenuOpen] = useState(false);
  const [savedPromptMatch, setSavedPromptToken] = useState<{ value: string; draftKey?: string; token: SavedPromptToken } | null>(null);
  const savedPromptToken = savedPromptMatch?.value === value && savedPromptMatch.draftKey === draftKey
    ? savedPromptMatch.token : null;
  const [savedPromptOpen, setSavedPromptOpen] = useState(false);
  const [savedPromptNotice, setSavedPromptNotice] = useState(false);
  const savedPromptMenuRef = useRef<SavedPromptMenuHandle>(null);
  const [atMenuOpen, setAtMenuOpen] = useState(false);
  const [historyActiveIndex, setHistoryActiveIndex] = useState(0);
  const [fileAttempt, setFileAttempt] = useState(0);
  const historyMenuRef = useRef<HTMLDivElement>(null);
  const slashItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const atItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const historyItemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const slashQuery = commandValue.startsWith("/") && !commandValue.startsWith("//") && !/\s/.test(commandValue.slice(1))
    ? commandValue.slice(1).toLowerCase()
    : null;

  const readCommands = React.useMemo(() => onLoadSlashCommands ? async () => onLoadSlashCommands() : null, [onLoadSlashCommands]);
  const discovery = useWorkspaceRead(readCommands, slashMenuOpen && slashQuery !== null, draftKey);
  const retryCommands = discovery.error ? () => {
    textareaRef.current?.focus({ preventScroll: true });
    discovery.retry();
  } : undefined;
  const available = discovery.error ? undefined : slashCommands ?? discovery.data ?? undefined;
  const filteredSlashCommands = filterSlashCommands(slashQuery, isStreaming, available, t);
  // These are optional badges, not a prerequisite for using commands.
  const readDormancy = React.useMemo(() => cwd ? (signal: AbortSignal) => loadSkillDormancy(cwd, signal) : null, [cwd]);
  const hasSkills = slashMenuOpen && filteredSlashCommands.some(command => command.source === "skill");
  const dormant = useWorkspaceRead(readDormancy, hasSkills, draftKey);
  const skillDormancy = dormant.loading || dormant.error ? {} : dormant.data ?? {};

  const {
    commands: displayedSlashCommands,
    groups: groupedSlashCommands,
  } = buildSlashCommandLayout(filteredSlashCommands, skillDormancy);
  const [slashActiveIndex, setSlashActiveIndex] = useSuggestionIndex(
    displayedSlashCommands, slashQuery, draftKey, (a, b) => a.name === b.name,
  );

  const slashCommandCountLabel = filteredSlashCommands.length === 1
    ? t(slashQuery ? "chat.match" : "chat.command")
    : t(slashQuery ? "chat.matches" : "chat.commands", { count: filteredSlashCommands.length });

  // ── @ file autocomplete ──────────────────────────────────────────────────
  // Recomputed from the text before the caret on every change/caret move.
  // Disabled entirely when there is no cwd (new session without a directory).
  const updateAtQuery = useCallback((text: string, cursor: number | null) => {
    const token = findSavedPromptToken(text, cursor ?? text.length);
    setSavedPromptToken(token ? { value: text, draftKey, token } : null);
    setSavedPromptNotice(false);
    if (!cwd) {
      setAtQuery(null);
      return;
    }
    const pos = cursor ?? text.length;
    setAtQuery(extractAtQuery(text.slice(0, pos)));
  }, [cwd, draftKey, setAtQuery]);

  const files = React.useMemo(() => cwd ? new FileLookup(cwd) : null, [cwd]);
  const query = atMenuOpen ? atQuery?.query : undefined;
  const fileRequest = React.useMemo(() => files && query !== undefined
    ? { files, query, fileAttempt } : null, [files, query, fileAttempt]);
  const [result, setResult] = useState<{ request: NonNullable<typeof fileRequest>; choices: FileSuggestions }>();
  useEffect(() => {
    if (!fileRequest) return;
    return fileRequest.files.query(fileRequest.query, choices => setResult({ request: fileRequest, choices }));
  }, [fileRequest]);
  useEffect(() => {
    if (atMenuOpen) return () => files?.cancelLoading();
  }, [files, atMenuOpen]);
  const fileChoices = result && result.request === fileRequest ? result.choices : undefined;
  const atMatches = fileChoices?.matches ?? [];
  const filePending = !!fileRequest && (!fileChoices || fileChoices.hint === "searching");
  const retryFiles = fileChoices?.error ? () => {
    textareaRef.current?.focus({ preventScroll: true });
    setFileAttempt(n => n + 1);
  } : undefined;

  // Open/reset the menu whenever the @token appears or changes (mirrors the
  // slash menu: Escape closes it, the next keystroke re-opens it).
  const atTokenKey = atQuery === null ? null : `${atQuery.start}:${atQuery.quoted ? 1 : 0}:${atQuery.query}`;
  const [atActiveIndex, setAtActiveIndex] = useSuggestionIndex(
    atMatches, atTokenKey, draftKey, (a, b) => a.path === b.path && a.isDir === b.isDir,
  );
  useEffect(() => {
    setAtMenuOpen(atTokenKey !== null);
  }, [atTokenKey]);

  // The composer is not always near the bottom of the window — a fresh session
  // centres it — so these popups pick their side and height from the space
  // actually left around it instead of always opening upwards at a fixed vh.
  const historyPlacement = usePopupPlacement(composerAnchorRef, historyMenuOpen, { viewportFraction: 0.44, cap: 360 });
  const slashPlacement = usePopupPlacement(composerAnchorRef, slashMenuOpen, { viewportFraction: 0.56, cap: 460 });
  const atPlacement = usePopupPlacement(composerAnchorRef, atMenuOpen, { viewportFraction: 0.48, cap: 400 });
  const savedPromptPlacement = usePopupPlacement(composerAnchorRef, savedPromptOpen, { viewportFraction: 0.48, cap: 400 });
  const savedPromptKey = savedPromptToken ? `${savedPromptToken.start}:${savedPromptToken.end}:${savedPromptToken.query}` : null;
  useEffect(() => { setSavedPromptOpen(savedPromptKey !== null); }, [savedPromptKey]);
  // A selection can unmount the focused button. Restore the caret in the
  // same commit, before the next key can land on the document body.
  const pendingCaret = useRef<{ draftKey?: string; text: string; cursor: number } | null>(null);
  React.useLayoutEffect(() => {
    const pick = pendingCaret.current;
    if (!pick) return;
    pendingCaret.current = null;
    const field = textareaRef.current;
    if (!field || pick.draftKey !== draftKey || field.value !== pick.text) return;
    field.focus({ preventScroll: true });
    field.setSelectionRange(pick.cursor, pick.cursor);
  });
  const insertCompletion = useCallback((next: string, cursor = next.length) => {
    pendingCaret.current = { draftKey, text: next, cursor };
    valueRef.current = next;
    setValue(next);
  }, [draftKey, setValue, valueRef]);

  const replaceSavedPrompt = useCallback((expected: string, next: string, cursor: number, saved = false) => {
    // A slow save must not replace text the user edited while the request ran.
    if (valueRef.current !== expected || draftKeyRef.current !== draftKey) return;
    insertCompletion(next, cursor);
    setSavedPromptToken(null);
    setSavedPromptOpen(false);
    setSavedPromptNotice(saved);
  }, [draftKey, draftKeyRef, insertCompletion, valueRef]);

  const applyAtCompletion = useCallback((entry: FileIndexEntry) => {
    if (!atQuery) return;
    const ta = textareaRef.current;
    const cursor = ta?.selectionStart ?? value.length;
    const before = value.slice(0, atQuery.start);
    let after = value.slice(cursor);
    // Completing inside a quoted token (@"my dir/… with the caret before the
    // closing quote): the replacement carries its own closing quote, so drop
    // the old one right after the caret (mirrors the TUI's applyCompletion).
    if (atQuery.quoted && after.startsWith('"')) {
      after = after.slice(1);
    }
    const insert = buildAtInsertText(entry.path, entry.isDir, atQuery.quoted);
    const newValue = before + insert.text + after;
    const newPos = before.length + insert.cursorOffset;
    insertCompletion(newValue, newPos);
    // setValue alone does not fire onChange — re-derive the token here. Files
    // end with a space (token closes, menu hides); directories end with "/"
    // before the caret (token stays open for drill-down into the directory).
    setAtQuery(extractAtQuery(newValue.slice(0, newPos)));
  }, [atQuery, insertCompletion, setAtQuery, textareaRef, value]);

  useEffect(() => {
    atItemRefs.current.length = atMatches.length;
  }, [atMatches.length]);

  useEffect(() => {
    if (!atMenuOpen) return;
    atItemRefs.current[atActiveIndex]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [atActiveIndex, atMenuOpen]);

  useEffect(() => {
    if (historyActiveIndex >= inputHistory.length) {
      setHistoryActiveIndex(Math.max(0, inputHistory.length - 1));
    }
  }, [inputHistory.length, historyActiveIndex]);

  useEffect(() => {
    historyItemRefs.current.length = inputHistory.length;
  }, [inputHistory.length]);

  useEffect(() => {
    if (!historyMenuOpen) return;
    historyItemRefs.current[historyActiveIndex]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [historyActiveIndex, historyMenuOpen]);

  const applyHistoryInput = useCallback((text: string) => {
    insertCompletion(text);
    setHistoryMenuOpen(false);
    setHistoryActiveIndex(0);
    setAtQuery(null);
  }, [insertCompletion, setAtQuery, setHistoryMenuOpen]);

  const applySlashCommand = useCallback((command: SlashCommandPaletteItem) => {
    insertCompletion(`/${command.name} `);
    setSlashMenuOpen(false);
  }, [insertCompletion]);

  const getNextSlashIndex = useCallback((direction: "up" | "down" | "left" | "right") => {
    const vm = workbench();
    const count = displayedSlashCommands.length;
    const vertical = direction === "up" || direction === "down";
    if (vertical) {
      const address = vm.slash_centres(count);
      const points = new Float64Array(vm.memory.buffer, address, count * 2);
      for (let i = 0; i < count; i++) {
        const rect = slashItemRefs.current[i]?.getBoundingClientRect();
        points[i * 2] = rect ? rect.left + rect.width / 2 : NaN;
        points[i * 2 + 1] = rect ? rect.top + rect.height / 2 : NaN;
      }
    }
    return vm.slash_target(slashActiveIndex, count, direction === "down" || direction === "right", vertical);
  }, [displayedSlashCommands.length, slashActiveIndex]);

  useEffect(() => {
    setSlashMenuOpen(slashQuery !== null);
  }, [slashQuery]);

  useEffect(() => {
    slashItemRefs.current.length = displayedSlashCommands.length;
  }, [displayedSlashCommands.length]);

  useEffect(() => {
    if (!slashMenuOpen) return;
    slashItemRefs.current[slashActiveIndex]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [slashActiveIndex, slashMenuOpen]);

  return {
    slashMenuOpen, setSlashMenuOpen, slashActiveIndex, setSlashActiveIndex, slashQuery, filteredSlashCommands,
    displayedSlashCommands, groupedSlashCommands, slashCommandCountLabel, getNextSlashIndex, applySlashCommand,
    slashItemRefs, skillDormancy, slashPlacement, commandsLoading: discovery.loading, retryCommands,
    savedPromptToken, setSavedPromptToken, savedPromptOpen, setSavedPromptOpen, savedPromptNotice, savedPromptMenuRef,
    savedPromptPlacement, replaceSavedPrompt,
    atQuery, atMenuOpen, setAtMenuOpen, atActiveIndex, setAtActiveIndex, atMatches, fileChoices, filePending, retryFiles,
    atItemRefs, atPlacement, updateAtQuery, applyAtCompletion,
    historyMenuOpen, historyMenuRef, historyActiveIndex, setHistoryActiveIndex, historyItemRefs, historyPlacement, applyHistoryInput,
  };
}

export type Completion = ReturnType<typeof useCompletion>;
