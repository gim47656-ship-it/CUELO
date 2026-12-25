import { isApiRequestAllowed } from "@/lib/request-security";
import { presentAudit } from "@/lib/security-audit/guide";
import { fail, withProject } from "@/lib/security-audit/request";
import { cancelAudit, getAudit } from "@/lib/security-audit/runner";

export const dynamic = "force-dynamic";

type Context = { params: Promise<{ id: string }> };

/** GET ?cwd= returns one audit and, once it has ended, its report.md. */
export async function GET(req: Request, { params }: Context) {
  if (!isApiRequestAllowed(req)) return fail("Untrusted API request", 403, "access_denied");
  const { id } = await params;
  return withProject(new URL(req.url).searchParams.get("cwd"), async (cwd) => {
    const result = await getAudit(cwd, id);
    return result
      ? Response.json({ audit: presentAudit(result.audit), report: result.report })
      : fail("점검 기록을 찾지 못했습니다.", 404, "audit_not_found");
  });
}

/** DELETE ?cwd= stops a running audit. Its results so far stay on disk. */
export async function DELETE(req: Request, { params }: Context) {
  if (!isApiRequestAllowed(req)) return fail("Untrusted API request", 403, "access_denied");
  const { id } = await params;
  return withProject(new URL(req.url).searchParams.get("cwd"), async (cwd) => (
    await cancelAudit(cwd, id)
      ? Response.json({ ok: true })
      : fail("진행 중인 점검이 아닙니다.", 409, "audit_not_running")
  ));
}
