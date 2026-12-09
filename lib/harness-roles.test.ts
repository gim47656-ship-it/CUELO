import { expect, test } from "bun:test";

import { harnessRoles as installerRoles } from "../install.mjs";
import { harnessRoles } from "./harness-roles";

// The two readers find the policy file differently (the installer from its own location, the app
// from its working directory); a user must be offered the same slots by `--role` and by the panel.
test("the Model roles panel and install.mjs offer the same harness slots", () => {
  expect(harnessRoles().length).toBeGreaterThan(0);
  expect([...harnessRoles()]).toEqual(installerRoles());
  expect(harnessRoles()).not.toContain("agyAccount");
});
