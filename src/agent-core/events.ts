import type {
  AgentMessage,
  AgentModelConfig,
  AgentPrompt,
  AgentRunIdentity,
  AgentSessionId,
  AgentTokenUsage,
  AgentToolCall,
  AgentToolSchema,
} from "./types";

export type AgentTurnEndReason =
  | { kind: "completed" }
  | { kind: "max-tokens" }
  | { kind: "aborted"; message?: string }
  | { kind: "failed"; code: string; message: string };

export type AgentStepEndReason =
  | { kind: "completed" }
  | { kind: "tools"; count: number }
  | { kind: "max-tokens" }
  | { kind: "aborted"; message?: string }
  | { kind: "failed"; code: string; message: string };

export type AgentStreamChunk =
  | { type: "reasoning-delta"; text: string }
  | { type: "text-delta"; text: string };

interface AgentEventBase<TType extends string, TPayload> {
  seq: number;
  sessionId: AgentSessionId;
  type: TType;
  at: number;
  payload: TPayload;
  /** False only for process-local notifications that never enter the event store. */
  durable?: false;
}

export type AgentEvent =
  | AgentEventBase<"session/created", {
      cwd: string;
      title?: string;
      /** Omni project identity associated with this session; label projection only. */
      project?: { id: string; title?: string };
      /** Existing conversation imported from the Omni store when the Host session was created. */
      history?: AgentMessage[];
      /** Whether the Host asks its client for a fresh runtime context per step. */
      contextRefresh?: boolean;
      /** Durable prefix source when this session was forked. */
      fork?: {
        sessionId: AgentSessionId;
        /** Inclusive sequence copied from the source log. */
        throughSeq: number;
        /** Highest completed turn represented by throughSeq. */
        turn: number;
      };
    }>
  | AgentEventBase<"session/tools-configured", {
      tools: AgentToolSchema[];
    }>
  | AgentEventBase<"session/tools-rehydrated", {
      runId: string;
      promptId: string;
      source: "session/tools-configured";
      toolSchemaFingerprint: string;
      toolCount: number;
    }>
  | AgentEventBase<"session/compacted", {
      trace: import("../chat/compactionTrace").CompactionTrace;
      /** Request-message count supplied by the UI before the turn started. */
      beforeMessageCount: number;
      /** Request-message count after pressure compaction. */
      afterMessageCount: number;
      /** Rewritten model-visible history; absent on legacy trace-only receipts. */
      messages?: AgentMessage[];
    }>
  | AgentEventBase<"agent/pre-step", {
      requestId: string;
      turn: number;
      step: number;
      messages: AgentMessage[];
      config: AgentModelConfig;
    }>
  | AgentEventBase<"session/context", {
      requestId?: string;
      turn: number;
      step: number;
      system?: string;
      sections?: import("./types").AgentContextSection[];
      replacesSeq?: number;
      changes?: { added: string[]; updated: string[]; removed: string[] };
      catalogSkills?: import("../adapters/types").SkillUsageRecord[];
      error?: string;
    }>
  | AgentEventBase<"session/context-refresh", {
      enabled: boolean;
    }>
  | AgentEventBase<"runtime/context", {
      turn: number;
      step: number;
      message: AgentMessage;
    }>
  | AgentEventBase<"agent/status", {
      status: "idle" | "running";
    }>
  | AgentEventBase<"agent/inbox/spliced", {
      target: "next-turn" | "next-step";
      start: number;
      removedCount?: number;
      /** Prompt identities removed by an explicit cancellation. Older logs omit this receipt. */
      removedPromptIds?: string[];
      inserted: AgentPrompt[];
      outcome?: "claimed" | "cancelled";
      steerTurn?: number;
    }>
  | AgentEventBase<"agent/inbox/cleared", { promptIds?: string[] }>
  | AgentEventBase<"agent/inbox/recovered", {
      /** Reinsert these unadmitted claims in their original order. */
      promptIds: string[];
    }>
  | AgentEventBase<"run/started", AgentRunIdentity & {
      promptId: string;
      turn: number;
    }>
  | AgentEventBase<"run/settled", {
      runId: string;
      promptId: string;
      turn?: number;
      status: "completed" | "failed" | "cancelled" | "outcome_unknown";
      reason: AgentTurnEndReason;
    }>
  | AgentEventBase<"run/recovered", {
      runId: string;
      promptId: string;
      source?: AgentRunIdentity["source"];
      unattended?: boolean;
      attempt: number;
      acceptanceSeq: number;
      provider: string;
      model: string;
      taskFingerprint?: string;
      toolSchemaFingerprint: string;
      systemContextFingerprint: string;
      authorization: "current-executor-policy";
    }>
  | AgentEventBase<"request/header", {
      turn: number;
      config: AgentModelConfig;
      system?: string;
      systemContextFingerprint?: string;
      toolSchemaFingerprint?: string;
      requestFingerprint?: string;
      messageCount?: number;
      context?: {
        estimatedTokens: number;
        heuristicTokens?: number;
        budgetTokens: number;
        mode?: "pressure" | "context-overflow";
        reservedCompletionTokens?: number;
        progress?: boolean;
        prunedToolResults: number;
        droppedMessages?: number;
      };
      /** Content-free catalog-visible skill evidence for this turn. */
      catalogSkills?: import("../adapters/types").SkillUsageRecord[];
      tools: string[];
    }>
  | AgentEventBase<"model/retry", { turn: number; step: number } & import("./model").ModelRetry>
  | AgentEventBase<"turn/started", {
      turn: number;
    }>
  | AgentEventBase<"step/started", {
      turn: number;
      step: number;
    }>
  | AgentEventBase<"user/message", {
      turn: number;
      step: number;
      message: AgentMessage;
    }>
  | AgentEventBase<"assistant/chunk", {
      turn: number;
      step: number;
      chunk: AgentStreamChunk;
    }>
  | AgentEventBase<"assistant/stream", import("./assistant-stream").AgentAssistantStreamFrame>
  | AgentEventBase<"assistant/attempt", {
      turn: number;
      step: number;
      attemptId: string;
      stream: AgentStreamChunk[];
      streamRecords?: import("./assistant-stream").AgentStreamRecord[];
      usage?: AgentTokenUsage;
      error?: { message: string };
      interrupted?: boolean;
    }>
  | AgentEventBase<"assistant/message", {
      turn: number;
      step: number;
      message: AgentMessage;
      attemptId?: string;
      streamRecords?: import("./assistant-stream").AgentStreamRecord[];
      usage?: AgentTokenUsage;
      interrupted?: boolean;
    }>
  | AgentEventBase<"tool/call", {
      turn: number;
      step: number;
      call: AgentToolCall;
    }>
  | AgentEventBase<"tool/result", {
      turn: number;
      step: number;
      message: AgentMessage;
      callId: string;
      name: string;
      isError: boolean;
      skillUsage?: {
        skillId: string;
        state: "catalog-visible" | "loaded-by-model" | "explicit-user-invoked" | "load-failed";
        version?: string;
        contentHash: string;
        failureReason?: string;
      };
      /** Durable, content-free references to artifacts persisted by the client tool. */
      artifacts?: import("../chat/artifacts").Artifact[];
      recovery?: "unknown-outcome" | "not-dispatched" | "policy-stopped";
    }>
  | AgentEventBase<"step/completed", {
      turn: number;
      step: number;
      reason: AgentStepEndReason;
    }>
  | AgentEventBase<"turn/completed", {
      turn: number;
      reason: AgentTurnEndReason;
    }>;

export type AgentEventType = AgentEvent["type"];

export type AgentEventOf<TType extends AgentEventType> = Extract<AgentEvent, { type: TType }>;

export type AgentEventDraft<TType extends AgentEventType> = Omit<
  AgentEventOf<TType>,
  "seq" | "sessionId" | "at"
> & {
  at?: number;
};
