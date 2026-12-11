import { describe, expect, it } from "vitest";
import { buildTurnNavigationItems } from "./turnNavigation";

describe("buildTurnNavigationItems", () => {
  it("includes every live question even without Host metadata or an outline", () => {
    const items = buildTurnNavigationItems([
      { role: "user", content: "第一轮" },
      { role: "project", content: "第一轮回复" },
      { role: "user", content: "第二轮" },
      { role: "project", content: "正在输出" },
      { role: "user", content: "排队的第三轮" },
    ], []);
    expect(items.map(({ turn, messageIndex, response }) => ({ turn, messageIndex, response }))).toEqual([
      { turn: 1, messageIndex: 0, response: "第一轮回复" },
      { turn: 2, messageIndex: 2, response: "正在输出" },
      { turn: 3, messageIndex: 4, response: "" },
    ]);
  });

  it("merges historical and loaded turns using loaded previews and user anchors", () => {
    const items = buildTurnNavigationItems([
      { role: "user", content: "第三轮" },
      { role: "project", content: "实时回复", agentHost: { sessionId: "host-1", turn: 3, completedSeq: 12 } },
      { role: "user", content: "第四轮" },
    ], [
      { turn: 1, seq: 1, prompt: "历史提问", response: "历史回复" },
      { turn: 3, seq: 9, prompt: "第三轮", response: "旧回复" },
      { turn: 4, seq: 13, prompt: "第四轮", response: "" },
    ]);
    expect(items.map((item) => item.turn)).toEqual([1, 3, 4]);
    expect(items[0].messageIndex).toBeUndefined();
    expect(items[1]).toMatchObject({ messageIndex: 0, response: "实时回复", seq: 9 });
    expect(items[2]).toMatchObject({ messageIndex: 2, prompt: "第四轮", seq: 13 });
  });

  it("preserves separate Host turns when a paged window contains replies without prompts", () => {
    const items = buildTurnNavigationItems([
      { role: "project", content: "第七轮", agentHost: { sessionId: "host-1", turn: 7, completedSeq: 28 } },
      { role: "project", content: "第八轮", agentHost: { sessionId: "host-1", turn: 8, completedSeq: 32 } },
    ], []);
    expect(items.map((item) => [item.turn, item.messageIndex, item.response])).toEqual([
      [7, 0, "第七轮"], [8, 1, "第八轮"],
    ]);
  });

  it("keeps loaded identical questions as distinct turns and excludes tool and reasoning text", () => {
    const items = buildTurnNavigationItems([
      { role: "user", content: "继续" },
      { role: "project", content: "", reasoning: "private reasoning" },
      { role: "tool", content: "private tool output" },
      { role: "user", content: "继续" },
    ], [
      { turn: 1, seq: 1, prompt: "继续", response: "历史摘要" },
      { turn: 2, seq: 5, prompt: "继续", response: "" },
    ]);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ turn: 1, response: "历史摘要", messageIndex: 0 });
    expect(items[1]).toMatchObject({ turn: 2, messageIndex: 3 });
    expect(JSON.stringify(items)).not.toContain("private");
  });

  it("bounds preview text without copying full answers into rail state", () => {
    const [item] = buildTurnNavigationItems([
      { role: "user", content: "提问".repeat(10000) },
      { role: "project", content: "回复".repeat(10000) },
    ], []);
    expect(item.prompt.length).toBeLessThanOrEqual(80);
    expect(item.response.length).toBeLessThanOrEqual(160);
    expect(item.prompt.endsWith("…")).toBe(true);
    expect(item.response.endsWith("…")).toBe(true);
  });
});
