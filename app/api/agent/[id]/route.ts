import { requestEffect, RequestEffect, RequestFact, Route } from "@/lib/native/agent";
import { NextResponse } from "next/server";
import { resolveSessionPath } from "@/lib/session-reader";
import { startRpcSession, getRpcSession } from "@/lib/rpc-manager";
import { readAgentRequest } from "@/lib/agent-request";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { getUpdateMutationBlock, type UpdateMutationBlock, UpdateTurnAdmissionError } from "@/lib/update-maintenance";

function updateDrainingResponse(maintenance: UpdateMutationBlock) {
  return NextResponse.json({
    error: `CUELO update ${maintenance.phase}`,
    code: "update_draining",
    accepted: false,
    requestId: maintenance.requestId,
  }, { status: 503 });
}

// NextResponse.json creates an intermediate Response whose body is then
// rewrapped. Keep Bun's JSON content type and the NextResponse contract
// without constructing two responses for every status poll.
function success<T>(data: T, timing?: string): NextResponse<T> {
  return new NextResponse<T>(JSON.stringify(data), { headers: {
    "Content-Type": "application/json;charset=utf-8",
    ...(timing ? { "Server-Timing": timing } : {}),
  } });
}

// POST /api/agent/[id] - Send a command to an existing session
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }
  const maintenance = getUpdateMutationBlock();
  if (maintenance) return updateDrainingResponse(maintenance);

  const requestStarted = performance.now();
  const { id } = await params;
  let commandType: string | undefined;
  let promptAccepted = false;

  try {
    const read = await readAgentRequest(req);
    if (!read.ok) return read.response;
    const body = read.body;
    commandType = body.type;

    let session = getRpcSession(id);
    let effect = requestEffect(Route.Command, RequestEffect.Done, session?.isAlive() ? RequestFact.Live : 0);
    if (effect === RequestEffect.Resolve) {
      const file = await resolveSessionPath(id);
      effect = requestEffect(Route.Command, effect, file ? RequestFact.Found : 0);
      if (effect === RequestEffect.Missing || !file) {
        return NextResponse.json({
          error: "Session not found",
          ...(body.type === "prompt" ? { code: "prompt_rejected", accepted: false } : {}),
        }, { status: 404 });
      }
      ({ session } = await startRpcSession(id, file, undefined));
      effect = requestEffect(Route.Command, effect, RequestFact.Live);
    }
    if (effect !== RequestEffect.Send || !session) throw new Error("Unexpected command action");
    const sessionReady = performance.now();
    const result = await session.send(body);
    promptAccepted = body.type === "prompt";

    const completed = performance.now();
    return success({ success: true, data: result },
      `session_prepare;dur=${(sessionReady - requestStarted).toFixed(2)}, command_accept;dur=${(completed - sessionReady).toFixed(2)}, request;dur=${(completed - requestStarted).toFixed(2)}`);
  } catch (error) {
    if (error instanceof UpdateTurnAdmissionError) return updateDrainingResponse(error.maintenance);
    return NextResponse.json({
      error: error instanceof Error ? error.message : String(error),
      ...(commandType === "prompt" && !promptAccepted
        ? { code: "prompt_rejected", accepted: false }
        : {}),
    }, { status: 500 });
  }
}

// GET /api/agent/[id] - Get current agent state
export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  try {
    const session = getRpcSession(id);
    const effect = requestEffect(Route.State, RequestEffect.Done, session?.isAlive() ? RequestFact.Live : 0);
    if (effect === RequestEffect.Done || !session) {
      return success({ running: false });
    }

    const contextOnly = new URL(req.url).searchParams.get("view") === "context";
    const state = await session.send({ type: "get_state", contextOnly });
    return success({ running: true, state });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
