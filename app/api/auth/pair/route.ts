import { NextResponse } from "next/server";
import { serverVersion, type PairingCodeResponse } from "@/lib/client-contract";
import { issuePairingCode } from "@/lib/device-auth";
import { getRequestOrigin, isApiRequestAllowed } from "@/lib/request-security";

export const dynamic = "force-dynamic";

/** POST -> a one-time code a signed-in client shows as a QR code. `hostHint` is the address this request used. */
export async function POST(req: Request) {
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  return NextResponse.json(
    { ...issuePairingCode(), hostHint: getRequestOrigin(req) ?? "", version: serverVersion() } satisfies PairingCodeResponse,
    { headers: { "Cache-Control": "no-store" } },
  );
}
