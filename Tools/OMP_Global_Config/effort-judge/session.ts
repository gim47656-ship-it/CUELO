import { SUPER_MODE_MARKER, superModeTask } from '../agent/extensions/lib/super-mode';
import { REQUEST_OVERHEAD } from './input';
import { createJudge, type Bounds, type Input } from './index';
import type { Effort } from './ladder';

const host = createJudge();
export const { judge, warmup, startStep, hasWeights } = host;

// Input to the local judge is bounded before any transcript joins or argument serialization.
type Block = { type: string; text?: string };
type Content = string | readonly Block[];
export function visibleText(content: Content, limit: number, tail = false): string {
  // The SDK asks for the head of a user request or the tail of the prior reply.
  const text = boundedText(content, limit, tail);
  if (tail || !text.startsWith(SUPER_MODE_MARKER)) return text;
  return superModeTask(boundedText(content, limit + REQUEST_OVERHEAD)).slice(0, limit);
}

function boundedText(content: Content, limit: number, tail = false): string {
  if (typeof content === 'string') return tail ? content.slice(-limit) : content.slice(0, limit);
  let text = '';
  for (let i = tail ? content.length - 1 : 0; i >= 0 && i < content.length && text.length < limit; i += tail ? -1 : 1) {
    const part = content[i];
    if (part?.type !== 'text' || !part.text) continue;
    const remaining = limit - text.length;
    if (tail) text = (part.text.slice(-remaining) + (text ? '\n' + text : '')).slice(-limit);
    else text += ((text ? '\n' : '') + part.text.slice(0, remaining)).slice(0, remaining);
  }
  return text;
}

function argumentPrefix(value: unknown): string {
  let out = '';
  const limit = 640; // at least 160 code points even for supplementary characters or escapes
  const append = (s: string) => { out += s.slice(0, limit - out.length); };
  function visit(node: unknown, depth: number) {
    if (out.length === limit) return;
    if (typeof node === 'string') append(JSON.stringify(node.slice(0, limit - out.length)));
    else if (node === null || typeof node === 'number' || typeof node === 'boolean') append(JSON.stringify(node));
    else if (!node || typeof node !== 'object' || depth === 12) append('null');
    else if (Array.isArray(node)) {
      append('[');
      for (let i = 0; i < node.length && out.length < limit; i++) {
        if (i) append(',');
        visit(node[i], depth + 1);
      }
      append(']');
    } else {
      append('{');
      let first = true;
      for (const key in node) {
        if (!Object.hasOwn(node, key)) continue;
        if (!first) append(',');
        first = false;
        visit(key, depth + 1);
        append(':');
        visit((node as Record<string, unknown>)[key], depth + 1);
        if (out.length === limit) break;
      }
      append('}');
    }
  }
  visit(value, 0);
  return out;
}

type ToolCall = { type: 'toolCall'; id: string; name: string; arguments: unknown };
type ToolResult = { toolCallId: string; toolName: string; content: Content; isError?: boolean };
export function stepInput(request: string, step: number, content: readonly (Block | ToolCall)[], results: readonly ToolResult[], compact = host.compact): Input {
  if (compact) {
    // A batch can contain more than three calls. Prefer the latest failure
    // over a later successful result, without serializing any arguments.
    const result = results.findLast(item => item.isError) ?? results.at(-1);
    if (result) {
      const head = boundedText(result.content, 600);
      const text = head.length < 600 ? head : head.slice(0, 300) + ' … ' + boundedText(result.content, 300, true);
      return { request, step, plan: '', calls: [{ name: result.toolName, args: '', result: result.isError ? `Error: ${text}` : text }] };
    }
  }
  const calls = [];
  for (const block of content) {
    if (block.type !== 'toolCall' || !('id' in block)) continue;
    const result = results.find(item => item.toolCallId === block.id);
    if (!result) continue;
    const front = boundedText(result.content, 4000);
    const tail = front.length === 4000 ? '\n…\n' + boundedText(result.content, 2000, true) : '';
    calls.push({ name: result.toolName, args: argumentPrefix(block.arguments), result: front + tail });
    if (calls.length === 3) break;
  }
  return { request, step, plan: boundedText(content as readonly Block[], 600, true), calls };
}

export type SessionJudge = (input: Input, bounds: Bounds) => Promise<{
  raw: Effort;
  effort: Effort | 'max';
  probabilities: readonly number[];
} | null>;
