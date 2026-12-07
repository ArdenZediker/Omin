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

import { notifyExpertTeamTaskAssignment } from "./expertTeamNotifications";
import { createBackgroundSubAgentRecord } from "./backgroundSubAgent";

describe("notifyExpertTeamTaskAssignment", () => {
  beforeEach(() => {
    storage.clear();
    steerAgentHostTurn.mockClear();
  });

  it("向新负责人的活跃后台会话发送重派接手指令", async () => {
    createBackgroundSubAgentRecord({
      runId: "member-run-1",
      parentSessionId: "parent-1",
      childSessionId: "child-1",
      task: "负责复核",
      model: "model-a",
      teamMemberId: "reviewer",
    });

    const result = await notifyExpertTeamTaskAssignment({
      parentSessionId: "parent-1",
      taskId: "task-1",
      taskTitle: "补充安全复核",
      ownerMemberId: "reviewer",
      reason: "reassigned",
    });

    expect(result).toBe("notified");
    expect(steerAgentHostTurn).toHaveBeenCalledOnce();
    expect(steerAgentHostTurn).toHaveBeenCalledWith(expect.objectContaining({
      omniSessionId: "child-1",
      modelId: "model-a",
    }));
    const steerOptions = steerAgentHostTurn.mock.calls[0]?.[0] as { content?: string } | undefined;
    expect(steerOptions?.content).toContain("重派更新");
    expect(steerOptions?.content).toContain("task-1");
    expect(steerOptions?.content).toContain("reviewer");
  });

  it("向负责人的活跃后台会话发送新增任务提示", async () => {
    createBackgroundSubAgentRecord({
      runId: "member-run-2",
      parentSessionId: "parent-1",
      childSessionId: "child-2",
      task: "负责复核",
      model: "model-a",
      teamMemberId: "reviewer",
    });

    const result = await notifyExpertTeamTaskAssignment({
      parentSessionId: "parent-1",
      taskId: "task-2",
      taskTitle: "补充依赖审计",
      ownerMemberId: "reviewer",
      reason: "created",
    });

    expect(result).toBe("notified");
    const steerOptions = steerAgentHostTurn.mock.calls[0]?.[0] as { content?: string } | undefined;
    expect(steerOptions?.content).toContain("新增任务");
  });

  it("负责人没有活跃会话时返回下次派遣消费", async () => {
    createBackgroundSubAgentRecord({
      runId: "member-run-3",
      parentSessionId: "parent-1",
      childSessionId: "child-3",
      task: "负责复核",
      model: "model-a",
      teamMemberId: "reviewer",
    });

    const result = await notifyExpertTeamTaskAssignment({
      parentSessionId: "parent-1",
      taskId: "task-3",
      taskTitle: "补充安全复核",
      ownerMemberId: "writer",
      reason: "reassigned",
    });

    expect(result).toBe("no-active-session");
    expect(steerAgentHostTurn).not.toHaveBeenCalled();
  });
});
