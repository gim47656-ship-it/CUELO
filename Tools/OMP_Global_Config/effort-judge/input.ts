// SPDX-License-Identifier: Apache-2.0
// Port of Mixdog v1.5.0 effort_judge/input.rs for v7's calibrated `rp` layout.
import { OPENAI_PERSISTENT_HEADER, quotesHeader, SUPER_MODE_MARKER, superModeTask } from '../agent/extensions/lib/super-mode';

// Allow for the longest generated envelope before applying either request window.
export const REQUEST_OVERHEAD = OPENAI_PERSISTENT_HEADER.length + 2;
export type Turn = { request: string; prev?: string };
export type Step = { request: string; step: number; plan: string; calls: readonly { name: string; args: string; result: string }[]; failed?: true };
export type Input = Turn | Step;

// A code point is at most two UTF-16 units. Bound intermediate allocations,
// even when called with a megabyte-long tool result on the sending thread.
const head = (s: string, n: number) => Array.from(s.slice(0, n * 2)).slice(0, n).join('');
const tail = (s: string, n: number) => Array.from(s.slice(-n * 2)).slice(-n).join('');
function window(s: string) {
  if (s.length <= 3000 || (s.length <= 6000 && Array.from(s).length <= 3000)) return s;
  return `${head(s, 2000)}\n…\n${tail(s, 1000)}`;
}

function excerpts(s: string, width: number) {
  if (s.length <= 3 * width) return s;
  const mid = Math.floor((s.length - width) / 2);
  return `${s.slice(0, width)}\n…\n${s.slice(mid, mid + width)}\n…\n${s.slice(-width)}`;
}

// Locate requests, not difficulty keywords. A terse action ("Fix it.") also
// needs the preceding sentence; otherwise unrelated background can dominate.
const directive = /(?:세요|십시오|하라|해라|줘|해|할 것|부탁(?:합니다|해요)?)[.!…]*$|[?？]$|\b(?:please|could you|can you)\b/iu;
function focusedRequest(task: string) {
  if (task.length <= 300) return task;
  // Quoted or edited envelopes are literal text. Sample long examples without
  // interpreting their boilerplate as instructions or losing the trailing task.
  if (task.startsWith(SUPER_MODE_MARKER) || quotesHeader(task)) return task.length <= 600 ? task : excerpts(task, 80);
  // Pasted Korean paragraphs can meet at a full stop without a space.
  const sentences = task.replace(/```[\s\S]*?(?:```|$)/g, ' [code] ')
    .split(/\n|(?<=[.!?。！？]|세요|십시오|하라|해라|줘)\s+|(?<=[가-힣][.!?。！？])(?=[가-힣])/u);
  const actions = new Set<string>();
  let previous = '';
  let distinct = false;
  for (const part of sentences) {
    const sentence = part.trim();
    if (!sentence) continue;
    if (previous && sentence !== previous) distinct = true;
    if (directive.test(sentence)) {
      if (sentence.length <= 24 && previous && previous.length <= 100) actions.add(previous);
      actions.add(sentence.slice(-240));
    }
    previous = sentence;
  }
  // Leave homogeneous text alone: resampling adds no context.
  if (!actions.size && (!distinct || task.length <= 600)) return task;
  return excerpts(actions.size ? [...actions].join(' ') : task, 80);
}
function clean(s: string) {
  return s.replace(/\r\n?/g, '\n').replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/```+[\s\S]*?(?:```+|$)/g, ' [code] ')
    .replace(/<([A-Za-z][A-Za-z0-9_-]*)(?:[ \t\r\n][^>]*)?>[\s\S]*?<\/\1>/g, ' ')
    .replace(/(?<![a-zA-Z0-9])[0-9a-fA-F]{12,}(?![a-zA-Z0-9])/g, m => m.slice(0, 7))
    .replace(/[ \t]+/g, ' ').replace(/\n[ \t]*\n[\n \t]*/g, '\n').trim();
}
// Provider tool identifiers are small. Callers reject an oversized name in O(1) before packing,
// rather than copying it on the caller thread or changing accepted text.
export const MAX_TOOL_NAME = 1024;
export const packable = (input: Input) =>
  !('step' in input) || input.calls.slice(0, 3).every(call => call.name.length <= MAX_TOOL_NAME);
export type CompactStep = { request: string; result: string };
export function compactStep(input: Step): CompactStep {
  const call = input.calls.at(-1);
  return {
    request: `step ${input.step}\nrequest: ${clean(input.request.slice(0, 600))}`,
    result: call ? `\nresult: ${clean(window(call.result))}` : `\nplan: ${clean(tail(input.plan, 300))}`,
  };
}

export function judgeText(input: Input): string {
  if (!('step' in input)) {
    // Strip only a generated envelope and bound work before splitting text.
    const prefix = input.request.slice(0, 600 + REQUEST_OVERHEAD);
    const task = excerpts(input.request.slice(prefix.length - superModeTask(prefix).length), 4096);
    const request = focusedRequest(task);
    // Don't let a long old reply take over the space saved by focusing.
    const previous = (input.prev ?? '').slice(request === task ? -1000 : -120);
    return `request: ${request.slice(0, 1500).toWellFormed()}\nprevious reply: ${previous.toWellFormed()}`;
  }
  const parts = [`step ${input.step}`, `request: ${clean(head(input.request, 300))}`];
  const plan = clean(tail(input.plan, 300));
  if (plan) parts.push(`plan: ${plan}`);
  for (const call of input.calls.slice(0, 3)) {
    parts.push(`call: ${call.name} ${clean(head(call.args, 160))}`);
    const result = clean(window(window(call.result)));
    parts.push(`result: ${Array.from(result).length <= 500 ? result : `${head(result, 300)} … ${tail(result, 200)}`}`);
  }
  return parts.join('\n');
}
