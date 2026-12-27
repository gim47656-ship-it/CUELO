import type { SkillsResponse } from "@/lib/api-types";
import type { AgentMessage } from "@/lib/types";
import { buildEntriesFromFiles, type FileIndexEntry } from "@/lib/file-fuzzy";
import { fillPromptTemplate, type SavedPrompt } from "@/lib/saved-prompts";
import { getUserMessageText } from "./attachments";

export function getUserInputText(message: AgentMessage) {
  return message.role === "user" ? getUserMessageText(message).trim() || null : null;
}

export function recentUserInputs(messages: readonly AgentMessage[]) {
  const seen = new Set<string>();
  for (let i = messages.length - 1; i >= 0 && seen.size < 50; i--) {
    const text = getUserInputText(messages[i]);
    if (text) seen.add(text);
  }
  return [...seen].reverse();
}

export async function loadFileIndex(cwd: string) {
  const res = await fetch(`/api/file-index?cwd=${encodeURIComponent(cwd)}`);
  if (!res.ok) throw new Error(`file index failed: ${res.status}`);
  const data: { files?: string[]; truncated?: boolean } = await res.json();
  return { cwd, entries: buildEntriesFromFiles(data.files ?? []), truncated: !!data.truncated };
}

export async function searchFileIndex(cwd: string, query: string, signal?: AbortSignal) {
  const res = await fetch(`/api/file-index?cwd=${encodeURIComponent(cwd)}&q=${encodeURIComponent(query)}`, { signal });
  if (!res.ok) throw new Error(`file search failed: ${res.status}`);
  const data: { matches?: FileIndexEntry[] } = await res.json();
  return data.matches ?? [];
}

export async function loadSkillDormancy(cwd: string) {
  const res = await fetch(`/api/skills?cwd=${encodeURIComponent(cwd)}`);
  if (!res.ok) throw new Error(`skills fetch failed: ${res.status}`);
  const data: Partial<SkillsResponse> = await res.json();
  const dormancy: Record<string, boolean> = {};
  for (const skill of data.skills ?? []) dormancy[skill.name] = skill.disableModelInvocation;
  return dormancy;
}

async function promptRequest(url: string, options?: RequestInit) {
  const response = await fetch(url, { cache: "no-store", ...options });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

export async function loadPrompts(): Promise<SavedPrompt[]> {
  return (await promptRequest("/api/saved-prompts")).prompts;
}

export function savePrompt(body: string) {
  return promptRequest("/api/saved-prompts", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ body }),
  });
}

export function deletePrompt(id: string) {
  return promptRequest(`/api/saved-prompts/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export function matchingPrompts(prompts: readonly SavedPrompt[], query: string) {
  const needle = query.toLowerCase();
  return prompts.filter(prompt => `${prompt.title}\n${prompt.body}`.toLowerCase().includes(needle));
}

export function promptVariables(cwd?: string | null, sessionTitle?: string | null) {
  const now = new Date();
  const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  return { project_name: cwd?.replace(/[\\/]+$/, "").split(/[\\/]/).pop(), cwd, session_name: sessionTitle, date };
}

export function promptBody(prompt: SavedPrompt, variables: ReturnType<typeof promptVariables>) {
  return fillPromptTemplate(prompt.body, variables);
}
