// In-process contract of the subagent archive service (the sidecar contract is in
// Tools/CUELO_Setup/files/subagent-server.test.mjs, which drives this same module over HTTP).
import assert from "node:assert/strict";
import test from "node:test";

const { handleSubagentRequest } = await import("./subagent-archive-service.mjs");

test("health answers only for the sidecar, and validation runs before any disk read", async () => {
  const inProcess = await handleSubagentRequest({ method: "GET", url: new URL("http://127.0.0.1/health") });
  assert.equal(inProcess.status, 404);
  const sidecar = await handleSubagentRequest({ method: "GET", url: new URL("http://127.0.0.1/health"), port: 31144 });
  assert.equal(sidecar.status, 200);
  assert.equal(sidecar.body, '{"ok":true,"port":31144}');

  const badSession = await handleSubagentRequest({ method: "GET", url: new URL("http://127.0.0.1/archive?session=../x") });
  assert.equal(badSession.status, 400);
  const badName = await handleSubagentRequest({
    method: "GET", url: new URL("http://127.0.0.1/transcript?session=11111111-2222-4333-8444-555555555555&name=../x"),
  });
  assert.equal(badName.status, 400);
  assert.equal(badName.headers["Cache-Control"], "no-store");
});

test("a request target the URL parser rejects becomes a JSON error, not a throw", async () => {
  const result = await handleSubagentRequest({ method: "GET", url: "http://[" });
  assert.equal(result.status, 500);
  assert.equal(result.headers["Content-Type"], "application/json; charset=utf-8");
  assert.equal(typeof JSON.parse(result.body).error, "string");
});
