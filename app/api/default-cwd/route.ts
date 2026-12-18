import { NextResponse } from "next/server";
import { mkdir, stat } from "fs/promises";
import { homedir } from "os";
import { join } from "path";
import { allowFileRoot } from "@/lib/file-access";

async function defaultCwd() {
  const workspace = join(homedir(), "src", "ai-workspace");
  try {
    if ((await stat(workspace)).isDirectory()) return workspace;
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const dir = join(homedir(), `omp-cwd-${date}`);
  await mkdir(dir, { recursive: true });
  return dir;
}

export async function POST() {
  try {
    const dir = await defaultCwd();
    allowFileRoot(dir);
    return NextResponse.json({ cwd: dir });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
