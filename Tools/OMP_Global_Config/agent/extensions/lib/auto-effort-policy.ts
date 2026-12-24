export type AutoEffortFloor = "low" | "medium" | "high" | "xhigh";

export type MakerEffortRange = { start: "medium" | "high"; max: "xhigh" } | { start: "medium"; max: "high" };

export interface AutoEffortInput {
  provider: string;
  modelId: string;
  supportedEfforts: readonly string[];
  request: string;
  added?: string;
  solutionSpace?: string;
  raiseOnly: boolean;
  current?: string;
  child?: boolean;
  makerEffort?: MakerEffortRange;
  agentOrigin?: boolean;
  /** The core judges this route with local v7: any reasoning model with selectable effort. */
  localRoute?: boolean;
}

export interface AutoEffortConfig {
  holdMaxChars: number;
  noticePrefixes: string[];
  tiers: { floor: AutoEffortFloor; models: string[] }[];
  xhighAsMax?: string[];
  capHigh?: string[];
  localJudge?: boolean;
  raiseAt?: number;
  holdPrefixes?: string[];
  escalateMainTools?: number;
  escalateMainErrors?: number;
  escalateChildTools?: number;
  escalateChildErrors?: number;
}

export interface AutoEffortDecision {
  floor?: AutoEffortFloor;
  ceiling?: AutoEffortFloor | "max";
  hold?: boolean;
  localJudge?: true;
  xhighAsMax?: true;
  raiseAt?: number;
  escalateTools?: number;
  escalateErrors?: number;
  holdSource?: "agent" | "prefix" | "notice";
}

const NOTICE_PREFIXES = ["[자동 재개]", "[하네스 통지]"];
const FLOORS: readonly string[] = ["low", "medium", "high", "xhigh"];

/** Read only the flat private autoEffort block; no YAML dependency or core setting. */
export function parseAutoEffortConfig(raw: unknown): AutoEffortConfig {
  const config: AutoEffortConfig = { holdMaxChars: 20, noticePrefixes: [...NOTICE_PREFIXES], tiers: [] };
  if (typeof raw !== "string") return config;
  const lines = raw.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const start = lines.findIndex(line => /^autoEffort:\s*(?:#.*)?$/u.test(line));
  if (start < 0) return config;
  const fields: Record<string, string> = {};
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (!/^\s/u.test(line) && line.trim() !== "" && !line.startsWith("#")) break;
    const match = /^ {2}(localJudge|holdMaxChars|floorMedium|floorHigh|xhighAsMax|capHigh|raiseAt|holdPrefixes|escalateMainTools|escalateMainErrors|escalateChildTools|escalateChildErrors):\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^#"'\r\n]*?))\s*(?:#.*)?$/u.exec(line);
    if (match) fields[match[1]!] = (match[2] ?? match[3] ?? match[4] ?? "").trim();
  }
  if (fields.localJudge === "true") config.localJudge = true;
  const chars = fields.holdMaxChars;
  if (chars !== undefined && /^\d+$/u.test(chars)) {
    const value = Number(chars);
    if (Number.isSafeInteger(value)) config.holdMaxChars = value;
  }
  const raiseAt = Number(fields.raiseAt);
  if (fields.raiseAt && Number.isFinite(raiseAt) && raiseAt > 0 && raiseAt <= 1) config.raiseAt = raiseAt;
  if (fields.holdPrefixes !== undefined) config.holdPrefixes = fields.holdPrefixes.split(",").map(prefix => prefix.trim()).filter(Boolean);
  for (const key of ["escalateMainTools", "escalateMainErrors", "escalateChildTools", "escalateChildErrors"] as const) {
    const value = fields[key];
    if (value !== undefined && /^\d+$/u.test(value) && Number.isSafeInteger(Number(value))) config[key] = Number(value);
  }
  for (const key of ["floorMedium", "floorHigh", "xhighAsMax", "capHigh"] as const) {
    const value = fields[key];
    const models = value && !/^(?:[\[{]|-?\d+(?:\.\d+)?$|true$|false$|null$|~$)/u.test(value)
      ? value.split(",").map(pattern => pattern.trim()).filter(Boolean)
      : [];
    if (models?.length) {
      if (key === "xhighAsMax") config.xhighAsMax = models;
      else if (key === "capHigh") config.capHigh = models;
      else config.tiers.push({ floor: key === "floorMedium" ? "medium" : "high", models });
    }
  }
  return config;
}

// Reuse compiled globs across tool batches, without retaining old profiles indefinitely.
const patterns = new Map<string, RegExp>();
function modelPattern(pattern: string): RegExp {
  const cached = patterns.get(pattern);
  if (cached) return cached;
  const escaped = pattern.split("*").map(part => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join(".*");
  const compiled = new RegExp(`^${escaped}$`, "isu");
  if (patterns.size >= 128) patterns.clear();
  patterns.set(pattern, compiled);
  return compiled;
}

function withinLimit(text: string, limit: number): boolean {
  if (text.length <= limit) return true;
  if (text.length > 2 * limit) return false;
  // Only surrogate pairs can make the code point count smaller than the UTF-16 length.
  for (const _ of text) if (--limit < 0) return false;
  return true;
}

export function isAstra63(provider: string, id: string): boolean {
  return (provider === "openai-codex" || provider === "openai") && id === "gpt-6.3-astra";
}

export function decideAutoEffort(input: AutoEffortInput, config: AutoEffortConfig): AutoEffortDecision {
  const selector = `${input.provider}/${input.modelId}`;
  const matches = (pattern: string) => modelPattern(pattern).test(selector);
  const localJudge = config.localJudge === true && input.localRoute === true;
  const range = input.child ? input.makerEffort : undefined;
  const floor = localJudge ? "low" : range?.start ?? config.tiers.find(tier => tier.models.some(matches))?.floor;
  const astraMain = !input.child && isAstra63(input.provider, input.modelId);
  const webMax = localJudge && !input.child && !astraMain && input.supportedEfforts.includes("max") &&
    Reflect.get(globalThis, Symbol.for("cuelo.webAutoMax"))?.(input.provider, input.modelId) === true;
  // The SDK aliases max to the fourth class on ladders without xhigh.
  const ceiling = astraMain ? "high" : range?.max ?? (localJudge ? webMax && input.supportedEfforts.includes("xhigh") ? "max" : "xhigh"
    : config.capHigh?.some(matches) ? "high" : undefined);
  const xhighAsMax = (webMax && ceiling === "xhigh") || config.xhighAsMax?.some(matches) === true;
  const promoteMax = xhighAsMax && input.supportedEfforts.includes("max") && !input.supportedEfforts.includes("xhigh");
  const fromSolution = input.added === undefined && Boolean(input.solutionSpace?.trim());
  const evidence = (input.added ?? (fromSolution ? input.solutionSpace! : input.request)).trim();
  const ceilingIndex = ceiling === undefined || ceiling === "max" ? FLOORS.length : FLOORS.indexOf(ceiling);
  const floorIndex = floor === undefined ? 0 : Math.min(FLOORS.indexOf(floor), ceilingIndex);
  const onlyOneLevel = (floor !== undefined || ceiling !== undefined) && input.supportedEfforts.filter(level =>
    (FLOORS.includes(level) && FLOORS.indexOf(level) >= floorIndex && FLOORS.indexOf(level) <= ceilingIndex) ||
    (promoteMax && level === "max" && (ceiling === undefined || ceiling === "xhigh"))).length === 1;
  const notice = config.noticePrefixes.some(prefix => evidence.startsWith(prefix));
  const holdSource = input.agentOrigin ? "agent" : !fromSolution && config.holdPrefixes?.some(prefix => evidence.startsWith(prefix)) ? "prefix" :
    notice && (!fromSolution || localJudge) ? "notice" : undefined;
  const hold = holdSource !== undefined || onlyOneLevel || notice ||
    (!localJudge && !fromSolution && withinLimit(evidence, config.holdMaxChars));
  return {
    ...(localJudge ? { localJudge: true } : {}),
    ...(floor === undefined ? {} : { floor }), ...(ceiling === undefined ? {} : { ceiling }),
    ...(hold ? { hold: true } : {}), ...(holdSource === undefined ? {} : { holdSource }),
    ...(xhighAsMax ? { xhighAsMax: true } : {}),
    ...(config.raiseAt === undefined ? {} : { raiseAt: config.raiseAt }),
    ...(input.child
      ? { escalateTools: config.escalateChildTools ?? 100, escalateErrors: config.escalateChildErrors ?? 15 }
      : { escalateTools: config.escalateMainTools ?? 80, escalateErrors: config.escalateMainErrors ?? 4 }),
  };
}
