import { useId, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { MoreHorizontal } from "lucide-react";

export type RowAction = {
  id: string;
  label: string;
  icon: ReactNode;
  onSelect: () => void;
  disabled?: boolean;
  danger?: boolean;
};

export default function RowActionsMenu({ label, groups, footer }: {
  label: string;
  groups: RowAction[][];
  footer?: ReactNode;
}) {
  const menuId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const focusLastRef = useRef(false);
  const close = (restoreFocus = false) => {
    setOpen(false);
    setPosition(null);
    if (restoreFocus) triggerRef.current?.focus();
  };

  useLayoutEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!trigger || !menu) return;
    const anchor = trigger.getBoundingClientRect();
    const bounds = menu.getBoundingClientRect();
    const below = anchor.bottom + 4;
    setPosition({
      left: Math.max(8, Math.min(anchor.right - bounds.width, window.innerWidth - bounds.width - 8)),
      top: Math.max(8, below + bounds.height <= window.innerHeight - 8 ? below : anchor.top - bounds.height - 4),
    });
    const items = menu.querySelectorAll<HTMLButtonElement>("button:not(:disabled)");
    (focusLastRef.current ? items[items.length - 1] : items[0])?.focus();
    const isNestedMenuTarget = (target: EventTarget | null) =>
      target instanceof Element && target.closest('[data-omni-nested-menu="true"]') !== null;
    const onPointerDown = (event: PointerEvent) => {
      if (isNestedMenuTarget(event.target)) return;
      if (!menu.contains(event.target as Node) && !trigger.contains(event.target as Node)) close();
    };
    const onScroll = (event: Event) => {
      if (isNestedMenuTarget(event.target)) return;
      if (!menu.contains(event.target as Node)) close();
    };
    const onResize = () => close();
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, [open]);

  return (
    <span className={`row-actions-menu${open ? " is-open" : ""}`} onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()}>
      <button
        ref={triggerRef}
        type="button"
        className="row-actions-menu__trigger"
        title={label}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => {
          focusLastRef.current = false;
          if (open) close();
          else setOpen(true);
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            focusLastRef.current = event.key === "ArrowUp";
            setOpen(true);
          } else if (event.key === "Escape") close(true);
        }}
      >
        <MoreHorizontal size={16} strokeWidth={1.8} />
      </button>
      {open && createPortal(
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label={label}
          className="row-actions-menu__popover"
          style={{ left: position?.left ?? 0, top: position?.top ?? 0, visibility: position ? "visible" : "hidden" }}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key === "Escape") {
              event.preventDefault();
              close(true);
            } else if (event.key === "Tab") {
              close(true);
            } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
              event.preventDefault();
              const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
              const active = items.indexOf(document.activeElement as HTMLButtonElement);
              const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
                : (active + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
              items[next]?.focus();
            }
          }}
        >
          {groups.filter((group) => group.length > 0).map((group, index) => (
            <div key={group[0].id} role="group">
              {index > 0 && <div className="row-actions-menu__separator" role="separator" />}
              {group.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  className={item.danger ? "is-danger" : undefined}
                  disabled={item.disabled}
                  onClick={() => {
                    close(true);
                    item.onSelect();
                  }}
                >
                  {item.icon}<span>{item.label}</span>
                </button>
              ))}
            </div>
          ))}
          {footer && (
            <div className="row-actions-menu__footer">
              {footer}
            </div>
          )}
        </div>, document.body,
      )}
    </span>
  );
}
