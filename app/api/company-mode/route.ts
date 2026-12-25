import { NextResponse } from "next/server";
import { parseCompanyModePatch } from "@/lib/company-mode";
import { readCompanyMode, writeCompanyMode } from "@/lib/company-mode-server";
import { coverProviders } from "@/lib/harness-contracts/company-mask";
import { getOmpRuntime } from "@/lib/omp-runtime";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/** GET -> CompanyModeSettings. */
export async function GET(req: Request) {
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  try {
    return NextResponse.json(readCompanyMode(), { headers: NO_STORE });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}

/** PATCH { enabled?, words? } -> CompanyModeSettings. Applies from the next model request. */
export async function PATCH(req: Request) {
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  if (!hasJsonContentType(req)) return NextResponse.json({ error: "application/json body required" }, { status: 415 });
  const parsed = parseCompanyModePatch(await req.json().catch(() => undefined));
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  try {
    const saved = writeCompanyMode(parsed.patch);
    coverProviders((await getOmpRuntime()).modelRegistry);
    return NextResponse.json(saved, { headers: NO_STORE });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}
