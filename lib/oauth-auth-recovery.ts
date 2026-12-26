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

/** Block scopes that say nothing about quota: sign-in failures and policy refusals. */
const NON_QUOTA_SCOPES = ["auth", "oauth-refresh-failure", "account-policy", "oauth-org-policy"];
/** The settings screen stores "turned off" as a block that never expires. */
const TURNED_OFF_UNTIL_MS = 4102444800000;
const MINUTE_MS = 60_000;

type SeatChange = "moved" | "spent";

/** Recover at the credential boundary, never by replaying a tool or a model request. */
export class OAuthRecoveryRegistry extends ModelRegistry {
  constructor(...args: ConstructorParameters<typeof ModelRegistry>) {
    super(...args);
    // The SDK keeps a selected account through its usage limit and refuses the model
    // fallback chain while it carries a preset label. Both the in-request retry and
    // turn recovery report the limit here, so the selection yields at this point.
    const { limits } = this.authStorage;
    const markReached = limits.markReached.bind(limits);
    limits.markReached = async (provider, sessionId, options) => {
      const before = this.#selected(provider, sessionId);
      const result = await markReached(provider, sessionId, options);
      if (!before || !sessionId || result.switched || result.blockedUntilMs === undefined) return result;
      const { modelId, baseUrl, signal } = options ?? {};
      const change = await this.#leaveSpentSeat(provider, sessionId, before, { modelId, baseUrl, signal });
      const now = change === undefined && this.#selected(provider, sessionId);
      // The limit can also come late, from an account another request already moved this session off.
      const alreadyLeft = now && limits.credentialBlocks(provider, sessionId, modelId ?? "")
        .some((status) => status.credentialId === now.credentialId && status.blockedUntilMs === undefined);
      return change === "moved" || alreadyLeft ? { ...result, switched: true, retryAtMs: undefined } : result;
    };
  }

  override async getApiKey(
    model: Model<Api>,
    sessionId?: string,
    options?: { signal?: AbortSignal },
  ): Promise<string | undefined> {
    const before = sessionId && this.#snapshot(model.provider, sessionId);
    const selected = this.#selected(model.provider, sessionId);
    try {
      return await super.getApiKey(model, sessionId, options);
    } catch (error) {
      const lookup = {
        modelId: model.id, baseUrl: model.baseUrl, signal: options?.signal,
        accountIds: model.accountAccess && Object.keys(model.accountAccess),
      };
      if (!sessionId) throw error;
      const change = selected && await this.#leaveSpentSeat(model.provider, sessionId, selected, lookup);
      if (change === "moved") return super.getApiKey(model, sessionId, options);
      // No key here sends the prompt to the fallback chain before it starts.
      if (change === "spent") return undefined;
      if (!before) throw error;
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
    const selected = this.#selected(provider, sessionId);
    try {
      return await super.getApiKeyWithCredentialForProvider(provider, sessionId, options);
    } catch (error) {
      if (!sessionId) throw error;
      // Never send a rejected token or force-refresh hints to the replacement.
      const { modelId, baseUrl, signal, serviceTier, accountIds } = options ?? {};
      const clean = { modelId, baseUrl, signal, serviceTier, accountIds };
      const change = selected && await this.#leaveSpentSeat(provider, sessionId, selected, clean);
      if (change === "moved") return super.getApiKeyWithCredentialForProvider(provider, sessionId, clean);
      if (change === "spent") {
        // Mid-turn, only an error worded as a usage limit reaches the fallback chain.
        const until = this.#limitedUntil(provider, sessionId, selected!.credentialId, modelId) ?? Date.now();
        const minutes = Math.max(1, Math.ceil((until - Date.now()) / MINUTE_MS));
        throw new Error(`You have hit your usage limit. Try again in ~${minutes} min.`, { cause: error });
      }
      if (!before) throw error;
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

  /** The account the user selected for this session, with or without its preset label. */
  #selected(provider: string, sessionId: string | undefined): (ExactPin & { credentialId: number }) | undefined {
    if (!sessionId || !SEATS.some((entry) => entry.provider === provider)) return undefined;
    const pin = this.authStorage.sessions.sticky?.(provider, sessionId);
    if (pin?.type !== "oauth" || pin.credentialId === undefined || !(pin.explicit || pin.exactLabel)) return undefined;
    return { credentialId: pin.credentialId, exactLabel: pin.exactLabel, pinGeneration: pin.pinGeneration };
  }

  /** When this account's usage limit lifts; undefined when it is usable or is off for another reason. */
  #limitedUntil(provider: string, sessionId: string, credentialId: number, modelId = ""): number | undefined {
    const { blocks, limits } = this.authStorage;
    const now = Date.now();
    const refused = [...NON_QUOTA_SCOPES, `model-policy:${modelId}`];
    if (blocks.list([credentialId]).some((block) => block.providerKey === `${provider}:oauth` && block.blockedUntilMs > now
      && (refused.includes(block.blockScope) || block.blockedUntilMs === TURNED_OFF_UNTIL_MS))) return undefined;
    return limits.credentialBlocks(provider, sessionId, modelId)
      .find((status) => status.credentialId === credentialId)?.blockedUntilMs;
  }

  /**
   * Move a session off a selected account that is out of quota: to the provider's other
   * preset account when it can serve the model, otherwise drop only the label so the
   * model fallback chain may run. The pin stays explicit, which keeps paid API keys out.
   */
  async #leaveSpentSeat(
    provider: string, sessionId: string, before: ExactPin & { credentialId: number }, options: LookupOptions,
  ): Promise<SeatChange | undefined> {
    const { credentials, sessions, oauth } = this.authStorage;
    if (options.signal?.aborted) return undefined;
    // Whoever changed the pin meanwhile wins: another request that already left this account, or the user.
    const changed = (pin: ExactPin | undefined): SeatChange | undefined => {
      if (!pin) return undefined;
      if (pin.credentialId !== before.credentialId) return "moved";
      return pin.exactLabel ? undefined : "spent";
    };
    const current = this.#selected(provider, sessionId);
    if (!current || !samePin(current, before)) return changed(current);
    if (this.#limitedUntil(provider, sessionId, current.credentialId, options.modelId) === undefined) return undefined;
    const ids = credentials.oauthSeatIds(provider);
    const access = options.modelId ? this.find(provider, options.modelId)?.accountAccess : undefined;
    for (const seat of SEATS) {
      const id = seat.provider === provider && seat.oauthPosition !== undefined ? ids[seat.oauthPosition] : undefined;
      if (id === undefined || id === current.credentialId || !sessions.permits(provider, sessionId, id)) continue;
      const account = oauth.accounts(provider, sessionId).find((entry) => entry.credentialId === id);
      const key = account && oauthAccountKey(account);
      if (options.accountIds?.length && !(key && options.accountIds.includes(key))) continue;
      if (access && !(key && Object.hasOwn(access, key))) continue;
      if (!(await this.#canServe(provider, id, seat.alias, options))) continue;
      const latest = this.#selected(provider, sessionId);
      if (options.signal?.aborted) return undefined;
      if (!latest || !samePin(latest, current)) return changed(latest);
      if (sessions.pin(provider, sessionId, id)) return "moved";
    }
    const latest = this.#selected(provider, sessionId);
    if (options.signal?.aborted) return undefined;
    if (!latest || !samePin(latest, current)) return changed(latest);
    if (latest.exactLabel && !sessions.pin(provider, sessionId, current.credentialId)) return undefined;
    return "spent";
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
