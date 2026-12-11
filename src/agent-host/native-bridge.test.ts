import { describe, expect, it, vi } from "vitest";
import { AgentToolRegistry } from "../agent-core";
import {
  NativeStdioBridge,
  NativeToolController,
  type NativeBridgeRequest,
  type NativeBridgeResult,
} from "./native-bridge";

function context(signal = new AbortController().signal) {
  return { sessionId: "session-1", turn: 1, step: 2, signal };
}

describe("NativeStdioBridge", () => {
  it("correlates calls and forwards tool results", async () => {
    const written: NativeBridgeRequest[] = [];
    const bridge = new NativeStdioBridge((message) => {
      written.push(message);
    });

    const result = bridge.call("read_file", "{\"path\":\"README.md\"}", {
      ...context(), modelCallId: "model-call-1", cwd: "D:/session-workspace",
    });
    expect(written[0]).toMatchObject({
      kind: "native-tool-call",
      tool: "read_file",
      arguments: "{\"path\":\"README.md\"}",
      sessionId: "session-1",
      cwd: "D:/session-workspace",
      turn: 1,
      step: 2,
      modelCallId: "model-call-1",
    });

    const response: NativeBridgeResult = {
      kind: "native-tool-result",
      id: written[0].id,
      ok: true,
      result: { content: "contents", isError: false },
    };
    expect(bridge.receive(response)).toBe(true);
    await expect(result).resolves.toEqual({
      content: "contents",
    });
  });

  it("keeps workspace metadata off non-file native calls", async () => {
    const written: NativeBridgeRequest[] = [];
    const bridge = new NativeStdioBridge((message) => { written.push(message); });
    const pending = bridge.call("mcp__connector__tool", "{}", { ...context(), cwd: "D:/session-workspace" });
    expect(written[0]).not.toHaveProperty("cwd");
    bridge.receive({ kind: "native-tool-result", id: written[0].id, ok: true, result: { content: "ok" } });
    await expect(pending).resolves.toEqual({ content: "ok" });
  });

  it("waits briefly for a trusted not-dispatched receipt after cancellation", async () => {
    const written: NativeBridgeRequest[] = [];
    const bridge = new NativeStdioBridge((message) => {
      written.push(message);
    });
    const controller = new AbortController();
    const result = bridge.call("execute", "{}", context(controller.signal));

    controller.abort(new Error("stop"));

    expect(written[1]).toMatchObject({
      kind: "native-tool-cancel",
      id: written[0].id,
      reason: "stop",
    });
    expect(bridge.receive({
      kind: "native-tool-result",
      id: written[0].id,
      ok: false,
      receipt: "not-dispatched",
      error: { message: "尚未派发" },
    })).toBe(true);
    await expect(result).rejects.toMatchObject({ name: "ToolNotDispatchedError" });
  });

  it("reports unknown outcome when no cancellation receipt arrives", async () => {
    vi.useFakeTimers();
    try {
      const written: NativeBridgeRequest[] = [];
      const bridge = new NativeStdioBridge((message) => { written.push(message); }, 10_000, 100);
      const controller = new AbortController();
      const result = bridge.call("write_file", "{}", context(controller.signal));
      const rejected = expect(result).rejects.toMatchObject({ name: "ToolOutcomeUnknownError" });
      controller.abort();
      await vi.advanceTimersByTimeAsync(100);
      await rejected;
      expect(written[written.length - 1]).toMatchObject({ kind: "native-tool-cancel", abandon: true });
      const next = bridge.call("read_file", "{}", context());
      const nextId = written[written.length - 1].id;
      expect(nextId).not.toBe(written[0].id);
      bridge.receive({ kind: "native-tool-result", id: written[0].id, ok: true, result: { content: "late" } });
      bridge.receive({ kind: "native-tool-result", id: nextId, ok: true, result: { content: "next" } });
      await expect(next).resolves.toEqual({ content: "next" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves an authoritative result that races with cancellation", async () => {
    const written: NativeBridgeRequest[] = [];
    const bridge = new NativeStdioBridge((message) => { written.push(message); }, 10_000, 100);
    const controller = new AbortController();
    const result = bridge.call("write_file", "{}", context(controller.signal));
    controller.abort();
    bridge.receive({
      kind: "native-tool-result",
      id: written[0].id,
      ok: true,
      result: { content: "write completed" },
    });
    await expect(result).resolves.toEqual({ content: "write completed" });
  });

  it("returns native failures as structured errors", async () => {
    const written: NativeBridgeRequest[] = [];
    const bridge = new NativeStdioBridge((message) => {
      written.push(message);
    });
    const result = bridge.call("write_file", "{}", context());

    bridge.receive({
      kind: "native-tool-result",
      id: written[0].id,
      ok: false,
      error: { message: "permission denied", code: "PERMISSION_DENIED" },
    } satisfies NativeBridgeResult);

    await expect(result).rejects.toMatchObject({
      name: "PERMISSION_DENIED",
      message: "permission denied",
    });
  });

  it("classifies an unattended client tool timeout as an unknown outcome", async () => {
    vi.useFakeTimers();
    try {
      const written: NativeBridgeRequest[] = [];
      const bridge = new NativeStdioBridge((message) => {
        written.push(message);
      }, 1_000);
      const result = bridge.call("read_file", "{}", {
        ...context(),
        unattended: true,
      });
      const rejected = expect(result).rejects.toMatchObject({ name: "ToolOutcomeUnknownError" });

      await vi.advanceTimersByTimeAsync(1_000);

      await rejected;
      expect(written).toHaveLength(2);
      expect(written[1]).toMatchObject({ kind: "native-tool-cancel", abandon: true });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("NativeToolController", () => {
  it("registers schemas and routes execution through the bridge", async () => {
    const registry = new AgentToolRegistry();
    const controller = new NativeToolController(registry);
    const calls: Array<{ tool: string; args: string }> = [];
    controller.attachBridge({
      async call(tool, args) {
        calls.push({ tool, args });
        return { content: "native result" };
      },
    });
    controller.configureTools([{
      name: "read_file",
      description: "Read a file",
      parameters: { type: "object" },
      parallelSafe: true,
    }]);

    expect(registry.schemas()).toEqual([{
      name: "read_file",
      description: "Read a file",
      parameters: { type: "object" },
      parallelSafe: true,
    }]);
    await expect(registry.get("read_file")?.execute({
      sessionId: "session-1",
      turn: 1,
      step: 1,
      call: { id: "call-1", name: "read_file", arguments: "{\"path\":\"x\"}" },
      signal: new AbortController().signal,
    })).resolves.toEqual({ content: "native result" });
    expect(calls).toEqual([{ tool: "read_file", args: "{\"path\":\"x\"}" }]);
    await expect(registry.executionMode("read_file", "{}")).resolves.toBe("parallel");
  });

  it("does not forward the unattended marker through the wire protocol", async () => {
    const written: NativeBridgeRequest[] = [];
    const registry = new AgentToolRegistry();
    const controller = new NativeToolController(registry);
    controller.attachBridge(new NativeStdioBridge((message) => {
      written.push(message);
    }));
    controller.configureTools([{
      name: "read_file",
      description: "Read a file",
      parameters: {},
    }]);
    const pending = registry.get("read_file")?.execute({
      sessionId: "session-1",
      turn: 1,
      step: 1,
      call: { id: "call-1", name: "read_file", arguments: "{}" },
      signal: new AbortController().signal,
      unattended: true,
    });
    expect(written[0]).not.toHaveProperty("unattended");
    controller.close("test complete");
    await expect(pending).rejects.toThrow("test complete");
  });

  it("replaces the previous configured schema set", () => {
    const registry = new AgentToolRegistry();
    const controller = new NativeToolController(registry);
    controller.configureTools([{
      name: "old",
      description: "Old tool",
      parameters: {},
    }]);
    controller.configureTools([{
      name: "new",
      description: "New tool",
      parameters: {},
    }]);
    expect(registry.schemas().map((tool) => tool.name)).toEqual(["new"]);
  });

  it("creates isolated registries for session-scoped tools", async () => {
    const controller = new NativeToolController(new AgentToolRegistry());
    controller.attachBridge({
      async call(tool) {
        return { content: `${tool} result` };
      },
    });
    const first = controller.createTools([{
      name: "first_tool",
      description: "First",
      parameters: { type: "object" },
    }]);
    const second = controller.createTools([{
      name: "second_tool",
      description: "Second",
      parameters: { type: "object" },
    }]);

    expect(first.schemas().map((tool) => tool.name)).toEqual(["first_tool"]);
    expect(second.schemas().map((tool) => tool.name)).toEqual(["second_tool"]);
    await expect(first.get("first_tool")?.execute({
      sessionId: "session-1",
      turn: 1,
      step: 1,
      call: { id: "call-1", name: "first_tool", arguments: "{}" },
      signal: new AbortController().signal,
    })).resolves.toEqual({ content: "first_tool result" });
  });
});
