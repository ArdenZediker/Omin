import { isMixedClarificationBatch, MIXED_CLARIFICATION_RESULT } from "../chat/clarificationProtocol";
import type { CompactionTrace } from "../chat/compactionTrace";
import type {
  AgentEvent,
  AgentEventDraft,
  AgentEventOf,
  AgentEventType,
  AgentStepEndReason,
  AgentTurnEndReason,
} from "./events";
import type { SessionEventStore } from "./event-store";
import { AgentInbox, type AgentInboxTarget } from "./inbox";
import { REPEAT_TOOL_STOP_NOTE, REPEAT_TOOL_WARNING, ToolRepeatGuard } from "./tool-repeat-guard";
import { latestTurn, projectMessages } from "./message-projection";
import { COMPACTION_NOTICE_ID, prepareAgentContext, type AgentContextUsageAnchor } from "./context";
import { AgentAssistantStreamState, type AgentAssistantStreamAttempt, type AgentAssistantStreamBaseline } from "./assistant-stream";
import { AgentPromptProviders, contextSectionChanges, renderContextSections, snapshotContextSections } from "./prompt-providers";
import { buildRuntimeContextMessage, isRuntimeContextMessage } from "./runtime-context";
import {
  findAgentRunByPrompt,
  findAgentRun,
  projectAgentRunOutcome,
  type AgentRunOutcome,
  type AgentRunSelector,
} from "./run-projection";
import type { ModelFinishReason, ModelProvider, ModelRetry, ModelStreamEvent, PreparedModelCall } from "./model";
import {
  addAgentUsage,
  emptyAgentUsage,
  reasoningBlocks,
  textBlocks,
  toolCallBlocks,
  type AgentContentBlock,
  type AgentImage,
  type AgentMessage,
  type AgentModelConfig,
  type AgentPrompt,
  type AgentRunIdentity,
  type AgentSessionId,
  type AgentToolCall,
  type AgentToolSchema,
  type AgentUserContext,
  type AgentUsage,
} from "./types";
import { AgentToolRegistry, ToolNotDispatchedError, ToolOutcomeUnknownError, type ToolExecutionResult } from "./tools";

export function fingerprintAgentToolSchemas(schemas: readonly AgentToolSchema[]): string {
  const source = JSON.stringify([...schemas].sort((left, right) => left.name.localeCompare(right.name)));
  return fingerprintAgentContext(source);
}

export function fingerprintAgentContext(value: string | undefined): string {
  const source = value ?? "";
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(source)) {
    hash ^= BigInt(byte);
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, "0");
}

function isContextWindowExceededError(error: unknown): boolean {
  const detail = error instanceof Error ? `${error.name}\n${error.message}` : String(error);
  return /context[\s_-]*(?:length|window)[\s_-]*exceed(?:ed|s)?/i.test(detail)
    || /\b(?:maximum|max)(?:\s+(?:allowed|supported))?\s+context\s+(?:length|window)\b/i.test(detail)
    || /input is too long for the model context window/i.test(detail);
}

function deepFreezeSnapshot<T>(value: T, seen = new WeakSet<object>()): T {
  if (value && typeof value === "object" && !Object.isFrozen(value) && !seen.has(value)) {
    seen.add(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreezeSnapshot(child, seen);
    }
    Object.freeze(value);
  }
  return value;
}

export interface AgentRuntimeOptions {
  store: SessionEventStore;
  model: ModelProvider;
  tools: AgentToolRegistry;
  maxStepsPerTurn?: number;
  maxParallelToolCalls?: number;
  promptProviders?: AgentPromptProviders;
  now?: () => number;
  idFactory?: () => string;
}

export interface CreateAgentSessionOptions {
  title?: string;
  cwd: string;
  /** Omni project identity associated with the session; persisted as a label for run details. */
  project?: { id: string; title?: string };
  /** Optional prior transcript, used when attaching the durable Host to an existing Omni chat. */
  history?: AgentMessage[];
  contextRefresh?: boolean;
}

export interface ForkAgentSessionOptions {
  /** Inclusive persistent sequence copied from the source session. */
  throughSeq: number;
  cwd: string;
  title?: string;
}

export interface PromptOptions {
  model: AgentModelConfig;
  system?: string;
  images?: AgentImage[];
  userContext?: AgentUserContext;
  /** Content-free catalog-visible skills to freeze with the accepted turn. */
  catalogSkills?: import("../adapters/types").SkillUsageRecord[];
  run?: Omit<AgentRunIdentity, "runId"> & { runId?: string };
}


export interface CancelOptions {
  /** Keep pending follow-ups instead of clearing the inbox. */
  keepInbox?: boolean;
  reason?: string;
}

export interface AgentTurnResult {
  sessionId: AgentSessionId;
  turn: number;
  promptIds: string[];
  content: string;
  reasoning: string;
  usage: AgentUsage;
  reason: AgentTurnEndReason;
}

export interface EnqueuedAgentPrompt {
  promptId: string;
  result: Promise<AgentTurnResult>;
}

export type AgentEventListener = (event: AgentEvent) => void;

interface CollectedModelResponse {
  message: AgentMessage;
  finish: ModelFinishReason;
  rawUsage?: import("./types").AgentTokenUsage;
  live: AgentAssistantStreamAttempt;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

interface StepContext {
  requestId?: string;
  system?: string;
  sections?: import("./types").AgentContextSection[];
  catalogSkills?: import("../adapters/types").SkillUsageRecord[];
  replacesSeq?: number;
  changes?: { added: string[]; updated: string[]; removed: string[] };
}

interface StepContextWaiter {
  requestId: string;
  signal: AbortSignal;
  deferred: Deferred<StepContext>;
}

interface SessionState {
  sessionId: AgentSessionId;
  cwd: string;
  messages: AgentMessage[];
  /** Last assembled system context; follow-up prompts inherit it when they omit one. */
  system?: string;
  contextSections: import("./types").AgentContextSection[];
  contextSeq?: number;
  runtimeContextCommitted: boolean;
  contextUsageAnchor?: AgentContextUsageAnchor;
  contextRefresh: boolean;
  contextProviderId?: string;
  contextWaiters: Map<string, StepContextWaiter>;
  catalogSkills: import("../adapters/types").SkillUsageRecord[];
  inbox: AgentInbox;
  lastTurn: number;
  acceptingSteerTurn?: number;
  running: boolean;
  wakeRequested: boolean;
  controller?: AbortController;
  activity: Promise<void>;
  waiters: Map<string, Deferred<AgentTurnResult>>;
  /** Set when cancel() discards the inbox; an interrupted turn must not restore claimed input. */
  discardClaimed: boolean;
}

const DEFAULT_MAX_STEPS_PER_TURN = 60;
const DEFAULT_MAX_PARALLEL_TOOL_CALLS = 8;
const WEB_TOOL_BUDGETS: Record<string, number> = {
  web_search: 8,
  web_fetch: 3,
};
const WEB_SEARCH_NO_RESULT_LIMIT = 2;
const WEB_TOOL_BUDGET_WARNING = "本轮 Web 工具预算已用完，请基于已有结果直接总结；未验证的信息要明确标注。";
const WEB_SEARCH_NO_RESULT_WARNING = "连续搜索没有获得可用结果，请停止继续搜索，改用已有信息总结，或提示用户补充更具体的问题。";

function isWebSearchResultEmpty(content: string): boolean {
  const normalized = content.trim();
  if (!normalized) return true;
  return normalized.startsWith("没有找到与") || normalized.includes("没有找到与");
}

/**
 * Event-sourced ReAct loop with DSH-style inbox semantics.
 *
 * `followup` queues a future turn, `steer` joins the next step of the active
 * turn, `inject` joins only when a driver is already running, and `cancel`
 * aborts the active step while optionally clearing pending input.
 */
export class AgentRuntime {
  private readonly store: SessionEventStore;
  private readonly model: ModelProvider;
  private readonly tools: AgentToolRegistry;
  private readonly promptProviders: AgentPromptProviders;
  private readonly maxStepsPerTurn: number;
  private readonly maxParallelToolCalls: number;
  private readonly now: () => number;
  private readonly idFactory: () => string;
  private readonly sessions = new Map<AgentSessionId, SessionState>();
  private readonly loading = new Map<AgentSessionId, Promise<SessionState>>();
  private readonly listeners = new Map<AgentSessionId, Set<AgentEventListener>>();
  private readonly sessionTools = new Map<AgentSessionId, AgentToolRegistry>();
  private readonly assistantStreams = new Map<AgentSessionId, AgentAssistantStreamState>();

  constructor(options: AgentRuntimeOptions) {
    this.store = options.store;
    this.model = options.model;
    this.tools = options.tools;
    this.promptProviders = options.promptProviders ?? new AgentPromptProviders();
    this.maxStepsPerTurn = options.maxStepsPerTurn ?? DEFAULT_MAX_STEPS_PER_TURN;
    this.maxParallelToolCalls = Math.max(
      1,
      options.maxParallelToolCalls ?? DEFAULT_MAX_PARALLEL_TOOL_CALLS,
    );
    this.now = options.now ?? Date.now;
    this.idFactory = options.idFactory ?? (() => crypto.randomUUID());
  }

  async createSession(options: CreateAgentSessionOptions): Promise<AgentSessionId> {
    const sessionId = this.idFactory();
    const event = await this.appendEvent(sessionId, {
      type: "session/created",
      payload: {
        cwd: options.cwd,
        ...(options.title ? { title: options.title } : {}),
        ...(options.project?.id ? { project: { id: options.project.id, ...(options.project.title ? { title: options.project.title } : {}) } } : {}),
        ...(options.history?.length ? { history: options.history } : {}),
        ...(options.contextRefresh ? { contextRefresh: true } : {}),
      },
    });
    const state = await this.createState(sessionId, [event]);
    state.contextRefresh = options.contextRefresh === true;
    this.sessions.set(sessionId, state);
    return sessionId;
  }

  /**
   * Copies a durable, completed-turn event prefix into a new session without
   * loading the source or executing history. Runtime-only facts are not copied:
   * prompt queue receipts and run lifecycle state belong to the source run.
   */
  async forkSession(
    sourceSessionId: AgentSessionId,
    options: ForkAgentSessionOptions,
  ): Promise<AgentSessionId> {
    if (!Number.isSafeInteger(options.throughSeq) || options.throughSeq < 1) {
      throw new Error("fork sequence must be a positive safe integer");
    }

    const sourceEvents = await this.store.read(sourceSessionId);
    if (!sourceEvents.some((event) => event.type === "session/created")) {
      throw new Error(`source Agent session "${sourceSessionId}" does not exist`);
    }
    if (options.throughSeq > sourceEvents[sourceEvents.length - 1].seq) {
      throw new Error("fork sequence is beyond the source session");
    }

    let boundarySeq: number | undefined;
    let boundaryTurn: number | undefined;
    for (const event of sourceEvents) {
      if (event.seq > options.throughSeq) break;
      if (event.type !== "turn/completed") continue;
      boundarySeq = event.seq;
      boundaryTurn = event.payload.turn;
    }
    if (boundarySeq === undefined || boundaryTurn === undefined) {
      throw new Error("fork sequence does not end at a completed turn boundary");
    }
    // A completed turn is not a self-contained prefix until its admitted runs
    // are settled. Extend through the settlement tail before the next turn
    // starts; other runtime facts remain source-owned.
    for (const event of sourceEvents) {
      if (event.seq > options.throughSeq && event.type === "turn/started") break;
      if (event.type === "run/settled"
        && event.payload.turn === boundaryTurn
        && event.seq > boundarySeq) {
        boundarySeq = event.seq;
      }
    }

    const completedTurns = new Set(
      sourceEvents
        .filter((event) => event.seq <= boundarySeq && event.type === "turn/completed")
        .map((event) => event.type === "turn/completed" ? event.payload.turn : 0),
    );
    for (const event of sourceEvents) {
      if (event.seq > boundarySeq) break;
      if (event.type !== "user/message") continue;
      if (!completedTurns.has(event.payload.turn)) {
        throw new Error("fork prefix contains an unfinished admitted turn");
      }
    }
    if (completedTurns.size !== boundaryTurn) {
      throw new Error("fork prefix contains an unfinished or missing turn");
    }

    const acceptedRuns = new Map<string, { runId?: string }>();
    const admittedPromptTurns = new Map<string, number>();
    const settledPromptIds = new Set<string>();
    for (const event of sourceEvents) {
      if (event.seq > boundarySeq) break;
      if (event.type === "agent/inbox/spliced") {
        for (const prompt of event.payload.inserted) {
          acceptedRuns.set(prompt.id, prompt.run ?? {});
        }
      }
      if (event.type === "run/started") {
        acceptedRuns.set(event.payload.promptId, { runId: event.payload.runId });
        admittedPromptTurns.set(event.payload.promptId, event.payload.turn);
      }
      if (event.type === "user/message") {
        admittedPromptTurns.set(event.payload.message.id, event.payload.turn);
      }
      if (event.type === "run/settled") settledPromptIds.add(event.payload.promptId);
    }
    const unsettledPrompt = [...admittedPromptTurns.keys()]
      .find((promptId) => acceptedRuns.get(promptId)?.runId && !settledPromptIds.has(promptId));
    if (unsettledPrompt) {
      throw new Error("fork prefix contains an unsettled run");
    }

    const sessionId = this.idFactory();
    await this.appendEvent(sessionId, {
      type: "session/created",
      payload: {
        cwd: options.cwd,
        ...(options.title ? { title: options.title } : {}),
        fork: {
          sessionId: sourceSessionId,
          throughSeq: boundarySeq,
          turn: boundaryTurn,
        },
      },
    });

    const copied = sourceEvents.filter((event) =>
      event.seq > 1
      && event.seq <= boundarySeq
      && event.type !== "agent/status"
      && event.type !== "assistant/chunk"
    );
    for (const event of copied) {
      const draft: AgentEventDraft<typeof event.type> = {
        type: event.type,
        payload: structuredClone(event.payload) as AgentEventOf<typeof event.type>["payload"],
        at: event.at,
      };
      await this.store.append(sessionId, draft);
    }
    const state = await this.createState(sessionId, [
      ...(await this.store.read(sessionId, { limit: 1 })),
      ...copied,
    ]);
    state.lastTurn = boundaryTurn;
    this.sessions.set(sessionId, state);
    return sessionId;
  }

  /**
   * Queue a follow-up and return the result of the turn that owns it. Prompt
   * calls never contend with a live turn: callers can append additional input
   * while the current model or tool is running.
   */
  async prompt(
    sessionId: AgentSessionId,
    content: string,
    options: PromptOptions,
  ): Promise<AgentTurnResult> {
    return this.followup(sessionId, content, options);
  }

  async followup(
    sessionId: AgentSessionId,
    content: string,
    options: PromptOptions,
  ): Promise<AgentTurnResult> {
    const queued = await this.enqueueFollowup(sessionId, content, options);
    return queued.result;
  }

  async enqueueFollowup(
    sessionId: AgentSessionId,
    content: string,
    options: PromptOptions,
  ): Promise<EnqueuedAgentPrompt> {
    const deferred = this.deferred<AgentTurnResult>();
    const state = await this.requireState(sessionId);
    const prompt = this.createPrompt(content, options, true, this.toolsFor(sessionId));
    state.waiters.set(prompt.id, deferred);
    try {
      await state.inbox.append("next-turn", prompt);
      await this.wakeDriver(state);
    } catch (error) {
      state.waiters.delete(prompt.id);
      throw error;
    }
    return {
      promptId: prompt.id,
      result: deferred.promise,
    };
  }

  async steer(
    sessionId: AgentSessionId,
    content: string,
    options: PromptOptions,
    expectedTurn?: number,
  ): Promise<string> {
    const state = await this.requireState(sessionId);
    const turn = expectedTurn ?? state.acceptingSteerTurn;
    const assertActiveTurn = () => {
      if (turn === undefined || state.acceptingSteerTurn !== turn || state.controller?.signal.aborted) {
        throw new Error("当前回答已无法接收补充，请作为下一轮发送。");
      }
    };
    assertActiveTurn();
    const prompt = { ...this.createPrompt(content, options), steerTurn: turn };
    await state.inbox.append("next-step", prompt, assertActiveTurn);
    return prompt.id;
  }

  async inject(
    sessionId: AgentSessionId,
    content: string,
    options: PromptOptions,
  ): Promise<string> {
    const state = await this.requireState(sessionId);
    const prompt = this.createPrompt(content, options);
    await state.inbox.append("next-step", prompt);
    return prompt.id;
  }

  async submitComposerInput(
    sessionId: AgentSessionId,
    promptId: string,
    content: string,
    options: PromptOptions,
    expectedTurn?: number,
  ): Promise<"steer" | "followup"> {
    const state = await this.requireState(sessionId);
    const prompt = { ...this.createPrompt(content, options), id: promptId };
    const target = await state.inbox.appendComposerInput(prompt, () => this.getSteerTurn(state, expectedTurn));
    if (target === "next-step") return "steer";
    await this.wakeDriver(state);
    return "followup";
  }

  async updateComposerQueue(
    sessionId: AgentSessionId,
    promptId: string,
    action: { kind: "edit"; content: string } | { kind: "steer"; expectedTurn: number },
  ): Promise<boolean> {
    const state = await this.requireState(sessionId);
    return state.inbox.updateComposerQueue(promptId, action.kind === "edit" ? action : {
      kind: "steer",
      activeTurn: () => this.getSteerTurn(state, action.expectedTurn),
    });
  }

  private getSteerTurn(state: SessionState, expectedTurn?: number): number | undefined {
    return expectedTurn !== undefined && state.acceptingSteerTurn === expectedTurn && !state.controller?.signal.aborted
      ? expectedTurn
      : undefined;
  }

  async cancel(
    sessionId: AgentSessionId,
    options: CancelOptions = {},
  ): Promise<void> {
    const state = await this.requireState(sessionId);
    const reason = options.reason ?? "cancelled by caller";
    if (options.keepInbox !== true) {
      state.discardClaimed = true;
      state.wakeRequested = false;
      const clearing = state.inbox.clear();
      // Stop dispatch now, not after queued-input receipts finish writing.
      state.controller?.abort(reason);
      const removed = await clearing;
      this.rejectQueued(state, removed, new DOMException(
        options.reason ?? "agent inbox cleared",
        "AbortError",
      ));
      await this.settleCancelledRuns(sessionId, removed, options.reason ?? "agent inbox cleared");
    } else {
      state.controller?.abort(reason);
    }
  }

  async removePending(sessionId: AgentSessionId, promptId: string): Promise<boolean> {
    const state = await this.requireState(sessionId);
    const prompt = state.inbox.findPrompt(promptId);
    const removed = await state.inbox.remove("next-step", promptId)
      || await state.inbox.remove("next-turn", promptId);
    if (removed) {
      const waiter = state.waiters.get(promptId);
      if (waiter) {
        state.waiters.delete(promptId);
        waiter.reject(new DOMException("agent prompt removed", "AbortError"));
      }
      if (prompt) await this.settleCancelledRuns(sessionId, [prompt], "agent prompt removed before execution");
    }
    return removed;
  }

  async whenIdle(sessionId: AgentSessionId): Promise<void> {
    const state = await this.requireState(sessionId);
    let activity: Promise<void>;
    do {
      activity = state.activity;
      await activity;
    } while (activity !== state.activity || state.running);
  }

  async isRunning(sessionId: AgentSessionId): Promise<boolean> {
    return (await this.requireState(sessionId)).running;
  }

  /**
   * Attaches a session-specific tool catalog. Configuration is rejected while
   * a turn is running so a tool list cannot change underneath a live model
   * step. Sessions without an explicit catalog use the Host default registry.
   */
  async configureTools(
    sessionId: AgentSessionId,
    tools: AgentToolRegistry,
  ): Promise<AgentToolRegistry> {
    const state = await this.requireState(sessionId);
    if (state.running) {
      throw new Error(`Agent session "${sessionId}" is running`);
    }
    const schemas = tools.schemas();
    await this.appendEvent(sessionId, {
      type: "session/tools-configured",
      payload: { tools: schemas },
    });
    this.sessionTools.set(sessionId, tools);
    return tools;
  }

  async configureContextRefresh(sessionId: AgentSessionId, enabled: boolean, providerId?: string): Promise<void> {
    const state = await this.requireState(sessionId);
    if (!enabled && state.contextProviderId !== providerId) return;
    if (enabled && state.running) throw new Error(`Agent session "${sessionId}" is running`);
    state.contextRefresh = enabled;
    state.contextProviderId = enabled ? providerId : undefined;
    if (!enabled) {
      for (const waiter of state.contextWaiters.values()) {
        waiter.deferred.reject(new Error("Context provider disconnected"));
      }
      state.contextWaiters.clear();
    }
  }

  async provideStepContext(
    sessionId: AgentSessionId,
    turn: number,
    step: number,
    context: StepContext & { requestId: string; error?: string },
  ): Promise<void> {
    const state = await this.requireState(sessionId);
    const key = `${turn}/${step}`;
    const waiter = state.contextWaiters.get(key);
    if (!waiter || waiter.requestId !== context.requestId || waiter.signal.aborted) {
      throw new Error(`No matching context refresh is pending for ${key}`);
    }
    state.contextWaiters.delete(key);
    if ("error" in context && context.error) {
      waiter.deferred.reject(new Error(context.error));
    } else {
      try {
        const snapshot = structuredClone(context);
        if (snapshot.sections !== undefined) {
          snapshot.sections = snapshotContextSections(snapshot.sections).map((section) => ({ ...section, source: "client" }));
          snapshot.system = renderContextSections(snapshot.sections);
        }
        waiter.deferred.resolve(deepFreezeSnapshot(snapshot));
      } catch (error: unknown) {
        waiter.deferred.reject(error);
        throw error;
      }
    }
  }

  /** Resume only a durably accepted prompt that is still pending admission. */
  async resumeQueuedRun(
    sessionId: AgentSessionId,
    promptId: string,
    runId: string,
    options: { catalogSkills?: import("../adapters/types").SkillUsageRecord[] } = {},
  ): Promise<void> {
    const state = await this.requireState(sessionId);
    if (state.running) {
      throw new Error(`Agent session "${sessionId}" is already running`);
    }
    const prompt = state.inbox.findPrompt(promptId);
    if (state.inbox.nextStep.length > 0
      || state.inbox.nextTurn.length !== 1
      || state.inbox.nextTurn[0]?.id !== promptId
      || !prompt
      || prompt.run?.runId !== runId) {
      throw new Error("queued run does not match a pending prompt");
    }
    const events = (await this.store.read(sessionId)).filter(
      (event) => event.type !== "assistant/chunk",
    );
    const acceptance = events.find((event) => event.type === "agent/inbox/spliced"
      && event.payload.inserted.some((item) => item.id === promptId && item.run?.runId === runId));
    if (!acceptance) throw new Error("queued run has no durable acceptance event");
    const latestToolConfiguration = [...events].reverse().find((event) => event.type === "session/tools-configured");
    if (!latestToolConfiguration
      || JSON.stringify(latestToolConfiguration.payload.tools) !== JSON.stringify(this.toolsFor(sessionId).schemas())) {
      throw new Error("queued run tool catalog differs from the persisted execution context");
    }
    if (prompt.toolSchemaFingerprint !== fingerprintAgentToolSchemas(this.toolsFor(sessionId).schemas())) {
      throw new Error("queued run tool catalog differs from its accepted execution context");
    }
    await this.appendEvent(sessionId, {
      type: "session/tools-rehydrated",
      payload: {
        runId,
        promptId,
        source: "session/tools-configured",
        toolSchemaFingerprint: prompt.toolSchemaFingerprint,
        toolCount: this.toolsFor(sessionId).schemas().length,
      },
    });
    const attempt = events.filter((event) => event.type === "run/recovered"
      && event.payload.runId === runId && event.payload.promptId === promptId).length + 1;
    if (options.catalogSkills?.length) {
      prompt.catalogSkills = [...prompt.catalogSkills ?? [], ...options.catalogSkills];
    }
    await this.appendEvent(sessionId, {
      type: "run/recovered",
      payload: {
        runId,
        promptId,
        ...(prompt.run?.source ? { source: prompt.run.source } : {}),
        ...(prompt.run?.unattended ? { unattended: true } : {}),
        attempt,
        acceptanceSeq: acceptance.seq,
        provider: prompt.config.provider,
        model: prompt.config.model,
        ...(prompt.run?.taskFingerprint ? { taskFingerprint: prompt.run.taskFingerprint } : {}),
        toolSchemaFingerprint: fingerprintAgentToolSchemas(this.toolsFor(sessionId).schemas()),
        systemContextFingerprint: fingerprintAgentContext(prompt.system),
        // Client-side handlers are rebound from current settings and permission policy.
        authorization: "current-executor-policy",
      },
    });
    await this.wakeDriver(state);
  }

  /**
   * Persists a UI-side precheck compaction as durable evidence. The Host owns
   * no compaction execution here; this receipt only makes the context rewrite
   * visible to later event projections.
   */
  async recordCompaction(
    sessionId: AgentSessionId,
    trace: CompactionTrace,
    counts: { beforeMessageCount: number; afterMessageCount: number },
    messages?: AgentMessage[],
  ): Promise<void> {
    const state = await this.requireState(sessionId);
    if (state.running) throw new Error(`Agent session "${sessionId}" is running`);
    await this.appendEvent(sessionId, {
      type: "session/compacted",
      payload: { trace, ...counts, ...(messages ? { messages } : {}) },
    });
    if (messages) state.messages = [...messages];
  }

  subscribe(sessionId: AgentSessionId, listener: AgentEventListener): () => void {
    const listeners = this.listeners.get(sessionId) ?? new Set<AgentEventListener>();
    listeners.add(listener);
    this.listeners.set(sessionId, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(sessionId);
    };
  }

  async readEvents(
    sessionId: AgentSessionId,
    options: { afterSeq?: number; limit?: number } = {},
  ): Promise<AgentEvent[]> {
    if (!this.sessions.has(sessionId) && !this.loading.has(sessionId)) {
      const [first] = await this.store.read(sessionId, { limit: 1 });
      if (!first) return [];
    }
    await this.requireState(sessionId);
    return this.readDurableEvents(sessionId, options);
  }

  /** Reconcile cold state without waking a driver or contacting a provider. */
  async readRunOutcome(sessionId: AgentSessionId, selector: AgentRunSelector): Promise<AgentRunOutcome | null> {
    if (!this.sessions.has(sessionId) && !this.loading.has(sessionId)) {
      const [first] = await this.store.read(sessionId, { limit: 1 });
      if (!first) return null;
    }
    const state = await this.requireState(sessionId);
    const activity = state.activity;
    const wasRunning = state.running;
    const events = (await this.store.read(sessionId)).filter(
      (event) => event.type !== "assistant/chunk",
    );
    const run = "runId" in selector
      ? findAgentRun(events, selector.runId!)
      : findAgentRunByPrompt(events, selector.promptId!);
    if (!run) return null;
    // If execution overlaps this read, trust a committed terminal receipt,
    // but do not infer an idle/unknown run from a snapshot taken mid-flight.
    return projectAgentRunOutcome(events, run.runId, wasRunning || state.running || state.activity !== activity);
  }

  /** Inspect persisted events without loading the session or reconciling its turn. */
  async inspectEvents(
    sessionId: AgentSessionId,
    options: { afterSeq?: number; limit?: number } = {},
  ): Promise<{ events: AgentEvent[]; running: boolean; assistantStream: AgentAssistantStreamBaseline }> {
    for (;;) {
      const opening = this.assistantStreams.get(sessionId)?.snapshot() ?? { revision: 0 };
      const events = await this.readDurableEvents(sessionId, options);
      const assistantStream = this.assistantStreams.get(sessionId)?.snapshot() ?? { revision: 0 };
      if (opening.revision !== assistantStream.revision) continue;
      const attemptId = assistantStream.activeAttempt?.attemptId;
      if (attemptId && events.some((event) => (event.type === "assistant/message" || event.type === "assistant/attempt")
        && event.payload.attemptId === attemptId)) continue;
      return { events, running: this.sessions.get(sessionId)?.running ?? false, assistantStream };
    }
  }

  private async readDurableEvents(
    sessionId: AgentSessionId,
    options: { afterSeq?: number; limit?: number },
  ): Promise<AgentEvent[]> {
    const limit = options.limit === undefined ? Infinity : Math.max(0, options.limit);
    if (limit === 0) return [];
    const events: AgentEvent[] = [];
    let afterSeq = options.afterSeq ?? 0;
    while (events.length < limit) {
      const batchSize = Number.isFinite(limit) ? Math.max(256, limit - events.length) : undefined;
      const batch = await this.store.read(sessionId, { afterSeq, ...(batchSize === undefined ? {} : { limit: batchSize }) });
      if (batch.length === 0) break;
      events.push(...batch.filter((event) => event.type !== "assistant/chunk" && event.type !== "agent/pre-step" && event.durable !== false));
      afterSeq = batch[batch.length - 1].seq;
      if (batchSize === undefined || batch.length < batchSize) break;
    }
    return events.slice(0, limit);
  }

  /**
   * Stops any active turn, deletes the durable event log, and clears all
   * in-memory state for this session. Returns false for an unknown session.
   */
  async deleteSession(sessionId: AgentSessionId): Promise<boolean> {
    const state = this.sessions.get(sessionId) ?? await this.loading.get(sessionId);
    if (!state) {
      const events = (await this.store.read(sessionId, { limit: 1 })).filter(
        (event) => event.type !== "assistant/chunk",
      );
      if (events.length === 0) return false;
    } else {
      await this.cancel(sessionId, { reason: "session deleted" });
      await this.whenIdle(sessionId);
    }

    await this.store.delete(sessionId);
    this.sessions.delete(sessionId);
    this.loading.delete(sessionId);
    this.sessionTools.delete(sessionId);
    this.assistantStreams.delete(sessionId);
    this.listeners.delete(sessionId);
    return true;
  }

  listTools(sessionId?: AgentSessionId) {
    return this.toolsFor(sessionId).schemas();
  }

  private createPrompt(
    content: string,
    options: PromptOptions,
    startsRun = false,
    tools = this.tools,
  ): AgentPrompt {
    const normalized = content.trim();
    if (!normalized && !options.images?.length) throw new Error("Agent prompt cannot be empty");
    const id = this.idFactory();
    return {
      id,
      content: normalized,
      ...(options.images?.length ? { images: options.images } : {}),
      ...(options.userContext ? { userContext: options.userContext } : {}),
      config: options.model,
      ...(options.system ? { system: options.system } : {}),
      ...(options.catalogSkills?.length
        ? { catalogSkills: options.catalogSkills }
        : {}),
      ...(startsRun ? { toolSchemaFingerprint: fingerprintAgentToolSchemas(tools.schemas()) } : {}),
      ...(startsRun ? { run: {
        runId: options.run?.runId ?? id,
        source: options.run?.source ?? "chat",
        ...(options.run?.parentRunId ? { parentRunId: options.run.parentRunId } : {}),
        ...(options.run?.expertTeamId ? { expertTeamId: options.run.expertTeamId } : {}),
        ...(options.run?.expertTeamName ? { expertTeamName: options.run.expertTeamName } : {}),
        ...(options.run?.teamRunId ? { teamRunId: options.run.teamRunId } : {}),
        ...(options.run?.deliveryId ? { deliveryId: options.run.deliveryId } : {}),
        ...(options.run?.taskFingerprint ? { taskFingerprint: options.run.taskFingerprint } : {}),
        ...(options.run?.unattended ? { unattended: true } : {}),
      } } : {}),
    };
  }

  private async wakeDriver(state: SessionState): Promise<void> {
    if (state.running) {
      state.wakeRequested = true;
      return;
    }
    state.running = true;
    state.wakeRequested = false;
    state.discardClaimed = false;
    state.controller = new AbortController();
    await this.appendEvent(state.sessionId, {
      type: "agent/status",
      payload: { status: "running" },
    });
    const activity = this.drive(state).finally(async () => {
      state.running = false;
      state.controller = undefined;
      await this.appendEvent(state.sessionId, {
        type: "agent/status",
        payload: { status: "idle" },
      });
      // Pending input left by a failed turn waits for the next explicit wake
      // (followup or run recovery). Auto-retrying the same failing
      // turn here would loop indefinitely.
      const shouldWake = state.wakeRequested;
      state.wakeRequested = false;
      if (shouldWake) {
        void this.wakeDriver(state).catch(() => undefined);
      }
    });
    state.activity = activity;
    await Promise.resolve();
  }

  private async drive(state: SessionState): Promise<void> {
    while (state.inbox.hasPending) {
      const controller = state.controller;
      if (!controller) throw new Error(`Agent session "${state.sessionId}" lost its driver`);
      const admitted = await this.runTurn(state, controller.signal);
      if (controller.signal.aborted) break;
      if (!admitted) break;
    }
  }

  private async runTurn(state: SessionState, signal: AbortSignal): Promise<boolean> {
    // Recheck at the next opening in case a previous turn's cleanup failed.
    await state.inbox.discardSteering();
    const tools = this.toolsFor(state.sessionId);
    const noTools = new AgentToolRegistry();
    const repeatGuard = new ToolRepeatGuard();
    const turn = state.lastTurn + 1;
    state.lastTurn = turn;
    await this.appendEvent(state.sessionId, {
      type: "turn/started",
      payload: { turn },
    });

    const claimed: AgentPrompt[] = [];
    const admittedRuns: AgentPrompt[] = [];
    /** Only the prefix of prompts with committed user/message events was admitted. */
    let admittedPrompts = 0;
    const usage = emptyAgentUsage();
    let turnReason: AgentTurnEndReason = { kind: "completed" };
    let finalText = "";
    let finalReasoning = "";
    let target: AgentInboxTarget = "next-turn";
    let turnConfig: AgentModelConfig | undefined;
    let turnSystem: string | undefined;
    let promptCatalogSkills: import("../adapters/types").SkillUsageRecord[] = [];
    let turnUnattended = false;
    let hasUnknownToolOutcome = false;
    let forceFinalResponse = false;
    let forcedFinalToolCallBatches = 0;
    const webToolUsage: Record<string, number> = {};
    let webNoResultStreak = 0;

    try {
      for (let step = 1; step <= this.maxStepsPerTurn; step += 1) {
        signal.throwIfAborted();
        const stepPrompts = await state.inbox.claim(target, () => {
          if (step === this.maxStepsPerTurn) state.acceptingSteerTurn = undefined;
        });
        claimed.push(...stepPrompts);
        signal.throwIfAborted();
        // A step after a tool call has no new inbox input: its next model
        // request is driven by the durable tool/result messages. Only an
        // empty *opening* batch means there is no turn work to start.
        if (step === 1 && stepPrompts.length === 0) break;
        state.acceptingSteerTurn = step < this.maxStepsPerTurn ? turn : undefined;

        if (stepPrompts.length > 0) {
          turnConfig = structuredClone(stepPrompts[0].config);
          if (!state.contextRefresh && stepPrompts[0].system !== undefined) {
            state.system = stepPrompts[0].system;
            state.contextSections = [{ id: "system", text: stepPrompts[0].system, source: "client" }];
          }
          turnSystem = state.system;
          promptCatalogSkills = [
            ...state.catalogSkills,
            ...stepPrompts.flatMap((prompt) => prompt.catalogSkills ?? []),
          ];
        }
        const stepTools = (forceFinalResponse ? noTools : tools).capture();
        const promptProviders = this.promptProviders.capture();
        if (!turnConfig) {
          throw new Error(`Agent turn ${turn} has no prompt model configuration`);
        }
        const preparedCall = await this.model.prepareCall?.(deepFreezeSnapshot(structuredClone(turnConfig)), signal);
        signal.throwIfAborted();
        const projectedMessages = state.messages;
        const contextMessages = projectedMessages.filter((message) => !isRuntimeContextMessage(message));
        const pendingMessages: AgentMessage[] = stepPrompts.map((prompt) => ({
          id: prompt.id,
          role: "user",
          ...(prompt.userContext ? { userContext: prompt.userContext } : {}),
          content: [
            ...(prompt.images?.length
              ? prompt.images.map((image) => ({ type: "image" as const, image }))
              : []),
            ...(prompt.content ? [{ type: "text" as const, text: prompt.content }] : []),
          ],
          createdAt: this.now(),
        }));
        let refreshedContext: StepContext | undefined;
        if (state.contextRefresh) {
          const key = `${turn}/${step}`;
          const requestId = crypto.randomUUID();
          const waiter = this.deferred<StepContext>();
          state.contextWaiters.set(key, { requestId, signal, deferred: waiter });
          const abortContext = () => waiter.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
          signal.addEventListener("abort", abortContext, { once: true });
          const timeout = setTimeout(() => waiter.reject(new Error(`Context refresh timed out for step ${step}`)), 30_000);
          try {
            signal.throwIfAborted();
            this.publishTransient({
              seq: 0,
              sessionId: state.sessionId,
              at: this.now(),
              type: "agent/pre-step",
              durable: false,
              payload: { requestId, turn, step, messages: structuredClone([...contextMessages, ...pendingMessages]), config: structuredClone(turnConfig) },
            });
            const refreshed = await waiter.promise;
            signal.throwIfAborted();
            refreshedContext = refreshed;
          } finally {
            state.contextWaiters.delete(key);
            signal.removeEventListener("abort", abortContext);
            clearTimeout(timeout);
          }
        }
        if (refreshedContext || promptProviders.active || state.contextSections.some((section) => section.source?.startsWith("provider:"))) {
          const providerInput = refreshedContext?.sections
            ?? (refreshedContext?.system !== undefined
              ? [{ id: "system", text: refreshedContext.system }]
              : refreshedContext ? [] : state.contextSections.length
                ? state.contextSections : turnSystem ? [{ id: "system", text: turnSystem }] : []);
          const sections = await promptProviders.assemble({
            sessionId: state.sessionId,
            cwd: state.cwd,
            turn,
            step,
            config: deepFreezeSnapshot(structuredClone(turnConfig)),
            messages: deepFreezeSnapshot(structuredClone([...contextMessages, ...pendingMessages])),
            tools: deepFreezeSnapshot(stepTools.schemas()),
            signal,
          }, providerInput, state.contextSections);
          signal.throwIfAborted();
          const changes = contextSectionChanges(state.contextSections, sections);
          const event = await this.appendEvent(state.sessionId, {
            type: "session/context",
            payload: {
              ...(refreshedContext?.requestId ? { requestId: refreshedContext.requestId } : {}),
              turn,
              step,
              system: renderContextSections(sections),
              sections,
              ...(state.contextSeq !== undefined ? { replacesSeq: state.contextSeq } : {}),
              changes,
              ...(refreshedContext
                ? { catalogSkills: refreshedContext.catalogSkills ?? [] }
                : state.catalogSkills.length ? { catalogSkills: state.catalogSkills } : {}),
            },
          });
          state.contextSeq = event.seq;
          state.contextSections = sections;
          state.system = renderContextSections(sections);
          if (refreshedContext) state.catalogSkills = refreshedContext.catalogSkills ?? [];
          turnSystem = state.system;
          promptCatalogSkills = state.catalogSkills;
        }
        const runtimeContextMessage = buildRuntimeContextMessage(
          state.contextSections,
          projectedMessages,
          `${state.sessionId}:runtime-context:${turn}:${step}`,
          this.now(),
          state.runtimeContextCommitted,
        );
        const retainedRuntimeContext = runtimeContextMessage
          ?? [...projectedMessages].reverse().find(isRuntimeContextMessage);
        if (forceFinalResponse) turnSystem = [turnSystem, REPEAT_TOOL_WARNING].filter(Boolean).join("\n\n");
        let context = prepareAgentContext({
          messages: [
            ...projectedMessages,
            ...pendingMessages,
            ...(runtimeContextMessage ? [runtimeContextMessage] : []),
          ],
          system: turnSystem,
          tools: stepTools.schemas(),
          contextWindow: turnConfig.maxContextWindow,
          usageAnchor: state.contextUsageAnchor,
          mode: "pressure",
          reservedCompletionTokens: turnConfig.maxTokens,
          protectedMessageIds: [
            ...claimed.map((prompt) => prompt.id),
            ...(retainedRuntimeContext ? [retainedRuntimeContext.id] : []),
          ],
        });
        if (context.prunedResults > 0 || context.droppedMessages > 0) {
          const transientMessageIds = new Set([
            ...pendingMessages.map((message) => message.id),
            ...(runtimeContextMessage ? [runtimeContextMessage.id] : []),
            ...(context.droppedMessages > 0 ? [COMPACTION_NOTICE_ID] : []),
          ]);
          const compactedHistory = context.messages.filter((message) => !transientMessageIds.has(message.id));
          const trace: import("../chat/compactionTrace").CompactionTrace = {
            id: `agent-context-${state.sessionId}-${turn}-${step}`,
            at: this.now(),
            trigger: "auto",
            method: context.droppedMessages > 0 ? "token-budget" : "truncate",
            state: "applied",
            removedCount: Math.max(1, context.droppedMessages + context.prunedResults),
            beforeTokens: context.beforeTokens,
            afterTokens: context.estimatedTokens,
          };
          await this.appendEvent(state.sessionId, {
            type: "session/compacted",
            payload: {
              trace,
              beforeMessageCount: projectedMessages.length,
              afterMessageCount: compactedHistory.length,
              messages: compactedHistory,
            },
          });
          state.messages = compactedHistory;
        }
        signal.throwIfAborted();
        await this.appendEvent(state.sessionId, {
          type: "step/started",
          payload: { turn, step },
        });
        let stepEnd: AgentStepEndReason = { kind: "completed" };
        let lastEventSeqBeforeResponse = 0;
        try {
          for (const [index, prompt] of stepPrompts.entries()) {
            signal.throwIfAborted();
            await this.appendEvent(state.sessionId, {
              type: "user/message",
              payload: { turn, step, message: pendingMessages[index] },
            });
            state.inbox.admit(prompt.id);
            admittedPrompts += 1;
            if (prompt.run) {
              admittedRuns.push(prompt);
              turnUnattended ||= prompt.run.unattended === true;
              await this.appendEvent(state.sessionId, {
                type: "run/started",
                payload: { ...prompt.run, promptId: prompt.id, turn },
              });
            }
          }
          if (runtimeContextMessage) {
            await this.appendEvent(state.sessionId, {
              type: "runtime/context",
              payload: { turn, step, message: runtimeContextMessage },
            });
          }
          signal.throwIfAborted();
          context.messages = [...state.messages];
          await this.appendEvent(state.sessionId, {
            type: "request/header",
            payload: {
              turn,
              config: turnConfig,
              ...(turnSystem ? { system: turnSystem } : {}),
              systemContextFingerprint: fingerprintAgentContext(turnSystem),
              toolSchemaFingerprint: fingerprintAgentToolSchemas(stepTools.schemas()),
              requestFingerprint: fingerprintAgentContext(JSON.stringify({
                config: turnConfig,
                system: turnSystem,
                tools: stepTools.schemas(),
                messages: context.messages,
              })),
              messageCount: context.messages.length,
              ...(promptCatalogSkills.length ? { catalogSkills: promptCatalogSkills } : {}),
              tools: stepTools.schemas().map((tool) => tool.name),
              context: {
                estimatedTokens: context.estimatedTokens,
                heuristicTokens: context.heuristicTokens,
                budgetTokens: context.budgetTokens,
                mode: "pressure",
                reservedCompletionTokens: context.reservedCompletionTokens,
                prunedToolResults: context.prunedResults,
                droppedMessages: context.droppedMessages,
              },
            },
          });
          signal.throwIfAborted();
          const events = (await this.store.read(state.sessionId)).filter(
            (event) => event.type !== "assistant/chunk",
          );
          lastEventSeqBeforeResponse = events.length > 0 ? events[events.length - 1].seq : 0;
          let collected: CollectedModelResponse;
          let overflowRetries = 0;
          while (true) {
            try {
              collected = await this.collectModelResponse({
                sessionId: state.sessionId,
                turn,
                step,
                messages: context.messages,
                system: turnSystem,
                config: turnConfig,
                signal,
                tools: stepTools,
                preparedCall,
              });
              break;
            } catch (error: unknown) {
              if (signal.aborted || !isContextWindowExceededError(error) || overflowRetries >= 1) throw error;
              const overflowContext = prepareAgentContext({
                messages: state.messages,
                system: turnSystem,
                tools: stepTools.schemas(),
                contextWindow: turnConfig.maxContextWindow,
                usageAnchor: state.contextUsageAnchor,
                mode: "context-overflow",
                reservedCompletionTokens: turnConfig.maxTokens,
                protectedMessageIds: [
                  ...claimed.map((prompt) => prompt.id),
                  ...(retainedRuntimeContext ? [retainedRuntimeContext.id] : []),
                ],
              });
              const compactedHistory = overflowContext.messages;
              if ((overflowContext.droppedMessages === 0 && overflowContext.prunedResults === 0)
                || overflowContext.heuristicTokens >= context.heuristicTokens) throw error;
              const trace: import("../chat/compactionTrace").CompactionTrace = {
                id: `agent-context-overflow-${state.sessionId}-${turn}-${step}`,
                at: this.now(),
                trigger: "auto",
                method: overflowContext.droppedMessages > 0 ? "token-budget" : "truncate",
                state: "applied",
                removedCount: Math.max(1, overflowContext.droppedMessages + overflowContext.prunedResults),
                beforeTokens: overflowContext.beforeTokens,
                afterTokens: overflowContext.estimatedTokens,
              };
              await this.appendEvent(state.sessionId, {
                type: "session/compacted",
                payload: {
                  trace,
                  beforeMessageCount: state.messages.length,
                  afterMessageCount: compactedHistory.length,
                  messages: compactedHistory,
                },
              });
              state.messages = compactedHistory;
              context = overflowContext;
              overflowRetries += 1;
              await this.appendEvent(state.sessionId, {
                type: "request/header",
                payload: {
                  turn,
                  config: turnConfig,
                  ...(turnSystem ? { system: turnSystem } : {}),
                  systemContextFingerprint: fingerprintAgentContext(turnSystem),
                  toolSchemaFingerprint: fingerprintAgentToolSchemas(stepTools.schemas()),
                  requestFingerprint: fingerprintAgentContext(JSON.stringify({
                    config: turnConfig,
                    system: turnSystem,
                    tools: stepTools.schemas(),
                    messages: context.messages,
                  })),
                  messageCount: context.messages.length,
                  ...(promptCatalogSkills.length ? { catalogSkills: promptCatalogSkills } : {}),
                  tools: stepTools.schemas().map((tool) => tool.name),
                  context: {
                    estimatedTokens: context.estimatedTokens,
                    heuristicTokens: context.heuristicTokens,
                    budgetTokens: context.budgetTokens,
                    mode: "context-overflow",
                    reservedCompletionTokens: context.reservedCompletionTokens,
                    prunedToolResults: context.prunedResults,
                    droppedMessages: context.droppedMessages,
                  },
                },
              });
            }
          }
          addAgentUsage(usage, collected.rawUsage);
          if (collected.rawUsage?.promptTokens !== undefined) {
            state.contextUsageAnchor = {
              promptTokens: collected.rawUsage.promptTokens,
              estimatedTokens: context.heuristicTokens,
            };
          }
          await collected.live.settle("assistant/message", () => this.appendEvent(state.sessionId, {
            type: "assistant/message",
            payload: {
              turn,
              step,
              message: collected.message,
              attemptId: collected.live.attemptId,
              streamRecords: collected.live.records(),
              ...(collected.rawUsage ? { usage: collected.rawUsage } : {}),
            },
          }));

          finalText = textBlocks(collected.message) || finalText;
          finalReasoning = reasoningBlocks(collected.message) || finalReasoning;

          if (collected.finish.kind === "max-tokens") {
            stepEnd = { kind: "max-tokens" };
            turnReason = { kind: "max-tokens" };
          } else if (collected.finish.kind === "stop") {
            stepEnd = { kind: "completed" };
          } else {
            const calls = collected.finish.calls;
            const budgetStops = calls.filter((call) => WEB_TOOL_BUDGETS[call.name] !== undefined
              && (webToolUsage[call.name] ?? 0) >= WEB_TOOL_BUDGETS[call.name]!);
            const dispatchableCalls = calls.filter((call) => !budgetStops.some((stop) => stop.id === call.id));
            const repeated = repeatGuard.shouldStop(dispatchableCalls);
            if (budgetStops.length > 0) {
              forceFinalResponse = true;
              state.system = [state.system, WEB_TOOL_BUDGET_WARNING].filter(Boolean).join("\n\n");
              turnSystem = state.system;
            }
            if (repeated || forceFinalResponse) {
              forcedFinalToolCallBatches += Number(forceFinalResponse);
              const reason = budgetStops.length > 0
                ? "本轮 Web 搜索调用已达上限，已停止继续搜索。请基于已取得的资料回答，并标明未核实信息。"
                : repeated
                  ? REPEAT_TOOL_STOP_NOTE
                  : webNoResultStreak >= WEB_SEARCH_NO_RESULT_LIMIT
                    ? "连续搜索没有获得可用结果，已停止继续搜索。请说明现有资料的不足，以及需要补充的信息。"
                    : "正在生成最终答复，后续工具调用已停止。请基于已取得的信息回答。";
              stepEnd = { kind: "tools", count: calls.length };
              for (const call of calls) {
                await this.appendToolResult(state.sessionId, turn, step, call, {
                  content: reason,
                  isError: true,
                }, "policy-stopped");
              }
              if (forcedFinalToolCallBatches >= 2) {
                if (!textBlocks(collected.message).trim() && !finalText.trim()) {
                  finalText = budgetStops.length > 0
                    ? "本轮搜索已停止，现有结果不足以可靠回答该问题。可以提供更具体的实体、地区或指定来源后重试。"
                    : webNoResultStreak >= WEB_SEARCH_NO_RESULT_LIMIT
                      ? "连续搜索没有获得可用结果，因此无法可靠回答该问题。可以提供更具体的关键词或指定来源后重试。"
                      : "重复调用已停止，现有资料不足以可靠回答该问题。可以调整问题或补充所需信息后重试。";
                  const finalMessage: AgentMessage = {
                    id: this.idFactory(),
                    role: "assistant",
                    content: [{ type: "text", text: finalText }],
                    createdAt: this.now(),
                  };
                  await this.appendEvent(state.sessionId, {
                    type: "assistant/message",
                    payload: { turn, step, message: finalMessage },
                  });
                }
                stepEnd = { kind: "completed" };
                turnReason = { kind: "completed" };
              } else if (repeated) {
                forceFinalResponse = true;
                state.system = [state.system, REPEAT_TOOL_WARNING, REPEAT_TOOL_STOP_NOTE].filter(Boolean).join("\n\n");
                turnSystem = state.system;
              }
            } else if (dispatchableCalls.length === 0) {
              stepEnd = { kind: "tools", count: calls.length };
            } else {
              const toolBatch = await this.executeToolCalls(
                state.sessionId,
                turn,
                step,
                calls,
                signal,
                stepTools,
                  turnUnattended,
                );
                hasUnknownToolOutcome ||= toolBatch.hasUnknownOutcome;
                signal.throwIfAborted();
                if (toolBatch.hasUnknownOutcome) {
                  stepEnd = { kind: "failed", code: "TOOL_OUTCOME_UNKNOWN", message: "工具执行结果待核对，未继续派发或重试。" };
                  turnReason = stepEnd;
                } else if (toolBatch.cancelled) {
                  stepEnd = { kind: "aborted", message: "工具在派发前已取消。" };
                  turnReason = stepEnd;
                } else {
                  stepEnd = { kind: "tools", count: calls.length };
                  if (toolBatch.concluded) turnReason = { kind: "completed" };
                  const events = (await this.store.read(state.sessionId, { afterSeq: lastEventSeqBeforeResponse }))
                    .filter((event) => event.type !== "assistant/chunk");
                  const results = new Map(events.flatMap((event) => event.type === "tool/result"
                    && event.payload.turn === turn && event.payload.step === step
                    ? [[event.payload.callId, {
                        content: textBlocks(event.payload.message),
                        isError: event.payload.isError,
                      }] as const]
                    : []));
                  for (const call of dispatchableCalls) {
                    if (WEB_TOOL_BUDGETS[call.name] !== undefined) {
                      webToolUsage[call.name] = (webToolUsage[call.name] ?? 0) + 1;
                    }
                  }
                  const webResults = dispatchableCalls.filter((call) => WEB_TOOL_BUDGETS[call.name] !== undefined)
                    .map((call) => ({ call, result: results.get(call.id) ?? { content: "", isError: false } }));
                  if (webResults.some(({ result }) => result.isError || isWebSearchResultEmpty(result.content))) {
                    webNoResultStreak += 1;
                  } else if (webResults.length > 0) {
                    webNoResultStreak = 0;
                  }
                  if (webNoResultStreak >= WEB_SEARCH_NO_RESULT_LIMIT) {
                    forceFinalResponse = true;
                    state.system = [state.system, WEB_SEARCH_NO_RESULT_WARNING].filter(Boolean).join("\n\n");
                    turnSystem = state.system;
                  }
                  const shouldWarn = repeatGuard.record(dispatchableCalls, dispatchableCalls.map((call) => results.get(call.id) ?? { content: "" }));
                  if (shouldWarn) {
                    forceFinalResponse = true;
                  }
                }
              }
            }
        } catch (error: unknown) {
          if (signal.aborted) {
            stepEnd = {
              kind: "aborted",
              ...(typeof signal.reason === "string" ? { message: signal.reason } : {}),
            };
          } else {
            stepEnd = {
              kind: "failed",
              code: "RUNTIME_ERROR",
              message: error instanceof Error ? error.message : String(error),
            };
          }
          await this.completeStep(state.sessionId, turn, step, stepEnd);
          throw error;
        }

        await this.completeStep(state.sessionId, turn, step, stepEnd);
        if (stepEnd.kind === "max-tokens" || stepEnd.kind === "failed" || stepEnd.kind === "aborted") break;
        if (
          stepEnd.kind === "completed"
          && !await state.inbox.hasNextStepOrClose(() => { state.acceptingSteerTurn = undefined; })
        ) {
          break;
        }
        if (step === this.maxStepsPerTurn) {
          turnReason = {
            kind: "failed",
            code: "STEP_LIMIT",
            message: `本轮任务超过 ${this.maxStepsPerTurn} 步工具调用上限，已停止。请基于已有结果继续，或缩小问题范围。`,
          };
        }
        target = "next-step";
      }
    } catch (error: unknown) {
      if (signal.aborted) {
        turnReason = {
          kind: "aborted",
          ...(typeof signal.reason === "string" ? { message: signal.reason } : {}),
        };
      } else {
        turnReason = {
          kind: "failed",
          code: "RUNTIME_ERROR",
          message: error instanceof Error ? error.message : String(error),
        };
      }
    } finally {
      state.acceptingSteerTurn = undefined;
      if (turnReason.kind === "failed") {
        await state.inbox.preserveSteeringAsFollowup(turn);
      } else {
        await state.inbox.discardSteering(turn);
      }
      await this.appendEvent(state.sessionId, {
        type: "turn/completed",
        payload: { turn, reason: turnReason },
      });
      const runStatus = hasUnknownToolOutcome
        ? "outcome_unknown"
        : turnReason.kind === "completed" || turnReason.kind === "max-tokens"
          ? "completed"
          : turnReason.kind === "aborted"
            ? "cancelled"
            : "failed";
      for (const prompt of admittedRuns) {
        if (!prompt.run) continue;
        await this.appendEvent(state.sessionId, {
          type: "run/settled",
          payload: {
            runId: prompt.run.runId,
            promptId: prompt.id,
            turn,
            status: runStatus,
            reason: turnReason,
          },
        });
      }
      // Match the Harness recovery boundary: return prompts claimed for
      // steps that never admitted them. A cancel that explicitly clears the
      // inbox must not resurrect its discarded input.
      const recoverable = state.discardClaimed
        ? []
        : claimed.slice(admittedPrompts).filter((prompt) => prompt.steerTurn === undefined);
      if (state.discardClaimed && claimed.length > admittedPrompts) {
        await this.settleCancelledRuns(
          state.sessionId,
          claimed.slice(admittedPrompts),
          turnReason.kind === "aborted" ? turnReason.message ?? "cancelled before execution" : "cancelled before execution",
        );
      } else if (recoverable.length > 0) {
        await this.restoreClaimedPrompts(state, recoverable);
      }
    }
    // Avoid starting an empty driver when the current activity drained the inbox.
    if (!state.inbox.hasPending) {
      state.wakeRequested = false;
    }

    const result: AgentTurnResult = {
      sessionId: state.sessionId,
      turn,
      promptIds: claimed.map((prompt) => prompt.id),
      content: finalText,
      reasoning: finalReasoning,
      usage,
      reason: turnReason,
    };
    for (const prompt of claimed) {
      const waiter = state.waiters.get(prompt.id);
      if (!waiter) continue;
      state.waiters.delete(prompt.id);
      waiter.resolve(result);
    }
    return turnReason.kind !== "failed";
  }

  private async restoreClaimedPrompts(
    state: SessionState,
    prompts: readonly AgentPrompt[],
  ): Promise<void> {
    try {
      await state.inbox.restore(prompts);
    } catch (error: unknown) {
      // A failed restore must not strand callers waiting for prompts that can
      // no longer be claimed from the durable queue.
      this.rejectQueued(state, prompts, error);
      throw error;
    }
    this.rejectQueued(
      state,
      prompts,
      new Error("agent turn failed before the prompt was admitted"),
    );
  }

  private async settleCancelledRuns(
    sessionId: AgentSessionId,
    prompts: readonly AgentPrompt[],
    message: string,
  ): Promise<void> {
    for (const prompt of prompts) {
      if (!prompt.run) continue;
      await this.appendEvent(sessionId, {
        type: "run/settled",
        payload: {
          runId: prompt.run.runId,
          promptId: prompt.id,
          status: "cancelled",
          reason: { kind: "aborted", message },
        },
      });
    }
  }

  private async collectModelResponse(options: {
    sessionId: string;
    turn: number;
    step: number;
    messages: AgentMessage[];
    system?: string;
    config: AgentModelConfig;
    signal: AbortSignal;
    tools: AgentToolRegistry;
    preparedCall?: PreparedModelCall;
  }): Promise<CollectedModelResponse> {
    const request = Object.freeze({
      sessionId: options.sessionId,
      turn: options.turn,
      step: options.step,
      messages: deepFreezeSnapshot(structuredClone(options.messages)),
      ...(options.system ? { system: options.system } : {}),
      tools: deepFreezeSnapshot(options.tools.schemas()),
      config: deepFreezeSnapshot(structuredClone(options.config)),
      signal: options.signal,
    });
    const content: AgentContentBlock[] = [];
    const stream: import("./events").AgentStreamChunk[] = [];
    const attemptId = this.idFactory();
    let assistantStream = this.assistantStreams.get(options.sessionId);
    if (!assistantStream) {
      assistantStream = new AgentAssistantStreamState((frame) => this.publishTransient({
        seq: 0, sessionId: options.sessionId, at: this.now(), type: "assistant/stream", durable: false, payload: frame,
      }));
      this.assistantStreams.set(options.sessionId, assistantStream);
    }
    const events = await this.store.read(options.sessionId);
    const live = assistantStream.start(attemptId, options.turn, options.step, events[events.length - 1]?.seq ?? 0);
    let text = "";
    let reasoning = "";
    let rawUsage: import("./types").AgentTokenUsage | undefined;
    let finish: ModelFinishReason | undefined;
    let activeRetry: ModelRetry | undefined;

    const appendRetry = (retry: ModelRetry) => this.appendEvent(options.sessionId, {
      type: "model/retry",
      payload: {
        turn: options.turn,
        step: options.step,
        attempt: retry.attempt,
        delayMs: retry.delayMs,
        reason: retry.reason,
        phase: retry.phase,
      },
    });

    const appendAttempt = (error?: unknown, interrupted = false) => live.settle("assistant/attempt", () => this.appendEvent(options.sessionId, {
      type: "assistant/attempt",
      payload: {
        turn: options.turn,
        step: options.step,
        attemptId,
        stream: [...stream],
        streamRecords: live.records(),
        ...(rawUsage ? { usage: rawUsage } : {}),
        ...(error ? { error: { message: error instanceof Error ? error.message : String(error) } } : {}),
        ...(interrupted ? { interrupted: true } : {}),
      },
    }));

    try {
      for await (const event of (options.preparedCall ?? this.model).stream(request)) {
        live.push(event, this.now());
        if (event.type === "retry") {
          await appendRetry(event);
          activeRetry = event.phase === "scheduled" || event.phase === "started" ? event : undefined;
          continue;
        }
        options.signal.throwIfAborted();
        switch (event.type) {
          case "text-delta":
            text += event.text;
            stream.push(event);
            this.appendChunk(options, { type: "text-delta", text: event.text });
            break;
          case "reasoning-delta":
            reasoning += event.text;
            stream.push(event);
            this.appendChunk(options, { type: "reasoning-delta", text: event.text });
            break;
          case "usage":
            rawUsage = event.usage;
            break;
          case "finish":
            finish = event.reason;
            break;
        }
      }
      options.signal.throwIfAborted();
    } catch (error: unknown) {
      if (activeRetry) await appendRetry({ ...activeRetry, phase: options.signal.aborted ? "interrupted" : "failed" });
      if (options.signal.aborted && (text || reasoning)) {
        const interruptedContent: AgentContentBlock[] = [];
        if (reasoning) interruptedContent.push({ type: "reasoning", text: reasoning });
        if (text) interruptedContent.push({ type: "text", text });
        await live.settle("assistant/message", () => this.appendEvent(options.sessionId, {
          type: "assistant/message",
          payload: {
            turn: options.turn,
            step: options.step,
            message: this.message("assistant", interruptedContent, {
              provider: options.config.provider,
              model: options.config.model,
            }),
            attemptId,
            streamRecords: live.records(),
            ...(rawUsage ? { usage: rawUsage } : {}),
            interrupted: true,
          },
        }));
      } else {
        await appendAttempt(error, options.signal.aborted);
      }
      throw error;
    }
    if (!finish) {
      const error = new Error("Model stream ended without a finish event");
      await appendAttempt(error);
      throw error;
    }

    if (reasoning) content.push({ type: "reasoning", text: reasoning });
    if (text) content.push({ type: "text", text });
    for (const call of finish.kind === "tool-calls" ? finish.calls : []) {
      content.push({ type: "tool-call", call });
    }
    return {
      message: this.message("assistant", content, {
        provider: options.config.provider,
        model: options.config.model,
      }),
      finish,
      live,
      ...(rawUsage ? { rawUsage } : {}),
    };
  }

  private appendChunk(
    options: { sessionId: string; turn: number; step: number },
    chunk: Extract<ModelStreamEvent, { type: "text-delta" | "reasoning-delta" }>,
  ): void {
    const event: AgentEvent = {
      seq: 0,
      sessionId: options.sessionId as AgentSessionId,
      at: this.now(),
      type: "assistant/chunk",
      durable: false,
      payload: {
        turn: options.turn,
        step: options.step,
        chunk,
      },
    } as AgentEvent;
    this.publishTransient(event);
  }

  private publishTransient(event: AgentEvent): void {
    for (const listener of this.listeners.get(event.sessionId) ?? []) {
      try {
        listener(event);
      } catch {
        // A projection subscriber must not corrupt the durable stream.
      }
    }
  }


  /**
   * Runs a model-ordered tool batch with a rolling bounded pool. Parallel-safe
   * calls start as soon as a slot opens, while exclusive calls retain their
   * barrier. Results are committed in the order the model supplied the calls,
   * even when execution finishes out of order.
   */
  private async executeToolCalls(
    sessionId: string,
    turn: number,
    step: number,
    calls: AgentToolCall[],
    signal: AbortSignal,
    tools: AgentToolRegistry,
    unattended?: boolean,
  ): Promise<{ concluded: boolean; hasUnknownOutcome: boolean; cancelled: boolean }> {
    if (isMixedClarificationBatch(calls)) {
      for (const call of calls) {
        signal.throwIfAborted();
        await this.appendToolCall(sessionId, turn, step, call);
        await this.appendToolResult(sessionId, turn, step, call, {
          content: MIXED_CLARIFICATION_RESULT,
        });
      }
      return { concluded: false, hasUnknownOutcome: false, cancelled: false };
    }

    type ToolOutcome =
      | { kind: "result"; result: ToolExecutionResult }
      | { kind: "unknown-outcome" }
      | { kind: "not-dispatched" };

    const results: (ToolOutcome | undefined)[] = new Array(calls.length);
    const inFlight = new Map<number, Promise<number>>();
    let cursor = 0;
    let stopDispatch = false;
    let exclusiveInFlight = false;
    let committedIndex = 0;
    let concluded = false;
    let hasUnknownOutcome = false;
    let cancelled = false;

    const commitReady = async (): Promise<void> => {
      while (committedIndex < calls.length && results[committedIndex]) {
        const outcome = results[committedIndex]!;
        const call = calls[committedIndex];
        if (outcome.kind === "result") {
          await this.appendToolResult(
            sessionId,
            turn,
            step,
            call,
            outcome.result,
            undefined,
            outcome.result.skillUsage,
          );
          concluded ||= outcome.result.concludesTurn === true;
        } else if (outcome.kind === "unknown-outcome") {
          hasUnknownOutcome = true;
          // A cancelled in-flight tool without a result is not evidence that its
          // side effect stopped. Keep the outcome explicitly unresolved.
          await this.appendToolResult(sessionId, turn, step, call, {
            content: `${signal.aborted ? "已请求停止；" : ""}「${call.name}」的执行结果未知；Omni 没有自动重试或补跑，请核实后再继续。`,
            isError: true,
          }, "unknown-outcome");
        } else {
          cancelled = true;
          await this.appendNotDispatchedToolResult(sessionId, turn, step, call);
        }
        committedIndex += 1;
      }
    };

    try {
      while (cursor < calls.length || inFlight.size > 0) {
        await commitReady();
        while (
          !stopDispatch
          && !signal.aborted
          && !exclusiveInFlight
          && inFlight.size < this.maxParallelToolCalls
          && cursor < calls.length
        ) {
          const call = calls[cursor];
          const mode = await tools.executionMode(call.name, call.arguments);
          if (stopDispatch || signal.aborted) break;
          if (mode === "exclusive" && inFlight.size > 0) break;
          const index = cursor;
          await this.appendToolCall(sessionId, turn, step, call);
          exclusiveInFlight = mode === "exclusive";
          const execution = this.executeTool({ sessionId, turn, step, call, signal, tools, unattended })
            .then((outcome) => {
              results[index] = outcome;
              if (outcome.kind !== "result") stopDispatch = true;
              return index;
            });
          inFlight.set(index, execution);
          cursor += 1;
        }
        if (inFlight.size === 0) break;
        const settledIndex = await Promise.race(inFlight.values());
        inFlight.delete(settledIndex);
        if (exclusiveInFlight) exclusiveInFlight = false;
      }
    } catch (error: unknown) {
      await Promise.allSettled(inFlight.values());
      try {
        await commitReady();
        for (; cursor < calls.length; cursor += 1) {
          results[cursor] = { kind: "not-dispatched" };
        }
        await commitReady();
      } catch (recoveryError: unknown) {
        const aggregateError = new Error("Tool batch failed and its results could not be recorded") as Error & {
          errors: unknown[];
          cause?: unknown;
        };
        aggregateError.cause = error;
        aggregateError.errors = [error, recoveryError];
        throw aggregateError;
      }
      throw error;
    }
    await commitReady();
    for (const call of calls.slice(committedIndex)) {
      cancelled = true;
      await this.appendNotDispatchedToolResult(sessionId, turn, step, call);
    }
    return { concluded, hasUnknownOutcome, cancelled };
  }

  private appendNotDispatchedToolResult(sessionId: string, turn: number, step: number, call: AgentToolCall) {
    return this.appendToolResult(sessionId, turn, step, call, {
      content: `执行中断，「${call.name}」尚未派发；Omni 没有自动重试或补跑。`,
      isError: true,
    }, "not-dispatched");
  }

  private appendToolCall(
    sessionId: string,
    turn: number,
    step: number,
    call: AgentToolCall,
  ): Promise<AgentEventOf<"tool/call">> {
    return this.appendEvent(sessionId, {
      type: "tool/call",
      payload: { turn, step, call },
    });
  }

  private appendToolResult(
    sessionId: string,
    turn: number,
    step: number,
    call: AgentToolCall,
    result: ToolExecutionResult,
    recovery?: AgentEventOf<"tool/result">["payload"]["recovery"],
    skillUsage?: AgentEventOf<"tool/result">["payload"]["skillUsage"],
  ): Promise<AgentEventOf<"tool/result">> {
    const artifacts = Array.isArray(result.artifacts)
      ? result.artifacts.flatMap((artifact) => {
          if (!artifact
            || typeof artifact.id !== "string" || artifact.id.trim().length === 0
            || typeof artifact.title !== "string" || artifact.title.trim().length === 0
            || typeof artifact.type !== "string"
            || (artifact.path != null && typeof artifact.path !== "string")
            || (artifact.url != null && typeof artifact.url !== "string")
            || (artifact.size != null && typeof artifact.size !== "number")) {
            return [];
          }
          return [{
            id: artifact.id,
            projectId: artifact.projectId,
            sessionId: artifact.sessionId,
            type: artifact.type,
            title: artifact.title,
            path: artifact.path ?? null,
            url: artifact.url ?? null,
            content: null,
            size: artifact.size ?? null,
            createdAt: artifact.createdAt,
          } satisfies import("../chat/artifacts").Artifact,
          ];
        })
      : undefined;
    return this.appendEvent(sessionId, {
      type: "tool/result",
      payload: {
        turn,
        step,
        callId: call.id,
        name: call.name,
        isError: result.isError === true,
        ...(skillUsage ? { skillUsage } : {}),
        ...(artifacts?.length ? { artifacts } : {}),
        ...(recovery ? { recovery } : {}),
        message: this.message("tool", [{ type: "text", text: result.content }], {
          callId: call.id,
          name: call.name,
        }),
      },
    });
  }

  private async executeTool(options: {
    sessionId: string;
    turn: number;
    step: number;
    call: AgentToolCall;
    signal: AbortSignal;
    tools: AgentToolRegistry;
    unattended?: boolean;
  }): Promise<{ kind: "result"; result: ToolExecutionResult } | { kind: "unknown-outcome" } | { kind: "not-dispatched" }> {
    if (options.signal.aborted) return { kind: "not-dispatched" };
    const tool = options.tools.get(options.call.name);
    if (!tool) {
      return {
        kind: "result",
        result: { content: `Unknown tool: ${options.call.name}`, isError: true },
      };
    }
    try {
      const toolController = new AbortController();
      const abortTool = () => toolController.abort(options.signal.reason);
      options.signal.addEventListener("abort", abortTool, { once: true });
      if (options.signal.aborted) abortTool();
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      const execution = tool.execute({
        sessionId: options.sessionId,
        cwd: this.sessions.get(options.sessionId)?.cwd,
        turn: options.turn,
        step: options.step,
        call: options.call,
        signal: toolController.signal,
        ...(options.unattended ? { unattended: true } : {}),
      });
      const timeout = tool.timeoutMs && tool.timeoutMs > 0
        ? new Promise<never>((_, reject) => {
            timeoutHandle = setTimeout(() => {
              toolController.abort(new Error("tool timeout"));
              reject(new ToolOutcomeUnknownError(
                `TOOL_TIMEOUT: ${options.call.name} exceeded ${tool.timeoutMs}ms; execution outcome is unknown.`,
              ));
            }, tool.timeoutMs);
          })
        : undefined;
      let result: ToolExecutionResult;
      try {
        result = await (timeout ? Promise.race([execution, timeout]) : execution);
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        options.signal.removeEventListener("abort", abortTool);
      }
      return { kind: "result", result };
    } catch (error: unknown) {
      if (error instanceof ToolNotDispatchedError) return { kind: "not-dispatched" };
      if (error instanceof ToolOutcomeUnknownError) return { kind: "unknown-outcome" };
      if (options.signal.aborted) return { kind: "unknown-outcome" };
      return {
        kind: "result",
        result: {
          content: `Tool execution failed: ${error instanceof Error ? error.message : String(error)}`,
          isError: true,
        },
      };
    }
  }

  private toolsFor(sessionId?: AgentSessionId): AgentToolRegistry {
    return (
      (sessionId ? this.sessionTools.get(sessionId) : undefined)
      ?? this.tools
    );
  }

  private completeStep(
    sessionId: string,
    turn: number,
    step: number,
    reason: AgentStepEndReason,
  ): Promise<AgentEventOf<"step/completed">> {
    return this.appendEvent(sessionId, {
      type: "step/completed",
      payload: { turn, step, reason },
    });
  }

  private message(
    role: AgentMessage["role"],
    content: AgentContentBlock[],
    source?: Record<string, unknown>,
  ): AgentMessage {
    return {
      id: this.idFactory(),
      role,
      content,
      createdAt: this.now(),
      ...(source ? { source } : {}),
    };
  }

  private async requireState(sessionId: AgentSessionId): Promise<SessionState> {
    const existing = this.sessions.get(sessionId);
    if (existing) return existing;
    const loading = this.loading.get(sessionId);
    if (loading) return loading;
    const promise = this.loadState(sessionId);
    this.loading.set(sessionId, promise);
    try {
      const state = await promise;
      this.sessions.set(sessionId, state);
      return state;
    } finally {
      this.loading.delete(sessionId);
    }
  }

  private async loadState(sessionId: AgentSessionId): Promise<SessionState> {
    const events = await this.store.read(sessionId);
    if (!events.some((event) => event.type === "session/created")) {
      throw new Error(`Agent session "${sessionId}" does not exist`);
    }
    const inbox = await AgentInbox.load(sessionId, this.store);
    await inbox.recoverInterrupted();
    await inbox.discardSteering();
    await this.recoverInterruptedExecution(sessionId, events);
    return this.createState(
      sessionId,
      (await this.store.read(sessionId)).filter((event) => event.type !== "assistant/chunk"),
      inbox,
    );
  }

  /** Close an interrupted execution without replaying any tool whose side effect may have happened. */
  private async recoverInterruptedExecution(
    sessionId: AgentSessionId,
    originalEvents: readonly AgentEvent[],
  ): Promise<void> {
    const openTurns = new Set<number>();
    const acceptedRuns = new Map<string, AgentRunIdentity>();
    const startedRunInputs = new Set<string>();
    const settledRunIds = new Set<string>();
    const cancelledPromptIds = new Set<string>();
    const admittedPromptTurns = new Map<string, number>();
    const completedTurnReasons = new Map<number, AgentTurnEndReason>();
    const unknownSideEffectTurns = new Set<number>();
    const openSteps = new Map<string, { turn: number; step: number; chunks: AgentContentBlock[] }>();
    const pendingRetries = new Map<string, Extract<AgentEvent, { type: "model/retry" }>["payload"]>();
    const pending = new Map<string, { turn: number; step: number; call: AgentToolCall; dispatched: boolean }>();
    const stepKey = (turn: number, step: number) => `${turn}/${step}`;
    const callKey = (turn: number, step: number, id: string) => JSON.stringify([turn, step, id]);
    let running = false;
    for (const event of originalEvents) {
      switch (event.type) {
        case "agent/status": running = event.payload.status === "running"; break;
        case "turn/started": openTurns.add(event.payload.turn); break;
        case "turn/completed":
          openTurns.delete(event.payload.turn);
          completedTurnReasons.set(event.payload.turn, event.payload.reason);
          break;
        case "agent/inbox/spliced":
          for (const prompt of event.payload.inserted) {
            if (prompt.run) acceptedRuns.set(prompt.id, prompt.run);
          }
          if (event.payload.outcome === "cancelled") {
            for (const promptId of event.payload.removedPromptIds ?? []) cancelledPromptIds.add(promptId);
          }
          break;
        case "agent/inbox/cleared":
          for (const promptId of event.payload.promptIds ?? []) cancelledPromptIds.add(promptId);
          break;
        case "run/started":
          startedRunInputs.add(event.payload.promptId);
          admittedPromptTurns.set(event.payload.promptId, event.payload.turn);
          break;
        case "run/settled": settledRunIds.add(event.payload.promptId); break;
        case "user/message": admittedPromptTurns.set(event.payload.message.id, event.payload.turn); break;
        case "step/started": {
          const { turn, step } = event.payload;
          openSteps.set(stepKey(turn, step), { turn, step, chunks: [] });
          break;
        }
        case "step/completed": {
          openSteps.delete(stepKey(event.payload.turn, event.payload.step));
          break;
        }
        case "model/retry": {
          const { turn, step, attempt, phase } = event.payload;
          const key = `${stepKey(turn, step)}/${attempt}`;
          if (phase === "scheduled" || phase === "started") pendingRetries.set(key, event.payload);
          else pendingRetries.delete(key);
          break;
        }
        case "assistant/chunk": {
          const { turn, step, chunk } = event.payload;
          const chunks = openSteps.get(stepKey(turn, step))?.chunks;
          chunks?.push({ type: chunk.type === "text-delta" ? "text" : "reasoning", text: chunk.text });
          break;
        }
        case "assistant/attempt": {
          const chunks = openSteps.get(stepKey(event.payload.turn, event.payload.step))?.chunks;
          if (chunks) chunks.length = 0;
          break;
        }
        case "assistant/message": {
          const { turn, step, message } = event.payload;
          const current = openSteps.get(stepKey(turn, step));
          if (current) current.chunks.length = 0;
          for (const call of toolCallBlocks(message)) {
            pending.set(callKey(turn, step, call.id), { turn, step, call, dispatched: false });
          }
          break;
        }
        case "tool/call": {
          const { turn, step, call } = event.payload;
          pending.set(callKey(turn, step, call.id), { turn, step, call, dispatched: true });
          break;
        }
        case "tool/result": {
          const { turn, step, callId } = event.payload;
          pending.delete(callKey(turn, step, callId));
          if (event.payload.recovery === "unknown-outcome") unknownSideEffectTurns.add(turn);
          break;
        }
      }
    }

    for (const { turn, step, call, dispatched } of pending.values()) {
      await this.appendToolResult(sessionId, turn, step, call, {
        content: dispatched
          ? `执行中断，无法确认「${call.name}」的结果。Omni 没有自动重放；请核实结果后再继续。`
          : `执行中断，「${call.name}」尚未派发。`,
        isError: true,
      }, dispatched ? "unknown-outcome" : "not-dispatched");
    }

    const reason = {
      kind: "failed" as const,
      code: "HOST_INTERRUPTED",
      message: "Omni 在运行完成前退出，已保留记录。",
    };
    for (const retry of pendingRetries.values()) {
      if (openTurns.has(retry.turn)) {
        await this.appendEvent(sessionId, { type: "model/retry", payload: { ...retry, phase: "interrupted" } });
      }
    }
    for (const { turn, step, chunks } of openSteps.values()) {
      if (chunks.length > 0) {
        await this.appendEvent(sessionId, {
          type: "assistant/message",
          payload: { turn, step, message: this.message("assistant", chunks), interrupted: true },
        });
      }
      await this.completeStep(sessionId, turn, step, reason);
    }
    for (const turn of openTurns) {
      await this.appendEvent(sessionId, {
        type: "turn/completed",
        payload: { turn, reason },
      });
      completedTurnReasons.set(turn, reason);
    }
    for (const promptId of cancelledPromptIds) {
      if (settledRunIds.has(promptId)) continue;
      if (admittedPromptTurns.has(promptId)) continue;
      const accepted = acceptedRuns.get(promptId);
      if (!accepted) continue;
      await this.appendEvent(sessionId, {
        type: "run/settled",
        payload: {
          runId: accepted.runId,
          promptId,
          status: "cancelled",
          reason: { kind: "aborted", message: "输入在执行前被取消" },
        },
      });
      settledRunIds.add(promptId);
    }
    for (const [promptId, turn] of admittedPromptTurns) {
      if (settledRunIds.has(promptId)) continue;
      const accepted = acceptedRuns.get(promptId);
      if (!accepted) continue;
      if (!startedRunInputs.has(promptId)) {
        await this.appendEvent(sessionId, { type: "run/started", payload: { ...accepted, promptId, turn } });
      }
      const terminalReason = completedTurnReasons.get(turn);
      const unknownSideEffect = unknownSideEffectTurns.has(turn)
        || [...pending.values()].some((entry) => entry.turn === turn && entry.dispatched);
      const status = !terminalReason || unknownSideEffect
        ? "outcome_unknown"
        : terminalReason.kind === "aborted"
          ? "cancelled"
          : terminalReason.kind === "failed"
            ? "failed"
            : "completed";
      await this.appendEvent(sessionId, {
        type: "run/settled",
        payload: {
          runId: accepted.runId,
          promptId,
          turn,
          status,
          reason: terminalReason ?? reason,
        },
      });
    }
    if (running) {
      await this.appendEvent(sessionId, { type: "agent/status", payload: { status: "idle" } });
    }
  }

  private async createState(
    sessionId: AgentSessionId,
    events: readonly AgentEvent[],
    restoredInbox?: AgentInbox,
  ): Promise<SessionState> {
    const created = events.find((event) => event.type === "session/created");
    const contextUsageAnchor = this.findContextUsageAnchor(events);
    const latestContext = [...events].reverse().find((event) => event.type === "session/context" && !event.payload.error);
    return {
      sessionId,
      cwd: created?.payload.cwd ?? "",
      messages: projectMessages(events),
      contextSections: latestContext?.type === "session/context" ? latestContext.payload.sections ?? [] : [],
      ...(latestContext?.type === "session/context" ? { contextSeq: latestContext.seq } : {}),
      runtimeContextCommitted: events.some((event) => event.type === "runtime/context"),
      ...(() => {
        if (latestContext?.type === "session/context") {
          return latestContext.payload.system ? { system: latestContext.payload.system } : {};
        }
        const header = [...events].reverse().find((event) => event.type === "request/header");
        return header?.type === "request/header" && header.payload.system !== undefined
          ? { system: header.payload.system }
          : {};
      })(),
      contextRefresh: false,
      contextWaiters: new Map(),
      catalogSkills: latestContext?.type === "session/context" ? latestContext.payload.catalogSkills ?? [] : [],
      ...(contextUsageAnchor ? { contextUsageAnchor } : {}),
      inbox: restoredInbox ?? await AgentInbox.load(sessionId, this.store),
      lastTurn: latestTurn(events),
      running: false,
      wakeRequested: false,
      discardClaimed: false,
      activity: Promise.resolve(),
      waiters: new Map(),
    };
  }

  private findContextUsageAnchor(events: readonly AgentEvent[]): AgentContextUsageAnchor | undefined {
    for (let assistantIndex = events.length - 1; assistantIndex >= 0; assistantIndex -= 1) {
      const assistant = events[assistantIndex];
      if (assistant?.type !== "assistant/message" || !assistant.payload.usage) continue;
      for (let headerIndex = assistantIndex - 1; headerIndex >= 0; headerIndex -= 1) {
        const header = events[headerIndex];
        if (header?.type === "request/header" && header.payload.turn === assistant.payload.turn
          && header.payload.context?.estimatedTokens !== undefined) {
          return {
            promptTokens: assistant.payload.usage.promptTokens,
            estimatedTokens: header.payload.context.heuristicTokens ?? header.payload.context.estimatedTokens,
          };
        }
      }
    }
    return undefined;
  }

  private async appendEvent<TType extends AgentEventType>(
    sessionId: AgentSessionId,
    draft: AgentEventDraft<TType>,
  ): Promise<AgentEventOf<TType>> {
    const event = await this.store.append(sessionId, {
      ...draft,
      at: draft.at ?? this.now(),
    });
    const state = this.sessions.get(sessionId);
    if (state) {
      if (event.type === "runtime/context") state.runtimeContextCommitted = true;
      if (event.type === "user/message" || event.type === "runtime/context"
        || event.type === "assistant/message" || event.type === "tool/result") {
        state.messages.push((event as AgentEventOf<"user/message"> | AgentEventOf<"runtime/context">
          | AgentEventOf<"assistant/message"> | AgentEventOf<"tool/result">).payload.message);
      }
    }
    for (const listener of this.listeners.get(sessionId) ?? []) {
      try {
        listener(event);
      } catch {
        // A projection subscriber must not corrupt the durable runtime.
      }
    }
    return event;
  }

  private deferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    return { promise, resolve, reject };
  }

  private rejectQueued(
    state: SessionState,
    prompts: readonly AgentPrompt[],
    error: unknown,
  ): void {
    for (const prompt of prompts) {
      const waiter = state.waiters.get(prompt.id);
      if (!waiter) continue;
      state.waiters.delete(prompt.id);
      waiter.reject(error);
    }
  }
}
