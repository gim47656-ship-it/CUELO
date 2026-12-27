import { useMemo, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { StudioTool } from "@/native/studio/bridge";
import type { SessionInfo, SessionTreeNode } from "@/lib/types";
import { MAIN_PRESETS, mainPresetSelection } from "@/lib/hanse-resource-client";
import { rankFrequentModels, readModelPicks } from "@/lib/model-picks";
import { getFileName } from "@/lib/file-paths";
import { normalizeProjectKey } from "@/lib/project-ordering";
import { compressChain, getLabel, selectTopLevelBranches } from "../BranchNavigator";
import { availableModels, rememberPick, selectableRoles, thinkingLabel, thinkingOptions, useActivePreset } from "../chat-input/session-options";
import { type Agent } from "./session";
import { queuedLabel, tools } from "./projection";

interface Options {
  locale: string;
  active: boolean;
  session: SessionInfo | null;
  state: Agent | null;
  blocked: boolean;
  busy: boolean;
  queued: boolean;
  hasProcess: boolean;
  visible: SessionInfo[];
  superMode: boolean;
  recovery?: string;
}

type Target = {
  state: Agent;
  manual: () => void;
  branch: (id: string) => void | Promise<void>;
};
type Select = (target: Target) => Promise<unknown> | void;

function branches(tree: SessionTreeNode[], leaf: string | null) {
  const result = [];
  const pending = [...selectTopLevelBranches(tree)].reverse();
  while (pending.length) {
    const { node, labelEntry, branchPreview } = compressChain(pending.pop()!);
    const label = branchPreview?.text || getLabel(labelEntry);
    result.push({ id: node.entry.id, label: label.slice(0, 72), chosen: node.entry.id === leaf });
    for (let i = node.children.length - 1; i >= 0; i--) pending.push(node.children[i]);
  }
  return result;
}

/** Build display-only rows and the exact actions those rows permit together.
 * The renderer supplies neither a model selector, a file path nor an account.
 * The catalog stays immutable during text deltas so the bridge can retain it. */
export function useStudioCommands({ locale, active, session, state, blocked, busy, queued, hasProcess, visible, superMode, recovery }: Options) {
  const ko = locale === "ko";
  const provider = state?.displayModel?.provider;
  const model = state?.displayModel?.modelId;
  const preset = useActivePreset(session?.id, provider, !!state?.isNew, state?.newSessionAccount);
  const modelList = state?.modelList;
  const names = state?.modelNames;
  const roles = state?.modelRoles;
  const automatic = state?.isAutoModelSelection;
  const level = state?.thinkingLevel ?? "auto";
  const ceiling = state?.thinkingCeiling;
  const selector = `${provider}:${model}`;
  const levels = state?.modelThinkingLevels[selector];
  const map = state?.modelThinkingLevelMaps[selector];
  const effort = thinkingLabel(level, ceiling, map);
  const tree = session && state?.data?.sessionId === session.id ? state.data.tree : undefined;
  const leaf = state?.activeLeafId;
  const fast = state?.fastMode;
  const switchingFast = state?.fastModeBusy;
  const configured = !!state;
  const { t } = useI18n();
  const queue = state?.queuedMessages;
  // An offset alone must never select the next message after a queue update.
  const [snapshot, setSnapshot] = useState({ queue, version: 0 });
  const version = snapshot.version;
  if (snapshot.queue !== queue) setSnapshot({ queue, version: version + 1 });
  const groups = useMemo(() => tree ? branches(tree, leaf ?? null) : [], [tree, leaf]);
  const allowed = useMemo(() => {
    const models = availableModels(modelList, names, provider);
    return preset ? models.filter(item => item.provider === preset.provider) : models;
  }, [modelList, names, provider, preset]);
  const settings = useMemo(() => {
    const choices: StudioTool[] = [];
    const handlers = new Map<string, Select>();
    const add = (tool: StudioTool, select: Select) => {
      if (handlers.has(tool.id)) return;
      choices.push(tool);
      if (!tool.disabled) handlers.set(tool.id, select);
    };
    const disabled = blocked || busy;
    const list = tools(locale, active, queued, hasProcess, blocked, configured && allowed.length > 0);
    if (recovery) list.unshift({ id: `recover:${recovery}`, place: "composer", disabled: blocked,
      label: ko ? "보관한 초안 열기" : "Open saved draft",
      hint: ko ? "현재 초안은 보관하고 이전 초안을 엽니다." : "Save this draft and open the previous one." });
    const projects = new Map<string, string>();
    if (!active || !session) {
      for (const row of visible) {
        const path = row.projectRoot ?? row.cwd;
        if (!path) continue;
        const id = `new-in:${normalizeProjectKey(path)}`;
        if (projects.has(id)) continue;
        projects.set(id, path);
        choices.push({ id, group: "startIn", label: getFileName(path) || path, hint: path });
      }
      if (projects.size) list.push({ id: "startIn", label: ko ? "시작할 곳" : "Start in project", place: "inspector", disabled });
    }
    if (configured) {
      if (allowed.length) {
        list.push({ id: "model", place: "composer", label: ko ? "모델" : "Model", disabled });
        const frequent = rankFrequentModels(readModelPicks(), allowed).map(item => item.option);
        for (const option of [...frequent, ...allowed]) {
          const chosen = option.provider === provider && option.modelId === model;
          add({ id: `model:${JSON.stringify([option.provider, option.modelId])}`, group: "model", chosen,
            label: option.name || option.modelId, hint: `${option.provider}/${option.modelId}` }, ({ state, manual }) => {
            if (chosen && !automatic) return;
            manual();
            rememberPick(option);
            return state.handleModelChange(option.provider, option.modelId);
          });
        }
        for (const role of selectableRoles(roles, preset?.provider ?? null)) {
          if (!role.resolved) continue;
          const resolved = role.resolved;
          add({ id: `role:${role.role}`, group: "model", label: `${role.tag ?? role.role} · ${role.name}`,
            hint: `${resolved.provider}/${resolved.modelId}${resolved.thinkingLevel ? ` · ${resolved.thinkingLevel}` : ""}`,
            chosen: resolved.provider === provider && resolved.modelId === model }, ({ state, manual }) => {
            manual();
            return state.handleRoleModelChange(role.role);
          });
        }
      }
      list.push({ id: "thinking", label: ko ? "추론" : "Reasoning", place: "composer", disabled });
      for (const option of thinkingOptions(levels)) {
        const label = thinkingLabel(option.level, option.ceiling, map);
        add({ id: `thinking:${option.level}:${option.ceiling ?? ""}`, group: "thinking", label,
          chosen: level === option.level && (option.level !== "auto" || (ceiling ?? null) === option.ceiling) },
        ({ state }) => state.handleThinkingLevelChange(option.level, option.ceiling));
      }
      list.push({ id: "presets", label: ko ? "Main 프리셋" : "Main presets", disabled });
      for (const entry of MAIN_PRESETS) {
        add({ id: `preset:${entry.alias}`, label: entry.alias, group: "presets", hint: `${entry.provider}/${entry.model}`,
          chosen: entry === preset }, ({ state, manual }) => {
          manual();
          return state.handleMainPresetChange(mainPresetSelection(entry));
        });
      }
      if (groups.length) {
        list.push({ id: "branches", label: ko ? "분기" : "Branches", disabled });
        for (const entry of groups) {
          add({ id: `branch:${entry.id}`, group: "branches", label: entry.label, hint: entry.id.slice(0, 12), chosen: entry.chosen },
            ({ branch }) => { if (!entry.chosen) return branch(entry.id); });
        }
      }
      list.push({ id: "super", label: ko ? "슈퍼모드" : "Super mode", place: "inspector", chosen: superMode, disabled,
        hint: ko ? "다음 일반 요청 한 번만 무인 진행" : "Unattended for the next regular prompt only" });
      const fastStatus = switchingFast ? (ko ? "변경 중" : "Switching") : !fast ? (ko ? "미확인" : "Unknown")
        : fast.active ? (ko ? "사용 중" : "Active") : fast.enabled ? (ko ? "대기" : "Requested") : (ko ? "꺼짐" : "Off");
      add({ id: "fast", label: `${ko ? "빠른 모드" : "Fast mode"} · ${fastStatus}`, place: "inspector", chosen: !!fast?.enabled, disabled: disabled || !!switchingFast },
        ({ state }) => state.handleFastModeToggle());
      if (queued && queue) {
        add({ id: "recall", group: "queue", label: t("chat.recall"), hint: t("chat.recallTitle"), disabled: blocked },
          ({ state }) => state.handleRecallQueue());
        for (const kind of ["steering", "followUp"] as const) {
          queue[kind].forEach((text, index) => {
            const label = queuedLabel(text);
            add({ id: `remove:${version}:${kind}:${index}`, group: "queue", disabled: blocked,
              label: `${t(kind === "steering" ? "chat.steer" : "chat.followUp")} · ${label.slice(0, 120).replace(/[\ud800-\udfff]$/u, "")}`,
              hint: t("chat.queueRemove") }, ({ state }) => state.handleRemoveQueuedMessage(kind, text));
          });
        }
      }
    }
    const all = list.concat(choices);
    const parents = new Set(choices.flatMap(choice => choice.group ? [choice.group] : []));
    const enabled = new Set(list.filter(tool => !tool.disabled).map(tool => tool.id));
    const commands = new Set(all.filter(tool => !tool.disabled && !parents.has(tool.id)
      && (!tool.group || enabled.has(tool.group))).map(tool => tool.id));
    return { all, commands, handlers, projects };
  }, [active, allowed, automatic, blocked, busy, ceiling, configured, fast, groups, hasProcess, ko, level, levels,
    locale, map, model, preset, provider, queue, queued, recovery, roles, session, superMode, switchingFast, t, version, visible]);
  return { ...settings, effort, preset, model, provider, hasModels: allowed.length > 0,
    branch: groups.find(item => item.chosen)?.label, branchCount: groups.length };
}
