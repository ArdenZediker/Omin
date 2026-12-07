import type { AgentEvent } from "../agent-core";
import { afterEach, describe, expect, it } from "vitest";
import { readSqliteBackedJson, saveSqliteBackedValue } from "../app/sqliteStorage";
import { projectBackgroundRunDetail } from "./backgroundRunDetails";
import { createBackgroundSubAgentRecord } from "./backgroundSubAgent";
import { expertTeamRegistry, EXPERT_TEAMS_STORAGE_KEY } from "../plugins/expertTeams";

const record = {
  version: 1 as const,
  runId: "run-1",
  parentSessionId: "parent",
  childSessionId: "child",
  task: "inspect files",
  model: "model-1",
  projectId: "project-1",
  status: "running" as const,
  createdAt: 1_000,
  updatedAt: 4_000,
};

function event<T extends AgentEvent["type"]>(type: T, at: number, payload: Extract<AgentEvent, { type: T }>["payload"]): Extract<AgentEvent, { type: T }> {
  return { seq: at / 100, sessionId: "child", type, at, payload } as Extract<AgentEvent, { type: T }>;
}

describe("projectBackgroundRunDetail", () => {
  afterEach(() => {
    saveSqliteBackedValue(EXPERT_TEAMS_STORAGE_KEY, JSON.stringify({ teams: [], runs: [] }));
  });
  it("counts unique model retries and failures only for the dispatch turn", () => {
    const retry = { turn: 1, step: 1, attempt: 1, delayMs: 1_000, reason: "server-error" as const };
    const events = [
      event("turn/started", 1_000, { turn: 1 }),
      event("model/retry", 1_100, { ...retry, phase: "scheduled" }),
      event("model/retry", 2_100, { ...retry, phase: "started" }),
      event("model/retry", 2_200, { ...retry, phase: "failed" }),
      event("model/retry", 2_300, { ...retry, step: 2, phase: "completed" }),
      event("turn/completed", 2_400, { turn: 1, reason: { kind: "completed" } }),
      event("model/retry", 3_100, { ...retry, turn: 2, phase: "completed" }),
    ];
    expect(projectBackgroundRunDetail(record, events)).toMatchObject({ modelRetries: 2, failedModelRetries: 1 });
  });
  it("projects lifecycle, tool settlement and exact usage without exposing content", () => {
    const events: AgentEvent[] = [
      event("session/created", 1_000, { cwd: "D:/work" }),
      event("turn/started", 1_100, { turn: 1 }),
      event("step/started", 1_200, { turn: 1, step: 1 }),
      event("assistant/message", 1_300, {
        turn: 1, step: 1, message: { id: "a", role: "assistant", content: [], createdAt: 1_300 },
        usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
      }),
      event("tool/call", 1_400, { turn: 1, step: 1, call: { id: "call-1", name: "search_files", arguments: "secret" } }),
      event("tool/result", 1_500, { turn: 1, step: 1, callId: "call-1", name: "search_files", message: { id: "r", role: "tool", content: [], createdAt: 1_500 }, isError: false }),
      event("step/completed", 1_600, { turn: 1, step: 1, reason: { kind: "tools", count: 1 } }),
      event("turn/completed", 4_000, { turn: 1, reason: { kind: "completed" } }),
    ];
    const detail = projectBackgroundRunDetail(record, events, true, 9_000);
    expect(detail).toMatchObject({
      status: "completed", startedAt: 1_100, finishedAt: 4_000, durationMs: 2_900,
      turns: 1, steps: 1, completedSteps: 1, toolCalls: 1, toolResults: 1,
      pendingToolCalls: 0, toolNames: ["search_files"], usage: { totalTokens: 15 }, usageExact: true,
    });
  });

  it("keeps unresolved tools and missing terminal events explicit", () => {
    const events: AgentEvent[] = [
      event("session/created", 1_000, { cwd: "D:/work" }),
      event("turn/started", 1_100, { turn: 1 }),
      event("tool/call", 1_200, { turn: 1, step: 1, call: { id: "call-1", name: "read_file", arguments: "hidden" } }),
    ];
    const detail = projectBackgroundRunDetail(record, events, true, 3_000);
    expect(detail.status).toBe("running");
    expect(detail.pendingToolCalls).toBe(1);
    expect(detail.finishedAt).toBeNull();
    expect(detail.durationMs).toBe(1_900);
    expect(detail.usageExact).toBe(false);
  });

  it("prefers the durable run settlement when the turn event alone is ambiguous", () => {
    const events: AgentEvent[] = [
      event("user/message", 1_000, {
        turn: 1, step: 1,
        message: { id: "dispatch", role: "user", content: [], createdAt: 1_000 },
      }),
      event("turn/started", 1_100, { turn: 1 }),
      event("turn/completed", 2_000, { turn: 1, reason: { kind: "failed", code: "HOST_INTERRUPTED", message: "recovered" } }),
      event("run/settled", 2_100, {
        runId: "run-1", promptId: "dispatch", turn: 1, status: "outcome_unknown",
        reason: { kind: "failed", code: "HOST_INTERRUPTED", message: "recovered" },
      }),
    ];
    expect(projectBackgroundRunDetail({ ...record, hostInput: { sessionId: "child", promptId: "dispatch" } }, events))
      .toMatchObject({ status: "outcome_unknown", finishedAt: 2_100 });
  });

  it("projects a pre-turn cancellation without inventing a turn", () => {
    const events: AgentEvent[] = [
      event("agent/inbox/spliced", 1_000, {
        target: "next-turn", start: 0, inserted: [{
          id: "dispatch", content: "secret", config: { provider: "mock", model: "mock" },
          run: { runId: "run-1", source: "subagent", parentRunId: "parent-run" },
        }],
      }),
      event("agent/inbox/cleared", 1_100, { promptIds: ["dispatch"] }),
      event("run/settled", 1_200, {
        runId: "run-1", promptId: "dispatch", status: "cancelled",
        reason: { kind: "aborted", message: "cancelled before turn" },
      }),
    ];
    const detail = projectBackgroundRunDetail({ ...record, hostInput: { sessionId: "child", promptId: "dispatch" } }, events, false);
    expect(detail).toMatchObject({ status: "interrupted", startedAt: null, finishedAt: 1_200, turns: 0 });
  });

  it("only includes the dispatch turn and marks a dead running Host outcome unknown", () => {
    const events: AgentEvent[] = [
      event("turn/started", 1_000, { turn: 1 }),
      event("step/started", 1_100, { turn: 1, step: 1 }),
      event("turn/completed", 2_000, { turn: 1, reason: { kind: "completed" } }),
      event("turn/started", 3_000, { turn: 2 }),
      event("step/started", 3_100, { turn: 2, step: 1 }),
    ];
    const detail = projectBackgroundRunDetail(record, events, false, 4_000);
    expect(detail).toMatchObject({ status: "completed", turns: 1, steps: 1, durationMs: 1_000, finishedAt: 2_000 });

    const interrupted = projectBackgroundRunDetail(record, events.slice(0, 2), false, 4_000);
    expect(interrupted.status).toBe("outcome_unknown");
  });

  it("does not attribute a later turn when the original dispatch turn has no durable completion", () => {
    const events: AgentEvent[] = [
      event("user/message", 900, {
        turn: 1, step: 1,
        message: { id: "input-1", role: "user", content: [{ type: "text", text: "secret prompt" }], createdAt: 900 },
      }),
      event("turn/started", 1_000, { turn: 1 }),
      event("turn/started", 3_000, { turn: 2 }),
      event("step/started", 3_100, { turn: 2, step: 1 }),
    ];
    const detail = projectBackgroundRunDetail({ ...record, hostInput: { sessionId: "child", promptId: "input-1" } }, events, true, 4_000);
    expect(detail).toMatchObject({ status: "outcome_unknown", turns: 1, steps: 0, toolCalls: 0, usageExact: false });
  });

  it("uses the turn that admitted the bound prompt even when the session already has another turn", () => {
    const events: AgentEvent[] = [
      event("turn/started", 1_000, { turn: 1 }),
      event("turn/completed", 2_000, { turn: 1, reason: { kind: "failed", code: "PREVIOUS", message: "previous turn" } }),
      event("turn/started", 3_000, { turn: 2 }),
      event("user/message", 3_100, {
        turn: 2, step: 1,
        message: { id: "input-2", role: "user", content: [], createdAt: 3_100 },
      }),
      event("turn/completed", 4_000, { turn: 2, reason: { kind: "completed" } }),
    ];
    expect(projectBackgroundRunDetail({ ...record, hostInput: { sessionId: "child", promptId: "input-2" } }, events))
      .toMatchObject({ status: "completed", startedAt: 3_000, finishedAt: 4_000, turns: 1 });
  });

  it("exposes the latest recovery credentials without sensitive details", () => {
    const events: AgentEvent[] = [
      event("user/message", 900, {
        turn: 1, step: 1,
        message: { id: "dispatch", role: "user", content: [], createdAt: 900 },
      }),
      event("run/recovered", 950, {
        runId: "run-1", promptId: "dispatch", source: "subagent", unattended: true,
        attempt: 2, acceptanceSeq: 1,
        provider: "openai", model: "gpt-test",
        toolSchemaFingerprint: "tool-schema-secret",
        systemContextFingerprint: "system-context-secret",
        authorization: "current-executor-policy",
      }),
      event("run/recovered", 970, {
        runId: "run-1", promptId: "dispatch", source: "subagent", unattended: true,
        attempt: 3, acceptanceSeq: 1,
        provider: "mock", model: "mock-model",
        toolSchemaFingerprint: "tool-schema-secret-2",
        systemContextFingerprint: "system-context-secret-2",
        authorization: "current-executor-policy",
      }),
      event("turn/started", 1_000, { turn: 1 }),
      event("turn/completed", 2_000, { turn: 1, reason: { kind: "completed" } }),
    ];
    const detail = projectBackgroundRunDetail({ ...record, hostInput: { sessionId: "child", promptId: "dispatch" } }, events);
    expect(detail.recoveryCredentials).toEqual({
      attempt: 3, provider: "mock", model: "mock-model",
    });
    expect(JSON.stringify(detail)).not.toContain("secret");
  });

  it("projects tool rehydration receipts for the bound queued run without fingerprints", () => {
    const events: AgentEvent[] = [
      event("agent/inbox/spliced", 800, {
        target: "next-turn", start: 0,
        inserted: [{
          id: "dispatch", content: "", config: { provider: "mock", model: "mock" },
          run: { runId: "run-1", source: "scheduled" },
        }],
      }),
      event("session/tools-configured", 810, { tools: [] }),
      event("session/tools-rehydrated", 820, {
        runId: "run-1", promptId: "dispatch", source: "session/tools-configured",
        toolSchemaFingerprint: "tool-fingerprint-secret", toolCount: 4,
      }),
      event("session/tools-rehydrated", 830, {
        runId: "other-run", promptId: "dispatch", source: "session/tools-configured",
        toolSchemaFingerprint: "other-fingerprint-secret", toolCount: 9,
      }),
      event("session/tools-rehydrated", 840, {
        runId: "run-1", promptId: "other-prompt", source: "session/tools-configured",
        toolSchemaFingerprint: "wrong-prompt-secret", toolCount: 7,
      }),
      event("user/message", 900, {
        turn: 1, step: 1,
        message: { id: "dispatch", role: "user", content: [], createdAt: 900 },
      }),
      event("turn/started", 1_000, { turn: 1 }),
      event("turn/completed", 2_000, { turn: 1, reason: { kind: "completed" } }),
    ];
    const detail = projectBackgroundRunDetail({ ...record, hostInput: { sessionId: "child", promptId: "dispatch" } }, events);
    expect(detail.toolRehydrations).toEqual([{ toolCount: 4 }]);
    expect(JSON.stringify(detail)).not.toContain("secret");
  });

  it("shows the dispatch project identity and omits it for legacy records", () => {
    const events: AgentEvent[] = [];
    expect(projectBackgroundRunDetail(record, events).projectLabel).toBe("project-1");
    const { projectId: _projectId, ...legacyRecord } = record;
    expect(projectBackgroundRunDetail(legacyRecord, events).projectLabel).toBeUndefined();
  });

  it("prefers the persisted session project title over the raw project id", () => {
    const events: AgentEvent[] = [
      event("session/created", 900, { cwd: "D:/work", project: { id: "project-1", title: "研究项目" } }),
    ];
    expect(projectBackgroundRunDetail(record, events).projectLabel).toBe("研究项目");
  });

  it("exposes the expert label for expert-backed background dispatches", () => {
    const events: AgentEvent[] = [];
    expect(projectBackgroundRunDetail({ ...record, expertId: "writer-expert", expertName: "写作专家" }, events).expertLabel)
      .toBe("写作专家");
  });

  it("exposes the expert team label for team-backed background dispatches", () => {
    const events: AgentEvent[] = [];
    expect(projectBackgroundRunDetail({ ...record, expertTeamId: "team-1", expertTeamName: "评审团" }, events).expertTeamLabel)
      .toBe("评审团");
  });

  it("projects the sibling team run ledger without duplicating shared members", () => {
    const parent = "parent-session";
    const now = Date.now();
    const team = {
      id: "team-ledger",
      name: "评审团",
      description: "check",
      members: [
        { id: "member-a", expertId: "expert-a", name: "写作", role: "writer" },
        { id: "member-b", expertId: "expert-b", name: "复核", role: "reviewer" },
      ],
      createdAt: now,
      updatedAt: now,
    };
    const run = {
      id: "team-run-1",
      teamId: team.id,
      sessionId: parent,
      status: "completed" as const,
      createdAt: now,
      updatedAt: now,
      events: [
        {
          type: "task_created" as const,
          task: {
            id: "task-1", title: "初稿", description: "draft", ownerMemberId: "member-a",
            blockedBy: [], status: "completed" as const, revision: 1, updatedAt: now,
          },
        },
        {
          type: "message_sent" as const,
          message: { id: "message-1", fromMemberId: "member-a", toMemberId: "lead" as const, content: "结论：可以发布", createdAt: now + 1 },
        },
      ],
    };
    const prior = readSqliteBackedJson<{ teams?: unknown[]; runs?: unknown[] }>(EXPERT_TEAMS_STORAGE_KEY, {});
    saveSqliteBackedValue(EXPERT_TEAMS_STORAGE_KEY, JSON.stringify({ teams: [...prior.teams ?? [], team], runs: [run] }));
    const sibling = [
      { ...record, runId: "run-a", parentSessionId: parent, childSessionId: "child-a", expertId: "expert-a", expertName: "写作", expertTeamId: team.id, expertTeamName: team.name },
      { ...record, runId: "run-b", parentSessionId: parent, childSessionId: "child-b", expertId: "expert-b", expertName: "复核", expertTeamId: team.id, expertTeamName: team.name },
    ];
    for (const entry of sibling) {
      createBackgroundSubAgentRecord({
        runId: entry.runId,
        parentSessionId: entry.parentSessionId,
        childSessionId: entry.childSessionId,
        task: entry.task,
        model: entry.model,
        expertId: entry.expertId,
        expertTeamId: entry.expertTeamId,
        expertTeamName: entry.expertTeamName,
        projectId: entry.projectId,
      });
    }
    const first = projectBackgroundRunDetail(sibling[0], []);
    const second = projectBackgroundRunDetail(sibling[1], []);
    expect(first.expertTeamTasks?.map((task) => task.title)).toEqual(["初稿"]);
    expect(first.expertTeamReports?.map((entry) => entry.memberName)).toEqual(["写作"]);
    expect(second.expertTeamTasks?.length).toBe(1);
    expect(second.expertTeamReports?.length).toBe(1);
    expect(expertTeamRegistry.listRunsForParentSession(parent).length).toBe(1);
  });

  it("binds the exact team run when a dispatch carries teamRunId", () => {
    const now = Date.now();
    const team = {
      id: "team-bound",
      name: "绑定评审团",
      description: "check",
      members: [{ id: "member-bound", expertId: "expert-bound", name: "写作", role: "writer" }],
      createdAt: now,
      updatedAt: now,
    };
    const activeRun = {
      id: "team-run-active",
      teamId: team.id,
      sessionId: "older-parent",
      status: "running" as const,
      createdAt: now,
      updatedAt: now,
      events: [
        {
          type: "task_created" as const,
          task: {
            id: "task-bound", title: "绑定任务", description: "exact", ownerMemberId: "member-bound",
            blockedBy: [], status: "in_progress" as const, revision: 1, updatedAt: now, claimedBy: "member-bound",
          },
        },
      ],
    };
    const prior = readSqliteBackedJson<{ teams?: unknown[]; runs?: unknown[] }>(EXPERT_TEAMS_STORAGE_KEY, {});
    saveSqliteBackedValue(EXPERT_TEAMS_STORAGE_KEY, JSON.stringify({ teams: [...prior.teams ?? [], team], runs: [...prior.runs ?? [], activeRun] }));
    const boundRecord = {
      ...record,
      runId: "run-bound",
      parentSessionId: "current-parent",
      childSessionId: "child-bound",
      expertId: "expert-bound",
      expertName: "写作",
      expertTeamId: team.id,
      expertTeamName: team.name,
      teamRunId: activeRun.id,
    };
    createBackgroundSubAgentRecord({
      runId: boundRecord.runId,
      parentSessionId: boundRecord.parentSessionId,
      childSessionId: boundRecord.childSessionId,
      task: boundRecord.task,
      model: boundRecord.model,
      expertId: boundRecord.expertId,
      expertTeamId: boundRecord.expertTeamId,
      expertTeamName: boundRecord.expertTeamName,
      teamRunId: boundRecord.teamRunId,
      projectId: boundRecord.projectId,
    });
    const detail = projectBackgroundRunDetail(boundRecord, []);
    expect(detail.expertTeamTasks?.map((task) => task.title)).toEqual(["绑定任务"]);
    expect(detail.expertTeamTasks?.[0].claimedBy).toBe("member-bound");
    expect(detail.expertTeamReports).toBeUndefined();
  });
});
