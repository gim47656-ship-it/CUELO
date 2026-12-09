import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  COMPLETION_AUDIO_ALIASES,
  NO_ASSET_PACK,
  parseCueManifest,
  publishCueManifest,
  selectCueAsset,
  subscribeCueManifest,
} from "./completion-audio";
import { inlineStickerFor, storedCueSticker, useInlineSticker } from "./inline-sticker";

const publicDir = path.join(import.meta.dir, "..", "public");

function stableRandom(key: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < key.length; index += 1) hash = Math.imul(hash ^ key.charCodeAt(index), 0x01000193);
  return (hash >>> 0) / 0x1_0000_0000;
}

/** 에셋팩 분리 전 코드가 고르던 경로: 별칭 앞부분 소문자 + 01~03.webp 중 key로 고른 하나. */
function previousStickerSrc(alias: string, tag: "done" | "failed", key: string): string | null {
  const id = alias.slice(0, alias.indexOf("(")).toLowerCase();
  return selectCueAsset(["01", "02", "03"].map((variant) => `/stickers/${id}/${tag}/${variant}.webp`), null, () => stableRandom(key));
}

function Sticker({ alias, keyName }: { alias: string; keyName: string }) {
  const sticker = useInlineSticker(alias, "settled", keyName);
  return sticker ? React.createElement("img", { src: sticker.src, alt: sticker.alt }) : null;
}

const KEYS = ["a", "turn-1", "x:42", "긴 발화 key"];

test("매니페스트를 읽기 전과 읽지 못했을 때는 분리 전과 같은 경로를 고르고, 에셋팩이 없다는 답이 오면 스티커가 없다", () => {
  try {
    publishCueManifest(null);
    for (const alias of COMPLETION_AUDIO_ALIASES) {
      for (const key of KEYS) {
        assert.equal(inlineStickerFor(alias, "settled", key)?.src ?? null, previousStickerSrc(alias, "done", key));
        assert.equal(inlineStickerFor(alias, "failed", key)?.src ?? null, previousStickerSrc(alias, "failed", key));
      }
    }

    publishCueManifest(new Map());
    assert.equal(inlineStickerFor("YUKI(유키)", "settled", "turn-1")?.src ?? null, previousStickerSrc("YUKI(유키)", "done", "turn-1"), "읽기 실패는 분리 전과 같다");

    let notified = 0;
    const unsubscribe = subscribeCueManifest(() => { notified += 1; });
    publishCueManifest(NO_ASSET_PACK);
    unsubscribe();
    assert.equal(notified, 1, "도착을 구독자(useSyncExternalStore)에 알려 다시 그리게 한다");
    for (const alias of COMPLETION_AUDIO_ALIASES) {
      assert.equal(inlineStickerFor(alias, "settled", "k"), null);
      assert.equal(inlineStickerFor(alias, "failed", "k"), null);
    }
    assert.equal(renderToStaticMarkup(React.createElement(Sticker, { alias: "YUKI(유키)", keyName: "turn-1" })), "");
  } finally {
    publishCueManifest(null);
  }
});

test("소스 체크아웃의 매니페스트가 첫 렌더 뒤에 도착해도 같은 스티커가 붙는다", async () => {
  const raw = JSON.parse(await readFile(path.join(publicDir, "audio", "completion", "voices.json"), "utf8")) as unknown;
  try {
    publishCueManifest(null);
    const before = renderToStaticMarkup(React.createElement(Sticker, { alias: "YUKI(유키)", keyName: "turn-1" }));
    publishCueManifest(parseCueManifest(raw));
    const after = renderToStaticMarkup(React.createElement(Sticker, { alias: "YUKI(유키)", keyName: "turn-1" }));
    assert.match(after, /src="\/stickers\/yuki\/done\/0[123]\.webp"/);
    assert.equal(after, before, "도착 전후 같은 스티커");

    for (const alias of COMPLETION_AUDIO_ALIASES) {
      for (const status of ["settled", "failed"] as const) {
        for (const key of KEYS) {
          const actual = inlineStickerFor(alias, status, key)?.src ?? null;
          // SHIORI는 스티커 파일이 없다. 분리 전에는 없는 경로를 그려 깨진 이미지가 떴고, 매니페스트가 오면 붙이지 않는다.
          if (alias === "SHIORI(시오리)") assert.equal(actual, null);
          else assert.equal(actual, previousStickerSrc(alias, status === "failed" ? "failed" : "done", key), `${alias} ${status} ${key}`);
        }
      }
    }
    assert.equal(inlineStickerFor("YUKI(유키)", "streaming", "a"), null);
    assert.equal(inlineStickerFor("UNKNOWN", "settled", "a"), null);
  } finally {
    publishCueManifest(null);
  }
});

test("저장된 알림의 기본 캐릭터 스티커는 에셋팩이 없을 때만 숨기고, 사무실 스티커는 그대로다", () => {
  const office = "/api/office-characters/kiri/stickers/done/01.webp";
  const pack = "/stickers/yuki/done/01.webp";
  const loaded = parseCueManifest({ characters: [{ id: "yuki", clips: [], stickers: [{ file: "yuki/done/01.webp", tag: "done" }], captions: [] }] });
  assert.equal(storedCueSticker(pack, null), pack, "매니페스트를 읽기 전은 분리 전과 같다");
  assert.equal(storedCueSticker(pack, NO_ASSET_PACK), null, "에셋팩 없음");
  assert.equal(storedCueSticker(pack, new Map()), pack, "읽기 실패는 분리 전과 같다");
  assert.equal(storedCueSticker(pack, loaded), pack);
  assert.equal(storedCueSticker(office, NO_ASSET_PACK), office);
  assert.equal(storedCueSticker(null, loaded), null);
});
