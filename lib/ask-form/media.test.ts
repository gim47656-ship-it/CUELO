import { mock, spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";

// 1x1 transparent PNG
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

// Remote cases replace the shared outbound helper, so they run in their own process.
const scenario = process.env.ASK_MEDIA_REMOTE_CASE;
const scenarios = ["public", "oversize-stream", "blocked"];

if (!scenario) {
  const { loadMedia, MAX_MEDIA_BYTES } = await import("./media");
  const { prepareAskForm } = await import("./server");
  const { OutboundBlockedError } = await import("../outbound-http");

  /** A session folder (`cwd`) next to an `outside` folder, both under one scratch root. */
  const scratch = () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ask-media-")));
    const cwd = join(root, "cwd");
    const outside = join(root, "outside");
    mkdirSync(join(cwd, "sub"), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(cwd, "dot.png"), PNG);
    writeFileSync(join(cwd, "sub", "dot.png"), PNG);
    writeFileSync(join(outside, "secret.png"), PNG);
    return { root, cwd, outside, [Symbol.dispose]: () => rmSync(root, { recursive: true, force: true }) };
  };

  test("pictures inside the session folder load by every path form", async () => {
    using dir = scratch();
    symlinkSync(join(dir.cwd, "sub", "dot.png"), join(dir.cwd, "inner-link.png"));
    writeFileSync(join(dir.cwd, "cover:v2.png"), PNG);
    for (const src of ["dot.png", "./sub/dot.png", "sub/../dot.png", join(dir.cwd, "dot.png"), pathToFileURL(join(dir.cwd, "sub", "dot.png")).href, "inner-link.png", "cover:v2.png"]) {
      const media = await loadMedia(src, { cwd: dir.cwd });
      assert.equal(media.mime, "image/png", src);
      assert.deepEqual(Buffer.from(media.bytes), PNG, src);
    }
  });

  test("pictures outside the session folder are refused, symlinks included", async () => {
    using dir = scratch();
    const secret = join(dir.outside, "secret.png");
    symlinkSync(secret, join(dir.cwd, "escape.png"));
    symlinkSync(dir.outside, join(dir.cwd, "escape-dir"));
    // `~/` expands to the real home, so reach the outside file from there.
    const fromHome = `~/${relative(homedir(), secret)}`;
    for (const src of ["../outside/secret.png", "sub/../../outside/secret.png", secret, pathToFileURL(secret).href, fromHome, "escape.png", "escape-dir/secret.png"]) {
      await assert.rejects(loadMedia(src, { cwd: dir.cwd }), /outside the session folder/, src);
    }
    await assert.rejects(loadMedia(".", { cwd: dir.cwd }), /outside the session folder/);
    mkdirSync(join(dir.cwd, "sftp:", "example.com"), { recursive: true });
    writeFileSync(join(dir.cwd, "sftp:", "example.com", "dot.png"), PNG);
    for (const src of ["http:/example.com/../../dot.png", "sftp://example.com/dot.png", "SFTP://example.com/dot.png"]) {
      await assert.rejects(loadMedia(src, { cwd: dir.cwd }), /unsupported picture address/, src);
    }
    await assert.rejects(loadMedia("sub", { cwd: dir.cwd }), /not a file/);
    assert.equal(spawnSync("mkfifo", [join(dir.cwd, "pipe.png")]).status, 0);
    await assert.rejects(loadMedia("pipe.png", { cwd: dir.cwd }), /not a file/);
  });

  test("a parent folder swapped for an outside link after the check is caught on the opened file", async () => {
    using dir = scratch();
    mkdirSync(join(dir.outside, "sub"));
    writeFileSync(join(dir.outside, "sub", "dot.png"), PNG);
    const open = fsPromises.open;
    const swap = spyOn(fsPromises, "open").mockImplementationOnce(async (...args: Parameters<typeof open>) => {
      renameSync(join(dir.cwd, "sub"), join(dir.cwd, "sub.real"));
      symlinkSync(join(dir.outside, "sub"), join(dir.cwd, "sub"));
      return open(...args);
    });
    try {
      await assert.rejects(loadMedia("sub/dot.png", { cwd: dir.cwd }), /outside the session folder/);
      assert.equal(swap.mock.calls.length, 1);
    } finally {
      swap.mockRestore();
    }
    // Without the kernel's record of the opened file there is nothing safe to check, so the read is refused.
    const unreadable = spyOn(fsPromises, "readlink").mockRejectedValueOnce(new Error("no /proc"));
    try {
      await assert.rejects(loadMedia("dot.png", { cwd: dir.cwd }), /no \/proc/);
    } finally {
      unreadable.mockRestore();
    }
  });

  test("redirects are followed only to public HTTPS hosts, another origin included", async () => {
    const redirects: Record<string, string> = {
      "https://1.1.1.1/cdn.png": "https://8.8.8.8/dot.png",
      "https://1.1.1.1/private.png": "https://127.0.0.1/dot.png",
      "https://1.1.1.1/metadata.png": "https://169.254.169.254/latest/meta-data/",
      "https://1.1.1.1/plain.png": "http://8.8.8.8/dot.png",
    };
    const visited: string[] = [];
    const network = spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      visited.push(url);
      const location = redirects[url];
      return location ? new Response(null, { status: 302, headers: { location } }) : new Response(PNG);
    }) as typeof fetch);
    try {
      const media = await loadMedia("https://1.1.1.1/cdn.png", { cwd: process.cwd() });
      assert.equal(media.mime, "image/png");
      assert.deepEqual(visited, ["https://1.1.1.1/cdn.png", "https://8.8.8.8/dot.png"]);
      for (const src of ["https://1.1.1.1/private.png", "https://1.1.1.1/metadata.png", "https://1.1.1.1/plain.png"]) {
        visited.length = 0;
        await assert.rejects(loadMedia(src, { cwd: process.cwd() }), OutboundBlockedError, src);
        assert.deepEqual(visited, [src], src);
      }
    } finally {
      network.mockRestore();
    }
  });

  test("local pictures past the byte cap are refused", async () => {
    using dir = scratch();
    writeFileSync(join(dir.cwd, "big.png"), Buffer.concat([PNG, Buffer.alloc(MAX_MEDIA_BYTES)]));
    await assert.rejects(loadMedia("big.png", { cwd: dir.cwd }), /larger than 10 MiB/);
  });

  test("plain-HTTP, other schemes and private or metadata addresses never reach the network", async () => {
    let hits = 0;
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => { hits++; return new Response(PNG); } });
    try {
      for (const src of [`http://127.0.0.1:${server.port}/dot.png`, "http://example.com/dot.png", "ftp://example.com/dot.png", "HTTP://example.com/dot.png"]) {
        await assert.rejects(loadMedia(src, { cwd: process.cwd() }), /unsupported picture address/, src);
      }
      for (const src of [`https://127.0.0.1:${server.port}/dot.png`, `https://localhost:${server.port}/dot.png`, "https://169.254.169.254/latest/meta-data/", "https://10.0.0.1/dot.png", "https://[::1]/dot.png", "https://[::ffff:127.0.0.1]/dot.png", "https://[fd00:ec2::254]/"]) {
        await assert.rejects(loadMedia(src, { cwd: process.cwd() }), OutboundBlockedError, src);
      }
      assert.equal(hits, 0);
    } finally {
      server.stop(true);
    }
  });

  test("the form card shows alt text for refused pictures and keeps the ones in the session folder", async () => {
    using dir = scratch();
    const { model } = await prepareAskForm(
      `<form><img src="dot.png" alt="inside"><img src="../outside/secret.png" alt="escape"><img src="https://127.0.0.1/x.png" alt="loopback"><img src="http://example.com/x.png" alt="plain"><input name="a"></form>`,
      { cwd: dir.cwd },
    );
    const pictures = model.sections.flatMap(({ blocks }) => blocks).flatMap((block) => (block.kind === "image" ? [block] : []));
    assert.deepEqual(pictures.map(({ alt }) => alt), ["inside", "escape", "loopback", "plain"]);
    assert.match(pictures[0]?.src ?? "", /^data:image\/png;base64,/);
    assert.deepEqual(pictures.slice(1).map(({ src }) => src), [null, null, null]);
  });

  for (const name of scenarios) {
    test(`remote pictures through the outbound guard: ${name}`, () => {
      const result = spawnSync(process.execPath, ["run", import.meta.path], {
        env: { ...process.env, ASK_MEDIA_REMOTE_CASE: name }, encoding: "utf8", timeout: 10_000,
      });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /CASE OK/);
    });
  }
} else {
  class OutboundBlockedError extends Error {}
  const calls: { url: string; options: { policy?: string; httpsOnly?: boolean; crossOriginRedirect?: string; signal?: AbortSignal } }[] = [];
  mock.module("../outbound-http", () => ({
    OutboundBlockedError,
    safeOutboundFetch: async (url: string, options: (typeof calls)[number]["options"]) => {
      calls.push({ url, options });
      if (scenario === "blocked") throw new OutboundBlockedError("redirect to a private address");
      if (scenario === "oversize-stream") {
        let sent = 0;
        return new Response(new ReadableStream({
          pull(controller) {
            sent += 1 << 20;
            controller.enqueue(sent === 1 << 20 ? Buffer.concat([PNG, Buffer.alloc(1 << 20)]) : new Uint8Array(1 << 20));
            if (sent > 64 << 20) controller.close();
          },
        }));
      }
      return new Response(PNG, { headers: { "content-type": "image/png" } });
    },
  }));
  const { loadMedia } = await import("./media");
  const src = "https://images.example.com/dot.png";
  if (scenario === "public") {
    const media = await loadMedia(src, { cwd: process.cwd() });
    assert.equal(media.mime, "image/png");
    assert.deepEqual(Buffer.from(media.bytes), PNG);
  } else {
    await assert.rejects(loadMedia(src, { cwd: process.cwd() }), scenario === "blocked" ? OutboundBlockedError : /larger than 10 MiB/);
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, src);
  assert.equal(calls[0]?.options.policy, "public-only");
  assert.equal(calls[0]?.options.httpsOnly, true);
  assert.equal(calls[0]?.options.crossOriginRedirect, "strip-headers");
  assert.ok(calls[0]?.options.signal instanceof AbortSignal);
  console.log("CASE OK");
}
