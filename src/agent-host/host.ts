import type {
  AgentEvent,
  AgentRuntime,
  AgentToolRegistry,
  AgentToolSchema,
} from "../agent-core";
import type {
  HostNotification,
  HostRequest,
  HostResponse,
  HostResult,
  HostToolResultKey,
  HostToolResultReceipt,
} from "./protocol";
import type { AgentProviderRegistry } from "./provider-settings";
import type { NativeToolDescriptor } from "./native-bridge";
import type { ScheduledTaskHostController, ScheduledTaskWake } from "./schedule-controller";

export type HostNotificationListener = (message: HostNotification) => void;

function toolReceiptKey({ turn, step, callId, name }: HostToolResultKey): string {
  return JSON.stringify([turn, step, callId, name]);
}

export interface HostToolConfigurator {
  configureTools(tools: NativeToolDescriptor[]): AgentToolSchema[];
  createTools(tools: NativeToolDescriptor[]): AgentToolRegistry;
}

const SKILL_USAGE_STATES = new Set([
  "catalog-visible",
  "loaded-by-model",
  "explicit-user-invoked",
  "load-failed",
]);

function parseSkillRecords(
  records: unknown,
): import("../adapters/types").SkillUsageRecord[] | undefined {
  if (!Array.isArray(records)) return undefined;
  const parsed = records.flatMap((record) => {
    if (typeof record !== "object" || record === null) return [];
    const value = record as Record<string, unknown>;
    if (typeof value.skillId !== "string" || value.skillId.trim().length === 0) return [];
    if (typeof value.contentHash !== "string" || value.contentHash.trim().length === 0) return [];
    if (typeof value.state !== "string" || !SKILL_USAGE_STATES.has(value.state)) return [];
    return [{
      skillId: value.skillId,
      state: value.state as import("../adapters/types").SkillUsageState,
      ...(typeof value.version === "string" && value.version.trim().length > 0
        ? { version: value.version }
        : {}),
      contentHash: value.contentHash,
      ...(typeof value.failureReason === "string" && value.failureReason.trim().length > 0
        ? { failureReason: value.failureReason }
        : {}),
    } satisfies import("../adapters/types").SkillUsageRecord];
  });
  return parsed.length > 0 ? parsed : undefined;
}

/**
 * Transport-neutral Agent Host.
 *
 * The Host owns runtime access and translates commands into inbox operations.
 * A stdio, WebSocket, or Tauri bridge can sit on top without changing the
 * command/event contract.
 */
export class AgentHost {
  private readonly listeners = new Set<HostNotificationListener>();
  private readonly subscribedSessions = new Map<string, () => void>();
  private readonly catalogSkillsBySession = new Map<
    string,
    import("../adapters/types").SkillUsageRecord[]
  >();

  constructor(
    private readonly runtime: AgentRuntime,
    private readonly providers?: AgentProviderRegistry,
    private readonly toolConfigurator?: HostToolConfigurator,
    private readonly scheduleController?: ScheduledTaskHostController,
  ) {}

  subscribe(listener: HostNotificationListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  publishScheduleWake(wake: ScheduledTaskWake): void {
    const message: HostNotification = { kind: "schedule.due", ...wake };
    for (const listener of this.listeners) {
      try { listener(message); } catch { /* Isolate disconnected clients. */ }
    }
  }

  async handle(request: HostRequest): Promise<HostResponse> {
    try {
      return {
        kind: "response",
        id: request.id,
        ok: true,
        result: await this.dispatch(request),
      };
    } catch (error: unknown) {
      return {
        kind: "response",
        id: request.id,
        ok: false,
        error: {
          message: error instanceof Error ? error.message : String(error),
          ...(error instanceof Error && error.name ? { code: error.name } : {}),
        },
      };
    }
  }

  private async dispatch(request: HostRequest): Promise<HostResult> {
    switch (request.command) {
      case "host.ping":
        return { pong: true, protocolVersion: 1 };
      case "host.shutdown": {
        this.scheduleController?.dispose();
        const sessions = [...this.subscribedSessions.keys()];
        await Promise.all(sessions.map(async (sessionId) => {
          try {
            const events = await this.runtime.readEvents(sessionId, { limit: 1 });
            if (events.length === 0) {
              this.untrackSession(sessionId);
              return;
            }
            await this.runtime.cancel(sessionId, { reason: "Host shutting down" });
            await this.runtime.whenIdle(sessionId);
          } catch {
            // A concurrent session.delete can remove the log between the read
            // and cancel. Shutdown must still complete and clear the tracker.
            this.untrackSession(sessionId);
          }
        }));
        return {};
      }
      case "schedule.sync":
        await this.scheduleController?.sync(request.params.tasks);
        return {};
      case "schedule.restore":
        await this.scheduleController?.restore();
        return {};
      case "session.create": {
        const sessionId = await this.runtime.createSession(request.params);
        this.trackSession(sessionId);
        return { sessionId };
      }
      case "session.context-refresh":
        this.trackSession(request.params.sessionId);
        await this.runtime.configureContextRefresh(request.params.sessionId, request.params.enabled, request.params.providerId);
        return {};
      case "session.context":
        this.trackSession(request.params.sessionId);
        await this.runtime.provideStepContext(request.params.sessionId, request.params.turn, request.params.step, {
          requestId: request.params.requestId,
          ...(request.params.system ? { system: request.params.system } : {}),
          ...(request.params.sections ? { sections: request.params.sections } : {}),
          ...(request.params.catalogSkills?.length ? { catalogSkills: request.params.catalogSkills } : {}),
          ...(request.params.error ? { error: request.params.error } : {}),
        });
        return {};
      case "session.fork": {
        const sessionId = await this.runtime.forkSession(
          request.params.sessionId,
          {
            throughSeq: request.params.throughSeq,
            cwd: request.params.cwd,
            ...(request.params.title ? { title: request.params.title } : {}),
          },
        );
        this.trackSession(sessionId);
        return { forkedSessionId: sessionId };
      }
      case "session.configure-tools": {
        this.trackSession(request.params.sessionId);
        if (!this.toolConfigurator) {
          throw new Error("tool configurator is not available in this Host");
        }
        this.catalogSkillsBySession.set(
          request.params.sessionId,
          parseSkillRecords(request.params.catalogSkills) ?? [],
        );
        const tools = await this.runtime.configureTools(
          request.params.sessionId,
          this.toolConfigurator.createTools(request.params.tools),
        );
        return { tools: tools.schemas() };
      }
      case "session.resume-queued-run": {
        if (!this.toolConfigurator) {
          throw new Error("tool configurator is not available in this Host");
        }
        this.trackSession(request.params.sessionId);
        const events = await this.runtime.readEvents(request.params.sessionId);
        const persistedTools = [...events].reverse().find((event) => event.type === "session/tools-configured");
        const catalogSkills = this.catalogSkillsBySession.get(request.params.sessionId) ?? [];
        const requestedTools = this.toolConfigurator.createTools(request.params.tools);
        if (!persistedTools
          || JSON.stringify(persistedTools.payload.tools) !== JSON.stringify(requestedTools.schemas())) {
          throw new Error("queued run tool catalog differs from its persisted execution context");
        }
        await this.runtime.configureTools(request.params.sessionId, requestedTools);
        await this.runtime.resumeQueuedRun(
          request.params.sessionId,
          request.params.promptId,
          request.params.runId,
          { catalogSkills },
        );
        return {};
      }
      case "session.compact":
        this.trackSession(request.params.sessionId);
        await this.runtime.recordCompaction(
          request.params.sessionId,
          request.params.trace,
          {
            beforeMessageCount: request.params.beforeMessageCount,
            afterMessageCount: request.params.afterMessageCount,
          },
          request.params.messages,
        );
        return {};
      case "session.prompt":
      case "session.followup": {
        this.trackSession(request.params.sessionId);
        const catalogSkills = this.catalogSkillsBySession.get(request.params.sessionId) ?? [];
        const queued = await this.runtime.enqueueFollowup(
          request.params.sessionId,
          request.params.content,
          {
            model: request.params.model,
            ...(request.params.userContext ? { userContext: request.params.userContext } : {}),
            ...(request.params.system ? { system: request.params.system } : {}),
            ...(catalogSkills.length ? { catalogSkills } : {}),
            ...(request.params.images?.length ? { images: request.params.images } : {}),
            ...(request.params.run ? { run: request.params.run } : {}),
          },
        );
        // Completion is represented by durable events. Keep the promise
        // observed so a Host does not emit an unhandled rejection if a
        // queued prompt is cleared by cancellation.
        void queued.result.catch(() => undefined);
        return { promptId: queued.promptId };
      }
      case "session.steer":
      case "session.inject": {
        this.trackSession(request.params.sessionId);
        const options = {
          model: request.params.model,
          ...(request.params.system ? { system: request.params.system } : {}),
          ...(request.params.images?.length ? { images: request.params.images } : {}),
          ...(request.params.catalogSkills?.length
            ? { catalogSkills: parseSkillRecords(request.params.catalogSkills) ?? [] }
            : {}),
        };
        const promptId = request.command === "session.steer"
          ? await this.runtime.steer(
              request.params.sessionId,
              request.params.content,
              options,
              request.params.expectedTurn,
            )
          : await this.runtime.inject(
              request.params.sessionId,
              request.params.content,
              options,
            );
        return { promptId };
      }
      case "session.composer-input": {
        const { sessionId, promptId, content, model, images, userContext, expectedTurn } = request.params;
        this.trackSession(sessionId);
        return {
          mode: await this.runtime.submitComposerInput(sessionId, promptId, content, {
            model,
            images,
            userContext,
            catalogSkills: this.catalogSkillsBySession.get(sessionId),
          }, expectedTurn),
        };
      }
      case "session.update-composer-queue": {
        const { sessionId, promptId, action } = request.params;
        this.trackSession(sessionId);
        return { updated: await this.runtime.updateComposerQueue(sessionId, promptId, action) };
      }
      case "session.cancel":
        this.trackSession(request.params.sessionId);
        await this.runtime.cancel(request.params.sessionId, {
          ...(request.params.keepInbox === undefined
            ? {}
            : { keepInbox: request.params.keepInbox }),
          ...(request.params.reason ? { reason: request.params.reason } : {}),
        });
        return {};
      case "session.catalog-skills": {
        this.trackSession(request.params.sessionId);
        const records = parseSkillRecords(request.params.catalogSkills) ?? [];
        this.catalogSkillsBySession.set(request.params.sessionId, records);
        return { count: records.length };
      }
      case "session.delete": {
        const removed = await this.runtime.deleteSession(request.params.sessionId);
        this.untrackSession(request.params.sessionId);
        return { removed };
      }
      case "session.remove-pending":
        this.trackSession(request.params.sessionId);
        return {
          removed: await this.runtime.removePending(
            request.params.sessionId,
            request.params.promptId,
          ),
        };
      case "session.when-idle":
        this.trackSession(request.params.sessionId);
        await this.runtime.whenIdle(request.params.sessionId);
        return {};
      case "session.status":
        this.trackSession(request.params.sessionId);
        return { running: await this.runtime.isRunning(request.params.sessionId) };
      case "session.inspect":
        return this.runtime.inspectEvents(request.params.sessionId, {
          ...(request.params.afterSeq === undefined ? {} : { afterSeq: request.params.afterSeq }),
          ...(request.params.limit === undefined ? {} : { limit: request.params.limit }),
        });
      case "run.outcome":
        return { outcome: await this.runtime.readRunOutcome(request.params.sessionId, request.params) };
      case "session.tool-receipts": {
        const { sessionId, calls } = request.params;
        if (!Array.isArray(calls) || calls.length > 256) throw new Error("Invalid tool receipt batch");
        const requested = new Set(calls.map(toolReceiptKey));
        const receipts: HostToolResultReceipt[] = [];
        if (requested.size === 0) return { receipts };
        // Inspect only persisted events; do not activate or repair a session.
        const { events } = await this.runtime.inspectEvents(sessionId);
        for (const event of events) {
          if (event.type !== "tool/result" || !requested.delete(toolReceiptKey(event.payload))) continue;
          const { turn, step, callId, name, isError, recovery } = event.payload;
          receipts.push({ turn, step, callId, name, isError, ...(recovery ? { recovery } : {}) });
          if (requested.size === 0) break;
        }
        return { receipts };
      }
      case "session.events": {
        this.trackSession(request.params.sessionId);
        const events = await this.runtime.readEvents(request.params.sessionId, {
          ...(request.params.afterSeq === undefined
            ? {}
            : { afterSeq: request.params.afterSeq }),
          ...(request.params.limit === undefined
            ? {}
            : { limit: request.params.limit }),
        });
        return { events };
      }
      case "tools.list":
        return {
          tools: this.runtime.listTools(
            request.params?.sessionId,
          ),
        };
      case "tools.configure":
        if (!this.toolConfigurator) {
          throw new Error("tool configurator is not available in this Host");
        }
        this.toolConfigurator.configureTools(request.params.tools);
        return { tools: this.runtime.listTools() };
      case "provider.configure":
        return this.requireProviders().configureProvider(request.params);
      case "provider.remove":
        return {
          removed: this.requireProviders().removeProvider(request.params.provider),
        };
      case "provider.list":
        return { providers: this.requireProviders().listProviders() };
    }
  }

  private requireProviders(): AgentProviderRegistry {
    if (!this.providers) {
      throw new Error("provider registry is not available in this Host");
    }
    return this.providers;
  }

  private trackSession(sessionId: string): void {
    if (this.subscribedSessions.has(sessionId)) return;
    const unsubscribe = this.runtime.subscribe(sessionId, (event: AgentEvent) => {
      const message: HostNotification = { kind: "event", event };
      for (const listener of this.listeners) {
        try {
          listener(message);
        } catch {
          // A disconnected subscriber must not stop event persistence.
        }
      }
    });
    this.subscribedSessions.set(sessionId, unsubscribe);
  }

  private untrackSession(sessionId: string): void {
    this.subscribedSessions.get(sessionId)?.();
    this.subscribedSessions.delete(sessionId);
  }
}
