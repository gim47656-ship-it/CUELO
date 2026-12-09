import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import nextConfig from "../../next.config";
import { assetPackDir, resolveAssetPackFile } from "./asset-pack";

async function withPack(run: (root: string, pack: string) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), "cuelo-asset-pack-"));
  const pack = path.join(root, "asset-pack");
  try {
    await run(root, pack);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function writePack(pack: string) {
  await mkdir(path.join(pack, "audio", "completion", "yuki"), { recursive: true });
  await mkdir(path.join(pack, "stickers", "yuki", "done"), { recursive: true });
  await writeFile(path.join(pack, "audio", "completion", "voices.json"), "{\"characters\":[]}");
  await writeFile(path.join(pack, "audio", "completion", "yuki", "01.wav"), "RIFF");
  await writeFile(path.join(pack, "stickers", "yuki", "done", "01.webp"), "RIFF");
}

test("에셋팩 폴더는 ~/.cuelo/asset-pack이고 CUELO_ASSET_PACK_DIR로 바꿀 수 있다", () => {
  assert.match(assetPackDir({}), /[/\\]\.cuelo[/\\]asset-pack$/);
  assert.equal(assetPackDir({ CUELO_ASSET_PACK_DIR: "/srv/pack" }), path.resolve("/srv/pack"));
});

test("설치된 팩의 파일은 요청 URL 그대로 찾고, 없는 팩·없는 파일은 null이다", async () => {
  await withPack(async (_root, pack) => {
    assert.equal(await resolveAssetPackFile(["audio", "completion", "voices.json"], pack), null, "팩 폴더가 없다");

    await writePack(pack);
    assert.deepEqual(await resolveAssetPackFile(["audio", "completion", "voices.json"], pack), {
      file: path.join(pack, "audio", "completion", "voices.json"),
      contentType: "application/json; charset=utf-8",
    });
    assert.equal((await resolveAssetPackFile(["audio", "completion", "yuki", "01.wav"], pack))?.contentType, "audio/wav");
    assert.equal((await resolveAssetPackFile(["stickers", "yuki", "done", "01.webp"], pack))?.contentType, "image/webp");

    // 일부만 풀린 팩: 매니페스트는 있어도 그 파일이 없으면 null(라우트는 404).
    assert.equal(await resolveAssetPackFile(["audio", "completion", "yuki", "02.wav"], pack), null);
    assert.equal(await resolveAssetPackFile(["stickers", "mio", "done", "01.webp"], pack), null);
  });
});

test("경로 이탈·인코딩된 ..·폴더 밖 심볼릭 링크·팩 밖 종류·허용되지 않은 확장자는 거절한다", async () => {
  await withPack(async (root, pack) => {
    await writePack(pack);
    await writeFile(path.join(root, "secret.json"), "{}");
    await writeFile(path.join(pack, "notes.txt"), "x");
    await symlink(path.join(root, "secret.json"), path.join(pack, "audio", "escape.json"));
    await symlink(root, path.join(pack, "stickers", "outside"));
    await symlink(path.join(pack, "audio", "completion", "voices.json"), path.join(pack, "audio", "inside.json"));
    // 팩 안을 가리켜도, 닿은 파일이 요청과 같은 규칙을 지키지 않으면 내보내지 않는다.
    await mkdir(path.join(pack, ".private"));
    await writeFile(path.join(pack, ".private", "note.txt"), "x");
    await writeFile(path.join(pack, ".private", "note.json"), "{}");
    await symlink(path.join(pack, ".private", "note.txt"), path.join(pack, "audio", "to-txt.json"));
    await symlink(path.join(pack, ".private", "note.json"), path.join(pack, "audio", "to-hidden.json"));
    await symlink(path.join(pack, "notes.txt"), path.join(pack, "audio", "to-root.json"));
    await symlink(path.join(pack, "stickers", "yuki", "done", "01.webp"), path.join(pack, "audio", "to-webp.json"));

    const rejected: string[][] = [
      ["audio", "..", "..", "secret.json"],
      ["audio", "..", "secret.json"],
      // Next가 `%2e%2e%2f`를 풀어 한 조각 안에 `../`가 들어온 경우
      ["audio", "../../secret.json"],
      ["audio", "..%2F..%2Fsecret.json"],
      ["audio", "a\\..\\..\\secret.json"],
      ["audio", "/etc/passwd.json"],
      ["audio", "escape.json"],
      ["audio", "to-txt.json"],
      ["audio", "to-hidden.json"],
      ["audio", "to-root.json"],
      ["audio", "to-webp.json"],
      ["stickers", "outside", "secret.json"],
      ["audio", ".hidden.json"],
      ["audio", "voice.json\0.wav"],
      ["notes.txt"],
      ["fonts", "x.json"],
      ["..", "secret.json"],
      ["audio"],
      [],
    ];
    for (const segments of rejected) {
      assert.equal(await resolveAssetPackFile(segments, pack), null, JSON.stringify(segments));
    }
    assert.ok(await resolveAssetPackFile(["audio", "inside.json"], pack), "팩 안을 가리키는 링크는 허용");
  });
});

test("팩 라우트는 public/ 뒤의 fallback rewrite다 — public/에 파일이 있는 소스 체크아웃은 그 파일이 먼저 답한다", async () => {
  const rewrites = await nextConfig.rewrites?.();
  assert.ok(rewrites && !Array.isArray(rewrites));
  assert.deepEqual(rewrites.beforeFiles, []);
  assert.deepEqual(rewrites.afterFiles, []);
  assert.deepEqual(rewrites.fallback, [
    { source: "/audio/:path*", destination: "/api/asset-pack/audio/:path*" },
    { source: "/stickers/:path*", destination: "/api/asset-pack/stickers/:path*" },
  ]);
});

test("라우트: 팩이 없으면 매니페스트는 204, 다른 파일은 404이고, 팩이 있으면 같은 URL이 파일을 돌려준다", async () => {
  const { GET } = await import("../../app/api/asset-pack/[...path]/route");
  const previous = process.env.CUELO_ASSET_PACK_DIR;
  const call = (segments: string[], extraHeaders: Record<string, string> = {}) => GET(
    new Request(`http://127.0.0.1:30141/${segments.join("/")}`, { headers: { host: "127.0.0.1:30141", ...extraHeaders } }),
    { params: Promise.resolve({ path: segments }) },
  );
  await withPack(async (_root, pack) => {
    process.env.CUELO_ASSET_PACK_DIR = pack;
    try {
      const absentManifest = await call(["audio", "completion", "voices.json"]);
      assert.equal(absentManifest.status, 204);
      assert.equal(await absentManifest.text(), "");
      assert.equal((await call(["audio", "completion", "voices.json"], { "sec-fetch-site": "cross-site" })).status, 403);
      assert.equal((await call(["stickers", "yuki", "done", "01.webp"])).status, 404);

      await writePack(pack);
      const manifest = await call(["audio", "completion", "voices.json"]);
      assert.equal(manifest.status, 200);
      assert.equal(await manifest.text(), "{\"characters\":[]}");
      const sticker = await call(["stickers", "yuki", "done", "01.webp"]);
      assert.equal(sticker.status, 200);
      assert.equal(sticker.headers.get("content-type"), "image/webp");
      assert.equal((await call(["stickers", "yuki", "done", "02.webp"])).status, 404, "일부만 풀린 팩");
      assert.equal((await call(["audio", "..", "..", "asset-pack", "audio", "completion", "voices.json"])).status, 404);
    } finally {
      if (previous === undefined) delete process.env.CUELO_ASSET_PACK_DIR;
      else process.env.CUELO_ASSET_PACK_DIR = previous;
    }
  });
});

test("라우트: 팩의 매니페스트가 있는데 읽지 못하면 「팩 없음」(204)이 아니라 오류로 답한다", { skip: process.getuid?.() === 0 }, async () => {
  const { GET } = await import("../../app/api/asset-pack/[...path]/route");
  const previous = process.env.CUELO_ASSET_PACK_DIR;
  const manifest = ["audio", "completion", "voices.json"];
  const call = () => GET(
    new Request(`http://127.0.0.1:30141/${manifest.join("/")}`, { headers: { host: "127.0.0.1:30141" } }),
    { params: Promise.resolve({ path: manifest }) },
  );
  await withPack(async (_root, pack) => {
    process.env.CUELO_ASSET_PACK_DIR = pack;
    try {
      await writePack(pack);
      await chmod(path.join(pack, ...manifest), 0o000);
      assert.equal((await call()).status, 500, "읽을 수 없는 파일");
      await chmod(path.join(pack, ...manifest), 0o644);
      await chmod(path.join(pack, "audio", "completion"), 0o000);
      assert.equal((await call()).status, 500, "들어갈 수 없는 폴더");
      await chmod(path.join(pack, "audio", "completion"), 0o755);
      assert.equal((await call()).status, 200);
    } finally {
      await chmod(path.join(pack, "audio", "completion"), 0o755).catch(() => {});
      if (previous === undefined) delete process.env.CUELO_ASSET_PACK_DIR;
      else process.env.CUELO_ASSET_PACK_DIR = previous;
    }
  });
});
