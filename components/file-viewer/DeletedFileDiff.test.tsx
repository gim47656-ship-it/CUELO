import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, afterEach, test } from "node:test";
import { getGitFileDiff } from "@/lib/git-changes";
import { installDom, settle } from "@/lib/test-dom";

const dom = installDom();
const originalCss = Object.getOwnPropertyDescriptor(globalThis, "CSS");
Object.defineProperty(globalThis, "CSS", { configurable: true, value: dom.window.CSS });
after(async () => {
  if (originalCss) Object.defineProperty(globalThis, "CSS", originalCss);
  else Reflect.deleteProperty(globalThis, "CSS");
  await dom.restore();
});

const { createRoot } = await import("react-dom/client");
const { I18nProvider } = await import("@/hooks/useI18n");
const { FileViewer } = await import("../FileViewer");

const originalFetch = globalThis.fetch;
const originalEventSource = globalThis.EventSource;
afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.EventSource = originalEventSource;
  document.body.replaceChildren();
});

type Reply = (url: URL, signal?: AbortSignal | null) => Response | Promise<Response>;

function serve(reply: Reply) {
  const calls: string[] = [];
  const watched: string[] = [];
  let change: () => void = () => assert.fail("No change listener for the active file");
  let response: Promise<Response>;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(String(input));
    response = Promise.resolve(reply(new URL(String(input), "http://test"), init?.signal));
    return response;
  }) as typeof fetch;
  globalThis.EventSource = class {
    private active = true;
    constructor(url: string) { watched.push(url); }
    addEventListener(name: string, listener: (event: MessageEvent) => void) {
      if (name === "change") change = () => { if (this.active) listener(new MessageEvent("change")); };
    }
    close() { this.active = false; }
  } as unknown as typeof EventSource;
  return { calls, watched, replied: () => response, change: () => change() };
}

async function mount(props: React.ComponentProps<typeof FileViewer>) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const render = async (next: React.ComponentProps<typeof FileViewer>) => {
    await settle(() => root.render(<I18nProvider><FileViewer {...next} /></I18nProvider>));
  };
  await render(props);
  return { host, render, unmount: () => settle(() => root.unmount()) };
}

test("shows the text of really deleted files, and the empty state for an empty or restored one", async () => {
  const repo = mkdtempSync(path.join(tmpdir(), "cuelo-deleted-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
  try {
    git("init", "-q");
    writeFileSync(path.join(repo, "code.ts"), "const first = 1;\nconst second = 2;\n");
    writeFileSync(path.join(repo, "clip.mp4"), "plain text despite the name\n");
    writeFileSync(path.join(repo, "image.png"), Buffer.from([0x89, 0x50, 0, 1, 2]));
    writeFileSync(path.join(repo, "empty.txt"), "");
    writeFileSync(path.join(repo, "back.txt"), "kept\n");
    git("add", ".");
    git("commit", "-qm", "base");
    for (const name of ["code.ts", "clip.mp4", "image.png", "empty.txt"]) rmSync(path.join(repo, name));
    const { calls, watched, replied } = serve(async (url) => Response.json(await getGitFileDiff(url.searchParams.get("cwd")!, url.searchParams.get("path")!)));

    const show = async (name: string) => {
      const view = await mount({ filePath: path.join(repo, name), cwd: repo, deleted: true, initialDisplayMode: "diff", onAtMention: () => {} });
      await settle(replied);
      assert.equal(view.host.querySelector('[aria-busy="true"], [role="alert"]'), null);
      const text = view.host.textContent ?? "";
      assert.equal(view.host.querySelector("a[download], video, img"), null);
      assert.equal(view.host.querySelectorAll("button").length, 0);
      const status = view.host.querySelector('[role="status"]')?.textContent ?? "";
      await view.unmount();
      return { text, status };
    };

    const code = (await show("code.ts")).text;
    assert.match(code, /code\.ts/);
    assert.match(code, /1-const first = 1;2-const second = 2;/);
    assert.match((await show("clip.mp4")).text, /1-plain text despite the name/);
    for (const name of ["image.png", "empty.txt", "back.txt"]) assert.ok((await show(name)).status, name);
    assert.deepEqual(watched, []);
    assert.ok(calls.every((call) => call.startsWith("/api/git/diff?")));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("reports a refused or malformed response and retries", async () => {
  const replies = [
    () => Response.json({ error: "Access denied" }, { status: 403 }),
    () => new Response("<html>", { status: 200 }),
    () => Response.json({ supported: true, status: "deleted", patch: "@@ -1 +0,0 @@\n-recovered\n" }),
  ];
  serve(() => replies.shift()!());
  const view = await mount({ filePath: "/repo/a.ts", cwd: "/repo", deleted: true });
  const retry = () => settle(() => view.host.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());

  assert.match(view.host.querySelector('[role="alert"]')!.textContent!, /Access denied/);
  await retry();
  assert.ok(view.host.querySelector('[role="alert"] button'));
  await retry();
  assert.equal(view.host.querySelector('[role="alert"]'), null);
  assert.match(view.host.textContent!, /-recovered/);
  await view.unmount();
});

test("drops the previous target's late answer", async () => {
  const pending = new Map<string, { answer: (text: string) => void; signal?: AbortSignal | null }>();
  serve((url, signal) => new Promise<Response>((done) => {
    pending.set(url.searchParams.get("path")!, {
      signal,
      answer: (text) => done(Response.json({ supported: true, status: "deleted", patch: `@@ -1 +0,0 @@\n-${text}\n` })),
    });
  }));
  const view = await mount({ filePath: "/repo/old.ts", cwd: "/repo", deleted: true });
  await view.render({ filePath: "/repo/new.ts", cwd: "/repo", deleted: true });
  await settle(async () => {
    pending.get("/repo/new.ts")!.answer("new text");
    pending.get("/repo/old.ts")!.answer("old text");
  });

  assert.equal(pending.get("/repo/old.ts")!.signal?.aborted, true);
  assert.match(view.host.textContent!, /new text/);
  assert.doesNotMatch(view.host.textContent!, /old text/);
  await view.unmount();
});

test("an ordinary file still reads, watches and offers its download", async () => {
  const { default: highlighter } = await import("react-syntax-highlighter/dist/esm/prism-async");
  if ("preload" in highlighter && typeof highlighter.preload === "function") await highlighter.preload();
  const { calls, watched } = serve((url) => url.pathname === "/api/git/diff"
    ? Response.json({ supported: false })
    : Response.json({ content: "hello\n", language: "text", size: 6 }));
  const view = await mount({ filePath: "/repo/a.txt", cwd: "/repo" });

  assert.match(view.host.textContent!, /hello/);
  assert.ok(calls.some((call) => call.includes("type=read")));
  assert.ok(watched.some((call) => call.includes("type=watch")));
  assert.ok(view.host.querySelector("a[download]"));
  await view.unmount();
});

test("a comparison failure leaves the source available and retries only Git, including a malformed success", async () => {
  const replies = [
    new Response(null, { status: 503 }),
    Response.json({ supported: true, status: "modified" }),
    Response.json({ supported: true, status: "modified", patch: "@@ -1 +1 @@\n-old\n+new\n" }),
  ];
  const { calls, watched } = serve(url => url.pathname === "/api/git/diff"
    ? replies.shift()!
    : Response.json({ content: "safe to read", language: "text", size: 12 }));
  const view = await mount({ filePath: "/repo/changed.ts", cwd: "/repo", initialDisplayMode: "diff" });
  try {
    const retry = () => settle(() => view.host.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
    assert.match(view.host.textContent!, /safe to read/);
    assert.match(view.host.querySelector('[role="alert"]')!.textContent!, /503/);
    await retry();
    assert.match(view.host.textContent!, /safe to read/);
    await retry();
    assert.equal(view.host.querySelector('[role="alert"]'), null);
    assert.match(view.host.querySelector(".file-diff-view")!.textContent!, /-old.*\+new/);
    assert.equal(calls.filter(url => url.includes("type=read")).length, 1);
    assert.equal(watched.length, 1);
  } finally {
    await view.unmount();
  }
});

test("retrying a source failure reuses the comparison and a real empty diff is not an error", async () => {
  let count = 0;
  const { calls } = serve(url => url.pathname === "/api/git/diff"
    ? Response.json({ supported: false })
    : ++count === 1 ? Response.json({ error: "Read failed" }, { status: 503 })
      : Response.json({ content: "restored", language: "text", size: 8 }));
  const view = await mount({ filePath: "/repo/a.txt", cwd: "/repo", initialDisplayMode: "diff" });
  try {
    assert.match(view.host.querySelector('[role="alert"]')!.textContent!, /Read failed/);
    await settle(() => view.host.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
    assert.equal(view.host.querySelector('[role="alert"], .file-diff-view'), null);
    assert.match(view.host.textContent!, /restored/);
    assert.equal(calls.filter(url => url.startsWith("/api/git/diff")).length, 1);
  } finally {
    await view.unmount();
  }
});

test("an open file follows deletion and restoration without reopening its tab", async () => {
  let content: string | null = "original";
  const { change } = serve(url => {
    if (url.pathname === "/api/git/diff") {
      return Response.json(content === null
        ? { supported: true, status: "deleted", patch: "@@ -1 +0,0 @@\n-original\n" }
        : { supported: false });
    }
    return content === null ? Response.json({ error: "Not found" }, { status: 404 })
      : Response.json({ content, language: "text", size: content.length });
  });
  const view = await mount({ filePath: "/repo/current.txt", cwd: "/repo", onAtMention: () => {} });
  try {
    assert.match(view.host.textContent!, /original/);
    content = null;
    await settle(change);
    assert.match(view.host.textContent!, /-original/);
    assert.equal(view.host.querySelector("a[download], button, [role=alert]"), null);
    content = "back on disk";
    await settle(change);
    assert.match(view.host.textContent!, /back on disk/);
    assert.ok(view.host.querySelector("a[download]"));
  } finally {
    await view.unmount();
  }
});

test("a newer save supersedes both reads; a late file or Git answer cannot replace it", async () => {
  const reads: { signal?: AbortSignal | null; answer: (text: string) => void }[] = [];
  const diffs: typeof reads = [];
  const { change, watched } = serve((url, signal) => new Promise<Response>((resolve) => {
    if (url.pathname === "/api/git/diff") {
      diffs.push({ signal, answer: (text) => resolve(Response.json({ supported: true, status: "modified", patch: `@@ -0,0 +1 @@\n+${text}\n` })) });
    } else {
      reads.push({ signal, answer: (content) => resolve(Response.json({ content, size: content.length, language: "text" })) });
    }
  }));
  const props = { filePath: "/repo/active.txt", cwd: "/repo" };
  const view = await mount(props);
  try {
    await settle(change);
    assert.equal(reads[0].signal?.aborted, true);
    assert.equal(diffs[0].signal?.aborted, true);
    await settle(() => {
      reads[1].answer("latest source");
      diffs[1].answer("latest patch");
    });
    await settle(() => {
      reads[0].answer("old source");
      diffs[0].answer("old patch");
    });
    assert.match(view.host.textContent!, /latest source/);
    const diff = view.host.querySelector<HTMLInputElement>('input[type="radio"][value="diff"]');
    assert.ok(diff);
    await settle(() => diff.click());
    assert.match(view.host.textContent!, /latest patch/);
    await view.render({ ...props, gitRefreshKey: 1 });
    assert.equal(reads.length, 2);
    assert.equal(watched.length, 1);
    await settle(change);
    assert.equal(diffs[2].signal?.aborted, true);
  } finally {
    await view.unmount();
  }
  assert.equal(reads[2].signal?.aborted, true);
  assert.equal(diffs[3].signal?.aborted, true);
});
