import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { decideAnswerRoute, parseAnswerRouteConfig, type AnswerRouteConfig, type AnswerRouteInput } from "./lib/answer-route";

const ROUTE_KEY = Symbol.for("cuelo.answerRoute");
let cache: { key: string; config: AnswerRouteConfig } | undefined;

function readConfig(): AnswerRouteConfig {
  const path = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".omp", "agent"), "config.yml");
  try {
    const stat = statSync(path);
    const key = `${path}:${stat.ino}:${stat.mtimeMs}:${stat.size}`;
    if (cache?.key === key) return cache.config;
    const config = parseAnswerRouteConfig(readFileSync(path, "utf8"));
    cache = { key, config };
    return config;
  } catch {
    cache = undefined;
    return {};
  }
}

/** One process slot read by the patched core before each human Main turn. */
export default function answerRoute(_pi: ExtensionAPI): void {
  Reflect.set(globalThis, ROUTE_KEY, (input: AnswerRouteInput) => decideAnswerRoute(input, readConfig()));
}
