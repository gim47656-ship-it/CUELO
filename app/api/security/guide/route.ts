import { isApiRequestAllowed } from "@/lib/request-security";
import { securityGuide } from "@/lib/security-audit/guide";
import { fail } from "@/lib/security-audit/request";

export const dynamic = "force-dynamic";

/** GET /api/security/guide returns the names and descriptions of modes, risks and checks, the same for every project. */
export async function GET(req: Request) {
  if (!isApiRequestAllowed(req)) return fail("Untrusted API request", 403, "access_denied");
  return Response.json(securityGuide());
}
