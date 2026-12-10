import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  return import("./session-file-references-core.ts");
}

test("detects exact external file paths referenced in session entries", async () => {
  const { isFilePathReferencedByEntries } = await loadSubject();
  const entries = [
    {
      type: "message",
      id: "entry-1",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      message: {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "See [/home/me/.codex/config.toml:12](/home/me/.codex/config.toml:12)",
          },
        ],
      },
    },
  ];

  assert.equal(isFilePathReferencedByEntries("/home/me/.codex/config.toml", entries), true);
});

test("does not authorize sibling files by prefix match", async () => {
  const { isFilePathReferencedByEntries } = await loadSubject();
  const entries = [
    {
      type: "message",
      id: "entry-1",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      message: {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "See /home/me/.codex/config.toml.bak",
          },
        ],
      },
    },
  ];

  assert.equal(isFilePathReferencedByEntries("/home/me/.codex/config.toml", entries), false);
});

test("authorizes full output only from a bash execution message", async () => {
  const { isBashOutputPathReferencedByEntries } = await loadSubject();
  const outputPath = "/tmp/pi-bash-ab12.log";
  const bashEntry = {
    type: "message",
    id: "entry-1",
    parentId: null,
    timestamp: "2026-01-01T00:00:00.000Z",
    message: {
      role: "bashExecution",
      command: "printf test",
      output: "test",
      fullOutputPath: outputPath,
    },
  };
  const assistantEntry = {
    type: "message",
    id: "entry-2",
    parentId: "entry-1",
    timestamp: "2026-01-01T00:00:01.000Z",
    message: {
      role: "assistant",
      content: [{ type: "text", text: `mentioned ${outputPath}` }],
    },
  };

  assert.equal(isBashOutputPathReferencedByEntries(outputPath, [bashEntry]), true);
  assert.equal(isBashOutputPathReferencedByEntries(outputPath, [assistantEntry]), false);
  assert.equal(isBashOutputPathReferencedByEntries("/tmp/pi-bash-other.log", [bashEntry]), false);
});

test("validates session ids before resolving session paths", async () => {
  const { isValidSessionId } = await loadSubject();

  assert.equal(isValidSessionId("not-a-session-id"), false);
  assert.equal(isValidSessionId("../../sessions/foo"), false);
  assert.equal(isValidSessionId("550e8400-e29b-41d4-a716-446655440000"), true);
});

test("a backslash in a POSIX path is part of a name, while a Windows path still matches either separator", async () => {
  const { isFilePathReferencedByEntries } = await loadSubject();
  const said = (text) => [{
    type: "message",
    id: "entry-1",
    parentId: null,
    timestamp: "2026-01-01T00:00:00.000Z",
    message: { role: "user", content: [{ type: "text", text }] },
  }];

  assert.equal(isFilePathReferencedByEntries("/tmp/x/a\\b", said("see /tmp/x/a\\b")), true);
  assert.equal(isFilePathReferencedByEntries("/tmp/x/a/b", said("see /tmp/x/a\\b")), false);
  assert.equal(isFilePathReferencedByEntries("C:/Users/me/f.txt", said("see C:\\Users\\me\\f.txt")), true);
});

test("an accented letter continues a file name, while a Korean particle after a path is a boundary", async () => {
  const { isFilePathReferencedByEntries } = await loadSubject();
  const said = (text) => [{
    type: "message",
    id: "entry-1",
    parentId: null,
    timestamp: "2026-01-01T00:00:00.000Z",
    message: { role: "user", content: [{ type: "text", text }] },
  }];

  assert.equal(isFilePathReferencedByEntries("/outside/report", said("see /outside/reporté.txt")), false);
  assert.equal(isFilePathReferencedByEntries("/outside/report", said("see /outside/reportα.txt and /outside/report𝟙.txt")), false);
  assert.equal(isFilePathReferencedByEntries("/outside/reporté.txt", said("see /outside/reporté.txt")), true);
  assert.equal(isFilePathReferencedByEntries("/outside/𝟙.txt", said("see /outside/𝟙.txt")), true);
  assert.equal(isFilePathReferencedByEntries("/tmp/out.txt", said("/tmp/out.txt를 열어 봐")), true);
});
