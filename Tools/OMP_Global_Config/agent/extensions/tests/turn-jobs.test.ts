import { expect, spyOn, test } from "bun:test";
import { LiveServices } from "../lib/turn-jobs";

test("a proc:// list drops services it no longer shows", () => {
  const services = new LiveServices(() => true);
  for (const name of ["dev-a", "dev-b"]) services.observe({ toolName: "bash", isError: false, details: { service: { name, state: "ready" } } }, "next start");
  services.observe({ toolName: "read", isError: false, input: { path: "proc://" }, details: { proc: { daemons: [{ name: "dev-a", state: "running" }] } } });
  expect(services.names()).toEqual(["dev-a"]);
});

test("the cleanup guard's service list drops a service only when its known pid is gone", () => {
  const alive = new Set([101]);
  const services = new LiveServices((pid) => alive.has(pid));
  const started = (name: string, pid?: number) => ({ toolName: "bash", isError: false, details: { service: { name, state: "running", ...(pid ? { pid } : {}) } } });
  services.observe(started("codex-login", 100), "omp login --shim /tmp/codex-login-shim");
  services.observe(started("dev", 101), "next dev");
  services.observe(started("no-pid"), "serve /tmp/site");
  expect(services.entries().map(([name]) => name)).toEqual(["dev", "no-pid"]);
  alive.delete(101);
  expect(services.names()).toEqual(["no-pid"]);
});

test("a detached relaunch seen through proc:// keeps the service under its new pid", () => {
  const alive = new Set([201]);
  const services = new LiveServices((pid) => alive.has(pid));
  services.observe({ toolName: "bash", isError: false, details: { service: { name: "dev", state: "running", pid: 200 } } }, "next dev --dir /tmp/site");
  services.observe({ toolName: "write", isError: false, input: { path: "proc://dev/mode" }, details: { proc: { action: "mode", daemon: { key: "dev", state: "running", pids: [201] } } } });
  expect(services.names()).toEqual(["dev"]);
  services.observe({ toolName: "read", isError: false, input: { path: "proc://" }, details: { proc: { daemons: [{ key: "dev", state: "starting", pids: [] }] } } });
  alive.clear();
  expect(services.names()).toEqual(["dev"]);
});

test("a list read between the old pid's exit and a late relaunch result does not lose the service", () => {
  const alive = new Set<number>();
  const services = new LiveServices((pid) => alive.has(pid));
  services.observe({ toolName: "bash", isError: false, details: { service: { name: "dev", state: "running", pid: 200 } } }, "next dev --dir /tmp/site");
  expect(services.names()).toEqual([]);
  alive.add(201);
  services.observe({ toolName: "write", isError: false, input: { path: "proc://dev/mode" }, details: { proc: { action: "mode", daemon: { key: "dev", state: "running", pids: [201] } } } });
  expect(services.entries()).toEqual([["dev", "next dev --dir /tmp/site"]]);
});

test("a pid the extension may not signal (EPERM) still counts as a live service", () => {
  const kill = spyOn(process, "kill").mockImplementation((() => {
    throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
  }) as typeof process.kill);
  try {
    const services = new LiveServices();
    services.observe({ toolName: "bash", isError: false, details: { service: { name: "root-dev", state: "running", pid: 1 } } }, "serve /tmp/site");
    expect(services.entries()).toEqual([["root-dev", "serve /tmp/site"]]);
    expect(services.names()).toEqual(["root-dev"]);
  } finally {
    kill.mockRestore();
  }
});
