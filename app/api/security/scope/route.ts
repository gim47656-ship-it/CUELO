import { isApiRequestAllowed, readJsonObject, rejectUntrustedJsonRequest } from "@/lib/request-security";
import { fail, withProject } from "@/lib/security-audit/request";
import { loadScope, saveScope } from "@/lib/security-audit/store";

export const dynamic = "force-dynamic";

/** GET /api/security/scope?cwd= returns the project's cuelo-security.json, or a draft when there is none. */
export async function GET(req: Request) {
  if (!isApiRequestAllowed(req)) return fail("Untrusted API request", 403, "access_denied");
  return withProject(new URL(req.url).searchParams.get("cwd"), async (cwd) => Response.json(await loadScope(cwd)));
}

/** PUT { cwd, scope, revision, attested } saves it. `revision` is the one GET returned. */
export async function PUT(req: Request) {
  const rejected = rejectUntrustedJsonRequest(req);
  if (rejected) return rejected;
  const body = await readJsonObject(req);
  if (!body) return fail("Invalid request", 400, "invalid_request");
  const revision = typeof body.revision === "string" ? body.revision : null;
  return withProject(body.cwd, async (cwd) => Response.json(await saveScope(cwd, body.scope, revision, body.attested === true)));
}
