import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { decideAutoEffort, parseAutoEffortConfig, type AutoEffortConfig, type AutoEffortInput, type MakerEffortRange } from "./lib/auto-effort-policy";

const MAKER_EFFORT = Symbol.for("cuelo.makerEffort");
const POLICY_KEY = Symbol.for("cuelo.autoThinkingPolicy");
let cache: { key: string; config: AutoEffortConfig } | undefined;

function readConfig(): AutoEffortConfig {
  const path = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".omp", "agent"), "config.yml");
  try {
    const stat = statSync(path);
    const key = `${path}:${stat.ino}:${stat.mtimeMs}:${stat.size}`;
    if (cache?.key === key) return cache.config;
    const config = parseAutoEffortConfig(readFileSync(path, "utf8"));
    cache = { key, config };
    return config;
  } catch {
    cache = undefined;
    return parseAutoEffortConfig(undefined);
  }
}

/** Replace one process slot on reload rather than stacking session listeners. */
export default function autoEffort(pi: ExtensionAPI): void {
  Reflect.set(globalThis, POLICY_KEY, (input: AutoEffortInput) => decideAutoEffort(input, readConfig()));
  // Reviving a parked Maker, the core restores only ranges that end at xhigh. Without this a medium-to-high Maker could reach xhigh.
  pi.on("session_start", async (_event, ctx) => {
    if (ctx.agent.kind !== "sub" || ctx.agent.name !== "maker") return;
    const saved = ctx.sessionManager.getEntries().findLast((entry) => entry.type === "custom" && entry.customType === "cuelo-maker-effort");
    const range = saved?.type === "custom" ? saved.data as Partial<MakerEffortRange> | undefined : undefined;
    if (range?.start !== "medium" || range.max !== "high") return;
    // Inside a handler this is the session's own settings object, the one the core reads the range from.
    const { findScopedSettings } = await import("@oh-my-pi/pi-coding-agent/config/settings");
    const settings = findScopedSettings(ctx.cwd);
    if (settings && !Reflect.has(settings, MAKER_EFFORT)) Reflect.set(settings, MAKER_EFFORT, { start: range.start, max: range.max });
  });
}
