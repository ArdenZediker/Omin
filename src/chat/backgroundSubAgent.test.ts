import { beforeEach, describe, expect, it, vi } from "vitest";

const storage = vi.hoisted(() => new Map<string, string>());

vi.mock("../app/sqliteStorage", () => ({
  readSqliteBackedValue: (key: string) => storage.get(key) ?? null,
  readSqliteBackedJson: <T>(key: string, fallback: T): T => {
    const raw = storage.get(key);
    if (!raw) return fallback;
    try { return JSON.parse(raw) as T; } catch { return fallback; }
  },
  saveSqliteBackedValue: (key: string, value: string) => storage.set(key, value),
}));

import {
  createBackgroundSubAgentRecord,
  findBackgroundSubAgentByChildSession,
  reconcileBackgroundSubAgent,
  listBackgroundSubAgents,
  readBackgroundSubAgent,
  subscribeBackgroundSubAgent,
  transitionBackgroundSubAgent,
} from "./backgroundSubAgent";

describe("background sub-agent lifecycle", () => {
  beforeEach(() => storage.clear());

  it("persists queued and terminal state, indexed by parent session", () => {
    createBackgroundSubAgentRecord({
      runId: "run-1",
      parentSessionId: "parent-1",
      childSessionId: "child-1",
      task: "inspect files",
      model: "model-1",
    });

    expect(readBackgroundSubAgent("run-1")?.status).toBe("queued");
    expect(transitionBackgroundSubAgent("run-1", "running")?.status).toBe("running");
    expect(transitionBackgroundSubAgent("run-1", "completed", { report: "done" })).toMatchObject({
      status: "completed",
      report: "done",
    });
    expect(listBackgroundSubAgents("parent-1")).toHaveLength(1);
    expect(listBackgroundSubAgents("other-parent")).toHaveLength(0);
    expect(findBackgroundSubAgentByChildSession("child-1")?.runId).toBe("run-1");
    expect(findBackgroundSubAgentByChildSession("unknown-child")).toBeNull();
  });

  it("does not allow late events to move a terminal run backwards", () => {
    createBackgroundSubAgentRecord({
      runId: "run-2",
      parentSessionId: "parent-1",
      childSessionId: "child-2",
      task: "inspect files",
      model: "model-1",
    });
    transitionBackgroundSubAgent("run-2", "running");
    transitionBackgroundSubAgent("run-2", "failed", { error: "provider failed" });

    expect(transitionBackgroundSubAgent("run-2", "running")?.status).toBe("failed");
    expect(readBackgroundSubAgent("run-2")?.error).toBe("provider failed");
  });

  it("notifies subscribers after a lifecycle transition", () => {
    createBackgroundSubAgentRecord({
      runId: "run-3",
      parentSessionId: "parent-1",
      childSessionId: "child-3",
      task: "inspect files",
      model: "model-1",
    });
    const listener = vi.fn();
    const unsubscribe = subscribeBackgroundSubAgent("run-3", listener);

    transitionBackgroundSubAgent("run-3", "running");
    unsubscribe();
    transitionBackgroundSubAgent("run-3", "completed", { report: "ok" });

    expect(listener).toHaveBeenCalledOnce();
  });

  it.each(["queued", "running"] as const)(
    "keeps a %s observation active and does not persist a chat outcome",
    async (status) => {
      const record = createBackgroundSubAgentRecord({
        runId: `run-${status}`,
        parentSessionId: "parent-1",
        childSessionId: `child-${status}`,
        task: "inspect files",
        model: "model-1",
      });
      const persistOutcome = vi.fn();

      const next = await reconcileBackgroundSubAgent(record, {
        readOutcome: vi.fn().mockResolvedValue({ status }),
        shouldApply: () => true,
        persistOutcome,
      });

      expect(next?.status).toBe(status === "running" ? "running" : "queued");
      expect(readBackgroundSubAgent(record.runId)?.status).toBe(status === "running" ? "running" : "queued");
      expect(persistOutcome).not.toHaveBeenCalled();
    },
  );

  it("persists the exact terminal report for the active dispatch", async () => {
    const record = createBackgroundSubAgentRecord({
      runId: "run-terminal",
      parentSessionId: "parent-1",
      childSessionId: "child-terminal",
      task: "inspect files",
      model: "model-1",
    });
    transitionBackgroundSubAgent(record.runId, "running", {
      hostInput: { sessionId: "host-1", promptId: "prompt-1" },
    });
    const persistOutcome = vi.fn();
    const onSettled = vi.fn();

    const next = await reconcileBackgroundSubAgent(readBackgroundSubAgent(record.runId)!, {
      readOutcome: vi.fn().mockResolvedValue({ status: "completed", report: "finished" }),
      shouldApply: () => true,
      onSettled,
      persistOutcome,
    });

    expect(next).toMatchObject({ status: "completed", report: "finished" });
    expect(onSettled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      status: "completed",
      report: "finished",
    }));
    expect(persistOutcome).toHaveBeenCalledExactlyOnceWith("child-terminal", "inspect files", "finished");
  });

  it("does not settle a record after its dispatch identity changes during reconciliation", async () => {
    const record = createBackgroundSubAgentRecord({
      runId: "run-race",
      parentSessionId: "parent-1",
      childSessionId: "child-race",
      task: "inspect files",
      model: "model-1",
    });
    transitionBackgroundSubAgent(record.runId, "running", {
      hostInput: { sessionId: "host-1", promptId: "prompt-1" },
    });
    const persistOutcome = vi.fn();
    const onSettled = vi.fn();

    const next = await reconcileBackgroundSubAgent(readBackgroundSubAgent(record.runId)!, {
      readOutcome: async () => {
        transitionBackgroundSubAgent(record.runId, "running", {
          hostInput: { sessionId: "host-1", promptId: "prompt-2" },
        });
        return { status: "completed", report: "stale" };
      },
      shouldApply: () => true,
      onSettled,
      persistOutcome,
    });

    expect(next).toBeNull();
    expect(onSettled).not.toHaveBeenCalled();
    expect(readBackgroundSubAgent(record.runId)).toMatchObject({ status: "running", hostInput: { promptId: "prompt-2" } });
    expect(persistOutcome).not.toHaveBeenCalled();
  });
});
