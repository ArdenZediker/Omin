import { useEffect, useMemo, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { emit, listen } from "@tauri-apps/api/event";
import { showCompactWindow } from "../app/window";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { Cuboid, Database, MessageSquareText, Monitor, Paintbrush, PawPrint, Settings, X } from "lucide-react";
import { ModelRegistry, modelRegistry, saveProviderConfigs } from "../adapters/registry";
import { BUILTIN_MODELS, PROVIDER_DEFAULTS } from "../adapters/modelCatalog";
import { getPiAiCatalogModels } from "../adapters/piAiCatalog";
import type { CustomModelConfig, DiscoveredModel, ModelProtocol, RetryPolicyConfig } from "../adapters/types";
import { resolveReasoningEffort } from "../adapters/chatOptions";
import { CapabilityIcon } from "./icons/OmniIcons";
import { BASIC_SETTINGS_STORAGE_KEY, DEFAULT_BASIC_SETTINGS } from "../app/constants";
import {
  loadCodexPetLibraryState,
  loadCodexPetPackages,
  importCodexPetPackage,
  saveCodexPetLibraryState,
} from "../app/pets/codexPetStore";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { getPetWindowScale } from "../app/compactPetScale";
import { setCompactPetHidden } from "../app/compactVisibility";
import {
  DEFAULT_CODEX_PET_LIBRARY_STATE,
  type CodexPetLibraryState,
  type CodexPetPackage,
} from "../app/pets/codexPetTypes";
import type { BasicSettings } from "../app/types";
import { type ThemeMode } from "../app/settings";
import { useThemeSync } from "../hooks/useThemeSync";
import { COMPACT_WINDOW_LABEL } from "../app/constants";
import { saveSqliteBackedValue } from "../app/sqliteStorage";
import { applyOpenMainShortcut } from "../app/globalShortcut";
import { shortcutFromEvent } from "../app/shortcuts";
import { resolveCurrentModelId } from "../chat/modelSelection";
import {
  loadBasicSettings,
  removeModelConnectionStatus,
  saveBasicSettings,
  saveModelConnectionStatus,
} from "../app/settingsStore";
import { loadKnowledgeEmbeddingConfig, saveKnowledgeEmbeddingConfig, type KnowledgeEmbeddingConfig } from "../chat/knowledgeEmbedding";
import {
  loadKnowledgeMultimodalConfig,
  saveKnowledgeMultimodalConfig,
  type KnowledgeMultimodalConfig,
} from "../chat/knowledgeMultimodal";
import {
  removeUsagePreferencesForModel,
} from "../chat/storage";
import BasicSettingsSection from "./settings/BasicSettingsSection";
import CodexPetSection from "./settings/CodexPetSection";
import FloatingWindowSettingsSection from "./settings/FloatingWindowSettingsSection";
import KnowledgeEmbeddingSection from "./settings/KnowledgeEmbeddingSection";
import KnowledgeMultimodalSection from "./settings/KnowledgeMultimodalSection";
import ModelSettingsSection from "./settings/ModelSettingsSection";
import PersonalizationSettingsSection from "./settings/PersonalizationSettingsSection";
import StorageSettingsSection from "./settings/StorageSettingsSection";

interface SettingsPanelProps {
  onClose: () => void;
  onModelChange: (modelId: string) => void;
}
type SettingsSection = "basic" | "floating-window" | "pets" | "personalization" | "models" | "storage" | "plugins";
type ModelConfigSection = "chat" | "embedding" | "multimodal";
type ModelSectionCard = {
  title: string;
  icon: typeof Settings;
  count: number;
};
type ModelSectionCards = Record<ModelConfigSection, ModelSectionCard>;
type RawRegistry = {
  configs: Map<string, {
    apiKey: string;
    baseUrl?: string;
    name?: string;
    protocol?: ModelProtocol;
    customModels?: CustomModelConfig[];
  }>;
};
type ShortcutSettingKey = keyof Pick<BasicSettings, "openMainShortcut" | "switchPreviousModelShortcut">;
/** 内置厂商端点预设（单源来自 modelCatalog） */
const DEFAULT_ENDPOINTS = Object.entries(PROVIDER_DEFAULTS)
  .filter(([id, value]) => value.selectable !== false && getPiAiCatalogModels(id).length > 0)
  .map(([id, value]) => ({ id, name: value.label, baseUrl: value.baseUrl, protocol: value.protocol, builtIn: true }));

function getEndpointModelOptions(provider: string): DiscoveredModel[] {
  const options = new Map<string, DiscoveredModel>();
  for (const model of getPiAiCatalogModels(provider)) {
    options.set(model.id, {
      id: model.id,
      name: model.name,
      maxContextWindow: model.contextWindow,
      maxOutput: model.maxTokens,
      supportsVision: model.supportsVision,
      toolCalling: model.toolCalling,
      thinking: model.thinking,
      reasoningEfforts: model.reasoningEfforts,
    });
  }
  for (const model of modelRegistry.getCustomModels(provider)) {
    const id = model.requestModelId || model.id.replace(`${provider}:`, "");
    options.set(id, {
      id,
      name: model.name,
      maxContextWindow: model.maxContextWindow ?? model.maxTokens,
      maxOutput: model.maxOutput,
      supportsVision: model.supportsVision,
      toolCalling: model.toolCalling,
      thinking: model.thinking,
      reasoningEfforts: model.reasoningEfforts,
    });
  }
  return [...options.values()];
}

function getRawApiKey(id: string) {
  return (modelRegistry as unknown as RawRegistry).configs.get(id)?.apiKey || "";
}

function resolveFormApiKey(endpointId: string, apiKeyInput: string) {
  const trimmed = apiKeyInput.trim();
  if (trimmed && trimmed !== "********") {
    return trimmed;
  }

  return getRawApiKey(endpointId);
}

function resolveApiKeyWrite(endpointId: string, apiKeyInput: string, action: "unchanged" | "replace" | "clear") {
  if (action === "clear") return "";
  if (action === "replace") return apiKeyInput.trim();
  return getRawApiKey(endpointId);
}

export default function SettingsPanel({ onClose, onModelChange }: SettingsPanelProps) {
  const [section, setSection] = useState<SettingsSection>("basic");
  const [modelSection, setModelSection] = useState<ModelConfigSection>("chat");
  const [version, setVersion] = useState(0);
  const [currentModel, setCurrentModel] = useState(modelRegistry.getCurrentModel());
  const { themeMode, setMode: setThemeMode, themeConfig, themeSettings, setThemeSettings } = useThemeSync();
  const [basicSettings, setBasicSettings] = useState<BasicSettings>(
    loadBasicSettings(BASIC_SETTINGS_STORAGE_KEY, DEFAULT_BASIC_SETTINGS)
  );

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    void listen<{ settings: BasicSettings }>("omni-basic-settings-changed", (event) => {
      if (event.payload?.settings) setBasicSettings(event.payload.settings);
    }).then((cleanup) => {
      unlisten = cleanup;
    });
    return () => unlisten?.();
  }, []);
  const [codexPetPackages, setCodexPetPackages] = useState<CodexPetPackage[]>([]);
  const [codexPetLibraryState, setCodexPetLibraryState] = useState<CodexPetLibraryState>(DEFAULT_CODEX_PET_LIBRARY_STATE);
  const [codexPetHome, setCodexPetHome] = useState("");
  const [isDesktopPetAwake, setIsDesktopPetAwake] = useState(false);
  const [knowledgeEmbeddingConfig, setKnowledgeEmbeddingConfig] = useState<KnowledgeEmbeddingConfig>(loadKnowledgeEmbeddingConfig);
  const [knowledgeMultimodalConfig, setKnowledgeMultimodalConfig] = useState<KnowledgeMultimodalConfig>(loadKnowledgeMultimodalConfig);
  const [recordingShortcut, setRecordingShortcut] = useState<"openMainShortcut" | "switchPreviousModelShortcut" | null>(null);
  // 「打开主界面」是 OS 级全局热键，可能因组合键被其它程序占用而注册失败。
  // 失败必须让用户看见，否则会误以为设置没生效。
  const [openMainShortcutNotice, setOpenMainShortcutNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [endpointName, setEndpointName] = useState("OpenAI 官方");
  const [baseUrl, setBaseUrl] = useState("https://api.openai.com/v1");
  const [apiKey, setApiKey] = useState("");
  const [apiKeyAction, setApiKeyAction] = useState<"unchanged" | "replace" | "clear">("unchanged");
  const [retryPolicy, setRetryPolicy] = useState<RetryPolicyConfig | undefined>();
  const [modelProtocol, setModelProtocol] = useState<ModelProtocol>("openai");
  const [testingConnection, setTestingConnection] = useState(false);
  const [savingModel, setSavingModel] = useState(false);
  const [testResult, setTestResult] = useState<boolean | null>(null);
  const [discoveringModels, setDiscoveringModels] = useState(false);
  const [discoveredModels, setDiscoveredModels] = useState<DiscoveredModel[]>([]);
  const [modelDiscoveryError, setModelDiscoveryError] = useState("");
  const [modelEndpointId, setModelEndpointId] = useState("openai");
  const [modelId, setModelId] = useState("");
  const [modelName, setModelName] = useState("");
  const [modelCapabilityPatch, setModelCapabilityPatch] = useState<DiscoveredModel | null>(null);
  const [isModelFormOpen, setIsModelFormOpen] = useState(false);
  const [editingModel, setEditingModel] = useState<{ endpointId: string; id: string } | null>(null);
  const [modelAddMode, setModelAddMode] = useState<"catalog" | "custom">("catalog");

  const endpoints = useMemo(() => {
    const map = new Map(DEFAULT_ENDPOINTS.map((entry) => [entry.id, entry]));
    for (const id of modelRegistry.getRegisteredProviders()) {
      const cfg = modelRegistry.getProviderConfig(id);
      const current = map.get(id);
      map.set(id, {
        id,
        name: cfg?.name || current?.name || id,
        baseUrl: cfg?.baseUrl || current?.baseUrl || "",
        protocol: cfg?.protocol ?? current?.protocol ?? "openai",
        builtIn: current?.builtIn ?? false,
      });
    }
    return [...map.values()];
  }, [version]);

  const endpointModels = endpoints.flatMap((endpoint) =>
    modelRegistry.getCustomModels(endpoint.id).map((model) => ({ ...model, endpointId: endpoint.id, endpointName: endpoint.name }))
  );
  const availableModels = useMemo(() => modelRegistry.getAvailableModels(), [version]);
  const resolvedCurrentModel = resolveCurrentModelId({
    savedModelId: currentModel,
    registryModelId: modelRegistry.getCurrentModel(),
    availableModels,
  });
  const modelSectionCards: ModelSectionCards = {
    chat: {
      title: "聊天模型",
      icon: MessageSquareText,
      count: endpointModels.length,
    },
    embedding: {
      title: "向量模型",
      icon: Cuboid,
      count: knowledgeEmbeddingConfig.models.length,
    },
    multimodal: {
      title: "多模态模型",
      icon: CapabilityIcon,
      count: knowledgeMultimodalConfig.models.length,
    },
  };

  useEffect(() => {
    setIsModelFormOpen(false);
    setEditingModel(null);
  }, []);

  const updateBasicSettings = (patch: Partial<BasicSettings>) => {
    if (patch.showCompactBall === false) {
      void WebviewWindow.getByLabel(COMPACT_WINDOW_LABEL)
        .then((compactWindow) => {
          if (compactWindow) {
            return compactWindow.hide();
          }
          return Promise.resolve();
        })
        .catch(() => undefined);
    }
    setBasicSettings((current) => {
      const next = { ...current, ...patch };
      saveBasicSettings(BASIC_SETTINGS_STORAGE_KEY, next);
      return next;
    });
  };

  const updateCodexPetLibraryState = (patch: Partial<CodexPetLibraryState>) => {
    setCodexPetLibraryState((current) => {
      const next = { ...current, ...patch, updatedAt: Date.now() };
      void saveCodexPetLibraryState(next);
      return next;
    });
  };

  const selectCodexPet = (petId: string) => updateCodexPetLibraryState({ activePetId: petId });

  const syncCompactVisualState = async () => {
    const compactWindow = await WebviewWindow.getByLabel(COMPACT_WINDOW_LABEL);
    const currentAppearance = typeof window === "undefined" ? "default" : localStorage.getItem("omni_compact_appearance");
    const isPetAppearance = currentAppearance === "pet";

    if (!compactWindow) {
      setIsDesktopPetAwake(false);
      return;
    }

    try {
      const visible = await compactWindow.isVisible();
      setIsDesktopPetAwake(visible && isPetAppearance);
    } catch {
      setIsDesktopPetAwake(false);
    }
  };

  const refreshCodexPets = async () => {
    const payload = await loadCodexPetPackages();
    setCodexPetPackages(payload.packages);
    setCodexPetHome(payload.codexHome);
    setCodexPetLibraryState((current) => {
      const nextActivePetId = current.activePetId && payload.packages.some((pet) => pet.id === current.activePetId)
        ? current.activePetId
        : payload.activePetId;
      if (current.activePetId === nextActivePetId) {
        return current;
      }
      return { ...current, activePetId: nextActivePetId, updatedAt: Date.now() };
    });
  };

  const importCodexPet = async () => {
    const selected = await openDialog({
      directory: true,
      multiple: false,
      title: "选择宠物文件夹",
    });
    if (typeof selected !== "string") {
      return false;
    }

    const created = await importCodexPetPackage(selected);
    const payload = await loadCodexPetPackages();
    const nextPackages = payload.packages.some((pet) => pet.id === created.id) ? payload.packages : [created, ...payload.packages];
    const nextActivePetId = payload.activePetId ?? created.id;
    setCodexPetPackages(nextPackages);
    setCodexPetHome(payload.codexHome);
    setCodexPetLibraryState((current) => {
      const nextSelection = current.activePetId && nextPackages.some((pet) => pet.id === current.activePetId)
        ? current.activePetId
        : nextActivePetId;
      if (current.activePetId === nextSelection) {
        return current;
      }
      return { ...current, activePetId: nextSelection, updatedAt: Date.now() };
    });
    return true;
  };

  useEffect(() => {
    if (!codexPetLibraryState.activePetId) {
      return;
    }

    if (!isDesktopPetAwake) {
      return;
    }

    void showCompactWindow("pet", getPetWindowScale(), COMPACT_WINDOW_LABEL)
      .catch((error) => console.error("[Omni] 悬浮球显示失败", error));
    void syncCompactVisualState();
  }, [codexPetLibraryState.activePetId, isDesktopPetAwake]);

  const enableDesktopPet = async () => {
    const compactWindow = await WebviewWindow.getByLabel(COMPACT_WINDOW_LABEL);
    if (compactWindow) {
      try {
        const visible = await compactWindow.isVisible();
        if (visible && isDesktopPetAwake) {
          setCompactPetHidden(true);
          saveSqliteBackedValue("omni_compact_appearance", "default");
          await emit("omni-compact-appearance-changed", { appearance: "default" });
          await showCompactWindow("default", 1, COMPACT_WINDOW_LABEL);
          setIsDesktopPetAwake(false);
          return;
        }
      } catch {
        // Fall through to wake pet.
      }
    }

    updateBasicSettings({ minimizeBehavior: "compact", showCompactBall: true });
    await saveCodexPetLibraryState({
      activePetId: codexPetLibraryState.activePetId,
      updatedAt: Date.now(),
    });
    saveSqliteBackedValue("omni_compact_appearance", "pet");
    setCompactPetHidden(false);
    await emit("omni-compact-appearance-changed", { appearance: "pet" });
    try {
      await showCompactWindow("pet", getPetWindowScale(), COMPACT_WINDOW_LABEL);
    } catch (error) {
      console.error("[Omni] 悬浮球显示失败", error);
      return;
    }
    setIsDesktopPetAwake(true);
  };

  const changeThemeMode = (mode: ThemeMode) => {
    setThemeMode(mode);
  };

  // 在设置页也注册一次，让用户改完立刻拿到「是否被占用」的反馈。
  // 主界面那边的 effect 会注册同一组合键（先解绑再注册，幂等）。
  const applyOpenMainShortcutFromSettings = async (shortcut: string) => {
    const result = await applyOpenMainShortcut(shortcut);
    if (result.ok) {
      setOpenMainShortcutNotice(
        shortcut
          ? { kind: "ok", text: "已注册为全局快捷键，应用未聚焦时同样可用。" }
          : { kind: "ok", text: "已取消全局快捷键绑定。" }
      );
      return;
    }
    setOpenMainShortcutNotice({ kind: "error", text: result.error ?? "全局快捷键注册失败" });
  };

  const saveCapturedShortcut = (event: Pick<KeyboardEvent, "altKey" | "ctrlKey" | "key" | "metaKey" | "shiftKey">, keyName: ShortcutSettingKey) => {
    if (event.key === "Backspace" || event.key === "Delete" || event.key === "Escape") {
      updateBasicSettings({ [keyName]: "未设置" });
      setRecordingShortcut(null);
      if (keyName === "openMainShortcut") {
        void applyOpenMainShortcutFromSettings("");
      }
      return;
    }

    const shortcut = shortcutFromEvent(event);
    if (!shortcut) {
      return;
    }

    updateBasicSettings({ [keyName]: shortcut });
    setRecordingShortcut(null);
    if (keyName === "openMainShortcut") {
      void applyOpenMainShortcutFromSettings(shortcut);
    }
  };

  const startShortcutCapture = (keyName: ShortcutSettingKey) => {
    setRecordingShortcut(keyName);
  };

  const cancelShortcutCapture = () => {
    setRecordingShortcut(null);
  };

  const captureShortcut = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    keyName: ShortcutSettingKey
  ) => {
    event.preventDefault();
    event.stopPropagation();
    saveCapturedShortcut(event, keyName);
  };

  useEffect(() => {
    if (!recordingShortcut) {
      return undefined;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      saveCapturedShortcut(event, recordingShortcut);
    };

    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [recordingShortcut]);

  const chooseEndpoint = (id: string) => {
    if (id === "__new__") {
      setModelAddMode("custom");
      setModelEndpointId("");
      setApiKey("");
      setEndpointName("");
      setBaseUrl("");
      setModelProtocol("openai");
      setModelId("");
      setModelName("");
      setModelCapabilityPatch(null);
      setDiscoveredModels([]);
      setModelDiscoveryError("");
      setTestResult(null);
      setRetryPolicy(undefined);
      return;
    }

    const endpoint = endpoints.find((item) => item.id === id);
    setModelAddMode(endpoint?.builtIn ? "catalog" : "custom");
    const cfg = modelRegistry.getProviderConfig(id);
    setModelEndpointId(id);
    setApiKey("");
    setApiKeyAction("unchanged");
    setModelId("");
    setModelName("");
    setModelCapabilityPatch(null);
    setEndpointName(cfg?.name || endpoint?.name || id);
    setBaseUrl(cfg?.baseUrl || (endpoint?.builtIn ? "" : endpoint?.baseUrl || ""));
    setModelProtocol(cfg?.protocol ?? endpoint?.protocol ?? "openai");
    setRetryPolicy(modelRegistry.getRetryPolicy(id));
    setDiscoveredModels(endpoint ? getEndpointModelOptions(id) : []);
    setModelDiscoveryError("");
    setTestResult(null);
  };

  const openNewModelForm = (endpointId?: string) => {
    const endpoint = endpoints.find((item) => item.id === endpointId) ?? endpoints.find((item) => item.builtIn) ?? endpoints[0];
    setEditingModel(null);
    setModelAddMode("catalog");
    setModelEndpointId(endpoint?.id || "openai");
    if (endpoint) {
      const cfg = modelRegistry.getProviderConfig(endpoint.id);
      setEndpointName(cfg?.name || endpoint.name);
      setBaseUrl(cfg?.baseUrl || (endpoint.builtIn ? "" : endpoint.baseUrl || ""));
      setModelProtocol(cfg?.protocol ?? endpoint.protocol ?? "openai");
      setRetryPolicy(modelRegistry.getRetryPolicy(endpoint.id));
    } else {
      setModelProtocol("openai");
      setRetryPolicy(undefined);
    }
    setApiKey("");
    setModelId("");
    setModelName("");
    setModelCapabilityPatch(null);
    setDiscoveredModels(endpoint ? getEndpointModelOptions(endpoint.id) : []);
    setApiKeyAction("unchanged");
    setModelDiscoveryError("");
    setTestResult(null);
    setIsModelFormOpen(true);
  };

  const openEditModelForm = (model: CustomModelConfig & { endpointId: string }) => {
    const endpoint = endpoints.find((item) => item.id === model.endpointId);
    const cfg = modelRegistry.getProviderConfig(model.endpointId);
    setEditingModel({ endpointId: model.endpointId, id: model.id });
    setModelAddMode(endpoint?.builtIn ? "catalog" : "custom");
    setModelEndpointId(model.endpointId);
    setEndpointName(cfg?.name || endpoint?.name || model.endpointId);
    setBaseUrl(cfg?.baseUrl || (endpoint?.builtIn ? "" : endpoint?.baseUrl || ""));
    setModelProtocol(cfg?.protocol ?? endpoint?.protocol ?? "openai");
    setRetryPolicy(modelRegistry.getRetryPolicy(model.endpointId));
    setApiKey(getRawApiKey(model.endpointId) ? "********" : "");
    setModelId(model.requestModelId || model.id.replace(`${model.endpointId}:`, ""));
    setModelName(model.name);
    setModelCapabilityPatch(null);
    setDiscoveredModels([]);
    setApiKeyAction("unchanged");
    setModelDiscoveryError("");
    setTestResult(null);
    setIsModelFormOpen(true);
  };

  const createDraftRegistry = (id: string) => {
    const draftRegistry = new ModelRegistry();
    draftRegistry.registerProvider(id, {
      apiKey: resolveFormApiKey(id === "omni-connection-test" || id === "omni-model-discovery" ? modelEndpointId.trim() : id, apiKey),
      name: endpointName.trim(),
      protocol: modelProtocol,
      baseUrl: baseUrl.trim() || undefined,
    });
    return draftRegistry;
  };

  const discoverCurrentEndpointModels = async () => {
    const endpointId = modelEndpointId.trim();
    const id = endpointId || "omni-model-discovery";
    if (modelAddMode === "custom" && !baseUrl.trim()) {
      setModelDiscoveryError("请先填写 API 地址，再获取可用模型。");
      return;
    }

    setDiscoveringModels(true);
    setModelDiscoveryError("正在获取可用模型，请稍候…");
    let models: DiscoveredModel[] = [];
    try {
      models = await createDraftRegistry(id).discoverModels(id);
      setDiscoveredModels(models);
      if (models.length === 0) {
        setModelDiscoveryError("接口未返回可发现模型，可继续手工填写模型 ID。");
      } else {
        setModelDiscoveryError("");
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const message = detail.startsWith("获取模型失败") ? detail : `获取模型失败：${detail}`;
      setModelDiscoveryError(message);
      throw new Error(message);
    } finally {
      setDiscoveringModels(false);
    }
    return models;
  };

  const testConnection = async () => {
    const endpointId = modelEndpointId.trim();
    const id = endpointId || "omni-connection-test";
    const rawId = modelId.trim();
    setTestingConnection(true);
    setTestResult(null);

    try {
      const valid = await createDraftRegistry(id).validateProvider(id);
      setTestResult(valid);
      if (endpointId && rawId) await saveModelConnectionStatus(`${endpointId}:${rawId}`, valid);
    } catch {
      setTestResult(false);
      if (endpointId && rawId) await saveModelConnectionStatus(`${endpointId}:${rawId}`, false);
    } finally {
      setTestingConnection(false);
    }
  };

  const saveModel = async (
    discoveredToImport?: DiscoveredModel[],
    options?: { restoreDefaults: boolean; apiKeyAction?: "unchanged" | "replace" | "clear" },
    editedModelName?: string,
    editedModelCapabilities?: DiscoveredModel,
  ) => {
    const resolvedEndpointName = editedModelName?.trim() || endpointName.trim();
    const id = modelEndpointId.trim();
    const importModels = discoveredToImport?.filter((model) => model.id.trim().length > 0) ?? [];
    const rawId = (importModels[0]?.id || modelId).trim();
    const capabilityPatch = editedModelCapabilities ?? modelCapabilityPatch ?? undefined;
    const resolvedApiKey = resolveApiKeyWrite(id, apiKey, options?.apiKeyAction ?? "unchanged");
    if (!id || !resolvedEndpointName || (!rawId && !editingModel)) return;

    setSavingModel(true);
    setTestResult(null);
    try {
    const existingModels = modelRegistry.getCustomModels(id);
    const restoreDefaults = !editingModel && options?.restoreDefaults === true && !!PROVIDER_DEFAULTS[id];
    const editedExistingModel = editingModel
      ? existingModels.find((model) => model.id === editingModel.id)
      : undefined;
    const editedRequestId = modelId.trim();
    const previousConfig = modelRegistry.getProviderConfigs()
      .find((entry) => entry.provider === id)?.config;
    modelRegistry.registerProvider(id, {
      ...previousConfig,
      apiKey: resolvedApiKey,
      name: resolvedEndpointName,
      protocol: modelProtocol,
      baseUrl: baseUrl.trim() || undefined,
      retryPolicy,
      customModels: existingModels.length ? existingModels : undefined,
    });

    const modelsToSave = restoreDefaults
      ? BUILTIN_MODELS.filter((model) => model.provider === id).map((model): DiscoveredModel => ({
          id: model.id,
          name: model.name,
          maxContextWindow: model.maxTokens,
          maxOutput: model.maxOutput,
          supportsVision: model.supportsVision,
          toolCalling: model.toolCalling,
          thinking: model.thinking,
          reasoningEfforts: model.reasoningEfforts,
        }))
      : editingModel ? [] : importModels.length > 0 ? importModels : [undefined];
    let firstSavedModelId = restoreDefaults ? BUILTIN_MODELS.find((model) => model.provider === id)?.id ?? "" : "";
    const currentModelBeforeSave = modelRegistry.getCurrentModel();
    const previousModels = new Map(existingModels.map((model) => [model.id, model]));
    if (editingModel && editedExistingModel) {
      const discoveredId = editedExistingModel.requestModelId || editedExistingModel.id.replace(`${id}:`, "");
      const nextRequestId = editedRequestId || discoveredId;
      const nextId = `${id}:${nextRequestId}`;
      if (nextId !== editingModel.id && existingModels.some((model) => model.id === nextId)) {
        throw new Error("模型 ID 已被使用，请换一个名称。");
      }
      const nextSupportsThinking = capabilityPatch?.thinking ?? editedExistingModel.thinking ?? false;
      const nextReasoningEfforts = capabilityPatch && Object.prototype.hasOwnProperty.call(capabilityPatch, "reasoningEfforts")
        ? capabilityPatch.reasoningEfforts : editedExistingModel.reasoningEfforts;
      const nextDefaultReasoningEffort = resolveReasoningEffort({ ...editedExistingModel, provider: id, reasoningEfforts: nextReasoningEfforts }) as CustomModelConfig["defaultReasoningEffort"];
      const nextInputModalities = capabilityPatch?.supportsVision === undefined
        ? editedExistingModel.inputModalities ?? ["text"]
        : capabilityPatch.supportsVision ? ["text", "image"] : ["text"];
      const updated = modelRegistry.updateCustomModel(id, editingModel.id, {
        id: nextId,
        requestModelId: nextRequestId,
        modelId: nextRequestId,
        name: editedModelName?.trim() || editedExistingModel.name,
        displayName: editedModelName?.trim() || editedExistingModel.displayName || editedExistingModel.name,
        maxContextWindow: capabilityPatch?.maxContextWindow ?? editedExistingModel.maxContextWindow,
        maxTokens: capabilityPatch?.maxContextWindow ?? editedExistingModel.maxTokens ?? editedExistingModel.maxContextWindow,
        maxOutput: capabilityPatch?.maxOutput ?? editedExistingModel.maxOutput,
        supportsVision: nextInputModalities.includes("image"),
        inputModalities: nextInputModalities,
        toolCalling: capabilityPatch?.toolCalling ?? editedExistingModel.toolCalling,
        thinking: nextSupportsThinking,
        reasoningEfforts: nextReasoningEfforts,
        defaultReasoningEffort: nextDefaultReasoningEffort,
      });
      if (!updated) throw new Error("模型 ID 已被使用，请换一个名称。");
      if (currentModelBeforeSave === editingModel.id && nextId !== editingModel.id) {
        modelRegistry.setCurrentModel(nextId);
      }
      if (nextId !== editingModel.id) {
        removeUsagePreferencesForModel(editingModel.id);
        void removeModelConnectionStatus(editingModel.id);
      }
      firstSavedModelId = nextId;
    }
    for (const discovered of modelsToSave) {
      const discoveredId = discovered?.id.trim() || rawId;
      const catalogModel = BUILTIN_MODELS.find((candidate) => candidate.provider === id && candidate.id === discoveredId);
      const fallbackModel = previousModels.get(`${id}:${discoveredId}`) ?? editedExistingModel;
      const supportsThinking = discovered?.thinking ?? catalogModel?.thinking ?? fallbackModel?.thinking ?? false;
      const reasoningEfforts = discovered && Object.prototype.hasOwnProperty.call(discovered, "reasoningEfforts")
        ? discovered.reasoningEfforts : fallbackModel?.reasoningEfforts;
      const model: CustomModelConfig = {
        id: `${id}:${discoveredId}`,
        requestModelId: discoveredId,
        modelId: discoveredId,
        displayName: (editingModel ? editedModelName?.trim() : undefined)
          || discovered?.name?.trim() || catalogModel?.name || fallbackModel?.displayName || fallbackModel?.name || modelName.trim() || discoveredId,
        name: (editingModel ? editedModelName?.trim() : undefined)
          || discovered?.name?.trim() || catalogModel?.name || fallbackModel?.name || modelName.trim() || discoveredId,
        maxTokens: discovered?.maxContextWindow ?? catalogModel?.maxTokens ?? fallbackModel?.maxTokens,
        maxContextWindow: discovered?.maxContextWindow ?? catalogModel?.maxTokens ?? fallbackModel?.maxContextWindow ?? fallbackModel?.maxTokens,
        maxOutput: discovered?.maxOutput ?? catalogModel?.maxOutput ?? fallbackModel?.maxOutput,
        inputModalities: (discovered?.supportsVision ?? catalogModel?.supportsVision ?? fallbackModel?.supportsVision)
          ? ["text", "image"] : ["text"],
        supportsVision: discovered?.supportsVision ?? catalogModel?.supportsVision ?? fallbackModel?.supportsVision ?? false,
        supportsStreaming: discovered ? true : fallbackModel?.supportsStreaming ?? true,
        toolCalling: discovered?.toolCalling ?? catalogModel?.toolCalling ?? fallbackModel?.toolCalling ?? false,
        thinking: supportsThinking,
        reasoningEfforts,
        defaultReasoningEffort: restoreDefaults ? catalogModel?.defaultReasoningEffort : undefined,
        unsupportedParams: fallbackModel?.unsupportedParams,
      };
      if (!firstSavedModelId) firstSavedModelId = model.id;
      modelRegistry.removeCustomModel(id, model.id);
      modelRegistry.addCustomModel(id, model);
    }

    const savedModelIds = editingModel
      ? new Set(existingModels.map((model) => model.id))
      : new Set(modelsToSave.map((discovered) => `${id}:${discovered?.id.trim() || rawId}`));
    if (editingModel && firstSavedModelId) {
      savedModelIds.delete(editingModel.id);
      savedModelIds.add(firstSavedModelId);
    }
    const removedModelIds = new Set(existingModels
      .map((model) => model.id)
      .filter((modelId) => !savedModelIds.has(modelId)));
    for (const removedModelId of removedModelIds) {
      modelRegistry.removeCustomModel(id, removedModelId);
      removeUsagePreferencesForModel(removedModelId);
      void removeModelConnectionStatus(removedModelId);
    }

    const shouldSelectFirstSavedModel = !currentModelBeforeSave
      || (editingModel !== null && currentModelBeforeSave === editingModel.id)
      || !modelRegistry.getAvailableModels().some((model) => model.id === currentModelBeforeSave);
    if (shouldSelectFirstSavedModel) modelRegistry.setCurrentModel(firstSavedModelId);
    await saveProviderConfigs();
    await emit("omni-provider-configs-changed", { reason: "model-saved" });
    if (shouldSelectFirstSavedModel) {
      setCurrentModel(firstSavedModelId);
      onModelChange(firstSavedModelId);
    }
    setEditingModel(null);
    setIsModelFormOpen(false);
    setApiKey("");
    setApiKeyAction("unchanged");
    setRetryPolicy(undefined);
    setModelId("");
    setModelName("");
    setModelCapabilityPatch(null);
    setTestResult(null);
    setVersion((value) => value + 1);
    } finally {
      setSavingModel(false);
    }
  };

  const removeModel = (endpointId: string, id: string) => {
    modelRegistry.removeCustomModel(endpointId, id);
    removeUsagePreferencesForModel(id);
    void removeModelConnectionStatus(id);
    void saveProviderConfigs();
    void emit("omni-provider-configs-changed", { reason: "model-removed" });
    const nextModel = resolveCurrentModelId({
      savedModelId: id === currentModel ? null : currentModel,
      registryModelId: modelRegistry.getCurrentModel(),
      availableModels: modelRegistry.getAvailableModels(),
    });
    if (nextModel !== currentModel) {
      setCurrentModel(nextModel);
      onModelChange(nextModel);
    }
    setVersion((value) => value + 1);
  };

  const toggleProviderEnabled = (providerId: string, enabled: boolean) => {
    if (!modelRegistry.setProviderEnabled(providerId, enabled)) return;
    void saveProviderConfigs();
    void emit("omni-provider-configs-changed", { reason: enabled ? "provider-enabled" : "provider-disabled" });
    const nextModel = resolveCurrentModelId({
      savedModelId: currentModel,
      registryModelId: modelRegistry.getCurrentModel(),
      availableModels: modelRegistry.getAvailableModels(),
    });
    if (nextModel !== currentModel) {
      modelRegistry.setCurrentModel(nextModel);
      setCurrentModel(nextModel);
      onModelChange(nextModel);
    }
    setVersion((value) => value + 1);
  };

  const discardModelForm = () => {
    setEditingModel(null);
    setIsModelFormOpen(false);
    setApiKey("");
    setApiKeyAction("unchanged");
    setRetryPolicy(undefined);
    setModelId("");
    setModelName("");
    setModelCapabilityPatch(null);
    setDiscoveredModels([]);
    setModelDiscoveryError("");
    setTestResult(null);
  };

  const changeMainModel = (modelId: string) => {
    if (!modelId) {
      return;
    }
    modelRegistry.setCurrentModel(modelId);
    setCurrentModel(modelId);
    onModelChange(modelId);
  };

  const updateKnowledgeEmbeddingConfig = (config: KnowledgeEmbeddingConfig) => {
    setKnowledgeEmbeddingConfig(config);
    saveKnowledgeEmbeddingConfig(config);
    void emit("omni-knowledge-embedding-profile-changed", { config });
  };

  const updateKnowledgeMultimodalConfig = (config: KnowledgeMultimodalConfig) => {
    setKnowledgeMultimodalConfig(config);
    saveKnowledgeMultimodalConfig(config);
    void emit("omni-knowledge-multimodal-profile-changed", { config });
  };

  useEffect(() => {
    if (section === "models") {
      return;
    }
    setModelSection("chat");
  }, [section]);

  useEffect(() => {
    void (async () => {
      const [libraryState, payload] = await Promise.all([
        loadCodexPetLibraryState(DEFAULT_CODEX_PET_LIBRARY_STATE),
        loadCodexPetPackages(),
      ]);
      setCodexPetLibraryState(libraryState);
      setCodexPetPackages(payload.packages);
      setCodexPetHome(payload.codexHome);
      if (!libraryState.activePetId && payload.activePetId) {
        setCodexPetLibraryState({ activePetId: payload.activePetId, updatedAt: Date.now() });
      }

      await syncCompactVisualState();
    })();
  }, []);

  useEffect(() => {
    let cancelled = false;

    const syncCompactPetVisibility = async () => {
      try {
        await syncCompactVisualState();
      } catch {
        if (!cancelled) {
          setIsDesktopPetAwake(false);
        }
      }
    };

    void syncCompactPetVisibility();
    const timer = window.setInterval(() => {
      void syncCompactPetVisibility();
    }, 800);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  return (
    <div className="omni-settings-root relative flex h-full w-full min-w-0 min-h-0 flex-1 overflow-hidden">
      <aside className="omni-settings-sidebar w-36 shrink-0 border-r py-3">
        <div className="omni-settings-muted px-3 pb-3 text-xs font-semibold">设置</div>
        <div className="space-y-1 px-2">
          <button
            type="button"
            onClick={() => setSection("basic")}
            className={`omni-settings-nav flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs ${
              section === "basic"
                ? "omni-settings-nav--active"
                : "omni-settings-nav--inactive"
            }`}
          >
            <span className="omni-settings-nav-icon">
              <Settings size={13} strokeWidth={1.8} />
            </span>
            基本设置
          </button>
          <button
            type="button"
            onClick={() => setSection("floating-window")}
            className={`omni-settings-nav flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs ${
              section === "floating-window"
                ? "omni-settings-nav--active"
                : "omni-settings-nav--inactive"
            }`}
          >
            <span className="omni-settings-nav-icon">
              <Monitor size={13} strokeWidth={1.8} />
            </span>
            悬浮与窗口
          </button>
          <button
            type="button"
            onClick={() => setSection("pets")}
            className={`omni-settings-nav flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs ${
              section === "pets"
                ? "omni-settings-nav--active"
                : "omni-settings-nav--inactive"
            }`}
          >
            <span className="omni-settings-nav-icon">
              <PawPrint size={13} strokeWidth={1.8} />
            </span>
            宠物
          </button>
          <button
            type="button"
            onClick={() => setSection("personalization")}
            className={`omni-settings-nav flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs ${
              section === "personalization"
                ? "omni-settings-nav--active"
                : "omni-settings-nav--inactive"
            }`}
          >
            <span className="omni-settings-nav-icon">
              <Paintbrush size={13} strokeWidth={1.8} />
            </span>
            个性化
          </button>
          <button
            type="button"
            onClick={() => setSection("models")}
            className={`omni-settings-nav flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs ${
              section === "models"
                ? "omni-settings-nav--active"
                : "omni-settings-nav--inactive"
            }`}
          >
            <span className="omni-settings-nav-icon">
              <Cuboid size={13} strokeWidth={1.8} />
            </span>
            模型配置
          </button>
          <button
            type="button"
            onClick={() => setSection("storage")}
            className={`omni-settings-nav flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs ${
              section === "storage"
                ? "omni-settings-nav--active"
                : "omni-settings-nav--inactive"
            }`}
          >
            <span className="omni-settings-nav-icon">
              <Database size={13} strokeWidth={1.8} />
            </span>
            数据存储
          </button>
        </div>
      </aside>

      <section className="omni-settings-main flex min-w-0 flex-1 flex-col">
        <header className="omni-settings-header omni-model-section-divider flex h-12 shrink-0 items-center justify-between border-b px-5">
          <div className="min-w-0 flex-1 pr-3">
            <h2 className="omni-settings-title text-sm font-semibold">
              {section === "basic"
                ? "基本设置"
                : section === "floating-window"
                  ? "悬浮与窗口"
                : section === "pets"
                  ? "宠物"
                  : section === "personalization"
                  ? "个性化"
                  : section === "storage"
                    ? "数据存储"
                    : "模型配置"}
            </h2>
          </div>
          <div className="no-drag flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="omni-settings-close"
              aria-label="关闭设置"
              title="关闭设置"
            >
              <X size={18} strokeWidth={1.8} />
            </button>
          </div>
        </header>

        <div className="omni-settings-content flex-1 min-h-0 overflow-y-auto overflow-x-hidden">
          <div className={`mx-auto flex min-h-full w-full ${section === "models" ? "max-w-none flex-col gap-6" : section === "basic" ? "max-w-4xl flex-col gap-6" : "max-w-3xl flex-col gap-6"}`}>
            {section === "basic" ? (
              <BasicSettingsSection
                basicSettings={basicSettings}
                onCaptureShortcut={captureShortcut}
                onChangeThemeMode={changeThemeMode}
                themeConfig={themeConfig}
                themeSettings={themeSettings}
                onChangeThemeSettings={setThemeSettings}
                onUpdateBasicSettings={updateBasicSettings}
                onStartShortcutCapture={startShortcutCapture}
                onCancelShortcutCapture={cancelShortcutCapture}
                openMainShortcutNotice={openMainShortcutNotice}
                themeMode={themeMode}
                recordingShortcut={recordingShortcut}
              />
            ) : section === "floating-window" ? (
              <FloatingWindowSettingsSection basicSettings={basicSettings} onUpdateBasicSettings={updateBasicSettings} />
            ) : section === "pets" ? (
              <CodexPetSection
                packages={codexPetPackages}
                state={codexPetLibraryState}
                projectPetsRoot={codexPetHome}
                isDesktopPetAwake={isDesktopPetAwake}
                onEnableDesktopPet={enableDesktopPet}
                onSelectPet={selectCodexPet}
                onImportPet={importCodexPet}
                onRefreshPets={refreshCodexPets}
              />
            ) : section === "personalization" ? (
              <PersonalizationSettingsSection />
            ) : section === "storage" ? (
              <StorageSettingsSection basicSettings={basicSettings} onUpdateBasicSettings={updateBasicSettings} />
            ) : (
              <div className="omni-model-layout grid min-h-0 min-w-0 flex-1 grid-cols-[176px_minmax(0,1fr)] gap-6">
                <aside className="omni-model-rail min-w-0 self-start py-1">
                  <nav className="space-y-1" aria-label="模型分类">
                    {(["chat", "embedding", "multimodal"] as const).map((key) => {
                      const item = modelSectionCards[key];
                      const isActive = modelSection === key;
                      const Icon = item.icon;
                      return (
                        <button
                          key={key}
                          type="button"
                          onClick={() => setModelSection(key)}
                          aria-current={isActive ? "page" : undefined}
                          className={`omni-model-nav-item flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs transition-colors ${isActive ? "omni-model-nav-item--active" : "omni-model-nav-item--inactive"}`}
                        >
                          <Icon size={14} strokeWidth={1.7} aria-hidden="true" />
                          <span className="min-w-0 flex-1 truncate">{item.title}</span>
                          <span className="omni-model-nav-count text-[11px]">{item.count}</span>
                        </button>
                      );
                    })}
                  </nav>
                </aside>

                <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-5">
                  {modelSection === "chat" ? (
                    <ModelSettingsSection
                      apiKey={apiKey}
                      apiKeyAction={apiKeyAction}
                      retryPolicy={retryPolicy}
                      availableModels={availableModels}
                      baseUrl={baseUrl}
                      currentModel={resolvedCurrentModel}
                      discoveredModels={discoveredModels}
                      discoveringModels={discoveringModels}
                      editingModel={editingModel}
                      endpointModels={endpointModels}
                      endpointName={endpointName}
                      endpoints={endpoints}
                      isModelFormOpen={isModelFormOpen}
                      modelAddMode={modelAddMode}
                      modelEndpointId={modelEndpointId}
                      modelProtocol={modelProtocol}
                      modelId={modelId}
                      modelName={modelName}
                      modelDiscoveryError={modelDiscoveryError}
                      onSetModelDiscoveryError={setModelDiscoveryError}
                      onChooseEndpoint={chooseEndpoint}
                      onCloseModelForm={discardModelForm}
                      onSetModelAddMode={(mode) => {
                        setModelAddMode(mode);
                        if (mode === "catalog") {
                          const firstBuiltIn = endpoints.find((endpoint) => endpoint.builtIn);
                          if (firstBuiltIn) chooseEndpoint(firstBuiltIn.id);
                        } else if (endpoints.find((endpoint) => endpoint.id === modelEndpointId)?.builtIn) {
                          chooseEndpoint("__new__");
                        }
                      }}
                      onDiscoverModels={discoverCurrentEndpointModels}
                      onModelChange={changeMainModel}
                      onOpenEditModelForm={openEditModelForm}
                      onOpenNewModelForm={openNewModelForm}
                      onRemoveModel={removeModel}
                      onSaveModel={saveModel}
                      onSetApiKey={setApiKey}
                      onSetApiKeyAction={setApiKeyAction}
                      onSetRetryPolicy={setRetryPolicy}
                      onSetBaseUrl={setBaseUrl}
                      onSetEndpointName={setEndpointName}
                      onSetModelEndpointId={setModelEndpointId}
                      onSetModelProtocol={setModelProtocol}
                      onSetModelId={setModelId}
                      onSetModelName={setModelName}
                      onSetDiscoveredModel={(_index, model) => setModelCapabilityPatch(model)}
                      configuredProviders={modelRegistry.getRegisteredProviders().filter((id) =>
                        id !== "deepseek" || !!getRawApiKey(id),
                      )}
                      providerEnabled={(id) => modelRegistry.isProviderEnabled(id)}
                      providerHasKey={(id) => !!getRawApiKey(id)}
                      onRemoveProvider={(providerId) => {
                        modelRegistry.unregisterProvider(providerId);
                        void saveProviderConfigs();
                        void emit("omni-provider-configs-changed", { reason: "provider-removed" });
                        discardModelForm();
                        setVersion((value) => value + 1);
                      }}
                      onToggleProvider={toggleProviderEnabled}
                      onTestConnection={testConnection}
                      savingModel={savingModel}
                      testResult={testResult}
                      testingConnection={testingConnection}
                    />
                  ) : modelSection === "embedding" ? (
                    <KnowledgeEmbeddingSection
                      config={knowledgeEmbeddingConfig}
                      onChangeConfig={updateKnowledgeEmbeddingConfig}
                      providerEndpoints={endpoints}
                    />
                  ) : (
                    <KnowledgeMultimodalSection
                      config={knowledgeMultimodalConfig}
                      onChangeConfig={updateKnowledgeMultimodalConfig}
                      providerEndpoints={endpoints}
                    />
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
