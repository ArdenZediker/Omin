import { describe, expect, it, vi } from "vitest";
import { createScheduleHistoryStore, createScheduleStateStore, SCHEDULE_STATE_PREFIX, type ScheduleHistoryEntry, type ScheduleKvStorage } from "./scheduledTaskState";
import type { ScheduledTaskRecord } from "../chat/types";
import { scheduledTaskFingerprint } from "../chat/scheduledTaskFingerprint";

function fixture() {
  const data = new Map<string, string>();
  const storage: ScheduleKvStorage = {
    read: vi.fn(async (key) => data.get(key) ?? null),
    write: vi.fn(async (key, value) => { data.set(key, value); }),
    remove: vi.fn(async (key) => { data.delete(key); }),
  };
  return { data, storage, store: createScheduleStateStore(storage) };
}
const slot = { scheduledAt: 1_000, slotKey: "2026-10-25T09:00" };

describe("durable schedule claim", () => {
  it("serializes simultaneous stores in one context so exactly one wins", async () => {
    const { storage, store } = fixture();
    const second = createScheduleStateStore(storage);
    const results = await Promise.all([store.claim("one", slot, 2_000), second.claim("one", slot, 2_000)]);
    expect(results.map((result) => result.claimed)).toEqual([true, false]);
    expect(storage.write).toHaveBeenCalledTimes(1);
  });

  it("claim write rejection is retryable, with no in-memory false success", async () => {
    const { storage, store } = fixture();
    vi.mocked(storage.write).mockRejectedValueOnce(new Error("disk full"));
    await expect(store.claim("one", slot, 2_000)).rejects.toThrow("disk full");
    expect((await store.claim("one", slot, 2_000)).claimed).toBe(true);
  });

  it("crash after claim survives store reconstruction and consumes the slot", async () => {
    const { storage, store } = fixture();
    await store.claim("one", slot, 2_000);
    const restarted = createScheduleStateStore(storage);
    expect((await restarted.claim("one", slot, 2_000)).claimed).toBe(false);
    expect((await restarted.load("one"))?.status).toBe("claimed");
  });

  it("completion write failure cannot erase a durable claim", async () => {
    const { storage, store } = fixture();
    const result = await store.claim("one", slot, 2_000);
    vi.mocked(storage.write).mockRejectedValueOnce(new Error("disk full"));
    await expect(store.settle(result.record!, "delivered")).rejects.toThrow("disk full");
    expect((await createScheduleStateStore(storage).claim("one", slot, 3_000)).claimed).toBe(false);
  });

  it("wall-clock rollback and repeated DST minute cannot redeliver", async () => {
    const { store } = fixture();
    await store.claim("one", slot, 2_000);
    expect((await store.claim("one", { scheduledAt: 3_601_000, slotKey: slot.slotKey }, 4_000)).claimed).toBe(false);
    expect((await store.claim("one", { scheduledAt: 4_000, slotKey: "2026-10-25T08:59" }, 5_000)).claimed).toBe(false);
    expect((await store.claim("one", { scheduledAt: 5_000, slotKey: "2026-10-25T09:01" }, 6_000)).claimed).toBe(true);
  });

  it("manual retry requires the current claim token and ignores stale completions", async () => {
    const { store } = fixture();
    const first = (await store.claim("one", slot, 2_000)).record!;
    await store.settle(first, "unknown", "interrupted");
    const second = await store.claim("one", slot, 3_000, first.claimId);
    expect(second.claimed).toBe(true);
    expect(second.record?.claimId).not.toBe(first.claimId);
    expect((await store.claim("one", slot, 3_000, first.claimId)).claimed).toBe(false);
    await store.settle(first, "delivered");
    expect((await store.load("one"))?.claimId).toBe(second.record?.claimId);
    expect((await store.load("one"))?.status).toBe("claimed");
  });

  it("rejects retries while the current claim is still running", async () => {
    const { store } = fixture();
    const first = (await store.claim("one", slot, 2_000)).record!;

    expect((await store.claim("one", slot, 3_000, first.claimId)).claimed).toBe(false);
    expect((await store.load("one"))?.claimId).toBe(first.claimId);
  });

  it("reconciles late evidence without overwriting a newer retry", async () => {
    const { store } = fixture();
    const first = (await store.claim("one", slot, 2_000)).record!;
    const unknown = (await store.settle(first, "unknown", "not confirmed"))!;
    expect(await store.reconcileUnknown(unknown, "delivered", undefined, "late result"))
      .toMatchObject({ claimId: first.claimId, status: "delivered", summary: "late result", message: undefined });

    const next = (await store.claim("one", { scheduledAt: 5_000, slotKey: "2026-10-26T09:00" }, 6_000)).record!;
    const nextUnknown = (await store.settle(next, "unknown"))!;
    const retry = (await store.claim("one", slot, 7_000, next.claimId)).record!;
    expect(await store.reconcileUnknown(nextUnknown, "delivered")).toBeNull();
    expect(await store.load("one")).toMatchObject({ claimId: retry.claimId, status: "claimed" });
  });

  it("accepts a Rust-reserved claim exactly once without changing its run identity", async () => {
    const { data, store } = fixture();
    const key = SCHEDULE_STATE_PREFIX + encodeURIComponent("one");
    const taskSnapshot: ScheduledTaskRecord = {
      id: "one", title: "任务", prompt: "执行", cron: "0 9 * * *",
      target: "desktop", enabled: true, createdAt: 0, updatedAt: 0,
    };
    const reservation = {
      version: 1 as const,
      taskId: "one",
      ...slot,
      claimId: "host-reserved-run",
      claimedAt: 2_000,
      status: "claimed" as const,
      hostReserved: true as const,
      taskFingerprint: scheduledTaskFingerprint(taskSnapshot),
      taskSnapshot,
    };
    data.set(key, JSON.stringify(reservation));

    const accepted = await store.acceptHostReservation(reservation);

    expect(accepted).toMatchObject({ claimId: "host-reserved-run", status: "claimed" });
    expect(accepted).not.toHaveProperty("hostReserved");
    expect(accepted?.taskFingerprint).toBe(scheduledTaskFingerprint(taskSnapshot));
    expect(accepted).not.toHaveProperty("taskSnapshot");
    expect(await store.acceptHostReservation(reservation)).toBeNull();
  });

  it("atomically attaches the run session when accepting a Host reservation", async () => {
    const { data, store } = fixture();
    const key = SCHEDULE_STATE_PREFIX + encodeURIComponent("one");
    const taskSnapshot: ScheduledTaskRecord = {
      id: "one", title: "任务", prompt: "执行", cron: "0 9 * * *",
      target: "session", enabled: true, createdAt: 0, updatedAt: 0,
    };
    const reservation = {
      version: 1 as const, taskId: "one", ...slot,
      claimId: "host-reserved-run", claimedAt: 2_000, status: "claimed" as const,
      hostReserved: true as const, taskFingerprint: scheduledTaskFingerprint(taskSnapshot), taskSnapshot,
    };
    data.set(key, JSON.stringify(reservation));

    const accepted = await store.acceptHostReservation(reservation, "scheduled-session");

    expect(accepted).toMatchObject({
      claimId: reservation.claimId,
      status: "claimed",
      sessionId: "scheduled-session",
      taskFingerprint: reservation.taskFingerprint,
    });
    expect(accepted).not.toHaveProperty("hostReserved");
    expect(accepted).not.toHaveProperty("taskSnapshot");
    expect(await store.load("one")).toEqual(accepted);
  });

  it("fails closed when a persisted Host snapshot does not match its task fingerprint", async () => {
    const { data, store, storage } = fixture();
    const key = SCHEDULE_STATE_PREFIX + encodeURIComponent("one");
    const taskSnapshot: ScheduledTaskRecord = {
      id: "one", title: "任务", prompt: "执行", cron: "0 9 * * *",
      target: "desktop", enabled: true, createdAt: 0, updatedAt: 0,
    };
    data.set(key, JSON.stringify({
      version: 1, taskId: "one", ...slot, claimId: "host-claim", claimedAt: 2_000,
      status: "claimed", hostReserved: true, taskFingerprint: "wrong-fingerprint", taskSnapshot,
    }));

    await expect(store.load("one")).rejects.toThrow("提醒投递记录损坏");
    expect(storage.write).not.toHaveBeenCalled();
  });

  it("a successful reminder cannot be manually retried by mistake", async () => {
    const { store } = fixture();
    const first = (await store.claim("one", slot, 2_000)).record!;
    await store.settle(first, "delivered");
    expect((await store.claim("one", slot, 3_000, first.claimId)).claimed).toBe(false);
  });

  it.each(["broken", "null", "{}", '{"version":2}'])("fails closed for corrupt records: %s", async (raw) => {
    const { data, store, storage } = fixture();
    data.set(SCHEDULE_STATE_PREFIX + "one", raw);
    await expect(store.claim("one", slot, 2_000)).rejects.toThrow();
    expect(storage.write).not.toHaveBeenCalled();
  });
});

describe("scheduled run history", () => {
  it("persists the answer summary as an immutable run snapshot", async () => {
    const { storage } = fixture();
    const store = createScheduleHistoryStore(storage);
    const entry = {
      version: 1 as const,
      id: "run-1",
      taskId: "task-1",
      scheduledAt: 1_000,
      occurredAt: 1_000,
      status: "delivered" as const,
      source: "manual" as const,
      sessionId: "session-1",
      summary: "固定的任务回答摘要",
    };

    await store.append(entry);

    expect(await store.list()).toEqual([entry]);
  });

  it("removes every run record for the deleted task and preserves other tasks", async () => {
    const { storage } = fixture();
    const store = createScheduleHistoryStore(storage);
    const entry = (id: string, taskId: string): ScheduleHistoryEntry => ({
      version: 1, id, taskId, scheduledAt: 1_000, occurredAt: 1_000,
      status: "delivered", source: "manual", summary: "任务结果",
    });
    await store.append(entry("run-1", "task-1"));
    await store.append(entry("run-2", "task-1"));
    await store.append(entry("run-3", "task-2"));

    expect(await store.removeTask("task-1")).toHaveLength(2);
    expect((await store.list()).map((item) => item.id)).toEqual(["run-3"]);
  });

  it("retries task history deletion after a concurrent window update", async () => {
    const data = new Map<string, string>();
    let raceOnNextCas = false;
    const storage: ScheduleKvStorage = {
      read: vi.fn(async (key) => data.get(key) ?? null),
      write: vi.fn(async (key, value) => { data.set(key, value); }),
      compareAndSwap: vi.fn(async (key, expected, value) => {
        if (raceOnNextCas) {
          raceOnNextCas = false;
          const concurrent = JSON.parse(data.get(key) ?? "[]") as ScheduleHistoryEntry[];
          concurrent.push({
            version: 1, id: "run-concurrent", taskId: "task-2", scheduledAt: 2_000,
            occurredAt: 2_000, status: "delivered", source: "manual",
          });
          data.set(key, JSON.stringify(concurrent));
          return false;
        }
        if ((data.get(key) ?? null) !== expected) return false;
        if (value === null) data.delete(key);
        else data.set(key, value);
        return true;
      }),
    };
    const store = createScheduleHistoryStore(storage);
    const entry: ScheduleHistoryEntry = {
      version: 1, id: "run-1", taskId: "task-1", scheduledAt: 1_000,
      occurredAt: 1_000, status: "delivered", source: "manual",
    };
    await store.append(entry);
    raceOnNextCas = true;

    expect(await store.removeTask("task-1")).toEqual([entry]);
    expect(await store.list()).toEqual([expect.objectContaining({ id: "run-concurrent", taskId: "task-2" })]);
  });

  it("repairs a terminal run history after a crash between state and history writes", async () => {
    const { storage } = fixture();
    const store = createScheduleHistoryStore(storage);
    const first = {
      version: 1 as const, id: "claim-1", taskId: "task-1", scheduledAt: 1_000,
      occurredAt: 2_000, status: "claimed" as const, source: "scheduled" as const,
      sessionId: "session-1",
    };
    await store.append(first);
    await store.append({ ...first, status: "delivered", summary: "完成" });

    expect(await store.list()).toEqual([{ ...first, status: "delivered", summary: "完成" }]);
    await store.append({ ...first, status: "unknown", message: "stale observation" });
    expect(await store.list()).toEqual([{ ...first, status: "delivered", summary: "完成" }]);
  });

  it("recovers only existing interrupted manual runs and preserves terminal history", async () => {
    const { storage } = fixture();
    const store = createScheduleHistoryStore(storage);
    const entry: ScheduleHistoryEntry = {
      version: 1, id: "manual-run", taskId: "task-1", scheduledAt: 1_000,
      occurredAt: 1_000, status: "claimed", source: "manual", sessionId: "session-1",
    };
    await store.append(entry);
    expect(await store.recoverManualRun(entry.id, "interrupted", () => true)).toEqual(entry);
    expect(await store.recoverManualRun(entry.id, "interrupted", () => false)).toEqual({
      ...entry, status: "unknown", message: "interrupted",
    });

    const delivered = { ...entry, status: "delivered" as const, summary: "完成" };
    await store.append(delivered);
    expect(await store.append(entry)).toEqual(expect.objectContaining(delivered));
    expect(await store.recoverManualRun(entry.id, "stale", () => false)).toEqual(expect.objectContaining(delivered));

    await store.removeTask(entry.taskId);
    expect(await store.recoverManualRun(entry.id, "stale", () => false)).toBeUndefined();
    expect(await store.list()).toEqual([]);
  });

  it("removes the deleted task's scheduler claim state", async () => {
    const { data, store } = fixture();
    await store.claim("task-1", slot, 2_000);

    await store.remove("task-1");

    expect(data.has(SCHEDULE_STATE_PREFIX + "task-1")).toBe(false);
    expect(await store.load("task-1")).toBeNull();
  });
});
