import { useLayoutEffect, useMemo } from "react";
import type { StudioAction, StudioCompletion } from "@/native/studio/bridge";
import type { useI18n } from "@/hooks/useI18n";
import { getDraft } from "@/lib/draft-store";
import { buildAtInsertText, type FileIndexEntry } from "@/lib/file-fuzzy";
import { requestWithModeLabels } from "@/lib/request-preview";
import { findSavedPromptToken, type SavedPromptToken } from "@/lib/saved-prompts";
import { loadPrompts, loadSkillDormancy, matchingPrompts, promptBody, promptVariables, recentUserInputs, savePrompt } from "../chat-input/completion-data";
import { FileLookup } from "../chat-input/file-suggestions";
import { buildSlashCommandLayout, filterSlashCommands, getSlashDescription, isDormantSkillCommand, SLASH_SOURCE_GROUP_LABEL_KEYS } from "../chat-input/slash-commands";
import { editDraft, type StudioComposer } from "./composer";
import type { Agent } from "./session";

type Request = Extract<StudioAction, { type: "complete" }>;
type Pick = Extract<StudioAction, { type: "pick" }>;
type Translate = ReturnType<typeof useI18n>["t"];
type Items = StudioCompletion["items"];
type Prompt = { value: string; token: SavedPromptToken; ticket: string };

function fileItems(matches: FileIndexEntry[], quoted: boolean): Items {
  return matches.map(({ path, isDir }) => {
    const { text, cursorOffset } = buildAtInsertText(path, isDir, quoted);
    return { label: isDir ? `${path}/` : path, insert: text, cursor: cursorOffset };
  });
}

// Rune owns token detection, selection, edits and keyboard routing. The provider
// retains a single request per pane; even a replayed ticket cannot revive a
// superseded fetch, a different cwd, or a prior renderer after reconnect.
class Providers {
  private generation = 0;
  private prompt?: Prompt;
  private saving?: Prompt;
  private slash?: ReturnType<Agent["loadSlashCommands"]>;
  private skills?: ReturnType<typeof loadSkillDormancy>;
  private prompts?: ReturnType<typeof loadPrompts>;
  private files?: FileLookup;
  private fileQuery?: { ticket: string; cancel: () => void };
  reply?: StudioCompletion;
  menu?: Prompt;
  notice?: string;

  constructor(private input: StudioComposer, private key: string | null, private cwd: string | null,
    private refresh: () => void, private t: Translate) {}

  private value() {
    if (!this.key || this.input.key !== this.key) return;
    return getDraft(this.key)?.value ?? "";
  }

  invalidate() {
    this.generation++;
    this.reply = undefined;
    this.prompt = undefined;
    this.saving = undefined;
    this.menu = undefined;
    this.notice = undefined;
    this.fileQuery?.cancel();
    this.fileQuery = undefined;
  }

  dispose() {
    this.invalidate();
    this.files?.cancelLoading();
  }

  dismissFiles(ticket: string) {
    if (this.fileQuery?.ticket === ticket) this.dispose();
  }

  edited(text: string) {
    const refresh = !!(this.notice || this.menu);
    this.invalidate();
    if (this.slash && !/^\s*\/[^\s/]*$/.test(text)) this.slash = this.skills = undefined;
    if (this.prompts && !text.includes("//")) this.prompts = undefined;
    if (refresh) this.refresh();
  }

  complete(action: Request, state: Agent, title?: string | null) {
    this.invalidate();
    const value = this.value();
    if (value === undefined || action.end > value.length) return;
    const generation = this.generation;
    const { kind, query, quoted, ticket, start, end } = action;
    const current = () => this.generation === generation && this.value() === value;
    const publish = (items: Items, notice?: string, retry?: boolean) => {
      if (!current()) return;
      this.reply = { ticket, items, notice, retry };
      this.refresh();
    };
    const t = this.t;
    switch (kind) {
      case "history": {
        if (value.trim()) return;
        publish(recentUserInputs(state.messages).map(insert => ({
          label: requestWithModeLabels(insert).replace(/\s+/g, " ").slice(0, 140).replace(/[\uD800-\uDBFF]$/, ""),
          insert,
        })));
        return;
      }
      case "slash": {
        if (value.trimStart() !== `/${query}`) return;
        const busy = state.agentRunning || state.bashRunning;
        const match = (commands: Agent["slashCommands"]) => filterSlashCommands(query.toLowerCase(), busy, commands, t);
        const display = (matches: ReturnType<typeof match>, skills: Record<string, boolean>, status: "loading" | "ready" | "failed") => {
          if (!current() || (status === "loading" && !matches.length)) return;
          const layout = buildSlashCommandLayout(matches, skills);
          publish(layout.commands.map(item => ({ label: `/${item.name}`, insert: `/${item.name} `,
            hint: [t(SLASH_SOURCE_GROUP_LABEL_KEYS[item.source]), isDormantSkillCommand(item, skills) && t("chat.dormant"),
              getSlashDescription(item, t)].filter(Boolean).join(" · ") })),
          status === "failed" ? t("chat.commandsFailed") : status === "loading" ? t("chat.loadingCommands")
            : matches.length ? undefined : t("chat.noCommands"), status === "failed");
        };
        display(match(state.slashCommands), {}, "loading");
        this.slash ??= state.loadSlashCommands();
        // A slow skill scan should only delay its annotations, not the SDK commands.
        void this.slash.then(commands => {
          if (!current()) return;
          const matches = match(commands);
          display(matches, {}, "ready");
          if (!this.cwd || !matches.some(item => item.source === "skill")) return;
          this.skills ??= loadSkillDormancy(this.cwd).catch(() => ({}));
          void this.skills.then(skills => {
            if (Object.keys(skills).length) display(matches, skills, "ready");
          });
        }, () => {
          if (!current()) return;
          this.slash = undefined;
          display(match([]), {}, "failed");
        });
        return;
      }
      case "file": {
        const cwd = this.cwd;
        if (!cwd) { publish([], t("chat.noMatchingFiles")); return; }
        this.files ??= new FileLookup(cwd);
        const cancel = this.files.query(query, ({ matches, hint, error }) => {
          // With no local hits keep the picker pending. A completed empty
          // list would let Enter submit the draft before ranking finishes.
          if (!matches.length && hint === "searching") return;
          if (error) return publish(fileItems(matches, quoted), t(error), true);
          const notice = hint === "searching" ? t("chat.searching") : hint === "truncated"
            ? t("chat.indexTruncated").trim() : !matches.length ? t("chat.noMatchingFiles") : undefined;
          publish(fileItems(matches, quoted), notice);
        });
        this.fileQuery = { ticket, cancel };
        return;
      }
      case "prompt": {
        const token = findSavedPromptToken(value, start + 2 + query.length);
        if (!token || token.start !== start || token.end !== end || token.query !== query) return;
        const prompts = this.prompts ??= loadPrompts();
        void prompts.then(rows => {
          if (!current()) return;
          const vars = promptVariables(this.cwd, title);
          const items: Items = matchingPrompts(rows, query).map(row => ({ label: row.title,
            hint: row.body.replace(/\s+/g, " ").slice(0, 120), insert: promptBody(row, vars) }));
          const empty = !items.length;
          if ((value.slice(0, start) + value.slice(end)).trim()) items.push({ label: t("savedPrompts.save"), insert: "", command: "save" });
          if (rows.length) items.push({ label: t("savedPrompts.title"), hint: t("savedPrompts.delete"), insert: "", command: "manage" });
          this.prompt = { ticket, value, token };
          publish(items, t(!empty ? "savedPrompts.hint" : rows.length ? "chat.searchNoResults" : "savedPrompts.empty"));
        }, () => {
          if (this.prompts === prompts) this.prompts = undefined;
          publish([], t("savedPrompts.loadFailed"), true);
        });
      }
    }
  }

  pick({ command, ticket }: Pick) {
    const prompt = this.prompt;
    if (!prompt || prompt.ticket !== ticket || this.value() !== prompt.value || !this.reply?.items.some(item => item.command === command)) return;
    this.prompt = undefined;
    this.reply = undefined;
    this.prompts = undefined;
    if (command === "manage") {
      this.menu = prompt;
      this.refresh();
      return;
    }
    this.saving = prompt;
    const { value, token } = prompt;
    const outside = value.slice(0, token.start) + value.slice(token.end);
    void savePrompt(outside).then(() => this.replace(prompt, outside, token.start, true), () => {
      if (this.saving !== prompt) return;
      this.saving = undefined;
      this.notice = this.t("savedPrompts.error", { error: this.t("i18n.failed") });
      this.refresh();
    });
  }

  replace = (prompt: Prompt, next: string, cursor: number, saved = false) => {
    if (!this.key || (this.menu !== prompt && this.saving !== prompt) || this.value() !== prompt.value) return;
    editDraft(this.key, next);
    this.input.syncEditor(cursor);
    this.invalidate();
    if (saved) this.notice = this.t("savedPrompts.saved");
    this.refresh();
  };

  close = () => { this.invalidate(); this.refresh(); };
}

export function useStudioCompletion(input: StudioComposer, key: string | null, cwd: string | null, refresh: () => void, t: Translate) {
  const session = useMemo(() => new Providers(input, key, cwd, refresh, t), [input, key, cwd, refresh, t]);
  useLayoutEffect(() => () => session.dispose(), [session]);
  return session;
}
