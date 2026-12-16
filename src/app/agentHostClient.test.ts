import { describe, expect, it, vi } from "vitest";
import { createAgentModelConfig } from "./agentHostClient";
import { modelRegistry } from "../adapters/registry";
import { ReasoningEffort } from "../adapters/chatOptions";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("../app/sqliteStorage", () => ({
  loadAppKvEntries: vi.fn(),
  saveAppKvEntry: vi.fn(),
  readSqliteBackedJson: vi.fn((_key: string, fallback: unknown) => fallback),
}));

describe("createAgentModelConfig", () => {
  it("uses the model context window, not the output-token override", () => {
    modelRegistry.registerProvider("test-deepseek-v4", {
      apiKey: "test",
      protocol: "openai",
    });
    modelRegistry.addCustomModel("test-deepseek-v4", {
      id: "test-deepseek-v4:deepseek-v4-pro",
      requestModelId: "deepseek-v4-pro",
      name: "DeepSeek V4 Pro",
      maxTokens: 1_048_576,
      maxContextWindow: 1_048_576,
      maxOutput: 384_000,
      supportsVision: false,
      supportsStreaming: true,
      toolCalling: true,
      thinking: true,
    });

    const config = createAgentModelConfig("test-deepseek-v4:deepseek-v4-pro", {
      maxTokens: 4096,
    });

    expect(config.maxContextWindow).toBe(1_048_576);
    expect(config.maxTokens).toBe(384_000);
  });

  it("自定义模型缺失窗口字段时使用 DSH 默认 1M，而不是 128K", () => {
    modelRegistry.registerProvider("test-unknown-model", {
      apiKey: "test",
      protocol: "openai",
    });
    modelRegistry.addCustomModel("test-unknown-model", {
      id: "test-unknown-model:qwen3.8-flash",
      requestModelId: "qwen3.8-flash",
      name: "qwen3.8-flash",
      supportsStreaming: true,
      supportsVision: true,
    });

    const config = createAgentModelConfig("test-unknown-model:qwen3.8-flash");

    expect(config.maxContextWindow).toBe(1_000_000);
  });

  it("uses the configured model output limit instead of the 4096 preference fallback", () => {
    modelRegistry.registerProvider("test-output-limit", { apiKey: "test", protocol: "openai" });
    modelRegistry.addCustomModel("test-output-limit", {
      id: "test-output-limit:large-output",
      requestModelId: "large-output",
      name: "Large Output",
      maxContextWindow: 1_000_000,
      maxOutput: 384_000,
      supportsStreaming: true,
      thinking: true,
      reasoningEfforts: [ReasoningEffort.High, ReasoningEffort.Max],
      defaultReasoningEffort: ReasoningEffort.Low,
    });

    const config = createAgentModelConfig("test-output-limit:large-output", { maxTokens: 4096 });

    expect(config.maxTokens).toBe(384_000);
    expect(config.reasoningEffort).toBeUndefined();
    expect(config.reasoningEfforts).toEqual([ReasoningEffort.High, ReasoningEffort.Max]);
    expect(config.supportsVision).toBe(false);
  });
});
