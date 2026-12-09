import assert from "node:assert/strict";
import test from "node:test";
import type { AgentSessionLike } from "./omp-types";
import { AgentSessionWrapper } from "./rpc-manager";


/** Every member optional, nested members included; function members keep their real parameters (checked) while results are the fake's own behaviour. */
type DeepPartial<T> = T extends (...args: infer A) => unknown
  ? (...args: A) => unknown
  : T extends readonly (infer E)[]
    ? DeepPartial<E>[]
    : T extends object
      ? { [K in keyof T]?: DeepPartial<T[K]> | T[K] }
      : T;

type WrapperBus = ConstructorParameters<typeof AgentSessionWrapper>[1];

// The wrapper builds an RpcSubagentRegistry, which subscribes to the session's
// event bus; these shutdown tests only care about teardown ordering, so hand it
// a bus that records nothing.
function makeEventBus() {
  return { on: () => () => {}, off() {}, emit() {} } as DeepPartial<WrapperBus> as WrapperBus;
}


test("session shutdown notifies extensions before disposing the SDK session", async () => {
  const calls: unknown[] = [];
  const inner: DeepPartial<AgentSessionLike> = {
    isBashRunning: false,
    extensionRunner: {
      async emit(event) {
        calls.push(["emit", event]);
      },
    },
    dispose() {
      calls.push(["dispose"]);
    },
  };
  const wrapper = new AgentSessionWrapper(inner as AgentSessionLike, makeEventBus());
  wrapper.onDestroy(() => calls.push(["destroy"]));

  await Promise.all([wrapper.shutdown(), wrapper.shutdown()]);

  assert.deepEqual(calls, [
    ["emit", { type: "session_shutdown", reason: "quit" }],
    ["dispose"],
    ["destroy"],
  ]);
  assert.equal(wrapper.isAlive(), false);
});

test("session shutdown still disposes the SDK session when an extension fails", async () => {
  const calls: unknown[] = [];
  const inner: DeepPartial<AgentSessionLike> = {
    isBashRunning: false,
    extensionRunner: {
      async emit() {
        calls.push("emit");
        throw new Error("shutdown hook failed");
      },
    },
    dispose() {
      calls.push("dispose");
    },
  };
  const wrapper = new AgentSessionWrapper(inner as AgentSessionLike, makeEventBus());
  wrapper.onDestroy(() => calls.push("destroy"));

  await assert.rejects(wrapper.shutdown(), /shutdown hook failed/);

  assert.deepEqual(calls, ["emit", "dispose", "destroy"]);
  assert.equal(wrapper.isAlive(), false);
});

test("direct destruction disposes the SDK session before unregistering the wrapper", () => {
  const calls: unknown[] = [];
  const inner: DeepPartial<AgentSessionLike> = {
    isBashRunning: false,
    extensionRunner: {},
    dispose() {
      calls.push("dispose");
    },
  };
  const wrapper = new AgentSessionWrapper(inner as AgentSessionLike, makeEventBus());
  wrapper.onDestroy(() => calls.push("destroy"));

  wrapper.destroy();
  wrapper.destroy();

  assert.deepEqual(calls, ["dispose", "destroy"]);
  assert.equal(wrapper.isAlive(), false);
});
