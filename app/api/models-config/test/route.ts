import { NextResponse } from "next/server";
import { mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { AuthStorage, completeSimple, type AssistantMessage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent";
import { canonicalBaseUrl, ModelAuthRejectedError, resolveModelRequestAuth } from "@/lib/model-discovery-auth";
import { assertOutboundUrl, createPinnedFetch, isWithinScope, OutboundBlockedError } from "@/lib/outbound-http";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";

export const dynamic = "force-dynamic";

const TEST_TIMEOUT_MS = 20_000;

/**
 * Protocols whose provider routes every HTTP request through `options.fetch`.
 * Others (Bedrock's AWS transport, Cursor's HTTP/2 channel, CLI bridges) would
 * bypass the vetted connection, so they are not probed from here.
 */
const FETCH_ROUTED_APIS = new Set([
  "anthropic-messages",
  "openai-completions",
  "openai-responses",
  "azure-openai-responses",
  "google-generative-ai",
  "ollama-chat",
]);

/** Fields resolved as credentials or transport choices; the request supplies them separately. */
const UNTRUSTED_FIELDS = ["apiKey", "headers", "auth", "transport", "preferWebsockets"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function withoutUntrustedFields(value: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...value };
  for (const field of UNTRUSTED_FIELDS) delete copy[field];
  return copy;
}

/** Path of the first `!command` string anywhere in a submitted config, which no scratch resolver may see. */
function commandValuePath(value: unknown, path: string): string | undefined {
  if (typeof value === "string") return value.trimStart().startsWith("!") ? path : undefined;
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = commandValuePath(item, `${path}[${index}]`);
      if (found) return found;
    }
  } else if (isRecord(value)) {
    for (const [key, item] of Object.entries(value)) {
      const found = commandValuePath(item, `${path}.${key}`);
      if (found) return found;
    }
  }
  return undefined;
}

/** The scratch registry shapes one Model offline and must never reach the network. */
const noNetwork = () => Promise.reject(new Error("The model test registry does not fetch"));

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function getAssistantText(message: AssistantMessage): string {
  return message.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("");
}

export async function POST(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ ok: false, error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json(
      { ok: false, error: "Content-Type must be application/json" },
      { status: 415 },
    );
  }

  let tempDir: string | undefined;
  let scratchAuth: AuthStorage | undefined;

  try {
    const body = await req.json() as { providerName?: unknown; provider?: unknown; model?: unknown };
    const providerName = typeof body.providerName === "string" ? body.providerName.trim() : "";
    if (!providerName) return NextResponse.json({ ok: false, error: "providerName is required" }, { status: 400 });
    if (!isRecord(body.provider)) return NextResponse.json({ ok: false, error: "provider is required" }, { status: 400 });
    if (!isRecord(body.model)) return NextResponse.json({ ok: false, error: "model is required" }, { status: 400 });

    const modelId = typeof body.model.id === "string" ? body.model.id.trim() : "";
    if (!modelId) return NextResponse.json({ ok: false, error: "Model ID is required" }, { status: 400 });

    const scratchProvider = {
      ...withoutUntrustedFields(body.provider),
      auth: "none",
      models: [{ ...withoutUntrustedFields(body.model), id: modelId }],
    };
    const commandPath = commandValuePath(scratchProvider, "provider");
    if (commandPath) {
      return NextResponse.json({ ok: false, error: `${commandPath} is a command; commands are never run from the web models editor` }, { status: 400 });
    }

    tempDir = await mkdtemp(join(tmpdir(), "cuelo-model-test-"));
    const modelsPath = join(tempDir, "models.json");
    await writeFile(modelsPath, JSON.stringify({ providers: { [providerName]: scratchProvider } }, null, 2), "utf8");

    // The scratch registry only shapes the Model; it gets its own in-memory
    // AuthStorage so it neither reads nor reconfigures the process one.
    scratchAuth = await AuthStorage.create(":memory:");
    const registry = new ModelRegistry(scratchAuth, modelsPath, { fetch: noNetwork });
    await registry.refresh("offline");
    const loadError = registry.getError();
    if (loadError) return NextResponse.json({ ok: false, error: loadError.message });

    const model = registry.find(providerName, modelId);
    if (!model) return NextResponse.json({ ok: false, error: `Model not found: ${providerName}/${modelId}` });
    if (!FETCH_ROUTED_APIS.has(model.api)) {
      return NextResponse.json({ ok: false, error: `Connection test is not available for the ${model.api} protocol` });
    }

    const auth = await resolveModelRequestAuth(providerName, body.provider, { ...body.model, id: modelId });
    if (!auth.apiKey) return NextResponse.json({ ok: false, error: `No API key found for "${providerName}"` });
    // The SDK sends to the model's base URL; saved credentials are bound to the
    // exact provider base URL, typed ones at least to its origin and path.
    const modelScope = canonicalBaseUrl(model.baseUrl);
    if (!modelScope || !isWithinScope(modelScope, auth.scope)
      || (auth.savedCredentials && modelScope.toString() !== auth.scope.toString())) {
      return NextResponse.json({ ok: false, error: "The model base URL must match the provider base URL" }, { status: 400 });
    }
    await assertOutboundUrl(auth.scope, "allow-private", { signal: AbortSignal.timeout(TEST_TIMEOUT_MS) });
    const controller = new AbortController();
    let blocked: OutboundBlockedError | undefined;
    // A refused hop aborts the probe; the SDK would otherwise retry it as a network error.
    const pinnedFetch = createPinnedFetch({
      policy: "allow-private",
      scope: auth.scope,
      onBlocked: (error) => {
        blocked ??= error;
        controller.abort(error);
      },
    });
    const timeout = setTimeout(() => controller.abort(), TEST_TIMEOUT_MS);
    let status: number | undefined;
    const startedAt = Date.now();

    try {
      const message = await completeSimple(model, {
        messages: [{
          role: "user",
          content: "Reply with OK only.",
          timestamp: Date.now(),
        }],
      }, {
        apiKey: auth.apiKey,
        headers: auth.headers,
        fetch: pinnedFetch,
        preferWebsockets: false,
        maxTokens: 16,
        // A connectivity probe should fail fast rather than sit through a
        // provider-requested backoff.
        maxRetryDelayMs: 0,
        cacheRetention: "none",
        signal: controller.signal,
        onResponse: (response) => { status = response.status; },
      });

      const latencyMs = Date.now() - startedAt;
      if (blocked) return NextResponse.json({ ok: false, error: blocked.message, latencyMs });
      if (pinnedFetch.calls === 0 && message.stopReason !== "aborted") {
        return NextResponse.json({ ok: false, error: "The provider did not use the vetted connection", latencyMs });
      }
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        return NextResponse.json({
          ok: false,
          error: message.errorMessage ?? (controller.signal.aborted ? "Test timed out" : "Model returned an error"),
          latencyMs,
          status,
        });
      }

      return NextResponse.json({
        ok: true,
        latencyMs,
        status,
        responseText: getAssistantText(message).slice(0, 300),
      });
    } finally {
      clearTimeout(timeout);
    }
  } catch (error) {
    if (error instanceof ModelAuthRejectedError || error instanceof OutboundBlockedError) {
      return NextResponse.json({ ok: false, error: error.message }, { status: 400 });
    }
    if (error instanceof DOMException && error.name === "TimeoutError") {
      return NextResponse.json({ ok: false, error: "Test timed out" }, { status: 504 });
    }
    return NextResponse.json({ ok: false, error: errorMessage(error) }, { status: 500 });
  } finally {
    scratchAuth?.close();
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  }
}
