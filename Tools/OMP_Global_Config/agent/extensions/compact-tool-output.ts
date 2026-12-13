import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { BashToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/bash";
import { foldRepeatedLines } from "./lib/compact-tool-output";
import { SECRET_CONTENT } from "./skim";

// Native remote compaction reads the recorded tool result, not the context hook's outgoing copy.
// Only shorten a fresh SDK preview with its own complete spill. Never manufacture a recovery URL from output.
export default function compactToolOutput(pi: ExtensionAPI): void {
  pi.on("tool_result", (event, ctx) => {
    if (event.toolName !== "bash" || event.isError || event.parentToolCallId !== undefined || ctx.agent?.id === "advisor") return;
    const details = event.details as BashToolDetails | undefined;
    if (details?.exitCode !== 0 || details.timedOut || details.outputIncomplete || details.async || details.service ||
        details.backgroundJobs || details.toolCommands || details.meta?.artifactError || details.meta?.limits?.columnTruncated) return;
    const spill = details.meta?.truncation;
    if (!spill?.artifactId || !/^\d+$/.test(spill.artifactId) || spill.artifactElidedBytes || spill.partialLine) return;
    const block = event.content[0];
    if (event.content.length !== 1 || block?.type !== "text" || block.text.length < 2048) return;
    const command = event.input.command;
    if (typeof command !== "string" || command.includes(":raw")) return;
    const url = `local://${spill.artifactId}.log`;
    // Programmatic calls get structured metadata but no SDK footer. Leave those payloads byte-exact.
    if (!block.text.endsWith(`Read ${url} for full output]`) || SECRET_CONTENT.test(block.text)) return;
    const text = foldRepeatedLines(block.text, url);
    if (text !== undefined) return { content: [{ ...block, text }] };
  });
}
