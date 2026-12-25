import { NextResponse } from "next/server";
import { signOutOAuthAccount } from "@/lib/oauth-accounts";
import { resolveOAuthLoginId } from "@/lib/provider-listing-runtime";
import { isApiRequestAllowed } from "@/lib/request-security";

export const dynamic = "force-dynamic";

/**
 * DELETE -> sign out this one account and leave the provider's others signed in.
 *
 * A path of its own rather than an option of `POST /api/auth/logout/<provider>`: a server without this
 * route answers 404, where it would ignore the option and sign out every account.
 */
export async function DELETE(req: Request, { params }: { params: Promise<{ provider: string; credentialId: string }> }) {
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  const { provider, credentialId } = await params;
  if (!resolveOAuthLoginId(provider)) return NextResponse.json({ error: `Unknown provider: ${provider}` }, { status: 400 });
  if (!/^[1-9]\d{0,14}$/.test(credentialId)) return NextResponse.json({ error: "Invalid account id" }, { status: 400 });
  const { removed, signOutFailed } = await signOutOAuthAccount(provider, Number(credentialId));
  if (!removed) return NextResponse.json({ error: "Account not found" }, { status: 404 });
  return NextResponse.json({ ok: true, ...(signOutFailed && { signOutFailed }) });
}
