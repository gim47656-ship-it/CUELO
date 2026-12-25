import { NextResponse } from "next/server";
import { invalidateModelsCache } from "@/lib/models-cache";
import { getOmpRuntime, invalidateOmpRuntime } from "@/lib/omp-runtime";
import { isRetiredProvider } from "@/lib/harness-contracts/retired-providers.mjs";
import { readJsonObject, rejectUntrustedJsonRequest } from "@/lib/request-security";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ provider: string }> };

// GET /api/auth/api-key/[provider] — returns auth status (never returns the actual key)
export async function GET(_req: Request, { params }: Params) {
  const { provider } = await params;
  const { modelRegistry, authStorage } = await getOmpRuntime();
  const origin = authStorage.keys.source(provider);
  const models = modelRegistry.getAll().filter((model) => model.provider === provider).length;
  return NextResponse.json({
    provider,
    displayName: provider,
    configured: origin !== undefined,
    source: origin?.kind,
    models,
  });
}

// POST /api/auth/api-key/[provider]  body: { apiKey: string }
export async function POST(req: Request, { params }: Params) {
  const { provider } = await params;
  const rejected = rejectUntrustedJsonRequest(req);
  if (rejected) return rejected;
  // 접은 공급자에는 새 자격 증명을 저장하지 않는다. 이미 저장된 것은 건드리지 않는다.
  if (isRetiredProvider(provider)) {
    return NextResponse.json({ error: `${provider} is no longer offered` }, { status: 410 });
  }
  try {
    const apiKey = (await readJsonObject(req))?.apiKey;
    if (typeof apiKey !== "string" || !apiKey.trim()) {
      return NextResponse.json({ error: "apiKey is required" }, { status: 400 });
    }
    const { modelRegistry, authStorage } = await getOmpRuntime();
    if (!modelRegistry.hasProvider(provider)) {
      return NextResponse.json({ error: `Unknown provider: ${provider}` }, { status: 400 });
    }
    // omp stores one row per credential in `agent.db`; writing through
    // AuthStorage keeps the CLI and CUELO on the same store and lock.
    await authStorage.credentials.set(provider, { type: "api_key", key: apiKey.trim(), source: "login" });
    invalidateModelsCache();
    return NextResponse.json({ success: true });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}

// DELETE /api/auth/api-key/[provider] — removes stored API keys
export async function DELETE(_req: Request, { params }: Params) {
  const { provider } = await params;
  try {
    const { authStorage } = await getOmpRuntime();
    const stored = authStorage.credentials.list(provider);
    if (stored.some((entry) => entry.credential.type === "oauth")) {
      return NextResponse.json(
        { error: `${provider} is authenticated with OAuth, not an API key` },
        { status: 409 },
      );
    }
    await authStorage.credentials.remove(provider);
    invalidateModelsCache();
    invalidateOmpRuntime();
    return NextResponse.json({ success: true });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
