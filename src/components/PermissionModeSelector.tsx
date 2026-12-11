import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Check, ChevronDown, Shield, ShieldAlert, ShieldCheck } from "lucide-react";
import {
  getPermissionMode,
  hasPermissionModeOverride,
  setPermissionMode,
  subscribePermissionMode,
  type PermissionMode,
} from "../chat/permissionMode";
import { BASIC_SETTINGS_STORAGE_KEY } from "../app/constants";
import { HAS_OS_FILE_SANDBOX } from "../app/platform";
import { requestConfirmation } from "../chat/confirmationGate";

const MODE_OPTIONS: Array<{
  value: PermissionMode;
  label: string;
  description: string;
  Icon: typeof Shield;
}> = [
  {
    value: "read-only",
    label: "仅可查看",
    description: "允许读取和分析，不允许修改文件",
    Icon: ShieldCheck,
  },
  {
    value: "workspace-write",
    label: "工作区内修改",
    description: "可修改当前工作区，工作区外写入受限",
    Icon: Shield,
  },
  {
    value: "danger-full-access",
    label: "完全权限",
    description: "可访问和修改本机文件，不受工作区边界限制",
    Icon: ShieldAlert,
  },
];

type ControlledPermissionModeSelectorProps = {
  value: PermissionMode;
  onChange: (mode: PermissionMode) => void | Promise<void>;
  ariaLabel?: string;
  title?: string;
};

type SelectorProps = Partial<ControlledPermissionModeSelectorProps> & {
  openSignal?: number;
  scope: string;
};

function ControlledPermissionModeSelector({
  value,
  onChange,
  ariaLabel = "会话权限模式",
  title = "切换本会话权限",
}: ControlledPermissionModeSelectorProps) {
  const mode = value;
  const [isOpen, setIsOpen] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const selected = MODE_OPTIONS.find((option) => option.value === mode) ?? MODE_OPTIONS[1];
  const SelectedIcon = selected.Icon;

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      const target = event.target as Node;
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      setIsOpen(false);
    }
    if (!isOpen) return undefined;
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [isOpen]);

  const selectMode = async (nextMode: PermissionMode) => {
    setIsOpen(false);
    if (nextMode === "danger-full-access" && mode !== "danger-full-access") {
      const approved = await requestConfirmation({
        source: "ui:enable_full_access",
        title: "确认启用完全权限？",
        summary: "开启后，智能体将减少确认步骤，并可以直接执行更多操作，包括敏感操作、文件修改或外部命令。",
        details: [],
        targets: [],
        warning: "仅建议在你信任当前任务时使用。",
        riskLevel: "destructive",
        confirmLabel: "启用完全权限",
      });
      if (!approved) return;
    }
    await onChange(nextMode);
    triggerRef.current?.focus();
  };

  return (
    <div className="permission-mode-selector" ref={panelRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`permission-mode-selector__trigger ${mode === "danger-full-access" ? "permission-mode-selector__trigger--active" : ""}`}
        title={title}
        aria-expanded={isOpen}
        aria-haspopup="menu"
        onClick={() => setIsOpen((open) => !open)}
      >
        <SelectedIcon size={16} strokeWidth={1.8} />
        <span>{selected.label}</span>
        <ChevronDown size={14} strokeWidth={1.8} className={isOpen ? "permission-mode-selector__chevron--open" : ""} />
      </button>

      {isOpen && (
        <div className="permission-mode-selector__panel animate-fade-in" role="menu" aria-label={ariaLabel}>
          {MODE_OPTIONS.map(({ value: optionValue, label, description, Icon }) => (
            <button
              key={optionValue}
              type="button"
              className="permission-mode-selector__option"
              role="menuitemradio"
              aria-checked={mode === optionValue}
              disabled={optionValue !== "danger-full-access" && !HAS_OS_FILE_SANDBOX}
              title={optionValue !== "danger-full-access" && !HAS_OS_FILE_SANDBOX ? "当前平台不支持系统级文件沙箱" : undefined}
              onClick={() => selectMode(optionValue)}
            >
              <Icon size={18} strokeWidth={1.8} aria-hidden="true" />
              <span className="permission-mode-selector__option-copy">
                <span className="permission-mode-selector__option-label">{label}</span>
                <span className="permission-mode-selector__option-description">{description}</span>
              </span>
              {mode === optionValue && <Check size={17} strokeWidth={2} className="permission-mode-selector__check" aria-hidden="true" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export default function PermissionModeSelector({ openSignal, scope, ...controlled }: SelectorProps) {
  if (scope.startsWith("draft:") && controlled.value && controlled.onChange) {
    return <ControlledPermissionModeSelector {...controlled as ControlledPermissionModeSelectorProps} />;
  }
  const subscribe = useCallback((listener: () => void) => {
    const unsubscribe = subscribePermissionMode(listener, scope);
    const syncSettings = (event: StorageEvent) => {
      if (event.key === BASIC_SETTINGS_STORAGE_KEY) listener();
    };
    window.addEventListener("storage", syncSettings);
    return () => {
      unsubscribe();
      window.removeEventListener("storage", syncSettings);
    };
  }, [scope]);
  const getSnapshot = useCallback(() => getPermissionMode(scope), [scope]);
  const mode = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const [isOpen, setIsOpen] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const selected = MODE_OPTIONS.find((option) => option.value === mode) ?? MODE_OPTIONS[1];
  const SelectedIcon = selected.Icon;

  useEffect(() => {
    if (typeof openSignal === "number" && openSignal > 0) setIsOpen(true);
  }, [openSignal]);

  // 非草稿作用域跟随全局默认值：只有用户在本会话里显式改过，才固化覆盖值。
  useEffect(() => {
    if (!scope.startsWith("draft:") && !hasPermissionModeOverride(scope)) {
      setPermissionMode(getPermissionMode(scope), scope);
    }
  }, [scope]);

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (panelRef.current && !panelRef.current.contains(event.target as Node)) setIsOpen(false);
    }
    if (isOpen) {
      document.addEventListener("mousedown", handleClickOutside);
      return () => document.removeEventListener("mousedown", handleClickOutside);
    }
  }, [isOpen]);

  const selectMode = async (nextMode: PermissionMode) => {
    if (nextMode === "danger-full-access" && mode !== "danger-full-access") {
      const approved = await requestConfirmation({
        source: "ui:enable_full_access",
        title: "确认启用完全权限？",
        summary: "开启后，智能体将减少确认步骤，并可以直接执行更多操作，包括敏感操作、文件修改或外部命令。",
        details: [],
        targets: [],
        warning: "仅建议在你信任当前任务时使用。",
        riskLevel: "destructive",
        confirmLabel: "启用完全权限",
      });
      if (!approved) return;
    }
    setPermissionMode(nextMode, scope);
    setIsOpen(false);
    triggerRef.current?.focus();
  };

  return (
    <div className="permission-mode-selector" ref={panelRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`permission-mode-selector__trigger ${mode === "danger-full-access" ? "permission-mode-selector__trigger--active" : ""}`}
        title="切换本会话权限"
        aria-expanded={isOpen}
        aria-haspopup="menu"
        onClick={() => setIsOpen((open) => !open)}
      >
        <SelectedIcon size={16} strokeWidth={1.8} />
        <span>{selected.label}</span>
        <ChevronDown size={14} strokeWidth={1.8} className={isOpen ? "permission-mode-selector__chevron--open" : ""} />
      </button>

      {isOpen && (
        <div className="permission-mode-selector__panel animate-fade-in" role="menu" aria-label="会话权限模式">
          {MODE_OPTIONS.map(({ value, label, description, Icon }) => (
            <button
              key={value}
              type="button"
              className="permission-mode-selector__option"
              role="menuitemradio"
              aria-checked={mode === value}
              disabled={value !== "danger-full-access" && !HAS_OS_FILE_SANDBOX}
              title={value !== "danger-full-access" && !HAS_OS_FILE_SANDBOX ? "当前平台不支持系统级文件沙箱" : undefined}
              onClick={() => selectMode(value)}
            >
              <Icon size={18} strokeWidth={1.8} aria-hidden="true" />
              <span className="permission-mode-selector__option-copy">
                <span className="permission-mode-selector__option-label">{label}</span>
                <span className="permission-mode-selector__option-description">{description}</span>
              </span>
              {mode === value && <Check size={17} strokeWidth={2} className="permission-mode-selector__check" aria-hidden="true" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
