import { describe, expect, it, vi } from "vitest";
import { InMemorySessionEventStore } from "./event-store";
import type { AgentEvent } from "./events";
import { projectMessages } from "./message-projection";
import type { ModelProvider, ModelRequest, ModelStreamEvent } from "./model";
import { AgentRuntime, fingerprintAgentToolSchemas } from "./runtime";
import { AgentPromptProviders } from "./prompt-providers";
import type { AgentEventOf } from "./events";
import { AgentInbox } from "./inbox";
import { AgentToolRegistry, ToolNotDispatchedError, ToolOutcomeUnknownError, waitForToolDispatch, type AgentToolDefinition } from "./tools";
import { reasoningBlocks, textBlocks, type AgentMessage } from "./types";
import { CLARIFICATION_TOOL, createClarificationHandler, createClarificationStore } from "../chat/clarification";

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

function fixedIds(prefix: string): () => string {
  let next = 0;
  return () => `${prefix}-${++next}`;
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

const MODEL = { provider: "test", model: "test-model" };

it("cancels a queued tool without waiting for the active write to finish", async () => {
  const active = deferred();
  const controller = new AbortController();
  const queued = waitForToolDispatch(active.promise, controller.signal);
  controller.abort();
  await expect(queued).rejects.toBeInstanceOf(ToolNotDispatchedError);

  // The next waiter still uses the original ordering barrier.
  let nextAdmitted = false;
  const next = waitForToolDispatch(active.promise).then(() => { nextAdmitted = true; });
  await Promise.resolve();
  expect(nextAdmitted).toBe(false);
  active.resolve();
  await next;
  expect(nextAdmitted).toBe(true);
});

describe("AgentRuntime", () => {
  it("does not admit input or publish a request when model preparation fails", async () => {
    const store = new InMemorySessionEventStore();
    const stream = vi.fn(scriptedModel([]).stream);
    const runtime = new AgentRuntime({
      store,
      tools: new AgentToolRegistry(),
      model: { prepareCall: async () => { throw new Error("provider unavailable"); }, stream },
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });
    await expect(runtime.prompt(sessionId, "keep this input", { model: MODEL })).rejects.toThrow("before the prompt was admitted");
    await runtime.whenIdle(sessionId);
    const events = await store.read(sessionId);
    expect(events.some((event) => ["user/message", "request/header", "step/started"].includes(event.type))).toBe(false);
    expect(stream).not.toHaveBeenCalled();
    const inbox = await AgentInbox.load(sessionId, store);
    expect((await inbox.claim("next-turn")).map((prompt) => prompt.content)).toEqual(["keep this input"]);
  });

  it("uses the prepared model with the exact admitted history", async () => {
    const store = new InMemorySessionEventStore();
    const fallback = vi.fn(scriptedModel([]).stream);
    let requestMessages: ModelRequest["messages"] | undefined;
    const runtime = new AgentRuntime({
      store,
      tools: new AgentToolRegistry(),
      model: {
        prepareCall: async () => ({
          async *stream(request) {
            requestMessages = request.messages;
            expect(request.messages).toEqual(projectMessages(await store.read(request.sessionId)));
            expect(Object.isFrozen(request.messages)).toBe(true);
            yield { type: "text-delta", text: "prepared answer" };
            yield { type: "finish", reason: { kind: "stop" } };
          },
        }),
        stream: fallback,
      },
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });
    expect((await runtime.prompt(sessionId, "input", { model: MODEL })).content).toBe("prepared answer");
    await runtime.whenIdle(sessionId);
    const events = await store.read(sessionId);
    const input = events.find((event) => event.type === "user/message");
    const header = events.find((event) => event.type === "request/header");
    expect(header!.seq).toBeGreaterThan(input!.seq);
    expect(requestMessages).toHaveLength(1);
    expect(fallback).not.toHaveBeenCalled();
  });

  it("cancels model preparation without admitting its input", async () => {
    const entered = deferred<AbortSignal>();
    const store = new InMemorySessionEventStore();
    const runtime = new AgentRuntime({
      store,
      tools: new AgentToolRegistry(),
      model: {
        prepareCall: async (_config, signal) => {
          entered.resolve(signal);
          await new Promise<void>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
          throw new Error("unreachable");
        },
        ...scriptedModel([]),
      },
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });
    const result = runtime.prompt(sessionId, "cancel this input", { model: MODEL });
    const preparationSignal = await entered.promise;
    await runtime.cancel(sessionId);
    expect(preparationSignal.aborted).toBe(true);
    expect((await result).reason.kind).toBe("aborted");
    await runtime.whenIdle(sessionId);
    expect((await store.read(sessionId)).some((event) => ["user/message", "request/header", "step/started"].includes(event.type))).toBe(false);
  });

  it("settles the admitted run and step when writing its request header fails", async () => {
    const store = new InMemorySessionEventStore();
    const append = store.append.bind(store);
    vi.spyOn(store, "append").mockImplementation(async (sessionId, draft) => {
      if (draft.type === "request/header") throw new Error("header write failed");
      return append(sessionId, draft);
    });
    const runtime = new AgentRuntime({ store, tools: new AgentToolRegistry(), model: scriptedModel([]) });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });
    const result = await runtime.prompt(sessionId, "input", { model: MODEL, run: { runId: "header-failure", source: "chat" } });
    await runtime.whenIdle(sessionId);
    expect(result.reason).toMatchObject({ kind: "failed", message: "header write failed" });
    const events = await store.read(sessionId);
    expect(events.filter((event) => event.type === "user/message")).toHaveLength(1);
    expect(events.filter((event) => event.type === "step/completed")).toMatchObject([
      { payload: { reason: { kind: "failed" } } },
    ]);
    expect(events.filter((event) => event.type === "run/settled")).toMatchObject([
      { payload: { runId: "header-failure", status: "failed" } },
    ]);
    expect((await AgentInbox.load(sessionId, store)).hasPending).toBe(false);
  });

  it("reads durable pages past legacy transient events without reporting a false end", async () => {
    const store = new InMemorySessionEventStore();
    const runtime = new AgentRuntime({ store, model: scriptedModel([]), tools: new AgentToolRegistry() });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });
    const initialEvents = await store.read(sessionId);
    for (let index = 0; index < 300; index += 1) {
      await store.append(sessionId, {
        at: index, type: "assistant/chunk",
        payload: { turn: 1, step: 1, chunk: { type: "text-delta", text: "old chunk" } },
      });
    }
    const messageEvent = await store.append(sessionId, {
      at: 301, type: "user/message",
      payload: { turn: 1, step: 1, message: { id: "later-user", role: "user", createdAt: 301, content: [{ type: "text", text: "later question" }] } },
    });
    const afterSeq = initialEvents[initialEvents.length - 1].seq;
    expect((await runtime.inspectEvents(sessionId, { afterSeq, limit: 1 })).events).toEqual([messageEvent]);
    expect(await runtime.readEvents(sessionId, { afterSeq, limit: 1 })).toEqual([messageEvent]);
    expect((await runtime.inspectEvents(sessionId, { afterSeq: messageEvent.seq, limit: 1 })).events).toEqual([]);
  });

  it("recovers a prompt claimed before durable step admission after host restart", async () => {
    const store = new InMemorySessionEventStore();
    const first = new AgentRuntime({ store, model: scriptedModel([]), tools: new AgentToolRegistry() });
    const sessionId = await first.createSession({ cwd: "/workspace" });
    await first.configureTools(sessionId, new AgentToolRegistry());
    const inbox = await AgentInbox.load(sessionId, store);
    const prompt = {
      id: "claimed-before-admission",
      content: "resume this request",
      config: MODEL,
    };
    await inbox.append("next-turn", prompt);
    await inbox.claim("next-turn");

    const resumed = new AgentRuntime({
      store,
      model: scriptedModel([
        [{ type: "text-delta", text: "recovered answer" }, { type: "finish", reason: { kind: "stop" } }],
        [{ type: "text-delta", text: "new answer" }, { type: "finish", reason: { kind: "stop" } }],
      ]),
      tools: new AgentToolRegistry(),
    });
    await resumed.readEvents(sessionId);
    await resumed.configureTools(sessionId, new AgentToolRegistry());
    expect(await resumed.isRunning(sessionId)).toBe(false);
    expect((await store.read(sessionId)).some((event) => event.type === "user/message")).toBe(false);
    await resumed.prompt(sessionId, "continue", { model: MODEL });
    await resumed.whenIdle(sessionId);

    const events = await store.read(sessionId);
    expect(events.filter((event) => event.type === "user/message")
      .map((event) => event.payload.message.id).filter((id) => id === prompt.id)).toHaveLength(1);
    expect(events.some((event) => event.type === "assistant/message"
      && textBlocks(event.payload.message) === "recovered answer")).toBe(true);
    expect(events.filter((event) => event.type === "agent/inbox/recovered")).toHaveLength(1);
  });

  it("persists model retry phases in stream order and excludes them from model content", async () => {
    const store = new InMemorySessionEventStore();
    const runtime = new AgentRuntime({
      store,
      model: scriptedModel([[
        { type: "retry", attempt: 1, delayMs: 1_250, reason: "rate-limited", phase: "scheduled" },
        { type: "retry", attempt: 1, delayMs: 1_250, reason: "rate-limited", phase: "started" },
        { type: "retry", attempt: 1, delayMs: 1_250, reason: "rate-limited", phase: "completed" },
        { type: "text-delta", text: "answer" },
        { type: "finish", reason: { kind: "stop" } },
      ]]),
      tools: new AgentToolRegistry(),
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });
    await runtime.configureTools(sessionId, new AgentToolRegistry());
    await runtime.prompt(sessionId, "retry this", { model: MODEL });
    await runtime.whenIdle(sessionId);

    const events = await store.read(sessionId);
    expect(events.filter((event) => event.type === "model/retry").map((event) => event.payload.phase))
      .toEqual(["scheduled", "started", "completed"]);
    const assistant = events.find((event) => event.type === "assistant/message");
    expect(assistant && assistant.type === "assistant/message" ? textBlocks(assistant.payload.message) : "")
      .toBe("answer");
  });

  it("settles a retry left open by a Host crash without issuing a model request", async () => {
    const store = new InMemorySessionEventStore();
    const model = scriptedModel([]);
    const runtime = new AgentRuntime({ store, model, tools: new AgentToolRegistry() });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });
    const retry = { turn: 1, step: 1, attempt: 1, delayMs: 1_000, reason: "server-error" as const };
    await store.append(sessionId, { type: "turn/started", payload: { turn: 1 } });
    await store.append(sessionId, { type: "step/started", payload: { turn: 1, step: 1 } });
    await store.append(sessionId, { type: "model/retry", payload: { ...retry, phase: "scheduled" } });

    const recovered = new AgentRuntime({ store, model, tools: new AgentToolRegistry() });
    await recovered.readEvents(sessionId);
    const events = await store.read(sessionId);
    expect(events.filter((event) => event.type === "model/retry").map((event) => event.payload.phase))
      .toEqual(["scheduled", "interrupted"]);
    expect(events.some((event) => event.type === "request/header" || event.type === "assistant/message")).toBe(false);
  });

  it("resumes only the exact queued run after recovering an unadmitted claim", async () => {
    const store = new InMemorySessionEventStore();
    const first = new AgentRuntime({ store, model: scriptedModel([]), tools: new AgentToolRegistry() });
    const sessionId = await first.createSession({ cwd: "/workspace" });
    const inbox = await AgentInbox.load(sessionId, store);
    const prompt = {
      id: "queued-prompt",
      content: "resume this request",
      config: MODEL,
      system: "private system context",
      toolSchemaFingerprint: fingerprintAgentToolSchemas([]),
      run: { runId: "queued-run", source: "scheduled" as const, taskFingerprint: "task-fingerprint" },
    };
    await inbox.append("next-turn", prompt);
    await inbox.claim("next-turn");

    const resumed = new AgentRuntime({
      store,
      model: scriptedModel([[{ type: "text-delta", text: "recovered answer" }, { type: "finish", reason: { kind: "stop" } }]]),
      tools: new AgentToolRegistry(),
    });
    await resumed.readEvents(sessionId);
    await resumed.configureTools(sessionId, new AgentToolRegistry());

    await expect(resumed.resumeQueuedRun(sessionId, "wrong-prompt", "queued-run"))
      .rejects.toThrow("queued run does not match");
    await expect(resumed.resumeQueuedRun(sessionId, prompt.id, "wrong-run"))
      .rejects.toThrow("queued run does not match");
    await resumed.resumeQueuedRun(sessionId, prompt.id, "queued-run");
    await resumed.whenIdle(sessionId);

    const events = await store.read(sessionId);
    expect(events.filter((event) => event.type === "user/message" && event.payload.message.id === prompt.id)).toHaveLength(1);
    expect(events.find((event) => event.type === "run/recovered")).toMatchObject({
      seq: 7,
      payload: {
        runId: "queued-run",
        promptId: "queued-prompt",
        attempt: 1,
        acceptanceSeq: 2,
        provider: MODEL.provider,
        model: MODEL.model,
        source: "scheduled",
        taskFingerprint: "task-fingerprint",
        toolSchemaFingerprint: fingerprintAgentToolSchemas([]),
        systemContextFingerprint: expect.any(String),
        authorization: "current-executor-policy",
      },
    });
    expect(events.find((event) => event.type === "session/tools-rehydrated")).toMatchObject({
      seq: 6,
      payload: {
        runId: "queued-run",
        promptId: "queued-prompt",
        source: "session/tools-configured",
        toolSchemaFingerprint: fingerprintAgentToolSchemas([]),
        toolCount: 0,
      },
    });
    expect(JSON.stringify(events.find((event) => event.type === "run/recovered")))
      .not.toContain("private system context");
    expect(events.find((event) => event.type === "run/settled")).toMatchObject({
      payload: { runId: "queued-run", promptId: "queued-prompt", status: "completed" },
    });
  });

  it("records precheck compaction evidence without changing turn state", async () => {
    const store = new InMemorySessionEventStore();
    const runtime = new AgentRuntime({ store, model: scriptedModel([]), tools: new AgentToolRegistry() });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });
    const trace = {
      id: "compact-precheck-1",
      at: 1,
      trigger: "precheck",
      method: "summarize",
      state: "applied",
      removedCount: 5,
      beforeTokens: 1_400,
      afterTokens: 500,
    } as const;

    await runtime.recordCompaction(sessionId, trace, {
      beforeMessageCount: 26,
      afterMessageCount: 21,
    });

    const events = await store.read(sessionId);
    expect(events.find((event) => event.type === "session/compacted")).toMatchObject({
      payload: {
        trace: { ...trace },
        beforeMessageCount: 26,
        afterMessageCount: 21,
      },
    });
    expect(events.some((event) => event.type === "turn/started" || event.type === "run/started")).toBe(false);
  });

  it("replaces the projected context when compaction supplies rewritten messages", async () => {
    const store = new InMemorySessionEventStore();
    const runtime = new AgentRuntime({ store, model: scriptedModel([]), tools: new AgentToolRegistry() });
    const sessionId = await runtime.createSession({
      cwd: "/workspace",
      history: [{ id: "old", role: "user", content: [{ type: "text", text: "old history" }], createdAt: 1 }],
    });
    const compacted = [{
      id: "summary",
      role: "assistant" as const,
      content: [{ type: "text" as const, text: "<compacted-summary>handoff</compacted-summary>" }],
      createdAt: 2,
    }];

    await runtime.recordCompaction(sessionId, {
      id: "compact-rewrite",
      at: 2,
      trigger: "precheck",
      method: "summarize",
      state: "applied",
      removedCount: 1,
      beforeTokens: 100,
      afterTokens: 20,
    }, { beforeMessageCount: 1, afterMessageCount: 1 }, compacted);

    expect(projectMessages(await store.read(sessionId))).toEqual(compacted);
  });

  it("inherits the last assembled system context for queued follow-ups", async () => {
    const store = new InMemorySessionEventStore();
    const requests: ModelRequest[] = [];
    const runtime = new AgentRuntime({
      store,
      tools: new AgentToolRegistry(),
      model: {
        async *stream(request) {
          requests.push(request);
          yield { type: "text-delta", text: "ok" };
          yield { type: "finish", reason: { kind: "stop" } };
        },
      },
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });
    await runtime.prompt(sessionId, "first", { model: MODEL, system: "stable system" });
    await runtime.prompt(sessionId, "follow-up", { model: MODEL });
    await runtime.whenIdle(sessionId);

    expect(requests).toHaveLength(2);
    expect(requests[0].system).toBe("stable system");
    expect(requests[1].system).toBe("stable system");
  });

  it("passes a detached immutable request snapshot to the model provider", async () => {
    const store = new InMemorySessionEventStore();
    let capturedRequest: ModelRequest | undefined;
    const tools = new AgentToolRegistry();
    tools.register({
      name: "inspect", description: "inspect data", parameters: { type: "object", properties: { path: { type: "string" } } },
      execute: async () => ({ content: "ok" }),
    });
    const runtime = new AgentRuntime({
      store,
      tools,
      model: {
        async *stream(request) {
          capturedRequest = request;
          expect(Object.isFrozen(request)).toBe(true);
          expect(Object.isFrozen(request.messages)).toBe(true);
          expect(Object.isFrozen(request.messages[0])).toBe(true);
          expect(Object.isFrozen(request.messages[0].content)).toBe(true);
          expect(Object.isFrozen(request.tools[0].parameters)).toBe(true);
          expect(() => { (request.messages[0].content[0] as { text: string }).text = "mutated"; }).toThrow(TypeError);
          expect(() => { (request.tools[0].parameters as { type: string }).type = "mutated"; }).toThrow(TypeError);
          yield { type: "text-delta", text: "done" };
          yield { type: "finish", reason: { kind: "stop" } };
        },
      },
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });

    await runtime.prompt(sessionId, "original", { model: MODEL });
    await runtime.whenIdle(sessionId);

    expect(capturedRequest?.messages[0].content).toEqual([{ type: "text", text: "original" }]);
    expect(projectMessages(await store.read(sessionId)).find((message) => message.role === "user")?.content)
      .toEqual([{ type: "text", text: "original" }]);
  });

  it("retries provider overflow within the same step after durable compaction", async () => {
    const store = new InMemorySessionEventStore();
    const longText = "history ".repeat(60);
    const requests: ModelRequest[] = [];
    const model = {
      async *stream(request: ModelRequest): AsyncGenerator<ModelStreamEvent> {
        requests.push(request);
        if (requests.length > 1) {
          yield {
            type: "text-delta",
            text: "recovered after compaction",
          };
          yield { type: "finish", reason: { kind: "stop" } };
          return;
        }
        throw new Error("input is too long for the model context window");
      },
    };
    const runtime = new AgentRuntime({
      store,
      model,
      tools: new AgentToolRegistry(),
      idFactory: fixedIds("overflow"),
    });
    const sessionId = await runtime.createSession({
      cwd: "/workspace",
      history: [
        { id: "old-user", role: "user", content: [{ type: "text", text: longText }], createdAt: 1 },
        { id: "old-assistant", role: "assistant", content: [{ type: "text", text: longText }], createdAt: 2 },
      ],
    });

    const result = await runtime.prompt(sessionId, "continue", { model: { ...MODEL, maxContextWindow: 4_000, maxTokens: 128 } });
    await runtime.whenIdle(sessionId);

    expect(result.content).toBe("recovered after compaction");
    const events = await store.read(sessionId);
    const compactions = events.filter((event) => event.type === "session/compacted");
    const headers = events.filter((event) => event.type === "request/header");
    expect(compactions).toHaveLength(1);
    expect(headers).toHaveLength(2);
    expect(headers[0]?.payload.context).toMatchObject({ mode: "pressure" });
    expect(headers[1]?.payload.context).toMatchObject({
      mode: "context-overflow",
      reservedCompletionTokens: 128,
    });
    expect(headers[1]?.payload).toMatchObject({
      systemContextFingerprint: expect.any(String),
      toolSchemaFingerprint: expect.any(String),
      requestFingerprint: expect.any(String),
      messageCount: expect.any(Number),
    });
    expect(headers[1]?.seq).toBeGreaterThan((compactions[0] as AgentEventOf<"session/compacted">).seq);
    expect(requests).toHaveLength(2);
    expect(requests[1].messages.some((message) => message.id === "old-user")).toBe(false);
    const admitted = events.find((event) => event.type === "user/message");
    expect(admitted?.type).toBe("user/message");
    if (admitted?.type !== "user/message") throw new Error("Missing admitted input");
    expect(requests[1].messages.filter((message) => message.id === admitted.payload.message.id)).toHaveLength(1);
    expect(projectMessages(events).filter((message) => message.id === admitted.payload.message.id)).toHaveLength(1);
    expect(events.filter((event) => event.type === "user/message")).toHaveLength(1);
    expect(events.filter((event) => event.type === "step/started")).toHaveLength(1);
    expect(events.filter((event) => event.type === "step/completed")).toHaveLength(1);
  });

  it("does not retry overflow without durable context reduction", async () => {
    const store = new InMemorySessionEventStore();
    let calls = 0;
    const runtime = new AgentRuntime({
      store,
      tools: new AgentToolRegistry(),
      model: {
        async *stream(): AsyncGenerator<ModelStreamEvent> {
          calls += 1;
          throw new Error("input is too long for the model context window");
        },
      },
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });
    const result = await runtime.prompt(sessionId, "continue", { model: MODEL });
    expect(result.reason.kind).toBe("failed");
    expect(calls).toBe(1);
    expect((await store.read(sessionId)).filter((event) => event.type === "session/compacted")).toHaveLength(0);
  });

  it("limits overflow retries after durable context reduction", async () => {
    const store = new InMemorySessionEventStore();
    let calls = 0;
    const runtime = new AgentRuntime({
      store,
      tools: new AgentToolRegistry(),
      model: {
        async *stream(): AsyncGenerator<ModelStreamEvent> {
          calls += 1;
          throw new Error("input is too long for the model context window");
        },
      },
    });
    const sessionId = await runtime.createSession({
      cwd: "/workspace",
      history: [
        { id: "old-user", role: "user", content: [{ type: "text", text: "history ".repeat(60) }], createdAt: 1 },
        { id: "old-assistant", role: "assistant", content: [{ type: "text", text: "history ".repeat(60) }], createdAt: 2 },
      ],
    });
    const result = await runtime.prompt(sessionId, "continue", { model: { ...MODEL, maxContextWindow: 4_000 } });
    expect(result.reason.kind).toBe("failed");
    expect(calls).toBe(2);
    expect((await store.read(sessionId)).filter((event) => event.type === "session/compacted")).toHaveLength(1);
  });

  it("freezes catalog-visible skill evidence in the turn request header", async () => {
    const store = new InMemorySessionEventStore();
    const runtime = new AgentRuntime({ store, model: scriptedModel([]), tools: new AgentToolRegistry() });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });

    await runtime.prompt(sessionId, "hello", {
      model: MODEL,
      catalogSkills: [{
        skillId: "catalog-skill",
        state: "catalog-visible",
        version: "v1",
        contentHash: "catalog-hash",
      }],
    });
    await runtime.whenIdle(sessionId);

    const header = (await store.read(sessionId)).find((event) => event.type === "request/header");
    expect(header).toMatchObject({
      payload: {
        catalogSkills: [{
          skillId: "catalog-skill",
          state: "catalog-visible",
          version: "v1",
          contentHash: "catalog-hash",
        }],
      },
    });
  });

  it("merges catalog-visible skill evidence when resuming an exact queued run", async () => {
    const store = new InMemorySessionEventStore();
    const first = new AgentRuntime({ store, model: scriptedModel([]), tools: new AgentToolRegistry() });
    const sessionId = await first.createSession({ cwd: "/workspace" });
    await first.configureTools(sessionId, new AgentToolRegistry());
    const inbox = await AgentInbox.load(sessionId, store);
    await inbox.append("next-turn", {
      id: "queued-catalog-prompt",
      content: "resume catalog evidence",
      config: MODEL,
      toolSchemaFingerprint: fingerprintAgentToolSchemas([]),
      run: { runId: "queued-catalog-run", source: "scheduled" },
    });
    await inbox.claim("next-turn");

    const resumed = new AgentRuntime({ store, model: scriptedModel([]), tools: new AgentToolRegistry() });
    await resumed.readEvents(sessionId);
    await resumed.configureTools(sessionId, new AgentToolRegistry());
    await resumed.resumeQueuedRun(sessionId, "queued-catalog-prompt", "queued-catalog-run", {
      catalogSkills: [{
        skillId: "recovered-skill",
        state: "catalog-visible",
        contentHash: "recovered-hash",
      }],
    });
    await resumed.whenIdle(sessionId);

    const header = (await store.read(sessionId)).find((event) => event.type === "request/header");
    expect(header).toMatchObject({
      payload: {
        catalogSkills: [{
          skillId: "recovered-skill",
          state: "catalog-visible",
          contentHash: "recovered-hash",
        }],
      },
    });
  });

  it("passes the unattended run marker to client tool execution", async () => {
    const store = new InMemorySessionEventStore();
    const observedContexts: Array<{ unattended?: boolean }> = [];
    const tools = new AgentToolRegistry();
    tools.register({
      name: "ui_tool",
      description: "Requires the UI",
      parameters: {},
      async execute(context) {
        observedContexts.push({ unattended: context.unattended });
        return { content: "tool completed" };
      },
    });
    const runtime = new AgentRuntime({
      store,
      model: scriptedModel([
        [{ type: "finish", reason: { kind: "tool-calls", calls: [{
          id: "call-1", name: "ui_tool", arguments: "{}",
        }] } }],
        [{ type: "text-delta", text: "done" }, { type: "finish", reason: { kind: "stop" } }],
      ]),
      tools,
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });
    await runtime.prompt(sessionId, "run scheduled input", {
      model: MODEL,
      run: { runId: "scheduled-run", source: "scheduled", unattended: true },
    });
    await runtime.whenIdle(sessionId);

    expect(observedContexts).toEqual([{ unattended: true }]);
    expect((await store.read(sessionId)).find((event) => event.type === "run/started"))
      .toMatchObject({ payload: { runId: "scheduled-run", unattended: true } });
  });

  it("refuses to resume a run after its prompt has been admitted", async () => {
    const store = new InMemorySessionEventStore();
    const first = new AgentRuntime({ store, model: scriptedModel([]), tools: new AgentToolRegistry() });
    const sessionId = await first.createSession({ cwd: "/workspace" });
    await first.configureTools(sessionId, new AgentToolRegistry());
    const inbox = await AgentInbox.load(sessionId, store);
    await inbox.append("next-turn", {
      id: "admitted-prompt", content: "already started", config: MODEL,
      toolSchemaFingerprint: fingerprintAgentToolSchemas([]),
      run: { runId: "admitted-run", source: "scheduled" },
    });
    await inbox.claim("next-turn");
    await store.append(sessionId, { type: "turn/started", payload: { turn: 1 } });
    await store.append(sessionId, { type: "user/message", payload: {
      turn: 1, step: 1, message: { id: "admitted-prompt", role: "user", content: [], createdAt: 1 },
    } });
    const resumed = new AgentRuntime({ store, model: scriptedModel([]), tools: new AgentToolRegistry() });
    await resumed.readEvents(sessionId);
    await resumed.configureTools(sessionId, new AgentToolRegistry());

    await expect(resumed.resumeQueuedRun(sessionId, "admitted-prompt", "admitted-run"))
      .rejects.toThrow("queued run does not match");
  });

  it("refuses queued-run recovery when the accepted prompt tool fingerprint changed", async () => {
    const store = new InMemorySessionEventStore();
    const first = new AgentRuntime({ store, model: scriptedModel([]), tools: new AgentToolRegistry() });
    const sessionId = await first.createSession({ cwd: "/workspace" });
    const tools = new AgentToolRegistry();
    tools.register({ name: "read_file", description: "Read", parameters: {}, async execute() {
      return { content: "" };
    } });
    await first.configureTools(sessionId, tools);
    const inbox = await AgentInbox.load(sessionId, store);
    await inbox.append("next-turn", {
      id: "queued-prompt", content: "resume", config: MODEL,
      toolSchemaFingerprint: fingerprintAgentToolSchemas([]),
      run: { runId: "queued-run", source: "scheduled" },
    });
    await inbox.claim("next-turn");

    const resumed = new AgentRuntime({ store, model: scriptedModel([]), tools });
    await resumed.readEvents(sessionId);
    await resumed.configureTools(sessionId, tools);

    await expect(resumed.resumeQueuedRun(sessionId, "queued-prompt", "queued-run"))
      .rejects.toThrow("accepted execution context");
  });

  it("closes an interrupted tool call as unknown and never replays its side effect", async () => {
    const store = new InMemorySessionEventStore();
    const first = new AgentRuntime({ store, model: scriptedModel([]), tools: new AgentToolRegistry() });
    const sessionId = await first.createSession({ cwd: "/workspace" });
    await store.append(sessionId, { type: "turn/started", payload: { turn: 1 } });
    await store.append(sessionId, { type: "step/started", payload: { turn: 1, step: 1 } });
    await store.append(sessionId, {
      type: "tool/call",
      payload: { turn: 1, step: 1, call: { id: "write-1", name: "write_file", arguments: "{}" } },
    });
    let writes = 0;
    const tools = new AgentToolRegistry();
    tools.register({ name: "write_file", description: "write", parameters: {}, async execute() {
      writes += 1;
      return { content: "written" };
    } });
    const resumed = new AgentRuntime({ store, model: scriptedModel([]), tools });

    const recovered = await resumed.readEvents(sessionId);
    const unresolved = recovered.find((event) => event.type === "tool/result");
    expect(unresolved).toMatchObject({
      payload: {
        callId: "write-1",
        isError: true,
        recovery: "unknown-outcome",
        message: { content: [expect.objectContaining({ text: expect.stringContaining("没有自动重放") })] },
      },
    });
    expect(recovered.find((event) => event.type === "step/completed")).toMatchObject({
      payload: { reason: { kind: "failed", code: "HOST_INTERRUPTED" } },
    });
    expect(recovered.find((event) => event.type === "turn/completed")).toMatchObject({
      payload: { reason: { kind: "failed", code: "HOST_INTERRUPTED" } },
    });
    expect(writes).toBe(0);
  });

  it("preserves an unknown side effect when recovery itself is interrupted", async () => {
    const store = new InMemorySessionEventStore();
    const first = new AgentRuntime({ store, model: scriptedModel([]), tools: new AgentToolRegistry() });
    const sessionId = await first.createSession({ cwd: "/workspace" });
    await store.append(sessionId, { type: "agent/inbox/spliced", payload: {
      target: "next-turn", start: 0, inserted: [{ id: "prompt-1", content: "run", config: MODEL,
        run: { runId: "run-1", source: "chat" } }],
    } });
    await store.append(sessionId, { type: "turn/started", payload: { turn: 1 } });
    await store.append(sessionId, { type: "user/message", payload: {
      turn: 1, step: 1, message: { id: "prompt-1", role: "user", content: [], createdAt: 1 },
    } });
    await store.append(sessionId, { type: "run/started", payload: {
      runId: "run-1", promptId: "prompt-1", source: "chat", turn: 1,
    } });
    await store.append(sessionId, { type: "tool/call", payload: {
      turn: 1, step: 1, call: { id: "write-1", name: "write_file", arguments: "{}" },
    } });
    await store.append(sessionId, { type: "tool/result", payload: {
      turn: 1, step: 1, callId: "write-1", name: "write_file", isError: true, recovery: "unknown-outcome",
      message: { id: "result-1", role: "tool", content: [], createdAt: 2 },
    } });
    await store.append(sessionId, { type: "turn/completed", payload: {
      turn: 1, reason: { kind: "failed", code: "HOST_INTERRUPTED", message: "interrupted" },
    } });

    const resumed = new AgentRuntime({ store, model: scriptedModel([]), tools: new AgentToolRegistry() });
    const recovered = await resumed.readEvents(sessionId);
    expect(recovered.filter((event) => event.type === "run/settled")).toEqual([
      expect.objectContaining({ payload: expect.objectContaining({
        runId: "run-1", promptId: "prompt-1", status: "outcome_unknown",
      }) }),
    ]);
    expect(recovered.filter((event) => event.type === "tool/call")).toHaveLength(1);
  });

  it("settles a queued run as cancelled when its inbox is cleared before admission", async () => {
    const store = new InMemorySessionEventStore();
    const first = new AgentRuntime({ store, model: scriptedModel([]), tools: new AgentToolRegistry() });
    const sessionId = await first.createSession({ cwd: "/workspace" });
    await store.append(sessionId, { type: "agent/inbox/spliced", payload: {
      target: "next-turn", start: 0, inserted: [{ id: "queued-prompt", content: "run", config: MODEL,
        run: { runId: "queued-run", source: "scheduled" } }],
    } });
    await store.append(sessionId, { type: "agent/inbox/cleared", payload: { promptIds: ["queued-prompt"] } });

    const resumed = new AgentRuntime({ store, model: scriptedModel([]), tools: new AgentToolRegistry() });
    const recovered = await resumed.readEvents(sessionId);
    expect(recovered.find((event) => event.type === "run/settled")).toMatchObject({
      payload: {
        runId: "queued-run", promptId: "queued-prompt", status: "cancelled",
        reason: { kind: "aborted", message: "输入在执行前被取消" },
      },
    });
    expect(recovered.some((event) => event.type === "turn/started")).toBe(false);
  });

  it("waits for the client answer in the same turn and dispatches no mixed batch tools", async () => {
    const store = new InMemorySessionEventStore();
    const questions = createClarificationStore();
    const ready = deferred();
    const unsubscribe = questions.subscribe(() => ready.resolve());
    const tools = new AgentToolRegistry();
    let writes = 0;
    tools.register({ name: "write_file", description: "write", parameters: {}, async execute() {
      writes++;
      return { content: "written" };
    } });
    tools.register({ name: CLARIFICATION_TOOL.name, description: "ask", parameters: {}, async execute({ sessionId, turn, call, signal }) {
      const ask = createClarificationHandler(() => ({ sessionId, runId: turn, signal }), questions);
      return { content: await ask(call) };
    } });
    const call = { id: "ask", name: CLARIFICATION_TOOL.name, arguments: JSON.stringify({
      questions: [{ id: "target", question: "哪个对象？", options: [{ label: "方案甲" }] }],
    }) };
    const runtime = new AgentRuntime({ store, tools, model: scriptedModel([
      [{ type: "finish", reason: { kind: "tool-calls", calls: [{ id: "write", name: "write_file", arguments: "{}" }, { ...call, id: "mixed" }] } }],
      [{ type: "finish", reason: { kind: "tool-calls", calls: [call] } }],
      [{ type: "text-delta", text: "收到" }, { type: "finish", reason: { kind: "stop" } }],
    ]) });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });
    const result = runtime.prompt(sessionId, "继续", { model: MODEL });
    await ready.promise;
    unsubscribe();
    expect(writes).toBe(0);
    const request = questions.get(sessionId)!;
    expect(request.callId).toBe("ask");
    questions.answer(request, [{ id: "target", selected: ["方案甲"] }]);
    await expect(result).resolves.toMatchObject({ content: "收到" });
    const events = await store.read(sessionId);
    expect(events.filter((event) => event.type === "turn/started")).toHaveLength(1);
    expect(events).toContainEqual(expect.objectContaining({ type: "tool/result", payload: expect.objectContaining({
      callId: "ask", message: expect.objectContaining({ content: [{ type: "text", text: expect.stringContaining("方案甲") }] }),
    }) }));
  });

  it("persists one turn and derives model-visible messages", async () => {
    const store = new InMemorySessionEventStore();
    const runtime = new AgentRuntime({
      store,
      model: scriptedModel([[
        { type: "reasoning-delta", text: "thinking" },
        { type: "text-delta", text: "hello" },
        { type: "usage", usage: { promptTokens: 4, completionTokens: 3, totalTokens: 7 } },
        { type: "finish", reason: { kind: "stop" } },
      ]]),
      tools: new AgentToolRegistry(),
      now: () => 1000,
      idFactory: fixedIds("id"),
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });

    const result = await runtime.prompt(sessionId, "hi", {
      model: MODEL,
      run: { runId: "run-1", source: "scheduled", deliveryId: "delivery-1" },
    });
    await runtime.whenIdle(sessionId);

    expect(result).toMatchObject({
      content: "hello",
      reasoning: "thinking",
      reason: { kind: "completed" },
      usage: { promptTokens: 4, completionTokens: 3, totalTokens: 7 },
    });
    const events = await store.read(sessionId);
    expect(events.map((event) => event.type)).toEqual([
      "session/created",
      "agent/inbox/spliced",
      "agent/status",
      "turn/started",
      "agent/inbox/spliced",
      "step/started",
      "user/message",
      "run/started",
      "request/header",
      "assistant/message",
      "step/completed",
      "turn/completed",
      "run/settled",
      "agent/status",
    ]);
    expect(events.find((event) => event.type === "agent/inbox/spliced")).toMatchObject({
      payload: { inserted: [{ id: "id-2", run: { runId: "run-1", source: "scheduled", deliveryId: "delivery-1" } }] },
    });
    expect(events.find((event) => event.type === "run/started")).toMatchObject({
      payload: { runId: "run-1", promptId: "id-2", source: "scheduled", deliveryId: "delivery-1", turn: 1 },
    });
    expect(events.find((event) => event.type === "run/settled")).toMatchObject({
      payload: { runId: "run-1", promptId: "id-2", turn: 1, status: "completed", reason: { kind: "completed" } },
    });
    const messages = projectMessages(events);
    expect(messages).toHaveLength(2);
    expect(textBlocks(messages[0])).toBe("hi");
    expect(reasoningBlocks(messages[1])).toBe("thinking");
    expect(textBlocks(messages[1])).toBe("hello");
  });

  it("does not accept the same durable run identity twice in one session", async () => {
    const store = new InMemorySessionEventStore();
    const runtime = new AgentRuntime({
      store,
      model: scriptedModel([[{ type: "text-delta", text: "once" }, { type: "finish", reason: { kind: "stop" } }]]),
      tools: new AgentToolRegistry(),
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });
    const run = { runId: "stable-run", source: "scheduled" as const, deliveryId: "delivery-1" };

    await expect(runtime.prompt(sessionId, "execute", { model: MODEL, run })).resolves.toMatchObject({ content: "once" });
    await expect(runtime.prompt(sessionId, "execute again", { model: MODEL, run })).rejects.toThrow("already accepted");
    await runtime.whenIdle(sessionId);

    const events = await store.read(sessionId);
    expect(events.filter((event) => event.type === "user/message")).toHaveLength(1);
    expect(events.filter((event) => event.type === "run/started")).toHaveLength(1);
  });

  it("executes a tool and feeds its durable result into the next model step", async () => {
    const store = new InMemorySessionEventStore();
    const tools = new AgentToolRegistry();
    const tool: AgentToolDefinition = {
      name: "read_file",
      description: "Read a file",
      parameters: { type: "object" },
      async execute({ call }) {
        return { content: `contents:${call.arguments}` };
      },
    };
    tools.register(tool);
    const runtime = new AgentRuntime({
      store,
      model: scriptedModel([
        [
          { type: "finish", reason: {
            kind: "tool-calls",
            calls: [{ id: "call-1", name: "read_file", arguments: "a.txt" }],
          } },
        ],
        [
          { type: "text-delta", text: "file is ready" },
          { type: "finish", reason: { kind: "stop" } },
        ],
      ]),
      tools,
      now: () => 2000,
      idFactory: fixedIds("id"),
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });

    const result = await runtime.prompt(sessionId, "read it", { model: MODEL });

    expect(result.content).toBe("file is ready");
    const events = await store.read(sessionId);
    expect(events.filter((event) => event.type === "tool/call")).toHaveLength(1);
    expect(events.filter((event) => event.type === "tool/result")).toHaveLength(1);
    expect(events.filter((event) => event.type === "step/started")).toHaveLength(2);
    const messages = projectMessages(events);
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
    ]);
    expect(textBlocks(messages[2])).toBe("contents:a.txt");
    expect(textBlocks(messages[3])).toBe("file is ready");
  });

  it("uses a configured per-session tool catalog", async () => {
    const store = new InMemorySessionEventStore();
    const requests: ModelRequest[] = [];
    const runtime = new AgentRuntime({
      store,
      model: {
        async *stream(request) {
          requests.push(request);
          if (requests.length === 1) {
            yield {
              type: "finish",
              reason: {
                kind: "tool-calls",
                calls: [{
                  id: "call-session",
                  name: "session_only",
                  arguments: "{}",
                }],
              },
            };
            return;
          }
          yield { type: "text-delta", text: "session tool complete" };
          yield { type: "finish", reason: { kind: "stop" } };
        },
      },
      tools: new AgentToolRegistry(),
      idFactory: fixedIds("session-tools"),
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });
    const sessionTools = new AgentToolRegistry();
    sessionTools.register({
      name: "session_only",
      description: "session scoped",
      parameters: { type: "object" },
      async execute() {
        return { content: "session result" };
      },
    });
    await runtime.configureTools(sessionId, sessionTools);

    const result = await runtime.prompt(sessionId, "use session tool", { model: MODEL });

    expect(result.content).toBe("session tool complete");
    expect(requests[0].tools?.map((tool) => tool.name)).toEqual(["session_only"]);
    const events = await store.read(sessionId);
    expect(events.find((event) => event.type === "request/header"))
      .toMatchObject({ payload: { tools: ["session_only"] } });
    expect(events.find((event) => event.type === "tool/result"))
      .toMatchObject({ payload: { message: { content: [{ type: "text", text: "session result" }] } } });
  });

  it("queues a follow-up while the current turn is running", async () => {
    const store = new InMemorySessionEventStore();
    const firstStarted = deferred();
    const releaseFirst = deferred();
    const requests: ModelRequest[] = [];
    const model: ModelProvider = {
      async *stream(request) {
        requests.push(request);
        if (requests.length === 1) {
          firstStarted.resolve();
          await releaseFirst.promise;
          yield { type: "text-delta", text: "first" };
          yield { type: "finish", reason: { kind: "stop" } };
          return;
        }
        yield { type: "text-delta", text: "second" };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };
    const runtime = new AgentRuntime({
      store,
      model,
      tools: new AgentToolRegistry(),
      idFactory: fixedIds("id"),
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });

    const first = runtime.prompt(sessionId, "one", { model: MODEL });
    await firstStarted.promise;
    const second = runtime.prompt(sessionId, "two", { model: MODEL });
    releaseFirst.resolve();

    await expect(first).resolves.toMatchObject({ content: "first", turn: 1 });
    await expect(second).resolves.toMatchObject({ content: "second", turn: 2 });
    expect(requests).toHaveLength(2);
    expect(projectMessages(await store.read(sessionId))
      .filter((message) => message.role === "user")
      .map(textBlocks)).toEqual(["one", "two"]);
  });

  it("delivers steer input at the next step boundary in the same turn", async () => {
    const store = new InMemorySessionEventStore();
    const firstStarted = deferred();
    const releaseFirst = deferred();
    const requests: ModelRequest[] = [];
    const model: ModelProvider = {
      async *stream(request) {
        requests.push(request);
        if (requests.length === 1) {
          firstStarted.resolve();
          await releaseFirst.promise;
          yield { type: "text-delta", text: "base" };
          yield { type: "finish", reason: { kind: "stop" } };
          return;
        }
        yield { type: "text-delta", text: "steered" };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };
    const runtime = new AgentRuntime({
      store,
      model,
      tools: new AgentToolRegistry(),
      idFactory: fixedIds("id"),
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });

    const result = runtime.prompt(sessionId, "start", { model: MODEL });
    await firstStarted.promise;
    await expect(runtime.steer(sessionId, "intended for a different turn", { model: MODEL }, 2))
      .rejects.toThrow("下一轮");
    await runtime.steer(sessionId, "adjust direction", { model: MODEL }, 1);
    releaseFirst.resolve();

    await expect(result).resolves.toMatchObject({ content: "steered", turn: 1 });
    await runtime.whenIdle(sessionId);
    expect(await runtime.isRunning(sessionId)).toBe(false);
    expect(requests).toHaveLength(2);
    expect(requests[1].messages.filter((message) => message.role === "user").map(textBlocks))
      .toEqual(["start", "adjust direction"]);
    const stepEvents = (await store.read(sessionId))
      .filter((event) => event.type === "step/started");
    expect(stepEvents.map((event) => event.payload.step)).toEqual([1, 2]);
  });

  it("rejects steering while idle or during the last available model step", async () => {
    const store = new InMemorySessionEventStore();
    const started = deferred();
    const release = deferred();
    const runtime = new AgentRuntime({
      store,
      maxStepsPerTurn: 1,
      model: {
        async *stream() {
          started.resolve();
          await release.promise;
          yield { type: "text-delta", text: "answer" };
          yield { type: "finish", reason: { kind: "stop" } };
        },
      },
      tools: new AgentToolRegistry(),
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });

    await expect(runtime.steer(sessionId, "idle", { model: MODEL })).rejects.toThrow("下一轮");
    const result = runtime.prompt(sessionId, "start", { model: MODEL });
    await started.promise;
    try {
      await expect(runtime.steer(sessionId, "too late", { model: MODEL })).rejects.toThrow("下一轮");
    } finally {
      release.resolve();
    }
    await expect(result).resolves.toMatchObject({ content: "answer", reason: { kind: "completed" } });
    await runtime.whenIdle(sessionId);
    expect(projectMessages(await store.read(sessionId)).filter((message) => message.role === "user").map(textBlocks))
      .toEqual(["start"]);
  });

  it("uses the steered model configuration on the next step", async () => {
    const store = new InMemorySessionEventStore();
    const toolStarted = deferred();
    const releaseTool = deferred();
    const requests: ModelRequest[] = [];
    const tools = new AgentToolRegistry();
    tools.register({
      name: "inspect", description: "inspect", parameters: {},
      async execute() {
        toolStarted.resolve();
        await releaseTool.promise;
        return { content: "inspected" };
      },
    });
    const runtime = new AgentRuntime({
      store,
      tools,
      model: {
        async *stream(request) {
          requests.push(request);
          if (requests.length === 1) {
            yield { type: "finish", reason: { kind: "tool-calls", calls: [{ id: "inspect-1", name: "inspect", arguments: "{}" }] } };
          } else {
            yield { type: "text-delta", text: "done" };
            yield { type: "finish", reason: { kind: "stop" } };
          }
        },
      },
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });
    const active = runtime.prompt(sessionId, "inspect", { model: MODEL });
    await toolStarted.promise;
    await runtime.steer(sessionId, "use the alternate model", {
      model: { ...MODEL, model: "alternate-model" },
    }, 1);
    releaseTool.resolve();
    await expect(active).resolves.toMatchObject({ content: "done" });

    expect(requests.map((request) => request.config.model)).toEqual(["test-model", "alternate-model"]);
  });

  it("ignores an old context provider cleanup after a new provider binds", async () => {
    const store = new InMemorySessionEventStore();
    const requests: ModelRequest[] = [];
    const runtime = new AgentRuntime({ store, tools: new AgentToolRegistry(), model: { async *stream(request) {
      requests.push(request);
      yield { type: "finish", reason: { kind: "stop" } };
    } } });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });
    await runtime.configureContextRefresh(sessionId, true, "old-provider");
    await runtime.configureContextRefresh(sessionId, true, "new-provider");
    await runtime.configureContextRefresh(sessionId, false, "old-provider");
    await runtime.configureContextRefresh(sessionId, false);
    runtime.subscribe(sessionId, (event) => {
      if (event.type !== "agent/pre-step") return;
      void runtime.provideStepContext(sessionId, event.payload.turn, event.payload.step, {
        requestId: event.payload.requestId, system: "new provider context",
      });
    });
    await runtime.prompt(sessionId, "hello", { model: MODEL });
    await runtime.whenIdle(sessionId);
    expect(requests.map((request) => request.system)).toEqual(["new provider context"]);
    await runtime.configureContextRefresh(sessionId, false, "new-provider");
    await runtime.prompt(sessionId, "continue", { model: MODEL, system: "standalone context" });
    await runtime.whenIdle(sessionId);
    expect(requests[1].system).toBe("standalone context");
  });

  it("refreshes and persists runtime context before every model step", async () => {
    const store = new InMemorySessionEventStore();
    const requests: ModelRequest[] = [];
    const runtime = new AgentRuntime({
      store,
      tools: new AgentToolRegistry(),
      model: {
        async *stream(request) {
          requests.push(request);
          yield { type: "text-delta", text: "done" };
          yield { type: "finish", reason: { kind: "stop" } };
        },
      },
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });
    await runtime.configureContextRefresh(sessionId, true);
    runtime.subscribe(sessionId, (event) => {
      if (event.type !== "agent/pre-step") return;
      void runtime.provideStepContext(sessionId, event.payload.turn, event.payload.step, {
        requestId: event.payload.requestId,
        system: `step context ${event.payload.step}`,
      });
    });

    await runtime.prompt(sessionId, "hello", { model: MODEL });
    await runtime.whenIdle(sessionId);

    expect(requests.map((request) => request.system)).toEqual(["step context 1"]);
    expect((await store.read(sessionId)).filter((event) => event.type === "session/context"))
      .toMatchObject([{ payload: { turn: 1, step: 1, system: "step context 1" } }]);
    const resumed = new AgentRuntime({ store, model: scriptedModel([]), tools: new AgentToolRegistry() });
    expect(await resumed.isRunning(sessionId)).toBe(false);
  });

  it("does not send Host-owned runtime snapshots back to the UI context builder", async () => {
    const store = new InMemorySessionEventStore();
    const tools = new AgentToolRegistry();
    tools.register({ name: "inspect", description: "inspect", parameters: {}, execute: async () => ({ content: "tool data" }) });
    const requests: ModelRequest[] = [];
    const runtime = new AgentRuntime({
      store,
      tools,
      promptProviders: (() => {
        const providers = new AgentPromptProviders();
        providers.register({ name: "runtime", order: 1, sectionIds: ["workspace"], resolve: async () => [
          { id: "workspace", text: "workspace facts", placement: "runtime" },
        ] });
        return providers;
      })(),
      model: { async *stream(request) {
        requests.push(request);
        yield { type: "finish", reason: request.step === 1
          ? { kind: "tool-calls", calls: [{ id: "inspect-1", name: "inspect", arguments: "{}" }] }
          : { kind: "stop" } };
      } },
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace", contextRefresh: true });
    const contextInputs: AgentMessage[][] = [];
    runtime.subscribe(sessionId, (event) => {
      if (event.type !== "agent/pre-step") return;
      contextInputs.push(event.payload.messages);
      void runtime.provideStepContext(sessionId, event.payload.turn, event.payload.step, {
        requestId: event.payload.requestId,
        sections: [{ id: "base", text: "base" }],
      });
    });
    await runtime.prompt(sessionId, "inspect this", { model: MODEL });
    await runtime.whenIdle(sessionId);

    expect(contextInputs).toHaveLength(2);
    expect(contextInputs[1].some((message) => message.source?.kind === "runtime-context")).toBe(false);
    expect(contextInputs[1].filter((message) => message.role === "user").map(textBlocks)).toEqual(["inspect this"]);
    expect(requests[1].messages.some((message) => message.source?.kind === "runtime-context")).toBe(true);
  });

  it("assembles each step from claimed input and the selected model including steering", async () => {
    const store = new InMemorySessionEventStore();
    const toolStarted = deferred();
    const releaseTool = deferred();
    const tools = new AgentToolRegistry();
    tools.register({ name: "inspect", description: "inspect", parameters: {}, execute: async () => {
      toolStarted.resolve();
      await releaseTool.promise;
      return { content: "tool data" };
    } });
    const requests: ModelRequest[] = [];
    const runtime = new AgentRuntime({ store, tools, model: { async *stream(request) {
      requests.push(request);
      yield { type: "finish", reason: request.step === 1
        ? { kind: "tool-calls", calls: [{ id: "inspect-1", name: "inspect", arguments: "{}" }] }
        : { kind: "stop" } };
    } } });
    const sessionId = await runtime.createSession({ cwd: "/workspace", contextRefresh: true });
    const contexts: Array<AgentEventOf<"agent/pre-step">> = [];
    runtime.subscribe(sessionId, (event) => {
      if (event.type !== "agent/pre-step") return;
      contexts.push(event);
      void runtime.provideStepContext(sessionId, event.payload.turn, event.payload.step, {
        requestId: event.payload.requestId,
        system: `${event.payload.config.model}:${event.payload.messages.filter((message) => message.role === "user").map(textBlocks).join("/")}`,
      });
    });
    const result = runtime.prompt(sessionId, "original", { model: MODEL });
    await toolStarted.promise;
    await runtime.steer(sessionId, "new direction", { model: { ...MODEL, model: "alternate" } }, 1);
    releaseTool.resolve();
    await result;
    expect(requests.map((request) => request.system)).toEqual(["test-model:original", "alternate:original/new direction"]);
    expect(contexts[1].payload.messages.some((message) => message.role === "tool" && textBlocks(message) === "tool data")).toBe(true);
    expect(contexts.every((event) => event.seq === 0 && event.durable === false)).toBe(true);
    expect((await store.read(sessionId)).some((event) => event.type === "agent/pre-step")).toBe(false);
    const resumed = new AgentRuntime({ store, tools, model: scriptedModel([[{ type: "finish", reason: { kind: "stop" } }]]) });
    await expect(resumed.prompt(sessionId, "after restart", { model: MODEL })).resolves.toMatchObject({ reason: { kind: "completed" } });
  });

  it("rejects replacement tool definitions until the following step", async () => {
    const store = new InMemorySessionEventStore();
    const tools = new AgentToolRegistry();
    const original = vi.fn(async () => ({ content: "original" }));
    const replacement = vi.fn(async () => ({ content: "replacement" }));
    const remove = tools.register({ name: "inspect", description: "original", parameters: {}, execute: original });
    const requests: ModelRequest[] = [];
    const runtime = new AgentRuntime({ store, tools, model: { async *stream(request) {
      requests.push(request);
      if (request.step === 1) {
        remove();
        tools.register({ name: "inspect", description: "replacement", parameters: {}, execute: replacement });
      }
      yield { type: "finish", reason: request.step < 3
        ? { kind: "tool-calls", calls: [{ id: `call-${request.step}`, name: "inspect", arguments: "{}" }] }
        : { kind: "stop" } };
    } } });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });
    await runtime.prompt(sessionId, "inspect", { model: MODEL });
    expect(original).not.toHaveBeenCalled();
    expect(replacement).toHaveBeenCalledTimes(1);
    expect(requests.slice(0, 2).map((request) => request.tools[0].description)).toEqual(["original", "replacement"]);
    expect((await store.read(sessionId)).filter((event) => event.type === "tool/result").map((event) => textBlocks(event.payload.message)))
      .toEqual(["Unknown tool: inspect", "replacement"]);
  });

  it("does not commit a completed response when cancelled after the final stream frame", async () => {
    const store = new InMemorySessionEventStore();
    let cancel: Promise<void> | undefined;
    let sessionId = "";
    const runtime = new AgentRuntime({ store, tools: new AgentToolRegistry(), model: { async *stream() {
      yield { type: "text-delta", text: "partial" };
      yield { type: "finish", reason: { kind: "stop" } };
      cancel = runtime.cancel(sessionId);
      await cancel;
    } } });
    sessionId = await runtime.createSession({ cwd: "/workspace" });
    await expect(runtime.prompt(sessionId, "cancel on finish", { model: MODEL })).resolves.toMatchObject({ reason: { kind: "aborted" } });
    await cancel;
    expect((await store.read(sessionId)).filter((event) => event.type === "assistant/message"))
      .toMatchObject([{ payload: { interrupted: true, message: { content: [{ type: "text", text: "partial" }] } } }]);
    expect((await store.read(sessionId)).filter((event) => event.type === "assistant/attempt")).toHaveLength(0);
    expect(projectMessages(await store.read(sessionId)).some((message) => textBlocks(message).includes("partial"))).toBe(true);
  });

  it("cancels pending context immediately and rejects late context without admitting input", async () => {
    const store = new InMemorySessionEventStore();
    const requested = deferred<AgentEventOf<"agent/pre-step">>();
    const runtime = new AgentRuntime({ store, tools: new AgentToolRegistry(), model: scriptedModel([]) });
    const sessionId = await runtime.createSession({ cwd: "/workspace", contextRefresh: true });
    runtime.subscribe(sessionId, (event) => {
      if (event.type === "agent/pre-step") requested.resolve(event);
    });
    const result = runtime.prompt(sessionId, "cancel", { model: MODEL });
    const event = await requested.promise;
    await expect(runtime.provideStepContext(sessionId, 1, 1, { requestId: "stale", system: "wrong" })).rejects.toThrow("No matching");
    await runtime.cancel(sessionId);
    await expect(result).resolves.toMatchObject({ reason: { kind: "aborted" } });
    await expect(runtime.provideStepContext(sessionId, 1, 1, { requestId: event.payload.requestId, system: "late" })).rejects.toThrow("No matching");
    const events = await store.read(sessionId);
    expect(events.some((item) => item.type === "session/context" || item.type === "user/message")).toBe(false);
  });

  it("keeps failed settled attempts out of model history after cold recovery", async () => {
    const store = new InMemorySessionEventStore();
    const first = new AgentRuntime({ store, tools: new AgentToolRegistry(), model: scriptedModel([]) });
    const sessionId = await first.createSession({ cwd: "/workspace" });
    await store.append(sessionId, { type: "turn/started", payload: { turn: 1 } });
    await store.append(sessionId, { type: "step/started", payload: { turn: 1, step: 1 } });
    await store.append(sessionId, { type: "assistant/attempt", payload: {
      turn: 1, step: 1, attemptId: "failed", stream: [{ type: "text-delta", text: "failed fragment" }],
    } });
    const requests: ModelRequest[] = [];
    const resumed = new AgentRuntime({ store, tools: new AgentToolRegistry(), model: { async *stream(request) {
      requests.push(request);
      yield { type: "finish", reason: { kind: "stop" } };
    } } });
    await resumed.prompt(sessionId, "continue", { model: MODEL });
    const events = await store.read(sessionId);
    expect(events.filter((event) => event.type === "assistant/attempt")).toHaveLength(1);
    expect(projectMessages(events).some((message) => textBlocks(message).includes("failed fragment"))).toBe(false);
    expect(requests[0].messages.some((message) => textBlocks(message).includes("failed fragment"))).toBe(false);
  });

  it("preserves queued inputs when steering closes and sends late composer input next", async () => {
    const store = new InMemorySessionEventStore();
    const started = deferred();
    const release = deferred();
    const runtime = new AgentRuntime({
      store,
      maxStepsPerTurn: 1,
      model: {
        async *stream(request) {
          if (request.turn === 1) {
            started.resolve();
            await release.promise;
          }
          yield { type: "text-delta", text: "answer" };
          yield { type: "finish", reason: { kind: "stop" } };
        },
      },
      tools: new AgentToolRegistry(),
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });
    const result = runtime.prompt(sessionId, "start", { model: MODEL });
    await started.promise;
    try {
      await expect(runtime.submitComposerInput(sessionId, "queued", "next", { model: MODEL })).resolves.toBe("followup");
      await expect(runtime.updateComposerQueue(sessionId, "queued", { kind: "steer", expectedTurn: 1 })).resolves.toBe(false);
      await expect(runtime.submitComposerInput(sessionId, "late-steer", "late", { model: MODEL }, 1)).resolves.toBe("followup");
    } finally {
      release.resolve();
    }
    await result;
    await runtime.whenIdle(sessionId);
    const messages = (await store.read(sessionId)).filter((event) => event.type === "user/message");
    expect(messages.map(({ payload }) => [payload.turn, textBlocks(payload.message)])).toEqual([[1, "start"], [2, "next"], [3, "late"]]);
  });

  it("does not carry steering from a stopped turn into the next question", async () => {
    const store = new InMemorySessionEventStore();
    const started = deferred();
    const runtime = new AgentRuntime({
      store,
      model: {
        async *stream(request) {
          if (request.turn === 1) {
            const abort = new Promise<void>((resolve) => request.signal?.addEventListener("abort", () => resolve(), { once: true }));
            started.resolve();
            await abort;
            return;
          }
          yield { type: "text-delta", text: "new answer" };
          yield { type: "finish", reason: { kind: "stop" } };
        },
      },
      tools: new AgentToolRegistry(),
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });
    const first = runtime.prompt(sessionId, "start", { model: MODEL });
    await started.promise;
    const steerId = await runtime.steer(sessionId, "only in first turn", { model: MODEL });
    await runtime.cancel(sessionId, { keepInbox: true });
    await expect(first).resolves.toMatchObject({ turn: 1, reason: { kind: "aborted" } });
    await runtime.whenIdle(sessionId);
    await expect(runtime.removePending(sessionId, steerId)).resolves.toBe(false);
    await expect(runtime.followup(sessionId, "next question", { model: MODEL }))
      .resolves.toMatchObject({ turn: 2, content: "new answer" });
    expect(projectMessages(await store.read(sessionId)).filter((message) => message.role === "user").map(textBlocks))
      .toEqual(["start", "next question"]);
  });

  it("warns after two identical tool results, blocks the third dispatch, and requests a tool-free summary", async () => {
    const store = new InMemorySessionEventStore();
    const requests: ModelRequest[] = [];
    let executionCount = 0;
    const tools = new AgentToolRegistry();
    tools.register({
      name: "read_file",
      description: "Read a file",
      parameters: { type: "object" },
      async execute() {
        executionCount += 1;
        return { content: "unchanged contents" };
      },
    });
    const model: ModelProvider = {
      async *stream(request) {
        requests.push(request);
        if (request.step <= 3) {
          yield { type: "finish", reason: { kind: "tool-calls", calls: [{
            id: `read-${request.step}`, name: "read_file", arguments: '{"path":"a.md"}',
          }] } };
          return;
        }
        yield { type: "text-delta", text: "The file is unchanged." };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };
    const runtime = new AgentRuntime({ store, model, tools });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });

    await expect(runtime.prompt(sessionId, "read the file", { model: MODEL }))
      .resolves.toMatchObject({ content: "The file is unchanged.", reason: { kind: "completed" } });
    await runtime.whenIdle(sessionId);

    expect(executionCount).toBe(2);
    expect(requests).toHaveLength(4);
    expect(requests[2].system).toContain("连续两批相同的工具调用返回相同结果");
    expect(requests[3].tools).toEqual([]);
    const events = await store.read(sessionId);
    expect(events.filter((event) => event.type === "tool/result").map((event) => event.type === "tool/result" ? event.payload.recovery : undefined))
      .toEqual([undefined, undefined, "policy-stopped"]);
    expect(events.find((event) => event.type === "tool/result" && event.payload.recovery === "policy-stopped"))
      .toMatchObject({ payload: { isError: true } });
  });

  it("turns repeated web-tool budget blocks into one completed user-facing result", async () => {
    const store = new InMemorySessionEventStore();
    const requests: ModelRequest[] = [];
    let executions = 0;
    const tools = new AgentToolRegistry();
    tools.register({
      name: "web_search",
      description: "Search the web",
      parameters: { type: "object" },
      executionMode: "parallel",
      async execute() {
        executions += 1;
        return { content: `source ${executions}` };
      },
    });
    const runtime = new AgentRuntime({
      store,
      tools,
      model: {
        async *stream(request) {
          requests.push(request);
          if (request.step <= 9) {
            yield { type: "finish", reason: { kind: "tool-calls", calls: [{
              id: `search-${request.step}`,
              name: "web_search",
              arguments: JSON.stringify({ query: `topic ${request.step}` }),
            }] } };
            return;
          }
          yield { type: "finish", reason: { kind: "tool-calls", calls: [{
            id: "search-final-retry",
            name: "web_search",
            arguments: JSON.stringify({ query: "final retry" }),
          }] } };
        },
      },
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });

    await expect(runtime.prompt(sessionId, "research this", { model: MODEL })).resolves.toMatchObject({
      reason: { kind: "completed" },
      content: expect.stringContaining("本轮搜索已停止"),
    });
    await runtime.whenIdle(sessionId);

    expect(executions).toBe(8);
    expect(requests).toHaveLength(10);
    expect(requests.slice(9).every((request) => request.tools.length === 0)).toBe(true);
    const events = await store.read(sessionId);
    expect(events.filter((event) => event.type === "tool/result" && event.payload.recovery === "policy-stopped"))
      .toHaveLength(2);
    expect(events.filter((event) => event.type === "assistant/message")).toHaveLength(11);
  });

  it("finishes when the model keeps requesting a blocked tool", async () => {
    const store = new InMemorySessionEventStore();
    const requests: ModelRequest[] = [];
    let executions = 0;
    const tools = new AgentToolRegistry();
    tools.register({
      name: "read_file",
      description: "Read a file",
      parameters: { type: "object" },
      async execute() {
        executions += 1;
        return { content: "same contents" };
      },
    });
    const runtime = new AgentRuntime({
      store,
      tools,
      model: {
        async *stream(request) {
          requests.push(request);
          yield { type: "finish", reason: { kind: "tool-calls", calls: [{
            id: `read-${request.step}`,
            name: "read_file",
            arguments: '{"path":"a.md"}',
          }] } };
        },
      },
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });

    await expect(runtime.prompt(sessionId, "keep reading", { model: MODEL })).resolves.toMatchObject({
      reason: { kind: "completed" },
      content: expect.stringContaining("重复调用已停止"),
    });
    await runtime.whenIdle(sessionId);

    expect(executions).toBe(2);
    expect(requests).toHaveLength(4);
    const events = await store.read(sessionId);
    expect(events.filter((event) => event.type === "tool/call")).toHaveLength(2);
    expect(events.filter((event) => event.type === "tool/result" && event.payload.recovery === "policy-stopped"))
      .toHaveLength(2);
    expect(events.find((event) => event.type === "turn/completed"))
      .toMatchObject({ payload: { reason: { kind: "completed" } } });
  });

  it("continues when repeated arguments make measurable progress", async () => {
    const store = new InMemorySessionEventStore();
    let executionCount = 0;
    const tools = new AgentToolRegistry();
    tools.register({
      name: "poll_progress",
      description: "Poll progress",
      parameters: { type: "object" },
      async execute() {
        executionCount += 1;
        return { content: `progress ${executionCount}` };
      },
    });
    const runtime = new AgentRuntime({
      store,
      tools,
      model: scriptedModel([
        [{ type: "finish", reason: { kind: "tool-calls", calls: [{ id: "p1", name: "poll_progress", arguments: "{}" }] } }],
        [{ type: "finish", reason: { kind: "tool-calls", calls: [{ id: "p2", name: "poll_progress", arguments: "{}" }] } }],
        [{ type: "finish", reason: { kind: "tool-calls", calls: [{ id: "p3", name: "poll_progress", arguments: "{}" }] } }],
        [{ type: "text-delta", text: "complete" }, { type: "finish", reason: { kind: "stop" } }],
      ]),
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });

    await expect(runtime.prompt(sessionId, "poll until complete", { model: MODEL }))
      .resolves.toMatchObject({ content: "complete", reason: { kind: "completed" } });
    await runtime.whenIdle(sessionId);
    expect(executionCount).toBe(3);
    expect((await store.read(sessionId)).some((event) => event.type === "tool/result" && event.payload.recovery === "not-dispatched"))
      .toBe(false);
  });

  it("does not admit a steering claim from an interrupted Host after restart", async () => {
    const store = new InMemorySessionEventStore();
    const tools = new AgentToolRegistry();
    const previous = new AgentRuntime({ store, model: scriptedModel([]), tools });
    const sessionId = await previous.createSession({ cwd: "/workspace" });
    await store.append(sessionId, { type: "turn/started", payload: { turn: 1 } });
    const inbox = await AgentInbox.load(sessionId, store);
    await inbox.append("next-step", { id: "steer-id", content: "only turn 1", config: MODEL, steerTurn: 1 });
    await inbox.claim("next-step");
    const runtime = new AgentRuntime({
      store, tools,
      model: scriptedModel([[{ type: "text-delta", text: "answer" }, { type: "finish", reason: { kind: "stop" } }]]),
    });

    await expect(runtime.prompt(sessionId, "new question", { model: MODEL }))
      .resolves.toMatchObject({ content: "answer", turn: 2 });
    expect(projectMessages(await store.read(sessionId)).filter((message) => message.role === "user").map(textBlocks))
      .toEqual(["new question"]);
  });

  it("keeps inject pending while idle and claims it when a later wake starts", async () => {
    const store = new InMemorySessionEventStore();
    const runtime = new AgentRuntime({
      store,
      model: scriptedModel([[
        { type: "text-delta", text: "done" },
        { type: "finish", reason: { kind: "stop" } },
      ]]),
      tools: new AgentToolRegistry(),
      idFactory: fixedIds("id"),
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });

    await runtime.inject(sessionId, "background context", { model: MODEL });
    expect(await runtime.isRunning(sessionId)).toBe(false);
    expect((await store.read(sessionId)).some((event) => event.type === "turn/started")).toBe(false);

    const result = await runtime.prompt(sessionId, "wake", { model: MODEL });
    expect(result.content).toBe("done");
    expect(projectMessages(await store.read(sessionId))
      .filter((message) => message.role === "user")
      .map(textBlocks)).toEqual(["background context", "wake"]);
  });

  it("runs parallel-safe tools together and treats exclusive tools as barriers", async () => {
    const store = new InMemorySessionEventStore();
    const safeOneStarted = deferred();
    const safeTwoStarted = deferred();
    const releaseSafeOne = deferred();
    const exclusiveStarted = deferred();
    const tools = new AgentToolRegistry();
    tools.register({
      name: "safe_one",
      description: "first safe tool",
      parameters: { type: "object" },
      isConcurrencySafe: () => true,
      async execute() {
        safeOneStarted.resolve();
        await releaseSafeOne.promise;
        return { content: "safe one" };
      },
    });
    tools.register({
      name: "safe_two",
      description: "second safe tool",
      parameters: { type: "object" },
      isConcurrencySafe: () => true,
      async execute() {
        safeTwoStarted.resolve();
        return { content: "safe two" };
      },
    });
    tools.register({
      name: "exclusive",
      description: "write tool",
      parameters: { type: "object" },
      async execute() {
        exclusiveStarted.resolve();
        return { content: "exclusive ran" };
      },
    });
    let modelCall = 0;
    const runtime = new AgentRuntime({
      store,
      model: {
        async *stream() {
          modelCall += 1;
          if (modelCall === 1) {
            yield {
              type: "finish",
              reason: {
                kind: "tool-calls",
                calls: [
                  { id: "safe-1", name: "safe_one", arguments: "{}" },
                  { id: "safe-2", name: "safe_two", arguments: "{}" },
                  { id: "write-1", name: "exclusive", arguments: "{}" },
                ],
              },
            };
            return;
          }
          yield { type: "text-delta", text: "tools complete" };
          yield { type: "finish", reason: { kind: "stop" } };
        },
      },
      tools,
      idFactory: fixedIds("id"),
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });

    const result = runtime.prompt(sessionId, "run tools", { model: MODEL });
    await Promise.all([safeOneStarted.promise, safeTwoStarted.promise]);
    let exclusiveWasStarted = false;
    void exclusiveStarted.promise.then(() => {
      exclusiveWasStarted = true;
    });
    await Promise.resolve();
    expect(exclusiveWasStarted).toBe(false);

    releaseSafeOne.resolve();
    await exclusiveStarted.promise;
    await expect(result).resolves.toMatchObject({ content: "tools complete" });
    expect((await store.read(sessionId))
      .filter((event) => event.type === "tool/result")
      .map((event) => event.payload.name)).toEqual([
        "safe_one",
        "safe_two",
        "exclusive",
      ]);
  });

  it("waits for an exclusive tool before dispatching later parallel tools", async () => {
    const store = new InMemorySessionEventStore();
    const exclusiveStarted = deferred();
    const releaseExclusive = deferred();
    const parallelStarted = deferred();
    const tools = new AgentToolRegistry();
    tools.register({
      name: "exclusive_write",
      description: "exclusive write",
      parameters: {},
      async execute() {
        exclusiveStarted.resolve();
        await releaseExclusive.promise;
        return { content: "write complete" };
      },
    });
    tools.register({
      name: "parallel_read",
      description: "parallel read",
      parameters: {},
      executionMode: "parallel",
      async execute() {
        parallelStarted.resolve();
        return { content: "read complete" };
      },
    });
    let modelCall = 0;
    const runtime = new AgentRuntime({
      store,
      tools,
      model: {
        async *stream() {
          modelCall += 1;
          if (modelCall === 1) {
            yield {
              type: "finish",
              reason: {
                kind: "tool-calls",
                calls: [
                  { id: "write", name: "exclusive_write", arguments: "{}" },
                  { id: "read", name: "parallel_read", arguments: "{}" },
                ],
              },
            };
            return;
          }
          yield { type: "text-delta", text: "done" };
          yield { type: "finish", reason: { kind: "stop" } };
        },
      },
      idFactory: fixedIds("barrier"),
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });

    const active = runtime.prompt(sessionId, "write then read", { model: MODEL });
    await exclusiveStarted.promise;
    let parallelWasStarted = false;
    void parallelStarted.promise.then(() => {
      parallelWasStarted = true;
    });
    await Promise.resolve();
    expect(parallelWasStarted).toBe(false);

    releaseExclusive.resolve();
    await expect(active).resolves.toMatchObject({ content: "done" });
    await parallelStarted.promise;
    expect((await store.read(sessionId))
      .filter((event) => event.type === "tool/result")
      .map((event) => event.payload.name)).toEqual(["exclusive_write", "parallel_read"]);
  });

  it("cancels the active step and clears queued follow-ups", async () => {
    const store = new InMemorySessionEventStore();
    const chunkReceived = deferred();
    const model: ModelProvider = {
      async *stream(request) {
        yield { type: "text-delta", text: "partial" };
        await new Promise<void>((_resolve, reject) => {
          request.signal.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          }, { once: true });
        });
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };
    const runtime = new AgentRuntime({
      store,
      model,
      tools: new AgentToolRegistry(),
      idFactory: fixedIds("id"),
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });
    runtime.subscribe(sessionId, (event) => {
      if (event.type === "assistant/chunk") chunkReceived.resolve();
    });
    const active = runtime.prompt(sessionId, "long task", { model: MODEL });
    await chunkReceived.promise;
    const queued = runtime.prompt(sessionId, "later", {
      model: MODEL,
      run: { runId: "queued-run", source: "scheduled" },
    });

    await runtime.cancel(sessionId, { reason: "stop requested" });

    await expect(active).resolves.toMatchObject({
      reason: { kind: "aborted", message: "stop requested" },
    });
    await expect(queued).rejects.toMatchObject({ name: "AbortError" });
    await runtime.whenIdle(sessionId);
    expect((await store.read(sessionId)).filter((event) => event.type === "turn/started"))
      .toHaveLength(1);
    expect((await store.read(sessionId)).find((event) => event.type === "run/settled" && event.payload.runId === "queued-run"))
      .toMatchObject({ payload: { runId: "queued-run", status: "cancelled" } });
    const events = await store.read(sessionId);
    const interruptedMessage = events.find((event) => event.type === "assistant/message");
    expect(interruptedMessage).toMatchObject({
      type: "assistant/message",
      payload: { interrupted: true, message: { content: [{ type: "text", text: "partial" }] } },
    });
    expect(events.some((event) => event.type === "assistant/attempt")).toBe(false);
    expect(projectMessages(events).some((message) => textBlocks(message).includes("partial"))).toBe(true);
  });

  it("keeps an empty cancelled model response as an attempt", async () => {
    const store = new InMemorySessionEventStore();
    const entered = deferred();
    const runtime = new AgentRuntime({
      store,
      tools: new AgentToolRegistry(),
      model: { async *stream(request) {
        entered.resolve();
        await new Promise<void>((_resolve, reject) => {
          request.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
      } },
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });
    const active = runtime.prompt(sessionId, "cancel before output", { model: MODEL });
    await entered.promise;
    await runtime.cancel(sessionId);
    await expect(active).resolves.toMatchObject({ reason: { kind: "aborted" } });
    const events = await store.read(sessionId);
    expect(events.filter((event) => event.type === "assistant/attempt"))
      .toMatchObject([{ payload: { interrupted: true, stream: [] } }]);
    expect(events.filter((event) => event.type === "assistant/message")).toHaveLength(0);
  });

  it("preserves completed, unresolved, and unstarted calls in the same cancelled turn", async () => {
    const store = new InMemorySessionEventStore();
    const pendingStarted = deferred();
    const tools = new AgentToolRegistry();
    const invoked: string[] = [];
    tools.register({
      name: "parallel_tool", description: "test parallel tool", parameters: {}, executionMode: "parallel",
      async execute({ call, signal }) {
        invoked.push(call.id);
        if (call.id === "done") return { content: "confirmed output" };
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new DOMException("no receipt", "AbortError")), { once: true });
          pendingStarted.resolve();
        });
        return { content: "not reached" };
      },
    });
    tools.register({
      name: "later_tool", description: "test exclusive tool", parameters: {},
      async execute({ call }) {
        invoked.push(call.id);
        return { content: "must not run" };
      },
    });
    const runtime = new AgentRuntime({
      store,
      tools,
      maxParallelToolCalls: 2,
      model: scriptedModel([[
        { type: "finish", reason: { kind: "tool-calls", calls: [
          { id: "done", name: "parallel_tool", arguments: "{}" },
          { id: "pending", name: "parallel_tool", arguments: "{}" },
          { id: "later", name: "later_tool", arguments: "{}" },
        ] } },
      ]]),
      idFactory: fixedIds("cancel"),
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });
    const active = runtime.prompt(sessionId, "run tools", {
      model: MODEL, run: { runId: "cancel-run", source: "chat" },
    });
    await pendingStarted.promise;
    await runtime.cancel(sessionId, { reason: "stop requested" });
    await expect(active).resolves.toMatchObject({
      reason: { kind: "aborted", message: "stop requested" },
    });

    const events = await store.read(sessionId);
    const results = events.filter((event) => event.type === "tool/result");
    expect(invoked).toEqual(["done", "pending"]);
    expect(results.map(({ payload }) => [payload.callId, payload.recovery])).toEqual([
      ["done", undefined], ["pending", "unknown-outcome"], ["later", "not-dispatched"],
    ]);
    expect(textBlocks(results[0].payload.message)).toBe("confirmed output");
    expect(events.find((event) => event.type === "run/settled")).toMatchObject({
      payload: { runId: "cancel-run", status: "outcome_unknown", reason: { kind: "aborted" } },
    });
  });

  it("rolls parallel-safe tools into free slots and commits results in model order", async () => {
    const store = new InMemorySessionEventStore();
    const tools = new AgentToolRegistry();
    const started: string[] = [];
    const finished: string[] = [];
    const releaseSlow = deferred();
    tools.register({
      name: "fast_read",
      description: "fast read",
      parameters: {},
      executionMode: "parallel",
      async execute({ call }) {
        started.push(call.id);
        await Promise.resolve();
        finished.push(call.id);
        return { content: `fast:${call.id}` };
      },
    });
    tools.register({
      name: "slow_read",
      description: "slow read",
      parameters: {},
      executionMode: "parallel",
      async execute({ call }) {
        started.push(call.id);
        await releaseSlow.promise;
        finished.push(call.id);
        return { content: `slow:${call.id}` };
      },
    });
    const runtime = new AgentRuntime({
      store,
      tools,
      maxParallelToolCalls: 2,
      model: scriptedModel([[
        { type: "finish", reason: { kind: "tool-calls", calls: [
          { id: "slow-1", name: "slow_read", arguments: "{}" },
          { id: "fast-1", name: "fast_read", arguments: "{}" },
        ] } },
      ]]),
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });
    const active = runtime.prompt(sessionId, "run reads", { model: MODEL });
    await vi.waitFor(() => expect(started).toEqual(["slow-1", "fast-1"]));
    expect(finished).toEqual(["fast-1"]);
    releaseSlow.resolve();
    await runtime.whenIdle(sessionId);

    const events = await store.read(sessionId);
    expect(events.filter((event) => event.type === "tool/result").map((event) =>
      event.type === "tool/result" ? textBlocks(event.payload.message) : ""
    )).toEqual(["slow:slow-1", "fast:fast-1"]);
    await expect(active).resolves.toMatchObject({
      reason: {
        code: expect.anything(),
        message: expect.anything(),
        kind: expect.any(String),
      },
    });
  });

  it("persists client skill evidence on the authoritative tool result", async () => {
    const store = new InMemorySessionEventStore();
    const tools = new AgentToolRegistry();
    tools.register({
      name: "use_skill",
      description: "load skill",
      parameters: {},
      async execute() {
        return {
          content: "skill body",
          skillUsage: {
            skillId: "report",
            state: "loaded-by-model",
            version: "v1",
            contentHash: "hash-1",
          },
        };
      },
    });
    const runtime = new AgentRuntime({
      store,
      tools,
      model: scriptedModel([[{
        type: "finish",
        reason: { kind: "tool-calls", calls: [{ id: "skill-1", name: "use_skill", arguments: "{}" }] },
      }]]),
      idFactory: fixedIds("skill"),
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });
    await runtime.prompt(sessionId, "load report", { model: MODEL, run: { runId: "skill-run", source: "chat" } });

    const result = (await store.read(sessionId)).find(
      (event): event is Extract<AgentEvent, { type: "tool/result" }> => event.type === "tool/result",
    );
    expect(result?.payload.skillUsage).toEqual({
      skillId: "report",
      state: "loaded-by-model",
      version: "v1",
      contentHash: "hash-1",
    });
  });

  it("does not dispatch a tool cancelled while its execution mode is being checked", async () => {
    const store = new InMemorySessionEventStore();
    const classifying = deferred();
    const release = deferred();
    const tools = new AgentToolRegistry();
    let invocations = 0;
    tools.register({
      name: "write_file", description: "test write", parameters: {},
      async isConcurrencySafe() {
        classifying.resolve();
        await release.promise;
        return false;
      },
      async execute() {
        invocations += 1;
        return { content: "written" };
      },
    });
    const runtime = new AgentRuntime({
      store, tools, model: scriptedModel([[{
        type: "finish", reason: { kind: "tool-calls", calls: [{ id: "write-1", name: "write_file", arguments: "{}" }] },
      }]]),
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });
    const active = runtime.prompt(sessionId, "write", { model: MODEL, run: { runId: "before-dispatch", source: "chat" } });
    await classifying.promise;
    await runtime.cancel(sessionId);
    release.resolve();
    await expect(active).resolves.toMatchObject({ reason: { kind: "aborted" } });

    const events = await store.read(sessionId);
    expect(invocations).toBe(0);
    expect(events.filter((event) => event.type === "tool/call")).toHaveLength(0);
    expect(events.filter((event) => event.type === "tool/result")).toMatchObject([
      { payload: { callId: "write-1", recovery: "not-dispatched" } },
    ]);
    expect(events.find((event) => event.type === "run/settled")).toMatchObject({ payload: { status: "cancelled" } });
  });

  it("records an execution boundary cancellation receipt as not dispatched", async () => {
    const store = new InMemorySessionEventStore();
    const tools = new AgentToolRegistry();
    const executing = deferred();
    tools.register({
      name: "write_file", description: "test write", parameters: {},
      async execute({ signal }) {
        executing.resolve();
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new ToolNotDispatchedError()), { once: true });
        });
        return { content: "unexpected dispatch" };
      },
    });
    const runtime = new AgentRuntime({
      store, tools, model: scriptedModel([[{
        type: "finish", reason: { kind: "tool-calls", calls: [{ id: "write-1", name: "write_file", arguments: "{}" }] },
      }]]),
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });
    const active = runtime.prompt(sessionId, "write", { model: MODEL, run: { runId: "receipt-run", source: "chat" } });
    await executing.promise;
    await runtime.cancel(sessionId, { reason: "stop" });
    await expect(active).resolves.toMatchObject({ reason: { kind: "aborted" } });

    const events = await store.read(sessionId);
    expect(events.find((event) => event.type === "tool/result")).toMatchObject({
      payload: { callId: "write-1", recovery: "not-dispatched" },
    });
    expect(events.find((event) => event.type === "run/settled")).toMatchObject({
      payload: { status: "cancelled" },
    });
  });

  it("does not dispatch later tool calls after an unknown outcome", async () => {
    const store = new InMemorySessionEventStore();
    const tools = new AgentToolRegistry();
    const invoked: string[] = [];
    tools.register({
      name: "remote_write", description: "remote write", parameters: {},
      async execute() {
        invoked.push("remote_write");
        throw new ToolOutcomeUnknownError("remote receipt lost");
      },
    });
    tools.register({
      name: "later_write", description: "later write", parameters: {},
      async execute() { invoked.push("later_write"); return { content: "must not dispatch" }; },
    });
    const runtime = new AgentRuntime({
      store, tools, model: scriptedModel([[{
        type: "finish", reason: { kind: "tool-calls", calls: [
          { id: "remote-1", name: "remote_write", arguments: "{}" },
          { id: "later-1", name: "later_write", arguments: "{}" },
        ] },
      }]]),
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });
    await runtime.prompt(sessionId, "update remote state", { model: MODEL, run: { runId: "unknown-run", source: "chat" } });

    const events = await store.read(sessionId);
    expect(invoked).toEqual(["remote_write"]);
    expect(events.filter((event) => event.type === "tool/result").map((event) => [event.payload.callId, event.payload.recovery])).toEqual([
      ["remote-1", "unknown-outcome"],
      ["later-1", "not-dispatched"],
    ]);
    expect(events.find((event) => event.type === "run/settled")).toMatchObject({
      payload: { runId: "unknown-run", status: "outcome_unknown" },
    });
  });

  it("restores claimed prompts to the front after a model failure", async () => {
    const store = new InMemorySessionEventStore();
    const runtime = new AgentRuntime({
      store,
      model: {
        async *stream() {
          throw new Error("provider unavailable");
        },
      },
      tools: new AgentToolRegistry(),
      idFactory: fixedIds("id"),
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });
    const first = runtime.prompt(sessionId, "first", { model: MODEL });
    const second = runtime.prompt(sessionId, "second", { model: MODEL });

    await expect(first).resolves.toMatchObject({
      promptIds: [expect.any(String)],
      reason: { kind: "failed", code: "RUNTIME_ERROR", message: "provider unavailable" },
    });
    await expect(second).resolves.toMatchObject({
      promptIds: [expect.any(String)],
      reason: { kind: "failed", code: "RUNTIME_ERROR", message: "provider unavailable" },
    });
    await runtime.whenIdle(sessionId);

    expect((await store.read(sessionId)).filter((event) => event.type === "assistant/attempt")).toHaveLength(2);

    const runtimeRetry = new AgentRuntime({
      store,
      model: scriptedModel([[
        { type: "text-delta", text: "recovered" },
        { type: "finish", reason: { kind: "stop" } },
      ]]),
      tools: new AgentToolRegistry(),
      idFactory: fixedIds("retry"),
    });
    const retry = await runtimeRetry.prompt(sessionId, "wake", { model: MODEL });
    expect(retry.content).toBe("recovered");
    expect(projectMessages(await store.read(sessionId))
      .filter((message) => message.role === "user")
      .map(textBlocks)).toEqual(["first", "second", "wake"]);

    const failedStep = (await store.read(sessionId)).find((event) =>
      event.type === "step/completed"
    );
    expect(failedStep).toMatchObject({
      payload: {
        reason: { kind: "failed", code: "RUNTIME_ERROR", message: "provider unavailable" },
      },
    });
  });

  it("persists partial failed output as an assistant attempt", async () => {
    const store = new InMemorySessionEventStore();
    const runtime = new AgentRuntime({
      store,
      model: {
        async *stream() {
          yield { type: "text-delta", text: "partial" };
          throw new Error("provider unavailable");
        },
      },
      tools: new AgentToolRegistry(),
      idFactory: fixedIds("failed-stream"),
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });

    await expect(runtime.prompt(sessionId, "fail", { model: MODEL })).resolves.toMatchObject({
      reason: { kind: "failed", code: "RUNTIME_ERROR", message: "provider unavailable" },
    });

    const events = await store.read(sessionId);
    const attempts = events.filter((event) => event.type === "assistant/attempt");
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      payload: {
        attemptId: "failed-stream-3",
        stream: [{ type: "text-delta", text: "partial" }],
        error: { message: "provider unavailable" },
      },
    });
    expect(events.filter((event) => event.type === "assistant/message")).toHaveLength(0);
    expect(events.filter((event) => event.type === "assistant/chunk")).toHaveLength(0);
  });

  it("streams durable events to subscribers and resumes session state from the store", async () => {
    const store = new InMemorySessionEventStore();
    const firstRuntime = new AgentRuntime({
      store,
      model: scriptedModel([[
        { type: "text-delta", text: "first" },
        { type: "finish", reason: { kind: "stop" } },
      ]]),
      tools: new AgentToolRegistry(),
      idFactory: fixedIds("id"),
    });
    const sessionId = await firstRuntime.createSession({ cwd: "/workspace" });
    const received: AgentEvent[] = [];
    const unsubscribe = firstRuntime.subscribe(sessionId, (event) => {
      received.push(event);
    });
    await firstRuntime.prompt(sessionId, "one", { model: MODEL });
    unsubscribe();

    const resumedRuntime = new AgentRuntime({
      store,
      model: scriptedModel([[
        { type: "text-delta", text: "second" },
        { type: "finish", reason: { kind: "stop" } },
      ]]),
      tools: new AgentToolRegistry(),
      idFactory: fixedIds("resume"),
    });
    const result = await resumedRuntime.prompt(sessionId, "two", { model: MODEL });

    expect(result.turn).toBe(2);
    const chunk = received.find((event) => event.type === "assistant/chunk");
    expect(chunk).toMatchObject({
      type: "assistant/chunk",
      seq: 0,
      sessionId,
      durable: false,
      payload: { chunk: { type: "text-delta", text: "first" } },
    });
    expect((await store.read(sessionId)).some((event) => event.type === "assistant/chunk")).toBe(false);
    expect(projectMessages(await store.read(sessionId))
      .filter((message) => message.role === "user")
      .map(textBlocks)).toEqual(["one", "two"]);
  });

  it("deleting an unknown session does not reconcile it into existence", async () => {
    const store = new InMemorySessionEventStore();
    const runtime = new AgentRuntime({
      store,
      model: scriptedModel([]),
      tools: new AgentToolRegistry(),
    });

    await expect(runtime.deleteSession("missing-session")).resolves.toBe(false);
    expect((await store.read("missing-session"))).toHaveLength(0);
  });

  it("forks only a completed durable turn prefix without copying queue receipts", async () => {
    const store = new InMemorySessionEventStore();
    const replyModel: ModelProvider = {
      async *stream(request: ModelRequest) {
        const lastUser = [...request.messages].reverse().find((message) => message.role === "user");
        const text = lastUser ? `replied-${textBlocks(lastUser)}` : "replied";
        yield { type: "text-delta", text };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };
    const runtime = new AgentRuntime({
      store,
      model: replyModel,
      tools: new AgentToolRegistry(),
      idFactory: fixedIds("fork"),
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace", title: "source" });
    await runtime.prompt(sessionId, "base", { model: MODEL });
    const sourceEvents = await store.read(sessionId);
    const boundary = sourceEvents.find((event) =>
      event.type === "turn/completed" && event.payload.turn === 1
    );
    if (!boundary) throw new Error("test setup did not complete turn 1");

    runtime.enqueueFollowup(sessionId, "queued and not admitted", { model: MODEL });
    const forkedId = await runtime.forkSession(sessionId, {
      throughSeq: boundary.seq,
      cwd: "/workspace",
      title: "fork",
    });
    await runtime.whenIdle(sessionId);

    const forkedEvents = await store.read(forkedId);
    const settled = sourceEvents.find((event) =>
      event.type === "run/settled" && event.payload.turn === 1
    );
    const copiedSeq = Math.max(boundary.seq, settled?.seq ?? boundary.seq);
    const expectedCopiedCount = sourceEvents.filter((event) =>
      event.seq > 1 && event.seq <= copiedSeq && event.type !== "agent/status"
    ).length;
    expect(forkedEvents).toHaveLength(expectedCopiedCount + 1);
    expect(forkedEvents[0]).toMatchObject({
      type: "session/created",
      payload: {
        cwd: "/workspace",
        title: "fork",
        fork: { sessionId, throughSeq: copiedSeq, turn: 1 },
      },
    });
    expect(forkedEvents.map((event) => event.seq).every((seq, index) => seq === index + 1)).toBe(true);
    expect(forkedEvents.filter((event) => event.type === "agent/inbox/spliced")).toHaveLength(2);
    expect(forkedEvents.filter((event) => event.type === "run/settled")).toHaveLength(1);
    expect(forkedEvents.some((event) => event.type === "user/message"
      && event.payload.message.id === "fork-1")).toBe(false);
    expect(forkedEvents.some((event) => event.type === "agent/inbox/spliced"
      && event.payload.inserted.some((prompt) => prompt.content === "queued and not admitted"))).toBe(false);
    expect(projectMessages(forkedEvents).filter((message) => message.role === "user")
      .map(textBlocks)).toEqual(["base"]);

    await runtime.prompt(forkedId, "continue", { model: MODEL });
    await runtime.whenIdle(forkedId);
    const continued = await store.read(forkedId);
    expect(projectMessages(continued).filter((message) => message.role === "user")
      .map(textBlocks)).toEqual(["base", "continue"]);
    expect(continued.some((event) => event.type === "assistant/message"
      && textBlocks(event.payload.message) === "replied-continue")).toBe(true);
  });

  it("rejects fork boundaries that are not settled completed-turn prefixes", async () => {
    const store = new InMemorySessionEventStore();
    const runtime = new AgentRuntime({
      store,
      model: scriptedModel([[
        { type: "text-delta", text: "answer" },
        { type: "finish", reason: { kind: "stop" } },
      ]]),
      tools: new AgentToolRegistry(),
    });
    const sessionId = await runtime.createSession({ cwd: "/workspace" });
    await runtime.prompt(sessionId, "base", { model: MODEL });
    const events = await store.read(sessionId);
    const beforeBoundary = events.find((event) => event.type === "assistant/message");
    if (!beforeBoundary) throw new Error("test setup did not emit an assistant message");

    await expect(runtime.forkSession(sessionId, {
      throughSeq: beforeBoundary.seq,
      cwd: "/workspace",
    })).rejects.toThrow("does not end at a completed turn boundary");
    await expect(runtime.forkSession(sessionId, {
      throughSeq: events[events.length - 1].seq + 1,
      cwd: "/workspace",
    })).rejects.toThrow("beyond the source session");
  });
});
