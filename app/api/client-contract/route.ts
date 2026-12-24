import { NextResponse } from "next/server";
import { clientContract } from "@/lib/client-contract";
import { isApiRequestAllowed } from "@/lib/request-security";

export const dynamic = "force-dynamic";

/** GET -> what this server supports. Clients check `capabilities`, not the version string. */
export async function GET(req: Request) {
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  return NextResponse.json(clientContract(), { headers: { "Cache-Control": "no-store" } });
}
