import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { harnessRoles as installerRoles } from "../install.mjs";
import { harnessRoles } from "./harness-roles";

const root = join(import.meta.dir, "..");
const policy = JSON.parse(readFileSync(join(root, "Tools/OMP_Global_Config/agent/rules/harness-policy.json"), "utf8"));
const config = Bun.YAML.parse(readFileSync(join(root, "Tools/OMP_Global_Config/agent/config.yml"), "utf8")) as { modelRoles: Record<string, string> };

describe("harness role list", () => {
  test("the panel and install.mjs read the one list in harness-policy.json", () => {
    expect(harnessRoles()).toEqual(policy.harnessModelRoles);
    expect(installerRoles()).toEqual(policy.harnessModelRoles);
  });

  test("every listed role is a key of the shipped profile", () => {
    for (const role of harnessRoles()) expect(Object.hasOwn(config.modelRoles, role), role).toBe(true);
  });

  test("account settings are not model roles", () => {
    expect(harnessRoles()).not.toContain("agyAccount");
    expect(Object.hasOwn(config.modelRoles, "agyAccount")).toBe(false);
  });
});
