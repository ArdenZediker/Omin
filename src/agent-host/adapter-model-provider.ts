import type {
  AgentMessage,
  AgentTokenUsage,
  AgentToolCall,
  ModelProvider,
  ModelRequest,
  ModelStreamEvent,
} from "../agent-core";
import {
  reasoningBlocks,
  textBlocks,
  toolCallBlocks,
} from "../agent-core";
import { ClaudeAdapter } from "../adapters/claude";
import { DeepSeekAdapter } from "../adapters/deepseek";
import { GeminiAdapter } from "../adapters/gemini";
import { OllamaAdapter } from "../adapters/ollama";
import { OpenAIAdapter } from "../adapters/openai";
import {
  ReasoningEffort,
  type ChatRequest,
  type Message,
  type ModelAdapter,
  type ModelProtocol,
  type ProviderConfig,
  type ResolvedRetryPolicy,
  type StreamChunk,
} from "../adapters/types";
import { resolveRetryPolicy, retryDelayMs } from "../adapters/chatOptions";
import { reasoningWireValue, validateReasoningEfforts } from "../adapters/reasoningEfforts";
import {
  classifyModelRetry,
  HttpResponseError,
  retryErrorCode,
  waitForRetry,
} from "../adapters/http";
import type {
  AgentProviderRegistry,
  AgentProviderSettings,
  AgentProviderStatus,
} from "./provider-settings";

export type ProviderAdapterFactory = (
  provider: string,
  protocol: ModelProtocol,
  config: ProviderConfig,
) => ModelAdapter;

function defaultAdapterFactory(
  provider: string,
  protocol: ModelProtocol,
  config: ProviderConfig,
): ModelAdapter {
  if (provider === "deepseek" && protocol === "openai") {
    return new DeepSeekAdapter(config);
  }
  switch (protocol) {
    case "openai":
      return new OpenAIAdapter(config);
    case "claude":
      return new ClaudeAdapter(config);
    case "gemini":
      return new GeminiAdapter(config);
    case "ollama":
      return new OllamaAdapter(config);
  }
}

const DEFAULT_PROTOCOL: ModelProtocol = "openai";

function resolveProtocol(settings: AgentProviderSettings): ModelProtocol {
  if (settings.protocol) return settings.protocol;
  if (settings.provider === "claude" || settings.provider === "gemini" || settings.provider === "ollama") {
    return settings.provider;
  }
  return DEFAULT_PROTOCOL;
}

function createRetryBudget(policy: ResolvedRetryPolicy): { claim(): number | undefined; limit: number } {
  let used = 0;
  return {
    claim: () => (policy.mode === "always" || used < policy.maxRetries ? ++used : undefined),
    limit: policy.mode === "always" ? Number.POSITIVE_INFINITY : policy.maxRetries,
  };
}

function toChatMessage(message: AgentMessage): Message {
  const content = textBlocks(message);
  const images = message.content
    .filter((block): block is Extract<typeof block, { type: "image" }> => block.type === "image")
    .map((block) => block.image);
  if (message.role === "assistant") {
    const calls = toolCallBlocks(message);
    return {
      role: "assistant",
      content,
      reasoning: reasoningBlocks(message) || undefined,
      ...(images.length > 0 ? { images } : {}),
      ...(calls.length > 0
        ? {
            toolCalls: calls.map((call) => ({
              id: call.id,
              name: call.name,
              arguments: call.arguments,
            })),
          }
        : {}),
    };
  }
  if (message.role === "tool") {
    return {
      role: "tool",
      content,
      ...(typeof message.source?.callId === "string"
        ? { toolCallId: message.source.callId }
        : {}),
      ...(typeof message.source?.name === "string"
        ? { toolCallName: message.source.name }
        : {}),
    };
  }
  return {
    role: "user",
    content,
    ...(images.length > 0 ? { images } : {}),
  };
}

function toChatRequest(request: ModelRequest, retryBudget: { claim(): number | undefined }): ChatRequest {
  const messages: Message[] = [
    ...(request.system ? [{ role: "system" as const, content: request.system }] : []),
    ...request.messages.map(toChatMessage),
  ];
  const reasoningEffort = (() => {
    switch (request.config.reasoningEffort) {
      case "off":
        return ReasoningEffort.Off;
      case "minimal":
        return ReasoningEffort.Minimal;
      case "low":
        return ReasoningEffort.Low;
      case "medium":
        return ReasoningEffort.Medium;
      case "high":
        return ReasoningEffort.High;
      case "xhigh":
        return ReasoningEffort.XHigh;
      case "max":
        return ReasoningEffort.Max;
      default:
        return undefined;
    }
  })();
  return {
    messages,
    model: request.config.model,
    signal: request.signal,
    retryBudget,
    tools: request.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    })),
    options: {
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(request.config.reasoningEffortMap ? { reasoningEffortMap: request.config.reasoningEffortMap } : {}),
      ...(request.config.maxTokens === undefined
        ? {}
        : { maxTokens: request.config.maxTokens }),
      ...(request.config.temperature === undefined
        ? {}
        : { temperature: request.config.temperature }),
    ...(request.config.unsupportedParams?.length
      ? { unsupportedParams: request.config.unsupportedParams }
      : {}),
    },
  };
}

function toUsage(usage: {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedPromptTokens?: number;
} | undefined): AgentTokenUsage | undefined {
  if (!usage) return undefined;
  return {
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    totalTokens: usage.totalTokens,
    ...(usage.cachedPromptTokens === undefined
      ? {}
      : { cachedPromptTokens: usage.cachedPromptTokens }),
  };
}

type QueueItem =
  | { kind: "event"; event: ModelStreamEvent }
  | { kind: "end" };

/**
 * Adapts Omni's wire-level model adapters to the Agent Core model contract.
 *
 * Provider credentials stay in Host memory. Only the provider name and model
 * configuration are persisted in the session event log.
 */
export class AdapterModelProvider implements ModelProvider, AgentProviderRegistry {
  private readonly adapters = new Map<string, {
    adapter: ModelAdapter;
    protocol: ModelProtocol;
    baseUrl?: string;
    hasApiKey: boolean;
    retryPolicy: ResolvedRetryPolicy;
  }>();

  constructor(
    private readonly adapterFactory: ProviderAdapterFactory = defaultAdapterFactory,
  ) {}

  configureProvider(settings: AgentProviderSettings): AgentProviderStatus {
    const provider = settings.provider.trim();
    if (!provider) throw new Error("provider name must not be empty");
    const protocol = resolveProtocol(settings);
    const retryPolicy = resolveRetryPolicy(settings.retryPolicy);
    const config: ProviderConfig = {
      apiKey: settings.apiKey,
      ...(settings.baseUrl ? { baseUrl: settings.baseUrl } : {}),
      ...(settings.customHeaders
        ? { customHeaders: settings.customHeaders }
        : {}),
      retryPolicy: settings.retryPolicy,
      protocol,
    };
    const adapter = this.adapterFactory(provider, protocol, config);
    this.adapters.set(provider, {
      adapter,
      protocol,
      ...(settings.baseUrl ? { baseUrl: settings.baseUrl } : {}),
      hasApiKey: settings.apiKey.length > 0,
      retryPolicy,
    });
    return this.status(provider);
  }

  removeProvider(provider: string): boolean {
    return this.adapters.delete(provider);
  }

  listProviders(): AgentProviderStatus[] {
    return [...this.adapters.keys()]
      .sort((left, right) => left.localeCompare(right))
      .map((provider) => this.status(provider));
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const prepared = await this.prepareCall(request.config, request.signal);
    yield* prepared.stream(request);
  }

  async prepareCall(config: ModelRequest["config"], signal: AbortSignal): Promise<import("../agent-core").PreparedModelCall> {
    signal.throwIfAborted();
    const registration = this.adapters.get(config.provider);
    if (!registration) {
      throw new Error(
        `model provider "${config.provider}" is not configured`,
      );
    }
    const reasoningError = validateReasoningEfforts(config.reasoningEffortMap, registration.protocol, config.provider);
    if (reasoningError) throw new Error(reasoningError);
    if (config.reasoningEfforts && config.reasoningEffort && !config.reasoningEfforts.includes(config.reasoningEffort)) {
      throw new Error(`模型不支持推理档位 ${config.reasoningEffort}。`);
    }
    reasoningWireValue(config.reasoningEffort as ReasoningEffort | undefined, config.reasoningEffortMap);
    const selection = structuredClone(config);
    return {
      stream: (request) => {
        if (JSON.stringify(request.config) !== JSON.stringify(selection)) {
          throw new Error("Prepared model configuration changed before dispatch");
        }
        return this.streamPrepared(request, registration.adapter, registration.retryPolicy);
      },
    };
  }

  private async *streamPrepared(request: ModelRequest, adapter: ModelAdapter, policy: ResolvedRetryPolicy): AsyncIterable<ModelStreamEvent> {
    const retryBudget = createRetryBudget(policy);
    const runAttempt = async function* (): AsyncGenerator<ModelStreamEvent> {
      const queue: QueueItem[] = [];
      let wake: (() => void) | undefined;
      let failure: unknown;
      let emittedOutput = false;
      const notify = () => {
        const resolve = wake;
        wake = undefined;
        resolve?.();
      };
      const emit = (event: ModelStreamEvent) => {
        queue.push({ kind: "event", event });
        notify();
      };
      const completion = adapter.chatStream(
        toChatRequest(request, retryBudget),
        (chunk: StreamChunk) => {
          if (chunk.reasoning) {
            emittedOutput = true;
            emit({ type: "reasoning-delta", text: chunk.reasoning });
          }
          if (chunk.content) {
            emittedOutput = true;
            emit({ type: "text-delta", text: chunk.content });
          }
        },
      ).then((response) => {
        const calls: AgentToolCall[] = (response.toolCalls ?? []).map((call) => ({
          id: call.id || crypto.randomUUID(),
          name: call.name,
          arguments: call.arguments,
        }));
        if (!emittedOutput && !response.content.trim() && !response.reasoning?.trim() && calls.length === 0) {
          throw new Error("empty response from model provider");
        }
        for (const call of calls) {
          try {
            JSON.parse(call.arguments || "{}");
          } catch {
            throw new Error(`invalid tool arguments returned for ${call.name}`);
          }
        }
        const usage = toUsage(response.usage);
        if (usage) emit({ type: "usage", usage });
        emit({
          type: "finish",
          reason: calls.length > 0 ? { kind: "tool-calls", calls } : { kind: "stop" },
        });
      }).catch((error: unknown) => {
        failure = error;
      }).finally(() => {
        queue.push({ kind: "end" });
        notify();
      });

      try {
        for (;;) {
          if (queue.length === 0) {
            await new Promise<void>((resolve) => { wake = resolve; });
          }
          const item = queue.shift();
          if (!item) continue;
          if (item.kind === "end") break;
          yield item.event;
        }
        await completion;
        if (failure) throw failure;
      } finally {
        if (request.signal.aborted) void completion.catch(() => undefined);
      }
    };

    let retrying: Extract<ModelStreamEvent, { type: "retry" }> | undefined;
    if (policy.mode === "always") {
      request.signal.throwIfAborted();
    }
    for (;;) {
      let outputStarted = false;
      try {
        request.signal.throwIfAborted();
        for await (const event of runAttempt()) {
          if (event.type === "text-delta" || event.type === "reasoning-delta") outputStarted = true;
          if (event.type === "finish" && retrying) {
            yield { ...retrying, phase: "completed" };
            retrying = undefined;
          }
          yield event;
        }
        return;
      } catch (error: unknown) {
        const reason = classifyModelRetry(error);
        const retryAfterMs = error instanceof HttpResponseError ? error.retryAfterMs : 0;
        const code = retryErrorCode(error);
        const canRetry = !outputStarted
          && !request.signal.aborted
          && (policy.mode === "always" || (policy.retryableCodes ?? []).includes(code))
          && Number.isFinite(retryDelayMs(policy, 1, retryAfterMs, () => 0.5));

        if (retrying) {
          yield { ...retrying, phase: request.signal.aborted ? "interrupted" : "failed" };
          retrying = undefined;
        }
        if (!canRetry) throw error;

        const attempt = retryBudget.claim();
        if (attempt === undefined) throw error;
        retrying = {
          type: "retry",
          attempt,
          delayMs: retryDelayMs(policy, attempt, retryAfterMs),
          reason: reason ?? "transport-error",
          phase: "scheduled",
        };
        yield retrying;
        try {
          await waitForRetry(retrying.delayMs, request.signal);
        } catch (waitError: unknown) {
          yield { ...retrying, phase: "interrupted" };
          retrying = undefined;
          throw waitError;
        }
        yield { ...retrying, phase: "started" };
      }
    }
  }

  private status(provider: string): AgentProviderStatus {
    const registration = this.adapters.get(provider);
    if (!registration) throw new Error(`provider "${provider}" is not configured`);
    return {
      provider,
      protocol: registration.protocol,
      ...(registration.baseUrl ? { baseUrl: registration.baseUrl } : {}),
      hasApiKey: registration.hasApiKey,
    };
  }
}
