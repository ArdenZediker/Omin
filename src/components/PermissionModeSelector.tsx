import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ChevronDown, Shield, ShieldCheck } from "lucide-react";
import { getPermissionMode, setPermissionMode, subscribePermissionMode, type PermissionMode } from "../chat/permissionMode";
import type { BasicSettings } from "../app/types";
import { BASIC_SETTINGS_STORAGE_KEY, DEFAULT_BASIC_SETTINGS } from "../app/constants";
import { loadBasicSettings } from "../app/settingsStore";

const MODE_LABELS: Record<PermissionMode, string> = {
  default: "按需确认",
  "full-access": "跳过确认",
};

const SANDBOX_LABELS: Record<BasicSettings["sandboxMode"], string> = {
  "read-only": "只读",
  "workspace-write": "工作区写入",
  "danger-full-access": "文件完全访问",
};

export default function PermissionModeSelector({ openSignal, scope }: { openSignal?: number; scope: string }) {
  const subscribe = useCallback((listener: () => void) => subscribePermissionMode(listener, scope), [scope]);
  const getSnapshot = useCallback(() => getPermissionMode(scope), [scope]);
  const mode = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const [sandboxMode, setSandboxMode] = useState<BasicSettings["sandboxMode"]>(() =>
    loadBasicSettings(BASIC_SETTINGS_STORAGE_KEY, DEFAULT_BASIC_SETTINGS).sandboxMode
  );
  const [isOpen, setIsOpen] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (typeof openSignal === "number" && openSignal > 0) {
      setIsOpen(true);
    }
  }, [openSignal]);

  useEffect(() => {
    const syncSandboxMode = (event?: StorageEvent) => {
      if (event && event.key !== BASIC_SETTINGS_STORAGE_KEY) return;
      setSandboxMode(loadBasicSettings(BASIC_SETTINGS_STORAGE_KEY, DEFAULT_BASIC_SETTINGS).sandboxMode);
    };
    window.addEventListener("storage", syncSandboxMode);
    return () => window.removeEventListener("storage", syncSandboxMode);
  }, []);

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (panelRef.current && !panelRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    }

    if (isOpen) {
      document.addEventListener("mousedown", handleClickOutside);
      return () => document.removeEventListener("mousedown", handleClickOutside);
    }
  }, [isOpen]);

  const toggleMode = () => {
    setPermissionMode(mode === "full-access" ? "default" : "full-access", scope);
  };

  const fullAccess = mode === "full-access";

  return (
    <div className="permission-mode-selector" ref={panelRef}>
      <button
        type="button"
        className={`permission-mode-selector__trigger ${fullAccess ? "permission-mode-selector__trigger--active" : ""}`}
        title={MODE_LABELS[mode]}
        aria-expanded={isOpen}
        aria-haspopup="dialog"
        onClick={() => setIsOpen((open) => !open)}
      >
        {fullAccess ? <ShieldCheck size={16} strokeWidth={1.8} /> : <Shield size={16} strokeWidth={1.8} />}
        <span>{MODE_LABELS[mode]}</span>
        <ChevronDown size={14} strokeWidth={1.8} className={isOpen ? "permission-mode-selector__chevron--open" : ""} />
      </button>

      {isOpen && (
        <div className="permission-mode-selector__panel animate-fade-in">
          <div className="permission-mode-selector__header">
            <span className="permission-mode-selector__title">操作确认</span>
            <span className="permission-mode-selector__badge">{MODE_LABELS[mode]}</span>
          </div>

          <p className="permission-mode-selector__desc">
            {fullAccess
              ? "仅此对话的低风险操作可跳过确认。敏感操作和临时升权仍需确认。"
              : "危险或写入操作会请求确认；文件访问范围由下方的文件沙箱决定。"}
          </p>

          <label className="permission-mode-selector__row">
            <span className="permission-mode-selector__label">允许跳过操作确认</span>
            <span className="permission-mode-selector__toggle">
              <input
                type="checkbox"
                checked={fullAccess}
                onChange={toggleMode}
                className="permission-mode-selector__checkbox"
              />
              <span className="permission-mode-selector__track" aria-hidden="true">
                <span className="permission-mode-selector__thumb" />
              </span>
            </span>
          </label>

          <div className="permission-mode-selector__sandbox" aria-label="当前文件沙箱">
            <span className="permission-mode-selector__sandbox-label">文件访问范围</span>
            <span className="permission-mode-selector__sandbox-value">{SANDBOX_LABELS[sandboxMode]}</span>
            <span className="permission-mode-selector__sandbox-hint">在设置页的「文件权限（沙箱）」中修改</span>
          </div>

          <p className="permission-mode-selector__hint">
            {fullAccess ? "重启后恢复按需确认。" : "按需确认模式会在需要授权时暂停并等待你的决定。"}
          </p>
        </div>
      )}
    </div>
  );
}
