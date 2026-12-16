import type {
  AgentContentBlock,
  AgentEvent,
  AgentImage,
  AgentMessage,
  AgentRunIdentity,
  AgentAssistantStreamBaseline,
  AgentUsage,
} from "../agent-core";
import { invoke } from "@tauri-apps/api/core";
import { checkToolDispatch, ToolNotDispatchedError, ToolOutcomeUnknownError } from "../agent-core/tools";
import {
  addAgentUsage,
  emptyAgentUsage,
  reasoningBlocks,
  textBlocks,
  toolCallBlocks,
} from "../agent-core";
import type { AgentRunOutcome } from "../agent-core/run-projection";
import { AgentHostAssistantStream } from "./agentHostAssistantStream";
import type {
  AgentHostTurnMetadata,
  ChatToolCall,
  ChatToolParam,
  Message,
  SkillUsageRecord,
  TokenUsage,
} from "../adapters/types";
import { getModelPricing } from "../adapters/modelCatalog";
import { estimatePromptTokens, estimateTokens } from "../chat/tokenEstimator";
import type {
  ChatExecutionResult,
  ChatStep,
  ChatToolCallResult,
} from "../chat/types";
import type { WorkspaceChangesSummary } from "../chat/fileDiff";
import type { ToolCallOutcome } from "../chat/engine";
import type { CompactionTrace } from "../chat/compactionTrace";
import type { KnowledgeContextResult } from "../chat/knowledgeTypes";
import { findBackgroundDispatchTurn } from "../chat/backgroundRunDetails";
import type { BackgroundSubAgentOutcome } from "../chat/backgroundSubAgent";
import {
  projectModelRetry,
  upsertModelRetryStep,
  projectAgentHostTurns,
  reconcileAgentHostTurns,
  projectAgentHostTurnOutline,
  projectAgentHostTurnPrefix,
  type AgentHostTurnOutlineEntry,
} from "../chat/agentHostProjection";

export type { AgentHostTurnOutlineEntry };
export { createAgentModelConfig };

/** Host 事件中的持久技能证据；轮次号用于跨轮聚合。 */
export type AgentHostSkillUsageEvidence = SkillUsageRecord & { turn?: number };
import { AGENT_HOST_SESSION_MAP_KEY } from "./constants";
import { readSqliteBackedJson, saveSqliteBackedValue } from "./sqliteStorage";
import {
  agentSessionStatus,
  acknowledgeAgentHostClientToolCall,
  cancelAgentSession,
  configureAgentSessionTools,
  configureAgentSessionContextRefresh,
  createAgentModelConfig,
  createAgentSession,
  deleteAgentSession,
  forkAgentSession,
  ensureAgentHost,
  failAgentHostClientToolCall,
  promptAgentSession,
  provideAgentSessionContext,
  readAgentEvents,
  readAgentHostClientToolDeliveries,
  respondAgentHostClientToolCall,
  rehydrateAgentHostProviders,
  resumeQueuedAgentRun,
  requestAgentHost,
  removePendingAgentPrompt,
  startAgentHost,
  steerAgentSession,
  subscribeAgentHostClientToolCalls,
  subscribeAgentHostEvents,
  waitAgentSessionIdle,
} from "./agentHostClient";

export async function inspectAgentHostRun(omniSessionId: string): Promise<{
  hostSessionId: string;
  events: AgentEvent[];
  running: boolean;
  assistantStream: AgentAssistantStreamBaseline;
}> {
  const sessionId = readSessionMap()[omniSessionId]?.hostSessionId;
  if (!sessionId) return { hostSessionId: "", events: [], running: false, assistantStream: { revision: 0 } };
  await rehydrateAgentHostProviders(await startAgentHost());
  const snapshot = await requestAgentHost<{
    events: AgentEvent[];
    running: boolean;
    assistantStream: AgentAssistantStreamBaseline;
  }>("session.inspect", { sessionId });
  return readSessionMap()[omniSessionId]?.hostSessionId === sessionId
    ? { ...snapshot, hostSessionId: sessionId }
    : { hostSessionId: "", events: [], running: false, assistantStream: { revision: 0 } };
}

/**
 * Reads durable skill evidence from the Host transcript for a chat session.
 * Loaded/failed evidence in `tool/result` is authoritative; catalog-visible
 * evidence frozen into `request/header` survives restarts without copying
 * skill bodies. Records are deduplicated by state + skill + content hash and
 * keep the latest turn.
 */
export async function readAgentHostSkillUsage(
  omniSessionId: string,
): Promise<AgentHostSkillUsageEvidence[]> {
  const map = readSessionMap();
  const hostSessionId = map[omniSessionId]?.hostSessionId;
  if (!hostSessionId) return [];

  const events = await readAgentEvents(hostSessionId);
  if (map[omniSessionId]?.hostSessionId !== hostSessionId) return [];

  const byKey = new Map<string, AgentHostSkillUsageEvidence>();
  for (const event of events) {
    const records = event.type === "tool/result"
      ? (event.payload.skillUsage ? [event.payload.skillUsage] : [])
      : event.type === "request/header"
        ? (event.payload.catalogSkills ?? [])
        : [];
    for (const record of records) {
      const key = `${record.state}:${record.skillId}:${record.contentHash}`;
      const existing = byKey.get(key);
      const turn = event.type === "tool/result"
        ? event.payload.turn
        : event.type === "request/header"
          ? event.payload.turn
          : -1;
      if (!existing || turn >= (existing.turn ?? -1)) {
        byKey.set(key, { ...record, turn });
      }
    }
  }
  return [...byKey.values()];
}

/**
 * Read-only turn outline for long-session navigation. It uses Host inspect, so
 * an old or crashed session is summarized from durable events without starting
 * a model turn.
 */
export async function readAgentHostTurnOutline(
  omniSessionId: string,
): Promise<AgentHostTurnOutlineEntry[]> {
  return readAgentHostTurnOutlineWindow(omniSessionId).then((page) => page.turns);
}

/**
 * Read one paged window of turn outline entries. `afterTurnSeq` is the durable
 * seq of the last outline entry already loaded; the next window starts at the
 * following turn boundary. An empty `turns` array with `hasMore:false` means
 * the durable log has no further started turns.
 */
export async function readAgentHostTurnOutlineWindow(
  omniSessionId: string,
  options: { afterTurnSeq?: number; limit?: number } = {},
): Promise<{ hostSessionId: string; turns: AgentHostTurnOutlineEntry[]; hasMore: boolean; lastTurnSeq: number | null }> {
  const sessionId = readSessionMap()[omniSessionId]?.hostSessionId;
  if (!sessionId) return { hostSessionId: "", turns: [], hasMore: false, lastTurnSeq: null };
  await rehydrateAgentHostProviders(await startAgentHost());
  const limit = Math.min(Math.max(1, options.limit ?? 40), 200);
  const afterSeq = options.afterTurnSeq === undefined ? 0 : Math.max(0, options.afterTurnSeq);
  const snapshot = await requestAgentHost<{ events: AgentEvent[]; running: boolean }>(
    "session.inspect",
    { sessionId, afterSeq, limit: limit * 50 },
  );
  if (readSessionMap()[omniSessionId]?.hostSessionId !== sessionId) {
    return { hostSessionId: "", turns: [], hasMore: false, lastTurnSeq: null };
  }
  const starts = snapshot.events.filter((event) => event.type === "turn/started");
  const selectedStarts = starts.slice(0, limit);
  if (selectedStarts.length === 0) {
    return { hostSessionId: sessionId, turns: [], hasMore: false, lastTurnSeq: null };
  }
  const selectedTurns = new Set(selectedStarts.flatMap((event) =>
    event.type === "turn/started" ? [event.payload.turn] : [],
  ));
  const lastSelectedSeq = selectedStarts[selectedStarts.length - 1]!.seq;
  const entries = projectAgentHostTurnOutline(snapshot.events)
    .filter((entry) => selectedTurns.has(entry.turn));
  return {
    hostSessionId: sessionId,
    turns: entries,
    hasMore: starts.length > selectedStarts.length,
    lastTurnSeq: lastSelectedSeq,
  };
}

export async function cancelAgentHostTurn(omniSessionId: string, reason = "cancelled by user"): Promise<boolean> {
  const hostSessionId = readSessionMap()[omniSessionId]?.hostSessionId;
  if (!hostSessionId) return false;
  await cancelAgentSession(hostSessionId, reason);
  return true;
}

export async function getAgentHostTurnStatus(omniSessionId: string): Promise<{ running: boolean } | null> {
  const hostSessionId = readSessionMap()[omniSessionId]?.hostSessionId;
  if (!hostSessionId) return null;
  return agentSessionStatus(hostSessionId);
}

export interface AgentHostForkResult {
  sourceSessionId: string;
  sourceHostSessionId: string;
  forkedSessionId: string;
  forkedHostSessionId: string;
  turn: number;
  throughSeq: number;
}

/**
 * Copies a completed Host turn prefix into a new Omni branch session. The UI
 * continues from durable chat history; historical tools are never replayed and
 * a shared workspace is not rolled back.
 */
export async function forkAgentHostSessionThroughTurn(
  omniSessionId: string,
  turn: number,
  options: { cwd: string; title?: string; forkedOmniSessionId: string },
): Promise<AgentHostForkResult | null> {
  const sourceHostSessionId = readSessionMap()[omniSessionId]?.hostSessionId;
  if (!sourceHostSessionId) return null;
  await rehydrateAgentHostProviders(await startAgentHost());

  let throughSeq: number | null = null;
  let afterSeq = 0;
  while (throughSeq === null) {
    const snapshot = await requestAgentHost<{ events: AgentEvent[]; running: boolean }>(
      "session.inspect",
      { sessionId: sourceHostSessionId, afterSeq, limit: 2000 },
    );
    for (const event of snapshot.events) {
      if (event.type === "turn/completed" && event.payload.turn === turn) {
        throughSeq = event.seq;
        break;
      }
    }
    if (throughSeq !== null) break;
    const lastSeq = snapshot.events.length
      ? snapshot.events[snapshot.events.length - 1].seq
      : afterSeq;
    if (snapshot.events.length < 2000) {
      return null;
    }
    if (lastSeq <= afterSeq) {
      return null;
    }
    afterSeq = lastSeq;
  }

  const forkedHostSessionId = await forkAgentSession(sourceHostSessionId, {
    throughSeq,
    cwd: options.cwd,
    ...(options.title ? { title: options.title } : {}),
  });
  const map = readSessionMap();
  if (map[omniSessionId]?.hostSessionId !== sourceHostSessionId) {
    await deleteAgentSession(forkedHostSessionId);
    throw new Error("source Agent Host session mapping changed while forking");
  }
  map[options.forkedOmniSessionId] = { hostSessionId: forkedHostSessionId };
  writeSessionMap(map);
  return {
    sourceSessionId: omniSessionId,
    sourceHostSessionId,
    forkedSessionId: options.forkedOmniSessionId,
    forkedHostSessionId,
    turn,
    throughSeq,
  };
}

/**
 * Read-only reconstruction of an interactive transcript prefix through a
 * completed turn. Long sessions may not have earlier turns in the local Omni
 * store, so this pages durable events without starting a model turn.
 */
export async function readAgentHostTurnPrefix(
  omniSessionId: string,
  turn: number,
): Promise<Message[]> {
  const hostSessionId = readSessionMap()[omniSessionId]?.hostSessionId;
  if (!hostSessionId) return [];
  await rehydrateAgentHostProviders(await startAgentHost());
  const events: AgentEvent[] = [];
  let afterSeq = 0;
  let completed = false;
  while (!completed) {
    const window = await requestAgentHost<{ events: AgentEvent[] }>(
      "session.events",
      { sessionId: hostSessionId, afterSeq, limit: 2000 },
    );
    if (window.events.length === 0) break;
    events.push(...window.events);
    const lastSeq = window.events[window.events.length - 1]!.seq;
    completed = window.events.length < 2000
      || window.events.some((event) => event.type === "turn/completed" && event.payload.turn === turn);
    if (lastSeq <= afterSeq) break;
    afterSeq = lastSeq;
  }
  return projectAgentHostTurnPrefix(events, turn);
}

export async function readAgentHostTurnOutcome(
  omniSessionId: string,
  expectedInput?: { sessionId: string; promptId: string },
): Promise<BackgroundSubAgentOutcome | null> {
  const hostSessionId = readSessionMap()[omniSessionId]?.hostSessionId;
  if (!hostSessionId) return null;
  if (expectedInput && expectedInput.sessionId !== hostSessionId) {
    return { status: "outcome_unknown", error: "后台任务已不在当前 Host 会话映射中" };
  }
  if (expectedInput) {
    await startAgentHost();
    const { outcome } = await requestAgentHost<{ outcome: AgentRunOutcome | null }>(
      "run.outcome",
      { sessionId: hostSessionId, promptId: expectedInput.promptId },
    );
    if (readSessionMap()[omniSessionId]?.hostSessionId !== hostSessionId) return null;
    if (outcome && outcome.status !== "queued" && outcome.status !== "running") {
      return { status: outcome.status, ...(outcome.report ? { report: outcome.report } : {}), ...(outcome.error ? { error: outcome.error } : {}) };
    }
    if (outcome) return { status: outcome.status };
  }
  await rehydrateAgentHostProviders(await startAgentHost());
  const allEvents = await readAgentEvents(hostSessionId);
  if (readSessionMap()[omniSessionId]?.hostSessionId !== hostSessionId) return null;
  const events = allEvents.filter((event) => event.sessionId === hostSessionId);
  if (expectedInput) {
    const settled = events.find((event) => event.type === "run/settled"
      && event.payload.promptId === expectedInput.promptId);
    if (settled?.type === "run/settled") {
      switch (settled.payload.status) {
        case "completed": {
          const assistant = [...events].reverse().find((event) => event.type === "assistant/message"
            && event.payload.turn === settled.payload.turn);
          const report = assistant?.type === "assistant/message" ? textBlocks(assistant.payload.message).trim() : "";
          return report
            ? { status: "completed", report }
            : { status: "failed", error: "运行已结算，但没有有效报告" };
        }
        case "failed": return { status: "failed", error: settled.payload.reason.kind === "failed" ? settled.payload.reason.message : "运行失败" };
        case "cancelled": return {
          status: "interrupted",
          error: settled.payload.reason.kind === "aborted" ? settled.payload.reason.message ?? "任务已中断" : "任务已中断",
        };
        case "outcome_unknown": return { status: "outcome_unknown", error: "运行已中断，外部操作结果需要核对" };
      }
    }
  }
  const turn = findBackgroundDispatchTurn(events, expectedInput);
  if (turn === undefined) {
    if (!expectedInput && (await agentSessionStatus(hostSessionId)).running) return { status: "running" };
    return { status: "outcome_unknown", error: "没有找到后台任务对应的持久输入" };
  }
  const ending = [...events].reverse().find((event) => event.type === "turn/completed" && event.payload.turn === turn);
  if (!ending || ending.type !== "turn/completed") {
    // Only consult the session-wide status for legacy data without a run receipt.
    if ((await agentSessionStatus(hostSessionId)).running) return { status: "running" };
    return { status: "outcome_unknown", error: "没有持久化的 turn 终态" };
  }
  const assistant = [...events].reverse().find((event) =>
    event.type === "assistant/message" && event.payload.turn === turn,
  );
  const report = assistant?.type === "assistant/message"
    ? textBlocks(assistant.payload.message).trim()
    : "";
  if (ending.payload.reason.kind === "completed" || ending.payload.reason.kind === "max-tokens") {
    return report
      ? { status: "completed", report }
      : { status: "failed", error: "turn 已结束但没有有效报告" };
  }
  if (ending.payload.reason.kind === "aborted") {
    return { status: "interrupted", error: ending.payload.reason.message ?? "任务已中断" };
  }
  return { status: "failed", error: ending.payload.reason.message };
}

export async function readAgentHostRunOutcome(
  omniSessionId: string,
  runId: string,
): Promise<AgentRunOutcome | null> {
  const hostSessionId = readSessionMap()[omniSessionId]?.hostSessionId;
  if (!hostSessionId) return null;
  await startAgentHost();
  const { outcome } = await requestAgentHost<{ outcome: AgentRunOutcome | null }>(
    "run.outcome",
    { sessionId: hostSessionId, runId },
  );
  return readSessionMap()[omniSessionId]?.hostSessionId === hostSessionId ? outcome : null;
}

interface HostSessionRecord {
  hostSessionId: string;
}

type SessionMap = Record<string, HostSessionRecord>;

export interface AgentHostTurnOptions {
  omniSessionId: string | null;
  cwd: string;
  title?: string;
  history: Message[];
  prompt: string;
  images?: AgentImage[];
  userContext?: import("../agent-core").AgentUserContext;
  modelId: string;
  system?: string;
  knowledgeContext?: KnowledgeContextResult | null;
  /** 本轮目录可见技能证据；由 buildAgentHostContext 传入。 */
  skillUsage?: SkillUsageRecord[];
  /** Host 发送前压力压缩的只读轨迹；已压缩历史不持久化。 */
  onCompactionTrace?: (trace: CompactionTrace) => void;
  /** Rebuild project/persona/knowledge/skill context before each Host model step. */
  refreshContext?: (messages: Message[], turn: number, step: number, config: import("../agent-core").AgentModelConfig) => Promise<{
    system?: string;
    sections?: import("../agent-core").AgentContextSection[];
    skillUsage?: SkillUsageRecord[];
  }>;
  tools?: ChatToolParam[];
  executeClientToolCall?: (
    call: ChatToolCall,
    context: { signal: AbortSignal },
  ) => Promise<string | ToolCallOutcome>;
  signal?: AbortSignal;
  runIdentity?: AgentRunIdentity;
  /** Omni project identity persisted on new Host sessions for run-detail labels. */
  project?: { id: string; title?: string };
  /** Complete UI model preferences, so Host requests match the normal chat engine. */
  modelConfig?: import("../agent-core").AgentModelConfig;
  /** Marks scheduled/recovered runs so client tools cannot hang on a missing UI. */
  unattended?: boolean;
  resumeQueuedRun?: { promptId: string; runId: string };
  onChunk?: (chunk: string) => void;
  onReasoning?: (reasoning: string) => void;
  onToolStep?: (step: ChatStep) => void;
  onInterruptedTurn?: (turn: AgentHostTurnMetadata) => void;
  onInterruptedQueue?: (replies: NonNullable<ChatExecutionResult["agentHostTurnReplies"]>) => void;
  /** Projects each completed Host turn before the whole queued run settles. */
  onTurnCompleted?: (replies: NonNullable<ChatExecutionResult["agentHostTurnReplies"]>) => void;
  onPromptAdmitted?: (promptId: string) => void;
  onPromptQueued?: (sessionId: string, promptId: string) => void;
}

export interface AgentHostSteerOptions {
  omniSessionId: string;
  content: string;
  images?: AgentImage[];
  modelId: string;
  modelConfig?: import("../agent-core").AgentModelConfig;
  system?: string;
  skillUsage?: SkillUsageRecord[];
  /** Upper bound for waiting until the current Host turn enters running state. */
  startupTimeoutMs?: number;
  expected?: { sessionId: string; turn: number };
}

const activeHostTurns = new Map<string, NonNullable<AgentHostSteerOptions["expected"]>>();

export function getActiveAgentHostTurn(omniSessionId: string) {
  return activeHostTurns.get(omniSessionId);
}

interface AgentHostComposerInputOptions {
  omniSessionId: string;
  promptId: string;
  content: string;
  images?: AgentImage[];
  userContext?: import("../agent-core").AgentUserContext;
  modelId: string;
  modelConfig?: import("../agent-core").AgentModelConfig;
  expected?: AgentHostSteerOptions["expected"];
}

function readSessionMap(): SessionMap {
  const stored = readSqliteBackedJson<Record<string, unknown>>(
    AGENT_HOST_SESSION_MAP_KEY,
    {},
  );
  const map: SessionMap = {};
  for (const [omniSessionId, value] of Object.entries(stored)) {
    if (typeof value === "string" && value.trim()) {
      map[omniSessionId] = { hostSessionId: value };
      continue;
    }
    if (
      typeof value === "object"
      && value !== null
      && "hostSessionId" in value
      && typeof value.hostSessionId === "string"
      && value.hostSessionId.trim()
    ) {
      map[omniSessionId] = { hostSessionId: value.hostSessionId };
    }
  }
  return map;
}

function writeSessionMap(map: SessionMap): void {
  saveSqliteBackedValue(AGENT_HOST_SESSION_MAP_KEY, JSON.stringify(map));
}

function messageBlocks(message: Message): AgentContentBlock[] {
  const blocks: AgentContentBlock[] = [];
  if (message.reasoning?.trim()) {
    blocks.push({ type: "reasoning", text: message.reasoning });
  }
  if (message.content.trim()) {
    blocks.push({ type: "text", text: message.content });
  }
  for (const image of message.images ?? []) {
    blocks.push({ type: "image", image });
  }
  for (const call of message.toolCalls ?? []) {
    blocks.push({
      type: "tool-call",
      call: {
        id: call.id,
        name: call.name,
        arguments: call.arguments,
      },
    });
  }
  if (blocks.length === 0) {
    blocks.push({ type: "text", text: "" });
  }
  return blocks;
}

/**
 * Converts Omni's persisted chat transcript to the Host's neutral message
 * shape, including image, reasoning and tool-call content blocks.
 */
export function toAgentHostHistory(messages: Message[]): AgentMessage[] {
  const history: AgentMessage[] = [];
  messages.forEach((message, index) => {
    if (message.role === "system") return;
    history.push({
      id: `omni-history-${index}-${message.role}`,
      role: message.role === "project" ? "assistant" : message.role,
      content: messageBlocks(message),
      createdAt: Date.now(),
      ...(message.role === "user" ? { userContext: {
        hasAttachments: Boolean(message.hasAttachments || message.attachments?.length),
        ...(message.selectedKnowledgeCollection ? { selectedKnowledgeCollection: message.selectedKnowledgeCollection } : {}),
      } } : {}),
      ...(message.role === "tool"
        ? {
            source: {
              ...(message.toolCallId ? { callId: message.toolCallId } : {}),
              ...(message.toolCallName ? { name: message.toolCallName } : {}),
            },
          }
        : {}),
    });
  });
  return history;
}

async function hostSessionExists(sessionId: string): Promise<boolean> {
  try {
    await readAgentEvents(sessionId, undefined, 1);
    return true;
  } catch {
    return false;
  }
}

async function getOrCreateHostSession(options: {
  omniSessionId: string | null;
  cwd: string;
  title?: string;
  history: Message[];
  project?: { id: string; title?: string };
}): Promise<string> {
  const map = readSessionMap();
  if (options.omniSessionId) {
    const existing = map[options.omniSessionId]?.hostSessionId;
    if (existing && await hostSessionExists(existing)) {
      return existing;
    }
    if (existing) delete map[options.omniSessionId];
  }

  const hostSessionId = await createAgentSession(
    options.cwd,
    options.title,
    toAgentHostHistory(options.history),
    options.project,
  );
  if (options.omniSessionId) {
    map[options.omniSessionId] = { hostSessionId };
    writeSessionMap(map);
  }
  return hostSessionId;
}

function tokenUsageFromAgentUsage(usage: AgentUsage): TokenUsage {
  return {
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    totalTokens: usage.totalTokens,
    ...(usage.cachedPromptTokens > 0 ? { cachedPromptTokens: usage.cachedPromptTokens } : {}),
  };
}

function estimateCostUsd(modelId: string, usage: TokenUsage): number {
  const pricing = getModelPricing(modelId);
  if (!pricing) return 0;
  return (
    (usage.promptTokens * (pricing.input ?? 0))
    + (usage.completionTokens * (pricing.output ?? 0))
  ) / 1_000_000;
}

function eventMessageText(event: Extract<AgentEvent, { type: "tool/result" }>): string {
  return textBlocks(event.payload.message);
}

function messagesForContextRefresh(snapshot: readonly AgentMessage[]): Message[] {
  return snapshot.map((message) => {
    const content = textBlocks(message);
    const reasoning = reasoningBlocks(message);
    const calls = toolCallBlocks(message);
    return {
      role: message.role,
      content,
      ...(message.userContext ?? {}),
      ...(reasoning ? { reasoning } : {}),
      ...(message.content.some((block) => block.type === "image")
        ? { images: message.content.flatMap((block) => block.type === "image" ? [{ ...block.image }] : []) }
        : {}),
      ...(calls.length ? { toolCalls: calls } : {}),
      ...(typeof message.source?.callId === "string" ? { toolCallId: message.source.callId } : {}),
      ...(typeof message.source?.name === "string" ? { toolCallName: message.source.name } : {}),
    };
  });
}

/**
 * Executes one Host turn and projects its durable events back into the existing
 * Omni chat result contract. The Host remains the owner of turn state and tool
 * scheduling; this function is only an event adapter for the React UI.
 */
async function runAgentHostTurnCore(options: AgentHostTurnOptions): Promise<ChatExecutionResult> {
  if (options.signal?.aborted) {
    throw new DOMException("Request aborted", "AbortError");
  }

  await ensureAgentHost();
  if (options.resumeQueuedRun && (
    options.tools === undefined
    || options.runIdentity?.runId !== options.resumeQueuedRun.runId
  )) {
    throw new Error("resuming a queued run requires its original run identity and restored tool catalog");
  }
  const hostSessionId = await getOrCreateHostSession({
    omniSessionId: options.omniSessionId,
    cwd: options.cwd,
    title: options.title,
    history: options.history,
    project: options.project,
  });
  if (options.tools !== undefined && !options.resumeQueuedRun) {
    await configureAgentSessionTools(hostSessionId, options.tools, options.skillUsage);
  }
  options.signal?.throwIfAborted();

  const startedAt = performance.now();
  const contextProviderId = crypto.randomUUID();
  const omniSessionId = options.omniSessionId;
  const turnEvents: AgentEvent[] = [];
  const usage = emptyAgentUsage();
  let reasoning = "";
  const finalAssistants = new Map<number, AgentMessage>();
  let completedTurn: AgentHostTurnMetadata | undefined;
  let terminalError: unknown;
  let finalizationStarted = false;
  let closed = false;
  let submissionStarted = false;
  let toolSteps: ChatStep[] = [];
  const toolResults: ChatToolCallResult[] = [];
  const toolResultsByTurn = new Map<number, ChatToolCallResult[]>();
  const toolStepsByTurn = new Map<number, ChatStep[]>();
  const policyStopSummaryTurns = new Set<number>();
  const skillUsageMap = new Map<string, SkillUsageRecord>();
  for (const record of options.skillUsage ?? []) {
    skillUsageMap.set(`${record.state}:${record.skillId}:${record.contentHash}`, record);
  }
  const clientToolMetadata = new Map<string, Pick<
    ToolCallOutcome,
    "artifact" | "path" | "fileDiff" | "skillUsage"
  >>();
  const pendingCalls = new Map<string, ChatToolCall>();
  const clientToolControllers = new Map<string, AbortController>();
  const assistantStream = new AgentHostAssistantStream();
  const deliveredEventSeqs = new Set<number>();
  let firstObservedTurn: number | undefined;
  const seenClientCalls = new Set<string>();
  const earlyClientCancels = new Set<string>();
  const toolKey = (turn: number, step: number, callId: string) => `${turn}:${step}:${callId}`;
  let resolveTurn!: (result: ChatExecutionResult) => void;
  let rejectTurn!: (error: unknown) => void;
  let unlisten: (() => void) | undefined;
  let unlistenClientTools: (() => void) | undefined;
  let recoverClientToolDeliveries: (() => void) | undefined;
  let cancelSettleTimer: ReturnType<typeof setTimeout> | undefined;
  let activeTurn: ReturnType<typeof getActiveAgentHostTurn>;
  const resultPromise = new Promise<ChatExecutionResult>((resolve, reject) => {
    resolveTurn = resolve;
    rejectTurn = reject;
  });
  // Abort can settle before the async subscription or prompt call returns.
  void resultPromise.catch(() => undefined);

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (omniSessionId && activeHostTurns.get(omniSessionId) === activeTurn) activeHostTurns.delete(omniSessionId);
    for (const controller of clientToolControllers.values()) controller.abort();
    clientToolControllers.clear();
    unlisten?.();
    unlistenClientTools?.();
    if (cancelSettleTimer !== undefined) clearTimeout(cancelSettleTimer);
    options.signal?.removeEventListener("abort", onAbort);
    void configureAgentSessionContextRefresh(hostSessionId, false, contextProviderId).catch(() => undefined);
  };
  const settleRejected = (error: unknown) => {
    if (closed) return;
    cleanup();
    rejectTurn(error);
  };
  const onAbort = () => {
    terminalError = new DOMException("Request aborted", "AbortError");
    if (!submissionStarted) {
      settleRejected(terminalError);
      return;
    }
    // Keep consuming Host events long enough to persist and project per-call
    // cancellation receipts into the live transcript. The Host turn completion
    // normally settles this request; timeout is only a fallback for a lost Host.
    cancelSettleTimer = setTimeout(() => settleRejected(terminalError), 5_000);
    void cancelAgentSession(hostSessionId, "cancelled by UI").catch(() => {
      settleRejected(terminalError);
    });
    for (const controller of clientToolControllers.values()) controller.abort(terminalError);
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  const finalizeAfterIdle = async () => {
    if (closed || finalizationStarted) return;
    finalizationStarted = true;
    try {
      // Keep explicitly queued follow-up turns attached to this UI request
      // until the Host drains its inbox.
      await waitAgentSessionIdle(hostSessionId);
    } catch (error: unknown) {
      settleRejected(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    if (closed) return;
    const promptIdsByTurn = new Map<number, string[]>();
    for (const event of turnEvents) {
      if (event.type !== "user/message") continue;
      const promptIds = promptIdsByTurn.get(event.payload.turn) ?? [];
      promptIds.push(event.payload.message.id);
      promptIdsByTurn.set(event.payload.turn, promptIds);
    }
    const agentHostTurnReplies = projectAgentHostTurns(turnEvents, hostSessionId)
      .filter(({ agentHost }) => promptIdsByTurn.has(agentHost.turn))
      .map(({ agentHost, message }, index) => {
        const results = toolResultsByTurn.get(agentHost.turn);
        const steps = toolStepsByTurn.get(agentHost.turn);
        const skillUsage = results?.flatMap((result) => result.skillUsage ? [result.skillUsage] : []) ?? [];
        if (index === 0) skillUsage.unshift(...(options.skillUsage ?? []));
        return {
          turn: agentHost.turn,
          promptIds: promptIdsByTurn.get(agentHost.turn) ?? [],
          message: {
            ...message,
            ...(results?.length ? { toolCallResults: results } : {}),
            ...(steps?.length ? { steps } : {}),
            ...(skillUsage.length ? { skillUsage } : {}),
            ...(index === 0 && options.knowledgeContext ? { knowledgeContext: options.knowledgeContext } : {}),
          },
        };
      });

    const hasQueuedReplies = agentHostTurnReplies.length > 1 || agentHostTurnReplies.some((turn) => turn.promptIds.length > 1);
    if (terminalError) {
      if (hasQueuedReplies) options.onInterruptedQueue?.(agentHostTurnReplies);
      settleRejected(terminalError);
      return;
    }

    cleanup();
    const orderedAssistants = [...finalAssistants.entries()]
      .sort(([leftTurn], [rightTurn]) => leftTurn - rightTurn)
      .map(([, message]) => message);
    const content = orderedAssistants
      .map((message) => textBlocks(message))
      .filter(Boolean)
      .join("\n\n");
    const assistantReasoning = orderedAssistants
      .map((message) => reasoningBlocks(message))
      .filter(Boolean)
      .join("\n\n");
    if (!reasoning && assistantReasoning) reasoning = assistantReasoning;
    if (usage.totalTokens === 0) {
      usage.promptTokens = estimatePromptTokens(options.history);
      usage.completionTokens = estimateTokens(content);
      usage.totalTokens = usage.promptTokens + usage.completionTokens;
      usage.exact = false;
    }
    const tokenUsage = tokenUsageFromAgentUsage(usage);
    const toolRounds = new Set(toolResults.map((item) => item.round)).size;
    const elapsed = performance.now() - startedAt;
    resolveTurn({
      content,
      model: options.modelId,
      usage: tokenUsage,
      estimated: !usage.exact,
      costUsd: estimateCostUsd(options.modelId, tokenUsage),
      ...(skillUsageMap.size ? { skillUsage: [...skillUsageMap.values()] } : {}),
      ...(reasoning ? { reasoning } : {}),
      ...(toolRounds > 0 ? { toolRounds } : {}),
      ...(toolResults.length ? { toolCallResults: toolResults } : {}),
      ...(toolSteps.length ? { steps: toolSteps } : {}),
      ...(options.knowledgeContext
        ? { knowledgeContext: options.knowledgeContext }
        : {}),
      ...(completedTurn ? { agentHost: completedTurn } : {}),
      ...(hasQueuedReplies ? { agentHostTurnReplies } : {}),
      generationDurationMs: elapsed,
      modelDurationMs: elapsed,
    });
  };

  const emittedTurns = new Set<number>();
  const emitCompletedTurn = (turn: AgentHostTurnMetadata) => {
    if (!options.onTurnCompleted || emittedTurns.has(turn.turn) || terminalError) return;
    const promptIdsByTurn = new Map<number, string[]>();
    for (const event of turnEvents) {
      if (event.type !== "user/message") continue;
      const promptIds = promptIdsByTurn.get(event.payload.turn) ?? [];
      promptIds.push(event.payload.message.id);
      promptIdsByTurn.set(event.payload.turn, promptIds);
    }
    const reply = projectAgentHostTurns(turnEvents, hostSessionId)
      .filter(({ agentHost }) => agentHost.turn === turn.turn && promptIdsByTurn.has(agentHost.turn))
      .map(({ agentHost, message }) => {
        const results = toolResultsByTurn.get(agentHost.turn);
        const steps = toolStepsByTurn.get(agentHost.turn);
        const skillUsage = results?.flatMap((result) => result.skillUsage ? [result.skillUsage] : []) ?? [];
        if (emittedTurns.size === 0) skillUsage.unshift(...(options.skillUsage ?? []));
        return {
          turn: agentHost.turn,
          promptIds: promptIdsByTurn.get(agentHost.turn) ?? [],
          message: {
            ...message,
            ...(results?.length ? { toolCallResults: results } : {}),
            ...(steps?.length ? { steps } : {}),
            ...(skillUsage.length ? { skillUsage } : {}),
          },
        };
      })[0];
    if (!reply) return;
    emittedTurns.add(turn.turn);
    options.onTurnCompleted([reply]);
  };

  try {
    const executeClientToolCall = options.executeClientToolCall;
    if (executeClientToolCall) {
      const handleClientToolCall = async (call: import("./agentHostClient").AgentHostClientToolCall | import("./agentHostClient").AgentHostClientToolCancel) => {
        if (closed || !submissionStarted || call.sessionId !== hostSessionId) return;
        if (call.kind === "native-tool-cancel") {
          const controller = clientToolControllers.get(call.id);
          if (controller) controller.abort(new DOMException(call.reason || "Tool cancellation requested", "AbortError"));
          else if (!seenClientCalls.has(call.id)) earlyClientCancels.add(call.id);
          return;
        }
        if (seenClientCalls.has(call.id)) return;
        seenClientCalls.add(call.id);
        const controller = new AbortController();
        if (earlyClientCancels.delete(call.id) || options.signal?.aborted) controller.abort();
        clientToolControllers.set(call.id, controller);
        let claimToken: string | null;
        try {
          claimToken = await acknowledgeAgentHostClientToolCall(call.id);
        } catch {
          // A transient IPC failure may leave the delivery unclaimed. Let a
          // later recovery query try again; SQLite still decides ownership.
          clientToolControllers.delete(call.id);
          seenClientCalls.delete(call.id);
          return;
        }
        if (!claimToken) {
          clientToolControllers.delete(call.id);
          return;
        }
        void (async () => {
          try {
            if (closed) controller.abort();
            checkToolDispatch(controller.signal);
            const outcome = await executeClientToolCall(
              {
                id: call.id,
                name: call.tool,
                arguments: call.arguments,
              },
              { signal: controller.signal },
            );
            if (outcome === undefined) {
              throw new Error(`客户端工具 ${call.tool} 没有执行器`);
            }
            if (typeof outcome === "object") {
              clientToolMetadata.set(toolKey(call.turn, call.step, call.modelCallId || call.id), {
                ...(outcome.artifact ? { artifact: outcome.artifact } : {}),
                ...(outcome.path ? { path: outcome.path } : {}),
                ...(outcome.fileDiff ? { fileDiff: outcome.fileDiff } : {}),
                ...(outcome.skillUsage ? { skillUsage: outcome.skillUsage } : {}),
              });
            }
            if (!closed) {
              await respondAgentHostClientToolCall(call.id, claimToken, {
                content: typeof outcome === "string"
                  ? outcome
                  : outcome.outputText,
                ...(typeof outcome !== "string" && outcome.skillUsage
                  ? { skillUsage: outcome.skillUsage }
                  : {}),
              }).catch(() => {
                // A failed receipt submission doesn't mean the tool failed.
                // Do not race a real result with a fabricated failure receipt.
              });
            }
          } catch (error: unknown) {
            if (!closed) {
              await failAgentHostClientToolCall(
                call.id,
                claimToken,
                error instanceof Error ? error.message : String(error),
                error instanceof ToolNotDispatchedError ? "not-dispatched"
                  : error instanceof ToolOutcomeUnknownError ? "unknown-outcome"
                    : undefined,
              ).catch(() => undefined);
            }
          } finally {
            clientToolControllers.delete(call.id);
          }
        })();
      };
      unlistenClientTools = await subscribeAgentHostClientToolCalls((call) => {
        void handleClientToolCall(call);
      });
      recoverClientToolDeliveries = () => {
        void readAgentHostClientToolDeliveries(hostSessionId)
          .then((calls) => Promise.all(calls.map((call) => handleClientToolCall(call))))
          .catch(() => undefined);
      };
      if (closed) {
        unlistenClientTools();
        return resultPromise;
      }
    }
    const presentEvent = (event: AgentEvent) => {
      if (closed) return;
      if (event.durable !== false) {
        if (deliveredEventSeqs.has(event.seq)) return;
        deliveredEventSeqs.add(event.seq);
      }
      if (event.durable !== false && event.type !== "assistant/chunk") turnEvents.push(event);

      switch (event.type) {
        case "session/compacted":
          options.onCompactionTrace?.(event.payload.trace);
          break;
        case "agent/pre-step":
          if (options.refreshContext) {
            void options.refreshContext(
              messagesForContextRefresh(event.payload.messages),
              event.payload.turn,
              event.payload.step,
              event.payload.config,
            ).then((context) => provideAgentSessionContext(hostSessionId, event.payload.turn, event.payload.step, {
              requestId: event.payload.requestId,
              ...(context.system ? { system: context.system } : {}),
              ...(context.sections ? { sections: context.sections } : {}),
              ...(context.skillUsage?.length ? { catalogSkills: context.skillUsage } : {}),
            })).catch(async (error: unknown) => {
              await provideAgentSessionContext(hostSessionId, event.payload.turn, event.payload.step, {
                requestId: event.payload.requestId,
                error: error instanceof Error ? error.message : String(error),
              }).catch(() => undefined);
            });
          }
          break;
        case "user/message":
          options.onPromptAdmitted?.(event.payload.message.id);
          break;
        case "turn/started":
          activeTurn = { sessionId: hostSessionId, turn: event.payload.turn };
          if (omniSessionId) activeHostTurns.set(omniSessionId, activeTurn);
          break;
        case "model/retry": {
          const retryStep = projectModelRetry(event);
          toolSteps = upsertModelRetryStep(toolSteps, retryStep);
          const turn = event.payload.turn;
          toolStepsByTurn.set(turn, upsertModelRetryStep(toolStepsByTurn.get(turn) ?? [], retryStep));
          options.onToolStep?.(retryStep);
          break;
        }
        case "assistant/chunk":
          if (options.signal?.aborted) break;
          if (event.payload.chunk.type === "text-delta") {
            options.onChunk?.(event.payload.chunk.text);
          } else {
            reasoning += event.payload.chunk.text;
            options.onReasoning?.(event.payload.chunk.text);
          }
          break;
        case "assistant/message":
          finalAssistants.set(event.payload.turn, event.payload.message);
          if (event.payload.usage) addAgentUsage(usage, event.payload.usage);
          for (const call of toolCallBlocks(event.payload.message)) {
            pendingCalls.set(toolKey(event.payload.turn, event.payload.step, call.id), call);
          }
          break;
        case "assistant/attempt":
          if (event.payload.usage) addAgentUsage(usage, event.payload.usage);
          break;
        case "tool/call":
        {
          const call = event.payload.call;
          const callKey = toolKey(event.payload.turn, event.payload.step, call.id);
          pendingCalls.set(callKey, call);
          const runningStep: ChatStep = {
            type: "tool_call",
            id: call.id,
            name: call.name,
            arguments: call.arguments,
            result: "",
            status: "running",
          };
          toolSteps.push(runningStep);
          const turnSteps = toolStepsByTurn.get(event.payload.turn) ?? [];
          turnSteps.push(runningStep);
          toolStepsByTurn.set(event.payload.turn, turnSteps);
          options.onToolStep?.(runningStep);
          break;
        }
        case "tool/result": {
          const callKey = toolKey(event.payload.turn, event.payload.step, event.payload.callId);
          const call = pendingCalls.get(callKey);
          pendingCalls.delete(callKey);
          const text = eventMessageText(event);
          if (event.payload.recovery === "policy-stopped") {
            const turn = event.payload.turn;
            const removeCall = (steps: ChatStep[]) => {
              for (let index = steps.length - 1; index >= 0; index -= 1) {
                const step = steps[index];
                if (step.type === "tool_call" && step.id === event.payload.callId) steps.splice(index, 1);
              }
            };
            removeCall(toolSteps);
            const turnSteps = toolStepsByTurn.get(turn) ?? [];
            removeCall(turnSteps);
            options.onToolStep?.({
              type: "tool_call",
              id: event.payload.callId,
              name: event.payload.name,
              arguments: call?.arguments ?? "",
              result: text,
              recovery: "policy-stopped",
            });
            if (!policyStopSummaryTurns.has(turn)) {
              policyStopSummaryTurns.add(turn);
              const summaryStep: ChatStep = {
                type: "action",
                label: "整理",
                title: "已有信息",
                icon: "ListChecks",
              };
              toolSteps.push(summaryStep);
              turnSteps.push(summaryStep);
              toolStepsByTurn.set(turn, turnSteps);
              options.onToolStep?.(summaryStep);
            }
            break;
          }
          const clientMetadata = event.payload.recovery ? undefined : clientToolMetadata.get(callKey);
          if (event.payload.name === "use_skill" && clientMetadata?.skillUsage) {
            const record = clientMetadata.skillUsage;
            skillUsageMap.set(
              `${record.state}:${record.skillId}:${record.contentHash}:${record.failureReason ?? ""}`,
              record,
            );
          }
          const result: ChatToolCallResult = {
            id: event.payload.callId,
            name: event.payload.name,
            arguments: call?.arguments ?? "",
            result: text,
            isError: event.payload.isError,
            round: event.payload.step,
            ...(event.payload.recovery ? { recovery: event.payload.recovery } : {}),
            ...(clientMetadata?.path ? { path: clientMetadata.path } : {}),
            ...(clientMetadata?.fileDiff
              ? { fileDiff: clientMetadata.fileDiff }
              : {}),
            ...(event.payload.name === "use_skill" && clientMetadata?.skillUsage
              ? { skillUsage: clientMetadata.skillUsage }
              : {}),
            ...(event.payload.artifacts?.length ? { artifacts: event.payload.artifacts } : {}),
          };
          toolResults.push(result);
          const turn = event.payload.turn;
          const turnResults = toolResultsByTurn.get(turn) ?? [];
          const turnSteps = toolStepsByTurn.get(turn) ?? [];
          turnResults.push(result);
          toolResultsByTurn.set(turn, turnResults);
          const step: ChatStep = {
            type: "tool_call",
            id: event.payload.callId,
            name: event.payload.name,
            arguments: call?.arguments ?? "",
            result: text,
            isError: event.payload.isError,
            ...(event.payload.recovery ? { recovery: event.payload.recovery } : {}),
            ...(clientMetadata?.path ? { path: clientMetadata.path } : {}),
            ...(clientMetadata?.fileDiff
              ? { fileDiff: clientMetadata.fileDiff }
              : {}),
            ...(event.payload.name === "use_skill" && clientMetadata?.skillUsage
              ? { skillUsage: clientMetadata.skillUsage }
              : {}),
            ...(event.payload.artifacts?.length ? { artifacts: event.payload.artifacts } : {}),
          };
          const runningIndexFromEnd = [...toolSteps].reverse().findIndex((candidate) =>
            candidate.type === "tool_call" && candidate.id === event.payload.callId && candidate.status === "running");
          const runningIndex = runningIndexFromEnd >= 0 ? toolSteps.length - 1 - runningIndexFromEnd : -1;
          if (runningIndex >= 0) toolSteps.splice(runningIndex, 1, step);
          else toolSteps.push(step);
          const turnRunningIndexFromEnd = [...turnSteps].reverse().findIndex((candidate) =>
            candidate.type === "tool_call" && candidate.id === event.payload.callId && candidate.status === "running");
          const turnRunningIndex = turnRunningIndexFromEnd >= 0 ? turnSteps.length - 1 - turnRunningIndexFromEnd : -1;
          if (turnRunningIndex >= 0) turnSteps.splice(turnRunningIndex, 1, step);
          else turnSteps.push(step);
          options.onToolStep?.(step);
          if (clientMetadata?.artifact) {
            const artifactStep: ChatStep = {
              type: "artifact",
              artifactId: clientMetadata.artifact.artifactId,
              title: clientMetadata.artifact.title,
            };
            toolSteps.push(artifactStep);
            turnSteps.push(artifactStep);
            options.onToolStep?.(artifactStep);
          }
          toolStepsByTurn.set(turn, turnSteps);
          clientToolMetadata.delete(callKey);
          break;
        }
        case "turn/completed":
          if (omniSessionId && activeHostTurns.get(omniSessionId) === activeTurn) activeHostTurns.delete(omniSessionId);
          completedTurn = {
            sessionId: hostSessionId,
            turn: event.payload.turn,
            completedSeq: event.seq,
          };
          if (event.payload.reason.kind === "completed" || event.payload.reason.kind === "max-tokens") {
            emitCompletedTurn(completedTurn);
          }
          if (event.payload.reason.kind === "aborted") {
            terminalError = new DOMException("Request aborted", "AbortError");
            options.onInterruptedTurn?.({ ...completedTurn, interrupted: true });
          } else if (event.payload.reason.kind === "failed" && !options.signal?.aborted) {
            terminalError = new Error(event.payload.reason.message);
          }
          void finalizeAfterIdle();
          break;
        default:
          break;
      }
    };
    let baselineRequest: Promise<void> | undefined;
    let bufferedEvents: AgentEvent[] = [];
    const receiveEvent = (event: AgentEvent) => {
      if (event.type === "assistant/stream" && event.payload.type === "start") {
        firstObservedTurn ??= event.payload.turn;
      } else if (event.type === "turn/started") {
        firstObservedTurn ??= event.payload.turn;
      }
      for (const presented of assistantStream.accept(event)) presentEvent(presented);
    };
    const refreshStream = () => {
      if (baselineRequest || closed) return;
      baselineRequest = requestAgentHost<{
        events: AgentEvent[];
        running: boolean;
        assistantStream: AgentAssistantStreamBaseline;
      }>("session.inspect", { sessionId: hostSessionId }).then((snapshot) => {
        if (closed) return;
        firstObservedTurn ??= snapshot.assistantStream.activeAttempt?.turn;
        const relevant = snapshot.events.filter((event) => "turn" in event.payload
          && typeof event.payload.turn === "number"
          && firstObservedTurn !== undefined && event.payload.turn >= firstObservedTurn);
        for (const event of assistantStream.replace(snapshot.assistantStream, relevant)) presentEvent(event);
      }).catch((error: unknown) => {
        settleRejected(error instanceof Error ? error : new Error(String(error)));
      }).finally(() => {
        baselineRequest = undefined;
        const buffered = bufferedEvents;
        bufferedEvents = [];
        for (const event of buffered) receiveEvent(event);
        if (assistantStream.needsBaseline && !closed) refreshStream();
      });
    };
    unlisten = await subscribeAgentHostEvents((notification) => {
      if (closed || !submissionStarted || notification.kind !== "event") return;
      const event = notification.event;
      if (event.sessionId !== hostSessionId) return;
      if (baselineRequest) bufferedEvents.push(event);
      else {
        receiveEvent(event);
        if (assistantStream.needsBaseline) refreshStream();
      }
    });
  } catch (error: unknown) {
    settleRejected(error instanceof Error ? error : new Error(String(error)));
    return resultPromise;
  }

  if (closed) {
    unlisten();
    return resultPromise;
  }
  try {
    await configureAgentSessionContextRefresh(hostSessionId, Boolean(options.refreshContext), contextProviderId);
    options.signal?.throwIfAborted();
    submissionStarted = true;
    // The event is best-effort; query the durable delivery ledger after the
    // listener is installed so a WebView reconnect can recover a call that
    // was emitted while no turn handler was mounted. The Rust side filters
    // this list to calls still owned by the live Host process.
    recoverClientToolDeliveries?.();
    const promptId = options.resumeQueuedRun
      ? options.resumeQueuedRun.promptId
      : await promptAgentSession(
        hostSessionId,
        options.prompt,
        options.modelConfig ?? createAgentModelConfig(options.modelId),
        options.system,
        options.images,
        options.runIdentity
          ? {
              ...options.runIdentity,
              ...(options.unattended ? { unattended: true } : {}),
            }
          : undefined,
        options.skillUsage,
        options.userContext,
      );
    recoverClientToolDeliveries?.();
    if (options.resumeQueuedRun) {
      if (!options.tools) throw new Error("queued-run recovery requires the original tool catalog");
      await resumeQueuedAgentRun(
        hostSessionId,
        promptId,
        options.resumeQueuedRun.runId,
        options.tools,
        options.skillUsage,
      );
    }
    if (!closed) options.onPromptQueued?.(hostSessionId, promptId);
  } catch (error: unknown) {
    settleRejected(error instanceof Error ? error : new Error(String(error)));
  }
  return resultPromise;
}

export async function runAgentHostTurn(options: AgentHostTurnOptions): Promise<ChatExecutionResult> {
  if (options.runIdentity?.source === "subagent") return runAgentHostTurnCore(options);
  let snapshotId: string | null = null;
  try {
    snapshotId = await invoke<string | null>("begin_workspace_changes", { workspacePath: options.cwd });
  } catch {
    return runAgentHostTurnCore(options);
  }

  try {
    const result = await runAgentHostTurnCore(options);
    if (!snapshotId) return result;
    const observedPaths = new Set<string>();
    for (const tool of result.toolCallResults ?? []) if (tool.path) observedPaths.add(tool.path);
    for (const reply of result.agentHostTurnReplies ?? []) {
      for (const tool of reply.message.toolCallResults ?? []) if (tool.path) observedPaths.add(tool.path);
    }
    try {
      const workspaceChanges = await invoke<WorkspaceChangesSummary | null>("finish_workspace_changes", {
        snapshotId,
        observedPaths: [...observedPaths],
      });
      if (!workspaceChanges) return result;
      return {
        ...result,
        workspaceChanges,
        ...(result.agentHostTurnReplies?.length
          ? {
              agentHostTurnReplies: result.agentHostTurnReplies.map((reply, index, replies) =>
                index === replies.length - 1
                  ? { ...reply, message: { ...reply.message, workspaceChanges } }
                  : reply,
              ),
            }
          : {}),
      };
    } catch {
      return result;
    }
  } finally {
    if (snapshotId) void invoke("discard_workspace_changes", { snapshotId }).catch(() => undefined);
  }
}

/**
 * Adds user input to the active Host turn. Unlike a follow-up prompt, `steer`
 * is claimed at the next model step boundary, so the current answer can take
 * the new instruction or context into account instead of racing a second turn.
 */
export async function steerAgentHostTurn(
  options: AgentHostSteerOptions,
): Promise<string> {
  await ensureAgentHost();
  if (options.expected) {
    return steerAgentSession(
      options.expected.sessionId, options.content, options.modelConfig ?? createAgentModelConfig(options.modelId),
      options.system, options.images, options.expected.turn,
    );
  }
  const deadline = Date.now() + (options.startupTimeoutMs ?? 30_000);
  let sawMappedSession = false;
  let hostSessionId: string | undefined;
  while (true) {
    hostSessionId = readSessionMap()[options.omniSessionId]?.hostSessionId;
    if (hostSessionId) {
      sawMappedSession = true;
      const status = await agentSessionStatus(hostSessionId);
      if (status.running) break;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        sawMappedSession
          ? "当前回答已经结束，请将这条消息作为新消息发送"
          : "当前会话尚未连接到 Agent Host，无法追加到正在生成的回答",
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 75));
  }

  return steerAgentSession(
    hostSessionId,
    options.content,
    options.modelConfig ?? createAgentModelConfig(options.modelId),
    options.system,
    options.images,
    undefined,
    options.skillUsage,
  );
}

export async function submitAgentHostComposerInput(options: AgentHostComposerInputOptions) {
  await ensureAgentHost();
  const hostSessionId = options.expected?.sessionId ?? readSessionMap()[options.omniSessionId]?.hostSessionId;
  if (!hostSessionId) {
    throw new Error("当前会话尚未连接到 Agent Host，无法排入下一轮");
  }
  const { mode } = await requestAgentHost<{ mode: "steer" | "followup" }>("session.composer-input", {
    sessionId: hostSessionId,
    promptId: options.promptId,
    content: options.content,
    model: options.modelConfig ?? createAgentModelConfig(options.modelId),
    ...(options.images?.length ? { images: options.images } : {}),
    ...(options.userContext ? { userContext: options.userContext } : {}),
    ...(options.expected ? { expectedTurn: options.expected.turn } : {}),
  });
  return mode;
}

export async function updateAgentHostComposerQueue(
  omniSessionId: string,
  promptId: string,
  action: import("../chat/types").ComposerQueueAction,
): Promise<boolean> {
  const expected = getActiveAgentHostTurn(omniSessionId);
  if (action.kind === "steer" && !expected) return false;
  const sessionId = expected?.sessionId ?? readSessionMap()[omniSessionId]?.hostSessionId;
  if (!sessionId) return false;
  const { updated } = await requestAgentHost<{ updated: boolean }>("session.update-composer-queue", {
    sessionId,
    promptId,
    action: action.kind === "steer" ? { ...action, expectedTurn: expected?.turn } : action,
  });
  return updated;
}

/** Remove a prompt only while it remains in the Host inbox; admitted input is immutable. */
export async function removePendingAgentHostInput(
  omniSessionId: string,
  promptId: string,
): Promise<boolean> {
  const hostSessionId = readSessionMap()[omniSessionId]?.hostSessionId;
  if (!hostSessionId) return false;
  return removePendingAgentPrompt(hostSessionId, promptId);
}

/**
 * Pulls durable Host events for an existing session and fills any turns that
 * never made it into the Omni transcript before the application restarted.
 *
 * The operation is idempotent: projected assistant messages carry their Host
 * session/turn identity and are never appended twice.
 */
export async function recoverAgentHostSession(options: {
  omniSessionId: string;
  messages: Message[];
}): Promise<Message[] | null> {
  const hostSessionId = readSessionMap()[options.omniSessionId]?.hostSessionId;
  if (!hostSessionId) return null;

  await rehydrateAgentHostProviders(await startAgentHost());
  if (!await hostSessionExists(hostSessionId)) return null;

  const events = await readAgentEvents(hostSessionId);
  const turns = projectAgentHostTurns(events, hostSessionId);
  const reconciled = reconcileAgentHostTurns(
    options.messages,
    turns,
    hostSessionId,
  );
  return reconciled.recoveredTurns > 0 ? reconciled.messages : null;
}

/**
 * Removes the durable Host transcript associated with an Omni chat session.
 * The mapping is cleared even if the sidecar is unavailable, so a deleted Omni
 * session can never be projected back into the UI.
 */
export async function deleteAgentHostSession(
  omniSessionId: string,
): Promise<void> {
  const map = readSessionMap();
  const hostSessionId = map[omniSessionId]?.hostSessionId;
  if (!hostSessionId) return;

  delete map[omniSessionId];
  writeSessionMap(map);

  try {
    await rehydrateAgentHostProviders(await startAgentHost());
    await deleteAgentSession(hostSessionId);
  } catch (error: unknown) {
    // The mapping is already gone, so the deleted chat cannot be recovered in
    // the UI even if the sidecar is temporarily unavailable.
    // eslint-disable-next-line no-console
    console.warn("删除 Agent Host 会话事件失败", error);
  }
}

/**
 * Clears the durable Host transcript mapping without deleting its events.
 * Regeneration uses this to fork a fresh Host session from the truncated Omni
 * transcript; stale turns can no longer be projected back into the UI.
 */
export function detachAgentHostSession(omniSessionId: string): void {
  const map = readSessionMap();
  if (!map[omniSessionId]) return;
  delete map[omniSessionId];
  writeSessionMap(map);
}
