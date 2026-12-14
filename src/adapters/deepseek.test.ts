import { afterEach, describe, expect, it, vi } from "vitest";
import { DeepSeekAdapter } from "./deepseek";
import { BUILTIN_MODELS } from "./modelCatalog";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("DeepSeekAdapter", () => {
  it("官方 V4 目录使用 1M 上下文而非 128K 兜底", () => {
    const flash = BUILTIN_MODELS.find((model) => model.id === "deepseek-flash");
    const pro = BUILTIN_MODELS.find((model) => model.id === "deepseek-v4-pro");

    expect(flash?.maxTokens).toBe(1_048_576);
    expect(pro?.maxTokens).toBe(1_048_576);
  });

  it("模型发现读取 /models 返回的上下文与输出上限", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
      JSON.stringify({
        data: [
          {
            id: "deepseek-flash",
            name: "DeepSeek-V4-Flash",
            context_window: 1_048_576,
            max_output_tokens: 384_000,
          },
          {
            id: "deepseek-chat",
            contextWindow: 65_536,
            maxOutputTokens: 8_192,
          },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )));

    const adapter = new DeepSeekAdapter({ apiKey: "test" });
    await expect(adapter.discoverModels()).resolves.toEqual([
      {
        id: "deepseek-chat",
        name: "DeepSeek V3",
        maxContextWindow: 65_536,
        maxOutput: 8_192,
        supportsVision: false,
        toolCalling: true,
      },
      {
        id: "deepseek-flash",
        name: "DeepSeek-V4-Flash",
        maxContextWindow: 1_048_576,
        maxOutput: 384_000,
        supportsVision: true,
        toolCalling: true,
        thinking: true,
      },
    ]);
  });
});
