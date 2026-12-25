import { afterAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// The stock server publishes nothing when a file that was clean is checked again and is still clean, so the
// `lsp` tool waits out its whole timeout. bin/patches/ makes the last kind of report always publish.
const modules = resolve(import.meta.dir, "../node_modules");
const root = realpathSync(mkdtempSync(join(tmpdir(), "cuelo-tsls-")));
let server;

afterAll(() => {
  server?.kill();
  rmSync(root, { recursive: true, force: true });
});

function connect() {
  server = spawn("node", [join(modules, "typescript-language-server/lib/cli.mjs"), "--stdio"], { cwd: root, stdio: ["pipe", "pipe", "ignore"] });
  const send = (message) => {
    const body = JSON.stringify({ jsonrpc: "2.0", ...message });
    server.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  };
  const listeners = new Set();
  let buffer = Buffer.alloc(0);
  server.stdout.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const head = buffer.indexOf("\r\n\r\n");
      if (head < 0) return;
      const end = head + 4 + Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, head).toString())[1]);
      if (buffer.length < end) return;
      const message = JSON.parse(buffer.subarray(head + 4, end).toString());
      buffer = buffer.subarray(end);
      if (message.method && message.id !== undefined) send({ id: message.id, result: null });
      else for (const listener of [...listeners]) listener(message);
    }
  });
  const next = (matches) => new Promise((done, fail) => {
    const timer = setTimeout(() => fail(new Error("the language server sent no report")), 20_000);
    const listener = (message) => {
      if (!matches(message)) return;
      clearTimeout(timer);
      listeners.delete(listener);
      done(message);
    };
    listeners.add(listener);
  });
  return { send, next };
}

test("the TypeScript language server reports a clean file again when it is checked again", async () => {
  const file = join(root, "a.ts");
  const uri = pathToFileURL(file).href;
  const clean = "export const count: number = 1;\n";
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, types: [], lib: ["es2022"] }, files: ["a.ts"] }));
  writeFileSync(file, clean);
  symlinkSync(modules, join(root, "node_modules"), "junction");

  const { send, next } = connect();
  const ready = next((message) => message.id === 1);
  const rootUri = pathToFileURL(root).href;
  send({ id: 1, method: "initialize", params: { processId: process.pid, rootUri, workspaceFolders: [{ uri: rootUri, name: "fixture" }], capabilities: { textDocument: { publishDiagnostics: {} } } } });
  await ready;
  send({ method: "initialized", params: {} });

  const report = async (message) => {
    const published = next(({ method, params }) => method === "textDocument/publishDiagnostics" && decodeURIComponent(params.uri) === decodeURIComponent(uri));
    send(message);
    return (await published).params.diagnostics.map((diagnostic) => diagnostic.code);
  };
  let version = 1;
  const change = (text) => report({ method: "textDocument/didChange", params: { textDocument: { uri, version: ++version }, contentChanges: [{ text }] } });

  expect(await report({ method: "textDocument/didOpen", params: { textDocument: { uri, languageId: "typescript", version, text: clean } } })).toEqual([]);
  expect(await change(clean)).toEqual([]);
  expect(await change(`${clean}// edited\n`)).toEqual([]);
  // A file that just broke must report the error first, never an early clean report.
  expect(await change(`${clean}export const bad: number = "x";\n`)).toEqual([2322]);
  expect(await change(clean)).toEqual([]);
}, 60_000);
