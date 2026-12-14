import { describe, expect, it } from "vitest";
import { prepareAgentContext } from "./context";
import type { AgentMessage } from "./types";

function message(id: string, role: AgentMessage["role"], text: string): AgentMessage {
  return {
    id,
    role,
    content: [{ type: "text", text }],
    createdAt: 1,
  };
}

describe("prepareAgentContext", () => {
  it("keeps the original messages when context pressure is low", () => {
    const messages = [message("user-1", "user", "hello")];
    const result = prepareAgentContext({ messages, tools: [], contextWindow: 1_000 });

    expect(result.messages).toEqual(messages);
    expect(result.prunedResults).toBe(0);
    expect(result.droppedMessages).toBe(0);
  });

  it("clips long tool results and preserves both ends", () => {
    const messages = [message("user-1", "user", "inspect"), {
      ...message("tool-1", "tool", `${"H".repeat(5_000)}${"M".repeat(2_000)}${"T".repeat(2_000)}`),
    }];
    const result = prepareAgentContext({ messages, tools: [], contextWindow: 1_500 });
    const text = result.messages[1]!.content[0];

    expect(result.prunedResults).toBe(1);
    expect(text.type).toBe("text");
    if (text.type === "text") {
      expect(text.text.startsWith("H".repeat(4_096))).toBe(true);
      expect(text.text.endsWith("T".repeat(1_024))).toBe(true);
      expect(text.text).toContain("tool result clipped");
    }
  });

  it("drops oldest turns only after tool-result pruning is insufficient", () => {
    const messages = [
      message("user-1", "user", "old question ".repeat(100)),
      message("assistant-1", "assistant", "old answer ".repeat(100)),
      message("user-2", "user", "new question ".repeat(100)),
      message("assistant-2", "assistant", "new answer ".repeat(100)),
    ];
    const result = prepareAgentContext({ messages, tools: [], contextWindow: 120 });

    expect(result.droppedMessages).toBeGreaterThan(0);
    expect(result.messages.some((item) => item.id === "user-1")).toBe(false);
    expect(result.messages.some((item) => item.id === "user-2")).toBe(true);
    expect(result.messages[0]?.content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("Earlier conversation omitted"),
    });
  });

  it("uses provider usage as an anchor for later pressure checks", () => {
    const messages = [message("user-1", "user", "short")];
    const result = prepareAgentContext({
      messages,
      tools: [],
      contextWindow: 1_000,
      usageAnchor: { promptTokens: 900, estimatedTokens: 10 },
    });

    expect(result.beforeTokens).toBeGreaterThan(result.heuristicTokens);
  });

  it("retains every input admitted together even when the first input exceeds the budget", () => {
    const result = prepareAgentContext({
      messages: [
        message("old", "user", "old history".repeat(100)),
        message("first", "user", "first queued request".repeat(100)),
        message("second", "user", "second queued request"),
      ],
      tools: [],
      contextWindow: 100,
      protectedMessageIds: ["first", "second"],
    });
    expect(result.messages.filter((item) => item.role === "user").map((item) => item.id))
      .toEqual(["first", "second"]);
  });

  it("does not split a tool call from its result when a user interruption lies between them", () => {
    const result = prepareAgentContext({
      messages: [
        message("original", "user", "inspect".repeat(100)),
        {
          id: "call", role: "assistant", createdAt: 1,
          content: [{ type: "tool-call", call: { id: "read", name: "read_file", arguments: "{}" } }],
        },
        message("interruption", "user", "also inspect this"),
        { ...message("result", "tool", "file content"), source: { callId: "read" } },
      ],
      tools: [],
      contextWindow: 100,
    });
    expect(result.messages.map((item) => item.id)).toEqual(["original", "call", "interruption", "result"]);
  });

  it("uses the configured completion cap as the reserved output budget", () => {
    const result = prepareAgentContext({
      messages: [message("user-1", "user", "hello")],
      tools: [],
      contextWindow: 1_000,
      reservedCompletionTokens: 8_192,
    });

    expect(result.reservedCompletionTokens).toBe(8_192);
    expect(result.budgetTokens).toBe(0);
  });

  it("makes overflow recovery budget stricter than pressure budget", () => {
    const messages = [
      message("user-1", "user", "old request ".repeat(300)),
      message("assistant-1", "assistant", "old answer ".repeat(300)),
      message("user-2", "user", "current request"),
    ];
    const pressure = prepareAgentContext({ messages, tools: [], contextWindow: 2_000, reservedCompletionTokens: 128 });
    const overflow = prepareAgentContext({
      messages,
      tools: [],
      contextWindow: 2_000,
      reservedCompletionTokens: 128,
      mode: "context-overflow",
    });

    expect(overflow.budgetTokens).toBeLessThan(pressure.budgetTokens);
    expect(overflow.droppedMessages).toBeGreaterThan(0);
  });
});
