export type AgentSessionId = string;

export interface AgentImage {
  /** Base64 data URL. */
  src: string;
  name?: string;
  offset?: number;
}

export type AgentContentBlock =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "image"; image: AgentImage }
  | { type: "tool-call"; call: AgentToolCall };

export type AgentMessageRole = "user" | "assistant" | "tool";

export interface AgentUserContext {
  hasAttachments?: boolean;
  selectedKnowledgeCollection?: { id: string; name: string };
}

export interface AgentContextSection {
  id: string;
  text: string;
  source?: string;
  placement?: "system" | "runtime";
}

export interface AgentMessage {
  id: string;
  role: AgentMessageRole;
  content: AgentContentBlock[];
  createdAt: number;
  userContext?: AgentUserContext;
  source?: Record<string, unknown>;
}

export interface AgentToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface AgentToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  timeoutMs?: number;
  parallelSafe?: boolean;
}

export interface AgentTokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedPromptTokens?: number;
  reasoningTokens?: number;
}

export interface AgentModelConfig {
  provider: string;
  model: string;
  /** Model context window used by Agent Core to budget messages and tool schemas. */
  maxContextWindow?: number;
  reasoningEffort?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  reasoningEffortMap?: import("../adapters/reasoningEfforts").ReasoningEffortMap;
  maxTokens?: number;
  temperature?: number;
  supportsVision?: boolean;
  toolCalling?: boolean;
  reasoningEfforts?: Array<"off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max">;
  unsupportedParams?: import("../adapters/types").UnsupportedParam[];
}

/**
 * User input accepted by the agent inbox.
 *
 * Queue entries stay serializable so the same payload can be persisted,
 * replayed, and transported over Host RPC without leaking in-process promise
 * functions into the event log.
 */
export interface AgentPrompt {
  id: string;
  content: string;
  images?: AgentImage[];
  userContext?: AgentUserContext;
  config: AgentModelConfig;
  system?: string;
  /**
   * Catalog-visible skill evidence frozen with this turn. It records only
   * identity/version/hash metadata and never implies that the body was loaded.
   */
  catalogSkills?: import("../adapters/types").SkillUsageRecord[];
  /** Steering is valid only for this turn, including after recovery. */
  steerTurn?: number;
  /** Tool catalog bound to the accepted run; absent on legacy or steer inputs. */
  toolSchemaFingerprint?: string;
  /** Present on run-start inputs. Older logs and steering input may omit it. */
  run?: AgentRunIdentity;
}

export interface AgentRunIdentity {
  runId: string;
  source: "chat" | "scheduled" | "subagent" | "expert-team";
  parentRunId?: string;
  /** Expert-team identity when the run belongs to an explicitly selected team. */
  expertTeamId?: string;
  expertTeamName?: string;
  /** Exact team-run identity; unavailable in legacy team dispatches. */
  teamRunId?: string;
  deliveryId?: string;
  /** Fingerprint of the scheduled-task definition that authorized this delivery. */
  taskFingerprint?: string;
  /**
   * Explicitly marks inputs that were accepted without a live UI client.
   * These runs must not wait indefinitely for an interactive tool result.
   */
  unattended?: boolean;
}

export interface AgentUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedPromptTokens: number;
  reasoningTokens: number;
  exact: boolean;
}

export function emptyAgentUsage(): AgentUsage {
  return {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cachedPromptTokens: 0,
    reasoningTokens: 0,
    exact: true,
  };
}

export function addAgentUsage(target: AgentUsage, usage: AgentTokenUsage | undefined): void {
  if (!usage) {
    target.exact = false;
    return;
  }
  target.promptTokens += usage.promptTokens;
  target.completionTokens += usage.completionTokens;
  target.totalTokens += usage.totalTokens;
  target.cachedPromptTokens += usage.cachedPromptTokens ?? 0;
  target.reasoningTokens += usage.reasoningTokens ?? 0;
}

export function textBlocks(message: AgentMessage): string {
  return message.content
    .filter((block): block is Extract<AgentContentBlock, { type: "text" }> => block.type === "text")
    .map((block) => block.text)
    .join("");
}

export function reasoningBlocks(message: AgentMessage): string {
  return message.content
    .filter((block): block is Extract<AgentContentBlock, { type: "reasoning" }> => block.type === "reasoning")
    .map((block) => block.text)
    .join("");
}

export function toolCallBlocks(message: AgentMessage): AgentToolCall[] {
  return message.content
    .filter((block): block is Extract<AgentContentBlock, { type: "tool-call" }> => block.type === "tool-call")
    .map((block) => block.call);
}
