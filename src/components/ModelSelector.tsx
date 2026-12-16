import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, ChevronRight } from "lucide-react";
import { modelRegistry } from "../adapters/registry";
import type { ModelConfig } from "../adapters/types";
import { readSqliteBackedJson } from "../app/sqliteStorage";
import { resolvePreferredReasoningEffort, resolveReasoningEfforts } from "../adapters/chatOptions";
import { getUsagePreferencesForModel, saveUsagePreferencesForModel, MODEL_USAGE_PREFERENCES_STORAGE_KEY } from "../chat/storage";
import type { ReasoningEffort } from "../adapters/reasoningEfforts";

interface ModelSelectorProps {
  currentModel: string | null;
  label?: string;
  title?: string;
  onModelChange: (modelId: string) => void;
  openSignal?: number;
}

type SelectorView = "main" | "models" | "reasoning";

const REASONING_LABELS: Record<string, string> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

const PROVIDER_STATUS_CLASSES: Record<string, string> = {
  openai: "model-selector__status-dot--openai",
  claude: "model-selector__status-dot--claude",
  gemini: "model-selector__status-dot--gemini",
  ollama: "model-selector__status-dot--ollama",
  deepseek: "model-selector__status-dot--deepseek",
};

const PROVIDER_LABELS: Record<string, string> = {
  openai: "OpenAI",
  claude: "Claude",
  gemini: "Gemini",
  ollama: "Ollama",
  deepseek: "DeepSeek",
};

const MODEL_CONNECTION_STATUS_KEY = "omni_model_connection_status";

function getModelConnectionStatus(modelId: string) {
  try {
    const status = readSqliteBackedJson<Record<string, boolean>>(MODEL_CONNECTION_STATUS_KEY, {});
    return status[modelId];
  } catch {
    return undefined;
  }
}

function getStatusDotClass(status: boolean | undefined, provider: string) {
  if (status === true) return "model-selector__status-dot--connected";
  if (status === false) return "model-selector__status-dot--disconnected";
  return PROVIDER_STATUS_CLASSES[provider] || "model-selector__status-dot--unknown";
}

function getStatusLabel(status: boolean | undefined, provider: string) {
  if (status === true) return "已连接";
  if (status === false) return "连接失败";
  return `${PROVIDER_LABELS[provider] || provider} 模型`;
}

export default function ModelSelector({
  currentModel,
  label,
  title,
  onModelChange,
  openSignal,
}: ModelSelectorProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [view, setView] = useState<SelectorView>("main");
  const [, refreshEffort] = useState(0);
  const dropdownRef = useRef<HTMLDivElement>(null);

  const models = modelRegistry.getAvailableModels();
  const currentConfig = currentModel ? modelRegistry.getModelConfig(currentModel) : undefined;
  const reasoningLevels = currentConfig ? resolveReasoningEfforts(currentConfig) : [];
  const selectedEffort = currentConfig ? resolvePreferredReasoningEffort(currentConfig, getUsagePreferencesForModel(currentConfig.id).reasoningEffort) : undefined;

  const grouped = models.reduce<Record<string, ModelConfig[]>>((acc, model) => {
    if (!acc[model.provider]) {
      acc[model.provider] = [];
    }
    acc[model.provider].push(model);
    return acc;
  }, {});

  useEffect(() => {
    const onPreferencesChanged = (event: StorageEvent) => {
      if (event.key === MODEL_USAGE_PREFERENCES_STORAGE_KEY) refreshEffort((before) => before + 1);
    };
    window.addEventListener("storage", onPreferencesChanged);
    return () => window.removeEventListener("storage", onPreferencesChanged);
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (view !== "main") setView("main");
        else setIsOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, view]);

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setIsOpen(false);
        setView("main");
      }
    }

    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  useEffect(() => {
    if (typeof openSignal === "number" && openSignal > 0) {
      setIsOpen(true);
      setView("main");
    }
  }, [openSignal]);

  if (models.length === 0) {
    return <div className="model-selector-empty">未配置模型</div>;
  }

  return (
    <div className="model-selector" ref={dropdownRef}>
      <button
        onClick={() => {
          setIsOpen((open) => !open);
          setView("main");
        }}
        className="model-selector__trigger"
        type="button"
        title={title}
        aria-expanded={isOpen}
        aria-haspopup="dialog"
      >
        <span>{label ? `${label}：${currentConfig?.name || "未选择模型"}` : currentConfig?.name || "未选择模型"}</span>
        <span className="model-selector__trigger-effort">{selectedEffort ? REASONING_LABELS[selectedEffort] ?? selectedEffort : "Default"}</span>
        <ChevronDown className={`model-selector__chevron ${isOpen ? "model-selector__chevron--open" : ""}`} strokeWidth={1.8} />
      </button>

      {isOpen && (
        <div className="model-selector__dropdown animate-fade-in" role="dialog" aria-label="模型与推理设置">
          {view === "main" ? (
            <div className="model-selector__main-menu">
              <button className="model-selector__menu-row" type="button" onClick={() => setView("models")}>
                <span>模型</span><span className="model-selector__menu-value">{currentConfig?.name ?? "未选择模型"}</span><ChevronRight size={16} />
              </button>
              <button className="model-selector__menu-row" type="button" onClick={() => setView("reasoning")}>
                <span>推理等级</span><span className="model-selector__menu-value">{selectedEffort ? REASONING_LABELS[selectedEffort] ?? selectedEffort : "Default"}</span><ChevronRight size={16} />
              </button>
            </div>
          ) : (
            <>
              <div className="model-selector__submenu-heading">
                <span>{view === "models" ? "选择模型" : "推理等级"}</span>
              </div>
              <div className="model-selector__submenu-content">
                {view === "models" && Object.entries(grouped).map(([provider, providerModels]) => (
                  <div key={provider}>
                    <div className="model-selector__group-label">{PROVIDER_LABELS[provider] || provider}</div>
                    {providerModels.map((model) => {
                      const connectionStatus = getModelConnectionStatus(model.id);
                      const isSelected = model.id === currentModel;
                      return (
                        <button key={model.id} onClick={() => { onModelChange(model.id); setIsOpen(false); }} className={`model-selector__option ${isSelected ? "model-selector__option--active" : ""}`} type="button" aria-pressed={isSelected}>
                          <span className={`model-selector__status-dot model-selector__status-dot--small ${getStatusDotClass(connectionStatus, provider)}`} role="img" aria-label={`模型状态：${getStatusLabel(connectionStatus, provider)}`} />
                          <span className="model-selector__model-name">{model.name}</span>
                          <Check className={`model-selector__selected${isSelected ? " is-visible" : ""}`} size={15} aria-hidden="true" strokeWidth={2} />
                        </button>
                      );
                    })}
                  </div>
                ))}
                {view === "reasoning" && <>
                  <button className={`model-selector__option model-selector__choice${selectedEffort ? "" : " model-selector__option--active"}`} type="button" onClick={() => {
                    if (currentConfig) saveUsagePreferencesForModel(currentConfig.id, { ...getUsagePreferencesForModel(currentConfig.id), reasoningEffort: undefined });
                    refreshEffort((before) => before + 1);
                    setIsOpen(false);
                  }}><span>Default</span>{!selectedEffort && <Check size={16} />}</button>
                  {reasoningLevels.map((level) => <button key={level} className={`model-selector__option model-selector__choice${selectedEffort === level ? " model-selector__option--active" : ""}`} type="button" onClick={() => {
                    if (currentConfig) saveUsagePreferencesForModel(currentConfig.id, { ...getUsagePreferencesForModel(currentConfig.id), reasoningEffort: level as ReasoningEffort });
                    refreshEffort((before) => before + 1);
                    setIsOpen(false);
                  }}><span>{REASONING_LABELS[level] ?? level}</span>{selectedEffort === level && <Check size={16} />}</button>)}
                </>}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
