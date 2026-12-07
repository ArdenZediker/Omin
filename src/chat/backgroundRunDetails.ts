import { findAgentRun, type AgentEvent, type AgentTokenUsage } from "../agent-core";
import { listBackgroundSubAgents, type BackgroundSubAgentRecord } from "./backgroundSubAgent";
import { expertTeamRegistry, projectTeamMessages, projectTeamTasks } from "../plugins/expertTeams";
import type { ExpertTeamMessage, ExpertTeamTask } from "../plugins/expertTeams";

export type BackgroundRunDetailStatus = "queued" | "running" | "completed" | "failed" | "interrupted" | "outcome_unknown";

export type BackgroundRunDetail = {
  runId: string;
  childSessionId: string;
  status: BackgroundRunDetailStatus;
  startedAt: number | null;
  finishedAt: number | null;
  durationMs: number | null;
  turns: number;
  steps: number;
  completedSteps: number;
  toolCalls: number;
  toolResults: number;
  toolFailures: number;
  modelRetries: number;
  failedModelRetries: number;
  notDispatchedTools: number;
  pendingToolCalls: number;
  unknownToolOutcomes: number;
  toolNames: string[];
  /** Unique loaded/invoked/failed skill ids from durable tool results. */
  skillIds: string[];
  expertLabel?: string;
  expertTeamLabel?: string;
  /** Team ledger projected from sibling dispatches in the same parent session. */
  expertTeamTasks?: ExpertTeamTask[];
  expertTeamReports?: Array<Pick<ExpertTeamMessage, "fromMemberId" | "content" | "createdAt"> & {
    memberName: string;
    runId: string;
    runStatus: string;
  }>;
  projectLabel?: string;
  recoveryCredentials?: {
    attempt: number;
    provider: string;
    model: string;
  };
  /** Durable proof that this queued run restored its persisted tool catalog. */
  toolRehydrations?: Array<{
    toolCount: number;
  }>;
  usage: AgentTokenUsage;
  usageExact: boolean;
};

const TERMINAL_STATUSES = new Set<BackgroundRunDetailStatus>(["completed", "failed", "interrupted", "outcome_unknown"]);

function emptyUsage(): AgentTokenUsage {
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
}
function addUsage(target: AgentTokenUsage, source: AgentTokenUsage): void {
  target.promptTokens += source.promptTokens;
  target.completionTokens += source.completionTokens;
  target.totalTokens += source.totalTokens;
  if (source.cachedPromptTokens !== undefined) target.cachedPromptTokens = (target.cachedPromptTokens ?? 0) + source.cachedPromptTokens;
  if (source.reasoningTokens !== undefined) target.reasoningTokens = (target.reasoningTokens ?? 0) + source.reasoningTokens;
}

function eventStatus(record: BackgroundSubAgentRecord, events: readonly AgentEvent[]): BackgroundRunDetailStatus {
  const run = findAgentRun(events, record.runId);
  if (run) {
    switch (run.status) {
      case "queued": return "queued";
      case "running": return "running";
      case "completed": return "completed";
      case "failed": return "failed";
      case "cancelled": return "interrupted";
      case "outcome_unknown": return "outcome_unknown";
    }
  }
  const ending = [...events].reverse().find((event) => event.type === "turn/completed");
  if (ending?.type === "turn/completed") {
    switch (ending.payload.reason.kind) {
      case "completed":
      case "max-tokens": return "completed";
      case "aborted": return "interrupted";
      case "failed": return "failed";
    }
  }
  if (TERMINAL_STATUSES.has(record.status) && events.some((event) => event.type === "turn/started")) return "outcome_unknown";
  return record.status;
}

/**
 * Team runs live in a UI-side registry while durable dispatches live in the
 * Host. Rebuild the compact task/report ledger from sibling team dispatches so
 * a member's detail can still show the whole round without coupling the two
 * stores. Unknown members stay identifiable by registry member id.
 */
function projectTeamLedger(
  records: readonly BackgroundSubAgentRecord[],
): Pick<BackgroundRunDetail, "expertTeamTasks" | "expertTeamReports"> {
  const memberNameById = new Map<string, string>();
  const runByMember = new Map(records.map((record) => {
    const run = record.teamRunId
      ? expertTeamRegistry.listRuns().find((entry) => entry.id === record.teamRunId && entry.teamId === record.expertTeamId)
      : expertTeamRegistry.listRunsForParentSession(record.parentSessionId)
        .find((entry) => entry.teamId === record.expertTeamId);
    const team = run ? expertTeamRegistry.get(run.teamId) : null;
    if (team) {
      for (const member of team.members) {
        if (!memberNameById.has(member.id)) memberNameById.set(member.id, member.name);
      }
    }
    return [record.runId, run ?? null];
  }));
  const expertTeamReports = records.flatMap((record) => {
    const run = runByMember.get(record.runId);
    if (!run) return [];
    return projectTeamMessages(run.events).map((message) => ({
      fromMemberId: message.fromMemberId,
      content: message.content,
      createdAt: message.createdAt,
      memberName: memberNameById.get(message.fromMemberId) ?? message.fromMemberId,
      runId: records.find((entry) => entry.teamRunId === run.id && entry.teamMemberId === message.fromMemberId)
        ?.runId ?? run.id,
      runStatus: run.status,
    }));
  });
  const expertTeamTasks = records.flatMap((record) => {
    const run = runByMember.get(record.runId);
    return run ? projectTeamTasks(run.events) : [];
  });
  const taskById = new Map(expertTeamTasks.map((task) => [task.id, task]));
  const reportById = new Map(expertTeamReports.map((report) => [`${report.runId}:${report.fromMemberId}:${report.createdAt}`, report]));
  return {
    expertTeamTasks: taskById.size ? [...taskById.values()] : undefined,
    expertTeamReports: reportById.size ? [...reportById.values()].sort((left, right) => left.createdAt - right.createdAt) : undefined,
  };
}

/** Prefer the durable session project title; fall back to the dispatch record's raw id. */
function resolveHostProjectLabel(record: BackgroundSubAgentRecord, sessionEvents: readonly AgentEvent[]): string | undefined {
  const createdEvent = sessionEvents.find((event) => event.type === "session/created");
  return createdEvent?.type === "session/created" && createdEvent.payload.project?.id
    ? (createdEvent.payload.project.title || createdEvent.payload.project.id)
    : record.projectId;
}

/** New records bind the exact admitted prompt; older records start in a dedicated child session. */
export function findBackgroundDispatchTurn(
  events: readonly AgentEvent[],
  hostInput?: BackgroundSubAgentRecord["hostInput"],
): number | undefined {
  if (hostInput) {
    const inputEvent = events.find((event) => event.type === "user/message"
      && event.sessionId === hostInput.sessionId
      && event.payload.message.id === hostInput.promptId);
    return inputEvent?.type === "user/message" ? inputEvent.payload.turn : undefined;
  }
  const firstTurn = events.find((event) => event.type === "turn/started"
    || event.type === "user/message");
  return firstTurn?.payload.turn;
}

/** Projects durable Host facts into safe, compact UI data. It never reads message text or tool arguments. */
export function projectBackgroundRunDetail(
  record: BackgroundSubAgentRecord,
  events: readonly AgentEvent[],
  hostRunning = false,
  now = Date.now(),
): BackgroundRunDetail {
  const sessionEvents = record.hostInput ? events.filter((event) => event.sessionId === record.hostInput?.sessionId) : events;
  const hostProjectLabel = resolveHostProjectLabel(record, sessionEvents);
  const teamLedger = record.expertTeamId ? projectTeamLedger(
    listBackgroundSubAgents(record.parentSessionId).filter((entry) => entry.expertTeamId === record.expertTeamId),
  ) : {};
  const turn = findBackgroundDispatchTurn(sessionEvents, record.hostInput);
  if (turn === undefined) {
    const run = findAgentRun(sessionEvents, record.runId);
    if (run) {
      const status = eventStatus(record, sessionEvents);
      return {
        ...emptyDetail(record, status),
        ...teamLedger,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        durationMs: run.startedAt === null || run.finishedAt === null
          ? null
          : Math.max(0, run.finishedAt - run.startedAt),
      };
    }
    const status = TERMINAL_STATUSES.has(record.status) ? record.status : hostRunning ? "queued" : record.hostInput ? "outcome_unknown" : record.status;
    return { ...emptyDetail(record, status, hostProjectLabel), ...teamLedger };
  }
  const firstTurn = sessionEvents.find((event) => event.type === "turn/started" && event.payload.turn === turn);
  const runEvents = sessionEvents.filter((event) => {
    if (event.type === "session/created" || event.type === "agent/status") return true;
    if (event.type === "run/recovered" || event.type === "run/settled") {
      return event.payload.runId === record.runId;
    }
    return "turn" in event.payload && event.payload.turn === turn;
  });
  const turnStarts = runEvents.filter((event) => event.type === "turn/started");
  const stepStarts = runEvents.filter((event) => event.type === "step/started");
  const stepEnds = runEvents.filter((event) => event.type === "step/completed");
  const calls = runEvents.filter((event) => event.type === "tool/call");
  const results = runEvents.filter((event) => event.type === "tool/result");
  const retryAttempts = new Map<string, Extract<AgentEvent, { type: "model/retry" }>["payload"]>();
  for (const event of runEvents) {
    if (event.type !== "model/retry") continue;
    retryAttempts.set(`${event.payload.step}:${event.payload.attempt}`, event.payload);
  }
  const callIds = new Set(calls.flatMap((event) => event.type === "tool/call" ? [event.payload.call.id] : []));
  const resultIds = new Set(results.flatMap((event) => event.type === "tool/result" ? [event.payload.callId] : []));
  const toolNames = [...new Set(calls.flatMap((event) => event.type === "tool/call" ? [event.payload.call.name] : []))];
  const skillIds = [...new Set(results.flatMap((event) =>
    event.type === "tool/result" && event.payload.skillUsage ? [event.payload.skillUsage.skillId] : [],
  ))].filter((skillId) => skillId && skillId !== "(empty)");
  const usage = emptyUsage();
  let assistantMessages = 0;
  let usageExact = true;
  for (const event of runEvents) {
    if (event.type !== "assistant/message") continue;
    assistantMessages += 1;
    if (event.payload.usage) addUsage(usage, event.payload.usage);
    else usageExact = false;
  }
  usageExact = assistantMessages > 0 && usageExact;
  const startedAt = firstTurn?.at ?? null;
  const ending = [...runEvents].reverse().find((event) => event.type === "turn/completed");
  const settlement = [...runEvents].reverse().find((event) => event.type === "run/settled"
    && event.payload.runId === record.runId);
  const recoveredEvents = runEvents.filter((event) => event.type === "run/recovered"
    && event.payload.runId === record.runId);
  const recovery = recoveredEvents[recoveredEvents.length - 1];
  const toolRehydrations = sessionEvents.flatMap((event) =>
    event.type === "session/tools-rehydrated"
      && event.payload.runId === record.runId
      && event.payload.promptId === record.hostInput?.promptId
      ? [{ toolCount: event.payload.toolCount }]
      : [],
  );
  const status = eventStatus(record, runEvents);
  const hasLaterTurn = sessionEvents.some((event) =>
    event.type === "turn/started" && event.payload.turn > turn,
  );
  const effectiveStatus = (status === "running" || status === "queued")
    && (!hostRunning || (status === "running" && hasLaterTurn))
    ? "outcome_unknown"
    : status;
  const finishedAt = settlement?.at ?? ending?.at ?? (TERMINAL_STATUSES.has(record.status) ? record.updatedAt : null);

  return {
    runId: record.runId,
    childSessionId: record.childSessionId,
    status: effectiveStatus,
    startedAt,
    finishedAt,
    durationMs: startedAt === null || (finishedAt === null && effectiveStatus !== "running")
      ? null
      : Math.max(0, (finishedAt ?? now) - startedAt),
    turns: new Set(turnStarts.flatMap((event) => event.type === "turn/started" ? [event.payload.turn] : [])).size,
    steps: stepStarts.length,
    completedSteps: stepEnds.length,
    toolCalls: calls.length,
    toolResults: results.length,
    toolFailures: results.filter((event) => event.type === "tool/result" && event.payload.recovery === undefined && event.payload.isError).length,
    modelRetries: retryAttempts.size,
    failedModelRetries: [...retryAttempts.values()].filter((retry) => retry.phase === "failed").length,
    notDispatchedTools: results.filter((event) => event.type === "tool/result" && event.payload.recovery === "not-dispatched").length,
    pendingToolCalls: [...callIds].filter((id) => !resultIds.has(id)).length,
    unknownToolOutcomes: results.filter((event) => event.type === "tool/result" && event.payload.recovery === "unknown-outcome").length,
    toolNames,
    skillIds,
    ...(record.expertName ? { expertLabel: record.expertName } : {}),
    ...(record.expertTeamName ? { expertTeamLabel: record.expertTeamName } : {}),
    ...(hostProjectLabel ? { projectLabel: hostProjectLabel } : {}),
    ...(recovery?.type === "run/recovered" ? {
      recoveryCredentials: {
        attempt: recovery.payload.attempt,
        provider: recovery.payload.provider,
        model: recovery.payload.model,
      },
    } : {}),
    ...(toolRehydrations.length ? { toolRehydrations } : {}),
    usage,
    usageExact,
    ...teamLedger,
  };
}

function emptyDetail(
  record: BackgroundSubAgentRecord,
  status: BackgroundRunDetailStatus,
  projectLabel?: string,
): BackgroundRunDetail {
  return {
    runId: record.runId,
    childSessionId: record.childSessionId,
    status,
    startedAt: null,
    finishedAt: null,
    durationMs: null,
    turns: 0,
    steps: 0,
    completedSteps: 0,
    toolCalls: 0,
    toolResults: 0,
    toolFailures: 0,
    modelRetries: 0,
    failedModelRetries: 0,
    notDispatchedTools: 0,
    pendingToolCalls: 0,
    unknownToolOutcomes: 0,
    toolNames: [],
    skillIds: [],
    ...(record.expertName ? { expertLabel: record.expertName } : {}),
    ...(record.expertTeamName ? { expertTeamLabel: record.expertTeamName } : {}),
    ...(projectLabel ? { projectLabel } : {}),
    usage: emptyUsage(),
    usageExact: false,
  };
}
