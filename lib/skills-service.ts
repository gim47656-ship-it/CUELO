import { readFileSync } from "fs";
import { getAgentDir, loadSkills } from "@oh-my-pi/pi-coding-agent";
import { cfgSkills } from "@oh-my-pi/pi-coding-agent/extensibility/settings";
import { parseFrontmatter } from "@oh-my-pi/pi-utils";
import type { SkillInfo, SkillsResponse } from "@/lib/api-types";
import { annotateSkillsWithInstallInfo } from "@/lib/skill-lock";
import { getSettingsForCwd } from "@/lib/omp-runtime";

/**
 * Skills exactly as an omp session would see them.
 *
 * `loadSkills` is the same entry point `createAgentSession` uses, so the panel
 * lists `.omp/skills`, `~/.omp/agent/skills`, `.claude/skills`, plugin skills
 * and `.agents/skills` with omp's own precedence and collision warnings.
 */
async function discoverSkills(cwd: string) {
  const settings = await getSettingsForCwd(cwd);
  return loadSkills({ cwd, ...cfgSkills.get(settings) });
}

// `skill.hide` also includes other settings. Only the file's explicit toggle
// moves a command to the dormant rows, just as in the full configuration panel.
export async function dormantSkillNames(cwd: string): Promise<string[]> {
  const { skills } = await discoverSkills(cwd);
  const names: string[] = [];
  for (const skill of skills) {
    if (readDisableModelInvocation(skill.filePath)) names.push(skill.name);
  }
  return names;
}

export async function loadSkillsWithInstallInfo(cwd: string): Promise<SkillsResponse> {
  const agentDir = getAgentDir();
  const { skills, warnings } = await discoverSkills(cwd);

  const infos: SkillInfo[] = skills.map((skill) => ({
    name: skill.name,
    description: skill.description,
    filePath: skill.filePath,
    baseDir: skill.baseDir,
    disableModelInvocation: readDisableModelInvocation(skill.filePath),
    sourceInfo: {
      ...(skill.source ? { source: skill.source } : {}),
      ...(skill._source?.level ? { scope: skill._source.level } : {}),
    },
  }));

  return {
    skills: annotateSkillsWithInstallInfo(infos, { cwd, agentDir }),
    diagnostics: warnings.map((warning) => ({
      type: "warning" as const,
      message: warning.message,
      path: warning.skillPath,
    })),
  };
}

/**
 * omp's `Skill` does not carry the raw frontmatter, and the toggle in the panel
 * edits exactly one key, so read it back from the file the skill came from.
 */
function readDisableModelInvocation(filePath: string): boolean {
  try {
    const { frontmatter } = parseFrontmatter(readFileSync(filePath, "utf8"));
    // parseFrontmatter camel-cases keys, so `disable-model-invocation` arrives under this name.
    return Boolean(frontmatter.disableModelInvocation);
  } catch {
    return false;
  }
}
