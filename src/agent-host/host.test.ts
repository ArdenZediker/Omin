import { describe, expect, it, vi } from "vitest";
import {
  AgentRuntime,
  AgentToolRegistry,
  InMemorySessionEventStore,
  fingerprintAgentToolSchemas,
  type AgentEventDraft,
  type AgentEventType,
  type ModelProvider,
  type ModelStreamEvent,
} from "../agent-core";
import { AgentInbox } from "../agent-core/inbox";
import { AgentHost } from "./host";
import { NativeStdioBridge, NativeToolController, type NativeBridgeRequest } from "./native-bridge";
import type {
  HostNotification,
  HostRequest,
  HostResponse,
  HostServerMessage,
} from "./protocol";
import type {
  AgentProviderRegistry,
  AgentProviderStatus,
} from "./provider-settings";
import { HostStdioServer } from "./stdio";
import { ScheduledTaskHostController } from "./schedule-controller";
import type { ScheduledTaskRecord } from "../chat/types";
import { scheduledTaskFingerprint } from "../chat/scheduledTaskFingerprint";

type HostRequestWithoutEnvelope<T> = T extends unknown
  ? Omit<T, "kind" | "id">
  : never;

function oneTurnModel(text = "host answer"): ModelProvider {
  return {
    async *stream() {
      yield { type: "text-delta", text };
      yield { type: "finish", reason: { kind: "stop" } };
    },
  };
}

function runtime(model = oneTurnModel()): AgentRuntime {
  return new AgentRuntime({
    store: new InMemorySessionEventStore(),
    model,
    tools: new AgentToolRegistry(),
  });
}

function scriptedModel(scripts: ModelStreamEvent[][]): ModelProvider {
  const queue = [...scripts];
  return {
    async *stream() {
      const script = queue.shift();
      if (!script) throw new Error("No scripted model response");
      for (const event of script) yield event;
    },
  };
}

function request(
  id: string,
  body: HostRequestWithoutEnvelope<HostRequest>,
): HostRequest {
  return { kind: "request", id, ...body } as HostRequest;
}

describe("AgentHost schedule restore", () => {
  it("restores durable schedules without waiting for a UI sync", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 9, 25, 9, 0, 1));
    let controller: ScheduledTaskHostController | undefined;
    try {
      const task: ScheduledTaskRecord = {
        id: "restored", title: "Restored", prompt: "run", cron: "0 9 * * *",
        target: "desktop", enabled: true, createdAt: 1_790_000_000_000, updatedAt: 1_790_000_000_000,
      };
      let savedTasks: ScheduledTaskRecord[] = [task];
      const taskStore = {
        async load() { return savedTasks; },
        async save(tasks: ScheduledTaskRecord[]) { savedTasks = [...tasks]; },
      };
      const notifications: HostNotification[] = [];
      let host!: AgentHost;
      controller = new ScheduledTaskHostController(
        (wake) => host.publishScheduleWake(wake),
        undefined,
        undefined,
        taskStore,
      );
      host = new AgentHost(runtime(), undefined, undefined, controller);
      host.subscribe((notification) => notifications.push(notification));

      const restored = await host.handle(request("restore", { command: "schedule.restore" }));
      await vi.advanceTimersByTimeAsync(1);
      await vi.runAllTicks();

      expect(notifications.some((notification) => notification.kind === "schedule.due")).toBe(true);
      expect(restored).toMatchObject({ ok: true, result: {} });
      expect(notifications).toContainEqual({
        kind: "schedule.due",
        taskId: task.id,
        scheduledAt: new Date(2026, 9, 25, 9, 0).getTime(),
        slotKey: "2026-10-25T09:00",
        taskFingerprint: scheduledTaskFingerprint(task),
        taskSnapshot: task,
      });
    } finally {
      vi.useRealTimers();
      controller?.dispose();
    }
  });
});

describe("AgentHost", () => {
  it("moves one edited queue item into the active turn without resubmitting it", async () => {
    let signalStarted!: () => void;
    let releaseFirst!: () => void;
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    const first = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const store = new InMemorySessionEventStore();
    const model = { provider: "test", model: "test-model" };
    const engine = new AgentRuntime({ store, tools: new AgentToolRegistry(), model: {
      async *stream(request) {
        if (request.turn === 1 && request.step === 1) {
          signalStarted();
          await first;
        }
        yield { type: "text-delta", text: "answer" };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    } });
    const host = new AgentHost(engine);
    const sessionId = await engine.createSession({ cwd: "/workspace" });
    const base = engine.prompt(sessionId, "start", { model });
    await started;
    try {
      for (const promptId of ["leave-queued", "move-queued"]) {
        await expect(host.handle(request(promptId, {
          command: "session.composer-input", params: { sessionId, content: promptId, promptId, model },
        }))).resolves.toMatchObject({ ok: true, result: { mode: "followup" } });
      }
      await expect(host.handle(request("edit", {
        command: "session.update-composer-queue",
        params: { sessionId, promptId: "move-queued", action: { kind: "edit", content: "edited" } },
      }))).resolves.toMatchObject({ ok: true, result: { updated: true } });
      await expect(host.handle(request("move", {
        command: "session.update-composer-queue",
        params: { sessionId, promptId: "move-queued", action: { kind: "steer", expectedTurn: 1 } },
      }))).resolves.toMatchObject({ ok: true, result: { updated: true } });
      await expect(host.handle(request("repeat", {
        command: "session.update-composer-queue",
        params: { sessionId, promptId: "move-queued", action: { kind: "steer", expectedTurn: 1 } },
      }))).resolves.toMatchObject({ ok: true, result: { updated: false } });
      const image = { src: "data:image/png;base64,AAAA", name: "shot.png" };
      await expect(host.handle(request("steer", {
        command: "session.composer-input",
        params: { sessionId, content: "", images: [image], promptId: "image-steer", model, expectedTurn: 1 },
      }))).resolves.toMatchObject({ ok: true, result: { mode: "steer" } });
      const restored = await AgentInbox.load(sessionId, store);
      expect(restored.nextStep).toMatchObject([{ id: "move-queued", content: "edited", steerTurn: 1 }, { id: "image-steer", images: [image], steerTurn: 1 }]);
      expect(restored.nextTurn.map((prompt) => prompt.id)).toEqual(["leave-queued"]);
    } finally {
      releaseFirst();
    }
    await base;
    await engine.whenIdle(sessionId);
    const messages = (await store.read(sessionId)).filter((event) => event.type === "user/message");
    expect(messages.slice(1).map(({ payload }) => [payload.turn, payload.step, payload.message.id])).toEqual([
      [1, 2, "move-queued"], [1, 2, "image-steer"], [2, 1, "leave-queued"],
    ]);
  });
  it("returns only durable tool result receipts matching the requested call identity", async () => {
    const store = new InMemorySessionEventStore();
    const engine = new AgentRuntime({ store, model: oneTurnModel(), tools: new AgentToolRegistry() });
    const host = new AgentHost(engine);
    const sessionId = await engine.createSession({ cwd: "/workspace" });
    await store.append(sessionId, {
      type: "tool/result",
      payload: {
        turn: 2,
        step: 3,
        callId: "call-1",
        name: "todo_write",
        isError: false,
        message: { id: "result-1", role: "tool", createdAt: 1, content: [{ type: "text", text: "saved" }] },
      },
    });

    const response = await host.handle(request("receipts", {
      command: "session.tool-receipts",
      params: {
        sessionId,
        calls: [
          { turn: 2, step: 3, callId: "call-1", name: "todo_write" },
          { turn: 2, step: 4, callId: "call-1", name: "todo_write" },
        ],
      },
    }));

    expect(response).toMatchObject({
      ok: true,
      result: {
        receipts: [{ turn: 2, step: 3, callId: "call-1", name: "todo_write", isError: false }],
      },
    });
    expect(await engine.isRunning(sessionId)).toBe(false);
  });

  it("keeps a run active between turn completion and durable settlement", async () => {
    let releaseSettlement!: () => void;
    const settlementGate = new Promise<void>((resolve) => { releaseSettlement = resolve; });
    let atSettlement!: () => void;
    const settlementReached = new Promise<void>((resolve) => { atSettlement = resolve; });
    class PausedSettlementStore extends InMemorySessionEventStore {
      override async append<TType extends AgentEventType>(sessionId: string, draft: AgentEventDraft<TType>) {
        if (draft.type === "run/settled" && "runId" in draft.payload && draft.payload.runId === "original") {
          atSettlement();
          await settlementGate;
        }
        return super.append(sessionId, draft);
      }
    }
    const engine = new AgentRuntime({
      store: new PausedSettlementStore(),
      model: oneTurnModel("original report"),
      tools: new AgentToolRegistry(),
    });
    const host = new AgentHost(engine);
    const sessionId = await engine.createSession({ cwd: "/workspace" });
    const outcome = (runId: string) => host.handle(request("lookup", { command: "run.outcome", params: { sessionId, runId } }));
    const config = { provider: "mock", model: "mock-model" };
    const original = engine.followup(sessionId, "original prompt", { model: config, run: { runId: "original", source: "scheduled" } });
    try {
      await settlementReached;
      await expect(outcome("original")).resolves.toMatchObject({ ok: true, result: { outcome: { status: "running" } } });
    } finally {
      releaseSettlement();
      await original;
    }
    await engine.whenIdle(sessionId);
    await expect(outcome("original")).resolves.toEqual({
      kind: "response", id: "lookup", ok: true, result: { outcome: { status: "completed", report: "original report" } },
    });
    await expect(outcome("other")).resolves.toMatchObject({ ok: true, result: { outcome: null } });
  });

  it("owns session commands and publishes durable runtime events", async () => {
    const host = new AgentHost(runtime());
    const notifications: HostNotification[] = [];
    host.subscribe((notification) => notifications.push(notification));

    const ping = await host.handle(request("1", { command: "host.ping" }));
    expect(ping).toMatchObject({
      kind: "response",
      id: "1",
      ok: true,
      result: { pong: true, protocolVersion: 1 },
    });

    const created = await host.handle(request("2", {
      command: "session.create",
      params: { cwd: "/workspace", title: "Host test" },
    }));
    expect(created.ok).toBe(true);
    if (!created.ok || !("sessionId" in created.result)) {
      throw new Error("session.create did not return a session id");
    }
    const sessionId = created.result.sessionId;

    const prompted = await host.handle(request("3", {
      command: "session.prompt",
      params: {
        sessionId,
        content: "hello",
        images: [{ src: "data:image/png;base64,AAAA", name: "shot.png" }],
        model: { provider: "test", model: "test-model" },
      },
    }));
    expect(prompted).toMatchObject({ ok: true, result: { promptId: expect.any(String) } });

    const idle = await host.handle(request("4", {
      command: "session.when-idle",
      params: { sessionId },
    }));
    expect(idle).toMatchObject({ ok: true, result: {} });
    expect(notifications.some((notification) =>
      notification.kind === "event" && notification.event.type === "turn/completed"
    )).toBe(true);

    const eventResult = await host.handle(request("5", {
      command: "session.events",
      params: { sessionId },
    }));
    expect(eventResult.ok).toBe(true);
    if (eventResult.ok && "events" in eventResult.result) {
      expect(eventResult.result.events.map((event) => event.type))
        .toContain("assistant/message");
      const userMessage = eventResult.result.events.find((event) =>
        event.type === "user/message"
      );
      expect(userMessage).toMatchObject({
        type: "user/message",
        payload: {
          message: {
            content: [
              {
                type: "image",
                image: { src: "data:image/png;base64,AAAA", name: "shot.png" },
              },
              { type: "text", text: "hello" },
            ],
          },
        },
      });
    }
  });

  it("returns structured command errors without killing the host", async () => {
    const host = new AgentHost(runtime());
    const missing = await host.handle(request("1", {
      command: "session.status",
      params: { sessionId: "missing" },
    }));
    expect(missing).toMatchObject({
      kind: "response",
      id: "1",
      ok: false,
      error: { message: expect.stringContaining("does not exist") },
    });

    const ping = await host.handle(request("2", { command: "host.ping" }));
    expect(ping.ok).toBe(true);

    await expect(host.handle(request("3", {
      command: "host.shutdown",
    }))).resolves.toMatchObject({
      ok: true,
      result: {},
    });
  });

  it("forks durable turn prefixes over the Host contract", async () => {
    const host = new AgentHost(runtime());
    const created = await host.handle(request("fork-create", {
      command: "session.create",
      params: { cwd: "/workspace", title: "source" },
    }));
    if (!created.ok || !("sessionId" in created.result)) {
      throw new Error("session.create did not return a session id");
    }
    const sessionId = created.result.sessionId;
    await host.handle(request("fork-prompt", {
      command: "session.prompt",
      params: { sessionId, content: "base", model: { provider: "test", model: "test-model" } },
    }));
    await host.handle(request("fork-idle", {
      command: "session.when-idle",
      params: { sessionId },
    }));
    const inspected = await host.handle(request("fork-inspect", {
      command: "session.inspect",
      params: { sessionId },
    }));
    if (!inspected.ok || !("events" in inspected.result)) {
      throw new Error("session.inspect did not return events");
    }
    const boundary = inspected.result.events.find((event) =>
      event.type === "turn/completed" && event.payload.turn === 1
    );
    if (!boundary) throw new Error("test setup did not complete turn 1");

    const forked = await host.handle(request("fork-session", {
      command: "session.fork",
      params: {
        sessionId,
        throughSeq: boundary.seq,
        cwd: "/workspace",
        title: "fork",
      },
    }));
    expect(forked).toMatchObject({
      ok: true,
      result: { forkedSessionId: expect.any(String) },
    });
    if (!forked.ok || !("forkedSessionId" in forked.result)) {
      throw new Error("session.fork did not return a session id");
    }
    const copied = await host.handle(request("fork-inspect-copied", {
      command: "session.inspect",
      params: { sessionId: forked.result.forkedSessionId },
    }));
    if (!copied.ok || !("events" in copied.result)) {
      throw new Error("session.inspect did not return fork events");
    }
    expect(copied.result.events[0]).toMatchObject({
      type: "session/created",
      payload: {
        title: "fork",
        fork: { sessionId, turn: 1 },
      },
    });
    expect(copied.result.events.some((event) => event.type === "user/message")).toBe(true);
  });

  it("cancels active sessions before shutting down", async () => {
    const model: ModelProvider = {
      async *stream({ signal }) {
        if (signal.aborted) throw new DOMException("cancelled", "AbortError");
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            reject(new DOMException("cancelled", "AbortError"));
          }, { once: true });
        });
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };
    const host = new AgentHost(runtime(model));
    const created = await host.handle(request("create", {
      command: "session.create",
      params: { cwd: "/workspace" },
    }));
    if (!created.ok || !("sessionId" in created.result)) {
      throw new Error("session.create did not return a session id");
    }
    await host.handle(request("prompt", {
      command: "session.prompt",
      params: {
        sessionId: created.result.sessionId,
        content: "wait",
        model: { provider: "test", model: "test-model" },
      },
    }));

    await expect(host.handle(request("shutdown", {
      command: "host.shutdown",
    }))).resolves.toMatchObject({
      ok: true,
      result: {},
    });
    const events = await host.handle(request("events", {
      command: "session.events",
      params: { sessionId: created.result.sessionId },
    }));
    expect(events.ok).toBe(true);
    if (!events.ok || !("events" in events.result)) {
      throw new Error("session.events failed");
    }
    expect(events.result.events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: "turn/completed",
        payload: expect.objectContaining({
          reason: expect.objectContaining({ kind: "aborted" }),
        }),
      }),
    ]));
  });

  it("configures providers without returning credentials", async () => {
    const statuses = new Map<string, AgentProviderStatus>();
    const providers: AgentProviderRegistry = {
      configureProvider(settings) {
        const status: AgentProviderStatus = {
          provider: settings.provider,
          protocol: settings.protocol ?? "openai",
          hasApiKey: settings.apiKey.length > 0,
          ...(settings.baseUrl ? { baseUrl: settings.baseUrl } : {}),
        };
        statuses.set(settings.provider, status);
        return status;
      },
      removeProvider(provider) {
        return statuses.delete(provider);
      },
      listProviders() {
        return [...statuses.values()];
      },
    };
    const host = new AgentHost(runtime(), providers);

    const configured = await host.handle(request("configure", {
      command: "provider.configure",
      params: {
        provider: "openai",
        apiKey: "super-secret",
        baseUrl: "https://example.test/v1",
        protocol: "openai",
      },
    }));
    expect(configured).toMatchObject({
      ok: true,
      result: {
        provider: "openai",
        protocol: "openai",
        baseUrl: "https://example.test/v1",
        hasApiKey: true,
      },
    });
    expect(JSON.stringify(configured)).not.toContain("super-secret");

    const listed = await host.handle(request("list", {
      command: "provider.list",
    }));
    expect(listed).toMatchObject({
      ok: true,
      result: { providers: [{ provider: "openai", hasApiKey: true }] },
    });

    const removed = await host.handle(request("remove", {
      command: "provider.remove",
      params: { provider: "openai" },
    }));
    expect(removed).toMatchObject({ ok: true, result: { removed: true } });
  });

  it("deletes a session and its event log", async () => {
    const agentRuntime = runtime();
    const host = new AgentHost(agentRuntime);
    const sessionId = await agentRuntime.createSession({ cwd: "/workspace" });

    const removed = await host.handle(request("delete", {
      command: "session.delete",
      params: { sessionId },
    }));

    expect(removed).toMatchObject({ ok: true, result: { removed: true } });
    await expect(agentRuntime.readEvents(sessionId)).resolves.toEqual([]);
  });

  it("configures native tools through the Host contract", async () => {
    const tools = new AgentToolRegistry();
    const nativeTools = new NativeToolController(tools);
    const host = new AgentHost(new AgentRuntime({
      store: new InMemorySessionEventStore(),
      model: oneTurnModel(),
      tools,
    }), undefined, nativeTools);

    const configured = await host.handle(request("configure-tools", {
      command: "tools.configure",
      params: {
        tools: [{
          name: "read_file",
          description: "Read a file",
          parameters: { type: "object" },
          parallelSafe: true,
        }],
      },
    }));
    expect(configured).toMatchObject({
      ok: true,
      result: {
        tools: [{
          name: "read_file",
          description: "Read a file",
          parameters: { type: "object" },
        }],
      },
    });
  });

  it("routes native file calls with the persisted cwd of reopened and forked sessions", async () => {
    const store = new InMemorySessionEventStore();
    const first = new AgentRuntime({ store, model: oneTurnModel(), tools: new AgentToolRegistry() });
    const sessionId = await first.createSession({ cwd: "D:/original" });
    await first.prompt(sessionId, "source", { model: { provider: "test", model: "test" } });
    const sourceEvents = await store.read(sessionId);
    const boundary = sourceEvents.find((event) => event.type === "turn/completed");
    if (!boundary) throw new Error("missing completed source turn");

    const tools = new AgentToolRegistry();
    const nativeTools = new NativeToolController(tools);
    const frames: Array<Extract<NativeBridgeRequest, { kind: "native-tool-call" }>> = [];
    const bridge = new NativeStdioBridge((message) => {
      if (message.kind !== "native-tool-call") return;
      frames.push(message);
      bridge.receive({ kind: "native-tool-result", id: message.id, ok: true, result: { content: "file result" } });
    });
    nativeTools.attachBridge(bridge);
    nativeTools.configureTools([{ name: "read_file", description: "Read a file", parameters: {} }]);
    const reopened = new AgentRuntime({
      store,
      tools,
      model: {
        async *stream(request) {
          if (!request.messages.some((message) => message.role === "tool")) {
            yield { type: "finish", reason: {
              kind: "tool-calls",
              calls: [{ id: "file-call", name: "read_file", arguments: '{"path":"README.md"}' }],
            } };
            return;
          }
          yield { type: "text-delta", text: "done" };
          yield { type: "finish", reason: { kind: "stop" } };
        },
      },
    });
    const forkedId = await reopened.forkSession(sessionId, { throughSeq: boundary.seq, cwd: "D:/fork" });
    await reopened.prompt(sessionId, "read original", { model: { provider: "test", model: "test" } });
    await reopened.prompt(forkedId, "read fork", { model: { provider: "test", model: "test" } });

    expect(frames).toMatchObject([
      { sessionId, cwd: "D:/original", tool: "read_file" },
      { sessionId: forkedId, cwd: "D:/fork", tool: "read_file" },
    ]);
  });

  it("keeps configured tools scoped to one session", async () => {
    const tools = new AgentToolRegistry();
    const nativeTools = new NativeToolController(tools);
    const host = new AgentHost(new AgentRuntime({
      store: new InMemorySessionEventStore(),
      model: oneTurnModel(),
      tools,
    }), undefined, nativeTools);
    const first = await host.handle(request("create-first", {
      command: "session.create",
      params: { cwd: "/first" },
    }));
    const second = await host.handle(request("create-second", {
      command: "session.create",
      params: { cwd: "/second" },
    }));
    if (
      !first.ok
      || !("sessionId" in first.result)
      || !second.ok
      || !("sessionId" in second.result)
    ) {
      throw new Error("session.create failed");
    }

    const configured = await host.handle(request("configure-session", {
      command: "session.configure-tools",
      params: {
        sessionId: first.result.sessionId,
        tools: [{
          name: "todo_write",
          description: "Write todos",
          parameters: { type: "object" },
        }],
      },
    }));
    expect(configured).toMatchObject({
      ok: true,
      result: { tools: [{ name: "todo_write" }] },
    });

    const firstTools = await host.handle(request("first-tools", {
      command: "tools.list",
      params: { sessionId: first.result.sessionId },
    }));
    const secondTools = await host.handle(request("second-tools", {
      command: "tools.list",
      params: { sessionId: second.result.sessionId },
    }));
    expect(firstTools).toMatchObject({
      ok: true,
      result: { tools: [{ name: "todo_write" }] },
    });
    expect(secondTools).toMatchObject({
      ok: true,
      result: { tools: [] },
    });
  });

  it("requires restored session tools before resuming an exact queued run", async () => {
    const store = new InMemorySessionEventStore();
    const initialRuntime = new AgentRuntime({ store, model: oneTurnModel("unused"), tools: new AgentToolRegistry() });
    const sessionId = await initialRuntime.createSession({ cwd: "/workspace" });
    await initialRuntime.configureTools(sessionId, new AgentToolRegistry());
    const inbox = await AgentInbox.load(sessionId, store);
    await inbox.append("next-turn", {
      id: "queued-prompt", content: "resume me", config: { provider: "test", model: "test-model" },
      toolSchemaFingerprint: fingerprintAgentToolSchemas([]),
      run: { runId: "queued-run", source: "scheduled" },
    });
    await inbox.claim("next-turn");

    const agentRuntime = new AgentRuntime({ store, model: oneTurnModel("resumed"), tools: new AgentToolRegistry() });
    const configurator = new NativeToolController(new AgentToolRegistry());
    const host = new AgentHost(agentRuntime, undefined, configurator);

    await expect(host.handle(request("resume-before-config", {
      command: "session.resume-queued-run",
      params: { sessionId, promptId: "queued-prompt", runId: "queued-run", tools: [{
        name: "read_file", description: "Read a file", parameters: {},
      }] },
    }))).resolves.toMatchObject({ ok: false, error: { message: expect.stringContaining("tool catalog") } });

    await expect(host.handle(request("resume", {
      command: "session.resume-queued-run",
      params: { sessionId, promptId: "queued-prompt", runId: "queued-run", tools: [] },
    }))).resolves.toMatchObject({ ok: true, result: {} });
    await agentRuntime.whenIdle(sessionId);
    const events = await store.read(sessionId);
    expect(events.filter((event) => event.type === "user/message" && event.payload.message.id === "queued-prompt")).toHaveLength(1);
    expect(events.find((event) => event.type === "run/settled")).toMatchObject({
      payload: { runId: "queued-run", status: "completed" },
    });
  });

  it("freezes and restores catalog-visible skill evidence for session prompts", async () => {
    const store = new InMemorySessionEventStore();
    const host = new AgentHost(new AgentRuntime({
      store,
      model: scriptedModel([[{ type: "text-delta", text: "done" }, { type: "finish", reason: { kind: "stop" } }]]),
      tools: new AgentToolRegistry(),
    }));
    const created = await host.handle(request("create-skills", {
      command: "session.create",
      params: { cwd: "/workspace" },
    }));
    if (!created.ok || !("sessionId" in created.result)) {
      throw new Error("session.create failed");
    }
    const sessionId = created.result.sessionId;
    const catalogSkills = [{
      skillId: "catalog-skill",
      state: "catalog-visible" as const,
      contentHash: "catalog-hash",
    }];

    const configured = await host.handle(request("configure-skills", {
      command: "session.catalog-skills",
      params: { sessionId, catalogSkills },
    }));
    if (!configured.ok) throw new Error(`session.catalog-skills failed: ${configured.error?.message}`);
    const prompted = await host.handle(request("prompt-skills", {
      command: "session.prompt",
      params: {
        sessionId,
        content: "hello",
        model: { provider: "test", model: "test-model" },
      },
    }));
    if (!prompted.ok) throw new Error(`session.prompt failed: ${prompted.error?.message}`);
    await host.handle(request("idle-skills", {
      command: "session.when-idle",
      params: { sessionId },
    }));

    expect((await store.read(sessionId)).find((event) => event.type === "request/header"))
      .toMatchObject({ payload: { catalogSkills } });
  });

  it("persists UI-side precheck compaction as durable session evidence", async () => {
    const host = new AgentHost(runtime());
    const created = await host.handle(request("compact-create", {
      command: "session.create",
      params: { cwd: "/workspace" },
    }));
    if (!created.ok || !("sessionId" in created.result)) {
      throw new Error("session.create failed");
    }
    const trace = {
      id: "compact-precheck-1",
      at: 1,
      trigger: "precheck",
      method: "summarize",
      state: "applied",
      removedCount: 3,
      beforeTokens: 900,
      afterTokens: 280,
    } as const;

    await expect(host.handle(request("compact", {
      command: "session.compact",
      params: {
        sessionId: created.result.sessionId,
        trace,
        beforeMessageCount: 20,
        afterMessageCount: 17,
      },
    }))).resolves.toMatchObject({ ok: true, result: {} });

    const inspected = await host.handle(request("compact-inspect", {
      command: "session.inspect",
      params: { sessionId: created.result.sessionId },
    }));
    if (!inspected.ok || !("events" in inspected.result)) {
      throw new Error("session.inspect failed");
    }
    expect(inspected.result.events.find((event) => event.type === "session/compacted")).toMatchObject({
      payload: {
        trace: { ...trace },
        beforeMessageCount: 20,
        afterMessageCount: 17,
      },
    });
  });

});

describe("HostStdioServer", () => {
  it("serves NDJSON requests and streams event notifications", async () => {
    const host = new AgentHost(runtime());
    const written: HostServerMessage[] = [];
    const server = new HostStdioServer(host, (line) => {
      written.push(JSON.parse(line) as HostServerMessage);
    });

    await server.run(lines([
      JSON.stringify(request("ping", { command: "host.ping" })),
      JSON.stringify(request("create", {
        command: "session.create",
        params: { cwd: "/workspace" },
      })),
    ]));
    const created = written.find((message): message is Extract<HostResponse, { ok: true }> =>
      message.kind === "response"
      && message.id === "create"
      && message.ok
    );
    if (!created || !("sessionId" in created.result)) {
      throw new Error("stdio create response missing");
    }
    const sessionId = created.result.sessionId;

    await server.run(lines([
      JSON.stringify(request("prompt", {
        command: "session.prompt",
        params: {
          sessionId,
          content: "hello",
          model: { provider: "test", model: "test-model" },
        },
      })),
      JSON.stringify(request("idle", {
        command: "session.when-idle",
        params: { sessionId },
      })),
    ]));

    expect(written.some((message) => message.kind === "event"
      && message.event.type === "turn/completed")).toBe(true);
    expect(written.some((message) => message.kind === "response"
      && message.id === "idle"
      && message.ok)).toBe(true);
  });

  it("accepts steering while an idle wait is pending and runs the queued prompt", async () => {
    let signalStarted!: () => void;
    let releaseFirst!: () => void;
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    const first = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const store = new InMemorySessionEventStore();
    const agentRuntime = new AgentRuntime({
      store,
      tools: new AgentToolRegistry(),
      model: {
        async *stream(request) {
          if (request.turn === 1 && request.step === 1) {
            signalStarted();
            await first;
          }
          yield { type: "text-delta", text: `answer-${request.step}` };
          yield { type: "finish", reason: { kind: "stop" } };
        },
      },
    });
    const idleWait = vi.spyOn(agentRuntime, "whenIdle");
    const host = new AgentHost(agentRuntime);
    const created = await host.handle(request("create", {
      command: "session.create",
      params: { cwd: "/workspace" },
    }));
    if (!created.ok || !("sessionId" in created.result)) throw new Error("session.create failed");
    const { sessionId } = created.result;
    const written: HostServerMessage[] = [];
    const server = new HostStdioServer(host, (line) => {
      written.push(JSON.parse(line) as HostServerMessage);
    });
    const input = createLineQueue();
    const running = server.run(input);

    input.push(JSON.stringify(request("prompt", {
      command: "session.prompt",
      params: { sessionId, content: "start", model: { provider: "test", model: "test-model" } },
    })));
    await started;
    input.push(JSON.stringify(request("idle", {
      command: "session.when-idle",
      params: { sessionId },
    })));
    await vi.waitFor(() => expect(idleWait).toHaveBeenCalledWith(sessionId));
    expect(written.some((message) => message.kind === "response" && message.id === "idle")).toBe(false);

    input.push(JSON.stringify(request("queue", {
      command: "session.composer-input",
      params: {
        sessionId,
        promptId: "queued-prompt",
        content: "insert this",
        model: { provider: "test", model: "test-model" },
      },
    })));
    await vi.waitFor(() => expect(written).toContainEqual(expect.objectContaining({
      kind: "response", id: "queue", ok: true, result: { mode: "followup" },
    })));

    input.push(JSON.stringify(request("steer", {
      command: "session.update-composer-queue",
      params: { sessionId, promptId: "queued-prompt", action: { kind: "steer", expectedTurn: 1 } },
    })));
    await vi.waitFor(() => expect(written).toContainEqual(expect.objectContaining({
      kind: "response", id: "steer", ok: true, result: { updated: true },
    })));

    input.push(JSON.stringify(request("followup", {
      command: "session.composer-input",
      params: {
        sessionId,
        promptId: "followup-prompt",
        content: "answer next",
        model: { provider: "test", model: "test-model" },
      },
    })));
    await vi.waitFor(() => expect(written).toContainEqual(expect.objectContaining({
      kind: "response", id: "followup", ok: true, result: { mode: "followup" },
    })));

    releaseFirst();
    await vi.waitFor(async () => {
      const events = await store.read(sessionId);
      expect(events).toContainEqual(expect.objectContaining({
        type: "user/message",
        payload: expect.objectContaining({ turn: 1, step: 2, message: expect.objectContaining({ id: "queued-prompt" }) }),
      }));
    });
    input.close();
    await running;
    const events = await store.read(sessionId);
    expect(events).toContainEqual(expect.objectContaining({
      type: "user/message",
      payload: expect.objectContaining({ turn: 2, step: 1, message: expect.objectContaining({ id: "followup-prompt" }) }),
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: "assistant/message",
      payload: expect.objectContaining({ turn: 2, step: 1 }),
    }));
  });

  it("returns a parse error and continues reading later requests", async () => {
    const host = new AgentHost(runtime());
    const written: HostServerMessage[] = [];
    const server = new HostStdioServer(host, (line) => {
      written.push(JSON.parse(line) as HostServerMessage);
    });

    await server.run(lines([
      "{not-json",
      JSON.stringify(request("ping", { command: "host.ping" })),
    ]));

    expect(written).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "response",
        id: "",
        ok: false,
        error: expect.objectContaining({ code: "PARSE_ERROR" }),
      }),
      expect.objectContaining({
        kind: "response",
        id: "ping",
        ok: true,
      }),
    ]));
  });

  it("routes control frames without treating them as Host requests", async () => {
    const host = new AgentHost(runtime());
    const written: HostServerMessage[] = [];
    const controls: unknown[] = [];
    const nativeResult = {
      kind: "native-tool-result",
      id: "call-1",
      ok: true,
      result: { content: "ok" },
    };
    const server = new HostStdioServer(host, (line) => {
      written.push(JSON.parse(line) as HostServerMessage);
    }, (message) => {
      if (typeof message === "object"
        && message !== null
        && "kind" in message
        && message.kind === "native-tool-result") {
        controls.push(message);
        return true;
      }
      return false;
    });

    await server.run(lines([
      JSON.stringify(nativeResult),
      JSON.stringify(request("ping", { command: "host.ping" })),
    ]));

    expect(controls).toEqual([nativeResult]);
    expect(written).toEqual([expect.objectContaining({
      kind: "response",
      id: "ping",
      ok: true,
    })]);
  });
});

async function* lines(values: string[]): AsyncIterable<string> {
  for (const value of values) yield value;
}

function createLineQueue() {
  const values: string[] = [];
  let closed = false;
  let wake: (() => void) | undefined;
  return {
    push(value: string) {
      values.push(value);
      wake?.();
    },
    close() {
      closed = true;
      wake?.();
    },
    async *[Symbol.asyncIterator]() {
      while (true) {
        if (values.length > 0) {
          yield values.shift()!;
          continue;
        }
        if (closed) return;
        await new Promise<void>((resolve) => { wake = resolve; });
        wake = undefined;
      }
    },
  };
}
