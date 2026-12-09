

export const buttonClass = "min-h-9 bg-bg-hover px-3 text-xs font-medium text-text transition-colors hover:bg-bg-selected disabled:cursor-not-allowed disabled:opacity-50";
// 터치 화면(굵은 포인터)이나 좁은 화면에서는 누르는 칸을 44px 이상으로 키운다. 데스크톱 마우스에서는 지금 크기를 둔다.
export const touchTargetClass = "pointer-coarse:min-h-11 pointer-coarse:min-w-11 max-sm:min-h-11 max-sm:min-w-11";
// 묶음은 선이 아니라 중앙 바탕색 한 단계로 패널과 갈라진다.
export const groupClass = "mx-3 mb-2 rounded-[var(--radius-surface)] bg-bg px-3 py-3";
export const groupHeadingClass = "m-0 px-4 pb-1.5 pt-4 text-xs font-semibold text-text-muted";
export const noticeClass = "mx-3 mb-2 rounded-[var(--radius-control)] bg-bg px-3 py-2 text-xs";

export function classNames(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}
