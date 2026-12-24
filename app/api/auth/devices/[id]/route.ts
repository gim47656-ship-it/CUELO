import { NextResponse } from "next/server";
import { revokeDevice } from "@/lib/device-auth";
import { isApiRequestAllowed } from "@/lib/request-security";

export const dynamic = "force-dynamic";

/** DELETE -> revoke the device's token at once and end its open event streams. */
export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  const headers = { "Cache-Control": "no-store" };
  try {
    return revokeDevice((await params).id)
      ? NextResponse.json({ ok: true }, { headers })
      : NextResponse.json({ error: "Device not found" }, { status: 404, headers });
  } catch (error) {
    console.error("[device-auth] cannot revoke a device:", error);
    return NextResponse.json({ error: "The device could not be revoked." }, { status: 500, headers });
  }
}
