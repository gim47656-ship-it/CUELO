import { NextResponse } from "next/server";
import { withFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { access, readFile, realpath, stat, writeFile } from "fs/promises";
import { homedir } from "os";
import path from "path";
import { getAgentDir } from "@oh-my-pi/pi-coding-agent";
import { parseFrontmatter } from "@oh-my-pi/pi-utils";
import { dormantSkillNames, loadSkillsWithInstallInfo } from "@/lib/skills-service";
import { getAllowedFileRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";

export const dynamic = "force-dynamic";

// GET /api/skills?cwd=<path>
// Uses omp's own skill discovery (the same `loadSkills` AgentSession startup
// runs), so `.omp/skills`, `~/.omp/agent/skills`, `.claude/skills`, plugin
// skills, and `.agents/skills` are all included with identical precedence.
export async function GET(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }

  const { searchParams } = new URL(req.url);
  const cwd = searchParams.get("cwd");
  if (!cwd) return NextResponse.json({ error: "cwd required" }, { status: 400 });

  try {
    const allowedRoots = await getAllowedFileRoots();
    if (!isExistingFilePathAllowed(cwd, allowedRoots)) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }
    if (searchParams.get("view") === "dormant") {
      return NextResponse.json({ dormant: await dormantSkillNames(cwd) });
    }
    return NextResponse.json(await loadSkillsWithInstallInfo(cwd));
  } catch {
    return NextResponse.json({ error: "Unable to load skills" }, { status: 500 });
  }
}

// PATCH /api/skills — toggle disable-model-invocation on a SKILL.md file
export async function PATCH(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }

  try {
    const body = await req.json() as { filePath?: unknown; disableModelInvocation?: unknown };
    const filePath = typeof body.filePath === "string" ? body.filePath.trim() : "";
    const disableModelInvocation = body.disableModelInvocation;
    if (!filePath) return NextResponse.json({ error: "filePath required" }, { status: 400 });
    if (typeof disableModelInvocation !== "boolean") {
      return NextResponse.json({ error: "disableModelInvocation must be boolean" }, { status: 400 });
    }
    if (path.basename(filePath).toLowerCase() !== "skill.md") {
      return NextResponse.json({ error: "Only SKILL.md files can be changed" }, { status: 400 });
    }

    let resolvedFilePath: string;
    try {
      resolvedFilePath = await realpath(filePath);
    } catch {
      return NextResponse.json({ error: "file not found" }, { status: 404 });
    }
    if (path.basename(resolvedFilePath).toLowerCase() !== "skill.md") {
      return NextResponse.json({ error: "Only SKILL.md files can be changed" }, { status: 400 });
    }
    if (!(await stat(resolvedFilePath)).isFile()) {
      return NextResponse.json({ error: "file must be a regular file" }, { status: 400 });
    }

    const allowedRoots = new Set(await getAllowedFileRoots());
    allowedRoots.add(getAgentDir());
    // Globally installed skills live in ~/.agents/skills and are symlinked into
    // the agent's skills dir; isExistingFilePathAllowed resolves the symlink, so
    // the real target sits outside getAgentDir(). Allow the global skills root
    // too (the SDK always treats ~/.agents/skills as trusted).
    const globalSkillsDir = path.join(homedir(), ".agents", "skills");
    if (await access(globalSkillsDir).then(() => true, () => false)) allowedRoots.add(globalSkillsDir);
    if (!isExistingFilePathAllowed(resolvedFilePath, allowedRoots)) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }

    return await withFileLock(resolvedFilePath, async () => {
      const content = await readFile(resolvedFilePath, "utf8");
      const key = "disable-model-invocation";
      const keyLine = new RegExp(`^${key}\\s*:.*\\r?\\n`, "m");

      // parseFrontmatter camelCases keys, so the YAML key reads back as disableModelInvocation.
      // Then do a surgical line edit to preserve the original YAML formatting of all other fields.
      const { frontmatter } = parseFrontmatter(content);
      const alreadySet = frontmatter.disableModelInvocation === true;

      let updated = content;
      if (disableModelInvocation && !alreadySet) {
        // Overwrite an existing `false` line, else add the key after the opening --- line
        updated = keyLine.test(content)
          ? content.replace(keyLine, `${key}: true\n`)
          : content.replace(/^---\r?\n/, `---\n${key}: true\n`);
        // If no frontmatter exists, create one
        if (updated === content) updated = `---\n${key}: true\n---\n${content}`;
      } else if (!disableModelInvocation && alreadySet) {
        // Remove the key line entirely
        updated = content.replace(keyLine, "");
      }

      await writeFile(resolvedFilePath, updated, "utf8");
      return NextResponse.json({ success: true });
    });
  } catch {
    return NextResponse.json({ error: "Unable to update skill metadata" }, { status: 500 });
  }
}
