import { useId, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Eye, EyeOff, Pencil, Plus, Trash2, X } from "lucide-react";
import { createPortal } from "react-dom";
import { validateReasoningEfforts, type ReasoningEfforts } from "../../adapters/reasoningEfforts";
import ModelReasoningEfforts from "./ModelReasoningEfforts";
import type { CustomModelConfig, DiscoveredModel, RetryPolicyConfig } from "../../adapters/types";
import { useDialogFocus } from "../../hooks/useDialogFocus";
import OmniSelect from "../ui/OmniSelect";
import type { ModelSettingsProps } from "./ModelSettingsSection";

type ModelDraft = {
  key: number;
  id: string;
  name: string;
  context: string;
  output: string;
  vision?: boolean;
  tools?: boolean;
  thinking?: boolean;
  reasoningEfforts?: ReasoningEfforts;
};

function formatCapacity(value?: number): string {
  if (value === undefined || value <= 0) return "";
  if (value % 1_000_000 === 0) return `${value / 1_000_000}M`;
  if (value % 1_000 === 0) return `${value / 1_000}K`;
  return String(value);
}

function parseCapacity(text: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?)([km])?$/i.exec(text.trim());
  if (!match) return undefined;
  const scale = match[2]?.toLowerCase() === "m" ? 1_000_000 : match[2]?.toLowerCase() === "k" ? 1_000 : 1;
  const value = Number(match[1]) * scale;
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function configuredDraft(model: CustomModelConfig, key: number): ModelDraft {
  return {
    key,
    id: model.requestModelId || model.modelId || model.id.replace(/^[^:]+:/, ""),
    name: model.displayName || model.name,
    context: formatCapacity(model.maxContextWindow ?? model.maxTokens),
    output: formatCapacity(model.maxOutput),
    vision: model.supportsVision,
    tools: model.toolCalling,
    thinking: model.thinking,
    reasoningEfforts: model.reasoningEfforts,
  };
}

function discoveredDraft(model: DiscoveredModel, key: number): ModelDraft {
  return {
    key, id: model.id, name: model.name, context: formatCapacity(model.maxContextWindow),
    output: formatCapacity(model.maxOutput), vision: model.supportsVision,
    tools: model.toolCalling, thinking: model.thinking, reasoningEfforts: model.reasoningEfforts,
  };
}

function CandidatePicker({ candidates, models, onClose, onAdopt }: {
  candidates: DiscoveredModel[];
  models: ModelDraft[];
  onClose: () => void;
  onAdopt: (models: ModelDraft[]) => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [flipped, setFlipped] = useState<Set<string>>(() => new Set());
  const headingId = useId();
  useDialogFocus(dialogRef, true);
  const unique = [...new Map(candidates.map((model) => [model.id, model])).values()];
  const listed = new Set(unique.map((model) => model.id));
  const current = new Set(models.map((model) => model.id).filter(Boolean));
  const isSelected = (id: string) => (current.size === 0 || current.has(id)) !== flipped.has(id);
  const visible = unique.filter((model) => `${model.id} ${model.name}`.toLowerCase().includes(query.trim().toLowerCase()));
  const allSelected = visible.length > 0 && visible.every((model) => isSelected(model.id));
  const kept = models.filter((model) => !listed.has(model.id) || isSelected(model.id));
  const keptIds = new Set(kept.map((model) => model.id));
  const added = unique.filter((model) => isSelected(model.id) && !keptIds.has(model.id))
    .map((model, index) => discoveredDraft(model, Date.now() + index));
  const selected = [...kept, ...added];
  const toggle = (id: string) => setFlipped((before) => {
    const next = new Set(before);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  return createPortal(
    <div className="omni-model-picker-overlay" onClick={onClose}>
      <div ref={dialogRef} className="omni-model-picker" role="dialog" aria-modal="true" aria-labelledby={headingId} onClick={(event) => event.stopPropagation()} onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}>
        <header><h3 id={headingId}>选择模型</h3><button type="button" aria-label="关闭模型列表" onClick={onClose}><X size={18} /></button></header>
        <p className="omni-model-picker-description">以下是模型提供商的可用模型，勾选的模型即为模型列表。</p>
        <div className="omni-model-picker-toolbar"><input type="search" className="omni-knowledge-model-input" aria-label="搜索模型" placeholder="搜索模型" value={query} onChange={(event) => setQuery(event.target.value)} /><button type="button" disabled={visible.length === 0} onClick={() => setFlipped((before) => {
          const next = new Set(before);
          for (const model of visible) {
            if ((current.size === 0 || current.has(model.id)) === allSelected) next.add(model.id);
            else next.delete(model.id);
          }
          return next;
        })}>{allSelected ? "取消全选" : "全选"}</button></div>
        <div className="omni-model-picker-list">
          {visible.length === 0 ? <p className="omni-model-hint">没有匹配的模型。</p> : visible.map((model) => <label key={model.id}><input type="checkbox" checked={isSelected(model.id)} onChange={() => toggle(model.id)} /><span>{model.id}</span></label>)}
        </div>
        <footer><button type="button" onClick={onClose}>取消</button><button type="button" className="is-primary" disabled={selected.length === 0} onClick={() => onAdopt(selected)}>更新列表</button></footer>
      </div>
    </div>, document.body,
  );
}

export default function ModelConnectionEditor(props: ModelSettingsProps & { inline?: boolean; adding?: boolean }) {
  const fieldId = useId();
  const mode = props.modelAddMode ?? "catalog";
  const endpoint = props.endpoints.find((item) => item.id === props.modelEndpointId);
  const isCustom = props.adding ? mode === "custom" : !endpoint?.builtIn;
  const configured = props.endpointModels.filter((model) => model.endpointId === props.modelEndpointId);
  const [models, setModels] = useState<ModelDraft[]>(() => configured.map(configuredDraft));
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set());
  const [modelListOpen, setModelListOpen] = useState(true);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [revealKey, setRevealKey] = useState(false);
  const [showCandidates, setShowCandidates] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [retryError, setRetryError] = useState("");
  const [fetching, setFetching] = useState(false);
  const [discoveredModels, setDiscoveredModels] = useState<DiscoveredModel[]>(props.discoveredModels);
  const [discoverFeedback, setDiscoverFeedback] = useState("");
  const [discoverErrorOwner, setDiscoverErrorOwner] = useState<"catalog" | "custom">("catalog");
  const [testFeedback, setTestFeedback] = useState("");
  const modeDrafts = useRef<Partial<Record<"catalog" | "custom", {
    endpointId: string; name: string; protocol: typeof props.modelProtocol; baseUrl: string; apiKey: string;
    models: ModelDraft[]; expanded: Set<number>;
  }>>>({});
  const nextKey = useRef(1000);
  const busy = fetching || props.discoveringModels || props.testingConnection || !!props.savingModel || showCandidates;
  const hasSavedKey = props.providerHasKey(props.modelEndpointId);
  const keyAction = props.apiKeyAction ?? "unchanged";
  const savedKeyVisible = hasSavedKey && keyAction === "unchanged";

  const changeMode = (next: "catalog" | "custom") => {
    modeDrafts.current[mode] = { endpointId: props.modelEndpointId, name: props.endpointName, protocol: props.modelProtocol, baseUrl: props.baseUrl, apiKey: props.apiKey, models, expanded };
    props.onSetModelAddMode?.(next);
    const saved = modeDrafts.current[next];
    if (saved) {
      props.onSetModelEndpointId(saved.endpointId);
      props.onSetEndpointName(saved.name);
      props.onSetModelProtocol(saved.protocol);
      props.onSetBaseUrl(saved.baseUrl);
      props.onSetApiKey(saved.apiKey);
      setModels(saved.models);
      setExpanded(saved.expanded);
    } else {
      setModels([]);
      setExpanded(new Set());
    }
    props.onSetApiKeyAction?.("unchanged");
    setDiscoverFeedback("");
    setDiscoverErrorOwner(next);
    setSaveError("");
    setRevealKey(false);
  };

  const discover = async () => {
    if (busy) return;
    setFetching(true);
    setSaveError("");
    setDiscoverFeedback("");
    setDiscoverErrorOwner(mode);
    setTestFeedback("");
    setShowCandidates(false);
    setDiscoverFeedback("正在获取可用模型，请稍候…");
    if (isCustom && !props.baseUrl.trim()) {
      setDiscoverFeedback("请先填写 API 地址，再获取可用模型。");
      setFetching(false);
      return;
    }
    if (!isCustom && !props.modelEndpointId.trim()) {
      setDiscoverFeedback("请先选择提供商，再获取可用模型。");
      setFetching(false);
      return;
    }
    try {
      const result = await props.onDiscoverModels();
      if (Array.isArray(result)) {
        setDiscoveredModels(result);
        if (result.length > 0) {
          setDiscoverFeedback("");
          setDiscoverErrorOwner(mode);
          props.onSetModelDiscoveryError?.("");
          setShowCandidates(true);
        } else {
          setDiscoverFeedback("接口未返回可发现模型，可继续手工填写模型 ID。");
          setDiscoverErrorOwner(mode);
          props.onSetModelDiscoveryError?.("");
        }
      } else if (props.discoveredModels.length > 0 && !props.modelDiscoveryError) {
        setDiscoverFeedback("");
        setDiscoverErrorOwner(mode);
        props.onSetModelDiscoveryError?.("");
        setShowCandidates(true);
      } else {
        setDiscoverFeedback("没有获取到可用模型，请检查 API 地址或手动添加模型。");
        setDiscoverErrorOwner(mode);
        props.onSetModelDiscoveryError?.("");
      }
    }
    catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const message = detail.startsWith("获取模型失败") ? detail : `获取模型失败：${detail}`;
      setDiscoverErrorOwner(mode);
      setDiscoverFeedback(message);
    }
    finally { setFetching(false); }
  };

  const testConnection = async () => {
    if (busy) return;
    setTestFeedback("");
    setSaveError("");
    if (isCustom && !props.baseUrl.trim()) {
      setTestFeedback("请先填写 API 地址，再测试连接。");
      return;
    }
    if (!isCustom && !props.modelEndpointId.trim()) {
      setTestFeedback("请先选择提供商，再测试连接。");
      return;
    }
    try {
      await props.onTestConnection();
    } catch (error) {
      setTestFeedback(`测试连接失败：${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const save = async () => {
    setSaveError("");
    setRetryError("");
    if (isCustom && !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(props.modelEndpointId.trim())) { setSaveError("Provider ID 须以小写字母开头，仅使用小写字母、数字和连字符。"); return; }
    const displayName = props.endpointName.trim() || props.modelEndpointId.trim();
    if (!displayName) { setSaveError("请填写显示名称。"); return; }
    if (isCustom && !/^https?:\/\//i.test(props.baseUrl.trim())) { setSaveError("请填写有效的 HTTP 或 HTTPS API 地址。"); return; }
    const ids = new Set<string>();
    for (const [index, model] of models.entries()) {
      const id = model.id.trim();
      let failure = !id ? "请填写模型 ID。" : ids.has(id) ? "模型 ID 重复。" : "";
      if (!failure && model.context.trim() && !parseCapacity(model.context)) failure = "上下文窗口须为正整数，支持 K/M。";
      if (!failure && model.output.trim() && !parseCapacity(model.output)) failure = "最大输出须为正整数，支持 K/M。";
      if (!failure && parseCapacity(model.context) && parseCapacity(model.output) && parseCapacity(model.output)! > parseCapacity(model.context)!) failure = "最大输出不能超过上下文窗口。";
      if (!failure) failure = validateReasoningEfforts(model.reasoningEfforts, props.modelProtocol, props.modelEndpointId) ?? "";
      if (failure) { setExpanded((before) => new Set([...before, model.key])); setModelListOpen(true); setSaveError(`模型 ${index + 1}：${failure}`); return; }
      ids.add(id);
    }
    if (isCustom && models.length === 0) { setSaveError("请至少添加一个模型。"); return; }
    const cleaned: DiscoveredModel[] = models.map((model) => ({
      id: model.id.trim(), name: model.name.trim() || model.id.trim(), maxContextWindow: parseCapacity(model.context),
      maxOutput: parseCapacity(model.output), supportsVision: model.vision, toolCalling: model.tools,
      thinking: model.thinking, reasoningEfforts: model.reasoningEfforts,
    }));
    try { await props.onSaveModel(cleaned, { restoreDefaults: models.length === 0 && !isCustom, apiKeyAction: keyAction }, displayName); }
    catch (error) { setSaveError(error instanceof Error ? error.message : String(error)); }
  };

  const changeRetryMode = (mode: "" | "normal" | "always") => {
    setRetryError("");
    let next: RetryPolicyConfig | undefined;
    if (mode === "normal") {
      next = props.retryPolicy?.mode === "normal"
        ? props.retryPolicy
        : { mode: "normal", maxRetries: 5, retryableCodes: ["EMPTY_RESPONSE", "INVALID_TOOL_ARGUMENTS", "RATE_LIMIT", "SERVER", "TIMEOUT", "TRANSPORT"], backoff: { initialDelayMs: 500, maxDelayMs: 10000, jitterRatio: 0.1 } };
    } else if (mode === "always") {
      next = props.retryPolicy?.mode === "always"
        ? props.retryPolicy
        : { mode: "always", backoff: { initialDelayMs: 500, maxDelayMs: 10000, jitterRatio: 0.1 } };
    }
    props.onSetRetryPolicy(next);
  };

  const addableEndpoints = props.endpoints.filter((item) => item.builtIn);
  const canDiscover = isCustom ? !!props.baseUrl.trim() : !!props.modelEndpointId.trim();
  const patchModel = (key: number, patch: Partial<ModelDraft>) => setModels((before) => before.map((model) => model.key === key ? { ...model, ...patch } : model));
  const retryMode = props.retryPolicy?.mode ?? "";

  return (
    <div className="omni-model-editor is-inline">
      {!props.adding && <header className="omni-model-provider-row"><div className="omni-model-provider-title"><strong>{props.endpointName || props.modelEndpointId}</strong>{isCustom && <span>自定义</span>}<span className={`omni-model-status-dot ${hasSavedKey ? "is-ready" : "is-error"}`} aria-label={hasSavedKey ? "已配置 API 密钥" : "未配置 API 密钥"} /></div>{isCustom && props.onRemoveProvider && <button type="button" className="omni-model-provider-remove" disabled={busy} onClick={() => void props.onRemoveProvider?.(props.modelEndpointId)}>删除</button>}</header>}
      <div className="omni-model-editor__body">
        <fieldset disabled={busy} className="omni-model-editor__fields">
          {props.adding && <>
            <div className="omni-model-mode-switch omni-model-editor__modes" role="group" aria-label="新增方式">{([["catalog", "第三方模型提供商"], ["custom", "自定义模型 API"]] as const).map(([value, label]) => <button key={value} type="button" disabled={value === "catalog" && addableEndpoints.length === 0} aria-pressed={mode === value} className={mode === value ? "omni-model-mode-switch__active" : "omni-model-mode-switch__inactive"} onClick={() => changeMode(value)}>{label}</button>)}</div>
            <p className="omni-model-editor__intro">{isCustom ? "连接中转站、自部署服务或其他兼容接口，填写 API 地址、协议和模型。" : "从内置目录中选择提供商，填入 API 密钥即可使用。"}</p>
            {isCustom ? <div className="omni-model-editor__field-pair"><label className="omni-model-editor__field"><span>Provider ID</span><input aria-label="Provider ID" value={props.modelEndpointId} placeholder="acme-gateway" onChange={(event) => props.onSetModelEndpointId(event.target.value)} className="omni-knowledge-model-input" /><small>以小写字母开头，用于唯一标识提供商。</small></label><label className="omni-model-editor__field"><span>显示名称</span><input aria-label="显示名称" value={props.endpointName} placeholder={props.modelEndpointId || "显示名称"} onChange={(event) => props.onSetEndpointName(event.target.value)} className="omni-knowledge-model-input" /></label></div> : <div className="omni-model-editor__field omni-model-editor__provider"><span>提供商</span><OmniSelect value={props.modelEndpointId} onChange={(id) => { props.onChooseEndpoint(id); setModels([]); setExpanded(new Set()); }} ariaLabel="模型提供商" options={addableEndpoints.map((item) => ({ value: item.id, label: item.name }))} />
            </div>}
            {isCustom && <div className="omni-model-editor__field-pair"><div className="omni-model-editor__field"><span>API 协议</span><OmniSelect value={props.modelProtocol} onChange={(value) => props.onSetModelProtocol(value as typeof props.modelProtocol)} ariaLabel="API 协议" options={[{ value: "openai", label: "OpenAI Chat Completions" }, { value: "claude", label: "Anthropic Messages" }, { value: "gemini", label: "Google Gemini" }, { value: "ollama", label: "Ollama" }]} /></div><label className="omni-model-editor__field"><span>API 地址</span><input aria-label="API 地址" value={props.baseUrl} onChange={(event) => props.onSetBaseUrl(event.target.value)} placeholder="https://gateway.example/v1" className="omni-knowledge-model-input" /></label></div>}
          </>}
          <div className="omni-model-editor__key"><label htmlFor={`${fieldId}-key`}>API 密钥</label>{savedKeyVisible ? <div className="omni-model-editor__key-value"><span>••••••</span><button type="button" aria-label="替换 API 密钥" onClick={() => { props.onSetApiKey(""); props.onSetApiKeyAction?.("replace"); }}><Pencil size={16} /></button><button type="button" aria-label="清除 API 密钥" onClick={() => { props.onSetApiKey(""); props.onSetApiKeyAction?.("clear"); }}><Trash2 size={16} /></button></div> : <div className="omni-model-editor__key-input"><input id={`${fieldId}-key`} className="omni-knowledge-model-input" type={revealKey ? "text" : "password"} autoComplete="new-password" placeholder={props.modelProtocol === "ollama" ? "本地服务可留空" : "输入 API 密钥"} value={props.apiKey === "********" ? "" : props.apiKey} onChange={(event) => { props.onSetApiKey(event.target.value); props.onSetApiKeyAction?.("replace"); }} /><button type="button" aria-label={revealKey ? "隐藏 API 密钥" : "显示 API 密钥"} onClick={() => setRevealKey((before) => !before)}>{revealKey ? <EyeOff size={16} /> : <Eye size={16} />}</button></div>}</div>
          <section className="omni-model-editor__section"><div className="omni-model-editor__section-heading"><button type="button" className="omni-model-editor__disclosure" aria-expanded={modelListOpen} onClick={() => setModelListOpen((before) => !before)}>模型{modelListOpen ? <ChevronDown size={15} /> : <ChevronRight size={15} />}</button>{models.length > 0 && <span className="omni-model-hint">已自定义</span>}{!isCustom && models.length > 0 && <button type="button" className="omni-model-editor__reset" onClick={() => { setModels([]); setExpanded(new Set()); }}>恢复默认</button>}<button type="button" className="omni-model-editor__fetch" disabled={busy || !canDiscover} title={!canDiscover ? (isCustom ? "请先填写 API 地址" : "请先选择提供商") : undefined} onClick={() => void discover()}>{fetching || props.discoveringModels ? "获取中…" : "获取可用模型"}</button></div>
            {modelListOpen && <div className="omni-model-editor__models">
              {models.length === 0 && !isCustom && <p className="omni-model-editor__empty">正在使用内置目录的全部模型；挑选或添加模型后，只提供列表中的模型。</p>}
              {models.map((model, index) => <div key={model.key} className="omni-model-editor__model-row">
                <button type="button" className="omni-model-editor__model-toggle" aria-label={`模型 ${index + 1}：${model.id || "新模型"}`} aria-expanded={expanded.has(model.key)} onClick={() => setExpanded((before) => { const next = new Set(before); if (!next.delete(model.key)) next.add(model.key); return next; })}>
                  <span>{model.id || "新模型"}</span><span>{model.name}</span>{expanded.has(model.key) ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                </button>
                {expanded.has(model.key) && <div className="omni-model-editor__model-details">
                  <label className="omni-model-editor__field"><span>模型 ID</span><input aria-label={`模型 ID ${index + 1}`} value={model.id} onChange={(event) => patchModel(model.key, { id: event.target.value })} className="omni-knowledge-model-input" /></label>
                  <label className="omni-model-editor__field"><span>模型名称</span><input aria-label={`模型名称 ${index + 1}`} value={model.name} onChange={(event) => patchModel(model.key, { name: event.target.value })} className="omni-knowledge-model-input" /></label>
                  <label className="omni-model-editor__field"><span>上下文窗口</span><input aria-label={`上下文窗口 ${index + 1}`} value={model.context} onChange={(event) => patchModel(model.key, { context: event.target.value })} className="omni-knowledge-model-input" placeholder="1M" /></label>
                  <label className="omni-model-editor__field"><span>最大输出 token 数</span><input aria-label={`最大输出 token 数 ${index + 1}`} value={model.output} onChange={(event) => patchModel(model.key, { output: event.target.value })} className="omni-knowledge-model-input" placeholder="128K" /></label>
                  <div className="omni-model-editor__input-types"><span>输入类型</span><label><input type="checkbox" checked disabled />文本</label><label><input type="checkbox" checked={!!model.vision} onChange={(event) => patchModel(model.key, { vision: event.target.checked })} />图片</label></div>
                  <label className="omni-model-editor__input-types"><input type="checkbox" checked={!!model.tools} onChange={(event) => patchModel(model.key, { tools: event.target.checked })} />工具调用</label>
                  <ModelReasoningEfforts value={model.reasoningEfforts} protocol={props.modelProtocol} provider={props.modelEndpointId} position={index + 1} onChange={(value) => patchModel(model.key, { reasoningEfforts: value })} />
                </div>}
              </div>)}
              <button type="button" className="omni-model-editor__add-model" onClick={() => { const key = nextKey.current++; setModels((before) => [...before, { key, id: "", name: "", context: "", output: "" }]); setExpanded((before) => new Set([...before, key])); }}><Plus size={14} />添加模型</button>
            </div>}</section>
          {(!props.adding || !isCustom) && <section className="omni-model-editor__section"><button type="button" className="omni-model-editor__disclosure" aria-expanded={advancedOpen} onClick={() => setAdvancedOpen((before) => !before)}>高级设置{advancedOpen ? <ChevronDown size={15} /> : <ChevronRight size={15} />}</button>{advancedOpen && <div className="omni-model-editor__advanced">{isCustom && <label className="omni-model-editor__field"><span>显示名称</span><input value={props.endpointName} onChange={(event) => props.onSetEndpointName(event.target.value)} className="omni-knowledge-model-input" /></label>}{isCustom && <div className="omni-model-editor__field"><span>API 协议</span><OmniSelect value={props.modelProtocol} onChange={(value) => props.onSetModelProtocol(value as typeof props.modelProtocol)} ariaLabel="API 协议" options={[{ value: "openai", label: "OpenAI Chat Completions" }, { value: "claude", label: "Anthropic Messages" }, { value: "gemini", label: "Google Gemini" }, { value: "ollama", label: "Ollama" }]} /></div>}<label className="omni-model-editor__field"><span>API 地址</span><input value={props.baseUrl} onChange={(event) => props.onSetBaseUrl(event.target.value)} placeholder={endpoint?.baseUrl || "https://gateway.example/v1"} className="omni-knowledge-model-input" /></label><label className="omni-model-editor__field"><span>重试策略</span><select aria-label="重试策略" value={retryMode} onChange={(event) => changeRetryMode(event.target.value as "" | "normal" | "always")} className="omni-knowledge-model-input"><option value="">默认（仅临时错误）</option><option value="normal">仅临时错误</option><option value="always">所有错误</option></select><small>{retryMode === "always" ? "失败的请求会持续重试，直到成功或本轮被停止。" : "临时错误最多重试 5 次；空响应、工具参数无效、限流、超时和服务端错误会重试。"}</small></label>{retryError && <p role="alert" className="omni-model-danger-text">{retryError}</p>}</div>}</section>}
        </fieldset>
      </div>
      {(discoverFeedback || (discoverErrorOwner === mode && props.modelDiscoveryError)) && <p role={discoverFeedback === "正在获取可用模型，请稍候…" ? "status" : "alert"} className="omni-model-warning-text omni-model-editor__discovery-feedback">{discoverFeedback || (discoverErrorOwner === mode ? props.modelDiscoveryError : "")}</p>}
      <footer className="omni-model-editor__footer">{saveError && <p role="alert" className="omni-model-danger-text omni-model-editor__save-error">{saveError}</p>}{testFeedback && <p role="alert" className="omni-model-danger-text omni-model-editor__save-error">{testFeedback}</p>}<div className="omni-model-editor__actions">{(isCustom || canDiscover) && <div className="omni-model-editor__connection">{props.testResult !== null && <span role="status" className={`omni-model-status-dot ${props.testResult ? "is-ready" : "is-error"}`} aria-label={props.testResult ? "连接成功" : "连接失败"} title={props.testResult ? "连接成功" : "连接失败"} />}<button type="button" className="omni-knowledge-button omni-knowledge-button--secondary" disabled={busy} onClick={() => void testConnection()}>{props.testingConnection ? "测试中…" : "测试连接"}</button></div>}<button type="button" disabled={busy} onClick={props.onCloseModelForm} className="omni-knowledge-button omni-knowledge-button--secondary">取消</button><button type="button" disabled={busy} onClick={() => void save()} className="omni-knowledge-button omni-knowledge-button--primary">{props.savingModel ? "保存中…" : props.adding && isCustom ? "创建" : "应用"}</button></div></footer>
      {showCandidates && <CandidatePicker candidates={discoveredModels} models={models} onClose={() => setShowCandidates(false)} onAdopt={(selected) => { setModels(selected); setModelListOpen(true); setShowCandidates(false); }} />}
    </div>
  );
}
