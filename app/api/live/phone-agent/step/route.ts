import { InterpreterTextError } from "@/lib/interpreter-travel";
import { parsePhoneStep, planPhoneStep, STEP_BODY_MAX_BYTES } from "@/lib/phone-agent-step";
import { readBoundedText, rejectUntrustedJsonRequest } from "@/lib/request-security";

export const dynamic = "force-dynamic";

const headers = { "Cache-Control": "no-store" };

/** POST one phone screen and the goal; answers with the next few actions. Keeps nothing between calls. */
export async function POST(req: Request) {
  const rejected = rejectUntrustedJsonRequest(req);
  if (rejected) {
    rejected.headers.set("Cache-Control", headers["Cache-Control"]);
    return rejected;
  }
  const failed = (error: string, status: number) => Response.json({ error }, { status, headers });
  let step: ReturnType<typeof parsePhoneStep>;
  try {
    step = parsePhoneStep(JSON.parse(await readBoundedText(req, STEP_BODY_MAX_BYTES) ?? "null"));
  } catch {
    return failed("bad-request", 400);
  }
  if (!step) return failed("bad-request", 400);
  try {
    return Response.json(await planPhoneStep(step, req.signal), { headers });
  } catch (error) {
    if (req.signal.aborted) return new Response(null, { status: 204, headers });
    if (error instanceof InterpreterTextError) return failed(error.kind, error.status);
    // Model and validation messages only; never the screen itself.
    console.warn("[phone-agent] step failed:", error instanceof Error ? error.message : String(error));
    return failed("live-upstream", 502);
  }
}
