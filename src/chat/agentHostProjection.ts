import {
  addAgentUsage,
  emptyAgentUsage,
  reasoningBlocks,
  textBlocks,
  toolCallBlocks,
  type AgentEvent,
  type AgentMessage,
} from "../agent-core";
import type {
  AgentHostTurnMetadata,
  ChatStep,
  ChatToolCallResult,
  Message,
} from "../adapters/types";

export interface RecoveredAgentHostTurn {
  agentHost: AgentHostTurnMetadata;
  message: Message;
}

export type AgentHostTurnOutlineEntry = {
  turn: number;
  seq: number;
  prompt: string;
  response: string;
};

interface PendingTurn {
  turn: number;
  model: string;
  finalAssistant?: AgentMessage;
  interruptedAssistant?: AgentMessage;
  reasoning: string;
  calls: Map<string, { name: string; arguments: string }>;
  toolResults: ChatToolCallResult[];
  steps: ChatStep[];
  compactionTraces: import("./compactionTrace").CompactionTrace[];
  usage: ReturnType<typeof emptyAgentUsage>;
  sawUsage: boolean;
  catalogSkills: import("../adapters/types").SkillUsageRecord[];
  policyStopSummary?: boolean;
  completedSeq: number;
  reason?: Extract<AgentEvent, { type: "turn/completed" }>["payload"]["reason"];
}

type ModelRetryStep = Extract<ChatStep, { type: "model_retry" }>;

export function projectModelRetry(event: Extract<AgentEvent, { type: "model/retry" }>): ModelRetryStep {
  const { turn, step, ...retry } = event.payload;
  return { type: "model_retry", id: `${event.sessionId}:${turn}:${step}:${retry.attempt}`, ...retry };
}

export function upsertModelRetryStep(steps: ChatStep[], retry: ModelRetryStep): ChatStep[] {
  const index = steps.findIndex((step) => step.type === "model_retry" && step.id === retry.id);
  if (index < 0) return [...steps, retry];
  const current = steps[index] as ModelRetryStep;
  if (current.phase === retry.phase && current.reason === retry.reason && current.delayMs === retry.delayMs) return steps;
  const next = steps.slice();
  next[index] = retry;
  return next;
}

function mergeModelRetrySteps(message: Message, projected: Message): ChatStep[] | undefined {
  let steps = message.steps;
  for (const step of projected.steps ?? []) {
    if (step.type === "model_retry") steps = upsertModelRetryStep(steps ?? [], step);
  }
  return steps;
}

function toolCallKey(step: number, callId: string): string {
  return `${step}:${callId}`;
}

function hasVisibleMessage(message: Message): boolean {
  return Boolean(
    message.content.trim()
      || message.reasoning?.trim()
      || message.steps?.length
      || message.agentHost?.interrupted,
  );
}

function stripTrailingPlaceholder(messages: Message[]): Message[] {
  const last = messages[messages.length - 1];
  if (last?.role === "project" && !hasVisibleMessage(last)) {
    return messages.slice(0, -1);
  }
  return messages;
}

function createRecoveredMessage(
  turn: PendingTurn,
  orphaned: boolean,
  agentHost: AgentHostTurnMetadata,
): Message {
  const visibleAssistant = turn.interruptedAssistant ?? turn.finalAssistant;
  const content = visibleAssistant ? textBlocks(visibleAssistant) : "";
  const reasoning = (
    visibleAssistant ? reasoningBlocks(visibleAssistant) : ""
  ) || turn.reasoning;
  const toolRounds = new Set(turn.toolResults.map((item) => item.round ?? 0)).size;
  const hasUsage = turn.sawUsage && turn.usage.totalTokens > 0;
  const interrupted = orphaned || turn.reason?.kind === "aborted";
  const failed = turn.reason?.kind === "failed";
  const fallback = interrupted
    ? orphaned ? "上一轮回复在应用退出前中断，未生成可恢复内容。" : ""
    : failed
      ? `上一轮回复失败：${
          turn.reason?.kind === "failed" ? turn.reason.message : "未知错误"
        }`
      : "";
  const skillUsage = turn.toolResults
    .map((result) => result.skillUsage)
    .filter((record): record is NonNullable<typeof record> => Boolean(record));
  const mergedSkillUsage = new Map<string, import("../adapters/types").SkillUsageRecord>();
  for (const record of [...turn.catalogSkills, ...skillUsage]) {
    mergedSkillUsage.set(
      `${record.state}:${record.skillId}:${record.contentHash}:${record.failureReason ?? ""}`,
      record,
    );
  }
  const projectedSkillUsage = [...mergedSkillUsage.values()];
  const compactionTraces = turn.compactionTraces.slice(-20);

  return {
    role: "project",
    content: content || (failed || (!turn.steps.length && !reasoning) ? fallback : ""),
    ...(reasoning ? { reasoning } : {}),
    ...(turn.toolResults.length ? { toolCallResults: turn.toolResults } : {}),
    ...(turn.steps.length ? { steps: turn.steps } : {}),
    ...(projectedSkillUsage.length ? { skillUsage: projectedSkillUsage } : {}),
    ...(compactionTraces.length ? { compactionTraces } : {}),
    ...((hasUsage || turn.toolResults.length > 0)
      ? {
          turnUsage: {
            inputTokens: turn.usage.promptTokens,
            outputTokens: turn.usage.completionTokens,
            totalTokens: turn.usage.totalTokens,
            model: turn.model,
            toolRounds,
            ...(turn.usage.cachedPromptTokens > 0
              ? { cachedPromptTokens: turn.usage.cachedPromptTokens }
              : {}),
            estimated: !turn.sawUsage,
          },
        }
      : {}),
    agentHost,
  };
}

/**
 * Reconstructs user-visible turns from durable Host events.
 *
 * `session/created.history` is intentionally ignored: those messages already
 * exist in Omni and are only an import baseline for the Host.
 */
export function projectAgentHostTurns(
  events: readonly AgentEvent[],
  sessionId: string,
): RecoveredAgentHostTurn[] {
  const turns = new Map<number, PendingTurn>();
  const started = new Set<number>();
  const pendingPrecheckTraces: { seq: number; trace: import("./compactionTrace").CompactionTrace }[] = [];

  const ensureTurn = (turnNumber: number): PendingTurn => {
    const existing = turns.get(turnNumber);
    if (existing) return existing;
    const created: PendingTurn = {
      turn: turnNumber,
      model: "agent-host",
      reasoning: "",
      calls: new Map(),
      toolResults: [],
      steps: [],
      compactionTraces: [],
      usage: emptyAgentUsage(),
      sawUsage: false,
      catalogSkills: [],
      completedSeq: 0,
    };
    turns.set(turnNumber, created);
    return created;
  };

  for (const event of [...events].sort((left, right) => left.seq - right.seq)) {
    switch (event.type) {
      case "turn/started": {
        started.add(event.payload.turn);
        const turn = ensureTurn(event.payload.turn);
        for (const pending of pendingPrecheckTraces) {
          if (pending.seq < event.seq) {
            turn.compactionTraces.push(pending.trace);
          }
        }
        for (let index = pendingPrecheckTraces.length - 1; index >= 0; index -= 1) {
          if (pendingPrecheckTraces[index].seq < event.seq) pendingPrecheckTraces.splice(index, 1);
        }
        turn.completedSeq = Math.max(turn.completedSeq, event.seq);
        break;
      }
      case "request/header": {
        const turn = ensureTurn(event.payload.turn);
        turn.model = event.payload.config.model;
        turn.catalogSkills.push(...event.payload.catalogSkills ?? []);
        turn.completedSeq = Math.max(turn.completedSeq, event.seq);
        break;
      }
      case "model/retry": {
        const turn = ensureTurn(event.payload.turn);
        turn.steps = upsertModelRetryStep(turn.steps, projectModelRetry(event));
        turn.completedSeq = Math.max(turn.completedSeq, event.seq);
        break;
      }
      case "assistant/message": {
        const turn = ensureTurn(event.payload.turn);
        turn.finalAssistant = event.payload.message;
        turn.interruptedAssistant = undefined;
        for (const call of toolCallBlocks(event.payload.message)) {
          turn.calls.set(toolCallKey(event.payload.step, call.id), {
            name: call.name,
            arguments: call.arguments,
          });
        }
        turn.reasoning += reasoningBlocks(event.payload.message);
        addAgentUsage(turn.usage, event.payload.usage);
        if (event.payload.usage) turn.sawUsage = true;
        turn.completedSeq = Math.max(turn.completedSeq, event.seq);
        break;
      }
      case "assistant/attempt": {
        const turn = ensureTurn(event.payload.turn);
        if (event.payload.usage) {
          addAgentUsage(turn.usage, event.payload.usage);
          turn.sawUsage = true;
        }
        if (event.payload.interrupted) {
          const content: AgentMessage["content"] = [];
          for (const chunk of event.payload.stream) {
            const type = chunk.type === "text-delta" ? "text" : "reasoning";
            const previous = content[content.length - 1];
            if (previous?.type === type) previous.text += chunk.text;
            else content.push({ type, text: chunk.text });
          }
          turn.interruptedAssistant = {
            id: event.payload.attemptId,
            role: "assistant",
            content,
            createdAt: event.at,
          };
        }
        turn.completedSeq = Math.max(turn.completedSeq, event.seq);
        break;
      }
      case "tool/call": {
        const turn = ensureTurn(event.payload.turn);
        turn.calls.set(toolCallKey(event.payload.step, event.payload.call.id), {
          name: event.payload.call.name,
          arguments: event.payload.call.arguments,
        });
        const existing = turn.steps.find((step): step is Extract<ChatStep, { type: "tool_call" }> =>
          step.type === "tool_call" && step.id === event.payload.call.id);
        if (!existing) {
          turn.steps.push({
            type: "tool_call",
            id: event.payload.call.id,
            name: event.payload.call.name,
            arguments: event.payload.call.arguments,
            result: "",
            status: "running",
          });
        }
        turn.completedSeq = Math.max(turn.completedSeq, event.seq);
        break;
      }
      case "tool/result": {
        const turn = ensureTurn(event.payload.turn);
        const key = toolCallKey(event.payload.step, event.payload.callId);
        const call = turn.calls.get(key);
        turn.calls.delete(key);
        const runningStep = turn.steps.findIndex((step): step is Extract<ChatStep, { type: "tool_call" }> =>
          step.type === "tool_call" && step.id === event.payload.callId);
        const result = textBlocks(event.payload.message);
        if (event.payload.recovery === "policy-stopped") {
          if (runningStep >= 0) turn.steps.splice(runningStep, 1);
          if (!turn.policyStopSummary) {
            turn.policyStopSummary = true;
            turn.steps.push({
              type: "action",
              label: "整理",
              title: "已有信息",
              icon: "ListChecks",
            });
          }
          turn.completedSeq = Math.max(turn.completedSeq, event.seq);
          break;
        }
        turn.toolResults.push({
          id: event.payload.callId,
          name: event.payload.name,
          arguments: call?.arguments ?? "",
          result,
          isError: event.payload.isError,
          ...(event.payload.skillUsage ? { skillUsage: event.payload.skillUsage } : {}),
          ...(event.payload.recovery ? { recovery: event.payload.recovery } : {}),
          round: event.payload.step,
          ...(event.payload.artifacts?.length ? { artifacts: event.payload.artifacts } : {}),
        });
        const step: Extract<ChatStep, { type: "tool_call" }> = {
          type: "tool_call",
          id: event.payload.callId,
          name: event.payload.name,
          arguments: call?.arguments ?? "",
          result,
          ...(event.payload.isError ? { isError: true } : {}),
          ...(event.payload.skillUsage ? { skillUsage: event.payload.skillUsage } : {}),
          ...(event.payload.recovery ? { recovery: event.payload.recovery } : {}),
          ...(event.payload.artifacts?.length ? { artifacts: event.payload.artifacts } : {}),
        };
        if (runningStep >= 0) turn.steps.splice(runningStep, 1, step);
        else turn.steps.push(step);
        turn.completedSeq = Math.max(turn.completedSeq, event.seq);
        break;
      }
      case "turn/completed": {
        const turn = ensureTurn(event.payload.turn);
        turn.reason = event.payload.reason;
        turn.completedSeq = event.seq;
        break;
      }
      case "session/compacted":
        if (event.payload.trace.trigger === "precheck") {
          pendingPrecheckTraces.push({ seq: event.seq, trace: event.payload.trace });
        }
        break;
      default:
        break;
    }
  }

  return [...turns.values()]
    .filter((turn) => started.has(turn.turn))
    .sort((left, right) => left.turn - right.turn)
    .map((turn) => {
      const agentHost = {
        sessionId,
        turn: turn.turn,
        completedSeq: turn.completedSeq,
        ...(turn.reason?.kind === "aborted" ? { interrupted: true as const } : {}),
      };
      return {
        agentHost,
        message: createRecoveredMessage(
          turn,
          turn.reason === undefined,
          agentHost,
        ),
      };
    })
}

function hasProjectedTurn(
  message: Message,
  sessionId: string,
  turn: number,
): boolean {
  return (
    message.agentHost?.sessionId === sessionId
    && message.agentHost.turn === turn
  );
}

function tryMatchExistingTurn(
  messages: Message[],
  projected: RecoveredAgentHostTurn,
): number | undefined {
  const expected = projected.message;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const candidate = messages[index];
    if (candidate.role !== "project" || candidate.agentHost) continue;
    if (candidate.content !== expected.content) continue;
    const candidateTools = candidate.toolCallResults?.map((item) => item.id).join(",") ?? "";
    const expectedTools = expected.toolCallResults?.map((item) => item.id).join(",") ?? "";
    if (candidateTools !== expectedTools) continue;
    return index;
  }
  return undefined;
}

/**
 * Merges projected Host turns into an existing Omni transcript.
 *
 * Existing unmarked replies are adopted before appending, so upgrading from
 * the first Host implementation does not duplicate the previous response.
 */
export function reconcileAgentHostTurns(
  messages: readonly Message[],
  turns: readonly RecoveredAgentHostTurn[],
  sessionId: string,
): { messages: Message[]; recoveredTurns: number } {
  let next = stripTrailingPlaceholder(messages.map((message) => ({ ...message })));
  let recoveredTurns = 0;

  for (const turn of turns) {
    const existing = next.findIndex((message) =>
      hasProjectedTurn(message, sessionId, turn.agentHost.turn)
    );
    if (existing >= 0) {
      const current = next[existing];
      if (turn.agentHost.interrupted && (current.agentHost?.completedSeq ?? 0) < turn.agentHost.completedSeq) {
        next[existing] = { ...current, ...turn.message };
        recoveredTurns += 1;
      } else if ((current.agentHost?.completedSeq ?? 0) <= turn.agentHost.completedSeq) {
        const steps = mergeModelRetrySteps(current, turn.message);
        if (steps !== current.steps) {
          next[existing] = { ...current, steps };
          recoveredTurns += 1;
        }
      }
      continue;
    }

    const matched = tryMatchExistingTurn(next, turn);
    if (matched !== undefined) {
      next[matched] = {
        ...next[matched],
        steps: mergeModelRetrySteps(next[matched], turn.message),
        ...(turn.agentHost.interrupted ? turn.message : { agentHost: turn.agentHost }),
      };
      recoveredTurns += 1;
      continue;
    }

    next = [...next, turn.message];
    recoveredTurns += 1;
  }

  return { messages: next, recoveredTurns };
}

/** Host turn numbers are user-visible; CJK/ASCII should fit one rail line. */
const PROMPT_PREVIEW_LIMIT = 80;
const RESPONSE_PREVIEW_LIMIT = 160;

function boundedPreview(message: AgentMessage, limit: number): string {
  let text = "";
  let truncated = false;
  for (const block of message.content) {
    if (block.type !== "text" || !block.text) continue;
    if (text.length >= limit * 2) {
      truncated = true;
      break;
    }
    const chunk = block.text.length > limit * 2
      ? block.text.slice(0, limit * 2)
      : block.text;
    text += text ? ` ${chunk}` : chunk;
    if (block.text.length > limit * 2) truncated = true;
  }
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length > limit) return `${normalized.slice(0, limit).trimEnd()}…`;
  return truncated ? `${normalized}…` : normalized;
}

/**
 * A compact whole-session outline for navigation. Prompts only include the
 * first message committed by the Host; previews exclude tool results and
 * reasoning. A response appears only after its turn completes, so unfinished
 * turns cannot advertise an answer.
 */
export function projectAgentHostTurnOutline(
  events: readonly AgentEvent[],
): AgentHostTurnOutlineEntry[] {
  const entries = new Map<number, AgentHostTurnOutlineEntry>();
  let draft = "";
  let openTurn: number | null = null;

  for (const event of [...events].sort((left, right) => left.seq - right.seq)) {
    if (event.type === "turn/started") {
      const turn = event.payload.turn;
      if (!entries.has(turn)) {
        entries.set(turn, { turn, seq: event.seq, prompt: "", response: "" });
      }
      openTurn = turn;
      draft = "";
      continue;
    }
    if (openTurn === null) continue;
    const current = entries.get(openTurn);
    if (!current) continue;
    if (event.type === "user/message" && current.prompt === "") {
      const prompt = boundedPreview(event.payload.message, PROMPT_PREVIEW_LIMIT);
      if (prompt) current.prompt = prompt;
      continue;
    }
    if (event.type === "assistant/message") {
      const preview = boundedPreview(event.payload.message, RESPONSE_PREVIEW_LIMIT);
      if (preview) draft = preview;
      continue;
    }
    if (event.type === "turn/completed") {
      if (draft) current.response = draft;
      openTurn = null;
      draft = "";
    }
  }

  return [...entries.values()].sort((left, right) => left.turn - right.turn);
}

/**
 * Rebuilds an interactive transcript prefix through one completed turn.
 * Prompts come from durable `user/message` facts, replies from the existing
 * turn projection. Intended for long sessions whose earlier turns were never
 * loaded into the local Omni store; it is a read-only reconstruction, never a
 * tool replay.
 */
export function projectAgentHostTurnPrefix(
  events: readonly AgentEvent[],
  throughTurn: number,
): Message[] {
  if (![...events].some((event) => event.type === "turn/completed" && event.payload.turn === throughTurn)) {
    throw new Error(`Host 轮次 ${throughTurn} 不存在或尚未结束`);
  }
  const replies = projectAgentHostTurns(events, "host-prefix");
  if (!replies.some((turn) => turn.agentHost.turn === throughTurn)) {
    throw new Error(`Host 轮次 ${throughTurn} 不存在或尚未结束`);
  }
  const promptsByTurn = new Map<number, string>();
  for (const event of [...events].sort((left, right) => left.seq - right.seq)) {
    if (event.type !== "user/message") continue;
    const text = boundedPreview(event.payload.message, Number.MAX_SAFE_INTEGER);
    if (!text) continue;
    promptsByTurn.set(event.payload.turn, text);
  }
  const transcript: Message[] = [];
  for (const turn of replies) {
    if (turn.agentHost.turn > throughTurn) break;
    transcript.push({ role: "user", content: promptsByTurn.get(turn.agentHost.turn) ?? "" });
    transcript.push(turn.message);
  }
  return transcript;
}
