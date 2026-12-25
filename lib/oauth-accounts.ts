import { toLogoutAccounts } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/logout";
import { invalidateModelsCache } from "./models-cache";
import { getOmpRuntime, invalidateOmpRuntime } from "./omp-runtime";

export interface OAuthAccount {
  credentialId: number;
  /** Email or account id, with the organization when there is one. Unique within the provider. */
  label: string;
}

/** The provider's signed-in accounts in seat order, named the way the CLI's `/logout` names them. */
export async function listOAuthAccounts(provider: string): Promise<OAuthAccount[]> {
  const { authStorage } = await getOmpRuntime();
  // The CLI writes to the same store.
  await authStorage.credentials.reload();
  const accounts = toLogoutAccounts(provider, authStorage.credentials.list(provider)).filter((account) => account.type === "oauth");
  return accounts
    .map(({ credentialId, label }) => ({
      credentialId,
      label: accounts.some((other) => other.credentialId !== credentialId && other.label === label) ? `${label} #${credentialId}` : label,
    }))
    .sort((a, b) => a.credentialId - b.credentialId);
}

/**
 * Signs out one account. `signOutFailed`: the provider did not end the login, though it is removed here. Its error
 * text stays out of the result because it may quote the token.
 */
export async function signOutOAuthAccount(provider: string, credentialId: number): Promise<{ removed: boolean; signOutFailed: boolean }> {
  const { authStorage } = await getOmpRuntime();
  await authStorage.credentials.reload();
  const stored = authStorage.credentials.list(provider).find((entry) => entry.id === credentialId);
  if (stored?.credential.type !== "oauth") return { removed: false, signOutFailed: false };
  const { removed, signOutError } = await authStorage.oauth.signOut(provider, credentialId);
  if (removed) {
    invalidateModelsCache();
    invalidateOmpRuntime();
  }
  return { removed, signOutFailed: signOutError !== undefined };
}
