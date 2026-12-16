// Omni - Ollama 适配器（本地模型）
import type { ModelAdapter, ModelConfig, ChatRequest, ChatResponse, StreamChunk, ProviderConfig, ChatToolCall, DiscoveredModel } from "./types";
import { toWireRole } from "./types";
import { toOllamaTools, toOllamaMessage, parseOllamaToolCalls } from "./wireTools";
import { resolveReasoningReturnPolicy } from "./reasoningPolicy";
import { fetchWithTimeout, postJsonWithRetry, postJsonStream, iterateStream } from "./http";
import { resolveRequestOptions, ollamaToolChoice } from "./chatOptions";
import { sendWithParamCompat, type UnsupportedParam } from "./paramCompat";

const OLLAMA_MODELS: ModelConfig[] = [
  { id: "llama3", name: "Llama 3 (Local)", provider: "ollama", maxTokens: 8192, maxOutput: 4096, supportsVision: false, supportsStreaming: true, toolCalling: true },
  { id: "llava", name: "LLaVA (Local)", provider: "ollama", maxTokens: 4096, maxOutput: 2048, supportsVision: true, supportsStreaming: true },
  { id: "qwen2.5", name: "Qwen2.5 (Local)", provider: "ollama", maxTokens: 32768, maxOutput: 8192, supportsVision: false, supportsStreaming: true, toolCalling: true },
];

export class OllamaAdapter implements ModelAdapter {
  readonly provider = "ollama";
  readonly models = OLLAMA_MODELS;
  private config: ProviderConfig;

  constructor(config: ProviderConfig) {
    this.config = config;
  }

  private getBaseUrl(): string {
    return this.config.baseUrl || "http://localhost:11434";
  }

  private getHeaders(): Record<string, string> {
    return { "Content-Type": "application/json", ...this.config.customHeaders };
  }

  private buildMessages(request: ChatRequest) {
    // 历史 reasoning 回传策略：本地模型默认不回传（policy 仅当模型名命中 include 关键字才回传）。
    const policy = resolveReasoningReturnPolicy(this.provider, request.model);
    return request.messages.map((msg) => {
      if (msg.images && msg.images.length > 0) {
        return {
          role: toWireRole(msg.role),
          content: msg.content,
          images: msg.images.map((img) => (img.src.startsWith("data:") ? img.src.split(",")[1] : img.src)),
        };
      }
      return toOllamaMessage(msg, policy);
    });
  }

  private buildBody(request: ChatRequest, stream: boolean, skip: Set<UnsupportedParam>): Record<string, unknown> {
    const opts = resolveRequestOptions(request);
    const options: Record<string, unknown> = {};
    // 调用方没意见时不下发，而不是凭空塞一个 0.7。
    if (opts.temperature !== undefined && !skip.has("temperature")) options.temperature = opts.temperature;
    if (opts.maxTokens && !skip.has("maxTokens")) options.num_predict = opts.maxTokens;
    // 中性工具选择 → Ollama tool_choice（仅支持 auto/required/none，Specific 回落 required）。
    // 注：Ollama 原生 /api/chat 并无 tool_choice 字段，此处沿用既有放置位置；Auto（无意见）时不下发。
    const tc = skip.has("toolChoice") ? undefined : ollamaToolChoice(opts.toolChoice);
    if (tc) options.tool_choice = tc;
    return {
      model: request.model,
      messages: this.buildMessages(request),
      stream,
      options,
      ...(!skip.has("reasoningEffort") && opts.reasoningEffort
        ? { think: opts.reasoningEffort === "off" ? false : opts.reasoningEffort }
        : {}),
      ...(request.tools && request.tools.length > 0 ? { tools: toOllamaTools(request.tools) } : {}),
    };
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const url = `${this.getBaseUrl()}/api/chat`;
    const headers = this.getHeaders();
    const data = await sendWithParamCompat({
      modelId: request.model,
      declared: resolveRequestOptions(request).unsupportedParams,
      buildBody: (skip) => this.buildBody(request, false, skip),
      send: async (body) => {
        const response = await postJsonWithRetry(url, body, headers, request.signal, { retryable: false, timeoutMs: request.timeoutMs });
        return (await response.json()) as any;
      },
    });

    return {
      content: data.message?.content || "",
      model: data.model || request.model,
      usage: Number.isSafeInteger(Number(data.prompt_eval_count))
        && Number.isSafeInteger(Number(data.eval_count))
        ? {
            promptTokens: Number(data.prompt_eval_count),
            completionTokens: Number(data.eval_count),
            totalTokens: Number(data.prompt_eval_count) + Number(data.eval_count),
          }
        : undefined,
      toolCalls: parseOllamaToolCalls(data),
    };
  }

  async chatStream(request: ChatRequest, onChunk: (chunk: StreamChunk) => void): Promise<ChatResponse> {
    const url = `${this.getBaseUrl()}/api/chat`;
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
    let model = request.model;
    let pendingToolCalls: ChatToolCall[] | undefined;
    let usage: ChatResponse["usage"];

    for await (const value of iterateStream(reader, { signal: request.signal })) {
      const chunk = decoder.decode(value, { stream: true });
      const lines = chunk.split("\n").filter((l) => l.trim());

      for (const line of lines) {
        try {
          const parsed = JSON.parse(line);
          if (parsed.message?.content) {
            fullContent += parsed.message.content;
            model = parsed.model || model;
            onChunk({ content: parsed.message.content, done: false, model });
          }
          // Ollama 原生流式的 tool_calls 以完整形式出现在 message 上
          if (parsed.message?.tool_calls?.length) {
            pendingToolCalls = parseOllamaToolCalls(parsed);
          }
          const promptTokens = Number(parsed.prompt_eval_count);
          const completionTokens = Number(parsed.eval_count);
          if (Number.isSafeInteger(promptTokens) && Number.isSafeInteger(completionTokens)) {
            usage = {
              promptTokens,
              completionTokens,
              totalTokens: promptTokens + completionTokens,
            };
          }
          if (parsed.done) {
            onChunk({ content: "", done: true, model });
          }
        } catch {
          // 跳过
        }
      }
    }

    return { content: fullContent, model, usage, toolCalls: pendingToolCalls };
  }

  async validate(): Promise<boolean> {
    try {
      const response = await fetch(`${this.getBaseUrl()}/api/tags`, { signal: AbortSignal.timeout(10_000) });
      return response.ok;
    } catch {
      return false;
    }
  }

  async discoverModels(): Promise<DiscoveredModel[]> {
    const response = await fetchWithTimeout(`${this.getBaseUrl()}/api/tags`, {
      headers: this.getHeaders(),
    }, undefined, 10_000);
    if (!response.ok) {
      throw new Error(`模型发现失败：HTTP ${response.status}`);
    }
    const data = await response.json() as { models?: Array<{ name?: string; model?: string }> };
    return (data.models ?? [])
      .map((model) => model.name?.trim() || model.model?.trim() || "")
      .filter(Boolean)
      .map((id) => ({ id, name: id }))
      .sort((left, right) => left.id.localeCompare(right.id));
  }
}
