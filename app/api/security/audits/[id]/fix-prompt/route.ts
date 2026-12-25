import { isApiRequestAllowed } from "@/lib/request-security";
import { MAX_FIX_FINDINGS, buildFixPrompt, defaultFixTargets } from "@/lib/security-audit/guide";
import { fail, withProject } from "@/lib/security-audit/request";
import { getAudit } from "@/lib/security-audit/runner";
import type { FixPromptResponse } from "@/lib/security-audit/types";

export const dynamic = "force-dynamic";

/**
 * GET ?cwd=&finding=&finding= returns a draft for a new session that fixes those findings, or the most urgent
 * group when none is named. It starts nothing: the client shows the draft or sends it to POST /api/agent/new.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!isApiRequestAllowed(req)) return fail("Untrusted API request", 403, "access_denied");
  const { id } = await params;
  const query = new URL(req.url).searchParams;
  const wanted = new Set(query.getAll("finding"));
  return withProject(query.get("cwd"), async (cwd) => {
    const result = await getAudit(cwd, id);
    if (!result) return fail("점검 기록을 찾지 못했습니다.", 404, "audit_not_found");
    const { findings } = result.audit;
    const chosen = wanted.size ? findings.filter((finding) => wanted.has(finding.id)) : defaultFixTargets(findings);
    if (!chosen.length || (wanted.size && chosen.length < wanted.size)) return fail("고칠 문제를 이 점검에서 찾지 못했습니다.", 404, "finding_not_found");
    if (chosen.length > MAX_FIX_FINDINGS) return fail(`한 번에 ${MAX_FIX_FINDINGS}건까지 맡길 수 있습니다.`, 400, "invalid_request");
    return Response.json({ cwd, auditId: id, findingIds: chosen.map((finding) => finding.id), prompt: buildFixPrompt(result.audit, chosen) } satisfies FixPromptResponse);
  });
}
