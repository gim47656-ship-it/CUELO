import { NextResponse } from "next/server";
import { listDevices } from "@/lib/device-auth";
import { isApiRequestAllowed } from "@/lib/request-security";

export const dynamic = "force-dynamic";

/** GET -> { devices }: paired devices, never their tokens or hashes. */
export async function GET(req: Request) {
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  try {
    return NextResponse.json({ devices: listDevices() }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("[device-auth] cannot list devices:", error);
    return NextResponse.json({ error: "The device list could not be read." }, { status: 500, headers: { "Cache-Control": "no-store" } });
  }
}
