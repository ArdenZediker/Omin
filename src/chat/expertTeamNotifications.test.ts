import { beforeEach, describe, expect, it, vi } from "vitest";

const storage = vi.hoisted(() => new Map<string, string>());
const steerAgentHostTurn = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => "steered"));

vi.mock("../app/sqliteStorage", () => ({
  readSqliteBackedValue: (key: string) => storage.get(key) ?? null,
  readSqliteBackedJson: <T,>(key: string, fallback: T): T => {
    const raw = storage.get(key);
    if (!raw) return fallback;
    try { return JSON.parse(raw) as T; } catch { return fallback; }
  },
  saveSqliteBackedValue: (key: string, value: string) => { storage.set(key, value); },
}));

vi.mock("../app/agentHostRuntime", () => ({
  steerAgentHostTurn,
}));

import { notifyExpertTeamTaskReassignment } from "./expertTeamNotifications";
import { createBackgroundSubAgentRecord } from "./backgroundSubAgent";

describe("notifyExpertTeamTaskReassignment", () => {
  beforeEach(() => {
    storage.clear();
    steerAgentHostTurn.mockClear();
  });

  it("向新负责人的活跃后台会话发送接手指令", async () => {
    createBackgroundSubAgentRecord({
      runId: "member-run-1",
      parentSessionId: "parent-1",
      childSessionId: "child-1",
      task: "负责复核",
      model: "model-a",
      teamMemberId: "reviewer",
    });

    const result = await notifyExpertTeamTaskReassignment({
      parentSessionId: "parent-1",
      taskId: "task-1",
      taskTitle: "补充安全复核",
      ownerMemberId: "reviewer",
    });

    expect(result).toBe("notified");
    expect(steerAgentHostTurn).toHaveBeenCalledOnce();
    expect(steerAgentHostTurn.mock.calls[0]?.[0]).toMatchObject({
      omniSessionId: "child-1",
      modelId: "model-a",
    });
    const steerOptions = steerAgentHostTurn.mock.calls[0]?.[0] as { content?: string } | undefined;
    expect(steerOptions?.content).toContain("task-1");
    expect(steerOptions?.content).toContain("reviewer");
  });

  it("新负责人没有活跃会话时返回下次派遣消费", async () => {
    createBackgroundSubAgentRecord({
      runId: "member-run-2",
      parentSessionId: "parent-1",
      childSessionId: "child-2",
      task: "负责复核",
      model: "model-a",
      teamMemberId: "reviewer",
    });

    const result = await notifyExpertTeamTaskReassignment({
      parentSessionId: "parent-1",
      taskId: "task-2",
      taskTitle: "补充安全复核",
      ownerMemberId: "writer",
    });

    expect(result).toBe("no-active-session");
    expect(steerAgentHostTurn).not.toHaveBeenCalled();
  });
});
