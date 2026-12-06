"use client";

import { Fragment, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";

export interface SessionRowMenuItem {
  id: string;
  label: string;
  /** Shown as the item's title and makes it inert, e.g. why 옆에 열기 cannot work right now. */
  disabledReason?: string | null;
  /** Item hint shown as its title when it can act. */
  hint?: string;
  /** Draws a gap before this item, starting a new group. */
  separatorBefore?: boolean;
  danger?: boolean;
  /** Present for a toggle: the item becomes a menuitemcheckbox with this state. */
  checked?: boolean;
  onSelect: (modifiers: { shiftKey: boolean }) => void;
}

interface SessionRowMenuProps {
  label: string;
  /** Anchor position (pointer of the right-click, or under the control that opened it), in viewport pixels. */
  x: number;
  y: number;
  items: SessionRowMenuItem[];
  onClose: () => void;
  /** The control that opened the menu: pressing it toggles the menu itself rather than counting as outside. */
  anchorRef?: RefObject<HTMLElement | null>;
}

const VIEWPORT_MARGIN = 8;

/**
 * A session row's menu (also used by the rail's 더 보기). Arrow keys move, Enter or Space picks,
 * Escape closes and returns focus to where it was, Tab or a press elsewhere closes.
 */
export function SessionRowMenu({ label, x, y, items, onClose, anchorRef }: SessionRowMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const [position, setPosition] = useState({ left: x, top: y });

  // Keep the whole menu inside the viewport, then put focus on the first item that can act.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    if (!returnFocusRef.current && document.activeElement instanceof HTMLElement) {
      returnFocusRef.current = document.activeElement;
    }
    const rect = menu.getBoundingClientRect();
    setPosition({
      left: Math.max(VIEWPORT_MARGIN, Math.min(x, window.innerWidth - rect.width - VIEWPORT_MARGIN)),
      top: Math.max(VIEWPORT_MARGIN, Math.min(y, window.innerHeight - rect.height - VIEWPORT_MARGIN)),
    });
    menu.querySelector<HTMLButtonElement>('button:not([aria-disabled="true"])')?.focus();
  }, [x, y]);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && (menuRef.current?.contains(event.target) || anchorRef?.current?.contains(event.target))) return;
      onClose();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("blur", onClose);
    window.addEventListener("resize", onClose);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("blur", onClose);
      window.removeEventListener("resize", onClose);
    };
  }, [anchorRef, onClose]);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" || event.key === "Tab") {
      event.preventDefault();
      event.stopPropagation();
      const returnTo = returnFocusRef.current;
      onClose();
      if (event.key === "Escape" && returnTo?.isConnected) returnTo.focus();
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    const buttons = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('button:not([aria-disabled="true"])') ?? [])];
    if (buttons.length === 0) return;
    if (event.key === "Home") return buttons[0]?.focus();
    if (event.key === "End") return buttons[buttons.length - 1]?.focus();
    const current = buttons.findIndex((button) => button === document.activeElement);
    const step = event.key === "ArrowDown" ? 1 : -1;
    buttons[(current + step + buttons.length) % buttons.length]?.focus();
  };

  return createPortal(
    <div
      ref={menuRef}
      className="session-row-menu"
      role="menu"
      aria-label={label}
      style={{ left: position.left, top: position.top }}
      onKeyDown={handleKeyDown}
      onClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => { event.preventDefault(); event.stopPropagation(); }}
    >
      {items.map((item, index) => (
        <Fragment key={item.id}>
          {item.separatorBefore && index > 0 && <div role="separator" className="session-row-menu-separator" />}
          <button
            type="button"
            role={item.checked === undefined ? "menuitem" : "menuitemcheckbox"}
            aria-checked={item.checked}
            aria-disabled={item.disabledReason ? true : undefined}
            data-danger={item.danger ? "true" : undefined}
            title={item.disabledReason ?? item.hint}
            onClick={(event) => {
              if (item.disabledReason) return;
              onClose();
              item.onSelect({ shiftKey: event.shiftKey });
            }}
          >
            {item.label}
          </button>
        </Fragment>
      ))}
    </div>,
    document.body,
  );
}
