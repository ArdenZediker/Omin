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

    expect(result.messages).toBe(messages);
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
});
