import { isApiRequestAllowed } from "@/lib/request-security";
import { detectTargets } from "@/lib/security-audit/detect";
import { fail, withProject } from "@/lib/security-audit/request";
import type { TargetsResponse } from "@/lib/security-audit/types";

export const dynamic = "force-dynamic";

/** GET /api/security/targets?cwd= suggests addresses to audit: running dev servers first, then the project's public ones. */
export async function GET(req: Request) {
  if (!isApiRequestAllowed(req)) return fail("Untrusted API request", 403, "access_denied");
  return withProject(new URL(req.url).searchParams.get("cwd"), async (cwd) => (
    Response.json({ cwd, candidates: await detectTargets(cwd) } satisfies TargetsResponse)
  ));
}
