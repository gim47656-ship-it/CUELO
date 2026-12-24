import { NextResponse, type NextRequest } from "next/server";
import { guardRequest } from "@/lib/api-request-guard";

export async function proxy(request: NextRequest) {
  const { rejection, setCookie, corsHeaders } = await guardRequest(request, request.nextUrl.pathname);
  if (rejection) return rejection;
  const response = NextResponse.next();
  for (const [name, value] of Object.entries(corsHeaders ?? {})) response.headers.append(name, value);
  if (setCookie) response.headers.append("Set-Cookie", setCookie);
  return response;
}

/**
 * `/api/attachments` (the streaming upload) is left out on purpose: Next buffers the whole body of
 * every request the proxy sees, so the route runs `guardRequest` itself before it reads
 * the body. Its sub-routes, such as `/api/attachments/draft`, still pass through here.
 */
export const config = {
  matcher: ["/", "/recover", "/api", "/api/:path((?!attachments$).*)"],
};
