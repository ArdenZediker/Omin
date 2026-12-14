import type {
  AgentMessage,
  AgentModelConfig,
  AgentTokenUsage,
  AgentToolCall,
  AgentToolSchema,
} from "./types";

export type ModelFinishReason =
  | { kind: "stop" }
  | { kind: "tool-calls"; calls: AgentToolCall[] }
  | { kind: "max-tokens" };

export type ModelRetryReason =
  | "first-byte-timeout" | "rate-limited" | "server-error"
  | "request-timeout" | "conflict" | "network-error"
  | "empty-response" | "invalid-tool-arguments" | "transport-error";

export interface ModelRetry {
  attempt: number;
  delayMs: number;
  reason: ModelRetryReason;
  phase: "scheduled" | "started" | "completed" | "failed" | "interrupted";
}

export type ModelStreamEvent =
  | { type: "reasoning-delta"; text: string }
  | { type: "text-delta"; text: string }
  | { type: "usage"; usage: AgentTokenUsage }
  | ({ type: "retry" } & ModelRetry)
  | { type: "finish"; reason: ModelFinishReason };

export interface ModelRequest {
  sessionId: string;
  turn: number;
  step: number;
  messages: AgentMessage[];
  system?: string;
  tools: AgentToolSchema[];
  config: AgentModelConfig;
  signal: AbortSignal;
}

export interface ModelProvider {
  prepareCall?(config: AgentModelConfig, signal: AbortSignal): Promise<PreparedModelCall>;
  stream(request: ModelRequest): AsyncIterable<ModelStreamEvent>;
}

export interface PreparedModelCall {
  stream(request: ModelRequest): AsyncIterable<ModelStreamEvent>;
}
