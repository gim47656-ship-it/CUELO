import { useSyncExternalStore } from "react";
import {
  CUE_TAG_MEANING,
  NO_ASSET_PACK,
  characterIdForAlias,
  cueSetFor,
  cueSetForId,
  publishedCueManifest,
  selectCueAsset,
  subscribeCueManifest,
  type CueManifest,
  type CueTag,
} from "./completion-audio";
import { officeCueManifest, officeSeatForAlias } from "./hanse-resource-client";
import type { InlineUtteranceStatus } from "./inline-utterance";

export interface InlineSticker {
  readonly src: string;
  readonly alt: string;
}

/** 같은 발화 key에는 항상 같은 sticker 변형이 배정된다. */
function stableRandom(key: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < key.length; index += 1) {
    hash = Math.imul(hash ^ key.charCodeAt(index), 0x01000193);
  }
  return (hash >>> 0) / 0x1_0000_0000;
}

const STICKER_VARIANTS = ["01", "02", "03"] as const;

/**
 * 완료·실패 발화에만 계정 얼굴의 캐릭터 스티커를 붙인다. 기본 캐릭터의 스티커는 음성 매니페스트가
 * 적은 것만 쓰고, 에셋팩이 없으면 스티커도 없다. 매니페스트를 아직 읽지 않았거나 읽지 못했으면
 * 분리 전과 같이 `/stickers/<id>/<tag>/0N.webp`를 고른다. 컴포넌트는 `useInlineSticker`로 부른다.
 */
export function inlineStickerFor(
  alias: string | null | undefined,
  status: InlineUtteranceStatus,
  utteranceKey: string,
): InlineSticker | null {
  if (!alias || status === "streaming") return null;
  const tag: CueTag = status === "failed" ? "failed" : "done";
  const office = officeSeatForAlias(alias);
  const manifest = publishedCueManifest();
  let assets: readonly string[];
  if (office) {
    assets = cueSetForId(officeCueManifest(office), office.id, tag)?.stickers ?? [];
  } else if (manifest === NO_ASSET_PACK) {
    assets = [];
  } else if (manifest?.size) {
    assets = cueSetFor(manifest, alias, tag)?.stickers ?? [];
  } else {
    const characterId = characterIdForAlias(alias);
    assets = characterId ? STICKER_VARIANTS.map((variant) => `/stickers/${characterId}/${tag}/${variant}.webp`) : [];
  }
  const src = selectCueAsset(assets, null, () => stableRandom(utteranceKey));
  return src ? { src, alt: CUE_TAG_MEANING[tag] } : null;
}

/** 마지막으로 읽힌 매니페스트를 구독한다. 매니페스트가 첫 렌더보다 늦게 도착하면 그때 다시 그린다. */
export function usePublishedCueManifest(): CueManifest | null {
  return useSyncExternalStore(subscribeCueManifest, publishedCueManifest, () => null);
}

/** 컴포넌트에서 쓰는 `inlineStickerFor`. 매니페스트가 늦게 도착해도 그 결과로 스티커를 다시 고른다. */
export function useInlineSticker(
  alias: string | null | undefined,
  status: InlineUtteranceStatus,
  utteranceKey: string,
): InlineSticker | null {
  usePublishedCueManifest();
  return inlineStickerFor(alias, status, utteranceKey);
}

/**
 * 저장된 알림 말풍선의 스티커를 지금 띄워도 되는지. 기본 캐릭터 스티커(`/stickers/...`)는 에셋팩이 없으면
 * 띄우지 않는다. 팩이 있던 때 저장된 알림이 팩 없는 설치에서 깨진 이미지와 404를 내지 않게 하려는 것이다.
 * 아직 읽기 전(null), 읽기 실패, 사무실 캐릭터 스티커는 그대로 둔다.
 */
export function storedCueSticker(sticker: string | null, manifest: CueManifest | null): string | null {
  return manifest === NO_ASSET_PACK && sticker?.startsWith("/stickers/") ? null : sticker;
}
