import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from "react";
import { buttonClass, classNames } from "./styles";

export function focusResetTrigger(trigger: Pick<HTMLButtonElement, "focus"> | null): void {
  trigger?.focus();
}

export function ResetConfirmation({
  confirmId,
  pending,
  primaryRef,
  summary,
  onConfirm,
  onCancel,
}: {
  confirmId: string;
  pending: boolean;
  primaryRef: RefObject<HTMLButtonElement | null>;
  summary: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    onCancel();
  };
  return (
    <div
      className="resource-reset resource-reset-confirm-group"
      data-reset-state={pending ? "pending" : "confirming"}
      data-dismissible-layer
      role="group"
      aria-label="리셋 사용 확인"
      onKeyDown={onKeyDown}
    >
      <p className="m-0 text-xs leading-5 text-text-muted">{summary}</p>
      <p id={confirmId} className="m-0 text-xs leading-5 text-text">
        리셋 1개를 지금 사용합니다. 되돌릴 수 없습니다.
      </p>
      <p className="m-0 mt-1 text-xs leading-5 text-text-muted">이 계정의 차단 기록도 함께 지워집니다.</p>
      <div className="mt-2 flex flex-wrap justify-end gap-2">
        <button
          ref={primaryRef}
          type="button"
          className={classNames(buttonClass, "resource-reset-confirm")}
          aria-describedby={confirmId}
          disabled={pending}
          onClick={onConfirm}
        >
          {pending ? "사용 중…" : "리셋 사용"}
        </button>
        <button type="button" className={buttonClass} disabled={pending} onClick={onCancel}>취소</button>
      </div>
    </div>
  );
}
