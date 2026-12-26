import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { summarize } from "@/lib/annual-stats";

export const dynamic = "force-dynamic";
const show = Date.parse("2026-12-01T00:00:00+09:00");
const end = Date.parse("2027-01-01T00:00:00+09:00");

// Only aggregate snapshots deliberately installed by the owner. Never use a
// request URL, desktop token or SSH credential to contact another machine.
async function savedHosts(): Promise<unknown[]> {
  try {
    const data: unknown = JSON.parse(await readFile(join(homedir(), ".omp", "recap-2026.json"), "utf8"));
    if (!Array.isArray(data)) throw new Error("Invalid recap snapshots");
    return data;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

let cache: { at: number; result: ReturnType<typeof summarize> } | undefined;

export async function GET() {
  const now = Date.now();
  if (now < show || now >= end) return new Response(null, { status: 404 });
  if (!cache || now - cache.at >= 300_000) cache = { at: now, result: summarize(now) };
  const current = cache;
  try {
    const [local, saved] = await Promise.all([current.result, savedHosts()]);
    return Response.json({ local, saved }, { headers: { "Cache-Control": "private, no-store" } });
  } catch {
    if (cache === current) cache = undefined;
    return Response.json({ error: "통계 기록을 읽지 못했어요." }, { status: 503 });
  }
}
