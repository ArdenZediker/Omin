import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "../agent-core";
import { ToolNotDispatchedError } from "../agent-core/tools";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  acknowledgeAgentHostClientToolCall: vi.fn(),
  readAgentHostClientToolDeliveries: vi.fn(),
  agentSessionStatus: vi.fn(),
  cancelAgentSession: vi.fn(),
  configureAgentSessionTools: vi.fn(),
  compactAgentSession: vi.fn(),
  compactHistoryNow: vi.fn(),
  createAgentModelConfig: vi.fn(),
  createAgentSession: vi.fn(),
  deleteAgentSession: vi.fn(),
  forkAgentSession: vi.fn(),
  ensureAgentHost: vi.fn(),
  failAgentHostClientToolCall: vi.fn(),
  promptAgentSession: vi.fn(),
  requestAgentHost: vi.fn(),
  readSqliteBackedJson: vi.fn(),
  readAgentEvents: vi.fn(),
  respondAgentHostClientToolCall: vi.fn(),
  rehydrateAgentHostProviders: vi.fn(),
  resumeQueuedAgentRun: vi.fn(),
  saveSqliteBackedValue: vi.fn(),
  startAgentHost: vi.fn(),
  steerAgentSession: vi.fn(),
  subscribeAgentHostClientToolCalls: vi.fn(),
  subscribeAgentHostEvents: vi.fn(),
  waitAgentSessionIdle: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));

vi.mock("./sqliteStorage", () => ({
  readSqliteBackedJson: mocks.readSqliteBackedJson,
  saveSqliteBackedValue: mocks.saveSqliteBackedValue,
}));

vi.mock("./agentHostClient", () => ({
  acknowledgeAgentHostClientToolCall: mocks.acknowledgeAgentHostClientToolCall,
  readAgentHostClientToolDeliveries: mocks.readAgentHostClientToolDeliveries,
  agentSessionStatus: mocks.agentSessionStatus,
  cancelAgentSession: mocks.cancelAgentSession,
  configureAgentSessionTools: mocks.configureAgentSessionTools,
  compactAgentSession: mocks.compactAgentSession,
  createAgentModelConfig: mocks.createAgentModelConfig,
  createAgentSession: mocks.createAgentSession,
  deleteAgentSession: mocks.deleteAgentSession,
  forkAgentSession: mocks.forkAgentSession,
  ensureAgentHost: mocks.ensureAgentHost,
  failAgentHostClientToolCall: mocks.failAgentHostClientToolCall,
  promptAgentSession: mocks.promptAgentSession,
  requestAgentHost: mocks.requestAgentHost,
  readAgentEvents: mocks.readAgentEvents,
  respondAgentHostClientToolCall: mocks.respondAgentHostClientToolCall,
  rehydrateAgentHostProviders: mocks.rehydrateAgentHostProviders,
  resumeQueuedAgentRun: mocks.resumeQueuedAgentRun,
  startAgentHost: mocks.startAgentHost,
  steerAgentSession: mocks.steerAgentSession,
  subscribeAgentHostClientToolCalls: mocks.subscribeAgentHostClientToolCalls,
  subscribeAgentHostEvents: mocks.subscribeAgentHostEvents,
  waitAgentSessionIdle: mocks.waitAgentSessionIdle,
}));

vi.mock("../chat/engine", () => ({
  compactHistoryNow: mocks.compactHistoryNow,
}));

import {
  deleteAgentHostSession,
  forkAgentHostSessionThroughTurn,
  readAgentHostRunOutcome,
  readAgentHostSkillUsage,
  readAgentHostTurnOutlineWindow,
  recoverAgentHostSession,
  readAgentHostTurnOutcome,
  runAgentHostTurn,
  steerAgentHostTurn,
} from "./agentHostRuntime";

describe("readAgentHostTurnOutcome", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requestAgentHost.mockReset().mockResolvedValue({ outcome: null });
    mocks.startAgentHost.mockResolvedValue({ running: true });
    mocks.rehydrateAgentHostProviders.mockImplementation(async (status) => status);
    mocks.readSqliteBackedJson.mockReturnValue({ "omni-1": { hostSessionId: "host-1" } });
  });

  it("reads the bound dispatch turn instead of a later child-session conversation", async () => {
    mocks.agentSessionStatus.mockResolvedValue({ running: false });
    mocks.readAgentEvents.mockResolvedValue([
      { seq: 1, sessionId: "host-1", at: 1, type: "turn/started", payload: { turn: 1 } },
      { seq: 2, sessionId: "host-1", at: 2, type: "user/message", payload: {
        turn: 1, step: 1, message: { id: "dispatch", role: "user", createdAt: 2, content: [] },
      } },
      { seq: 3, sessionId: "host-1", at: 3, type: "assistant/message", payload: {
        turn: 1, step: 1, message: { id: "report", role: "assistant", createdAt: 3, content: [{ type: "text", text: "original report" }] },
      } },
      { seq: 4, sessionId: "host-1", at: 4, type: "turn/completed", payload: { turn: 1, reason: { kind: "completed" } } },
      { seq: 5, sessionId: "host-1", at: 5, type: "turn/started", payload: { turn: 2 } },
      { seq: 6, sessionId: "host-1", at: 6, type: "assistant/message", payload: {
        turn: 2, step: 1, message: { id: "followup", role: "assistant", createdAt: 6, content: [{ type: "text", text: "unrelated follow-up" }] },
      } },
      { seq: 7, sessionId: "host-1", at: 7, type: "turn/completed", payload: { turn: 2, reason: { kind: "completed" } } },
    ] as AgentEvent[]);

    await expect(readAgentHostTurnOutcome("omni-1", { sessionId: "host-1", promptId: "dispatch" }))
      .resolves.toEqual({ status: "completed", report: "original report" });
    expect(mocks.readAgentEvents).toHaveBeenCalledExactlyOnceWith("host-1");
  });

  it.each(["queued", "running"] as const)(
    "preserves an exact Host %s outcome as nonterminal",
    async (status) => {
      mocks.requestAgentHost.mockResolvedValue({ outcome: { status } });
      mocks.readAgentEvents.mockResolvedValue([]);
      await expect(readAgentHostTurnOutcome("omni-1", { sessionId: "host-1", promptId: "dispatch" }))
        .resolves.toEqual({ status });
      expect(mocks.requestAgentHost).toHaveBeenCalledExactlyOnceWith("run.outcome", {
        sessionId: "host-1", promptId: "dispatch",
      });
      expect(mocks.readAgentEvents).not.toHaveBeenCalled();
      expect(mocks.agentSessionStatus).not.toHaveBeenCalled();
      expect(mocks.rehydrateAgentHostProviders).not.toHaveBeenCalled();
    },
  );

  it("uses an exact terminal outcome even when the child session is still running another turn", async () => {
    mocks.agentSessionStatus.mockResolvedValue({ running: true });
    mocks.requestAgentHost.mockResolvedValue({ outcome: { status: "completed", report: "original report" } });

    await expect(readAgentHostTurnOutcome("omni-1", { sessionId: "host-1", promptId: "dispatch" }))
      .resolves.toEqual({ status: "completed", report: "original report" });
    expect(mocks.agentSessionStatus).not.toHaveBeenCalled();
    expect(mocks.readAgentEvents).not.toHaveBeenCalled();
  });

  it("keeps a missing or unfinished dispatch turn unknown even when later turns completed", async () => {
    mocks.agentSessionStatus.mockResolvedValue({ running: false });
    mocks.readAgentEvents.mockResolvedValue([
      { seq: 1, sessionId: "host-1", at: 1, type: "turn/started", payload: { turn: 1 } },
      { seq: 2, sessionId: "host-1", at: 2, type: "user/message", payload: {
        turn: 1, step: 1, message: { id: "different", role: "user", createdAt: 2, content: [] },
      } },
      { seq: 3, sessionId: "host-1", at: 3, type: "turn/started", payload: { turn: 2 } },
      { seq: 4, sessionId: "host-1", at: 4, type: "turn/completed", payload: { turn: 2, reason: { kind: "completed" } } },
    ] as AgentEvent[]);

    await expect(readAgentHostTurnOutcome("omni-1", { sessionId: "host-1", promptId: "missing" }))
      .resolves.toMatchObject({ status: "outcome_unknown" });
    await expect(readAgentHostTurnOutcome("omni-1", { sessionId: "host-1", promptId: "different" }))
      .resolves.toMatchObject({ status: "outcome_unknown" });
  });

  it("uses a durable run settlement instead of inferring success from the turn", async () => {
    mocks.agentSessionStatus.mockResolvedValue({ running: false });
    mocks.readAgentEvents.mockResolvedValue([
      { seq: 1, sessionId: "host-1", at: 1, type: "user/message", payload: {
        turn: 1, step: 1, message: { id: "dispatch", role: "user", createdAt: 1, content: [] },
      } },
      { seq: 2, sessionId: "host-1", at: 2, type: "run/settled", payload: {
        runId: "run-1", promptId: "dispatch", turn: 1, status: "outcome_unknown",
        reason: { kind: "failed", code: "HOST_INTERRUPTED", message: "recovered" },
      } },
    ] as AgentEvent[]);

    await expect(readAgentHostTurnOutcome("omni-1", { sessionId: "host-1", promptId: "dispatch" }))
      .resolves.toMatchObject({ status: "outcome_unknown" });
  });
});

describe("forkAgentHostSessionThroughTurn", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.startAgentHost.mockResolvedValue({ running: true });
    mocks.rehydrateAgentHostProviders.mockImplementation(async (status) => status);
    mocks.readSqliteBackedJson.mockReturnValue({ "omni-source": { hostSessionId: "host-source" } });
  });

  it("locates a completed turn, forks its prefix, and stores the branch mapping", async () => {
    const events = [
      { seq: 1, sessionId: "host-source", at: 1, type: "session/created", payload: { cwd: "/workspace" } },
      { seq: 2, sessionId: "host-source", at: 2, type: "turn/started", payload: { turn: 1 } },
      { seq: 3, sessionId: "host-source", at: 3, type: "user/message", payload: {
        turn: 1, step: 1,
        message: { id: "input", role: "user", createdAt: 3, content: [] },
      } },
      { seq: 4, sessionId: "host-source", at: 4, type: "assistant/message", payload: {
        turn: 1, step: 1,
        message: { id: "answer", role: "assistant", createdAt: 4, content: [] },
      } },
      { seq: 5, sessionId: "host-source", at: 5, type: "turn/completed", payload: { turn: 1, reason: { kind: "completed" } } },
      { seq: 6, sessionId: "host-source", at: 6, type: "turn/started", payload: { turn: 2 } },
      { seq: 7, sessionId: "host-source", at: 7, type: "turn/completed", payload: { turn: 2, reason: { kind: "completed" } } },
    ] as AgentEvent[];
    mocks.requestAgentHost.mockResolvedValue({ events, running: false });
    mocks.forkAgentSession.mockResolvedValue("host-fork");

    await expect(forkAgentHostSessionThroughTurn("omni-source", 1, {
      cwd: "/workspace",
      title: "branch",
      forkedOmniSessionId: "omni-fork",
    })).resolves.toEqual({
      sourceSessionId: "omni-source",
      sourceHostSessionId: "host-source",
      forkedSessionId: "omni-fork",
      forkedHostSessionId: "host-fork",
      turn: 1,
      throughSeq: 5,
    });
    expect(mocks.forkAgentSession).toHaveBeenCalledWith("host-source", {
      throughSeq: 5,
      cwd: "/workspace",
      title: "branch",
    });
    expect(mocks.saveSqliteBackedValue).toHaveBeenCalledWith(
      "omni_agent_host_sessions_v1",
      JSON.stringify({
        "omni-source": { hostSessionId: "host-source" },
        "omni-fork": { hostSessionId: "host-fork" },
      }),
    );
  });

  it("cleans up a forked Host session when the source mapping changes before commit", async () => {
    const events = [
      { seq: 1, sessionId: "host-source", at: 1, type: "turn/started", payload: { turn: 1 } },
      { seq: 2, sessionId: "host-source", at: 2, type: "turn/completed", payload: { turn: 1, reason: { kind: "completed" } } },
    ] as AgentEvent[];
    mocks.requestAgentHost.mockResolvedValue({ events, running: false });
    mocks.forkAgentSession.mockResolvedValue("host-fork");
    mocks.readSqliteBackedJson
      .mockReturnValueOnce({ "omni-source": { hostSessionId: "host-source" } })
      .mockReturnValue({});

    await expect(forkAgentHostSessionThroughTurn("omni-source", 1, {
      cwd: "/workspace",
      forkedOmniSessionId: "omni-fork",
    })).rejects.toThrow("source Agent Host session mapping changed while forking");
    expect(mocks.deleteAgentSession).toHaveBeenCalledWith("host-fork");
  });

  it("returns null when the turn never completes", async () => {
    const events = [
      { seq: 1, sessionId: "host-source", at: 1, type: "turn/started", payload: { turn: 1 } },
    ] as AgentEvent[];
    mocks.requestAgentHost.mockResolvedValue({ events, running: false });
    await expect(forkAgentHostSessionThroughTurn("omni-source", 1, {
      cwd: "/workspace",
      forkedOmniSessionId: "omni-fork",
    })).resolves.toBeNull();
    expect(mocks.forkAgentSession).not.toHaveBeenCalled();
  });
});

describe("readAgentHostRunOutcome", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.startAgentHost.mockResolvedValue({ running: true });
    mocks.readSqliteBackedJson.mockReturnValue({ "omni-1": { hostSessionId: "host-1" } });
  });

  it("reads the exact Host run without fetching the transcript, status, or credentials", async () => {
    mocks.requestAgentHost.mockResolvedValue({ outcome: { status: "completed", report: "report" } });
    await expect(readAgentHostRunOutcome("omni-1", "run-1"))
      .resolves.toEqual({ status: "completed", report: "report" });
    expect(mocks.requestAgentHost).toHaveBeenCalledExactlyOnceWith("run.outcome", { sessionId: "host-1", runId: "run-1" });
    expect(mocks.readAgentEvents).not.toHaveBeenCalled();
    expect(mocks.agentSessionStatus).not.toHaveBeenCalled();
    expect(mocks.rehydrateAgentHostProviders).not.toHaveBeenCalled();
  });

  it("does not return an outcome after the Omni session is remapped", async () => {
    mocks.readSqliteBackedJson
      .mockReturnValueOnce({ "omni-1": { hostSessionId: "host-1" } })
      .mockReturnValueOnce({ "omni-1": { hostSessionId: "host-2" } });
    mocks.requestAgentHost.mockResolvedValue({ outcome: { status: "completed", report: "old" } });
    await expect(readAgentHostRunOutcome("omni-1", "run-1")).resolves.toBeNull();
  });

  it("keeps an accepted unadmitted run queued and exposes its exact resume identity", async () => {
    mocks.requestAgentHost.mockResolvedValue({ outcome: { status: "queued", promptId: "pending-prompt", source: "scheduled" } });
    await expect(readAgentHostRunOutcome("omni-1", "run-queued"))
      .resolves.toEqual({ status: "queued", promptId: "pending-prompt", source: "scheduled" });
  });
});

function completedTurnEvents(): AgentEvent[] {
  return [
    {
      seq: 1,
      sessionId: "host-1",
      at: 1,
      type: "turn/started",
      payload: { turn: 1 },
    },
    {
      seq: 2,
      sessionId: "host-1",
      at: 2,
      type: "assistant/message",
      payload: {
        turn: 1,
        step: 1,
        message: {
          id: "assistant-1",
          role: "assistant",
          createdAt: 2,
          content: [{ type: "text", text: "recovered response" }],
        },
      },
    },
    {
      seq: 3,
      sessionId: "host-1",
      at: 3,
      type: "turn/completed",
      payload: { turn: 1, reason: { kind: "completed" } },
    },
  ] as AgentEvent[];
}

function completedTurnEventsWithCatalogEvidence(): AgentEvent[] {
  const base = completedTurnEvents().map((event) => ({
    ...event,
    seq: event.seq + 1,
    at: event.at + 1,
  }));
  return [
    ...base,
    {
      seq: 5,
      sessionId: "host-1",
      at: 5,
      type: "tool/result",
      payload: {
        turn: 1,
        step: 1,
        callId: "skill-1",
        name: "use_skill",
        isError: false,
        skillUsage: {
          skillId: "report",
          state: "loaded-by-model",
          version: "v1",
          contentHash: "evidence-hash",
        },
        message: {
          id: "tool-result-1",
          role: "tool",
          createdAt: 4,
          content: [{ type: "text", text: "skill body" }],
        },
      },
    },
  ] as AgentEvent[];
}

describe("recoverAgentHostSession", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.startAgentHost.mockResolvedValue({ running: true });
    mocks.rehydrateAgentHostProviders.mockImplementation(async (status) => status);
  });

  it("migrates the v1 string map and recovers missing turns", async () => {
    mocks.readSqliteBackedJson.mockReturnValue({
      "omni-1": "host-1",
    });
    mocks.readAgentEvents
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(completedTurnEvents());

    const messages = await recoverAgentHostSession({
      omniSessionId: "omni-1",
      messages: [{ role: "user", content: "hello" }],
    });

    expect(mocks.startAgentHost).toHaveBeenCalledOnce();
    expect(mocks.readAgentEvents).toHaveBeenNthCalledWith(1, "host-1", undefined, 1);
    expect(mocks.readAgentEvents).toHaveBeenNthCalledWith(2, "host-1");
    expect(messages).toEqual([
      { role: "user", content: "hello" },
      expect.objectContaining({
        role: "project",
        content: "recovered response",
        agentHost: {
          sessionId: "host-1",
          turn: 1,
          completedSeq: 3,
        },
      }),
    ]);
  });

  it("does not start the Host for an unmapped Omni session", async () => {
    mocks.readSqliteBackedJson.mockReturnValue({});

    await expect(recoverAgentHostSession({
      omniSessionId: "omni-1",
      messages: [],
    })).resolves.toBeNull();

    expect(mocks.startAgentHost).not.toHaveBeenCalled();
    expect(mocks.readAgentEvents).not.toHaveBeenCalled();
  });

  it("recovers durable skill evidence and compaction traces for missing turns", async () => {
    mocks.readSqliteBackedJson.mockReturnValue({ "omni-1": { hostSessionId: "host-1" } });
    mocks.readAgentEvents
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          seq: 1,
          sessionId: "host-1",
          at: 1,
          type: "session/compacted",
          payload: {
            trace: {
              id: "compact-precheck-1",
              at: 1,
              trigger: "precheck",
              method: "summarize",
              state: "applied",
              removedCount: 5,
              beforeTokens: 1_400,
              afterTokens: 500,
            },
            beforeMessageCount: 24,
            afterMessageCount: 19,
          },
        },
        ...completedTurnEventsWithCatalogEvidence(),
      ]);

    const messages = await recoverAgentHostSession({
      omniSessionId: "omni-1",
      messages: [{ role: "user", content: "hello" }],
    });

    expect(messages).not.toBeNull();
    const recovered = messages![1];
    expect(recovered.skillUsage).toEqual([{
      skillId: "report",
      state: "loaded-by-model",
      version: "v1",
      contentHash: "evidence-hash",
    }]);
    expect(recovered.compactionTraces).toEqual([{
      id: "compact-precheck-1",
      at: 1,
      trigger: "precheck",
      method: "summarize",
      state: "applied",
      removedCount: 5,
      beforeTokens: 1_400,
      afterTokens: 500,
    }]);
    expect(recovered.content).not.toContain("skill body");
  });
});

describe("deleteAgentHostSession", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.startAgentHost.mockResolvedValue({ running: true });
    mocks.rehydrateAgentHostProviders.mockImplementation(async (status) => status);
    mocks.deleteAgentSession.mockResolvedValue(true);
  });

  it("clears the Omni mapping and deletes the durable Host session", async () => {
    mocks.readSqliteBackedJson.mockReturnValue({
      "omni-1": { hostSessionId: "host-1" },
      "omni-2": { hostSessionId: "host-2" },
    });

    await deleteAgentHostSession("omni-1");

    expect(mocks.startAgentHost).toHaveBeenCalledOnce();
    expect(mocks.deleteAgentSession).toHaveBeenCalledWith("host-1");
    expect(mocks.saveSqliteBackedValue).toHaveBeenCalledWith(
      "omni_agent_host_sessions_v1",
      JSON.stringify({ "omni-2": { hostSessionId: "host-2" } }),
    );
  });

  it("does not start the Host for an unmapped session", async () => {
    mocks.readSqliteBackedJson.mockReturnValue({});

    await deleteAgentHostSession("omni-1");

    expect(mocks.startAgentHost).not.toHaveBeenCalled();
    expect(mocks.deleteAgentSession).not.toHaveBeenCalled();
    expect(mocks.saveSqliteBackedValue).not.toHaveBeenCalled();
  });
});

describe("runAgentHostTurn", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.invoke.mockReset().mockResolvedValue(null);
    mocks.acknowledgeAgentHostClientToolCall.mockReset().mockResolvedValue("claim-token");
    mocks.readAgentHostClientToolDeliveries.mockReset().mockResolvedValue([]);
    mocks.readSqliteBackedJson.mockReturnValue({});
    mocks.ensureAgentHost.mockResolvedValue({ running: true });
    mocks.createAgentSession.mockResolvedValue("host-new");
    mocks.createAgentModelConfig.mockReturnValue({
      provider: "mock",
      model: "mock-model",
    });
    mocks.waitAgentSessionIdle.mockResolvedValue(undefined);
  });

  it.each([true, false])("records workspace changes without blocking the reply when snapshots are available=%s", async (available) => {
    let emit: ((message: unknown) => void) | undefined;
    const changes = { workspacePath: "D:/workspace", files: [], total: 0, added: 0, deleted: 0, uncoveredPaths: [], truncated: false };
    mocks.invoke.mockImplementation(async (command) => {
      if (command === "begin_workspace_changes") {
        if (!available) throw new Error("git unavailable");
        return "snapshot-1";
      }
      return command === "finish_workspace_changes" ? changes : undefined;
    });
    mocks.subscribeAgentHostEvents.mockImplementation(async (listener) => { emit = listener; return () => undefined; });
    mocks.promptAgentSession.mockImplementation(async () => {
      queueMicrotask(() => {
        emit?.({ kind: "event", event: { seq: 1, sessionId: "host-new", at: 1, type: "assistant/message", payload: {
          turn: 1, step: 1, message: { id: "answer", role: "assistant", createdAt: 1, content: [{ type: "text", text: "done" }] },
        } } });
        emit?.({ kind: "event", event: { seq: 2, sessionId: "host-new", at: 2, type: "turn/completed", payload: { turn: 1, reason: { kind: "completed" } } } });
      });
      return "prompt-1";
    });
    const result = await runAgentHostTurn({ omniSessionId: "omni-diff", cwd: "D:/workspace", history: [], prompt: "edit", modelId: "mock-model" });
    expect(result.content).toBe("done");
    expect(result.workspaceChanges).toEqual(available ? changes : undefined);
    if (available) {
      expect(mocks.invoke).toHaveBeenCalledWith("finish_workspace_changes", { snapshotId: "snapshot-1", observedPaths: [] });
      expect(mocks.invoke).toHaveBeenCalledWith("discard_workspace_changes", { snapshotId: "snapshot-1" });
    }
  });

  it("keeps the subscription until the aborted turn's tool receipts are projected", async () => {
    let emit!: (message: unknown) => void;
    const unsubscribe = vi.fn();
    const onToolStep = vi.fn();
    const onInterruptedTurn = vi.fn();
    const controller = new AbortController();
    mocks.subscribeAgentHostEvents.mockImplementation(async (listener) => {
      emit = listener;
      return unsubscribe;
    });
    mocks.promptAgentSession.mockResolvedValue("prompt-cancel");
    mocks.cancelAgentSession.mockResolvedValue(undefined);
    const result = runAgentHostTurn({
      omniSessionId: "omni-cancel", cwd: "D:/workspace", history: [],
      prompt: "write", modelId: "mock-model", signal: controller.signal, onToolStep, onInterruptedTurn,
    });
    const resultAssertion = expect(result).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(mocks.promptAgentSession).toHaveBeenCalledOnce());

    controller.abort();
    expect(mocks.cancelAgentSession).toHaveBeenCalledWith("host-new", "cancelled by UI");
    expect(unsubscribe).not.toHaveBeenCalled();
    emit({ kind: "event", event: {
      seq: 1, sessionId: "host-new", at: 1, type: "tool/result", payload: {
        turn: 1, step: 1, callId: "write-1", name: "write_file", isError: true,
        recovery: "unknown-outcome",
        message: { id: "receipt", role: "tool", createdAt: 1, content: [{ type: "text", text: "结果未知" }] },
      },
    } });
    emit({ kind: "event", event: {
      seq: 2, sessionId: "host-new", at: 2, type: "turn/completed",
      payload: { turn: 1, reason: { kind: "aborted" } },
    } });

    await resultAssertion;
    expect(onToolStep).toHaveBeenCalledWith(expect.objectContaining({
      id: "write-1", name: "write_file", result: "结果未知", recovery: "unknown-outcome",
    }));
    expect(onInterruptedTurn).toHaveBeenCalledWith({
      sessionId: "host-new", turn: 1, completedSeq: 2, interrupted: true,
    });
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("forwards per-call cancellation and returns a not-dispatched receipt", async () => {
    let clientToolListener: ((message: unknown) => void) | undefined;
    let eventListener: ((message: unknown) => void) | undefined;
    let executionSignal: AbortSignal | undefined;
    let rejectExecution!: (error: unknown) => void;
    mocks.subscribeAgentHostEvents.mockImplementation(async (listener) => {
      eventListener = listener;
      return () => undefined;
    });
    mocks.subscribeAgentHostClientToolCalls.mockImplementation(async (listener) => {
      clientToolListener = listener;
      return () => undefined;
    });
    mocks.promptAgentSession.mockImplementation(async () => {
      queueMicrotask(() => clientToolListener?.({
        kind: "native-tool-call", id: "client-call-cancel", tool: "write_file", arguments: "{}",
        sessionId: "host-new", turn: 1, step: 1,
      }));
      return "prompt-cancel";
    });
    mocks.cancelAgentSession.mockResolvedValue(undefined);
    mocks.failAgentHostClientToolCall.mockResolvedValue(undefined);
    const executeClientToolCall = vi.fn((_call, context: { signal: AbortSignal }) => {
      executionSignal = context.signal;
      return new Promise<string>((_resolve, reject) => { rejectExecution = reject; });
    });
    const turnController = new AbortController();
    const result = runAgentHostTurn({
      omniSessionId: "omni-cancel-client", cwd: "D:/workspace", history: [],
      prompt: "write", modelId: "mock-model", signal: turnController.signal,
      executeClientToolCall,
    });
    const resultAssertion = expect(result).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(executionSignal).toBeInstanceOf(AbortSignal));

    clientToolListener?.({
      kind: "native-tool-cancel", id: "client-call-cancel", reason: "stop",
      sessionId: "host-new",
    });
    expect(executionSignal?.aborted).toBe(true);
    rejectExecution(new ToolNotDispatchedError());
    await vi.waitFor(() => expect(mocks.failAgentHostClientToolCall).toHaveBeenCalledWith(
      "client-call-cancel", "claim-token", expect.any(String), "not-dispatched",
    ));

    turnController.abort();
    eventListener?.({ kind: "event", event: {
      seq: 1, sessionId: "host-new", at: 1, type: "turn/completed",
      payload: { turn: 1, reason: { kind: "aborted" } },
    } });
    await resultAssertion;
    expect(mocks.respondAgentHostClientToolCall).not.toHaveBeenCalled();
  });

  it("uses the full session tool catalog and delegates client tools", async () => {
    let eventListener: ((message: unknown) => void) | undefined;
    let clientToolListener: ((call: unknown) => void) | undefined;
    mocks.subscribeAgentHostEvents.mockImplementation(async (listener) => {
      eventListener = listener;
      return () => undefined;
    });
    mocks.subscribeAgentHostClientToolCalls.mockImplementation(async (listener) => {
      clientToolListener = listener;
      return () => undefined;
    });
    mocks.promptAgentSession.mockImplementation(async () => {
      queueMicrotask(() => clientToolListener?.({
        kind: "native-tool-call",
        id: "client-call-1",
        modelCallId: "model-call-1",
        tool: "todo_write",
        arguments: "{\"todos\":[]}",
        sessionId: "host-new",
        turn: 1,
        step: 1,
      }));
      return "prompt-1";
    });
    mocks.respondAgentHostClientToolCall.mockImplementation(async () => {
      const events = [
        {
          seq: 1,
          sessionId: "host-new",
          at: 1,
          type: "tool/call",
          payload: {
            turn: 1,
            step: 1,
            call: {
              id: "model-call-1",
              name: "todo_write",
              arguments: "{\"todos\":[]}",
            },
          },
        },
        {
          seq: 2,
          sessionId: "host-new",
          at: 2,
          type: "tool/result",
          payload: {
            turn: 1,
            step: 1,
            callId: "model-call-1",
            name: "todo_write",
            isError: false,
            message: {
              id: "tool-result-1",
              role: "tool",
              createdAt: 2,
              content: [{ type: "text", text: "todos updated" }],
            },
          },
        },
        {
          seq: 3,
          sessionId: "host-new",
          at: 3,
          type: "assistant/message",
          payload: {
            turn: 1,
            step: 2,
            message: {
              id: "assistant-1",
              role: "assistant",
              createdAt: 3,
              content: [{ type: "text", text: "done" }],
            },
          },
        },
        {
          seq: 4,
          sessionId: "host-new",
          at: 4,
          type: "turn/completed",
          payload: { turn: 1, reason: { kind: "completed" } },
        },
      ] as AgentEvent[];
      for (const event of events) {
        eventListener?.({ kind: "event", event });
      }
    });
    const clientCall = vi.fn(async () => ({
      outputText: "todos updated",
      path: "D:/workspace/TODO.md",
      artifact: { artifactId: "artifact-1", title: "TODO" },
      skillUsage: {
        skillId: "todo-planner",
        state: "loaded-by-model" as const,
        version: "v1",
        contentHash: "hash-1",
      },
    }));

    const resultPromise = runAgentHostTurn({
      omniSessionId: "omni-session",
      cwd: "D:/workspace",
      history: [],
      prompt: "plan",
      modelId: "mock-model",
      tools: [{
        name: "todo_write",
        description: "Write todos",
        parameters: { type: "object" },
      }],
      executeClientToolCall: clientCall,
    });

    await vi.waitFor(() => expect(clientCall).toHaveBeenCalled());
    const result = await resultPromise;
    expect(mocks.configureAgentSessionTools).toHaveBeenCalledWith(
      "host-new",
      [expect.objectContaining({ name: "todo_write" })],
      undefined,
    );
    expect(clientCall).toHaveBeenCalledWith({
      id: "client-call-1",
      name: "todo_write",
      arguments: "{\"todos\":[]}",
    }, { signal: expect.any(AbortSignal) });
    expect(mocks.respondAgentHostClientToolCall).toHaveBeenCalledWith(
      "client-call-1",
      "claim-token",
      {
        content: "todos updated",
        skillUsage: {
          skillId: "todo-planner",
          state: "loaded-by-model",
          version: "v1",
          contentHash: "hash-1",
        },
      },
    );
    expect(mocks.acknowledgeAgentHostClientToolCall).toHaveBeenCalledWith("client-call-1");
    expect(clientCall).toHaveBeenCalledOnce();
    expect(mocks.readAgentHostClientToolDeliveries).toHaveBeenCalledWith("host-new");
    expect(result).toMatchObject({
      content: "done",
      toolCallResults: [{
        id: "model-call-1",
        path: "D:/workspace/TODO.md",
      }],
      steps: [
        expect.objectContaining({ type: "tool_call", name: "todo_write" }),
        {
          type: "artifact",
          artifactId: "artifact-1",
          title: "TODO",
        },
      ],
      agentHost: {
        sessionId: "host-new",
        turn: 1,
        completedSeq: 4,
      },
    });
  });

  it("recovers an unclaimed delivery once and never executes it twice", async () => {
    let clientToolListener: ((call: unknown) => void) | undefined;
    let eventListener: ((message: unknown) => void) | undefined;
    const clientCall = vi.fn(async () => {
      eventListener?.({ kind: "event", event: {
        seq: 1, sessionId: "host-reconnect", at: 1, type: "tool/result",
        payload: {
          turn: 1, step: 1, callId: "client-call-recovery", name: "todo_write",
          isError: false,
          message: { id: "tool-result", role: "tool", createdAt: 1,
            content: [{ type: "text", text: "recovered" }] },
        },
      } });
      eventListener?.({ kind: "event", event: {
        seq: 2, sessionId: "host-reconnect", at: 2, type: "turn/completed",
        payload: { turn: 1, reason: { kind: "completed" } },
      } });
      return "recovered";
    });
    mocks.subscribeAgentHostEvents.mockImplementation(async (listener) => {
      eventListener = listener;
      return () => undefined;
    });
    mocks.subscribeAgentHostClientToolCalls.mockImplementation(async (listener) => {
      clientToolListener = listener;
      return () => undefined;
    });
    mocks.promptAgentSession.mockResolvedValue("prompt-recovery");
    mocks.readAgentHostClientToolDeliveries.mockResolvedValue([
      {
        kind: "native-tool-call", id: "client-call-recovery", tool: "todo_write",
        arguments: "{}", sessionId: "host-reconnect", turn: 1, step: 1,
      },
    ]);
    mocks.readSqliteBackedJson.mockReturnValue({ "omni-recovery": { hostSessionId: "host-reconnect" } });

    const result = await runAgentHostTurn({
      omniSessionId: "omni-recovery", cwd: "D:/workspace", history: [],
      prompt: "resume", modelId: "mock-model",
      tools: [{ name: "todo_write", description: "Write todos", parameters: {} }],
      executeClientToolCall: clientCall,
    });

    expect(clientCall).toHaveBeenCalledExactlyOnceWith({
      id: "client-call-recovery", name: "todo_write", arguments: "{}",
    }, { signal: expect.any(AbortSignal) });
    expect(mocks.acknowledgeAgentHostClientToolCall).toHaveBeenCalledExactlyOnceWith(
      "client-call-recovery",
    );
    expect(clientToolListener).toBeTypeOf("function");
    expect(result.toolCallResults?.[0]).toMatchObject({
      id: "client-call-recovery", result: "recovered",
    });
  });

  it("projects durable content-free artifact metadata from tool results", async () => {
    let eventListener: ((message: unknown) => void) | undefined;
    let clientToolListener: ((call: unknown) => void) | undefined;
    const artifact: import("../chat/artifacts").Artifact = {
      id: "artifact-live", projectId: "project", sessionId: "omni-artifact",
      type: "file", title: "report.md", path: "D:/workspace/report.md",
      url: null, content: null, size: 12, createdAt: 1,
    };
    mocks.readSqliteBackedJson.mockReturnValue({ "omni-artifact": { hostSessionId: "host-artifact" } });
    mocks.subscribeAgentHostEvents.mockImplementation(async (listener) => {
      eventListener = listener;
      return () => undefined;
    });
    mocks.subscribeAgentHostClientToolCalls.mockImplementation(async (listener) => {
      clientToolListener = listener;
      return () => undefined;
    });
    mocks.promptAgentSession.mockImplementation(async () => {
      queueMicrotask(() => {
        clientToolListener?.({
          kind: "native-tool-call", id: "client-artifact", tool: "export_md",
          arguments: "{}", sessionId: "host-artifact", turn: 1, step: 1,
        });
        eventListener?.({ kind: "event", event: {
          seq: 1, sessionId: "host-artifact", at: 1, type: "tool/result",
          payload: {
            turn: 1, step: 1, callId: "client-artifact", name: "export_md",
            isError: false,
            artifacts: [artifact],
            message: { id: "tool-result", role: "tool", createdAt: 1,
              content: [{ type: "text", text: "saved" }] },
          },
        } });
        eventListener?.({ kind: "event", event: {
          seq: 2, sessionId: "host-artifact", at: 2, type: "turn/completed",
          payload: { turn: 1, reason: { kind: "completed" } },
        } });
      });
      return "prompt-artifact";
    });
    const result = await runAgentHostTurn({
      omniSessionId: "omni-artifact", cwd: "D:/workspace", history: [],
      prompt: "export", modelId: "mock-model",
      tools: [{ name: "export_md", description: "Export markdown", parameters: {} }],
      executeClientToolCall: vi.fn(async () => ({
        outputText: "saved", artifacts: [artifact], path: artifact.path ?? undefined,
      })),
    });

    expect(result.toolCallResults?.[0]?.artifacts).toEqual([artifact]);
    const toolStep = result.steps?.find((step) => step.type === "tool_call");
    const stepArtifacts = toolStep?.type === "tool_call" ? toolStep.artifacts : undefined;
    expect(stepArtifacts).toEqual([artifact]);
    expect(result.toolCallResults?.[0]?.artifacts?.every((item) => item.content === null)).toBe(true);
  });

  it("subscribes and restores tools before resuming without enqueuing a duplicate prompt", async () => {
    let eventListener: ((message: unknown) => void) | undefined;
    let clientToolListener: ((call: unknown) => void) | undefined;
    mocks.readSqliteBackedJson.mockReturnValue({ "omni-session": { hostSessionId: "host-existing" } });
    mocks.subscribeAgentHostEvents.mockImplementation(async (listener) => {
      eventListener = listener;
      return () => undefined;
    });
    mocks.subscribeAgentHostClientToolCalls.mockImplementation(async (listener) => {
      clientToolListener = listener;
      return () => undefined;
    });
    mocks.resumeQueuedAgentRun.mockImplementation(async () => {
      queueMicrotask(() => {
        eventListener?.({ kind: "event", event: {
          seq: 10, sessionId: "host-existing", at: 10, type: "assistant/message",
          payload: { turn: 1, step: 1, message: {
            id: "assistant-1", role: "assistant", createdAt: 10,
            content: [{ type: "text", text: "resumed answer" }],
          } },
        } });
        eventListener?.({ kind: "event", event: {
          seq: 11, sessionId: "host-existing", at: 11, type: "turn/completed",
          payload: { turn: 1, reason: { kind: "completed" } },
        } });
      });
    });

    const result = await runAgentHostTurn({
      omniSessionId: "omni-session",
      cwd: "D:/workspace",
      history: [],
      prompt: "already persisted",
      modelId: "mock-model",
      tools: [{ name: "read_file", description: "Read a file", parameters: {} }],
      executeClientToolCall: vi.fn(async () => "ok"),
      runIdentity: { runId: "run-1", source: "scheduled" },
      resumeQueuedRun: { promptId: "prompt-1", runId: "run-1" },
    });

    expect(mocks.resumeQueuedAgentRun).toHaveBeenCalledWith("host-existing", "prompt-1", "run-1", [
      expect.objectContaining({ name: "read_file" }),
    ], undefined);
    expect(mocks.promptAgentSession).not.toHaveBeenCalled();
    expect(result.content).toBe("resumed answer");
    expect(clientToolListener).toBeTypeOf("function");
  });

  it("persists precheck compaction to the host session before prompting", async () => {
    let eventListener: ((message: unknown) => void) | undefined;
    const onCompactionTrace = vi.fn();
    const trace = {
      id: "compact-precheck-runtime",
      at: 1,
      trigger: "precheck",
      method: "summarize",
      state: "applied",
      removedCount: 6,
      beforeTokens: 1_500,
      afterTokens: 480,
    } as const;
    const history = [{ role: "user", content: "old question" }] as never[];
    mocks.readSqliteBackedJson.mockReturnValue({ "omni-compaction": { hostSessionId: "host-compaction" } });
    mocks.compactHistoryNow.mockResolvedValue({
      messages: [],
      compaction: {
        removedCount: 6,
        fallback: false,
        trace,
      },
    });
    mocks.subscribeAgentHostEvents.mockImplementation(async (listener) => {
      eventListener = listener;
      return () => undefined;
    });
    mocks.subscribeAgentHostClientToolCalls.mockResolvedValue(() => undefined);
    mocks.promptAgentSession.mockImplementation(async () => {
      queueMicrotask(() => {
        eventListener?.({ kind: "event", event: {
          seq: 1, sessionId: "host-compaction", at: 1, type: "assistant/message",
          payload: { turn: 1, step: 1, message: {
            id: "assistant-compaction", role: "assistant", createdAt: 1,
            content: [{ type: "text", text: "after compaction" }],
          } },
        } });
        eventListener?.({ kind: "event", event: {
          seq: 2, sessionId: "host-compaction", at: 2, type: "turn/completed",
          payload: { turn: 1, reason: { kind: "completed" } },
        } });
      });
      return "prompt-compaction";
    });

    const result = await runAgentHostTurn({
      omniSessionId: "omni-compaction",
      cwd: "D:/workspace",
      history,
      prompt: "continue",
      modelId: "mock-model",
      onCompactionTrace: onCompactionTrace,
    });

    expect(onCompactionTrace).toHaveBeenCalledWith(trace);
    expect(mocks.compactAgentSession).toHaveBeenCalledWith("host-compaction", trace, {
      beforeMessageCount: 1,
      afterMessageCount: 0,
    });
    expect(result.content).toBe("after compaction");
  });

  it.each(["completed", "aborted", "failed"] as const)("projects queued follow-up turns separately when the later turn is %s", async (status) => {
    let eventListener: ((message: unknown) => void) | undefined;
    let resolveIdle!: () => void;
    const onInterruptedQueue = vi.fn();
    mocks.subscribeAgentHostEvents.mockImplementation(async (listener) => {
      eventListener = listener;
      return () => undefined;
    });
    mocks.promptAgentSession.mockResolvedValue("prompt-1");
    mocks.waitAgentSessionIdle.mockImplementation(() =>
      new Promise<void>((resolve) => {
        resolveIdle = resolve;
      })
    );

    const resultPromise = runAgentHostTurn({
      omniSessionId: "omni-session",
      cwd: "D:/workspace",
      history: [],
      prompt: "plan",
      modelId: "mock-model",
      runIdentity: { runId: "run-1", source: "scheduled", deliveryId: "delivery-1" },
      onInterruptedQueue,
    });

    await vi.waitFor(() => {
      expect(mocks.promptAgentSession).toHaveBeenCalledWith(
        "host-new",
        "plan",
        { provider: "mock", model: "mock-model" },
        undefined,
        undefined,
        { runId: "run-1", source: "scheduled", deliveryId: "delivery-1" },
        undefined,
      );
    });

    const emit = (event: AgentEvent) => {
      eventListener?.({ kind: "event", event });
    };
    emit({
      seq: 1,
      sessionId: "host-new",
      at: 1,
      type: "turn/started",
      payload: { turn: 1 },
    });
    emit({
      seq: 2,
      sessionId: "host-new",
      at: 2,
      type: "user/message",
      payload: {
        turn: 1,
        step: 1,
        message: {
          id: "prompt-1",
          role: "user",
          createdAt: 2,
          content: [{ type: "text", text: "plan" }],
        },
      },
    });
    emit({
      seq: 3,
      sessionId: "host-new",
      at: 3,
      type: "assistant/message",
      payload: {
        turn: 1,
        step: 1,
        message: {
          id: "assistant-1",
          role: "assistant",
          createdAt: 2,
          content: [{ type: "text", text: "first" }],
        },
      },
    });
    emit({
      seq: 4,
      sessionId: "host-new",
      at: 4,
      type: "turn/completed",
      payload: { turn: 1, reason: { kind: "completed" } },
    });
    await vi.waitFor(() => {
      expect(mocks.waitAgentSessionIdle).toHaveBeenCalledWith("host-new");
    });
    emit({
      seq: 5,
      sessionId: "host-new",
      at: 5,
      type: "turn/started",
      payload: { turn: 2 },
    });
    emit({
      seq: 6,
      sessionId: "host-new",
      at: 6,
      type: "user/message",
      payload: {
        turn: 2,
        step: 1,
        message: {
          id: "followup-1",
          role: "user",
          createdAt: 4,
          content: [{ type: "text", text: "补充" }],
        },
      },
    });
    emit({
      seq: 7,
      sessionId: "host-new",
      at: 6,
      type: "assistant/message",
      payload: {
        turn: 2,
        step: 1,
        message: {
          id: "assistant-2",
          role: "assistant",
          createdAt: 5,
          content: [{ type: "text", text: "second" }],
        },
      },
    });
    emit({
      seq: 8,
      sessionId: "host-new",
      at: 7,
      type: "turn/completed",
      payload: { turn: 2, reason: status === "failed"
        ? { kind: "failed", code: "MODEL_ERROR", message: "follow-up failed" }
        : { kind: status } },
    });
    resolveIdle();

    const replies = [
      { turn: 1, promptIds: ["prompt-1"], message: expect.objectContaining({ content: "first" }) },
      { turn: 2, promptIds: ["followup-1"], message: expect.objectContaining({ content: "second" }) },
    ];
    if (status !== "completed") {
      await expect(resultPromise).rejects.toThrow(status === "aborted" ? "Request aborted" : "follow-up failed");
      expect(onInterruptedQueue).toHaveBeenCalledWith(replies);
      return;
    }
    await expect(resultPromise).resolves.toMatchObject({
      content: "first\n\nsecond",
      agentHost: {
        sessionId: "host-new",
        turn: 2,
        completedSeq: 8,
      },
      agentHostTurnReplies: replies,
    });
    expect(onInterruptedQueue).not.toHaveBeenCalled();
  });
});

describe("steerAgentHostTurn", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.ensureAgentHost.mockResolvedValue({ running: true });
    mocks.agentSessionStatus.mockResolvedValue({ running: true });
    mocks.createAgentModelConfig.mockReturnValue({
      provider: "mock",
      model: "mock-model",
    });
    mocks.steerAgentSession.mockResolvedValue("steer-1");
    mocks.readSqliteBackedJson.mockReturnValue({
      "omni-1": { hostSessionId: "host-1" },
    });
  });

  it("adds text and images to the active Host turn", async () => {
    await expect(steerAgentHostTurn({
      omniSessionId: "omni-1",
      content: "补充上下文",
      images: [{ src: "data:image/png;base64,AAAA", name: "shot.png" }],
      modelId: "mock-model",
    })).resolves.toBe("steer-1");

    expect(mocks.agentSessionStatus).toHaveBeenCalledWith("host-1");
    expect(mocks.steerAgentSession).toHaveBeenCalledWith(
      "host-1",
      "补充上下文",
      { provider: "mock", model: "mock-model" },
      undefined,
      [{ src: "data:image/png;base64,AAAA", name: "shot.png" }],
      undefined,
      undefined,
    );
  });

  it("uses the captured Host session and turn for a delayed steering request", async () => {
    await expect(steerAgentHostTurn({
      omniSessionId: "omni-1",
      content: "补充",
      modelId: "mock-model",
      expected: { sessionId: "captured-host", turn: 7 },
    })).resolves.toBe("steer-1");

    expect(mocks.agentSessionStatus).not.toHaveBeenCalled();
    expect(mocks.steerAgentSession).toHaveBeenCalledWith(
      "captured-host", "补充", { provider: "mock", model: "mock-model" }, undefined, undefined, 7,
    );
  });

  it("does not create a second turn when the answer already finished", async () => {
    mocks.agentSessionStatus.mockResolvedValue({ running: false });

    await expect(steerAgentHostTurn({
      omniSessionId: "omni-1",
      content: "晚到的消息",
      modelId: "mock-model",
      startupTimeoutMs: 0,
    })).rejects.toThrow("当前回答已经结束");

    expect(mocks.steerAgentSession).not.toHaveBeenCalled();
  });

  it("waits through the startup race until the Host session is running", async () => {
    mocks.readSqliteBackedJson
      .mockReturnValueOnce({})
      .mockReturnValue({ "omni-1": { hostSessionId: "host-1" } });
    mocks.agentSessionStatus
      .mockResolvedValueOnce({ running: false })
      .mockResolvedValueOnce({ running: true });

    await expect(steerAgentHostTurn({
      omniSessionId: "omni-1",
      content: "启动后补充",
      modelId: "mock-model",
      startupTimeoutMs: 1_000,
    })).resolves.toBe("steer-1");

    expect(mocks.agentSessionStatus).toHaveBeenCalledTimes(2);
    expect(mocks.steerAgentSession).toHaveBeenCalledOnce();
  });

  it("passes catalog-visible skill evidence when steering an active turn", async () => {
    const skillUsage = [{
      skillId: "catalog-skill",
      state: "catalog-visible" as const,
      contentHash: "catalog-hash",
    }];

    await expect(steerAgentHostTurn({
      omniSessionId: "omni-1",
      content: "补充上下文",
      modelId: "mock-model",
      skillUsage,
    })).resolves.toBe("steer-1");

    expect(mocks.steerAgentSession).toHaveBeenCalledWith(
      "host-1",
      "补充上下文",
      { provider: "mock", model: "mock-model" },
      undefined,
      undefined,
      undefined,
      skillUsage,
    );
  });
});

describe("readAgentHostTurnOutlineWindow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.startAgentHost.mockResolvedValue({ running: true });
    mocks.rehydrateAgentHostProviders.mockImplementation(async (status) => status);
    mocks.readSqliteBackedJson.mockReturnValue({ "omni-1": { hostSessionId: "host-1" } });
  });

  it("pages outline entries from durable turn boundaries", async () => {
    const start = (seq: number, turn: number) => ({
      seq,
      sessionId: "host-1",
      at: seq,
      type: "turn/started",
      payload: { turn },
    } as AgentEvent);
    const message = (seq: number, turn: number, text: string) => ({
      seq,
      sessionId: "host-1",
      at: seq,
      type: "user/message",
      payload: {
        turn,
        step: 1,
        message: {
          id: `user-${turn}`,
          role: "user",
          createdAt: seq,
          content: [{ type: "text", text }],
        },
      },
    } as AgentEvent);
    const completed = (seq: number, turn: number) => ({
      seq,
      sessionId: "host-1",
      at: seq,
      type: "turn/completed",
      payload: { turn, reason: { kind: "completed" } },
    } as AgentEvent);
    mocks.requestAgentHost.mockImplementation(async (_command: string, params: {
      sessionId: string;
      afterSeq?: number;
      limit?: number;
    }) => {
      expect(params.sessionId).toBe("host-1");
      expect(params.limit).toBe(100);
      const afterSeq = params.afterSeq ?? 0;
      const allEvents = [
        start(1, 1), message(2, 1, "第一轮"), completed(3, 1),
        start(4, 2), message(5, 2, "第二轮"), completed(6, 2),
        start(7, 3), message(8, 3, "第三轮"),
      ];
      return {
        events: allEvents.filter((event) => event.seq > afterSeq),
        running: false,
      };
    });

    const firstPage = await readAgentHostTurnOutlineWindow("omni-1", { limit: 2 });
    expect(firstPage).toEqual({
      hostSessionId: "host-1",
      turns: [
        { turn: 1, seq: 1, prompt: "第一轮", response: "" },
        { turn: 2, seq: 4, prompt: "第二轮", response: "" },
      ],
      hasMore: true,
      lastTurnSeq: 4,
    });

    const secondPage = await readAgentHostTurnOutlineWindow("omni-1", {
      afterTurnSeq: firstPage.lastTurnSeq ?? 0,
      limit: 2,
    });
    expect(secondPage).toEqual({
      hostSessionId: "host-1",
      turns: [{ turn: 3, seq: 7, prompt: "第三轮", response: "" }],
      hasMore: false,
      lastTurnSeq: 7,
    });
    expect(mocks.requestAgentHost).toHaveBeenNthCalledWith(
      1,
      "session.inspect",
      { sessionId: "host-1", afterSeq: 0, limit: 100 },
    );
    expect(mocks.requestAgentHost).toHaveBeenNthCalledWith(
      2,
      "session.inspect",
      { sessionId: "host-1", afterSeq: 4, limit: 100 },
    );
  });

  it("returns an empty page for an unmapped session without starting the Host", async () => {
    mocks.readSqliteBackedJson.mockReturnValue({});
    const page = await readAgentHostTurnOutlineWindow("omni-1");
    expect(page).toEqual({ hostSessionId: "", turns: [], hasMore: false, lastTurnSeq: null });
    expect(mocks.startAgentHost).not.toHaveBeenCalled();
  });
});

describe("readAgentHostSkillUsage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.startAgentHost.mockResolvedValue({ running: true });
    mocks.rehydrateAgentHostProviders.mockImplementation(async (status) => status);
    mocks.readSqliteBackedJson.mockReturnValue({ "omni-1": { hostSessionId: "host-1" } });
  });

  it("returns deduplicated durable skill evidence with the latest turn", async () => {
    mocks.readAgentEvents.mockResolvedValue([
      {
        seq: 1,
        sessionId: "host-1",
        at: 1,
        type: "tool/result",
        payload: {
          turn: 1,
          step: 1,
          callId: "skill-1",
          name: "use_skill",
          isError: false,
          skillUsage: {
            skillId: "report",
            state: "loaded-by-model",
            version: "v1",
            contentHash: "hash-1",
          },
          message: {
            id: "tool-result-1",
            role: "tool",
            createdAt: 1,
            content: [{ type: "text", text: "skill body" }],
          },
        },
      },
      {
        seq: 2,
        sessionId: "host-1",
        at: 2,
        type: "tool/result",
        payload: {
          turn: 3,
          step: 1,
          callId: "skill-2",
          name: "use_skill",
          isError: true,
          skillUsage: {
            skillId: "report",
            state: "load-failed",
            contentHash: "hash-2",
            failureReason: "missing",
          },
          message: {
            id: "tool-result-2",
            role: "tool",
            createdAt: 2,
            content: [{ type: "text", text: "missing skill" }],
          },
        },
      },
      {
        seq: 3,
        sessionId: "host-1",
        at: 3,
        type: "tool/result",
        payload: {
          turn: 5,
          step: 1,
          callId: "skill-3",
          name: "use_skill",
          isError: false,
          skillUsage: {
            skillId: "report",
            state: "loaded-by-model",
            version: "v2",
            contentHash: "hash-1",
          },
          message: {
            id: "tool-result-3",
            role: "tool",
            createdAt: 3,
            content: [{ type: "text", text: "latest skill body" }],
          },
        },
      },
    ] as AgentEvent[]);

    await expect(readAgentHostSkillUsage("omni-1")).resolves.toEqual([
      {
        skillId: "report",
        state: "loaded-by-model",
        version: "v2",
        contentHash: "hash-1",
        turn: 5,
      },
      {
        skillId: "report",
        state: "load-failed",
        contentHash: "hash-2",
        failureReason: "missing",
        turn: 3,
      },
    ]);
  });

  it("returns no evidence for an unmapped session without starting the Host", async () => {
    mocks.readSqliteBackedJson.mockReturnValue({});
    await expect(readAgentHostSkillUsage("omni-1")).resolves.toEqual([]);
    expect(mocks.startAgentHost).not.toHaveBeenCalled();
  });
});
