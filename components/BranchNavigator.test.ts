import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BranchNavigator, compressChain, selectTopLevelBranches } from "./BranchNavigator";
import { I18nProvider } from "../hooks/useI18n";
import type { ModelChangeEntry, SessionInfoEntry, SessionMessageEntry, SessionTreeNode } from "../lib/types";

const must = <T,>(value: T | null | undefined, what = "value"): T => {
  if (value === null || value === undefined) throw new Error(`${what} is missing`);
  return value;
};


// Deliberately simplified message: assistant content here is plain text, not content blocks.
const msg = (id: string, role: "user" | "assistant", text: string): SessionMessageEntry => ({ type: "message", id, parentId: null, timestamp: "t", message: { role, content: text } as unknown as SessionMessageEntry["message"] });
const info = (id: string): SessionInfoEntry => ({ type: "session_info", id, parentId: null, timestamp: "t", name: "x" });
const model = (id: string): ModelChangeEntry => ({ type: "model_change", id, parentId: null, timestamp: "t", provider: "test", modelId: "test" });
const node = (entry: SessionTreeNode["entry"], children: SessionTreeNode[] = []): SessionTreeNode => ({ entry, children });

test("compressChain labels a chain by its first message entry", () => {
  const chain = node(msg("u1", "user", "原问题"), [node(msg("a1", "assistant", "回答"))]);
  const { labelEntry, node: rep } = compressChain(chain);
  assert.equal(labelEntry.id, "u1");
  assert.equal(rep.entry.id, "a1");
});

test("compressChain skips non-message entries such as session_info", () => {
  const chain = node(info("s1"), [node(msg("u1", "user", "原始问题"), [node(msg("a1", "assistant", "答"))])]);
  const { labelEntry, node: rep, skipped } = compressChain(chain);
  assert.equal(labelEntry.id, "u1");
  assert.equal(rep.entry.id, "a1");
  assert.equal(skipped, 2);
});

test("compressChain labels a projected chain by its preview but selects its representative", () => {
  const representative: SessionTreeNode = {
    entry: msg("a1", "assistant", "回答"),
    children: [],
    compressedEntryIds: ["u1"],
    branchPreview: { role: "user", text: "原始问题" },
  };
  const chain = node(info("s1"), [representative]);
  const { branchPreview, node: rep, skipped } = compressChain(chain);
  assert.deepEqual(branchPreview, { role: "user", text: "原始问题" });
  assert.equal(rep.entry.id, "a1");
  assert.equal(skipped, 2);
});

test("compressChain falls back to the chain end when no message entry exists", () => {
  const chain = node(info("s1"), [node(info("s2"))]);
  const { labelEntry } = compressChain(chain);
  assert.equal(labelEntry.id, "s2");
});

test("selectTopLevelBranches returns all roots for multi-root trees", () => {
  const r1 = node(msg("u1", "user", "第一问"));
  const r2 = node(msg("u1b", "user", "第一问改"));
  assert.deepEqual(selectTopLevelBranches([r1, r2]).map((n) => n.entry.id), ["u1", "u1b"]);
});

test("selectTopLevelBranches returns children of the first branching node", () => {
  const b1 = node(msg("u2", "user", "分支一"));
  const b2 = node(msg("u2b", "user", "分支二"));
  const root = node(msg("u1", "user", "第一问"), [node(msg("a1", "assistant", "答"), [b1, b2])]);
  assert.deepEqual(selectTopLevelBranches([root]).map((n) => n.entry.id), ["u2", "u2b"]);
});

test("selectTopLevelBranches returns empty for a linear session", () => {
  const root = node(msg("u1", "user", "第一问"), [node(msg("a1", "assistant", "答"))]);
  assert.deepEqual(selectTopLevelBranches([root]), []);
});

test("selectTopLevelBranches works on preview-only server projections", () => {
  const arm1: SessionTreeNode = {
    entry: msg("a2", "assistant", "答一"),
    children: [],
    compressedEntryIds: ["s1", "u2"],
    branchPreview: { role: "user", text: "分支一" },
  };
  const arm2: SessionTreeNode = {
    entry: msg("a2b", "assistant", "答二"),
    children: [],
    compressedEntryIds: ["u2b"],
    branchPreview: { role: "user", text: "分支二" },
  };
  const branchPoint: SessionTreeNode = { entry: msg("a1", "assistant", "答"), children: [arm1, arm2] };
  const root: SessionTreeNode = { entry: msg("u1", "user", "第一问"), children: [branchPoint] };
  const topLevel = selectTopLevelBranches([root]);
  assert.deepEqual(topLevel.map((n) => n.entry.id), ["a2", "a2b"]);
  assert.deepEqual(compressChain(topLevel[0]).branchPreview, { role: "user", text: "分支一" });
  assert.equal(compressChain(topLevel[0]).node.entry.id, "a2");
});

test("multi-root metadata chains use their user previews and assistant representatives", () => {
  const r1 = node(model("m1"), [{
    entry: msg("a1", "assistant", "回答一"),
    children: [],
    compressedEntryIds: ["u1"],
    branchPreview: { role: "user", text: "第一问" },
  }]);
  const r2 = node(info("s2"), [{
    entry: msg("a2", "assistant", "回答二"),
    children: [],
    compressedEntryIds: ["u2"],
    branchPreview: { role: "user", text: "第二问" },
  }]);
  const topLevel = selectTopLevelBranches([r1, r2]);
  assert.deepEqual(topLevel.map((n) => must(compressChain(n).branchPreview).text), ["第一问", "第二问"]);
  assert.deepEqual(topLevel.map((n) => compressChain(n).node.entry.id), ["a1", "a2"]);
});

test("branch rows are native buttons so Tab, Enter and Space reach them", () => {
  // Two branches from the first answer: the active path runs through b1.
  const tree = [node(msg("u0", "user", "start"), [node(msg("a0", "assistant", "answer"), [
    node(msg("b1", "user", "first branch")),
    node(msg("b2", "user", "second branch")),
  ])])];
  const html = renderToStaticMarkup(React.createElement(I18nProvider, null,
    React.createElement(BranchNavigator, { tree, activeLeafId: "b1", onLeafChange() {}, hasSession: true })));
  const rows = html.match(/<button type="button"[^>]*>/g) ?? [];
  assert.equal(rows.length, 2);
  assert.match(rows[0], /aria-current="true"/);
  assert.doesNotMatch(rows[1], /aria-current/);
  assert.match(html, /first branch<\/span><\/button>/);
  assert.doesNotMatch(html, /<div[^>]*cursor:pointer/);
});
