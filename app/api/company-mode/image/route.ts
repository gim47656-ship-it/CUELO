import { NextResponse } from "next/server";
import { clearImage, companyModeOn, maskImage } from "@/lib/harness-contracts/company-mask";
import { validateAgentImages } from "@/lib/image-attachments";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST { data, mimeType } -> { data, mimeType, masked, review }: the copy of an image that may be sent. */
export async function POST(req: Request) {
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  if (!hasJsonContentType(req)) return NextResponse.json({ error: "application/json body required" }, { status: 415 });
  const body = await req.json().catch(() => undefined) as { data: string; mimeType: string } | undefined;
  const invalid = validateAgentImages([{ ...body, type: "image" }]);
  if (!body || invalid) return NextResponse.json({ error: invalid ?? "Malformed JSON body" }, { status: 400 });
  if (!companyModeOn()) return NextResponse.json({ data: body.data, mimeType: body.mimeType, masked: 0, review: false });
  const { data, mimeType, masked, review, failed } = await maskImage(body, req.signal);
  // The composer shows this copy, so sending it asks nothing more. One that could not be checked still stops its first send.
  if (!failed) clearImage(data);
  return NextResponse.json({ data, mimeType, masked, review }, { headers: { "Cache-Control": "no-store" } });
}
