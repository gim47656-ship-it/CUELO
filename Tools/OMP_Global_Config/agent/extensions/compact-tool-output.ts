import type { ExtensionAPI, ExtensionContext, ToolResultEvent } from "@oh-my-pi/pi-coding-agent";
import type { BashToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/bash";
import { formatOutputNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta-format";
import { dumpsEnvironment, foldRepeatedLines, HASHLINE_HEADER, hasSensitiveAssignment, maskEnvironment, parseCommand, planCompaction,
  readsFileBody } from "./lib/compact-tool-output";
import { type CoreSpill, MIN_SHORTEN, shortenSource, TURN_BUDGET } from "./lib/output-budget";
import { SECRET_CONTENT, SECRET_EXTENSION, SECRET_NAME } from "./skim";

const MIN_BYTES = 2048;
const MIN_SAVED_CHARS = 2000;
const MAX_UNSPILLED_BYTES = 50 * 1024;
// Measure savings with a recovery URL at least as long as any real one.
const PLACEHOLDER_URL = `local://${"9".repeat(12)}.log`;
const RECOVERY_REFERENCE = /original: local:\/\/\d+\.log|Read local:\/\/\d+\.log for full output\]|\[compact-tool-output: (?:lines \d+-|tool output in this turn passed )/;

// Native remote compaction reads the recorded tool result, not the context hook's outgoing copy, so every
// rewrite happens here once, deterministically, before the result enters the transcript or a prompt cache.
// Shorten a fresh SDK preview that has its own complete spill, or store an unspilled output as a session
// spill first and only then shorten it. Environment dumps are masked, never stored.
// A third path budgets one turn: parallel results that each fit still add up, so once a turn passes TURN_BUDGET its
// later `bash` file dumps and searches keep a head, an outline and a recovery URL (lib/output-budget.ts). A result the
// core already spilled or column-cut is budgeted too: the core's own artifact is its recovery, so nothing is stored.
export default function compactToolOutput(pi: ExtensionAPI): void {
  const spent = new WeakMap<object, number>();
  const fold = async (event: ToolResultEvent, ctx: ExtensionContext) => {
    const details = event.details as BashToolDetails | undefined;
    if (!settled(event, details)) return;
    const block = event.content[0];
    if (event.content.length !== 1 || block?.type !== "text") return;
    const command = event.input.command;
    if (typeof command !== "string" || command.includes(":raw")) return;
    const shape = parseCommand(command);
    const spill = details.meta?.truncation;
    // File bodies are never folded: only the turn budget may shorten them, with the original stored first.
    if (readsFileBody(shape)) return;
    if (spill) {
      if (!spill.artifactId || !/^\d+$/.test(spill.artifactId) || spill.artifactElidedBytes || spill.partialLine || block.text.length < MIN_BYTES) return;
      const url = `local://${spill.artifactId}.log`;
      // Programmatic calls get structured metadata but no SDK footer. Leave those payloads byte-exact.
      if (!block.text.endsWith(`Read ${url} for full output]`) || SECRET_CONTENT.test(block.text)) return;
      const text = foldRepeatedLines(block.text, url);
      return text === undefined ? undefined : { content: [{ ...block, text }] };
    }

    // Environment dumps are masked or passed through; the original is never stored.
    if (dumpsEnvironment(shape)) {
      const text = maskEnvironment(block.text, shape, SECRET_CONTENT);
      return text === undefined ? undefined : { content: [{ ...block, text }] };
    }

    const bytes = Buffer.byteLength(block.text);
    if (bytes < MIN_BYTES || bytes > MAX_UNSPILLED_BYTES || SECRET_CONTENT.test(block.text) || SECRET_CONTENT.test(command) ||
        hasSensitiveAssignment(block.text) || HASHLINE_HEADER.test(block.text) || RECOVERY_REFERENCE.test(block.text)) return;
    // In-memory sessions have no artifacts directory: a spill there would not be a durable recovery path.
    if (!ctx.sessionManager.getArtifactsDir()) return;
    const render = planCompaction(block.text, shape);
    if (!render) return;
    const saved = bytes - Buffer.byteLength(render(PLACEHOLDER_URL));
    if (saved < 1024 && saved * 4 < bytes) return;
    const url = await store(ctx, block.text);
    return url ? { content: [{ ...block, text: render(url) }] } : undefined;
  };

  // Parallel calls settle in any order. Each result claims its characters before the first await, so the order in
  // which results arrive decides what is shown once, and the recorded text never changes afterwards.
  pi.on("turn_start", (_event, ctx) => { spent.set(ctx.sessionManager, 0); });
  pi.on("tool_result", async (event, ctx) => {
    if (event.parentToolCallId !== undefined || ctx.agent?.id === "advisor") return;
    const session = ctx.sessionManager;
    const size = event.content.reduce((sum, block) => sum + (block.type === "text" ? block.text.length : 0), 0);
    const before = spent.get(session) ?? 0;
    spent.set(session, before + size);
    const folded = await fold(event, ctx);
    if (folded) {
      spent.set(session, (spent.get(session) ?? 0) + folded.content[0]!.text.length - size);
      return folded;
    }
    if (size < MIN_SHORTEN || before + size <= TURN_BUDGET) return;
    const shortened = await shorten(event, ctx, TURN_BUDGET - before);
    if (shortened) spent.set(session, (spent.get(session) ?? 0) + shortened.content[0]!.text.length - size);
    return shortened;
  });
}

async function store(ctx: ExtensionContext, text: string): Promise<string | undefined> {
  const id = await ctx.sessionManager.saveArtifact(text).catch(() => undefined);
  return id && /^\d+$/.test(id) ? `local://${id}.log` : undefined;
}

/** Shorten a successful `bash` file dump or search that no longer fits the turn budget; the full text stays in the session spill. */
async function shorten(event: ToolResultEvent, ctx: ExtensionContext, room: number) {
  const details = event.details as BashToolDetails | undefined;
  const block = event.content[0];
  const command = event.input.command;
  if (!finished(event, details) || block?.type !== "text" || event.content.length !== 1 || typeof command !== "string" || command.includes(":raw") ||
      SECRET_CONTENT.test(block.text) || SECRET_CONTENT.test(command) || !ctx.sessionManager.getArtifactsDir()) return;
  const shape = parseCommand(command);
  if (dumpsEnvironment(shape)) return;
  if (block.text.length < MIN_SAVED_CHARS * 2 && shape.tokens.some(token => SECRET_NAME.test(token) || SECRET_EXTENSION.test(token))) return;
  const cut = details.meta?.truncation || details.meta?.limits?.columnTruncated;
  const spill = cut ? coreSpill(details, block.text) : undefined;
  if (cut && !spill) return;
  const text = spill?.text ?? block.text;
  if (RECOVERY_REFERENCE.test(text)) return;
  const plan = shortenSource(text, command, room, spill);
  // Small fragments must save at least half their length, including the recovery reference.
  if (!plan || block.text.length - plan.render(PLACEHOLDER_URL).length < Math.min(MIN_SAVED_CHARS, block.text.length / 2)) return;
  const url = spill?.url ?? await store(ctx, plan.stored);
  return url ? { content: [{ ...block, text: plan.render(url) }] } : undefined;
}

/** The core's complete artifact behind a middle-elided or column-cut result; undefined when it cannot stand in for the original. */
function coreSpill(details: BashToolDetails, text: string): CoreSpill | undefined {
  const { truncation, limits, minimized } = details.meta ?? {};
  const column = limits?.columnTruncated;
  const id = truncation ? truncation.artifactId : column?.artifactId;
  if (!id || !/^\d+$/.test(id) || truncation?.artifactElidedBytes || column?.artifactElidedBytes || truncation?.partialLine || minimized) return;
  const footer = formatOutputNotice(details.meta);
  if (!footer || !text.endsWith(footer)) return;
  const spill: CoreSpill = { text: text.slice(0, -footer.length), url: `local://${id}.log`, columnNotice: column ? formatOutputNotice({ limits: { columnTruncated: column } }) : "" };
  if (!truncation) return spill;
  const { headRange, tailRange, totalLines } = truncation;
  return headRange && tailRange ? { ...spill, middle: { head: headRange.end, tail: tailRange.start, total: totalLines } } : undefined;
}

/** A `bash` call that finished on its own with exit code 0 and whose whole output is in the result. */
function settled(event: ToolResultEvent, details: BashToolDetails | undefined): details is BashToolDetails {
  return finished(event, details) && !details.meta?.limits?.columnTruncated;
}

/** A `bash` call that finished on its own with exit code 0; the core may have cut what the result shows. */
function finished(event: ToolResultEvent, details: BashToolDetails | undefined): details is BashToolDetails {
  return event.toolName === "bash" && !event.isError && details?.exitCode === 0 && !details.timedOut && !details.outputIncomplete && !details.async &&
    !details.service && !details.backgroundJobs && !details.toolCommands && !details.meta?.artifactError;
}
