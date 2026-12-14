import type { ModelStreamEvent } from "./model";

export interface AgentStreamRecord {
  time: number;
  chunk: ModelStreamEvent;
}

export type AgentAssistantStreamFrame =
  | { type: "start"; attemptId: string; revision: number; turn: number; step: number }
  | { type: "chunk"; attemptId: string; revision: number; index: number; record: AgentStreamRecord }
  | { type: "end"; attemptId: string; revision: number; index: number; outcome:
      | { kind: "committed"; eventType: "assistant/message" | "assistant/attempt"; seq: number }
      | { kind: "abandoned" } };

export interface AgentAssistantStreamBaseline {
  revision: number;
  activeAttempt?: {
    attemptId: string;
    startedAfterSeq: number;
    turn: number;
    step: number;
    nextIndex: number;
    records: AgentStreamRecord[];
  };
}

export class AgentAssistantStreamState {
  private revision = 0;
  private activeAttempt?: NonNullable<AgentAssistantStreamBaseline["activeAttempt"]>;

  constructor(private readonly emit: (frame: AgentAssistantStreamFrame) => void) {}

  start(attemptId: string, turn: number, step: number, startedAfterSeq: number): AgentAssistantStreamAttempt {
    if (this.activeAttempt) throw new Error("An assistant stream is already active");
    this.activeAttempt = { attemptId, turn, step, startedAfterSeq, nextIndex: 0, records: [] };
    this.emit({ type: "start", attemptId, turn, step, revision: ++this.revision });
    return new AgentAssistantStreamAttempt(attemptId, this);
  }

  snapshot(): AgentAssistantStreamBaseline {
    return structuredClone({ revision: this.revision, ...(this.activeAttempt ? { activeAttempt: this.activeAttempt } : {}) });
  }

  push(attemptId: string, record: AgentStreamRecord): void {
    const active = this.requireAttempt(attemptId);
    const detached = structuredClone(record);
    active.records.push(detached);
    this.emit({ type: "chunk", attemptId, revision: ++this.revision, index: active.nextIndex++, record: structuredClone(detached) });
  }

  records(attemptId: string): AgentStreamRecord[] {
    return structuredClone(this.requireAttempt(attemptId).records);
  }

  end(attemptId: string, outcome: Extract<AgentAssistantStreamFrame, { type: "end" }>["outcome"]): void {
    const active = this.requireAttempt(attemptId);
    this.activeAttempt = undefined;
    this.emit({ type: "end", attemptId, revision: ++this.revision, index: active.nextIndex, outcome });
  }

  private requireAttempt(attemptId: string): NonNullable<AgentAssistantStreamBaseline["activeAttempt"]> {
    if (!this.activeAttempt || this.activeAttempt.attemptId !== attemptId) throw new Error("Assistant stream attempt is no longer active");
    return this.activeAttempt;
  }
}

export class AgentAssistantStreamAttempt {
  private ended = false;

  constructor(readonly attemptId: string, private readonly state: AgentAssistantStreamState) {}

  push(chunk: ModelStreamEvent, time: number): void {
    if (this.ended) throw new Error("Assistant stream attempt has ended");
    this.state.push(this.attemptId, { chunk, time });
  }

  records(): AgentStreamRecord[] {
    return this.state.records(this.attemptId);
  }

  async settle(eventType: "assistant/message" | "assistant/attempt", append: () => Promise<{ seq: number }>): Promise<void> {
    if (this.ended) throw new Error("Assistant stream attempt has ended");
    try {
      const event = await append();
      this.ended = true;
      this.state.end(this.attemptId, { kind: "committed", eventType, seq: event.seq });
    } catch (error) {
      this.ended = true;
      this.state.end(this.attemptId, { kind: "abandoned" });
      throw error;
    }
  }
}
