import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScheduledTaskRecord } from "../chat/types";
import { ScheduledTaskHostController } from "./schedule-controller";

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

  it("wakes for a due slot and rearms for the next local slot when acknowledged", () => {
    const wakes: unknown[] = [];
    const controller = new ScheduledTaskHostController((wake) => wakes.push(wake));
    controller.sync([task()]);
    expect(wakes).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(wakes).toEqual([{ taskId: "task", scheduledAt: base, slotKey: "2026-10-25T09:00" }]);
    vi.setSystemTime(base + 1);
    controller.sync([task({ lastRunAt: base })]);
    vi.advanceTimersByTime(24 * 60 * 60_000 - 1);
    expect(wakes).toHaveLength(2);
    expect(wakes[1]).toEqual({ taskId: "task", scheduledAt: new Date(2026, 9, 26, 9).getTime(), slotKey: "2026-10-26T09:00" });
    controller.dispose();
  });

  it("replaces changed tasks and does not wake disabled or invalid schedules", () => {
    const wakes: unknown[] = [];
    const controller = new ScheduledTaskHostController((wake) => wakes.push(wake));
    controller.sync([task({ cron: "0 10 * * *" })]);
    controller.sync([task({ cron: "0 10 * * *", prompt: "changed" })]);
    vi.advanceTimersByTime(30_000);
    expect(wakes).toEqual([]);
    controller.sync([task({ enabled: false })]);
    vi.advanceTimersByTime(30_000);
    expect(wakes).toEqual([]);
    controller.sync([{ ...task(), cron: "invalid" }]);
    vi.advanceTimersByTime(30_000);
    expect(wakes).toEqual([]);
    controller.dispose();
  });

  it("retries a future slot until its claim is acknowledged, then stops retrying it", () => {
    vi.setSystemTime(base - 10_000);
    const publish = vi.fn();
    const controller = new ScheduledTaskHostController(publish);
    controller.sync([task()]);

    vi.advanceTimersByTime(10_000);
    expect(publish).toHaveBeenCalledExactlyOnceWith({ taskId: "task", scheduledAt: base, slotKey: "2026-10-25T09:00" });
    controller.sync([task()]);
    vi.advanceTimersByTime(30_000);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish.mock.calls[1]).toEqual(publish.mock.calls[0]);

    controller.sync([task({ lastRunAt: base })]);
    vi.advanceTimersByTime(60_000);
    expect(publish).toHaveBeenCalledTimes(2);
    controller.dispose();
  });
});
