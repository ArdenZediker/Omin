import { describe, expect, it } from "vitest";
import type { AgentEvent, AgentAssistantStreamFrame } from "../agent-core";
import { AgentHostAssistantStream } from "./agentHostAssistantStream";

function frame(payload: AgentAssistantStreamFrame): AgentEvent {
  return { seq: 0, sessionId: "session", at: 1, type: "assistant/stream", durable: false, payload } as AgentEvent;
}

const start = frame({ type: "start", attemptId: "attempt", revision: 1, turn: 1, step: 1 });
const first = frame({ type: "chunk", attemptId: "attempt", revision: 2, index: 0,
  record: { time: 1, chunk: { type: "text-delta", text: "first" } } });
const settlement = { seq: 4, sessionId: "session", at: 2, type: "assistant/message", payload: {
  turn: 1, step: 1, attemptId: "attempt",
  message: { id: "answer", role: "assistant", createdAt: 2, content: [{ type: "text", text: "firstsecond" }] },
} } as AgentEvent;

describe("AgentHostAssistantStream", () => {
  it("holds durable settlement until the matching terminal frame and ignores duplicate chunks", () => {
    const stream = new AgentHostAssistantStream();
    expect(stream.accept(start)).toEqual([]);
    expect(stream.accept(first)).toMatchObject([{ type: "assistant/chunk", payload: { chunk: { text: "first" } } }]);
    expect(stream.accept(first)).toEqual([]);
    expect(stream.accept(settlement)).toEqual([]);
    expect(stream.accept(frame({ type: "end", attemptId: "attempt", revision: 3, index: 1,
      outcome: { kind: "committed", eventType: "assistant/message", seq: 4 } }))).toEqual([settlement]);
    expect(stream.needsBaseline).toBe(false);
  });

  it("recovers a missing chunk from baseline without duplicating the visible prefix", () => {
    const stream = new AgentHostAssistantStream();
    stream.accept(start);
    stream.accept(first);
    expect(stream.accept(frame({ type: "chunk", attemptId: "attempt", revision: 4, index: 2,
      record: { time: 3, chunk: { type: "text-delta", text: "third" } } }))).toEqual([]);
    expect(stream.needsBaseline).toBe(true);
    const restored = stream.replace({ revision: 4, activeAttempt: {
      attemptId: "attempt", startedAfterSeq: 2, turn: 1, step: 1, nextIndex: 3,
      records: [
        { time: 1, chunk: { type: "text-delta", text: "first" } },
        { time: 2, chunk: { type: "text-delta", text: "second" } },
        { time: 3, chunk: { type: "text-delta", text: "third" } },
      ],
    } }, []);
    expect(restored).toMatchObject([
      { payload: { chunk: { text: "second" } } },
      { payload: { chunk: { text: "third" } } },
    ]);
    expect(stream.needsBaseline).toBe(false);
  });

  it("requires a baseline if terminal settlement is missing or the start was missed", () => {
    const stream = new AgentHostAssistantStream();
    stream.accept(first);
    expect(stream.needsBaseline).toBe(true);
    expect(stream.replace({ revision: 3 }, [settlement])).toEqual([settlement]);
    const another = new AgentHostAssistantStream();
    another.accept(start);
    another.accept(first);
    another.accept(frame({ type: "end", attemptId: "attempt", revision: 3, index: 1,
      outcome: { kind: "committed", eventType: "assistant/message", seq: 4 } }));
    expect(another.needsBaseline).toBe(true);
  });

  it("requests recovery when a turn ends without its stream terminal frame", () => {
    const stream = new AgentHostAssistantStream();
    stream.accept(start);
    stream.accept(first);
    stream.accept(settlement);
    const completed = { seq: 5, sessionId: "session", at: 3, type: "turn/completed",
      payload: { turn: 1, reason: { kind: "completed" } } } as AgentEvent;
    expect(stream.accept(completed)).toEqual([]);
    expect(stream.needsBaseline).toBe(true);
    expect(stream.replace({ revision: 3 }, [settlement, completed])).toEqual([settlement, completed]);
  });
});
