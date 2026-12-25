import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentLoop, type AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { CustomToolAdapter } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/wrapper";
import { RegisteredToolAdapter } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import * as zod from "zod";
import crossReview from "../cross-review";
import slopGate from "../slop-gate";
import { finalizeTool } from "../../tools/git-finalizer/index";
import { integrateTool } from "../../tools/git-finalizer/integrate";
import skim from "../skim";
import vmBuild from "../../tools/vm-build/index";
import windowsBuild from "../../tools/windows-build/index";

type Definition = { name: string; parameters: unknown; execute: (...args: never[]) => unknown };

function registered(extension: (pi: never) => void): Definition {
  const tools: Definition[] = [];
  const pi = new Proxy({ zod: { ...zod, z: zod }, registerTool: (tool: Definition) => tools.push(tool) } as Record<PropertyKey, unknown>, {
    get: (target, key) => key in target ? target[key] : () => undefined,
  });
  extension(pi as never);
  return tools[0]!;
}

const parameters = zod.object({}).passthrough();
const api = { zod: { ...zod, z: zod } } as never;
// windows_build registers only on Windows and WSL.
const distro = process.env.WSL_DISTRO_NAME;
process.env.WSL_DISTRO_NAME = "test";
const windowsTool = [await windowsBuild(api)].flat()[0] as unknown as Definition;
if (distro === undefined) delete process.env.WSL_DISTRO_NAME;
else process.env.WSL_DISTRO_NAME = distro;

const changes = ["write", "exec"] as const, all = ["read", "write", "exec"] as const;
const cases = ([
  ["extension", registered(crossReview as never), changes],
  ["extension", registered(slopGate as never), changes],
  ["extension", registered(skim as never), changes],
  ["custom", [await vmBuild(api)].flat()[0] as unknown as Definition, changes],
  ["custom", windowsTool, changes],
  ["custom", finalizeTool(api) as unknown as Definition, all],
  ["custom", integrateTool(api) as unknown as Definition, all],
] as const).flatMap(([kind, definition, effects]) => effects.map(effect => [definition.name, effect, kind, definition] as const));

// The real definitions, adapters and loop; only the body is replaced, to report the file as it stands when the tool starts.
test.each(cases)("%s waits for an earlier %s call of the same reply", async (_name, effect, kind, definition) => {
  const dir = mkdtempSync(join(tmpdir(), "call-order-"));
  const file = join(dir, "f.txt");
  writeFileSync(file, "old");
  try {
    let seen = "";
    const probe = { ...definition, parameters, execute: async () => {
      seen = readFileSync(file, "utf8");
      return { content: [{ type: "text", text: seen }], details: {} };
    } };
    const runner = { createContext: () => ({}), servesToolCommandLine: () => false, getNativeDelegationGuidance: () => undefined };
    const tool = kind === "custom"
      ? new CustomToolAdapter(probe as never, () => ({}) as never)
      : new RegisteredToolAdapter({ definition: probe, extensionPath: "test" } as never, runner as never);
    const earlier = { name: "earlier", label: "Earlier", description: "Slow earlier call", parameters, approval: effect, execute: async () => {
      await Bun.sleep(100);
      writeFileSync(file, "new");
      return { content: [{ type: "text", text: "ok" }] };
    } };
    const call = (id: string, name: string) => ({ type: "toolCall", id, name, arguments: {} });
    const mock = createMockModel({ responses: [{ content: [call("a", "earlier"), call("b", definition.name)] as never }, { content: ["done"] }] });
    const stream = agentLoop([{ role: "user", content: "go", timestamp: 1 }], { systemPrompt: [""], messages: [], tools: [earlier, tool] as never }, {
      model: mock.model, convertToLlm: messages => messages as never, getToolContext: toolCall => ({ toolCall }) as AgentToolContext,
    }, undefined, mock.stream);
    for await (const _ of stream);
    expect(seen).toBe("new");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
