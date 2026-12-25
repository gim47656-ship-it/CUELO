import assert from "node:assert/strict";
import { test } from "node:test";
import { redactSecrets } from "./redact-secrets.mjs";

test("removes keyed, bearer and unlabelled tokens and e-mails but keeps the readable cause", () => {
  const value = "aB3dE6gH9jK2mN5p";
  for (const text of [
    `failed oauth2_refresh_token="${value}"`,
    `failed {"access_token":"${value}"}`,
    `failed Authorization: Bearer ${value}`,
    `failed Refresh token expired ${value}${value}`,
    "failed for user@example.test",
  ]) {
    const redacted = redactSecrets(text);
    assert.match(redacted, /^failed /);
    assert.equal(redacted.includes(value) || redacted.includes("user@"), false, redacted);
  }
  assert.equal(redactSecrets("attempt_record_unavailable"), "attempt_record_unavailable");
});
