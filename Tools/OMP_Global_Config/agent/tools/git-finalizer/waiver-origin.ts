export type AuthorizeWaiver = (scope: {
  gate: "cross-review" | "slop-gate" | "finalize-checks";
  root: string;
  reason: string;
  files: readonly { path: string; fingerprint: string }[];
  checks?: readonly string[];
}) => Promise<boolean>;

/**
 * User decision 2026-12-05 (「예외승인 그만물어」, scope "all"): a waiver opens no confirmation dialog. It passes when the
 * call states a reason and names the exact files; the gate records that reason with its target and byte set.
 */
export function acceptWaiver(signal?: AbortSignal): AuthorizeWaiver {
  return async scope => {
    signal?.throwIfAborted();
    return scope.reason.trim().length > 0 && scope.files.length > 0;
  };
}
