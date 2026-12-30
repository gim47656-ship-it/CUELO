import { MAIN_PRESETS } from "@/lib/hanse-resource-client";
import { buildApiKeyProviderList, buildOAuthProviderList } from "@/lib/provider-listing";
import { collectProviderListingInputs } from "@/lib/provider-listing-runtime";

export const dynamic = "force-dynamic";

const presetProviders = new Set(MAIN_PRESETS.map(preset => preset.provider));

// Providers that accept an API key, including dual-auth ones such as anthropic —
// see lib/provider-listing.ts for why membership is capability-based.
export async function GET(request: Request) {
  const summary = new URL(request.url).searchParams.get("view") === "connections";
  const inputs = await collectProviderListingInputs(summary ? presetProviders : undefined);
  const providers = buildApiKeyProviderList(inputs);
  if (!summary) return Response.json({ providers });

  // Read both methods from the same snapshot. An unlisted provider is unknown, not disconnected.
  const connections = new Map(providers.map(provider => [provider.id, provider.configured]));
  for (const provider of buildOAuthProviderList(inputs)) {
    connections.set(provider.id, provider.loggedIn || connections.get(provider.id) === true);
  }
  return Response.json({ connections: Object.fromEntries(connections) }, { headers: { "Cache-Control": "no-store" } });
}
