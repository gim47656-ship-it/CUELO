import { NextResponse } from "next/server";
import { realpath, stat as statPath } from "fs/promises";
import { allowFileRoot, isSensitiveWorkspaceRoot } from "@/lib/file-access";
import { normalizeDirectory } from "@/lib/directory-browser";
import { readJsonObject, rejectUntrustedJsonRequest } from "@/lib/request-security";


// POST /api/cwd/validate  body: { cwd: string }
// Validates a candidate workspace before the UI selects it.
export async function POST(req: Request) {
  const rejected = rejectUntrustedJsonRequest(req);
  if (rejected) return rejected;
  try {
    const body = await readJsonObject(req);
    if (!body) return NextResponse.json({ error: "Expected a JSON object." }, { status: 400 });
    const cwd = typeof body.cwd === "string" ? body.cwd.trim() : "";

    if (!cwd) {
      return NextResponse.json({ error: "Path is required" }, { status: 400 });
    }

    const normalizedCwd = normalizeDirectory(cwd);
    const refused = () => NextResponse.json({ error: `This folder cannot be a project folder: ${cwd}` }, { status: 403 });
    // Judged on the given path first, so a protected folder that cannot be read is still a 403.
    if (isSensitiveWorkspaceRoot(normalizedCwd)) return refused();
    let canonicalCwd: string;
    try {
      const stat = await statPath(normalizedCwd);
      if (!stat.isDirectory()) {
        return NextResponse.json({ error: `Path is not a directory: ${cwd}` }, { status: 400 });
      }
      canonicalCwd = await realpath(normalizedCwd);
    } catch {
      return NextResponse.json({ error: `Directory does not exist: ${cwd}` }, { status: 400 });
    }

    if (!allowFileRoot(canonicalCwd)) return refused();
    return NextResponse.json({ success: true, cwd: canonicalCwd });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
