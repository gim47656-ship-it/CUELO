import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import { installDom, settle } from "@/lib/test-dom";

const dom = installDom();
after(() => dom.restore());
const { useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useWorktrees } = await import("./worktrees");

const ROOT = "/repo";
const LINKED = "/repo-wt/feature";
const listFor = (extra: string[] = []) => ({
  projectRoot: ROOT,
  isGit: true,
  isTopLevel: true,
  worktrees: [
    { path: ROOT, branch: "main", isMain: true },
    { path: LINKED, branch: "feature", isMain: false },
    ...extra.map((path) => ({ path, branch: path.split("/").at(-1)!, isMain: false })),
  ],
});

type Pending = { cwd: string; resolve: (body: unknown) => void };
let requests: Pending[] = [];
let mutations: { method: string; body: unknown }[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string, init?: RequestInit) => {
  if (init?.method) {
    mutations.push({ method: init.method, body: JSON.parse(String(init.body)) });
    const body = init.method === "POST" ? { path: "/repo-wt/new" } : {};
    return { ok: true, status: 200, json: async () => body } as Response;
  }
  const cwd = new URL(input, "http://x").searchParams.get("cwd")!;
  return new Promise((resolve) => {
    requests.push({ cwd, resolve: (body) => resolve({ ok: true, status: 200, json: async () => body } as Response) });
  });
}) as typeof fetch;
after(() => { globalThis.fetch = realFetch; });

type Snapshot = { hook: ReturnType<typeof useWorktrees>; selectedCwd: string | null; select: (cwd: string | null) => void };
let latest: Snapshot | null = null;
const record = (snapshot: Snapshot) => { latest = snapshot; };
function Harness({ refreshKey, onRender = record }: { refreshKey: number; onRender?: (snapshot: Snapshot) => void }) {
  const [selectedCwd, setSelectedCwd] = useState<string | null>(ROOT);
  const hook = useWorktrees(selectedCwd, setSelectedCwd, refreshKey);
  onRender({ hook, selectedCwd, select: setSelectedCwd });
  return null;
}

let root: ReturnType<typeof createRoot> | null = null;
async function mount() {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await settle(() => root!.render(<Harness refreshKey={0} />));
}
const view = () => latest!;
async function answer(index: number, body: unknown) {
  await settle(() => requests[index].resolve(body));
}

afterEach(async () => {
  if (root) await settle(() => root!.unmount());
  root = null;
  latest = null;
  requests = [];
  mutations = [];
  document.body.replaceChildren();
});

test("switching to a worktree already in the loaded list reuses it without a request", async () => {
  await mount();
  assert.deepEqual(requests.map((r) => r.cwd), [ROOT]);
  await answer(0, listFor());
  const loaded = view().hook.worktreeState;
  assert.equal(loaded?.projectRoot, ROOT);

  await settle(() => view().select(LINKED));
  assert.equal(requests.length, 1, "no fetch for a listed worktree");
  assert.equal(view().hook.worktreeState, loaded, "same state object keeps memoized consumers stable");
  assert.equal(view().hook.currentWt?.path, LINKED);

  await settle(() => view().select(ROOT));
  assert.equal(requests.length, 1);
  assert.equal(view().hook.currentWt?.path, ROOT);
});

test("a path outside the loaded list, a subdirectory, and the refresh key all fetch again", async () => {
  await mount();
  await answer(0, listFor());

  await settle(() => view().select("/other"));
  assert.deepEqual(requests.map((r) => r.cwd), [ROOT, "/other"]);
  await answer(1, { projectRoot: "/other", isGit: false, isTopLevel: false, worktrees: [] });
  assert.equal(view().hook.worktreeState?.projectRoot, "/other");

  // The /other answer replaced the loaded list, so going back to the repo fetches.
  await settle(() => view().select(ROOT));
  assert.equal(requests.length, 3);
  await answer(2, listFor());

  await settle(() => root!.render(<Harness refreshKey={1} />));
  assert.deepEqual(requests.map((r) => r.cwd), [ROOT, "/other", ROOT, ROOT], "refreshKey refetches the same cwd");
  await answer(3, listFor(["/repo-wt/added"]));
  await settle(() => view().select("/repo-wt/added"));
  assert.equal(requests.length, 4, "the refreshed list is reused");
});

test("a refresh cancelled by a quick switch is not skipped, and a stale answer is ignored", async () => {
  await mount();
  await answer(0, listFor());
  await settle(() => view().hook.refreshWorktrees());
  assert.equal(requests.length, 2);
  // Switch before the refresh lands: the old list must not be reused under the new keys.
  await settle(() => view().select(LINKED));
  assert.deepEqual(requests.map((r) => r.cwd), [ROOT, ROOT, LINKED]);
  await answer(1, listFor(["/stale"]));
  assert.equal(view().hook.worktreeState?.worktrees.some((w) => w.path === "/stale"), false, "cancelled answer ignored");
  await answer(2, listFor());
  assert.equal(view().hook.worktreeState?.forCwd, LINKED);
  await settle(() => view().select(ROOT));
  assert.equal(requests.length, 3, "list fetched under the current keys is reused");
});

test("creating and removing a worktree refetch the list", async () => {
  await mount();
  await answer(0, listFor());
  await settle(() => view().hook.setWtNewBranch("new"));
  await settle(() => view().hook.handleCreateWorktree());
  assert.equal(mutations[0].method, "POST");
  assert.equal(view().selectedCwd, "/repo-wt/new");
  assert.deepEqual(requests.map((r) => r.cwd), [ROOT, "/repo-wt/new"]);
  await answer(1, listFor(["/repo-wt/new"]));

  await settle(() => view().hook.handleRemoveWorktree("/repo-wt/new", false));
  assert.equal(mutations[1].method, "DELETE");
  assert.equal(view().selectedCwd, ROOT, "removing the selected worktree selects the project root");
  assert.deepEqual(requests.map((r) => r.cwd), [ROOT, "/repo-wt/new", ROOT]);
});

test("a refreshKey change back to an earlier value still refetches instead of reusing the old list", async () => {
  await mount();
  await answer(0, listFor());
  await settle(() => root!.render(<Harness refreshKey={1} />));
  assert.equal(requests.length, 2);
  await settle(() => root!.render(<Harness refreshKey={0} />));
  assert.equal(requests.length, 3, "the reverted key is a new refresh");
  await answer(1, listFor(["/stale"]));
  assert.equal(view().hook.worktreeState?.worktrees.some((w) => w.path === "/stale"), false);
  await answer(2, listFor(["/fresh"]));
  await settle(() => view().select("/fresh"));
  assert.equal(requests.length, 3, "the list from the latest refresh is reused");
});
