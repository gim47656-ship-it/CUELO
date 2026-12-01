// Shared result contract for the core-bump tools (survey, autoport, verify, pins).
// Each tool ends with a STATE line and a NEXT line so the caller runs the next step instead of re-deriving it,
// and a --json report carries the same `state`/`next` plus `inputs` fingerprints that decide STALE.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

/**
 * READY: preconditions met; run `next.command`.
 * PASS: this step is verified; `next.command` is the following step, or null at the end.
 * RETRY: a re-runnable failure; `next.command` reruns only the failed part.
 * MANUAL: a model must judge `next.manual` (nothing else is left for this step).
 * BLOCKED: a precondition is missing; `next.reason` names it and no command is offered that would fail the same way.
 * STALE: an input this result consumed changed; `next.command` regenerates it.
 */
export type BumpState = "READY" | "PASS" | "RETRY" | "MANUAL" | "BLOCKED" | "STALE";
export type ManualItem = { index: number; file: string; reason: string };
export type Next = { reason: string; command: string[] | null; manual?: ManualItem[] };

export function shellLine(argv: readonly string[]): string {
	return argv.map(arg => /^[\w./,+:=@-]+$/.test(arg) ? arg : "'" + arg.replaceAll("'", "'\\''") + "'").join(" ");
}

export function printState(state: BumpState, next: Next, log: (line: string) => void = console.log) {
	log(`STATE ${state}: ${next.reason}`);
	if (next.command?.length) log(`NEXT ${shellLine(next.command)}`);
	else if (next.manual?.length) log(`NEXT manual ${next.manual.length}: ${next.manual.map(item => `#${item.index} ${item.file} (${item.reason})`).join("; ")}`);
	else log("NEXT none");
}

/** Content fingerprint (16 hex digits) of one input file, e.g. the patch a survey read. Throws if it cannot be read. */
export function fingerprint(file: string): string {
	return createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 16);
}
