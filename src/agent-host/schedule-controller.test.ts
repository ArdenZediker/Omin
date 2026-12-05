import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScheduledTaskRecord } from "../chat/types";
import { ScheduledTaskHostController } from "./schedule-controller";
import type { PendingScheduleWake, ScheduleWakeStore } from "./schedule-wake-store";
import type { ScheduleTaskStore } from "./schedule-task-store";
import { scheduledTaskFingerprint } from "../chat/scheduledTaskFingerprint";

const base = new Date(2026, 9, 25, 9, 0).getTime();
function task(extra: Partial<ScheduledTaskRecord> = {}): ScheduledTaskRecord {
  return {
    id: "task", title: "任务", prompt: "执行", cron: "0 9 * * *",
    target: "desktop", enabled: true, createdAt: base - 60_000,
    updatedAt: base - 60_000, ...extra,
  };
}

describe("ScheduledTaskHostController", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(base); });
  afterEach(() => { vi.useRealTimers(); });

  it("wakes for a due slot and rearms for the next local slot when acknowledged", async () => {
    const wakes: unknown[] = [];
    const controller = new ScheduledTaskHostController((wake) => wakes.push(wake));
    await controller.sync([task()]);
    expect(wakes).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(wakes).toEqual([{
      taskId: "task", scheduledAt: base, slotKey: "2026-10-25T09:00",
      taskFingerprint: scheduledTaskFingerprint(task()),
      taskSnapshot: task(),
    }]);
    vi.setSystemTime(base + 1);
    await controller.sync([task({ lastRunAt: base })]);
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000 - 1);
    expect(wakes).toHaveLength(2);
    expect(wakes[1]).toMatchObject({
      taskId: "task", scheduledAt: new Date(2026, 9, 26, 9).getTime(), slotKey: "2026-10-26T09:00",
      taskFingerprint: scheduledTaskFingerprint(task()),
    });
    controller.dispose();
  });

  it("replaces changed tasks and does not wake disabled or invalid schedules", async () => {
    const wakes: unknown[] = [];
    const controller = new ScheduledTaskHostController((wake) => wakes.push(wake));
    await controller.sync([task({ cron: "0 10 * * *" })]);
    await controller.sync([task({ cron: "0 10 * * *", prompt: "changed" })]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(wakes).toEqual([]);
    await controller.sync([task({ enabled: false })]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(wakes).toEqual([]);
    await controller.sync([{ ...task(), cron: "invalid" }]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(wakes).toEqual([]);
    controller.dispose();
  });

  it("retries a future slot until its claim is acknowledged, then stops retrying it", async () => {
    vi.setSystemTime(base - 10_000);
    const publish = vi.fn();
    const controller = new ScheduledTaskHostController(publish);
    await controller.sync([task()]);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(publish).toHaveBeenCalledExactlyOnceWith({
      taskId: "task", scheduledAt: base, slotKey: "2026-10-25T09:00",
      taskFingerprint: scheduledTaskFingerprint(task()),
      taskSnapshot: task(),
    });
    await controller.sync([task()]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish.mock.calls[1]).toEqual(publish.mock.calls[0]);

    await controller.sync([task({ lastRunAt: base })]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(publish).toHaveBeenCalledTimes(2);
    controller.dispose();
  });

  it("restores an unacknowledged due slot after Host reconstruction", async () => {
    vi.setSystemTime(base - 10_000);
    let persisted: PendingScheduleWake[] = [];
    const store: ScheduleWakeStore = {
      async load() { return persisted; },
      async save(records) { persisted = [...records]; },
    };
    const firstWakes: unknown[] = [];
    const first = new ScheduledTaskHostController((wake) => firstWakes.push(wake), undefined, store);
    await first.sync([task()]);
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(firstWakes).toHaveLength(1));
    expect(persisted).toHaveLength(1);
    first.dispose();

    const resumedWakes: unknown[] = [];
    const resumed = new ScheduledTaskHostController((wake) => resumedWakes.push(wake), undefined, store);
    await resumed.sync([task()]);
    await vi.advanceTimersByTimeAsync(1);
    expect(resumedWakes).toEqual([{
      taskId: "task", scheduledAt: base, slotKey: "2026-10-25T09:00",
      taskFingerprint: scheduledTaskFingerprint(task()),
      taskSnapshot: task(),
    }]);
    expect(persisted).toHaveLength(1);

    await resumed.sync([task({ lastRunAt: base })]);
    expect(persisted).toHaveLength(0);
    resumed.dispose();
  });

  it("upgrades legacy wake receipts with the exact matching task snapshot before replay", async () => {
    vi.setSystemTime(base + 1);
    const legacyWake = {
      taskId: "task", scheduledAt: base, slotKey: "2026-10-25T09:00",
      taskFingerprint: scheduledTaskFingerprint(task()),
    };
    let persisted: PendingScheduleWake[] = [{ wake: legacyWake, fingerprint: legacyWake.taskFingerprint }];
    const store: ScheduleWakeStore = {
      async load() { return persisted; },
      async save(records) { persisted = [...records]; },
    };
    const publish = vi.fn();
    const controller = new ScheduledTaskHostController(publish, undefined, store);

    await controller.sync([task()]);
    expect(persisted[0]?.wake.taskSnapshot).toEqual(task());
    await vi.advanceTimersByTimeAsync(1);
    expect(publish).toHaveBeenCalledWith({ ...legacyWake, taskSnapshot: task() });

    controller.dispose();
  });

  it("restores task schedules from the durable catalog before the UI sends another sync", async () => {
    vi.setSystemTime(base - 10_000);
    let savedTasks: ScheduledTaskRecord[] = [];
    const taskStore: ScheduleTaskStore = {
      async load() { return savedTasks; },
      async save(tasks) { savedTasks = [...tasks]; },
    };
    const initial = new ScheduledTaskHostController(vi.fn(), undefined, undefined, taskStore);
    await initial.sync([task()]);
    expect(savedTasks).toEqual([task()]);
    initial.dispose();

    vi.setSystemTime(base + 1);
    const publish = vi.fn();
    const resumed = new ScheduledTaskHostController(publish, undefined, undefined, taskStore);
    await resumed.restore();
    await vi.advanceTimersByTimeAsync(1);

    expect(publish).toHaveBeenCalledWith({
      taskId: "task", scheduledAt: base, slotKey: "2026-10-25T09:00",
      taskFingerprint: scheduledTaskFingerprint(task()), taskSnapshot: task(),
    });
    resumed.dispose();
  });

  it("disarms existing timers when an updated task catalog cannot be persisted", async () => {
    vi.setSystemTime(base - 10_000);
    let failSave = false;
    const taskStore: ScheduleTaskStore = {
      async load() { return []; },
      async save() {
        if (failSave) throw new Error("disk full");
      },
    };
    const publish = vi.fn();
    const controller = new ScheduledTaskHostController(publish, undefined, undefined, taskStore);
    await controller.sync([task()]);
    failSave = true;

    await expect(controller.sync([task({ skillIds: ["new-skill"] })])).rejects.toThrow("disk full");
    await vi.advanceTimersByTimeAsync(20_000);

    expect(publish).not.toHaveBeenCalled();
    controller.dispose();
  });

  it("discards the persisted wake when the task was edited or disabled", async () => {
    const wake = { taskId: "task", scheduledAt: base, slotKey: "2026-10-25T09:00" };
    let persisted: PendingScheduleWake[] = [{
      wake: { ...wake, taskFingerprint: scheduledTaskFingerprint(task()) },
      fingerprint: scheduledTaskFingerprint(task()),
    }];
    const store: ScheduleWakeStore = {
      async load() { return persisted; },
      async save(records) { persisted = [...records]; },
    };
    const resumed = new ScheduledTaskHostController(vi.fn(), undefined, store);
    await resumed.sync([task({ enabled: false })]);
    expect(persisted).toHaveLength(0);
    resumed.dispose();
  });
});
