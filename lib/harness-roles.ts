import { readFileSync } from "node:fs";
import { join } from "node:path";

let roles: readonly string[] | undefined;

/**
 * Model role slots used by the public CUELO harness: `harnessModelRoles` in the shipped harness
 * policy, the same list `install.mjs --role` reads.
 *
 * The Model roles panel exposes unassigned tool and Maker slots so users can choose their own
 * models without editing YAML. Built-in roles such as `judge` retain the core's presentation.
 * Server-only: the policy file is read from the app root (the app starts with the package root as
 * its working directory), not imported, and the panel gets a per-row `harness` flag. It is read on
 * first use, so a script or test that only imports this module from another folder does not need it.
 */
export function harnessRoles(): readonly string[] {
  roles ??= JSON.parse(
    readFileSync(join(process.cwd(), "Tools/OMP_Global_Config/agent/rules/harness-policy.json"), "utf8"),
  ).harnessModelRoles as string[];
  return roles;
}
