import { NextResponse } from "next/server";
import { listOAuthAccounts } from "@/lib/oauth-accounts";
import { resolveOAuthLoginId } from "@/lib/provider-listing-runtime";
import { isApiRequestAllowed } from "@/lib/request-security";

export const dynamic = "force-dynamic";

/** GET -> { accounts }: the provider's signed-in accounts, never their tokens. */
export async function GET(req: Request, { params }: { params: Promise<{ provider: string }> }) {
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  const { provider } = await params;
  if (!resolveOAuthLoginId(provider)) return NextResponse.json({ error: `Unknown provider: ${provider}` }, { status: 400 });
  return NextResponse.json({ accounts: await listOAuthAccounts(provider) }, { headers: { "Cache-Control": "no-store" } });
}
