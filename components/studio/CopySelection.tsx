import { useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import { ActionButton } from "@seed-design/react";

export function useManualCopy(session: string | null, ko: boolean) {
  const [manual, setManual] = useState<{ session: string | null; text: string } | null>(null);
  if (manual && manual.session !== session) setManual(null);
  const offer = useCallback((text: string) => {
    if (!window.HTMLDialogElement?.prototype.showModal || document.querySelector("dialog[open], [aria-modal=true]")) return false;
    setManual({ session, text });
    return true;
  }, [session]);
  const selection = manual && <CopySelection text={manual.text} ko={ko} close={() => setManual(null)} />;
  return { offer, selection };
}

/** A blocked clipboard write stays a failure. The browser can still let the user copy a selection. */
export function CopySelection({ text, ko, close }: { text: string; ko: boolean; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const source = useRef<HTMLTextAreaElement>(null);
  const title = useId();
  const hint = useId();
  const select = () => {
    source.current?.focus({ preventScroll: true });
    source.current?.select();
  };
  useLayoutEffect(() => {
    const panel = dialog.current!;
    panel.showModal();
    select();
    return () => panel.close();
  }, []);
  return (
    <dialog ref={dialog} className="studio-copy" data-capture-keys="" aria-labelledby={title} aria-describedby={hint} onCancel={close}>
      <h2 id={title}>{ko ? "클립보드에 복사하지 못했습니다" : "Could not copy to the clipboard"}</h2>
      <p id={hint}>{ko ? "선택한 내용을 기기의 복사 메뉴나 키보드로 직접 복사하세요." : "Use your device’s Copy command or keyboard shortcut to copy the selection."}</p>
      <textarea ref={source} aria-label={ko ? "복사할 원문" : "Text to copy"} readOnly value={text} spellCheck={false} />
      <div>
        <ActionButton variant="neutralWeak" size="small" onClick={select}>{ko ? "전체 선택" : "Select all"}</ActionButton>
        <ActionButton variant="neutralSolid" size="small" onClick={close}>{ko ? "닫기" : "Close"}</ActionButton>
      </div>
    </dialog>
  );
}
