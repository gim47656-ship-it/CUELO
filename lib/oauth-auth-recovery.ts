import { ModelRegistry } from "@oh-my-pi/pi-coding-agent";
import { oauthAccountKey, type Api, type AuthApiKeyOptions, type Model, type ResolvedApiKey, type SessionsApi } from "@oh-my-pi/pi-ai";
import { MAIN_PRESETS } from "./hanse-resource-client";

// Only an SDK tombstone with a definitive grant or token verdict qualifies. A bare
// 401, a policy refusal, a user logout or a usage block does not authorize a switch.
function revokedGrant(cause: string): boolean {
  const reason = cause.trim();
  if (/\b(?:admin(?:istrator)?|manual(?:ly)?|logout|log(?:ged)? out|sign(?:ed)? out|policy|forbidden|access_denied|permission denied|cancel(?:led|ed)?)\b/i.test(reason)) return false;
  if (/^(?:upstream reported invalidated OAuth token|OAuth token has been revoked|token_invalidated|token_revoked|invalid_grant)$/i.test(reason)) return true;
  return /^(?:oauth refresh failed:|401\b)/i.test(reason)
    && /\b(?:token_invalidated|token_revoked|refresh_token_reused|invalid_grant|invalidated oauth token|token (?:has been |was )?(?:invalidated|revoked))\b/i.test(reason);
}

/** The providers whose presets name two accounts by stored seat. */
const SEATS = MAIN_PRESETS.filter((entry) => entry.oauthPosition !== undefined);

type SessionCredential = NonNullable<ReturnType<NonNullable<SessionsApi["sticky"]>>>;
// The local SDK exposes exactPin even after the row disappears. Remote backends
// may not; without that identity and probe cleanup we leave SDK errors alone.
type Affinity = SessionsApi & {
  exactPin?(provider: string, sessionId: string): SessionCredential | undefined;
  clear?(provider: string, sessionId: string): void;
};
type ExactPin = Pick<SessionCredential, "credentialId" | "exactLabel" | "pinGeneration">;
type PinSnapshot = ExactPin & { credentialId: number; exactLabel: string; wasActive: boolean };
type LookupOptions = Pick<AuthApiKeyOptions, "modelId" | "baseUrl" | "signal" | "serviceTier" | "accountIds">;

const samePin = (a: ExactPin, b: ExactPin) =>
  a.credentialId === b.credentialId && a.exactLabel === b.exactLabel && a.pinGeneration === b.pinGeneration;

/** Recover at the credential boundary, never by replaying a tool or a model request. */
export class OAuthRecoveryRegistry extends ModelRegistry {
  override async getApiKey(
    model: Model<Api>,
    sessionId?: string,
    options?: { signal?: AbortSignal },
  ): Promise<string | undefined> {
    const before = sessionId && this.#snapshot(model.provider, sessionId);
    try {
      return await super.getApiKey(model, sessionId, options);
    } catch (error) {
      const lookup = {
        modelId: model.id, baseUrl: model.baseUrl, signal: options?.signal,
        accountIds: model.accountAccess && Object.keys(model.accountAccess),
      };
      if (!before || !sessionId) throw error;
      const expected = await this.#recover(model.provider, sessionId, before, lookup, error);
      if (!this.#stillSelected(model.provider, sessionId, expected, lookup.signal)) throw error;
      return super.getApiKey(model, sessionId, options);
    }
  }

  override async getApiKeyWithCredentialForProvider(
    provider: string,
    sessionId?: string,
    options?: AuthApiKeyOptions,
  ): Promise<ResolvedApiKey | undefined> {
    const before = sessionId && this.#snapshot(provider, sessionId);
    try {
      return await super.getApiKeyWithCredentialForProvider(provider, sessionId, options);
    } catch (error) {
      if (!sessionId || !before) throw error;
      // Never send a rejected token or force-refresh hints to the replacement.
      const { modelId, baseUrl, signal, serviceTier, accountIds } = options ?? {};
      const clean = { modelId, baseUrl, signal, serviceTier, accountIds };
      const expected = await this.#recover(provider, sessionId, before, clean, error);
      if (!this.#stillSelected(provider, sessionId, expected, signal)) throw error;
      return super.getApiKeyWithCredentialForProvider(provider, sessionId, clean);
    }
  }

  #snapshot(provider: string, sessionId: string): PinSnapshot | undefined {
    if (!SEATS.some((entry) => entry.provider === provider)) return undefined;
    const sessions: Affinity = this.authStorage.sessions;
    const pin = sessions.exactPin?.(provider, sessionId);
    if (!pin?.exactLabel || pin.credentialId === undefined) return undefined;
    return {
      credentialId: pin.credentialId, exactLabel: pin.exactLabel, pinGeneration: pin.pinGeneration,
      wasActive: pin.index >= 0,
    };
  }

  // Check again in the caller's synchronous continuation, immediately before SDK resolution.
  #stillSelected(provider: string, sessionId: string, expected: PinSnapshot | false, signal?: AbortSignal): boolean {
    if (!expected || signal?.aborted) return false;
    const pin = this.#snapshot(provider, sessionId);
    return !!pin?.wasActive && samePin(pin, expected);
  }

  async #recover(provider: string, sessionId: string, before: PinSnapshot, options: LookupOptions, error: unknown): Promise<PinSnapshot | false> {
    const { signal } = options;
    if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) return false;
    const { credentials, sessions, oauth } = this.authStorage;
    await credentials.reload();
    const seats = SEATS.filter((seat) => seat.provider === provider);
    const original = credentials.oauthSeatIds(provider).indexOf(before.credentialId);
    if (!seats.some((seat) => seat.alias === before.exactLabel && seat.oauthPosition === original)) return false;
    const current = this.#snapshot(provider, sessionId);
    if (!current || signal?.aborted) return false;
    if (current.wasActive && samePin(current, before)) return !before.wasActive && current;

    const revoked = (await credentials.listDisabled(provider, signal)).some(
      (row) => row.id === before.credentialId && row.provider === provider && row.type === "oauth" && revokedGrant(row.cause),
    );
    if (!revoked || signal?.aborted) return false;
    const seat = seats.find((entry) => entry.oauthPosition !== original);
    if (!seat) return false;
    const target = oauth.accounts(provider, sessionId).find((account) => account.position === seat.oauthPosition);
    if (!target || target.credentialId === before.credentialId) return false;
    const id = target.credentialId;
    const key = oauthAccountKey(target);
    const eligible = () => {
      const access = options.modelId ? this.find(provider, options.modelId)?.accountAccess : undefined;
      return sessions.permits(provider, sessionId, id)
        && (!options.accountIds?.length || (!!key && options.accountIds.includes(key)))
        && (!access || (!!key && Object.hasOwn(access, key)));
    };
    if (!eligible()) return false;

    // Another caller may finish while the SDK checks plan, blocks and refresh.
    // Never clear a real pin, or resolve unpinned if a user changed it meanwhile.
    const isTarget = (pin: PinSnapshot) => pin.wasActive && pin.credentialId === id && pin.exactLabel === seat.alias;
    const pin = this.#snapshot(provider, sessionId);
    if (!pin) return false;
    if (!samePin(pin, before)) return isTarget(pin) && pin;
    if (pin.wasActive) return pin;
    if (!(await this.#canServe(provider, id, seat.alias, options))) return false;
    const latest = this.#snapshot(provider, sessionId);
    if (!latest || signal?.aborted || !eligible()) return false;
    if (!samePin(latest, before)) return isTarget(latest) && latest;
    if (latest.wasActive) return latest;
    const ids = credentials.oauthSeatIds(provider);
    if (ids[original] !== before.credentialId || seat.oauthPosition === undefined || ids[seat.oauthPosition] !== id) return false;
    if (!sessions.pin(provider, sessionId, id, { exactLabel: seat.alias })) return false;
    const selected = this.#snapshot(provider, sessionId);
    return !!selected && isTarget(selected) && selected;
  }

  async #canServe(
    provider: string,
    credentialId: number,
    exactLabel: string,
    options: LookupOptions,
  ): Promise<boolean> {
    const affinity: Affinity = this.authStorage.sessions;
    const probeId = `cuelo-auth-recovery:${crypto.randomUUID()}`;
    if (!affinity.clear || !affinity.pin(provider, probeId, credentialId, { exactLabel })) return false;
    try {
      const resolved = await super.getApiKeyWithCredentialForProvider(provider, probeId, options);
      return resolved?.credentialId === credentialId;
    } catch {
      options.signal?.throwIfAborted();
      return false;
    } finally {
      affinity.clear(provider, probeId);
    }
  }
}
