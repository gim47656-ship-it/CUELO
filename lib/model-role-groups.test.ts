import assert from "node:assert/strict";
import test from "node:test";
import type { ModelRoleAssignment } from "./api-types";
import { groupModelRoles } from "./model-role-groups";

function role(id: string): ModelRoleAssignment {
  return { role: id, name: id, hidden: false, builtin: false, harness: false, source: "project", provenance: "project" };
}

const roles = [
  ...["review", "implFable", "implHaiku", "draftFallback", "default", "draft", "crossReviewAnthropic",
    "custom", "implDeepSeekFlash", "implTerra", "implSol", "implSonnet", "makerHardCodeOpus", "makerHardUiOpus", "crossReviewOpenAI", "skim", "makerHardCodeSonnet"].map(role),
  { ...role("implAstra"), selector: "local/own-model:high" },
  { ...role("private"), hidden: true },
];

test("shared Light and Verifier settings point at one editable Maker assignment", () => {
  const groups = groupModelRoles(roles, false, "");
  assert.deepEqual(groups.filter((group) => !group.advanced).map(({ title, rows }) => [title, rows.map((r) => r.role)]), [
    ["Main", ["default"]], ["Light", []], ["Maker", ["implAstra", "implDeepSeekFlash", "implTerra", "implSonnet", "makerHardUiOpus"]], ["Verifier", ["implFable"]],
    ["Reviewer", ["crossReviewOpenAI", "crossReviewAnthropic"]], ["Writer", ["draft"]],
  ]);
  assert.match(groups[1].note!, /implDeepSeekFlash/);
  assert.match(groups[3].note!, /local\/own-model/);
  assert.deepEqual(groups.filter((group) => group.advanced).map(({ rows }) => rows.map((r) => r.role)), [
    ["implSol", "implHaiku", "makerHardCodeOpus", "makerHardCodeSonnet"], ["draftFallback"], ["review"], ["custom", "skim"],
  ]);
});

test("search finds advanced settings, localized sections and saved overrides without exposing hidden roles", () => {
  const matches = (term: string) => groupModelRoles(roles, true, term).flatMap((group) => group.rows);
  assert.deepEqual(matches("  DRAFTFALLBACK "), [roles[3]]);
  assert.deepEqual(matches("평가용"), [roles[0]]);
  assert.deepEqual(matches("OWN-model"), [roles.at(-2)]);
  assert.deepEqual(matches("private"), []);
  assert.deepEqual(groupModelRoles([role("custom")], false, "").map((group) => group.title), ["Helpers and other roles"]);
});
