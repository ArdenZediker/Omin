import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenAIAdapter } from "./openai";
import { DeepSeekAdapter } from "./deepseek";
import { GeminiAdapter } from "./gemini";
import { OllamaAdapter } from "./ollama";
import { ReasoningEffort } from "./reasoningEfforts";
import { clearLearnedUnsupportedParams } from "./paramCompat";

afterEach(() => { vi.unstubAllGlobals(); clearLearnedUnsupportedParams(); });

describe("reasoning request dispatch", () => {
  it.each([OpenAIAdapter, DeepSeekAdapter])("%s sends the configured wire spelling for both request modes", async (Adapter) => {
    const fetchMock = vi.fn().mockImplementation(async (_url, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      return body.stream
        ? new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', { headers: { "Content-Type": "text/event-stream" } })
        : new Response('{"choices":[{"message":{"content":"ok"}}]}', { headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new Adapter({ apiKey: "test", baseUrl: "https://example.com/v1" });
    const request = { model: "reasoning-test", messages: [], options: { reasoningEffort: ReasoningEffort.Max, reasoningEffortMap: { high: "high", max: "ultra" } } };
    await adapter.chat(request);
    await adapter.chatStream(request, vi.fn());
    expect(fetchMock.mock.calls).toHaveLength(2);
    for (const [, init] of fetchMock.mock.calls) {
      const body = JSON.parse(String(init.body));
      if (Adapter === DeepSeekAdapter) expect(body.output_config).toEqual({ effort: "ultra" });
      else expect(body.reasoning_effort).toBe("ultra");
    }
    if (Adapter === DeepSeekAdapter) {
      const body = JSON.parse(String(fetchMock.mock.calls[0][1].body));
      expect(body.thinking).toEqual({ type: "enabled" });
      expect(body).not.toHaveProperty("reasoning_effort");
    }
  });

  it.each([
    [OpenAIAdapter, { reasoning_effort: "none" }],
    [DeepSeekAdapter, { thinking: { type: "disabled" } }],
    [OllamaAdapter, { think: false }],
  ] as const)("%s translates declared off to its native instruction", async (Adapter, expected) => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"choices":[{"message":{"content":"ok"}}],"content":[],"message":{"content":"ok"}}', { headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new Adapter({ apiKey: "test", baseUrl: "https://example.com" });
    await adapter.chat({ model: "reasoning-off", messages: [], options: { maxTokens: 8192, reasoningEffort: ReasoningEffort.Off, reasoningEffortMap: { off: null, high: "high" } } });
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toMatchObject(expected);
  });

  it("sends Gemini thinking budgets rather than an OpenAI field", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"candidates":[{"content":{"parts":[{"text":"ok"}]}}]}', { headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    await new GeminiAdapter({ apiKey: "test" }).chat({ model: "gemini-test", messages: [], options: { reasoningEffort: ReasoningEffort.Low, reasoningEffortMap: { low: "low" } } });
    const body = JSON.parse(String(fetchMock.mock.calls[0][1].body));
    expect(body.generationConfig.thinkingConfig.thinkingBudget).toBe(1024);
    expect(body).not.toHaveProperty("reasoning_effort");
  });
});
