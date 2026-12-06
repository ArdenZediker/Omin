import { describe, expect, it } from "vitest";
import type { AgentEvent } from "./events";
import { findAgentRun, findAgentRunByPrompt, projectAgentRunOutcome, projectAgentRuns } from "./run-projection";

const runPrompt = {
  id: "prompt-1",
  content: "scheduled work",
  config: { provider: "mock", model: "mock" },
  run: { runId: "run-1", source: "scheduled" as const, deliveryId: "delivery-1", taskFingerprint: "task-fingerprint" },
};

function event<T extends AgentEvent["type"]>(type: T, seq: number, payload: Extract<AgentEvent, { type: T }> ["payload"]): Extract<AgentEvent, { type: T }> {
  return { seq, sessionId: "host-1", at: seq * 100, type, payload } as Extract<AgentEvent, { type: T }>;
}

describe("projectAgentRuns", () => {
  it("folds acceptance, execution and settlement while preserving parent and delivery links", () => {
    const childPrompt = {
      ...runPrompt,
      id: "child-prompt",
      run: { runId: "child-run", source: "subagent" as const, parentRunId: "parent-run" },
    };
    const events: AgentEvent[] = [
      event("agent/inbox/spliced", 1, { target: "next-turn", start: 0, inserted: [runPrompt, childPrompt] }),
      event("run/started", 2, {
        ...runPrompt.run, promptId: runPrompt.id, turn: 1,
      }),
      event("run/recovered", 3, {
        runId: "run-1", promptId: "prompt-1", attempt: 1, acceptanceSeq: 1,
        provider: "mock", model: "mock", taskFingerprint: "task-fingerprint",
        toolSchemaFingerprint: "tools-hash", systemContextFingerprint: "system-hash",
        authorization: "current-executor-policy",
      }),
      event("turn/completed", 4, { turn: 1, reason: { kind: "completed" } }),
      event("run/settled", 5, {
        runId: "run-1", promptId: "prompt-1", turn: 1, status: "completed", reason: { kind: "completed" },
      }),
    ];

    expect(findAgentRun(events, "run-1")).toMatchObject({
      runId: "run-1", promptId: "prompt-1", source: "scheduled", deliveryId: "delivery-1", taskFingerprint: "task-fingerprint",
      acceptedAt: 100, startedAt: 200, finishedAt: 500, turn: 1, status: "completed",
      recoveryAttempts: [{ attempt: 1, acceptanceSeq: 1, provider: "mock", model: "mock",
        taskFingerprint: "task-fingerprint", toolSchemaFingerprint: "tools-hash",
        systemContextFingerprint: "system-hash", authorization: "current-executor-policy" }],
    });
    expect(findAgentRun(events, "child-run")).toMatchObject({
      runId: "child-run", promptId: "child-prompt", source: "subagent", parentRunId: "parent-run", status: "queued",
      recoveryAttempts: [],
    });
  });

  it.each([
    ["accepted before execution", "queued"],
    ["started but not settled", "running"],
    ["turn ended without run settlement", "outcome_unknown"],
  ] as const)("preserves the correct state for %s", (label, expected) => {
    const events: AgentEvent[] = [event("agent/inbox/spliced", 1, {
      target: "next-turn", start: 0, inserted: [runPrompt],
    })];
    if (label !== "accepted before execution") {
      events.push(event("run/started", 2, { ...runPrompt.run, promptId: runPrompt.id, turn: 1 }));
    }
    if (label === "turn ended without run settlement") {
      events.push(event("turn/completed", 3, { turn: 1, reason: { kind: "failed", code: "INTERRUPTED", message: "lost" } }));
    }

    expect(projectAgentRuns(events)[0]?.status).toBe(expected);
  });

  it("projects recovery credentials only onto the accepted run and deduplicates repeated event ids", () => {
    const recovery = event("run/recovered", 2, {
      runId: "run-1", promptId: "prompt-1", attempt: 1, acceptanceSeq: 1,
      provider: "openai", model: "model-x", taskFingerprint: "task-fingerprint",
      toolSchemaFingerprint: "tools-hash", systemContextFingerprint: "system-hash",
      authorization: "current-executor-policy",
    });
    const runs = projectAgentRuns([
      event("agent/inbox/spliced", 1, { target: "next-turn", start: 0, inserted: [runPrompt] }),
      recovery,
      { ...recovery, seq: 3 },
      event("run/recovered", 4, { ...recovery.payload, promptId: "another-prompt", attempt: 2 }),
    ]);
    expect(runs[0]?.recoveryAttempts).toEqual([{
      attempt: 1, acceptanceSeq: 1, provider: "openai", model: "model-x",
      taskFingerprint: "task-fingerprint", toolSchemaFingerprint: "tools-hash",
      systemContextFingerprint: "system-hash", authorization: "current-executor-policy",
    }]);
  });

  it("records queued-run tool rehydration only for the accepted prompt", () => {
    const childPrompt = {
      ...runPrompt,
      id: "child-prompt",
      run: { runId: "child-run", source: "subagent" as const, parentRunId: "parent-run" },
    };
    const events: AgentEvent[] = [
      event("agent/inbox/spliced", 1, { target: "next-turn", start: 0, inserted: [runPrompt, childPrompt] }),
      event("session/tools-rehydrated", 2, {
        runId: "run-1",
        promptId: "prompt-1",
        source: "session/tools-configured",
        toolSchemaFingerprint: "tools-hash",
        toolCount: 3,
      }),
      event("session/tools-rehydrated", 3, {
        runId: "unknown-run",
        promptId: "prompt-1",
        source: "session/tools-configured",
        toolSchemaFingerprint: "tools-hash",
        toolCount: 3,
      }),
      event("session/tools-rehydrated", 4, {
        runId: "child-run",
        promptId: "prompt-1",
        source: "session/tools-configured",
        toolSchemaFingerprint: "tools-hash",
        toolCount: 3,
      }),
    ];
    expect(findAgentRun(events, "run-1")?.toolRehydrations).toEqual([{
      source: "session/tools-configured",
      toolSchemaFingerprint: "tools-hash",
      toolCount: 3,
    }]);
    expect(findAgentRun(events, "child-run")?.toolRehydrations).toEqual([]);
  });
});

describe("projectAgentRunOutcome", () => {
  const accepted = event("agent/inbox/spliced", 1, { target: "next-turn", start: 0, inserted: [runPrompt] });
  const started = event("run/started", 2, { ...runPrompt.run, promptId: runPrompt.id, turn: 1 });
  const completed = event("turn/completed", 3, { turn: 1, reason: { kind: "completed" } });
  const settled = event("run/settled", 4, {
    runId: runPrompt.run.runId, promptId: runPrompt.id, turn: 1, status: "completed", reason: { kind: "completed" },
  });
  const message = (seq: number, turn: number, text: string) => event("assistant/message", seq, {
    step: 1, turn, message: { id: `m-${seq}`, role: "assistant", content: [{ type: "text", text }], createdAt: seq },
  });

  it("exposes the pending prompt identity only when it is safe to consider resuming", () => {
    expect(projectAgentRunOutcome([accepted], "run-1", false)).toEqual({
      status: "queued", promptId: "prompt-1", source: "scheduled",
    });
    expect(projectAgentRunOutcome([accepted], "run-1", true)).toEqual({ status: "running" });
  });

  it("requires a durable settlement and does not substitute a later conversation's reply", () => {
    const base = [accepted, started, message(3, 1, "original"), { ...completed, seq: 4 }];
    expect(projectAgentRunOutcome(base, "run-1", false)).toMatchObject({ status: "outcome_unknown" });
    expect(projectAgentRunOutcome([...base, { ...settled, seq: 5 }, message(6, 2, "unrelated")], "run-1", true))
      .toEqual({ status: "completed", report: "original" });
  });

  it("distinguishes a settled tool-only answer from a genuinely empty run", () => {
    const result = event("tool/result", 3, {
      turn: 1, step: 1, callId: "tool-1", name: "read_file", isError: false,
      message: { id: "result-1", role: "tool", content: [{ type: "text", text: "private contents" }], createdAt: 3 },
    });
    expect(projectAgentRunOutcome([accepted, started, result, settled], "run-1", false)).toEqual({ status: "completed" });
    expect(projectAgentRunOutcome([accepted, started, settled], "run-1", false)).toMatchObject({ status: "failed" });
  });
});

describe("findAgentRunByPrompt", () => {
  it("selects only the run admitted by this prompt", () => {
    const secondPrompt = { ...runPrompt, id: "prompt-2", run: { runId: "run-2", source: "subagent" as const } };
    const events: AgentEvent[] = [
      event("agent/inbox/spliced", 1, { target: "next-turn", start: 0, inserted: [runPrompt, secondPrompt] }),
      event("run/started", 2, { ...runPrompt.run, promptId: runPrompt.id, turn: 1 }),
      event("run/settled", 3, {
        runId: runPrompt.run.runId, promptId: runPrompt.id, turn: 1,
        status: "completed", reason: { kind: "completed" },
      }),
    ];
    expect(findAgentRunByPrompt(events, "prompt-2")).toMatchObject({ runId: "run-2", status: "queued" });
    expect(findAgentRunByPrompt(events, "missing")).toBeNull();
  });
});
