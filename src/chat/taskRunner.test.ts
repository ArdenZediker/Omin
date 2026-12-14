import { describe, expect, it } from "vitest";
import { runTaskPlan } from "./taskRunner";
import type { TaskPlan } from "./taskTypes";

describe("runTaskPlan", () => {
  it("最后一步等待期间取消仍是 aborted，保留已经返回的输出", async () => {
    const controller = new AbortController();
    const plan: TaskPlan = { taskId: "test", intent: "chat", goal: "test", model: "test", sourceMessages: [], createdAt: 0,
      steps: [{ id: "last", title: "last", kind: "finalize", stage: "finalize", status: "pending" }] };
    const result = await runTaskPlan({ plan, signal: controller.signal, executeStep: async ({ api }) => {
      api.setToolResult({ ok: true, outputText: "已写入" });
      controller.abort();
    } });
    expect(result.status).toBe("aborted");
    expect(result.state.toolResult?.outputText).toBe("已写入");
  });
});
