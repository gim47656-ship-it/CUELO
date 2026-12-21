import { NextResponse, type NextRequest } from "next/server";
import { rejectUnauthorizedRequest } from "@/lib/api-request-guard";

export async function proxy(request: NextRequest) {
  return await rejectUnauthorizedRequest(request, request.nextUrl.pathname) ?? NextResponse.next();
}

/**
 * `/api/attachments` (the streaming upload) is left out on purpose: Next buffers the whole body of
 * every request the proxy sees, so the route runs `rejectUnauthorizedRequest` itself before it reads
 * the body. Its sub-routes, such as `/api/attachments/draft`, still pass through here.
 *
 * `/audio` and `/stickers` are matched because the proxy runs before `public/` and before the
 * `next.config.ts` fallback rewrite to `/api/asset-pack`, which never sees the original path.
 */
export const config = {
  matcher: ["/", "/recover", "/audio/:path*", "/stickers/:path*", "/api", "/api/:path((?!attachments$).*)"],
};
