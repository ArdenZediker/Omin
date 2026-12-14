import type { AgentMessage, AgentToolSchema } from "./types";

const CHARS_PER_TOKEN = 4;
const IMAGE_TOKENS = 256;
const TOOL_RESULT_INLINE_LIMIT = 8_192;
const TOOL_RESULT_HEAD = 4_096;
const TOOL_RESULT_TAIL = 1_024;
const CONTEXT_PRESSURE_RATIO = 0.8;
const CONTEXT_OVERFLOW_RATIO = 0.98;
export const COMPACTION_NOTICE_ID = "context-compaction-notice";

const COMPACTION_NOTICE = "Earlier conversation omitted to fit context; rely on retained messages.";

export interface AgentContextPreparation {
  messages: AgentMessage[];
  estimatedTokens: number;
  heuristicTokens: number;
  budgetTokens: number;
  reservedCompletionTokens: number;
  beforeTokens: number;
  prunedResults: number;
  droppedMessages: number;
}

export interface AgentContextUsageAnchor {
  promptTokens: number;
  estimatedTokens: number;
}

function tokenCost(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

function messageTokenCost(message: AgentMessage): number {
  return 4 + message.content.reduce((total, block) => {
    switch (block.type) {
      case "text":
      case "reasoning":
        return total + tokenCost(block.text);
      case "image":
        return total + IMAGE_TOKENS;
      case "tool-call":
        return total + tokenCost(block.call.name) + tokenCost(block.call.arguments) + 4;
    }
  }, 0);
}

function estimateContextTokens(
  messages: readonly AgentMessage[],
  system: string | undefined,
  tools: readonly AgentToolSchema[],
): number {
  const systemTokens = system ? 4 + tokenCost(system) : 0;
  const toolTokens = tools.length > 0 ? 4 + tokenCost(JSON.stringify(tools)) : 0;
  return systemTokens + toolTokens + messages.reduce((total, message) => total + messageTokenCost(message), 0);
}

function clipToolResult(message: AgentMessage): AgentMessage | undefined {
  if (message.role !== "tool") return undefined;
  let changed = false;
  const content = message.content.map((block) => {
    const chars = block.type === "text" ? Array.from(block.text) : [];
    if (block.type !== "text" || chars.length <= TOOL_RESULT_INLINE_LIMIT) return block;
    changed = true;
    const head = chars.slice(0, TOOL_RESULT_HEAD).join("");
    const tail = chars.slice(-TOOL_RESULT_TAIL).join("");
    const omitted = chars.length - TOOL_RESULT_HEAD - TOOL_RESULT_TAIL;
    return {
      type: "text" as const,
      text: `${head}\n\n[tool result clipped: ${omitted} characters omitted]\n\n${tail}`,
    };
  });
  return changed ? { ...message, content } : undefined;
}

/** Applies DSH-style inline tool-result pruning only when the request is near its context limit. */
export function prepareAgentContext(options: {
  messages: AgentMessage[];
  system?: string;
  tools: AgentToolSchema[];
  contextWindow?: number;
  usageAnchor?: AgentContextUsageAnchor;
  mode?: "pressure" | "context-overflow";
  reservedCompletionTokens?: number;
  protectedMessageIds?: readonly string[];
}): AgentContextPreparation {
  const heuristicTokens = estimateContextTokens(options.messages, options.system, options.tools);
  const measuredTokens = (heuristic: number) => {
    const anchor = options.usageAnchor;
    if (!anchor || anchor.promptTokens < anchor.estimatedTokens) return heuristic;
    const deltaTokens = heuristic - anchor.estimatedTokens;
    return Math.max(0, anchor.promptTokens + deltaTokens);
  };
  const beforeTokens = measuredTokens(heuristicTokens);
  const contextWindow = Number.isFinite(options.contextWindow) && (options.contextWindow ?? 0) > 0
    ? options.contextWindow!
    : 128_000;
  const requestedReserve = Number.isFinite(options.reservedCompletionTokens)
    && (options.reservedCompletionTokens ?? 0) > 0
    ? options.reservedCompletionTokens!
    : 0;
  const completionReserveTokens = requestedReserve;
  const normalBudget = Math.max(0, Math.floor(
    (options.mode === "context-overflow"
      ? contextWindow * CONTEXT_OVERFLOW_RATIO
      : contextWindow * CONTEXT_PRESSURE_RATIO)
    - completionReserveTokens,
  ));
  const budgetTokens = options.mode === "context-overflow"
    ? Math.min(normalBudget, Math.floor(beforeTokens * 0.75))
    : normalBudget;
  if (beforeTokens <= budgetTokens) {
    return {
      messages: options.messages,
      estimatedTokens: beforeTokens,
      heuristicTokens,
      budgetTokens,
      reservedCompletionTokens: completionReserveTokens,
      beforeTokens,
      prunedResults: 0,
      droppedMessages: 0,
    };
  }

  let prunedResults = 0;
  const messages = options.messages.map((message) => {
    const clipped = clipToolResult(message);
    if (clipped) prunedResults += 1;
    return clipped ?? message;
  });
  let compactedMessages = messages;
  let droppedMessages = 0;
  const protectedIds = new Set(options.protectedMessageIds);
  const canDropPrefix = (candidate: AgentMessage[], boundary: number): boolean => {
    const prefix = candidate.slice(0, boundary);
    if (prefix.some((message) => protectedIds.has(message.id))) return false;
    const prefixCalls = new Set(prefix.flatMap((message) => message.content.flatMap((block) =>
      block.type === "tool-call" ? [block.call.id] : [])));
    const retained = candidate.slice(boundary);
    const retainedCalls = new Set(retained.flatMap((message) => message.content.flatMap((block) =>
      block.type === "tool-call" ? [block.call.id] : [])));
    return !retained.some((message) => message.role === "tool"
      && typeof message.source?.callId === "string" && prefixCalls.has(message.source.callId))
      && !prefix.some((message) => message.role === "tool"
        && typeof message.source?.callId === "string" && retainedCalls.has(message.source.callId));
  };
  const measuredMessages = (candidate: AgentMessage[]) => {
    const marked = droppedMessages > 0
      ? [{
          id: COMPACTION_NOTICE_ID,
          role: "assistant" as const,
          content: [{ type: "text" as const, text: COMPACTION_NOTICE }],
          createdAt: candidate[0]?.createdAt ?? Date.now(),
        }, ...candidate]
      : candidate;
    return measuredTokens(estimateContextTokens(marked, options.system, options.tools));
  };
  if (measuredMessages(compactedMessages) > budgetTokens) {
    while (measuredMessages(compactedMessages) > budgetTokens) {
      const nextTurnStart = compactedMessages.findIndex((message, index) =>
        index > 0 && message.role === "user" && canDropPrefix(compactedMessages, index));
      if (nextTurnStart < 0) break;
      droppedMessages += nextTurnStart;
      compactedMessages = compactedMessages.slice(nextTurnStart);
    }
  }
  if (droppedMessages > 0) {
    compactedMessages = [{
    id: COMPACTION_NOTICE_ID,
      role: "assistant",
      content: [{ type: "text", text: COMPACTION_NOTICE }],
      createdAt: compactedMessages[0]?.createdAt ?? Date.now(),
    }, ...compactedMessages];
  }
  const finalHeuristicTokens = estimateContextTokens(compactedMessages, options.system, options.tools);
  return {
    messages: compactedMessages,
    estimatedTokens: measuredTokens(finalHeuristicTokens),
    heuristicTokens: finalHeuristicTokens,
    budgetTokens,
    reservedCompletionTokens: completionReserveTokens,
    beforeTokens,
    prunedResults,
    droppedMessages,
  };
}
