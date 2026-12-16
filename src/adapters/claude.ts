// Omni - Claude 适配器
import type { ModelAdapter, ModelConfig, ChatRequest, ChatResponse, StreamChunk, ProviderConfig, DiscoveredModel } from "./types";
import { mimeTypeFromDataUrl } from "./types";
import { toWireRole } from "./types";
import { toClaudeTools, toClaudeMessage, parseClaudeToolCalls, ClaudeStreamToolAccumulator } from "./wireTools";
import { fetchWithTimeout, postJsonWithRetry, postJsonStream, iterateStream } from "./http";
import { resolveRequestOptions, claudeThinkingConfig, claudeToolChoice, ToolChoice } from "./chatOptions";
import { sendWithParamCompat, type UnsupportedParam } from "./paramCompat";
import { normalizeClaudeUsage } from "./usage";

const CLAUDE_MODELS: ModelConfig[] = [
  { id: "claude-sonnet-4-20250514", name: "Claude Sonnet 4", provider: "claude", maxTokens: 200000, maxOutput: 64000, supportsVision: true, supportsStreaming: true, toolCalling: true },
  { id: "claude-sonnet-4-20250805", name: "Claude Sonnet 4.5", provider: "claude", maxTokens: 200000, maxOutput: 64000, supportsVision: true, supportsStreaming: true, toolCalling: true },
  { id: "claude-opus-4-20250514", name: "Claude Opus 4", provider: "claude", maxTokens: 200000, maxOutput: 64000, supportsVision: true, supportsStreaming: true, toolCalling: true },
  { id: "claude-3-5-haiku-20241022", name: "Claude 3.5 Haiku", provider: "claude", maxTokens: 200000, maxOutput: 8192, supportsVision: true, supportsStreaming: true, toolCalling: true },
];

export class ClaudeAdapter implements ModelAdapter {
  readonly provider = "claude";
  readonly models = CLAUDE_MODELS;
  private config: ProviderConfig;

  constructor(config: ProviderConfig) {
    this.config = config;
  }

  private getBaseUrl(): string {
    return this.config.baseUrl || "https://api.anthropic.com";
  }

  private getModelsUrl(): string {
    const base = this.getBaseUrl().replace(/\/+$/, "");
    const root = base.endsWith("/v1") ? base.slice(0, -3) : base;
    return `${root}/v1/models?limit=100`;
  }

  private getHeaders(): Record<string, string> {
    return {
      "Content-Type": "application/json",
      "x-api-key": this.config.apiKey,
      "anthropic-version": "2023-06-01",
      ...this.config.customHeaders,
    };
  }

  private buildMessages(request: ChatRequest) {
    // Claude 需要单独的系统消息；system 加 cache_control 开启 prompt 缓存（长 system 每轮省成本）
    const systemMsg = request.messages.find((m) => m.role === "system");
    const chatMsgs = request.messages.filter((m) => m.role !== "system");

    const messages = chatMsgs
      .map((msg) => {
        if (msg.images && msg.images.length > 0) {
          return {
            role: toWireRole(msg.role),
            content: [
            ...msg.images.map((img) => ({
              type: "image" as const,
              source: {
                type: "base64" as const,
                media_type: mimeTypeFromDataUrl(img.src) as
                  | "image/jpeg"
                  | "image/png"
                  | "image/gif"
                  | "image/webp",
                data: img.src.startsWith("data:") ? img.src.split(",")[1] : img.src,
              },
            })),
              { type: "text" as const, text: msg.content },
            ],
          };
        }
        return toClaudeMessage(msg);
      })
      .filter((m): m is NonNullable<typeof m> => m !== null);

    const system = systemMsg?.content
      ? [{ type: "text" as const, text: systemMsg.content, cache_control: { type: "ephemeral" } }]
      : [];

    return { system, messages };
  }

  private buildBody(request: ChatRequest, stream: boolean, skip: Set<UnsupportedParam>): Record<string, unknown> {
    const opts = resolveRequestOptions(request);
    const { system, messages } = this.buildMessages(request);
    const maxTokens = opts.maxTokens || 4096;
    const body: Record<string, unknown> = {
      model: request.model,
      system,
      messages,
      stream,
    };
    // max_tokens 在 Anthropic 是必填项：正常情况下恒发，仅在已被服务端明确拒绝时才省略。
    if (!skip.has("maxTokens")) body.max_tokens = maxTokens;
    // 中性推理力度 → Anthropic thinking budget（仅 thinking 模型引擎会带；budget 必须 < max_tokens）
    const thinking = skip.has("reasoningEffort") ? undefined : claudeThinkingConfig(opts.reasoningEffort, maxTokens);
    if (thinking) body.thinking = thinking;
    // 工具选择：Claude 无原生「禁用工具」语义，None 时直接省略 tools 块（等价于不调用）
    if (request.tools && request.tools.length > 0 && opts.toolChoice !== ToolChoice.None) {
      body.tools = toClaudeTools(request.tools);
      // ToolChoice.Auto 语义是「无意见」→ 不下发 tool_choice（Anthropic 默认即为 auto）
      if (opts.toolChoice !== ToolChoice.Auto && !skip.has("toolChoice")) {
        body.tool_choice = claudeToolChoice(opts.toolChoice, opts.toolChoiceName);
      }
    }
    return body;
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const url = `${this.getBaseUrl()}/v1/messages`;
    const data = await sendWithParamCompat({
      modelId: request.model,
      declared: resolveRequestOptions(request).unsupportedParams,
      buildBody: (skip) => this.buildBody(request, false, skip),
      send: async (body) => {
        const response = await postJsonWithRetry(url, body, this.getHeaders(), request.signal, { timeoutMs: request.timeoutMs, retryBudget: request.retryBudget });
        return (await response.json()) as any;
      },
    });
    // 聚合思考块：Anthropic extended thinking 模式下 content 数组里会有 type:"thinking" 块
    const thinkingText = Array.isArray(data.content)
      ? data.content
          .filter((b: { type: string }) => b.type === "thinking" || b.type === "redacted_thinking")
          .map((b: { thinking?: string; text?: string }) => b.thinking || b.text || "")
          .filter(Boolean)
          .join("\n")
      : "";
    const textBlock = data.content.find((b: { type: string }) => b.type === "text");

    return {
      content: textBlock?.text || "",
      reasoning: thinkingText || undefined,
      model: data.model,
      usage: normalizeClaudeUsage(data.usage),
      toolCalls: parseClaudeToolCalls(data),
    };
  }

  async chatStream(request: ChatRequest, onChunk: (chunk: StreamChunk) => void): Promise<ChatResponse> {
    const url = `${this.getBaseUrl()}/v1/messages`;
    const headers = this.getHeaders();
    // 降级重试只发生在响应头阶段（4xx 立即抛出，尚未有任何增量交给 onChunk），不会重复输出。
    const response = await sendWithParamCompat({
      modelId: request.model,
      declared: resolveRequestOptions(request).unsupportedParams,
      buildBody: (skip) => this.buildBody(request, true, skip),
      send: (body) => postJsonStream(url, body, headers, request.signal, request.timeoutMs),
    });

    const reader = response.body?.getReader();
    if (!reader) throw new Error("No response body");

    const decoder = new TextDecoder();
    let fullContent = "";
    let fullReasoning = "";
    let model = request.model;
    let buffer = "";
    let promptTokens: number | undefined;
    let completionTokens: number | undefined;
    let cachedPromptTokens: number | undefined;
    const toolAccumulator = new ClaudeStreamToolAccumulator();

    const captureUsage = (usage: any) => {
      if (!usage || typeof usage !== "object") return;
      const input = Number(usage.input_tokens ?? 0);
      const cacheRead = Number(usage.cache_read_input_tokens ?? 0);
      const cacheWrite = Number(usage.cache_creation_input_tokens ?? 0);
      if ([input, cacheRead, cacheWrite].every(Number.isSafeInteger)) {
        const nextPromptTokens = input + cacheRead + cacheWrite;
        if (nextPromptTokens > 0) promptTokens = Math.max(promptTokens ?? 0, nextPromptTokens);
        if (usage.cache_read_input_tokens !== undefined) {
          cachedPromptTokens = Math.max(cachedPromptTokens ?? 0, cacheRead);
        }
      }
      const output = Number(usage.output_tokens);
      if (Number.isSafeInteger(output) && output >= 0) {
        completionTokens = Math.max(completionTokens ?? 0, output);
      }
    };

    const handleLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line.startsWith("data: ")) {
        return;
      }
      const data = line.slice(6);
      try {
        const parsed = JSON.parse(data);
        if (parsed.type === "content_block_delta") {
          // Anthropic extended thinking：type:"thinking_delta" 携带 reasoning 增量
          if (parsed.delta?.type === "thinking_delta" && parsed.delta?.thinking) {
            fullReasoning += parsed.delta.thinking;
            onChunk({ content: "", done: false, model, reasoning: parsed.delta.thinking });
          } else if (parsed.delta?.text) {
            fullContent += parsed.delta.text;
            onChunk({ content: parsed.delta.text, done: false, model });
          }
        } else if (parsed.type === "message_start") {
          if (parsed.message?.model) model = parsed.message.model;
          captureUsage(parsed.message?.usage);
        } else if (parsed.type === "message_delta") {
          captureUsage(parsed.usage);
        } else if (parsed.type === "message_stop") {
          onChunk({ content: "", done: true, model });
        } else if (parsed.type === "content_block_start" || parsed.type === "content_block_delta" || parsed.type === "content_block_stop") {
          toolAccumulator.add(parsed);
        }
      } catch {
        // 跳过
      }
    };

    for await (const value of iterateStream(reader, { signal: request.signal })) {
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const rawLine of lines) handleLine(rawLine);
    }

    // 流结束：冲刷解码器残留与最后一行不完整数据
    buffer += decoder.decode();
    const tailLines = buffer.split("\n");
    buffer = tailLines.pop() ?? "";
    for (const rawLine of tailLines) handleLine(rawLine);

    const usage = promptTokens !== undefined || completionTokens !== undefined
      ? {
          promptTokens: promptTokens ?? 0,
          completionTokens: completionTokens ?? 0,
          totalTokens: (promptTokens ?? 0) + (completionTokens ?? 0),
          ...(cachedPromptTokens === undefined ? {} : { cachedPromptTokens }),
        }
      : undefined;
    return {
      content: fullContent,
      model,
      usage,
      toolCalls: toolAccumulator.getToolCalls(),
      reasoning: fullReasoning || undefined,
    };
  }

  async validate(): Promise<boolean> {
    try {
      const response = await fetch(`${this.getBaseUrl()}/v1/messages`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": this.config.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: "claude-sonnet-4-20250514",
          max_tokens: 1,
          messages: [{ role: "user", content: "hi" }],
        }),
        signal: AbortSignal.timeout(10_000),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  async discoverModels(): Promise<DiscoveredModel[]> {
    const response = await fetchWithTimeout(this.getModelsUrl(), {
      headers: {
        "x-api-key": this.config.apiKey,
        "anthropic-version": "2023-06-01",
        ...this.config.customHeaders,
      },
    }, undefined, 10_000);
    if (!response.ok) {
      throw new Error(`模型发现失败：HTTP ${response.status}`);
    }
    const data = await response.json() as {
      data?: Array<{ id?: string; display_name?: string }>;
    };
    return (data.data ?? [])
      .filter((model): model is { id: string; display_name?: string } => typeof model.id === "string" && model.id.length > 0)
      .map((model) => ({
        id: model.id,
        name: model.display_name?.trim() || model.id,
      }))
      .sort((left, right) => left.id.localeCompare(right.id));
  }
}
