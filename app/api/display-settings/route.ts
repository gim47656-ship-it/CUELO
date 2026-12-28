import { NextResponse } from "next/server";
import { cfgHideThinkingBlock } from "@oh-my-pi/pi-coding-agent/session/settings";
import { cfgTaskMaxConcurrency } from "@oh-my-pi/pi-coding-agent/task/settings";
import { getAllowedFileRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import { getSettingsForCwd } from "@/lib/omp-runtime";
import { isApiRequestAllowed } from "@/lib/request-security";
import type { DisplaySettings } from "@/lib/settings-api";

export const dynamic = "force-dynamic";

/**
 * The subset of omp settings that changes what the web client renders. The Settings panel writes these through /api/settings; the
 * client reads them back here instead of pulling the whole settings payload.
 */
export async function GET(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  try {
    const cwd = new URL(req.url).searchParams.get("cwd") ?? undefined;
    if (cwd) {
      const allowedRoots = await getAllowedFileRoots();
      if (!isExistingFilePathAllowed(cwd, allowedRoots)) {
        return NextResponse.json({ error: "Access denied" }, { status: 403 });
      }
    }
    const settings = await getSettingsForCwd(cwd);
    const cap = cfgTaskMaxConcurrency.get(settings);
    const payload: DisplaySettings = {
      hideThinkingBlock: cfgHideThinkingBlock.get(settings) === true,
      // 0 means unlimited.
      subagentCap: cap > 0 ? cap : null,
    };
    return NextResponse.json(payload);
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}
