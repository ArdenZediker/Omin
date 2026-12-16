import { describe, expect, it, vi } from "vitest";
import { ClaudeAdapter } from "./claude";
import { DeepSeekAdapter } from "./deepseek";
import { OllamaAdapter } from "./ollama";
import { OpenAIAdapter } from "./openai";
import { ModelRegistry } from "./registry";
import { ReasoningEffort } from "./chatOptions";
import { getPiAiCatalogProviders } from "./piAiCatalog";

describe("ModelRegistry", () => {
  it("routes a custom provider by its declared protocol instead of its name", () => {
    const registry = new ModelRegistry();
    registry.registerProvider("my-anthropic-gateway", {
      apiKey: "",
      baseUrl: "https://gateway.example.com",
      protocol: "claude",
    });

    expect(registry.getAdapterForProvider("my-anthropic-gateway")).toBeInstanceOf(ClaudeAdapter);
    expect(registry.getProviderConfig("my-anthropic-gateway")?.protocol).toBe("claude");
  });

  it("allows keyless local providers and keeps native Ollama routing", () => {
    const registry = new ModelRegistry();
    registry.registerProvider("local-ollama", {
      apiKey: "",
      name: "Local Ollama",
      protocol: "ollama",
    });

    expect(registry.getAdapterForProvider("local-ollama")).toBeInstanceOf(OllamaAdapter);
    expect(registry.getProviderConfig("local-ollama")?.hasApiKey).toBe(false);
  });

  it("migrates the old Ollama /v1 default to the native API root", () => {
    const registry = new ModelRegistry();
    registry.registerProvider("local-ollama", {
      apiKey: "",
      baseUrl: "http://localhost:11434/v1",
      protocol: "ollama",
    });

    expect(registry.getProviderConfig("local-ollama")?.baseUrl).toBe("http://localhost:11434");
  });

  it("defaults an unknown custom provider to the OpenAI-compatible adapter", () => {
    const registry = new ModelRegistry();
    registry.registerProvider("my-gateway", { apiKey: "", name: "My Gateway" });

    expect(registry.getAdapterForProvider("my-gateway")).toBeInstanceOf(OpenAIAdapter);
    expect(registry.getProviderConfig("my-gateway")?.protocol).toBe("openai");
  });

  it("keeps DeepSeek-specific wire behavior for the DeepSeek namespace", () => {
    const registry = new ModelRegistry();
    registry.registerProvider("deepseek", { apiKey: "test", protocol: "openai" });

    expect(registry.getAdapterForProvider("deepseek")).toBeInstanceOf(DeepSeekAdapter);
  });

  it("still honors an explicit protocol on an overridden provider namespace", () => {
    const registry = new ModelRegistry();
    registry.registerProvider("deepseek", { apiKey: "", protocol: "claude" });

    expect(registry.getAdapterForProvider("deepseek")).toBeInstanceOf(ClaudeAdapter);
  });

  it("preserves custom-model capabilities when exposing the catalog", () => {
    const registry = new ModelRegistry();
    registry.registerProvider("gateway", {
      apiKey: "",
      protocol: "openai",
      customModels: [{
        id: "gateway:reasoner",
        requestModelId: "reasoner-v1",
        name: "Gateway Reasoner",
        maxTokens: 131072,
        maxContextWindow: 200000,
        maxOutput: 32768,
        supportsVision: true,
        supportsStreaming: false,
        toolCalling: true,
        thinking: true,
        defaultReasoningEffort: ReasoningEffort.High,
        unsupportedParams: ["temperature"],
      }],
    });

    const model = registry.getAvailableModels()[0];
    expect(model).toMatchObject({
      id: "gateway:reasoner",
      provider: "gateway",
      maxTokens: 131072,
      maxContextWindow: 200000,
      maxOutput: 32768,
      supportsVision: true,
      supportsStreaming: false,
      toolCalling: true,
      thinking: true,
      defaultReasoningEffort: ReasoningEffort.High,
      unsupportedParams: ["temperature"],
      requestModelId: "reasoner-v1",
    });
  });

  it("returns only explicitly configured models for registered providers", () => {
    const registry = new ModelRegistry();
    registry.registerProvider("openai", { apiKey: "sk-test" });
    registry.registerProvider("gateway", {
      apiKey: "",
      customModels: [{ id: "gateway:one", name: "Gateway One" }],
    });

    const models = registry.getAvailableModels();
    expect(models.map((model) => model.id)).toEqual(["gateway:one"]);
  });

  it("hides disabled providers from available models while keeping their config", () => {
    const registry = new ModelRegistry();
    registry.registerProvider("gateway", {
      apiKey: "sk-test",
      customModels: [{ id: "gateway:one", name: "Gateway One" }],
    });

    expect(registry.isProviderEnabled("gateway")).toBe(true);
    expect(registry.getAvailableModels().map((model) => model.id)).toEqual(["gateway:one"]);

    expect(registry.setProviderEnabled("gateway", false)).toBe(true);
    expect(registry.isProviderEnabled("gateway")).toBe(false);
    expect(registry.getAvailableModels()).toEqual([]);
    expect(registry.getCustomModels("gateway")).toHaveLength(1);
    expect((registry as unknown as { configs: Map<string, { enabled?: boolean }> }).configs.get("gateway")?.enabled).toBe(false);

    registry.setProviderEnabled("gateway", true);
    expect(registry.getAvailableModels().map((model) => model.id)).toEqual(["gateway:one"]);
  });

  it("does not expose the built-in catalog until models are explicitly configured", () => {
    const registry = new ModelRegistry();
    registry.registerProvider("openai", { apiKey: "sk-test" });

    expect(registry.getAvailableModels()).toEqual([]);
  });

  it("updates a saved model without replacing its untouched fields", () => {
    const registry = new ModelRegistry();
    registry.registerProvider("gateway", {
      apiKey: "",
      customModels: [{
        id: "gateway:reasoner",
        requestModelId: "reasoner-v1",
        name: "Old name",
        maxContextWindow: 200000,
        thinking: true,
        defaultReasoningEffort: ReasoningEffort.High,
      }],
    });

    expect(registry.updateCustomModel("gateway", "gateway:reasoner", {
      id: "gateway:reasoner-v2",
      requestModelId: "reasoner-v2",
      name: "New name",
    })).toBe(true);

    const model = registry.getCustomModels("gateway")[0];
    expect(model).toMatchObject({
      id: "gateway:reasoner-v2",
      requestModelId: "reasoner-v2",
      name: "New name",
      maxContextWindow: 200000,
      thinking: true,
      defaultReasoningEffort: ReasoningEffort.High,
    });
  });

  it("updates the provider key and recreates the adapter from the new config", () => {
    const registry = new ModelRegistry();
    registry.registerProvider("gateway", { apiKey: "old-key", baseUrl: "https://gateway.example/v1" });
    const adapterBefore = registry.getAdapterForProvider("gateway");

    registry.setProviderApiKey("gateway", "new-key");

    expect(registry.getAdapterForProvider("gateway")).not.toBe(adapterBefore);
    expect((registry as unknown as { configs: Map<string, { apiKey: string }> }).configs.get("gateway")?.apiKey).toBe("new-key");
  });

  it("保留模型的推理等级候选项", () => {
    const registry = new ModelRegistry();
    registry.registerProvider("gateway", {
      apiKey: "",
      customModels: [{
        id: "gateway:reasoner",
        name: "Reasoner",
        thinking: true,
        reasoningEfforts: [ReasoningEffort.Medium, ReasoningEffort.High],
      }],
    });

    expect(registry.getModelConfig("gateway:reasoner")?.reasoningEfforts).toEqual([
      ReasoningEffort.Medium,
      ReasoningEffort.High,
    ]);
  });

  it("discovers the full DeepSeek built-in catalog without network requests", async () => {
    const registry = new ModelRegistry();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const providers = getPiAiCatalogProviders();
      expect(providers.length).toBeGreaterThanOrEqual(43);
      for (const provider of providers) {
        const models = await registry.discoverModels(provider);
        expect(models.length, provider).toBeGreaterThan(0);
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("uses DeepSeek catalog metadata for representative routes", async () => {
    const registry = new ModelRegistry();
    const anthropic = await registry.discoverModels("anthropic");
    expect(anthropic.find((model) => model.id === "claude-opus-5")).toMatchObject({
      name: "Claude Opus 5",
      maxContextWindow: 1_000_000,
      maxOutput: 128_000,
      thinking: true,
    });
    const google = await registry.discoverModels("google");
    expect(google.length).toBeGreaterThan(10);
    const openai = await registry.discoverModels("openai");
    expect(openai.length).toBeGreaterThan(30);
  });

  it("保存并读取 provider 重试策略", () => {
    const registry = new ModelRegistry();
    const retryPolicy = { mode: "normal" as const, maxRetries: 2 };
    registry.registerProvider("gateway", { apiKey: "", retryPolicy });

    expect(registry.getRetryPolicy("gateway")).toEqual(retryPolicy);
  });
});
