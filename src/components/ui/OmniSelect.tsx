import { Check, ChevronDown } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";

export type OmniSelectOption = {
  value: string;
  label: string;
  triggerLabel?: string;
  icon?: ReactNode;
  description?: string;
  disabled?: boolean;
};

export type OmniSelectMenuAction = {
  label: string;
  icon?: ReactNode;
  disabled?: boolean;
  onSelect: () => void;
};

type OmniSelectProps = {
  value: string;
  options: OmniSelectOption[];
  actions?: OmniSelectMenuAction[];
  onChange: (value: string) => void;
  placeholder?: string;
  menuWidth?: number;
  /** 未选中选项时显示的前置图标（例如分组按钮的文件夹图标）。 */
  leadingIcon?: ReactNode;
  ariaLabel?: string;
  className?: string;
  disabled?: boolean;
};

type MenuPosition = {
  top: number;
  left: number;
  width: number;
  maxHeight: number;
};

function getFirstEnabledIndex(options: OmniSelectOption[], actions: OmniSelectMenuAction[] = []) {
  const optionIndex = options.findIndex((option) => !option.disabled);
  if (optionIndex >= 0) return optionIndex;
  const actionIndex = actions.findIndex((action) => !action.disabled);
  return actionIndex >= 0 ? options.length + actionIndex : -1;
}

function getNextEnabledIndex(options: OmniSelectOption[], actions: OmniSelectMenuAction[], startIndex: number, direction: 1 | -1) {
  const itemCount = options.length + actions.length;
  if (itemCount === 0) {
    return -1;
  }

  for (let offset = 1; offset <= itemCount; offset += 1) {
    const index = (startIndex + direction * offset + itemCount) % itemCount;
    const isDisabled = index < options.length ? options[index]?.disabled : actions[index - options.length]?.disabled;
    if (!isDisabled) {
      return index;
    }
  }

  return -1;
}

function getMenuPosition(trigger: HTMLButtonElement, menuWidth?: number): MenuPosition {
  const rect = trigger.getBoundingClientRect();
  const viewportPadding = 12;
  const gap = 6;
  const width = Math.min(Math.max(rect.width, menuWidth ?? rect.width), window.innerWidth - viewportPadding * 2);
  const availableBelow = window.innerHeight - rect.bottom - viewportPadding - gap;
  const availableAbove = rect.top - viewportPadding - gap;
  const opensAbove = availableBelow < 180 && availableAbove > availableBelow;
  const maxHeight = Math.max(132, Math.min(280, opensAbove ? availableAbove : availableBelow));

  return {
    top: opensAbove ? Math.max(viewportPadding, rect.top - gap - maxHeight) : rect.bottom + gap,
    left: Math.min(Math.max(viewportPadding, rect.left), window.innerWidth - width - viewportPadding),
    width,
    maxHeight,
  };
}

export default function OmniSelect({
  value,
  options,
  actions = [],
  onChange,
  placeholder = "请选择",
  menuWidth,
  leadingIcon,
  ariaLabel,
  className,
  disabled = false,
}: OmniSelectProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [isOpen, setIsOpen] = useState(false);
  const [menuPosition, setMenuPosition] = useState<MenuPosition | null>(null);
  const selectedIndex = options.findIndex((option) => option.value === value);
  const selectedOption = selectedIndex >= 0 ? options[selectedIndex] : null;
  const [activeIndex, setActiveIndex] = useState(selectedIndex >= 0 ? selectedIndex : getFirstEnabledIndex(options, actions));

  const menuId = useMemo(() => `omni-select-${Math.random().toString(36).slice(2)}`, []);
  const enabled = !disabled && (options.some((option) => !option.disabled) || actions.some((action) => !action.disabled));

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) {
      return;
    }
    setMenuPosition(getMenuPosition(trigger, menuWidth));
  }, [menuWidth]);

  const openMenu = useCallback(() => {
    if (!enabled) {
      return;
    }
    const nextActiveIndex = selectedIndex >= 0 && !options[selectedIndex]?.disabled ? selectedIndex : getFirstEnabledIndex(options, actions);
    setActiveIndex(nextActiveIndex);
    updatePosition();
    setIsOpen(true);
  }, [actions, enabled, options, selectedIndex, updatePosition]);

  const closeMenu = useCallback(() => {
    setIsOpen(false);
  }, []);

  useEffect(() => {
    if (!isOpen) {
      return undefined;
    }

    updatePosition();

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) {
        return;
      }
      closeMenu();
    };

    window.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);

    return () => {
      window.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [closeMenu, isOpen, updatePosition]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    setActiveIndex(selectedIndex >= 0 && !options[selectedIndex]?.disabled ? selectedIndex : getFirstEnabledIndex(options, actions));
  }, [actions, isOpen, options, selectedIndex]);

  const chooseOption = (option: OmniSelectOption) => {
    if (option.disabled) {
      return;
    }
    onChange(option.value);
    closeMenu();
    requestAnimationFrame(() => triggerRef.current?.focus());
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!isOpen) {
        openMenu();
        return;
      }
      const direction = event.key === "ArrowDown" ? 1 : -1;
      setActiveIndex((current) => getNextEnabledIndex(options, actions, current >= 0 ? current : 0, direction));
      return;
    }

    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (!isOpen) {
        openMenu();
        return;
      }
      const option = options[activeIndex];
      if (option) {
        chooseOption(option);
      } else {
        const action = actions[activeIndex - options.length];
        if (action && !action.disabled) {
          closeMenu();
          triggerRef.current?.focus();
          action.onSelect();
        }
      }
      return;
    }

    if (event.key === "Escape" && isOpen) {
      event.preventDefault();
      closeMenu();
    }
  };

  return (
    <div className={`omni-select${className ? ` ${className}` : ""}`} data-open={isOpen ? "true" : "false"}>
      <button
        ref={triggerRef}
        type="button"
        className="omni-select__trigger"
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-controls={menuId}
        aria-label={ariaLabel}
        disabled={!enabled}
        onClick={() => (isOpen ? closeMenu() : openMenu())}
        onKeyDown={handleKeyDown}
      >
        {selectedOption?.icon ?? leadingIcon}
        <span className={`omni-select__value${selectedOption ? "" : " omni-select__value--placeholder"}`}>
          {selectedOption?.triggerLabel ?? selectedOption?.label ?? placeholder}
        </span>
        <ChevronDown className="omni-select__chevron" size={15} strokeWidth={1.8} aria-hidden="true" />
      </button>

      {isOpen && menuPosition
        ? createPortal(
            <div
              ref={menuRef}
              role="presentation"
              className="omni-select__menu"
              style={{
                top: menuPosition.top,
                left: menuPosition.left,
                width: menuPosition.width,
                maxHeight: menuPosition.maxHeight,
              }}
            >
              <div id={menuId} role="listbox" aria-label={ariaLabel}>
                {options.map((option, index) => {
                  const isSelected = option.value === value;
                  const isActive = index === activeIndex;
                  return (
                    <button
                      key={`${option.value}-${index}`}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      disabled={option.disabled}
                      className={`omni-select__option${isSelected ? " omni-select__option--selected" : ""}${
                        isActive ? " omni-select__option--active" : ""
                      }`}
                      onMouseEnter={() => !option.disabled && setActiveIndex(index)}
                      onClick={() => chooseOption(option)}
                    >
                      {option.icon}
                      <span className="omni-select__option-text">
                        <span className="omni-select__option-label">{option.label}</span>
                        {option.description ? (
                          <span className="omni-select__option-description">{option.description}</span>
                        ) : null}
                      </span>
                      {isSelected ? <Check size={14} strokeWidth={1.8} aria-hidden="true" /> : null}
                    </button>
                  );
                })}
              </div>
              {actions.length > 0 ? (
                <div className="omni-select__actions" role="group" aria-label="更多操作">
                  {actions.map((action, index) => {
                    const actionIndex = options.length + index;
                    return (
                      <button
                        key={`${action.label}-${index}`}
                        type="button"
                        className={`omni-select__action${activeIndex === actionIndex ? " omni-select__action--active" : ""}`}
                        disabled={action.disabled}
                        onMouseEnter={() => !action.disabled && setActiveIndex(actionIndex)}
                        onClick={() => {
                          if (action.disabled) return;
                          closeMenu();
                          triggerRef.current?.focus();
                          action.onSelect();
                        }}
                      >
                        {action.icon}
                        <span>{action.label}</span>
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </div>,
            document.body
          )
        : null}
    </div>
  );
}
