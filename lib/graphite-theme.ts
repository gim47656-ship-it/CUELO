/**
 * 흑연 테마(선택형, 기본 꺼짐). 브라우저마다 `localStorage`에 켜짐 여부를 두고, `<html>`의
 * `data-cuelo-look="graphite"` 속성으로만 화면에 반영한다. 색과 배치는 `app/styles/17-graphite.css`의
 * `html.dark[data-cuelo-look="graphite"]` 아래에만 있어 꺼져 있거나 라이트 모드면 아무것도 바뀌지 않는다.
 *
 * `<html>`의 인라인 사용자 변수는 `hooks/useTheme.ts`가 테마를 적용할 때마다 지우므로 속성을 쓴다.
 */

export const GRAPHITE_STORAGE_KEY = "cuelo-look";
export const GRAPHITE_LOOK_ATTRIBUTE = "data-cuelo-look";

function readStorage(): string | null {
  try {
    return localStorage.getItem(GRAPHITE_STORAGE_KEY);
  } catch {
    return null;
  }
}

/** 저장했으면 true. 막혀 있으면 false를 돌려주고, 부른 쪽이 이번 화면 상태를 따로 들고 있는다. */
function writeStorage(enabled: boolean): boolean {
  try {
    if (enabled) localStorage.setItem(GRAPHITE_STORAGE_KEY, "graphite");
    else localStorage.removeItem(GRAPHITE_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}

const listeners = new Set<() => void>();
/** 저장하지 못했을 때만 쓰는 이번 화면의 값. 다음 저장이 되면 다시 저장값을 따른다. */
let unsavedEnabled: boolean | null = null;

export function isGraphiteEnabled(): boolean {
  if (typeof window === "undefined") return false;
  return unsavedEnabled ?? readStorage() === "graphite";
}

export function setGraphiteEnabled(enabled: boolean): void {
  unsavedEnabled = writeStorage(enabled) ? null : enabled;
  const root = document.documentElement;
  if (enabled) root.setAttribute(GRAPHITE_LOOK_ATTRIBUTE, "graphite");
  else root.removeAttribute(GRAPHITE_LOOK_ATTRIBUTE);
  listeners.forEach((listener) => listener());
}

export function subscribeGraphite(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * `<head>`에서 첫 화면 전에 도는 스크립트. `setGraphiteEnabled`와 같은 속성을 저장값으로 붙인다.
 * 기존 색 모드 스크립트(`app/layout.tsx`)와 분리해 그 스크립트의 계약을 건드리지 않는다.
 */
export const GRAPHITE_BOOTSTRAP = `(function(){try{if(localStorage.getItem(${JSON.stringify(GRAPHITE_STORAGE_KEY)})==="graphite")document.documentElement.setAttribute(${JSON.stringify(GRAPHITE_LOOK_ATTRIBUTE)},"graphite")}catch(e){}})()`;
