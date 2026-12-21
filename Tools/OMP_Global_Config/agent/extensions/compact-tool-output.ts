import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { BashToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/bash";
import { dumpsEnvironment, foldRepeatedLines, HASHLINE_HEADER, hasSensitiveAssignment, maskEnvironment, parseCommand, planCompaction,
  readsFileBody } from "./lib/compact-tool-output";
import { SECRET_CONTENT } from "./skim";

const MIN_BYTES = 2048;
const MAX_UNSPILLED_BYTES = 50 * 1024;
// Measure savings with a recovery URL at least as long as any real one.
const PLACEHOLDER_URL = `local://${"9".repeat(12)}.log`;
const RECOVERY_REFERENCE = /original: local:\/\/\d+\.log|Read local:\/\/\d+\.log for full output\]/;

// Native remote compaction reads the recorded tool result, not the context hook's outgoing copy, so every
// rewrite happens here once, deterministically, before the result enters the transcript or a prompt cache.
// Two lossless paths: shorten a fresh SDK preview that has its own complete spill, or store an unspilled
// 2-50KB output as a session spill first and only then shorten it. Environment dumps are masked, never stored.
export default function compactToolOutput(pi: ExtensionAPI): void {
  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName !== "bash" || event.isError || event.parentToolCallId !== undefined || ctx.agent?.id === "advisor") return;
    const details = event.details as BashToolDetails | undefined;
    if (details?.exitCode !== 0 || details.timedOut || details.outputIncomplete || details.async || details.service ||
        details.backgroundJobs || details.toolCommands || details.meta?.artifactError || details.meta?.limits?.columnTruncated) return;
    const block = event.content[0];
    if (event.content.length !== 1 || block?.type !== "text") return;
    const command = event.input.command;
    if (typeof command !== "string" || command.includes(":raw")) return;
    const shape = parseCommand(command);
    // `read`/`cat` file bodies are never touched, on either path.
    if (readsFileBody(shape)) return;
    const spill = details.meta?.truncation;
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
    let id: string | undefined;
    try {
      id = await ctx.sessionManager.saveArtifact(block.text);
    } catch {
      return;
    }
    if (!id || !/^\d+$/.test(id)) return;
    return { content: [{ ...block, text: render(`local://${id}.log`) }] };
  });
}
