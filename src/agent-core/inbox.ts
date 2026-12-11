import type { SessionEventStore } from "./event-store";
import type { AgentPrompt, AgentSessionId } from "./types";

export type AgentInboxTarget = "next-turn" | "next-step";

type InboxState = Record<AgentInboxTarget, AgentPrompt[]>;

type InboxSplice = {
  target: AgentInboxTarget;
  start: number;
  removedCount?: number;
  removedPromptIds?: string[];
  inserted: AgentPrompt[];
  outcome?: "claimed" | "cancelled";
  steerTurn?: number;
};

/**
 * Durable pending input for one agent session.
 *
 * Queue splices and user-message admissions reconstruct the inbox and claims.
 * A per-session command tail serializes changes within the Host.
 */
export class AgentInbox {
  private readonly state: InboxState = {
    "next-turn": [],
    "next-step": [],
  };
  private readonly claimed = new Map<string, AgentPrompt>();
  private readonly acceptedRunIds = new Set<string>();
  private commandTail: Promise<void> = Promise.resolve();

  private constructor(
    readonly sessionId: AgentSessionId,
    private readonly store: SessionEventStore,
  ) {}

  static async load(
    sessionId: AgentSessionId,
    store: SessionEventStore,
  ): Promise<AgentInbox> {
    const inbox = new AgentInbox(sessionId, store);
    const events = await store.read(sessionId);
    for (const event of events) {
      if (event.type === "agent/inbox/spliced") {
        inbox.apply(event.payload);
      } else if (event.type === "agent/inbox/cleared") {
        inbox.applyClear();
      } else if (event.type === "user/message") {
        inbox.admit(event.payload.message.id);
      } else if (event.type === "agent/inbox/recovered") {
        inbox.applyRecovery(event.payload.promptIds);
      }
    }
    return inbox;
  }

  get nextTurn(): readonly AgentPrompt[] {
    return this.state["next-turn"];
  }

  get nextStep(): readonly AgentPrompt[] {
    return this.state["next-step"];
  }

  get hasPending(): boolean {
    return this.nextTurn.length > 0 || this.nextStep.length > 0;
  }

  findPrompt(promptId: string): AgentPrompt | null {
    return this.state["next-step"].find((prompt) => prompt.id === promptId)
      ?? this.state["next-turn"].find((prompt) => prompt.id === promptId)
      ?? null;
  }

  admit(promptId: string): void {
    this.claimed.delete(promptId);
  }

  /** Restore pending claims without starting a driver under stale credentials or tools. */
  recoverInterrupted(): Promise<void> {
    return this.serialize(async () => {
      if (this.claimed.size === 0) return;
      const event = await this.store.append<"agent/inbox/recovered">(this.sessionId, {
        type: "agent/inbox/recovered",
        payload: { promptIds: [...this.claimed.keys()] },
      });
      this.applyRecovery(event.payload.promptIds);
    });
  }

  append(target: AgentInboxTarget, prompt: AgentPrompt, beforeAppend?: () => void): Promise<void> {
    return this.serialize(async () => {
      beforeAppend?.();
      if (prompt.run && this.acceptedRunIds.has(prompt.run.runId)) {
        throw new Error(`agent run "${prompt.run.runId}" was already accepted by this session`);
      }
      await this.splice(target, this.state[target].length, 0, [prompt]);
    });
  }

  appendComposerInput(prompt: AgentPrompt, activeTurn: () => number | undefined): Promise<AgentInboxTarget> {
    return this.serialize(async () => {
      const steerTurn = activeTurn();
      if (steerTurn === undefined) {
        await this.splice("next-turn", this.nextTurn.length, 0, [prompt]);
        return "next-turn";
      }
      await this.splice("next-step", this.nextStep.length, 0, [{ ...prompt, steerTurn }]);
      return "next-step";
    });
  }

  updateComposerQueue(
    promptId: string,
    action: { kind: "edit"; content: string } | { kind: "steer"; activeTurn: () => number | undefined },
  ): Promise<boolean> {
    return this.serialize(async () => {
      const index = this.nextTurn.findIndex((prompt) => prompt.id === promptId);
      const prompt = this.nextTurn[index];
      if (!prompt || prompt.run || prompt.steerTurn !== undefined) return false;
      if (action.kind === "edit") {
        const content = action.content.trim();
        if (!content || prompt.images?.length) return false;
        await this.splice("next-turn", index, 1, [{ ...prompt, content }]);
      } else {
        const steerTurn = action.activeTurn();
        if (steerTurn === undefined) return false;
        await this.splice("next-turn", index, 1, [], undefined, steerTurn);
      }
      return true;
    });
  }

  hasNextStepOrClose(close: () => void): Promise<boolean> {
    return this.serialize(async () => {
      if (this.nextStep.length > 0) return true;
      close();
      return false;
    });
  }

  discardSteering(turn?: number): Promise<void> {
    return this.serialize(async () => {
      for (const target of ["next-step", "next-turn"] as const) {
        for (let index = this.state[target].length - 1; index >= 0; index--) {
          const steerTurn = this.state[target][index].steerTurn;
          if (steerTurn !== undefined && (turn === undefined || steerTurn === turn)) {
            await this.splice(target, index, 1, [], "cancelled");
          }
        }
      }
    });
  }

  preserveSteeringAsFollowup(turn: number): Promise<void> {
    return this.serialize(async () => {
      const prompts = this.nextStep.filter((prompt) => prompt.steerTurn === turn);
      for (let index = this.state["next-step"].length - 1; index >= 0; index -= 1) {
        if (this.state["next-step"][index].steerTurn === turn) {
          await this.splice("next-step", index, 1, [], "cancelled");
        }
      }
      for (const prompt of prompts) {
        const followup = { ...prompt };
        delete followup.steerTurn;
        await this.splice("next-turn", this.nextTurn.length, 0, [followup]);
      }
    });
  }

  /**
   * Consume the entire next-step batch and, when requested, one next-turn
   * prompt. The returned messages retain their model order.
   */
  claim(target: AgentInboxTarget, beforeClaim?: () => void): Promise<AgentPrompt[]> {
    return this.serialize(async () => {
      beforeClaim?.();
      const claimed = await this.splice(
        "next-step",
        0,
        this.state["next-step"].length,
        [],
        "claimed",
      );
      if (target === "next-turn") {
        claimed.push(...await this.splice("next-turn", 0, 1, [], "claimed"));
      }
      return claimed;
    });
  }

  /**
   * Returns claimed prompts to the head of next-turn when a turn failed
   * before admitting them. Prompts already pending again are skipped so the
   * same id can never occupy two queues at once.
   */
  restore(prompts: readonly AgentPrompt[]): Promise<void> {
    if (prompts.length === 0) return Promise.resolve();
    return this.serialize(async () => {
      const pending = new Set([
        ...this.state["next-turn"].map((prompt) => prompt.id),
        ...this.state["next-step"].map((prompt) => prompt.id),
      ]);
      const restore = prompts.filter((prompt) => !pending.has(prompt.id));
      if (restore.length === 0) return;
      // Inserting the original batch at the head preserves its claim order.
      await this.splice("next-turn", 0, 0, restore);
    });
  }

  clear(): Promise<AgentPrompt[]> {
    return this.serialize(async () => {
      const prompts = [...this.state["next-step"], ...this.state["next-turn"]];
      const promptIds = [...new Set([...prompts, ...this.claimed.values()].map((prompt) => prompt.id))];
      await this.store.append<"agent/inbox/cleared">(this.sessionId, {
        type: "agent/inbox/cleared",
        payload: { promptIds },
      });
      this.applyClear();
      return prompts;
    });
  }

  remove(target: AgentInboxTarget, promptId: string): Promise<boolean> {
    return this.serialize(async () => {
      const index = this.state[target].findIndex((prompt) => prompt.id === promptId);
      if (index < 0) return false;
      await this.splice(target, index, 1, [], "cancelled");
      return true;
    });
  }

  private async splice(
    target: AgentInboxTarget,
    requestedStart: number,
    requestedDeleteCount: number,
    inserted: AgentPrompt[],
    outcome?: InboxSplice["outcome"],
    steerTurn?: number,
  ): Promise<AgentPrompt[]> {
    const inbox = this.state[target];
    const start = Math.min(Math.max(0, Math.trunc(requestedStart)), inbox.length);
    const removedCount = Math.min(
      Math.max(0, Math.trunc(requestedDeleteCount)),
      inbox.length - start,
    );
    if (removedCount === 0 && inserted.length === 0) return [];

    const splice: InboxSplice = {
      target,
      start,
      ...(removedCount === 0 ? {} : { removedCount }),
      ...(outcome === "cancelled" ? { removedPromptIds: inbox.slice(start, start + removedCount).map((prompt) => prompt.id) } : {}),
      inserted,
      ...(outcome === undefined ? {} : { outcome }),
      ...(steerTurn === undefined ? {} : { steerTurn }),
    };
    this.validate(splice);
    const event = await this.store.append<"agent/inbox/spliced">(this.sessionId, {
      type: "agent/inbox/spliced",
      payload: splice,
    });
    return this.apply(event.payload);
  }

  private apply(splice: InboxSplice): AgentPrompt[] {
    this.validate(splice);
    const removed = this.state[splice.target].splice(
      splice.start,
      splice.removedCount ?? 0,
      ...splice.inserted,
    );
    if (splice.outcome === "claimed") {
      for (const prompt of removed) this.claimed.set(prompt.id, prompt);
    }
    if (splice.steerTurn !== undefined) {
      this.state["next-step"].push(...removed.map((prompt) => ({ ...prompt, steerTurn: splice.steerTurn })));
    }
    // The splice is both the accepted receipt and the queue write.
    for (const prompt of splice.inserted) {
      this.claimed.delete(prompt.id);
      if (prompt.run) this.acceptedRunIds.add(prompt.run.runId);
    }
    return removed;
  }

  private applyRecovery(promptIds: readonly string[]): void {
    const recoverable = [...new Set(promptIds)].flatMap((id) => {
      const prompt = this.claimed.get(id);
      return prompt ? [prompt] : [];
    });
    this.state["next-turn"].unshift(...recoverable);
    for (const prompt of recoverable) this.claimed.delete(prompt.id);
  }

  private applyClear(): void {
    this.state["next-step"] = [];
    this.state["next-turn"] = [];
    this.claimed.clear();
  }

  private validate(splice: InboxSplice): void {
    const inbox = this.state[splice.target];
    const removedCount = splice.removedCount ?? 0;
    if (
      !Number.isSafeInteger(splice.start)
      || splice.start < 0
      || splice.start > inbox.length
      || !Number.isSafeInteger(removedCount)
      || removedCount < 0
      || splice.start + removedCount > inbox.length
      || (splice.steerTurn !== undefined && (
        !Number.isSafeInteger(splice.steerTurn)
        || splice.steerTurn < 1
        || splice.target !== "next-turn"
        || removedCount !== 1
        || splice.inserted.length !== 0
        || splice.outcome !== undefined
      ))
    ) {
      throw new Error("invalid agent inbox splice");
    }

    const candidate = [
      ...inbox.slice(0, splice.start),
      ...splice.inserted,
      ...inbox.slice(splice.start + removedCount),
    ];
    const all = splice.target === "next-turn"
      ? [...candidate, ...this.nextStep]
      : [...this.nextTurn, ...candidate];
    const ids = new Set<string>();
    for (const prompt of all) {
      if (ids.has(prompt.id)) {
        throw new Error(`agent prompt "${prompt.id}" is already pending`);
      }
      ids.add(prompt.id);
    }
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.commandTail.then(operation, operation);
    this.commandTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
