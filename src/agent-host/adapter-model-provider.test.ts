import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentMessage,
  ModelRequest,
  ModelStreamEvent,
} from "../agent-core";
import type {
  ChatRequest,
  ChatResponse,
  ModelAdapter,
  ProviderConfig,
  StreamChunk,
} from "../adapters/types";
import { FirstByteTimeoutError, HttpResponseError } from "../adapters/http";
import { AdapterModelProvider } from "./adapter-model-provider";

const MODEL = {
  provider: "test",
  model: "test-model",
  reasoningEffort: "high" as const,
  maxTokens: 512,
  temperature: 0.2,
};

function request(messages: AgentMessage[]): ModelRequest {
  return {
    sessionId: "session-1",
    turn: 1,
    step: 1,
    messages,
    system: "system prompt",
    tools: [{
      name: "read_file",
      description: "Read a file",
      parameters: { type: "object" },
    }],
    config: MODEL,
    signal: new AbortController().signal,
  };
}

class FakeAdapter implements ModelAdapter {
  readonly provider = "test";
  readonly models = [];
  seenRequest?: ChatRequest;

  constructor(readonly config: ProviderConfig) {}

  async chat(): Promise<ChatResponse> {
    throw new Error("not used");
  }

  async chatStream(
    chatRequest: ChatRequest,
    onChunk: (chunk: StreamChunk) => void,
  ): Promise<ChatResponse> {
    this.seenRequest = chatRequest;
    onChunk({ content: "", reasoning: "thinking", done: false, model: "test-model" });
    onChunk({ content: "hello", done: false, model: "test-model" });
    return {
      content: "hello",
      model: "test-model",
      reasoning: "thinking",
      usage: {
        promptTokens: 7,
        completionTokens: 3,
        totalTokens: 10,
        cachedPromptTokens: 2,
      },
      toolCalls: [{
        id: "call-1",
        name: "read_file",
        arguments: "{\"path\":\"README.md\"}",
      }],
    };
  }

  async validate(): Promise<boolean> {
    return true;
  }
}

describe("AdapterModelProvider", () => {
  it("forwards effort mappings and rejects unsupported selections before dispatch", async () => {
    const adapter = new FakeAdapter({ apiKey: "test" });
    const provider = new AdapterModelProvider(() => adapter);
    provider.configureProvider({ provider: "test", apiKey: "test", protocol: "openai" });
    const call = request([]);
    call.config = { ...call.config, reasoningEffort: "max", reasoningEffortMap: { high: "high", max: "ultra" } };
    for await (const event of provider.stream(call)) expect(event).toBeDefined();
    expect(adapter.seenRequest?.options?.reasoningEffortMap).toEqual({ high: "high", max: "ultra" });
    await expect(provider.prepareCall({ ...call.config, reasoningEffort: "low" }, call.signal)).rejects.toThrow("不支持");
    await expect(provider.prepareCall({ ...call.config, reasoningEffortMap: {} }, call.signal)).rejects.toThrow("至少添加");
  });

  it("rejects a mapped effort whose API value is blank", async () => {
    const provider = new AdapterModelProvider(() => new FakeAdapter({ apiKey: "test" }));
    provider.configureProvider({ provider: "test", apiKey: "test", protocol: "openai" });
    await expect(provider.prepareCall({ ...MODEL, reasoningEffortMap: { high: "" } }, new AbortController().signal)).rejects.toThrow("API 参数值不能为空");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("keeps the prepared adapter after provider reconfiguration and removal", async () => {
    const adapters: FakeAdapter[] = [];
    const provider = new AdapterModelProvider((_name, _protocol, config) => {
      const adapter = new FakeAdapter(config);
      adapters.push(adapter);
      return adapter;
    });
    provider.configureProvider({ provider: "test", apiKey: "first", protocol: "openai" });
    const firstRequest = request([]);
    const first = await provider.prepareCall(firstRequest.config, firstRequest.signal);
    provider.configureProvider({ provider: "test", apiKey: "second", protocol: "openai" });
    const second = await provider.prepareCall(firstRequest.config, firstRequest.signal);
    provider.removeProvider("test");
    for await (const _event of first.stream(firstRequest)) {}
    expect(adapters[0].seenRequest).toBeDefined();
    expect(adapters[1].seenRequest).toBeUndefined();
    for await (const _event of second.stream(firstRequest)) {}
    expect(adapters[1].seenRequest).toBeDefined();
    await expect(provider.prepareCall(MODEL, firstRequest.signal)).rejects.toThrow("not configured");
  });

  it("rejects changed prepared model configuration before dispatch", async () => {
    const adapter = new FakeAdapter({ apiKey: "secret", protocol: "openai" });
    const provider = new AdapterModelProvider(() => adapter);
    provider.configureProvider({ provider: "test", apiKey: "secret", protocol: "openai" });
    const modelRequest = request([]);
    const prepared = await provider.prepareCall(modelRequest.config, modelRequest.signal);
    expect(() => prepared.stream({ ...modelRequest, config: { ...MODEL, model: "changed" } })).toThrow("configuration changed");
    expect(adapter.seenRequest).toBeUndefined();
  });

  it("maps Agent messages, stream deltas, usage, and tool calls", async () => {
    const fake = new FakeAdapter({ apiKey: "secret", protocol: "openai" });
    const provider = new AdapterModelProvider(() => fake);
    expect(provider.configureProvider({
      provider: "test",
      apiKey: "secret",
      baseUrl: "http://localhost:9999",
      protocol: "openai",
    })).toEqual({
      provider: "test",
      protocol: "openai",
      baseUrl: "http://localhost:9999",
      hasApiKey: true,
    });

    const events = [];
    for await (const event of provider.stream(request([
      {
        id: "user-1",
        role: "user",
        content: [
          { type: "text", text: "look" },
          {
            type: "image",
            image: { src: "data:image/png;base64,AAAA", name: "shot.png" },
          },
        ],
        createdAt: 0,
      },
      {
        id: "assistant-1",
        role: "assistant",
        content: [
          { type: "text", text: "previous" },
          { type: "reasoning", text: "prior thought" },
          {
            type: "tool-call",
            call: { id: "old-call", name: "read_file", arguments: "{}" },
          },
        ],
        createdAt: 1,
      },
      {
        id: "tool-1",
        role: "tool",
        content: [{ type: "text", text: "file contents" }],
        createdAt: 2,
        source: { callId: "old-call", name: "read_file" },
      },
    ]))) {
      events.push(event);
    }

    expect(events).toEqual([
      { type: "reasoning-delta", text: "thinking" },
      { type: "text-delta", text: "hello" },
      {
        type: "usage",
        usage: {
          promptTokens: 7,
          completionTokens: 3,
          totalTokens: 10,
          cachedPromptTokens: 2,
        },
      },
      {
        type: "finish",
        reason: {
          kind: "tool-calls",
          calls: [{
            id: "call-1",
            name: "read_file",
            arguments: "{\"path\":\"README.md\"}",
          }],
        },
      },
    ]);
    expect(fake.seenRequest).toMatchObject({
      model: "test-model",
      messages: [
        { role: "system", content: "system prompt" },
        {
          role: "user",
          content: "look",
          images: [{ src: "data:image/png;base64,AAAA", name: "shot.png" }],
        },
        {
          role: "assistant",
          content: "previous",
          reasoning: "prior thought",
          toolCalls: [{ id: "old-call", name: "read_file", arguments: "{}" }],
        },
        {
          role: "tool",
          content: "file contents",
          toolCallId: "old-call",
          toolCallName: "read_file",
        },
      ],
      options: {
        reasoningEffort: "high",
        maxTokens: 512,
        temperature: 0.2,
      },
    });
  });

  it("does not expose credentials and rejects unconfigured providers", async () => {
    const provider = new AdapterModelProvider(() => (
      new FakeAdapter({ apiKey: "secret" })
    ));
    provider.configureProvider({
      provider: "test",
      apiKey: "secret",
      protocol: "openai",
    });

    expect(provider.listProviders()).toEqual([{
      provider: "test",
      protocol: "openai",
      hasApiKey: true,
    }]);
    expect(JSON.stringify(provider.listProviders())).not.toContain("secret");
    expect(provider.removeProvider("test")).toBe(true);

    const consume = async () => {
      for await (const _event of provider.stream(request([]))) {
        // Consume the stream so the configuration error is raised.
      }
    };
    await expect(consume()).rejects.toThrow('provider "test" is not configured');
  });

  it("retries a retryable HTTP error before the first output and emits attempt lifecycle", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    let calls = 0;
    const fake = new FakeAdapter({ apiKey: "secret", protocol: "openai" });
    vi.spyOn(fake, "chatStream").mockImplementation(async (_request, onChunk) => {
      calls += 1;
      if (calls === 1) throw new HttpResponseError(429, "HTTP 429", 3_000);
      onChunk({ content: "recovered", done: false, model: "test-model" });
      return { content: "recovered", model: "test-model" };
    });
    const provider = new AdapterModelProvider(() => fake);
    provider.configureProvider({ provider: "test", apiKey: "secret", protocol: "openai" });
    const events: ModelStreamEvent[] = [];
    const stream = (async () => {
      for await (const event of provider.stream(request([]))) events.push(event);
    })();

    await vi.advanceTimersByTimeAsync(2_999);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await stream;

    expect(calls).toBe(2);
    expect(events.filter((event) => event.type === "retry")).toEqual([
      { type: "retry", attempt: 1, delayMs: 3_000, reason: "rate-limited", phase: "scheduled" },
      { type: "retry", attempt: 1, delayMs: 3_000, reason: "rate-limited", phase: "started" },
      { type: "retry", attempt: 1, delayMs: 3_000, reason: "rate-limited", phase: "completed" },
    ]);
    expect(events.filter((event) => event.type === "text-delta")).toEqual([
      { type: "text-delta", text: "recovered" },
    ]);
  });

  it.each(["content", "reasoning"] as const)("does not retry after any %s chunk has been emitted", async (field) => {
    const fake = new FakeAdapter({ apiKey: "secret", protocol: "openai" });
    const chatStream = vi.spyOn(fake, "chatStream").mockImplementation(async (_request, onChunk) => {
      onChunk({ content: "", [field]: "partial", done: false, model: "test-model" });
      throw new HttpResponseError(503, "HTTP 503");
    });
    const provider = new AdapterModelProvider(() => fake);
    provider.configureProvider({ provider: "test", apiKey: "secret", protocol: "openai" });
    const events: ModelStreamEvent[] = [];
    await expect((async () => {
      for await (const event of provider.stream(request([]))) events.push(event);
    })()).rejects.toThrow("HTTP 503");

    expect(chatStream).toHaveBeenCalledOnce();
    expect(events).toEqual([{ type: field === "content" ? "text-delta" : "reasoning-delta", text: "partial" }]);
  });

  it("uses the provider retry policy instead of the hard-coded budget", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const fake = new FakeAdapter({ apiKey: "secret" });
    const chatStream = vi.spyOn(fake, "chatStream")
      .mockRejectedValueOnce(new HttpResponseError(401, "HTTP 401"))
      .mockResolvedValue({ content: "ok", model: "test-model" });
    const provider = new AdapterModelProvider((_provider, _protocol, config) => {
      expect(config.retryPolicy).toMatchObject({ mode: "normal", maxRetries: 1 });
      return fake;
    });
    provider.configureProvider({
      provider: "test",
      apiKey: "secret",
      retryPolicy: {
        mode: "normal",
        maxRetries: 1,
        retryableCodes: ["HTTP_401"],
        backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
      },
    });

    const events: ModelStreamEvent[] = [];
    const stream = (async () => {
      for await (const event of provider.stream(request([]))) events.push(event);
    })();
    await vi.runAllTimersAsync();
    await stream;

    expect(chatStream).toHaveBeenCalledTimes(2);
    expect(events).toContainEqual(expect.objectContaining({
      type: "retry",
      reason: "transport-error",
      phase: "scheduled",
    }));
  });

  it("stops after five retries across mixed transient failures", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const fake = new FakeAdapter({ apiKey: "secret" });
    const chatStream = vi.spyOn(fake, "chatStream")
      .mockRejectedValueOnce(new FirstByteTimeoutError(60_000))
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockRejectedValue(new HttpResponseError(503, "HTTP 503"));
    const provider = new AdapterModelProvider(() => fake);
    provider.configureProvider({ provider: "test", apiKey: "secret" });
    const events: ModelStreamEvent[] = [];
    const result = expect((async () => {
      for await (const event of provider.stream(request([]))) events.push(event);
    })()).rejects.toThrow("HTTP 503");
    await vi.runAllTimersAsync();
    await result;

    expect(chatStream).toHaveBeenCalledTimes(6);
    const retries = events.filter((event) => event.type === "retry");
    expect(retries.filter((event) => event.phase === "scheduled").map((event) => event.reason))
      .toEqual(["first-byte-timeout", "network-error", "server-error", "server-error", "server-error"]);
    expect(retries[retries.length - 1]).toMatchObject({ attempt: 5, phase: "failed" });
  });

  it.each([
    new HttpResponseError(429, "HTTP 429", 61_000),
    new TypeError("Cannot convert undefined or null to object"),
  ])("fails immediately for %s without scheduling a retry", async (error) => {
    const fake = new FakeAdapter({ apiKey: "secret" });
    const chatStream = vi.spyOn(fake, "chatStream").mockRejectedValue(error);
    const provider = new AdapterModelProvider(() => fake);
    provider.configureProvider({ provider: "test", apiKey: "secret" });
    await expect(provider.stream(request([]))[Symbol.asyncIterator]().next()).rejects.toBe(error);
    expect(chatStream).toHaveBeenCalledOnce();
  });

  it("stops a scheduled retry immediately when the request is cancelled", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const fake = new FakeAdapter({ apiKey: "secret", protocol: "openai" });
    const chatStream = vi.spyOn(fake, "chatStream").mockImplementation(async () => {
      calls += 1;
      throw new HttpResponseError(429, "HTTP 429");
    });
    const provider = new AdapterModelProvider(() => fake);
    provider.configureProvider({ provider: "test", apiKey: "secret", protocol: "openai" });
    const controller = new AbortController();
    const events: ModelStreamEvent[] = [];
    const stream = (async () => {
      for await (const event of provider.stream({ ...request([]), signal: controller.signal })) events.push(event);
    })();
    const result = expect(stream).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toContainEqual(expect.objectContaining({ type: "retry", phase: "scheduled" }));
    controller.abort();
    await result;

    expect(calls).toBe(1);
    expect(events).toContainEqual(expect.objectContaining({ type: "retry", phase: "interrupted" }));
    expect(vi.getTimerCount()).toBe(0);
    expect(chatStream).toHaveBeenCalledOnce();
  });
});
