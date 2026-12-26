import { expect, test } from "bun:test";
import type { SecurityScope } from "@/lib/security-audit/types";
import { formFromScope, formPlan, withTargets, type FormState } from "./form-plan";
import { readAnswers, savedAnswers, tally } from "./self-check";

const scope: SecurityScope = {
  project: "sample", owner: "test", authorization: { method: "manual", proof: "", verified_at: null },
  mode: "safe", targets: [], include_subdomains: false, out_of_scope: [], allowed_checks: [],
  rate_limit_rps: 2, allow_private: false, pii_paths: [],
};
const plan = (form: FormState) => formPlan(form, "https://cuelo.example");
const local = withTargets(formFromScope(scope, false), "localhost:8080");
const active: FormState = {
  ...local, scope: { ...local.scope, mode: "active" }, urls: "http://localhost:8080/resource",
  headerA: "test-a", headerB: "test-b", approved: true,
};

test("a blank saved list means all, but deselecting everything must never start all checks", () => {
  const { selected, toSave } = plan(local);
  expect(selected).toEqual(["headers", "tls", "exposed_files", "owasp_baseline", "pii_exposure", "secrets", "deps"]);
  expect(toSave).toMatchObject({ targets: ["http://localhost:8080/"], allowed_checks: [], allow_private: true });
  for (const editedChecks of [[], ["access_control"]]) expect(plan({ ...local, editedChecks }).toSave).toBeNull();
  expect(plan({ ...local, editedChecks: ["headers"] }).toSave?.allowed_checks).toEqual(["headers"]);
});

test("a saved bare loopback URL keeps the server's HTTPS default even when adding a new address", () => {
  const saved = { ...local.scope, targets: ["localhost:8443"], out_of_scope: ["localhost:8443/private"] };
  const original = formFromScope(saved, true);
  expect(plan(original).toSave).toEqual(saved);
  expect(plan(withTargets(original, "localhost:8443\nlocalhost:3000")).toSave?.targets)
    .toEqual(["localhost:8443", "http://localhost:3000/"]);
});

test("a new address consumes approval, credentials and implicit private-network consent", () => {
  const next = withTargets(active, "shop.example\n shop.example ");
  expect(next).toMatchObject({ approved: false, headerA: "", headerB: "", urls: "", scope: { allow_private: false, authorization: { method: "manual" } } });
  expect(plan(next).toSave).toBeNull();
  expect(plan({ ...next, attested: true }).toSave?.targets).toEqual(["https://shop.example/"]);
  expect(withTargets({ ...active, privateGranted: true }, "shop.example").scope.allow_private).toBe(true);
  const mixed = withTargets(local, "localhost:8080\nshop.example");
  expect(plan({ ...mixed, attested: true }).toSave).toBeNull();
  expect(plan(withTargets(local, "[::1]:443")).toSave?.targets).toEqual(["http://[::1]:443/"]);
});

test("an unsafe or ambiguous scope never becomes a saveable plan", () => {
  for (const value of ["", "https://name@site.example", "ftp://host", "file:///tmp", "//example", "example?q=test", "example#test", "exam\tple", "https://a\\b"]) {
    expect(plan({ ...withTargets(local, value), attested: true }).toSave).toBeNull();
  }
  for (const rate of ["", "0", "0.05", "20.1", "foo"]) expect(plan({ ...local, rate }).toSave).toBeNull();
  expect(plan({ ...local, rate: "0.1" }).toSave?.rate_limit_rps).toBe(0.1);
  const many = Array.from({ length: 11 }, (_, i) => `localhost:${8080 + i}`);
  expect(plan(withTargets(local, many.join("\n"))).toSave).toBeNull();
  expect(plan(withTargets(local, many.slice(1).join("\n"))).toSave?.targets).toHaveLength(10);
  expect(plan({ ...local, piiPaths: "//example.test" }).toSave).toBeNull();
});

test("only a selected and approved account check has a one-use payload, never in the file", () => {
  expect(plan(active).accessControl).toEqual({ headerA: "test-a", headerB: "test-b", urls: [active.urls], walkSignedIn: true });
  // One account is enough to read the signed-in pages; a half-filled second one is not.
  expect(plan({ ...active, headerB: "", urls: "" }).accessControl).toEqual({ headerA: "test-a", headerB: "", urls: [], walkSignedIn: true });
  expect(JSON.stringify(plan(active).toSave)).not.toContain("test-a");
  expect(plan({ ...active, editedChecks: ["headers"] })).toMatchObject({ needsAccounts: false, missing: null, accessControl: undefined });
  expect(plan({ ...active, editedChecks: ["headers"], approved: false }).missing).not.toBeNull();
  expect(plan({ ...active, scope: local.scope }).accessControl).toBeUndefined();
  for (const edit of [
    { approved: false }, { urls: "http://example.test/a" }, { urls: "https://name@host/" }, { headerB: active.headerA }, { headerA: "" },
    { headerB: "" }, { urls: "" }, { targets: "localhost:8080\nlocalhost:8081" },
  ]) {
    const result = plan({ ...active, ...edit });
    expect(result.accessControl).toBeUndefined();
    expect(result.missing).not.toBeNull();
  }
  expect(formPlan(active, "http://office.example").accessControl).toBeUndefined();
  expect(formPlan(active, "http://127.0.0.1").accessControl).toBeDefined();
});

test("unknown answers and disallowed exemptions never reduce the unanswered count", () => {
  expect(tally(readAnswers({ updates: "na", admin: "na", account: "unsure", exposure: "no", unknown: "yes" })))
    .toEqual({ open: 3, yes: 0, no: 1, unsure: 1, na: 1 });
  expect(tally(readAnswers("not-json")).open).toBe(6);
});

test("answers from separate writes remain independent per question and service", () => {
  const entries = new Map([["shop.updates", "no"], ["other.updates", "yes"]]);
  const storage = { getItem: (key: string) => entries.get(key) ?? null };
  entries.set("shop.exposure", "yes");
  expect(savedAnswers(storage, "shop")).toEqual({ updates: "no", exposure: "yes" });
  expect(savedAnswers(storage, "other")).toEqual({ updates: "yes" });
  entries.set("shop", JSON.stringify({ updates: "yes", account: "unsure" }));
  expect(savedAnswers(storage, "shop")).toEqual({ updates: "no", exposure: "yes", account: "unsure" });
  entries.set("shop", "malformed");
  expect(savedAnswers(storage, "shop")).toEqual({ updates: "no", exposure: "yes" });
});
