import type { AgentAssistantStreamBaseline, AgentEvent } from "../agent-core";

type StreamFrame = Extract<AgentEvent, { type: "assistant/stream" }>;

export class AgentHostAssistantStream {
  private revision = 0;
  private active?: { attemptId: string; turn: number; step: number; nextIndex: number };
  private readonly delivered = new Map<string, number>();
  private readonly pending = new Map<number, AgentEvent>();
  private sawFramedStream = false;
  needsBaseline = false;

  accept(event: AgentEvent): AgentEvent[] {
    if (event.type === "assistant/chunk") return this.sawFramedStream ? [] : [event];
    if (event.type !== "assistant/stream") {
      if (this.pending.size && (event.type === "step/completed" || event.type === "turn/completed")) {
        return this.rebaseline();
      }
      if (this.active && (event.type === "assistant/message" || event.type === "assistant/attempt")
        && this.active.attemptId === event.payload.attemptId) {
        this.pending.set(event.seq, event);
        return [];
      }
      return [event];
    }
    this.sawFramedStream = true;
    const frame = event.payload;
    if (frame.revision <= this.revision) return [];
    if (this.needsBaseline) return [];
    if (this.revision > 0 && frame.revision !== this.revision + 1) return this.rebaseline();
    if (frame.type === "start") {
      if (this.active) return this.rebaseline();
      this.active = { ...frame, nextIndex: 0 };
      this.revision = frame.revision;
      return [];
    }
    const active = this.active;
    if (!active || active.attemptId !== frame.attemptId || active.nextIndex !== frame.index) {
      return this.rebaseline();
    }
    this.revision = frame.revision;
    if (frame.type === "chunk") {
      active.nextIndex += 1;
      this.delivered.set(frame.attemptId, active.nextIndex);
      return this.chunk(event, frame.record.chunk);
    }
    this.active = undefined;
    if (frame.outcome.kind === "abandoned") {
      if (this.pending.size) return this.rebaseline();
      this.delivered.delete(frame.attemptId);
      return [];
    }
    const settlement = this.pending.get(frame.outcome.seq);
    if (!settlement || settlement.type !== frame.outcome.eventType) return this.rebaseline();
    this.pending.delete(frame.outcome.seq);
    this.delivered.delete(frame.attemptId);
    return [settlement];
  }

  replace(baseline: AgentAssistantStreamBaseline, events: readonly AgentEvent[]): AgentEvent[] {
    const output: AgentEvent[] = [];
    this.revision = baseline.revision;
    this.sawFramedStream = true;
    this.needsBaseline = false;
    this.pending.clear();
    this.active = undefined;
    const opening = baseline.activeAttempt;
    if (opening) {
      this.active = {
        attemptId: opening.attemptId,
        turn: opening.turn,
        step: opening.step,
        nextIndex: opening.nextIndex,
      };
      for (const event of events) output.push(...this.accept(event));
      const delivered = this.delivered.get(opening.attemptId) ?? 0;
      for (let index = delivered; index < opening.nextIndex; index += 1) {
        const record = opening.records[index];
        if (!record) continue;
        output.push(...this.chunk({
          seq: 0, sessionId: events[0]?.sessionId ?? "", at: record.time,
          type: "assistant/stream", durable: false,
          payload: { type: "chunk", attemptId: opening.attemptId, revision: baseline.revision, index, record },
        } as StreamFrame, record.chunk));
      }
      this.delivered.set(opening.attemptId, opening.nextIndex);
    } else {
      this.delivered.clear();
      output.push(...events);
    }
    return output;
  }

  private chunk(event: StreamFrame, chunk: import("../agent-core").ModelStreamEvent): AgentEvent[] {
    if (!this.active || (chunk.type !== "text-delta" && chunk.type !== "reasoning-delta")) return [];
    return [{
      seq: 0, sessionId: event.sessionId, at: event.at, durable: false, type: "assistant/chunk",
      payload: { turn: this.active.turn, step: this.active.step, chunk },
    }];
  }

  private rebaseline(): AgentEvent[] {
    this.needsBaseline = true;
    return [];
  }
}
