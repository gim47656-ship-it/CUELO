import { getSidechatService } from "@/lib/services/sidechat-runtime";
import { handleSubagentRequest } from "@/lib/services/subagent-archive-service.mjs";
import { getUsageService } from "@/lib/services/usage-runtime";
import { handleSidecarRequest, type SidecarHandlers } from "@/lib/sidecar-proxy";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type SidecarRouteContext = {
  params: Promise<{ service: string; path: string[] }>;
};

const handlers: SidecarHandlers = {
  resource: (request) => getUsageService().handleUsageRequest(request),
  resourceInternalError: () => getUsageService().internalErrorResult(),
  // The side chat service reads only the JSON body and the abort signal, as its sidecar did.
  sidechat: ({ bodyText, signal }) => getSidechatService().handleAsk(bodyText, signal),
  subagent: (request) => handleSubagentRequest(request),
};

async function handle(request: Request, context: SidecarRouteContext): Promise<Response> {
  const { service, path } = await context.params;
  return handleSidecarRequest(request, service, path, handlers);
}

export async function GET(request: Request, context: SidecarRouteContext): Promise<Response> {
  return handle(request, context);
}

export async function POST(request: Request, context: SidecarRouteContext): Promise<Response> {
  return handle(request, context);
}
