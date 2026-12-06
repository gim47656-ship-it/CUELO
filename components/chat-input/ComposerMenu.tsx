"use client";

import React, { useEffect, useRef, type ReactNode, type RefObject } from "react";
import { useI18n } from "@/hooks/useI18n";
import { COMPOSER_DISPLAY_LEVELS, setComposerDisplayLevel, type ComposerDisplayLevel } from "@/lib/composer-display";

/*
 * The composer's + menu. It holds what used to be the second row of chips: each item shows its current value and
 * reuses the composer's own handler. Items that open a list (preset, model, reasoning) close this menu and open that
 * same popover above the + button. Opens upward; Escape or an outside click closes it and focus returns to +.
 */

export interface ComposerMenuItem {
  key: string;
  label: string;
  value?: string | null;
  /** `checkbox` items report their state with aria-checked. */
  checked?: boolean;
  disabled?: boolean;
  /** Opens another list, so the item says so. */
  opensList?: boolean;
  onSelect: () => void;
}

const LEVEL_KEYS: Record<ComposerDisplayLevel, string> = {
  simple: "composerBar.levelSimple",
  normal: "composerBar.levelNormal",
  detailed: "composerBar.levelDetailed",
};

function menuItems(menu: HTMLElement | null): HTMLElement[] {
  if (!menu) return [];
  return Array.from(menu.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)'));
}

export function ComposerMenu({ open, setOpen, plusButtonRef, containerRef, items, runOptions, level, isMobile }: {
  open: boolean;
  setOpen: (open: boolean) => void;
  plusButtonRef: RefObject<HTMLButtonElement | null>;
  /** Wraps the + button and the panel; ChatInput's outside-click handler checks it. */
  containerRef: RefObject<HTMLDivElement | null>;
  items: ComposerMenuItem[];
  /** The tool preset and compact controls, kept as they are. */
  runOptions: ReactNode;
  level: ComposerDisplayLevel;
  isMobile: boolean;
}) {
  const { t } = useI18n();
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open) menuItems(panelRef.current)[0]?.focus();
  }, [open]);

  const close = () => {
    setOpen(false);
    plusButtonRef.current?.focus();
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
    const list = menuItems(panelRef.current);
    if (list.length === 0) return;
    e.preventDefault();
    const index = list.indexOf(document.activeElement as HTMLElement);
    const next = e.key === "Home" ? 0
      : e.key === "End" ? list.length - 1
        : e.key === "ArrowDown" ? (index + 1) % list.length
          : (index <= 0 ? list.length - 1 : index - 1);
    list[next]?.focus();
  };

  return (
    <div ref={containerRef} className="composer-plus" style={{ position: "relative", flexShrink: 0, alignSelf: "flex-end" }}>
      <button
        ref={plusButtonRef}
        type="button"
        className={`composer-icon-button composer-plus-button${open ? " is-active" : ""}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t("composerBar.menu")}
        title={t("composerBar.menu")}
        onClick={() => setOpen(!open)}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
          <line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" />
        </svg>
      </button>
      {open && (
        <div
          ref={panelRef}
          role="menu"
          aria-label={t("composerBar.menuLabel")}
          className={`composer-plus-menu${isMobile ? " is-mobile" : ""}`}
          onKeyDown={onKeyDown}
          onBlur={(e) => {
            // Tabbing out closes the menu; moving between its own controls (or back to +) does not.
            if (!containerRef.current?.contains(e.relatedTarget as Node | null)) setOpen(false);
          }}
        >
          {items.map((item) => (
            <button
              key={item.key}
              type="button"
              role={item.checked === undefined ? "menuitem" : "menuitemcheckbox"}
              aria-checked={item.checked}
              aria-haspopup={item.opensList ? "menu" : undefined}
              disabled={item.disabled}
              className="composer-plus-item"
              onClick={() => {
                // A list item hands focus to its list; everything else returns to +.
                if (item.opensList) setOpen(false);
                else close();
                item.onSelect();
              }}
            >
              <span className="composer-plus-item-label">{item.label}</span>
              {item.value && <span className="composer-plus-item-value">{item.value}</span>}
            </button>
          ))}
          {runOptions && (
            <div role="group" aria-label={t("chat.moreControls")} className="composer-plus-row">
              <span className="composer-plus-item-label">{t("chat.moreControls")}</span>
              <span className="composer-plus-row-controls">{runOptions}</span>
            </div>
          )}
          <div role="group" aria-label={t("composerBar.displayLevel")} className="composer-plus-row">
            <span className="composer-plus-item-label">{t("composerBar.displayLevel")}</span>
            <span className="composer-plus-segments">
              {COMPOSER_DISPLAY_LEVELS.map((choice) => (
                <button
                  key={choice}
                  type="button"
                  role="menuitemradio"
                  aria-checked={level === choice}
                  className="composer-plus-segment"
                  onClick={() => setComposerDisplayLevel(choice)}
                >
                  {t(LEVEL_KEYS[choice])}
                </button>
              ))}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
