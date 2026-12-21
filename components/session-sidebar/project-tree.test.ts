import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionInfo } from "@/lib/types";
import { groupProjectSessions, indexProjectSessions, splitProjectSections } from "./project-tree";

const session = (id: string, projectRoot: string, modified: string, name = id) =>
  ({ id, cwd: projectRoot, projectRoot, modified, name, firstMessage: "" }) as unknown as SessionInfo;

const sessions = [
  session("a1", "/work/app", "2026-12-01"),
  session("a2", "/work/app", "2026-12-03"),
  session("t1", "/tmp/scratch", "2026-12-02", "scratch fix"),
];
const projectPaths = ["/work/app", "/tmp/scratch"];

test("the index keeps list order per project and sorts pinned first then newest", () => {
  const { sessionsByProject, sortedSessionsByProject } = indexProjectSessions(sessions, new Set(["a1"]));
  assert.deepEqual(sessionsByProject.get("/work/app")?.map((s) => s.id), ["a1", "a2"]);
  assert.deepEqual(indexProjectSessions(sessions, new Set()).sortedSessionsByProject.get("/work/app")?.map((s) => s.id), ["a2", "a1"]);
  assert.deepEqual(sortedSessionsByProject.get("/work/app")?.map((s) => s.id), ["a1", "a2"]);
});

test("grouping uses aliases and hidden flags, and search keeps the project or its matching sessions", () => {
  const { sortedSessionsByProject } = indexProjectSessions(sessions, new Set());
  const grouped = groupProjectSessions({
    sortedSessionsByProject,
    projectPaths: [...projectPaths, "/work/empty"],
    projectRegistryByKey: new Map([["/work/app", { key: "/work/app", alias: "App", hidden: true }]]) as never,
    projectFilter: "",
  });
  assert.deepEqual(grouped.projectGroups.map((g) => [g.name, g.hidden, g.sessions.map((s) => s.id)]), [
    ["App", true, ["a2", "a1"]],
    ["scratch", false, ["t1"]],
    ["empty", false, []],
  ]);
  assert.equal(grouped.projectFilterActive, false);

  const searched = groupProjectSessions({ sortedSessionsByProject, projectPaths, projectRegistryByKey: new Map(), projectFilter: " FIX " });
  assert.equal(searched.normalizedProjectFilter, "fix");
  assert.deepEqual(searched.projectGroups.map((g) => [g.project, g.sessions.map((s) => s.id)]), [["/tmp/scratch", ["t1"]]]);
  const byProject = groupProjectSessions({ sortedSessionsByProject, projectPaths, projectRegistryByKey: new Map(), projectFilter: "app" });
  assert.deepEqual(byProject.projectGroups.map((g) => [g.project, g.sessions.length]), [["/work/app", 2]]);
});

test("the split keeps the selected or running temporary project visible and folds the rest", () => {
  const { projectGroups } = groupProjectSessions({
    sortedSessionsByProject: indexProjectSessions(sessions, new Set()).sortedSessionsByProject,
    projectPaths,
    projectRegistryByKey: new Map(),
    projectFilter: "",
  });
  const split = (selectedProjectKey: string | null, running = 0, temporaryProjectsOpen = false) => splitProjectSections({
    projectGroups,
    projectFilterActive: false,
    selectedProjectKey,
    projectActivity: new Map([["/tmp/scratch", { running, unread: 2 }]]),
    temporaryProjectsOpen,
  });
  const kinds = (result: ReturnType<typeof split>) =>
    result.projectSections.map((s) => (s.kind === "project" ? s.group.project : "temporary"));

  const folded = split("/work/app");
  assert.deepEqual(kinds(folded), ["/work/app", "temporary"]);
  assert.deepEqual(folded.temporaryProjectActivity, { running: 0, unread: 2 });
  assert.deepEqual(kinds(split("/work/app", 0, true)), ["/work/app", "temporary", "/tmp/scratch"]);
  assert.deepEqual(kinds(split("/tmp/scratch")), ["/work/app", "/tmp/scratch"]);
  assert.deepEqual(kinds(split(null, 1)), ["/work/app", "/tmp/scratch"]);
});
