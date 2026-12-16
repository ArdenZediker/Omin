// Omni - 模型注册与调度器
// 负责集中管理所有 AI 模型适配器

import type {
  ModelAdapter,
  ChatRequest,
  ChatResponse,
  StreamChunk,
  ProviderConfig,
  ModelConfig,
  CustomModelConfig,
  ModelProtocol,
  DiscoveredModel,
  RetryPolicyConfig,
} from "./types";
import { OpenAIAdapter } from "./openai";
import { ClaudeAdapter } from "./claude";
import { GeminiAdapter } from "./gemini";
import { OllamaAdapter } from "./ollama";
import { DeepSeekAdapter } from "./deepseek";
import { BUILTIN_MODELS } from "./modelCatalog";
import { getPiAiCatalogModels } from "./piAiCatalog";
import { PROVIDER_DEFAULTS } from "./modelCatalog";
import { loadAppKvEntries, saveAppKvEntry } from "../app/sqliteStorage";
import { resolveReasoningEffortMap, supportsModelReasoning } from "./chatOptions";

type AdapterConstructor = new (config: ProviderConfig) => ModelAdapter;

const PROTOCOL_ADAPTER_MAP: Record<ModelProtocol, AdapterConstructor> = {
  openai: OpenAIAdapter,
  claude: ClaudeAdapter,
  gemini: GeminiAdapter,
  ollama: OllamaAdapter,
};

function resolveProviderProtocol(provider: string, config: ProviderConfig): ModelProtocol {
  return config.protocol ?? PROVIDER_DEFAULTS[provider]?.protocol ?? "openai";
}

function normalizeProviderBaseUrl(protocol: ModelProtocol, baseUrl?: string): string | undefined {
  if (protocol !== "ollama" || !baseUrl) return baseUrl;
  // 旧默认值曾是 http://localhost:11434/v1；Ollama 原生适配器使用 /api/*，
  // 保留 /v1 会拼成 /v1/api/chat。只剥离协议尾部的这一层，不猜测其它代理路径。
  return baseUrl.replace(/\/v1\/?$/i, "");
}

function createAdapter(provider: string, config: ProviderConfig): ModelAdapter {
  const protocol = resolveProviderProtocol(provider, config);
  const AdapterClass =
    (provider === "deepseek" && protocol === "openai" ? DeepSeekAdapter : undefined) ??
    PROTOCOL_ADAPTER_MAP[protocol] ??
    OpenAIAdapter;
  return new AdapterClass(config);
}

export class ModelRegistry {
  private adapters: Map<string, ModelAdapter> = new Map();
  private configs: Map<string, ProviderConfig> = new Map();
  private customModels: Map<string, CustomModelConfig[]> = new Map(); // 提供方 -> 自定义模型
  private currentModel: string = "";

  // 注册提供方及其配置
  registerProvider(provider: string, config: ProviderConfig): void {
    const protocol = resolveProviderProtocol(provider, config);
    const normalizedConfig = {
      ...config,
      protocol,
      baseUrl: normalizeProviderBaseUrl(protocol, config.baseUrl),
    };
    this.configs.set(provider, normalizedConfig);
    this.adapters.set(provider, createAdapter(provider, normalizedConfig));
    // 如果提供了自定义模型，则保存起来
    if (config.customModels && config.customModels.length > 0) {
      this.customModels.set(provider, config.customModels);
    } else {
      this.customModels.delete(provider);
    }
  }
  // 移除提供方
  unregisterProvider(provider: string): void {
    this.adapters.delete(provider);
    this.configs.delete(provider);
    this.customModels.delete(provider);
  }

  // 为提供方添加自定义模型
  addCustomModel(provider: string, model: CustomModelConfig): void {
    const models = this.customModels.get(provider) || [];
    // 避免重复 ID
    if (!models.find((m) => m.id === model.id)) {
      models.push(model);
      this.customModels.set(provider, models);
      // 同步更新已保存的配置
      const config = this.configs.get(provider);
      if (config) {
        config.customModels = models;
      }
    }
  }

  // 从提供方移除自定义模型
  removeCustomModel(provider: string, modelId: string): void {
    const models = this.customModels.get(provider) || [];
    const filtered = models.filter((m) => m.id !== modelId);
    this.customModels.set(provider, filtered);
    // 同步更新已保存的配置
    const config = this.configs.get(provider);
    if (config) {
      config.customModels = filtered;
    }
  }

  // 获取某个提供方的自定义模型
  getCustomModels(provider: string): CustomModelConfig[] {
    return this.customModels.get(provider) || [];
  }

  setProviderApiKey(provider: string, apiKey: string): void {
    const config = this.configs.get(provider);
    if (!config) return;
    const next = { ...config, apiKey };
    this.configs.set(provider, next);
    this.adapters.set(provider, createAdapter(provider, next));
  }

  updateCustomModel(provider: string, modelId: string, patch: Partial<CustomModelConfig>): boolean {
    const models = this.customModels.get(provider);
    if (!models) return false;
    const index = models.findIndex((model) => model.id === modelId);
    if (index < 0) return false;
    const previous = models[index];
    const next = { ...previous, ...patch, id: patch.id?.trim() || previous.id };
    if (next.id !== modelId && models.some((model) => model.id === next.id)) return false;
    models[index] = next;
    this.customModels.set(provider, models);
    const config = this.configs.get(provider);
    if (config) config.customModels = models;
    return true;
  }

  // 获取指定模型对应的适配器
  getAdapterForModel(modelId: string): ModelAdapter | null {
    const modelConfig = this.getModelConfig(modelId);
    if (!modelConfig) return null;
    return this.adapters.get(modelConfig.provider) || null;
  }

  getAdapterForProvider(provider: string): ModelAdapter | null {
    return this.adapters.get(provider) || null;
  }

  // 获取用户已配置的模型；内置目录只作为添加/恢复默认时的来源。
  getAvailableModels(): ModelConfig[] {
    const registered = Array.from(this.adapters.keys()).filter((provider) => this.isProviderEnabled(provider));
    const custom: ModelConfig[] = [];

    for (const provider of registered) {
      const models = this.customModels.get(provider) || [];
      for (const m of models) {
        custom.push({
          id: m.id,
          name: m.name,
          provider,
          maxTokens: m.maxTokens ?? m.maxContextWindow ?? 0,
          maxContextWindow: m.maxContextWindow ?? m.maxTokens,
          maxOutput: m.maxOutput,
          supportsVision: m.supportsVision ?? false,
          supportsStreaming: m.supportsStreaming ?? true,
          toolCalling: m.toolCalling,
          thinking: supportsModelReasoning({ ...m, provider }),
          defaultReasoningEffort: m.defaultReasoningEffort,
          reasoningEfforts: m.reasoningEfforts,
          unsupportedParams: m.unsupportedParams,
          requestModelId: m.requestModelId,
        });
      }
    }

    return custom;
  }

  // 获取模型配置
  getModelConfig(modelId: string): ModelConfig | undefined {
    // 自定义模型覆盖同 ID 的内置目录条目，避免编辑内置模型后仍读到旧元数据。
    for (const [provider, models] of this.customModels.entries()) {
      const found = models.find((m) => m.id === modelId);
      if (found) {
        return {
          id: found.id,
          name: found.name,
          provider,
          maxTokens: found.maxTokens ?? found.maxContextWindow ?? 0,
          maxContextWindow: found.maxContextWindow ?? found.maxTokens,
          maxOutput: found.maxOutput,
          supportsVision: found.supportsVision ?? false,
          supportsStreaming: found.supportsStreaming ?? true,
          toolCalling: found.toolCalling,
          thinking: supportsModelReasoning({ ...found, provider }),
          defaultReasoningEffort: found.defaultReasoningEffort,
          reasoningEfforts: found.reasoningEfforts,
          unsupportedParams: found.unsupportedParams,
          requestModelId: found.requestModelId,
        };
      }
    }
    const builtin = BUILTIN_MODELS.find((m) => m.id === modelId);
    if (builtin) return builtin;
    return undefined;
  }

  // 设置当前模型；空字符串表示当前没有已配置的可用模型。
  setCurrentModel(modelId: string): void {
    this.currentModel = modelId;
  }

  // 获取当前模型
  getCurrentModel(): string {
    return this.currentModel;
  }

  // 使用当前模型或指定模型发送聊天消息
  async chat(request: ChatRequest): Promise<ChatResponse> {
    const model = request.model || this.currentModel;
    const modelConfig = this.getModelConfig(model);
    const adapter = this.getAdapterForModel(model);
    if (!adapter || !modelConfig) {
      throw new Error(`No adapter registered for model: ${model}. Please configure the provider first.`);
    }
    return adapter.chat({ ...request, options: { ...request.options, reasoningEffortMap: request.options?.reasoningEffortMap ?? resolveReasoningEffortMap(modelConfig) }, model: modelConfig.requestModelId || model });
  }

  // 流式发送聊天消息
  async chatStream(
    request: ChatRequest,
    onChunk: (chunk: StreamChunk) => void
  ): Promise<ChatResponse> {
    const model = request.model || this.currentModel;
    const modelConfig = this.getModelConfig(model);
    const adapter = this.getAdapterForModel(model);
    if (!adapter || !modelConfig) {
      throw new Error(`No adapter registered for model: ${model}. Please configure the provider first.`);
    }
    return adapter.chatStream({ ...request, options: { ...request.options, reasoningEffortMap: request.options?.reasoningEffortMap ?? resolveReasoningEffortMap(modelConfig) }, model: modelConfig.requestModelId || model }, onChunk);
  }

  // 验证提供方凭据
  async validateProvider(provider: string): Promise<boolean> {
    const adapter = this.adapters.get(provider);
    if (!adapter) return false;
    return adapter.validate();
  }

  async discoverModels(provider: string): Promise<DiscoveredModel[]> {
    const catalog = getPiAiCatalogModels(provider);
    if (catalog.length > 0) {
      return catalog.map((model): DiscoveredModel => ({
        id: model.id,
        name: model.name,
        maxContextWindow: model.contextWindow,
        maxOutput: model.maxTokens,
        supportsVision: model.input.includes("image"),
        toolCalling: true,
        thinking: model.thinking,
        reasoningEfforts: model.reasoningEfforts,
      }));
    }
    const builtIn = BUILTIN_MODELS.filter((model) => model.provider === provider);
    if (builtIn.length > 0) {
      return builtIn.map((model): DiscoveredModel => ({
        id: model.requestModelId || model.id,
        name: model.name,
        maxContextWindow: model.maxTokens,
        maxOutput: model.maxOutput,
        supportsVision: model.supportsVision,
        toolCalling: model.toolCalling,
        thinking: model.thinking,
        reasoningEfforts: model.reasoningEfforts,
      }));
    }
    const adapter = this.adapters.get(provider);
    if (!adapter?.discoverModels) return [];
    return adapter.discoverModels();
  }

  // 获取所有已注册提供方
  getRegisteredProviders(): string[] {
    return Array.from(this.adapters.keys());
  }

  /**
   * Returns provider credentials for the in-process Agent Host bridge.
   * Callers must treat these values as transient: the Host keeps them in
   * memory only and never writes them to the durable event log.
   */
  getProviderConfigs(): Array<{ provider: string; config: ProviderConfig }> {
    return Array.from(this.configs.entries()).map(([provider, config]) => ({
      provider,
      config: {
        ...config,
        ...(config.customModels
          ? { customModels: config.customModels.map((model) => ({ ...model })) }
          : {}),
      },
    }));
  }

  // 检查某个提供方是否已注册
  isProviderRegistered(provider: string): boolean {
    return this.adapters.has(provider);
  }

  // 获取提供方配置（不包含 API Key，避免泄露）
  getProviderConfig(provider: string): { name?: string; baseUrl?: string; defaultBaseUrl?: string; protocol: ModelProtocol; label?: string; local?: boolean; hasApiKey: boolean } | null {
    const config = this.configs.get(provider);
    if (!config) return null;
    const defaults = PROVIDER_DEFAULTS[provider];
    return {
      name: config.name,
      baseUrl: config.baseUrl,
      defaultBaseUrl: defaults?.baseUrl,
      protocol: config.protocol ?? defaults?.protocol ?? "openai",
      label: defaults?.label,
      local: defaults?.local,
      hasApiKey: !!config.apiKey,
    };
  }

  isProviderEnabled(provider: string): boolean {
    return this.configs.get(provider)?.enabled !== false;
  }

  setProviderEnabled(provider: string, enabled: boolean): boolean {
    const config = this.configs.get(provider);
    if (!config) return false;
    this.configs.set(provider, { ...config, enabled });
    return true;
  }

  getRetryPolicy(provider: string): RetryPolicyConfig | undefined {
    return this.configs.get(provider)?.retryPolicy;
  }
}

// 单例实例
export const modelRegistry = new ModelRegistry();

// 持久化配置到统一存储层，并支持恢复
const STORAGE_KEY = "omni_provider_configs";
export const CURRENT_MODEL_STORAGE_KEY = "omni_current_model";

type PersistedProviderConfig = {
  apiKey: string;
  baseUrl?: string;
  name?: string;
  protocol?: ModelProtocol;
  enabled?: boolean;
  customHeaders?: Record<string, string>;
  customModels?: CustomModelConfig[];
  retryPolicy?: RetryPolicyConfig;
};

export async function saveProviderConfigs(): Promise<void> {
  const data: Record<string, PersistedProviderConfig> = {};
  modelRegistry.getRegisteredProviders().forEach((provider) => {
    // 保存时需要原始配置，直接访问私有映射
    const rawConfig = (modelRegistry as unknown as { configs: Map<string, ProviderConfig> }).configs.get(provider);
    if (rawConfig) {
      data[provider] = {
        apiKey: rawConfig.apiKey,
        baseUrl: rawConfig.baseUrl,
        name: rawConfig.name,
        protocol: rawConfig.protocol,
        enabled: rawConfig.enabled,
        customHeaders: rawConfig.customHeaders,
        customModels: rawConfig.customModels,
        retryPolicy: rawConfig.retryPolicy,
      };
    }
  });
  await saveAppKvEntry(STORAGE_KEY, JSON.stringify(data));
  await saveAppKvEntry(CURRENT_MODEL_STORAGE_KEY, modelRegistry.getCurrentModel());
}

export async function loadProviderConfigs(): Promise<void> {
  try {
    const entries = await loadAppKvEntries([STORAGE_KEY, CURRENT_MODEL_STORAGE_KEY]);
    const raw = entries[STORAGE_KEY];
    if (raw) {
      const data = JSON.parse(raw) as Record<string, PersistedProviderConfig>;
      for (const [provider, config] of Object.entries(data)) {
        modelRegistry.registerProvider(provider, {
          apiKey: config.apiKey ?? "",
          baseUrl: config.baseUrl,
          name: config.name,
          protocol: config.protocol,
          enabled: config.enabled ?? true,
          customHeaders: config.customHeaders,
          customModels: config.customModels,
          retryPolicy: config.retryPolicy,
        });
      }
    }

    const savedCurrentModel = entries[CURRENT_MODEL_STORAGE_KEY] ?? null;
    const availableModels = modelRegistry.getAvailableModels();
    if (savedCurrentModel && availableModels.some((model) => model.id === savedCurrentModel)) {
      modelRegistry.setCurrentModel(savedCurrentModel);
    } else if (availableModels.length > 0) {
      modelRegistry.setCurrentModel(availableModels[0].id);
    } else {
      modelRegistry.setCurrentModel("");
    }
  } catch {
    // 忽略解析错误
  }
}
