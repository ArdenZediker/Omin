import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Plus } from "lucide-react";
import type { CustomModelConfig, DiscoveredModel, ModelProtocol, RetryPolicyConfig } from "../../adapters/types";
import { useDialogFocus } from "../../hooks/useDialogFocus";
import ModelConnectionEditor from "./ModelConnectionEditor";
import OmniSwitch from "../ui/OmniSwitch";

type Endpoint = { id: string; name: string; baseUrl: string; protocol: ModelProtocol; builtIn?: boolean };

export type ModelSettingsProps = {
  endpoints: Endpoint[];
  configuredProviders: string[];
  providerEnabled?: (id: string) => boolean;
  providerHasKey: (endpointId: string) => boolean;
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
  retryPolicy?: RetryPolicyConfig;
  modelId: string;
  modelName?: string;
  modelDiscoveryError: string;
  apiKeyAction?: "unchanged" | "replace" | "clear";
  onOpenNewModelForm: (endpointId?: string) => void;
  onOpenEditModelForm: (model: CustomModelConfig & { endpointId: string }) => void;
  onCloseModelForm: () => void;
  onSetModelAddMode?: (mode: "catalog" | "custom") => void;
  onChooseEndpoint: (id: string) => void;
  onDiscoverModels: () => void | Promise<void | DiscoveredModel[]>;
  onSetModelDiscoveryError?: (message: string) => void;
  onSetModelEndpointId: (value: string) => void;
  onSetModelProtocol: (value: ModelProtocol) => void;
  onSetEndpointName: (value: string) => void;
  onSetBaseUrl: (value: string) => void;
  onSetApiKey: (value: string) => void;
  onSetApiKeyAction?: (action: "unchanged" | "replace" | "clear") => void;
  onSetRetryPolicy: (policy: RetryPolicyConfig | undefined) => void;
  onSetModelId: (value: string) => void;
  onSetModelName?: (value: string) => void;
  onSetDiscoveredModel?: (index: number, model: DiscoveredModel) => void;
  onTestConnection: () => void | Promise<void>;
  onSaveModel: (models?: DiscoveredModel[], options?: { restoreDefaults: boolean; apiKeyAction?: "unchanged" | "replace" | "clear" }, modelName?: string, capabilities?: DiscoveredModel) => void | Promise<void>;
  onRemoveModel: (endpointId: string, id: string) => void;
  onRemoveProvider?: (endpointId: string) => void | Promise<void>;
  onToggleProvider?: (endpointId: string, enabled: boolean) => void | Promise<void>;
  onModelChange: (modelId: string) => void | Promise<void>;
};

export default function ModelSettingsSection(props: ModelSettingsProps) {
  const [editingEndpointId, setEditingEndpointId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const configuredEndpoints = props.endpoints.filter((endpoint) =>
    props.configuredProviders.includes(endpoint.id) &&
    props.endpointModels.some((model) => model.endpointId === endpoint.id),
  );
  const availableToAdd = props.endpoints.filter((endpoint) =>
    endpoint.builtIn && !configuredEndpoints.some((configured) => configured.id === endpoint.id),
  );
  const formVisible = props.isModelFormOpen && (adding || editingEndpointId !== null);
  useDialogFocus(dialogRef, formVisible);

  const closeForm = () => {
    props.onCloseModelForm();
    setAdding(false);
    setEditingEndpointId(null);
  };

  const openAdd = () => {
    setEditingEndpointId(null);
    setAdding(true);
    props.onSetModelAddMode?.("catalog");
    props.onOpenNewModelForm(availableToAdd[0]?.id);
  };

  const openEdit = (endpointId: string) => {
    setAdding(false);
    setEditingEndpointId(endpointId);
    props.onOpenNewModelForm(endpointId);
  };

  const isProviderEnabled = (endpointId: string) => props.providerEnabled?.(endpointId) ?? true;

  return (
    <div className="omni-model-provider-page">
      <div className="omni-model-heading-row">
        <h3 className="omni-model-heading">模型</h3>
        <button type="button" className="omni-model-add-provider" onClick={openAdd}>
          <Plus size={16} /> 添加模型提供商
        </button>
      </div>

      {configuredEndpoints.map((endpoint) => {
        const open = !adding && editingEndpointId === endpoint.id && formVisible;
        const hasKey = props.providerHasKey(endpoint.id);
        return (
          <section
            key={endpoint.id}
            className={`omni-model-provider-card${open ? " is-editing" : ""}`}
            role="button"
            tabIndex={0}
            aria-label={`编辑 ${endpoint.name}`}
            onClick={() => openEdit(endpoint.id)}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                openEdit(endpoint.id);
              }
            }}
          >
            <div className="omni-model-provider-row">
                <div className="min-w-0">
                  <div className="omni-model-provider-title">
                    <strong>{endpoint.name}</strong>
                    {!endpoint.builtIn && <span>自定义</span>}
                    <span
                      role="status"
                      className={`omni-model-status-dot ${hasKey ? "is-ready" : "is-error"}`}
                      aria-label={hasKey ? "已配置 API 密钥" : "未配置 API 密钥"}
                    />
                  </div>
                </div>
                <div className="omni-model-provider-actions">
                  <span onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()}>
                    <OmniSwitch
                    checked={isProviderEnabled(endpoint.id)}
                    ariaLabel={`${isProviderEnabled(endpoint.id) ? "禁用" : "启用"} ${endpoint.name}`}
                    onChange={(checked) => { if (props.onToggleProvider) void props.onToggleProvider(endpoint.id, checked); }}
                    />
                  </span>
                </div>
            </div>
          </section>
        );
      })}

      {formVisible && createPortal(
        <div className="omni-model-editor-overlay" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) closeForm();
        }}>
          <div
            ref={dialogRef}
            className="omni-model-editor-dialog"
            role="dialog"
            aria-modal="true"
            aria-label={adding ? "添加模型提供商" : "编辑模型提供商"}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.stopPropagation();
                closeForm();
              }
            }}
          >
            <ModelConnectionEditor {...props} inline adding={adding} onCloseModelForm={closeForm} />
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
