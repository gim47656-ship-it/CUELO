import type { AgentMessage } from "@/lib/types";
import { isHarnessResumeNotice } from "@/lib/harness-notices";
import { fillPromptTemplate, isSavedPromptList, type SavedPrompt } from "@/lib/saved-prompts";
import { getUserMessageText } from "./attachments";

export function getUserInputText(message: AgentMessage) {
  if (message.role !== "user" || isHarnessResumeNotice(message.content)) return null;
  return getUserMessageText(message).trim() || null;
}

export function recentUserInputs(messages: readonly AgentMessage[]) {
  const seen = new Set<string>();
  for (let i = messages.length - 1; i >= 0 && seen.size < 50; i--) {
    const text = getUserInputText(messages[i]);
    if (text) seen.add(text);
  }
  return [...seen].reverse();
}

export async function loadSkillDormancy(cwd: string, signal?: AbortSignal): Promise<Record<string, boolean>> {
  const res = await fetch(`/api/skills?cwd=${encodeURIComponent(cwd)}&view=dormant`, { signal });
  if (!res.ok) throw new Error(`skills fetch failed: ${res.status}`);
  const { dormant } = await res.json();
  if (!Array.isArray(dormant) || !dormant.every(name => typeof name === "string")) {
    throw new Error("Invalid dormant skill list");
  }
  return Object.fromEntries(dormant.map(name => [name, true]));
}

async function promptRequest(url: string, options?: RequestInit) {
  const response = await fetch(url, { cache: "no-store", ...options });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

export async function loadPrompts(signal?: AbortSignal): Promise<SavedPrompt[]> {
  const data = await promptRequest("/api/saved-prompts", { signal });
  if (!isSavedPromptList(data?.prompts)) throw new Error("Invalid saved prompts");
  return data.prompts;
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
