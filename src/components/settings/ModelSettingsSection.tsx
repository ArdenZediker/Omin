import { useEffect, useRef, useState, type ReactNode } from "react";
import { Plus, X } from "lucide-react";
import type { CustomModelConfig, DiscoveredModel, ModelProtocol } from "../../adapters/types";
import OmniSelect from "../ui/OmniSelect";
import { useDialogFocus } from "../../hooks/useDialogFocus";

type Endpoint = { id: string; name: string; baseUrl: string; protocol: ModelProtocol; builtIn?: boolean };

type Props = {
  endpoints: Endpoint[];
  endpointModels: Array<CustomModelConfig & { endpointId: string; endpointName: string }>;
  availableModels: Array<{
    id: string;
    name: string;
    provider: string;
    requestModelId?: string;
    supportsVision: boolean;
    supportsStreaming: boolean;
  }>;
  currentModel: string;
  discoveredModels: DiscoveredModel[];
  discoveringModels: boolean;
  testingConnection: boolean;
  savingModel?: boolean;
  testResult: boolean | null;
  isModelFormOpen: boolean;
  editingModel: { endpointId: string; id: string } | null;
  modelAddMode?: "catalog" | "custom";
  modelEndpointId: string;
  modelProtocol: ModelProtocol;
  endpointName: string;
  baseUrl: string;
  apiKey: string;
  modelId: string;
  modelDiscoveryError: string;
  onOpenNewModelForm: () => void;
  onOpenEditModelForm: (model: CustomModelConfig & { endpointId: string }) => void;
  onCloseModelForm: () => void;
  onSetModelAddMode?: (mode: "catalog" | "custom") => void;
  onChooseEndpoint: (id: string) => void;
  onDiscoverModels: () => void | Promise<void>;
  onSetModelEndpointId: (value: string) => void;
  onSetModelProtocol: (value: ModelProtocol) => void;
  onSetEndpointName: (value: string) => void;
  onSetBaseUrl: (value: string) => void;
  onSetApiKey: (value: string) => void;
  onSetModelId: (value: string) => void;
  onTestConnection: () => void | Promise<void>;
  onSaveModel: (models?: DiscoveredModel[]) => void | Promise<void>;
  onRemoveModel: (endpointId: string, id: string) => void;
  onModelChange: (modelId: string) => void | Promise<void>;
};

function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: ReactNode }) {
  return (
    <div className="omni-model-field grid grid-cols-[84px_minmax(0,1fr)] items-start gap-x-4">
      <label className="omni-model-field__label pt-2 text-right text-[13px] leading-5" title={typeof hint === "string" ? hint : undefined}>{label}</label>
      <div className="min-w-0">
        {children}
      </div>
    </div>
  );
}

/** 区块小标题：左侧分组名，右侧一句用途提示。 */
function SectionLabel({ children, hint }: { children: ReactNode; hint?: ReactNode }) {
  return (
    <div className="omni-model-section-divider flex items-baseline justify-between gap-3 pt-4" title={typeof hint === "string" ? hint : undefined}>
      <span className="omni-model-section-label shrink-0 text-[11px] font-semibold uppercase tracking-[0.14em]">{children}</span>
    </div>
  );
}

export default function ModelSettingsSection({
  endpoints,
  endpointModels,
  availableModels,
  currentModel,
  discoveredModels,
  discoveringModels,
  testingConnection,
  savingModel = false,
  testResult,
  isModelFormOpen,
  editingModel,
  modelAddMode = "catalog",
  modelEndpointId,
  modelProtocol,
  endpointName,
  baseUrl,
  apiKey,
  modelId,
  modelDiscoveryError,
  onOpenNewModelForm,
  onOpenEditModelForm,
  onCloseModelForm,
  onSetModelAddMode = () => {},
  onChooseEndpoint,
  onDiscoverModels,
  onSetModelEndpointId,
  onSetModelProtocol,
  onSetEndpointName,
  onSetBaseUrl,
  onSetApiKey,
  onSetModelId,
  onTestConnection,
  onSaveModel,
  onRemoveModel,
  onModelChange,
}: Props) {
  const selectedMainModel = availableModels.find((model) => model.id === currentModel) ?? null;
  const modelDialogRef = useRef<HTMLDivElement>(null);
  useDialogFocus(modelDialogRef, isModelFormOpen);
  const [selectedDiscoveredModelIds, setSelectedDiscoveredModelIds] = useState<Set<string>>(new Set());
  useEffect(() => {
    setSelectedDiscoveredModelIds(new Set(discoveredModels.map((model) => model.id)));
  }, [discoveredModels]);
  const selectedDiscoveredModels = discoveredModels.filter((model) => selectedDiscoveredModelIds.has(model.id));

  return (
    <div className="omni-model-stack min-w-0 space-y-5">
      <section className="omni-model-section-card min-w-0 space-y-4">
        <div className="omni-model-section-divider border-b pb-2">
          <h3 className="omni-model-heading text-sm font-medium">主模型</h3>
        </div>
        <Field label="当前主模型">
          <div className="space-y-2">
            <OmniSelect
              value={selectedMainModel?.id ?? ""}
              onChange={(value) => void onModelChange(value)}
              disabled={availableModels.length === 0}
              ariaLabel="当前主模型"
              placeholder="先新增并保存一个聊天模型"
              options={
                availableModels.length === 0
                  ? [{ value: "", label: "先新增并保存一个聊天模型", disabled: true }]
                  : availableModels.map((model) => ({ value: model.id, label: model.name }))
              }
            />
            <p className="omni-model-hint omni-settings-muted text-[11px]">
              {selectedMainModel
                ? `${selectedMainModel.provider} / ${selectedMainModel.requestModelId || selectedMainModel.id}`
                : "暂无可用主模型，请先新增模型并测试通过。"}
            </p>
          </div>
        </Field>
      </section>

      <section className="omni-model-section-card min-w-0 space-y-3">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="omni-model-list-heading text-xs font-medium">模型列表</div>
          </div>
          <button onClick={onOpenNewModelForm} className="omni-model-add-button inline-flex shrink-0 items-center gap-1.5 px-2.5 py-1.5 text-xs" type="button">
            <Plus size={14} strokeWidth={1.8} />
            <span>新增模型</span>
          </button>
        </div>
        <div className="omni-model-list max-h-[360px] space-y-1 overflow-y-auto overscroll-contain pr-1 [scrollbar-gutter:stable]">
          {endpointModels.length === 0 ? (
            <div className="omni-model-empty rounded-md border border-dashed px-4 py-8 text-center text-xs">
              暂无自定义模型，点击右上角新增。
            </div>
          ) : (
            endpointModels.map((model) => {
              const isCurrentMainModel = model.id === currentModel;
              const capabilities = [
                model.supportsVision && "视觉",
                model.supportsStreaming && "流式",
                model.toolCalling && "工具",
                model.thinking && "思考",
              ].filter(Boolean);

              return (
                <button
                  key={model.id}
                  onClick={() => onOpenEditModelForm(model)}
                  aria-pressed={isCurrentMainModel}
                  className="omni-knowledge-model-card omni-model-card flex w-full items-center gap-4 rounded-lg border px-3 py-2.5 text-left text-xs transition-colors"
                  data-active={isCurrentMainModel}
                  type="button"
                >
                  <span className="omni-model-card__identity min-w-0 flex-1">
                    <span className="omni-knowledge-model-card__name block truncate text-[13px] font-medium">{model.name}</span>
                    <span className="omni-knowledge-model-card__meta mt-0.5 block truncate font-mono text-[11px]">{model.requestModelId || model.id}</span>
                  </span>
                  <span className="omni-model-card__details flex shrink-0 items-center gap-3">
                  {isCurrentMainModel && (
                    <span className="omni-knowledge-chip omni-knowledge-chip--selected whitespace-nowrap px-1.5 py-0.5 text-[10px]">当前主模型</span>
                  )}
                    <span className="omni-model-card__provider max-w-[120px] truncate text-[11px]">{model.endpointName}</span>
                    <span className="omni-model-card__caps whitespace-nowrap text-[11px]">{capabilities.join(" · ") || "基础对话"}</span>
                  </span>
                </button>
              );
            })
          )}
        </div>
      </section>

      {isModelFormOpen && (
        <div className="omni-model-section-modal absolute inset-0 z-20 flex items-center justify-center bg-[var(--omni-overlay-scrim)] px-6">
            <div
              ref={modelDialogRef}
              className="omni-model-dialog flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl"
              role="dialog"
              aria-modal="true"
              aria-labelledby="omni-chat-model-dialog-title"
              tabIndex={-1}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.stopPropagation();
                  onCloseModelForm();
                }
              }}
            >
            <div className="omni-model-section-divider flex items-center justify-between gap-4 border-b px-5 py-3.5">
              <div className="min-w-0">
                <h3 id="omni-chat-model-dialog-title" className="omni-model-heading text-sm font-semibold">{editingModel ? "编辑模型" : "新增模型"}</h3>
                <p className="omni-model-hint mt-0.5 truncate text-xs">{modelId.trim() || "选择提供商与模型"}</p>
              </div>
              <button
                onClick={onCloseModelForm}
                aria-label="关闭"
                className="omni-knowledge-model-dialog__close shrink-0 rounded-md px-2 py-1 text-base leading-none"
                type="button"
              >
                <X size={18} strokeWidth={1.8} />
              </button>
            </div>
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-5 py-4 [scrollbar-gutter:stable]">
              <div className="omni-model-mode-switch grid grid-cols-2 gap-1 rounded-lg p-1" role="group" aria-label="新增方式">
                <button
                  type="button"
                  aria-pressed={modelAddMode === "catalog"}
                  onClick={() => onSetModelAddMode("catalog")}
                  className={`rounded-md px-3 py-2 text-left text-xs transition-colors ${modelAddMode === "catalog" ? "omni-model-mode-switch__active" : "omni-model-mode-switch__inactive"}`}
                >
                  <span className="block font-medium">第三方模型提供商</span>
                  <span className="mt-0.5 block text-[11px] opacity-75">使用内置提供商配置</span>
                </button>
                <button
                  type="button"
                  aria-pressed={modelAddMode === "custom"}
                  onClick={() => onSetModelAddMode("custom")}
                  className={`rounded-md px-3 py-2 text-left text-xs transition-colors ${modelAddMode === "custom" ? "omni-model-mode-switch__active" : "omni-model-mode-switch__inactive"}`}
                >
                  <span className="block font-medium">自定义模型 API</span>
                  <span className="mt-0.5 block text-[11px] opacity-75">连接中转或自部署接口</span>
                </button>
              </div>

              {modelAddMode === "catalog" ? (
                <>
                  <SectionLabel hint="选择已支持的模型提供商">提供商</SectionLabel>
                  <Field label="模型提供商">
                    <OmniSelect
                      value={endpoints.some((endpoint) => endpoint.id === modelEndpointId && endpoint.builtIn) ? modelEndpointId : (endpoints.find((endpoint) => endpoint.builtIn)?.id ?? "")}
                      onChange={onChooseEndpoint}
                      ariaLabel="模型提供商"
                      options={endpoints
                        .filter((endpoint) => endpoint.builtIn)
                        .map((endpoint) => ({ value: endpoint.id, label: endpoint.name }))}
                    />
                  </Field>
                </>
              ) : (
                <>
                  <SectionLabel hint="添加连接配置后，可复用其 API 地址和密钥">已配置的自定义接口</SectionLabel>
                  {endpoints.some((endpoint) => !endpoint.builtIn) && (
                    <Field label="选择接口">
                      <OmniSelect
                        value={endpoints.some((endpoint) => endpoint.id === modelEndpointId && !endpoint.builtIn) ? modelEndpointId : "__new__"}
                        onChange={onChooseEndpoint}
                        ariaLabel="选择自定义接口"
                        options={[
                          { value: "__new__", label: "新建自定义接口" },
                          ...endpoints.filter((endpoint) => !endpoint.builtIn).map((endpoint) => ({ value: endpoint.id, label: endpoint.name })),
                        ]}
                      />
                    </Field>
                  )}
                </>
              )}
              {modelAddMode === "custom" && (
                <>
                <SectionLabel hint="自定义服务连接信息">接口配置</SectionLabel>
                {!endpoints.some((endpoint) => endpoint.id === modelEndpointId) && (
                <Field label="接口 ID">
                  <input
                    value={modelEndpointId}
                    onChange={(e) => onSetModelEndpointId(e.target.value)}
                    placeholder="my-gateway"
                    className="omni-knowledge-model-input h-9 w-full rounded-[8px] px-3 text-sm"
                  />
                </Field>
              )}
              <Field label="显示名称">
                <input value={endpointName} onChange={(e) => onSetEndpointName(e.target.value)} className="omni-knowledge-model-input h-9 w-full rounded-[8px] px-3 text-sm" />
              </Field>
              <Field label="接口地址">
                <input
                  value={baseUrl}
                  onChange={(e) => onSetBaseUrl(e.target.value)}
                  placeholder="留空使用官方默认端点"
                  className="omni-knowledge-model-input h-9 w-full rounded-[8px] px-3 text-sm"
                />
              </Field>
              <Field label="接口协议" hint="决定请求体、鉴权头和流式解析方式">
                <OmniSelect
                  value={modelProtocol}
                  onChange={(value) => onSetModelProtocol(value as ModelProtocol)}
                  ariaLabel="接口协议"
                  options={[
                    { value: "openai", label: "OpenAI Compatible" },
                    { value: "claude", label: "Anthropic Messages" },
                    { value: "gemini", label: "Google Gemini" },
                    { value: "ollama", label: "Ollama Native" },
                  ]}
                />
              </Field>
                </>
              )}
              <Field label="访问密钥">
                <input
                  type="password"
                  value={apiKey}
                  onFocus={() => apiKey === "********" && onSetApiKey("")}
                  onChange={(e) => onSetApiKey(e.target.value)}
                  placeholder="Ollama 或免鉴权本地接口可留空"
                  className="omni-knowledge-model-input h-9 w-full rounded-[8px] px-3 text-sm"
                />
              </Field>
              <SectionLabel hint="模型标识与内置能力">模型</SectionLabel>
              {modelAddMode === "custom" && (
                <Field label="模型 ID" hint="手工填写，或从接口获取模型列表">
                  <div className="flex items-center gap-2">
                    <input
                      value={modelId}
                      onChange={(e) => onSetModelId(e.target.value)}
                      className="omni-knowledge-model-input h-9 min-w-0 flex-1 rounded-[8px] px-3 text-sm"
                    />
                    <button
                      onClick={onDiscoverModels}
                      disabled={discoveringModels || !modelEndpointId.trim() || !endpointName.trim()}
                      className="omni-knowledge-button omni-knowledge-button--secondary h-9 shrink-0 rounded-[8px] px-3 text-xs disabled:opacity-40"
                      type="button"
                    >
                      {discoveringModels ? "获取中..." : "获取模型"}
                    </button>
                  </div>
                </Field>
              )}
              {modelAddMode === "catalog" && discoveredModels.length > 0 && (
                <SectionLabel hint="选择要加入模型列表的项目">模型清单</SectionLabel>
              )}
              {modelDiscoveryError && (
                <Field label="">
                  <p className="omni-model-warning-text text-[11px] leading-4">{modelDiscoveryError}</p>
                </Field>
              )}
              {discoveredModels.length > 0 && (
                <Field label="发现结果" hint={`${discoveredModels.length} 个可用模型`}>
                  <div className="mb-1 flex justify-end">
                    <button
                      type="button"
                      className="omni-model-hint text-[11px] underline underline-offset-2"
                      onClick={() => setSelectedDiscoveredModelIds(
                        selectedDiscoveredModelIds.size === discoveredModels.length
                          ? new Set()
                          : new Set(discoveredModels.map((model) => model.id)),
                      )}
                    >
                      {selectedDiscoveredModelIds.size === discoveredModels.length ? "取消全选" : "全选"}
                    </button>
                  </div>
                  <div className="omni-model-discovered-list max-h-32 space-y-1 overflow-y-auto rounded-md p-1.5">
                    {discoveredModels.map((model) => (
                      <label
                        key={model.id}
                        className={`omni-model-discovered-option flex w-full cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-left text-xs ${
                          selectedDiscoveredModelIds.has(model.id) ? "omni-model-discovered-option--active" : ""
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={selectedDiscoveredModelIds.has(model.id)}
                          onChange={() => setSelectedDiscoveredModelIds((current) => {
                            const next = new Set(current);
                            if (next.has(model.id)) next.delete(model.id);
                            else next.add(model.id);
                            return next;
                          })}
                          aria-label={`导入 ${model.name}`}
                        />
                        <span className="min-w-0 flex-1 truncate font-medium">{model.name}</span>
                        <span className="omni-knowledge-model-card__meta max-w-[55%] truncate font-mono text-[10px]">{model.id}</span>
                      </label>
                    ))}
                  </div>
                  {selectedDiscoveredModels.length > 0 && (
                    <p className="omni-model-hint mt-1 text-[11px]">已选择 {selectedDiscoveredModels.length} 个模型，导入时使用接口返回的模型信息。</p>
                  )}
                </Field>
              )}
            </div>
            <div className="omni-model-modal-footer omni-model-section-divider flex flex-wrap items-center gap-2 border-t px-5 py-3.5">
              <button
                onClick={onTestConnection}
                disabled={testingConnection || !modelEndpointId.trim() || !endpointName.trim()}
                className="omni-knowledge-button omni-knowledge-button--secondary rounded-md px-4 disabled:opacity-40"
                type="button"
              >
                {testingConnection ? "测试中..." : "测试连接"}
              </button>
              <button
                onClick={() => onSaveModel(selectedDiscoveredModels.length > 0 ? selectedDiscoveredModels : undefined)}
                disabled={testingConnection || savingModel || !modelEndpointId.trim() || !endpointName.trim() || (!modelId.trim() && selectedDiscoveredModels.length === 0)}
                className="omni-knowledge-button omni-knowledge-button--primary rounded-md px-4 disabled:opacity-40"
                type="button"
              >
                {savingModel ? "保存中..." : selectedDiscoveredModels.length > 0 ? `导入 ${selectedDiscoveredModels.length} 个模型` : "保存模型"}
              </button>
              <button onClick={onCloseModelForm} className="omni-knowledge-button omni-knowledge-button--secondary rounded-md px-4" type="button">
                取消
              </button>
              <div className="ml-auto flex items-center gap-3">
                {testResult === true && <span className="omni-model-success-text text-xs">连接成功</span>}
                {testResult === false && <span className="omni-model-danger-text text-xs">连接失败</span>}
                {editingModel && (
                  <button
                    onClick={() => onRemoveModel(editingModel.endpointId, editingModel.id)}
                    className="omni-knowledge-button omni-knowledge-button--danger rounded-md px-4"
                    type="button"
                  >
                    删除模型
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
