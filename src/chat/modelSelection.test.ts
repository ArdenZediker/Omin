import { describe, expect, it } from "vitest";
import type { ModelConfig } from "../adapters/types";
import { resolveCurrentModelId, resolveExecutionModelId, resolveScheduledTaskModelId } from "./modelSelection";

const models: ModelConfig[] = [
  {
    id: "deepseek-chat",
    name: "DeepSeek V3",
    provider: "deepseek",
    maxTokens: 65536,
    supportsVision: false,
    supportsStreaming: true,
  },
  {
    id: "gpt-4o-mini",
    name: "GPT-4o Mini",
    provider: "openai",
    maxTokens: 128000,
    supportsVision: true,
    supportsStreaming: true,
  },
];

describe("modelSelection", () => {
  it("没有已配置模型时不返回假默认模型", () => {
    expect(resolveCurrentModelId({ savedModelId: "gpt-4o", registryModelId: "gpt-4o", availableModels: [] })).toBe("");
  });

  it("优先使用仍然可用的保存模型，否则回退第一个可用模型", () => {
    expect(resolveCurrentModelId({ savedModelId: "gpt-4o-mini", registryModelId: "deepseek-chat", availableModels: models })).toBe("gpt-4o-mini");
    expect(resolveCurrentModelId({ savedModelId: "missing", registryModelId: "also-missing", availableModels: models })).toBe("deepseek-chat");
  });

  it("执行模型优先使用助手模型，然后才使用当前模型", () => {
    expect(resolveExecutionModelId({ projectModelId: "gpt-4o-mini", currentModelId: "deepseek-chat", availableModels: models })).toBe("gpt-4o-mini");
    expect(resolveExecutionModelId({ projectModelId: "missing", currentModelId: "deepseek-chat", availableModels: models })).toBe("deepseek-chat");
  });

  it("助手没有默认模型时执行模型跟随主模型", () => {
    expect(resolveExecutionModelId({ projectModelId: null, currentModelId: "deepseek-chat", availableModels: models })).toBe("deepseek-chat");
    expect(resolveExecutionModelId({ projectModelId: "", currentModelId: "gpt-4o-mini", availableModels: models })).toBe("gpt-4o-mini");
  });

  it("定时任务继续使用绑定模型，旧任务允许按原有规则解析", () => {
    expect(resolveScheduledTaskModelId("gpt-4o-mini", models)).toBe("gpt-4o-mini");
    expect(resolveScheduledTaskModelId(undefined, models)).toBeNull();
  });

  it("定时任务绑定模型不可用时明确失败，不回退到其他模型", () => {
    expect(() => resolveScheduledTaskModelId("removed-model", models))
      .toThrow("定时任务绑定的模型「removed-model」当前不可用");
  });
});
