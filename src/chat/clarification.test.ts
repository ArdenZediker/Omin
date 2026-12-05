import { describe, expect, it, vi } from "vitest";
import { createClarificationHandler, createClarificationStore } from "./clarification";
import { CLARIFICATION_TOOL_NAME } from "./clarificationProtocol";

const questions = [{ id: "scope", question: "处理哪个范围？", options: [{ label: "当前文件" }] }];
const call = { id: "call-1", name: CLARIFICATION_TOOL_NAME, arguments: JSON.stringify({ questions }) };

function setup() {
  const store = createClarificationStore();
  const controller = new AbortController();
  const run = { sessionId: "chat-1", runId: 1, signal: controller.signal };
  return { store, controller, ask: createClarificationHandler(() => run, store) };
}

describe("clarification", () => {
  it("rejects malformed or duplicate questions without publishing them", async () => {
    const { ask, store } = setup();
    for (const args of ["{", JSON.stringify({ questions: [questions[0], questions[0]] })]) {
      expect(JSON.parse(await ask({ ...call, arguments: args })).status).toBe("invalid");
      expect(store.get("chat-1")).toBeNull();
    }
  });

  it("settles exactly the original request once, with a validated answer", async () => {
    const { ask, store } = setup();
    const pending = ask(call);
    const request = store.get("chat-1")!;
    const answers = [{ id: "scope", selected: ["当前文件"] }];
    expect(store.get("chat-2")).toBeNull();
    expect(store.answer({ ...request, runId: 2 }, answers)).toBe(false);
    expect(store.answer(request, [{ id: "scope", selected: ["未提供的选项"] }])).toBe(false);
    expect(store.answer(request, answers)).toBe(true);
    expect(store.answer(request, answers)).toBe(false);
    expect(JSON.parse(await pending)).toEqual({ answers });
  });

  it.each(["cancelled", "aborted"])("does not invent an answer on %s", async (status) => {
    const { ask, store, controller } = setup();
    const pending = ask(call);
    if (status === "cancelled") store.cancel(store.get("chat-1")!);
    if (status === "aborted") controller.abort();
    expect(JSON.parse(await pending)).toEqual({ status, instruction: expect.any(String) });
    expect(store.get("chat-1")).toBeNull();
    expect(JSON.parse(await ask(call)).status).toBe("limit_reached");
  });

  it("waits without a fixed deadline and returns an explicit skipped answer", async () => {
    vi.useFakeTimers();
    try {
      const { ask, store } = setup();
      const pending = ask(call);
      await vi.advanceTimersByTimeAsync(120_000);
      const request = store.get("chat-1")!;
      expect(request).not.toBeNull();
      expect(store.answer(request, [{ id: "scope", selected: [], skipped: true }])).toBe(true);
      expect(JSON.parse(await pending)).toEqual({
        answers: [{ id: "scope", selected: [] }],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not wait without an interactive run", async () => {
    expect(JSON.parse(await createClarificationHandler(() => null)(call)).status).toBe("unavailable");
  });
});
