import { isApiRequestAllowed } from "@/lib/request-security";
import { withProject } from "@/lib/security-audit/request";
import { cancelAudit, getAudit } from "@/lib/security-audit/runner";

export const dynamic = "force-dynamic";

type Context = { params: Promise<{ id: string }> };

/** GET ?cwd= returns one audit and, once it has ended, its report.md. */
export async function GET(req: Request, { params }: Context) {
  if (!isApiRequestAllowed(req)) return Response.json({ error: "Untrusted API request" }, { status: 403 });
  const { id } = await params;
  return withProject(new URL(req.url).searchParams.get("cwd"), async (cwd) => {
    const result = await getAudit(cwd, id);
    return result ? Response.json(result) : Response.json({ error: "점검 기록을 찾지 못했습니다." }, { status: 404 });
  });
}

/** DELETE ?cwd= stops a running audit. Its results so far stay on disk. */
export async function DELETE(req: Request, { params }: Context) {
  if (!isApiRequestAllowed(req)) return Response.json({ error: "Untrusted API request" }, { status: 403 });
  const { id } = await params;
  return withProject(new URL(req.url).searchParams.get("cwd"), async (cwd) => (
    await cancelAudit(cwd, id)
      ? Response.json({ ok: true })
      : Response.json({ error: "진행 중인 점검이 아닙니다." }, { status: 409 })
  ));
}
