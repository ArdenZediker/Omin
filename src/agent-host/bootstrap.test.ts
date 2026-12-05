import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createPersistentAgentHost } from "./bootstrap";

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "omni-agent-host-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => (
      rm(directory, { recursive: true, force: true })
    )),
  );
});

describe("createPersistentAgentHost", () => {
  it("reopens durable session metadata in a new Host instance", async () => {
    const dataDir = await temporaryDirectory();
    const first = createPersistentAgentHost({ dataDir });
    const created = await first.host.handle({
      kind: "request",
      id: "create",
      command: "session.create",
      params: { cwd: "/workspace", title: "Durable" },
    });
    if (!created.ok || !("sessionId" in created.result)) {
      throw new Error("session.create did not return a session id");
    }
    const sessionId = created.result.sessionId;

    const resumed = createPersistentAgentHost({ dataDir });
    const events = await resumed.host.handle({
      kind: "request",
      id: "events",
      command: "session.events",
      params: { sessionId },
    });

    expect(events).toMatchObject({
      ok: true,
      result: {
        events: [{
          seq: 1,
          sessionId,
          type: "session/created",
          payload: { cwd: "/workspace", title: "Durable" },
        }],
      },
    });
  });

  it("reconciles an interrupted file log through the Host RPC exactly once", async () => {
    const dataDir = await temporaryDirectory();
    const first = createPersistentAgentHost({ dataDir });
    const sessionId = await first.runtime.createSession({ cwd: "/workspace" });
    const append = first.store.append.bind(first.store, sessionId);
    await append({ type: "agent/status", payload: { status: "running" } });
    await append({ type: "turn/started", payload: { turn: 1 } });
    await append({ type: "step/started", payload: { turn: 1, step: 1 } });
    const calls = ["dispatched", "proposed"].map((id) => ({ id, name: "write_file", arguments: "{}" }));
    await append({ type: "assistant/message", payload: {
      turn: 1, step: 1,
      message: { id: "assistant", role: "assistant", createdAt: 1,
        content: calls.map((call) => ({ type: "tool-call" as const, call })) },
    } });
    await append({ type: "tool/call", payload: { turn: 1, step: 1, call: calls[0] } });

    const request = {
      kind: "request", id: "recover", command: "session.events", params: { sessionId },
    } as const;
    const resumed = createPersistentAgentHost({ dataDir });
    const response = await resumed.host.handle(request);
    if (!response.ok || !("events" in response.result)) throw new Error("Event read failed");
    expect(response.result.events.filter((event) => event.type === "tool/result")
      .map((event) => [event.payload.callId, event.payload.recovery])).toEqual([
      ["dispatched", "unknown-outcome"], ["proposed", "not-dispatched"],
    ]);
    expect(response.result.events.slice(-3).map((event) => event.type)).toEqual([
      "step/completed", "turn/completed", "agent/status",
    ]);

    const reopened = createPersistentAgentHost({ dataDir });
    await expect(reopened.host.handle(request)).resolves.toEqual(response);
  });

  it("inspects an interrupted session without triggering recovery", async () => {
    const dataDir = await temporaryDirectory();
    const first = createPersistentAgentHost({ dataDir });
    const sessionId = await first.runtime.createSession({ cwd: "/workspace" });
    await first.store.append(sessionId, { type: "agent/status", payload: { status: "running" } });
    await first.store.append(sessionId, { type: "turn/started", payload: { turn: 1 } });
    await first.store.append(sessionId, { type: "step/started", payload: { turn: 1, step: 1 } });

    const resumed = createPersistentAgentHost({ dataDir });
    const inspected = await resumed.host.handle({
      kind: "request",
      id: "inspect",
      command: "session.inspect",
      params: { sessionId },
    });
    expect(inspected).toMatchObject({
      ok: true,
      result: { running: false },
    });
    if (!inspected.ok || !("events" in inspected.result)) throw new Error("Inspection failed");
    expect(inspected.result.events.map((event) => event.type)).toEqual([
      "session/created", "agent/status", "turn/started", "step/started",
    ]);
    expect(await resumed.store.read(sessionId)).toEqual(inspected.result.events);
  });

  it("accepts provider configuration without persisting credentials", async () => {
    const dataDir = await temporaryDirectory();
    const app = createPersistentAgentHost({ dataDir });
    const configured = await app.host.handle({
      kind: "request",
      id: "configure",
      command: "provider.configure",
      params: {
        provider: "openai",
        apiKey: "temporary-secret",
        protocol: "openai",
      },
    });
    expect(configured).toMatchObject({
      ok: true,
      result: { provider: "openai", hasApiKey: true },
    });

    const resumed = createPersistentAgentHost({ dataDir });
    const listed = await resumed.host.handle({
      kind: "request",
      id: "list",
      command: "provider.list",
    });
    expect(listed).toMatchObject({ ok: true, result: { providers: [] } });
  });
});
