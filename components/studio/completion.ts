import { useLayoutEffect, useMemo } from "react";
import type { StudioAction, StudioCompletion } from "@/native/studio/bridge";
import type { useI18n } from "@/hooks/useI18n";
import { getDraft } from "@/lib/draft-store";
import { buildAtInsertText, filterFileEntries, type FileIndexEntry } from "@/lib/file-fuzzy";
import { findSavedPromptToken, type SavedPromptToken } from "@/lib/saved-prompts";
import { loadFileIndex, loadPrompts, loadSkillDormancy, matchingPrompts, promptBody, promptVariables, recentUserInputs, savePrompt, searchFileIndex } from "../chat-input/completion-data";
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
  private index?: ReturnType<typeof loadFileIndex>;
  private expires = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private search?: AbortController;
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
    clearTimeout(this.timer);
    this.search?.abort();
    this.search = undefined;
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
    const publish = (items: Items, notice?: string) => {
      if (!current()) return;
      this.reply = { ticket, items, notice };
      this.refresh();
    };
    const t = this.t;
    switch (kind) {
      case "history": {
        if (value.trim()) return;
        publish(recentUserInputs(state.messages).map(insert => ({ label: insert.replace(/\s+/g, " ").slice(0, 140), insert })));
        return;
      }
      case "slash": {
        if (value.trimStart() !== `/${query}`) return;
        const busy = state.agentRunning || state.bashRunning;
        const display = (commands: Agent["slashCommands"], skills: Record<string, boolean>, loading: boolean) => {
          if (!current()) return;
          const matches = filterSlashCommands(query.toLowerCase(), busy, commands, t);
          const layout = buildSlashCommandLayout(matches, skills);
          publish(layout.commands.map(item => ({ label: `/${item.name}`, insert: `/${item.name} `,
            hint: [t(SLASH_SOURCE_GROUP_LABEL_KEYS[item.source]), isDormantSkillCommand(item, skills) && t("chat.dormant"),
              getSlashDescription(item, t)].filter(Boolean).join(" · ") })),
          loading ? t("chat.loadingCommands") : matches.length ? undefined : t("chat.noCommands"));
        };
        // A slow skill scan should only delay its annotations, not the SDK commands.
        display(state.slashCommands, {}, true);
        this.slash ??= state.loadSlashCommands();
        this.skills ??= this.cwd ? loadSkillDormancy(this.cwd).catch(() => ({})) : Promise.resolve({});
        let dormancy: Record<string, boolean> = {};
        let loaded: Agent["slashCommands"] | undefined;
        void this.skills.then(skills => {
          dormancy = skills;
          if (loaded && Object.keys(skills).length) display(loaded, skills, false);
        });
        void this.slash.then(commands => {
          loaded = commands;
          display(commands, dormancy, false);
        }, () => {
          if (!current()) return;
          this.slash = undefined;
          display(state.slashCommands, dormancy, false);
        });
        return;
      }
      case "file": {
        const cwd = this.cwd;
        if (!cwd) { publish([], t("chat.noMatchingFiles")); return; }
        if (!this.index || Date.now() >= this.expires) {
          this.expires = Date.now() + 10_000;
          this.index = loadFileIndex(cwd);
        }
        const index = this.index;
        void index.then(data => {
          if (!current()) return;
          const local = fileItems(filterFileEntries(data.entries, query), quoted);
          const ranked = data.truncated && !!query;
          const fallback = data.truncated ? t("chat.indexTruncated").trim() : local.length ? undefined : t("chat.noMatchingFiles");
          publish(local, ranked ? t("chat.searching") : fallback);
          if (!ranked) return;
          this.timer = setTimeout(() => {
            if (!current()) return;
            this.search = new AbortController();
            void searchFileIndex(cwd, query, this.search.signal).then(rows => {
              if (current()) publish(fileItems(rows, quoted), rows.length ? undefined : t("chat.noMatchingFiles"));
            }, () => publish(local, fallback));
          }, 150);
        }, () => {
          if (this.index === index) this.index = undefined;
          publish([], t("palette.searchFailed"));
        });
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
          publish(items, t(empty ? "savedPrompts.empty" : "savedPrompts.hint"));
        }, () => {
          if (this.prompts === prompts) this.prompts = undefined;
          publish([], t("savedPrompts.error", { error: t("palette.searchFailed") }));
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
  useLayoutEffect(() => () => session.invalidate(), [session]);
  return session;
}
