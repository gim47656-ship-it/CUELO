import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";

/**
 * Settings loaded from a scratch config.yml, so the top-level `agyAccount` key (outside the core schema, which
 * `Settings.isolated` refuses) is visible the way a profile file makes it visible.
 */
export function agySettings(modelRoles: Record<string, string>, agyAccount?: string): Promise<Settings> {
  const dir = mkdtempSync(join(tmpdir(), "agy-settings-"));
  // JSON is YAML, so the scratch file needs no YAML writer.
  writeFileSync(join(dir, "config.yml"), JSON.stringify(agyAccount === undefined ? { modelRoles } : { modelRoles, agyAccount }));
  return Settings.loadReadOnly({ agentDir: dir, cwd: dir });
}
