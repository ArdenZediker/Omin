import type { AgentEvent, AgentTurnEndReason } from "./events";
import { textBlocks, type AgentRunIdentity } from "./types";

export type AgentRunStatus = "queued" | "running" | "completed" | "failed" | "cancelled" | "outcome_unknown";

export type AgentRunSnapshot = AgentRunIdentity & {
  promptId: string;
  acceptedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  turn: number | null;
  status: AgentRunStatus;
  reason?: AgentTurnEndReason;
  recoveryAttempts: Array<{
    attempt: number;
    acceptanceSeq: number;
    provider: string;
    model: string;
    taskFingerprint?: string;
    toolSchemaFingerprint: string;
    systemContextFingerprint: string;
    authorization: "current-executor-policy";
  }>;
  /** Durable proof that a queued run restored its persisted tool catalog. */
  toolRehydrations: Array<{
    source: "session/tools-configured";
    toolSchemaFingerprint: string;
    toolCount: number;
  }>;
};

/**
 * Fold durable acceptance, start and settlement facts into run identities.
 * An unfinished accepted or started run is not declared successful here.
 */
export function projectAgentRuns(events: readonly AgentEvent[]): AgentRunSnapshot[] {
  const runs = new Map<string, AgentRunSnapshot>();
  const completedTurns = new Set<number>();

  for (const event of events) {
    if (event.type === "agent/inbox/spliced") {
      for (const prompt of event.payload.inserted) {
        if (!prompt.run || runs.has(prompt.run.runId)) continue;
        runs.set(prompt.run.runId, {
          ...prompt.run,
          promptId: prompt.id,
          acceptedAt: event.at,
          startedAt: null,
          finishedAt: null,
          turn: null,
          status: "queued",
          recoveryAttempts: [],
          toolRehydrations: [],
        });
      }
      continue;
    }

    if (event.type === "run/started") {
      const run = runs.get(event.payload.runId) ?? {
        runId: event.payload.runId,
        promptId: event.payload.promptId,
        source: event.payload.source,
        ...(event.payload.parentRunId ? { parentRunId: event.payload.parentRunId } : {}),
        ...(event.payload.deliveryId ? { deliveryId: event.payload.deliveryId } : {}),
        acceptedAt: event.at,
        startedAt: null,
        finishedAt: null,
        turn: null,
        status: "queued" as const,
        recoveryAttempts: [],
        toolRehydrations: [],
      };
      run.promptId = event.payload.promptId;
      run.startedAt ??= event.at;
      run.turn = event.payload.turn ?? null;
      run.status = "running";
      runs.set(run.runId, run);
      continue;
    }

    if (event.type === "session/tools-rehydrated") {
      const run = runs.get(event.payload.runId);
      if (run && run.promptId === event.payload.promptId) {
        run.toolRehydrations.push({
          source: event.payload.source,
          toolSchemaFingerprint: event.payload.toolSchemaFingerprint,
          toolCount: event.payload.toolCount,
        });
      }
      continue;
    }

    if (event.type === "run/recovered") {
      const run = runs.get(event.payload.runId);
      if (!run || run.promptId !== event.payload.promptId) continue;
      if (run.recoveryAttempts.some((attempt) => attempt.attempt === event.payload.attempt)) continue;
      run.recoveryAttempts.push({
        attempt: event.payload.attempt,
        acceptanceSeq: event.payload.acceptanceSeq,
        provider: event.payload.provider,
        model: event.payload.model,
        ...(event.payload.taskFingerprint ? { taskFingerprint: event.payload.taskFingerprint } : {}),
        toolSchemaFingerprint: event.payload.toolSchemaFingerprint,
        systemContextFingerprint: event.payload.systemContextFingerprint,
        authorization: event.payload.authorization,
      });
      continue;
    }

    if (event.type === "turn/completed") {
      completedTurns.add(event.payload.turn);
      for (const run of runs.values()) {
        if (run.status === "running" && run.turn === event.payload.turn) {
          run.status = "outcome_unknown";
          run.reason = event.payload.reason;
        }
      }
      continue;
    }

    if (event.type === "run/settled") {
      const run = runs.get(event.payload.runId) ?? {
        runId: event.payload.runId,
        promptId: event.payload.promptId,
        source: "chat" as const,
        acceptedAt: event.at,
        startedAt: null,
        finishedAt: null,
        turn: null,
        status: "queued" as const,
        recoveryAttempts: [],
        toolRehydrations: [],
      };
      run.promptId = event.payload.promptId;
      run.turn = event.payload.turn ?? null;
      run.finishedAt = event.at;
      run.reason = event.payload.reason;
      run.status = event.payload.status;
      runs.set(run.runId, run);
    }
  }

  // A log may contain a completed turn but no start event (for example a
  // historical/interrupted write boundary). Do not infer a terminal run.
  for (const run of runs.values()) {
    if (run.status === "running" && run.turn !== null && completedTurns.has(run.turn)) {
      run.status = "outcome_unknown";
    }
  }
  return [...runs.values()].map((run) => ({ ...run }));
}

export function findAgentRun(events: readonly AgentEvent[], runId: string): AgentRunSnapshot | null {
  return projectAgentRuns(events).find((run) => run.runId === runId) ?? null;
}

export type AgentRunOutcome = {
  status: "queued" | "running" | "completed" | "failed" | "interrupted" | "outcome_unknown";
  promptId?: string;
  source?: AgentRunIdentity["source"];
  report?: string;
  error?: string;
  recovery?: AgentRunSnapshot["recoveryAttempts"][number];
};

export type AgentRunSelector =
  | { runId: string; promptId?: never }
  | { promptId: string; runId?: never };

/** Host-facing settlement projection: do not send the full conversation log to the caller. */
export function projectAgentRunOutcome(
  events: readonly AgentEvent[], runId: string, running: boolean,
): AgentRunOutcome | null {
  const run = findAgentRun(events, runId);
  if (!run) return null;
  const recovery = run.recoveryAttempts[run.recoveryAttempts.length - 1];
  const audit = recovery ? { recovery } : {};
  // turn/completed is written before run/settled. While the driver is still
  // live, a missing run receipt is not evidence that the outcome was lost.
  if (run.finishedAt === null && running) return { status: "running", ...audit };

  switch (run.status) {
    case "completed": {
      const assistant = [...events].reverse().find((event) => event.type === "assistant/message"
        && event.payload.turn === run.turn);
      const report = assistant?.type === "assistant/message" ? textBlocks(assistant.payload.message).trim() : "";
      if (report) return { status: "completed", report, ...audit };
      if (events.some((event) => event.type === "tool/result" && event.payload.turn === run.turn
        && event.payload.recovery === undefined)) return { status: "completed", ...audit };
      return { status: "failed", error: "运行已结算，但没有有效报告", ...audit };
    }
    case "failed":
      return { status: "failed", error: run.reason?.kind === "failed" ? run.reason.message : "运行失败", ...audit };
    case "cancelled":
      return {
        status: "interrupted",
        error: run.reason?.kind === "aborted" ? run.reason.message ?? "任务已中断" : "任务已中断",
        ...audit,
      };
    case "queued":
      return { status: "queued", promptId: run.promptId, source: run.source, ...audit };
    case "running":
    case "outcome_unknown":
      return {
        status: "outcome_unknown",
        error: run.finishedAt === null ? "运行缺少结算凭据，结果需要核对" : "运行中断，外部操作结果需要核对",
        ...audit,
      };
  }
}

export function findAgentRunByPrompt(
  events: readonly AgentEvent[], promptId: string,
): AgentRunSnapshot | null {
  return projectAgentRuns(events).find((run) => run.promptId === promptId) ?? null;
}
