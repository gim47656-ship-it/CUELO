"use client";

import { useOfficeCharacters } from "@/hooks/useAccountFaces";
import { DEFAULT_OFFICE_STATE } from "@/lib/hanse-resource-client";

/** 모드를 확인하기 전에는 캐릭터 없는 창밖 풍경만 보여 준다. */
export function StudioArt() {
  const office = useOfficeCharacters();
  return <div className="studio-art" data-mode={office === DEFAULT_OFFICE_STATE ? "pending" : office.mode} aria-hidden="true" />;
}
