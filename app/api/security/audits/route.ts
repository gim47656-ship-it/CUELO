import { isApiRequestAllowed, readJsonObject, rejectUntrustedJsonRequest } from "@/lib/request-security";
import { withProject } from "@/lib/security-audit/request";
import { listAudits, startAudit } from "@/lib/security-audit/runner";
import { AUDIT_MODES, type AccessControlInput, type AuditMode } from "@/lib/security-audit/types";

export const dynamic = "force-dynamic";

/** GET /api/security/audits?cwd= lists the project's audits, newest first. */
export async function GET(req: Request) {
  if (!isApiRequestAllowed(req)) return Response.json({ error: "Untrusted API request" }, { status: 403 });
  return withProject(new URL(req.url).searchParams.get("cwd"), async (cwd) => Response.json({ audits: await listAudits(cwd) }));
}

function readAccessControl(value: unknown): AccessControlInput | null {
  if (value === null || typeof value !== "object") return null;
  const { headerA, headerB, urls } = value as Record<string, unknown>;
  return typeof headerA === "string" && typeof headerB === "string" && Array.isArray(urls) && urls.every((url) => typeof url === "string")
    ? { headerA, headerB, urls }
    : null;
}

/**
 * POST { cwd, mode, approved?, accessControl?, rerunOf? } starts an audit of the saved scope. Active needs
 * `approved`; `rerunOf` names the audit to repeat and is refused when the scope has changed since.
 */
export async function POST(req: Request) {
  const rejected = rejectUntrustedJsonRequest(req);
  if (rejected) return rejected;
  const body = await readJsonObject(req);
  const mode = body?.mode as AuditMode;
  if (!body || !AUDIT_MODES.includes(mode)) return Response.json({ error: "점검 모드를 골라 주세요." }, { status: 400 });
  if (mode === "active" && body.approved !== true) return Response.json({ error: "active 점검은 보낼 요청을 확인하고 승인해야 시작합니다." }, { status: 400 });
  const rerunOf = typeof body.rerunOf === "string" ? body.rerunOf : null;
  return withProject(body.cwd, async (cwd) => Response.json({ audit: await startAudit(cwd, mode, readAccessControl(body.accessControl), rerunOf) }, { status: 202 }));
}
