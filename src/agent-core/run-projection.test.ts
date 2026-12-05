import { describe, expect, it } from "vitest";
import type { AgentEvent } from "./events";
import { findAgentRun, projectAgentRuns } from "./run-projection";

const runPrompt = {
  id: "prompt-1",
  content: "scheduled work",
  config: { provider: "mock", model: "mock" },
  run: { runId: "run-1", source: "scheduled" as const, deliveryId: "delivery-1" },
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
      event("turn/completed", 3, { turn: 1, reason: { kind: "completed" } }),
      event("run/settled", 4, {
        runId: "run-1", promptId: "prompt-1", turn: 1, status: "completed", reason: { kind: "completed" },
      }),
    ];

    expect(findAgentRun(events, "run-1")).toMatchObject({
      runId: "run-1", promptId: "prompt-1", source: "scheduled", deliveryId: "delivery-1",
      acceptedAt: 100, startedAt: 200, finishedAt: 400, turn: 1, status: "completed",
    });
    expect(findAgentRun(events, "child-run")).toMatchObject({
      runId: "child-run", promptId: "child-prompt", source: "subagent", parentRunId: "parent-run", status: "queued",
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
});
