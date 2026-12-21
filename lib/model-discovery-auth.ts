import { join } from "path";
import { getAgentDir, kNoAuth } from "@oh-my-pi/pi-coding-agent";
import { $envExact } from "@oh-my-pi/pi-utils";
import { ModelsConfigFile } from "@oh-my-pi/pi-coding-agent/config/models-config";
import { getOmpRuntime } from "./omp-runtime";

/**
 * Credentials for a provider config submitted from the models editor.
 *
 * The request body is untrusted: its values are sent exactly as typed. A
 * `!command` is never run by these routes, whether it comes from the request
 * or from the saved config. Saved credentials (AuthStorage keys, saved key
 * config, and environment-variable names the request repeats unchanged from
 * `models.yml`) are used only when the submitted base URL is canonically the
 * provider's saved base URL in both the process registry and `models.yml`.
 */
export interface ModelRequestAuth {
  /** The credential, `kNoAuth` for a keyless provider, or undefined when none applies. */
  apiKey?: string;
  headers: Record<string, string>;
  /** Canonical base URL; every request for this provider must stay inside it. */
  scope: URL;
  /** Whether saved credentials were eligible (submitted URL matches the saved one). */
  savedCredentials: boolean;
}

export class ModelAuthRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelAuthRejectedError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

/**
 * Canonical form used to bind credentials to a destination: scheme, host,
 * effective port and path (trailing and repeated slashes folded, dot segments
 * resolved by URL parsing) plus query. Returns undefined for unusable URLs.
 */
export function canonicalBaseUrl(raw: string): URL | undefined {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return undefined;
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) return undefined;
  url.hash = "";
  url.pathname = url.pathname.replace(/\/{2,}/g, "/").replace(/\/+$/, "") || "/";
  return url;
}

function sameDestination(a: URL, b: URL): boolean {
  return a.origin === b.origin && a.pathname === b.pathname && a.search === b.search;
}

const COMMANDS_REFUSED = "commands are never run from the web models editor";

function isCommandValue(value: string): boolean {
  return value.trimStart().startsWith("!");
}

function isEnvName(value: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(value) && $envExact(value) !== undefined;
}

/**
 * One submitted value. Commands are refused even when models.yml holds the
 * same command. An environment-variable name resolves only when `savedRaw`
 * (the unchanged models.yml value at the saved base URL) names it too;
 * anything else is sent exactly as typed.
 */
function bindValue(label: string, value: string, savedRaw: string | undefined, providerName: string): string {
  if (isCommandValue(value)) throw new ModelAuthRejectedError(`${label} is a command; ${COMMANDS_REFUSED}`);
  if (!isEnvName(value)) return value;
  if (savedRaw === value) return $envExact(value) || value;
  throw new ModelAuthRejectedError(
    `${label} names an environment variable; environment credentials are only sent to the saved base URL for "${providerName}"`,
  );
}

function savedProviderConfig(providerName: string): Record<string, unknown> | undefined {
  try {
    const config = ModelsConfigFile.relocate(join(getAgentDir(), "models.yml")).load() as { providers?: unknown } | null;
    const providers = isRecord(config?.providers) ? config.providers : undefined;
    const provider = providers?.[providerName];
    return isRecord(provider) ? provider : undefined;
  } catch {
    return undefined;
  }
}

function bindHeaders(submitted: unknown, savedRaw: unknown, providerName: string): Record<string, string> {
  const saved = stringRecord(savedRaw);
  return Object.fromEntries(Object.entries(stringRecord(submitted)).map(([name, value]) => [
    name,
    bindValue(`Header "${name}"`, value, saved[name], providerName),
  ]));
}

export async function resolveModelRequestAuth(
  providerName: string,
  provider: Record<string, unknown>,
  model?: Record<string, unknown> & { id: string },
): Promise<ModelRequestAuth> {
  const scope = canonicalBaseUrl(typeof provider.baseUrl === "string" ? provider.baseUrl : "");
  if (!scope) throw new ModelAuthRejectedError("Base URL is invalid");

  const { modelRegistry } = await getOmpRuntime();
  // Saved credentials come from two snapshots: the process registry (stored
  // keys, saved key config) and models.yml (raw header values). Each one that
  // names a base URL must name this one, so a stale registry or an edited file
  // can never vouch for the other's credentials.
  const savedConfig = savedProviderConfig(providerName);
  const savedUrls = [modelRegistry.getProviderBaseUrl(providerName), savedConfig?.baseUrl]
    .filter((url): url is string => typeof url === "string");
  const trusted = savedUrls.length > 0 && savedUrls.every((url) => {
    const saved = canonicalBaseUrl(url);
    return saved !== undefined && sameDestination(scope, saved);
  });
  const saved = trusted ? savedConfig : undefined;

  let apiKey: string | undefined;
  const submittedKey = typeof provider.apiKey === "string" ? provider.apiKey : "";
  if (provider.auth === "none") {
    apiKey = kNoAuth;
  } else if (submittedKey.trim() && !(trusted && saved?.apiKey === submittedKey && !isCommandValue(submittedKey))) {
    apiKey = bindValue("API key", submittedKey, undefined, providerName);
  } else if (trusted) {
    // The registry resolves the saved key (stored login, env name or literal);
    // a command-backed saved key would run here, so it is refused instead.
    if (modelRegistry.hasCommandBackedApiKey(providerName)) {
      throw new ModelAuthRejectedError(`The saved API key for "${providerName}" is a command; ${COMMANDS_REFUSED}`);
    }
    apiKey = await modelRegistry.getApiKeyForProvider(providerName, undefined, { baseUrl: String(provider.baseUrl).trim() });
  }

  const headers = bindHeaders(provider.headers, saved?.headers, providerName);
  if (model) {
    const savedModel = Array.isArray(saved?.models)
      ? saved.models.find((entry): entry is Record<string, unknown> => isRecord(entry) && entry.id === model.id)
      : undefined;
    Object.assign(headers, bindHeaders(model.headers, savedModel?.headers, providerName));
  }

  return { ...(apiKey ? { apiKey } : {}), headers, scope, savedCredentials: trusted };
}
