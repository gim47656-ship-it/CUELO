"use client";

import { useOfficeCharacters } from "@/hooks/useAccountFaces";
import { DEFAULT_OFFICE_STATE } from "@/lib/hanse-resource-client";

/** 사무실에서는 작업실 창밖 풍경만 보여 준다. */
export function StudioArt() {
  const office = useOfficeCharacters();
  // 모드를 확인하기 전에는 사무실 화면에 기본 캐릭터가 잠깐 나타나지 않도록 한다.
  return <div className="studio-art" data-mode={office === DEFAULT_OFFICE_STATE ? "office" : office.mode} aria-hidden="true" />;
}
