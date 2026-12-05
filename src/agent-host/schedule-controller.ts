import type { ScheduledTaskRecord } from "../chat/types";
import { findLatestScheduleOccurrence, findNextScheduleAt, localScheduleSlotKey } from "../chat/scheduledTaskCron";

export type ScheduledTaskWake = {
  taskId: string;
  scheduledAt: number;
  slotKey: string;
};

export interface ScheduleHostClock {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

const systemClock: ScheduleHostClock = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

const MAX_TIMEOUT_MS = 2_147_000_000;
const WAKE_RETRY_MS = 30_000;

type ScheduledTimer = {
  fingerprint: string;
  timer: unknown;
  wake: ScheduledTaskWake;
};

/** Host-owned wall-clock wakeups; delivery claims remain in SQLite CAS storage. */
export class ScheduledTaskHostController {
  private readonly timers = new Map<string, ScheduledTimer>();
  private disposed = false;

  constructor(
    private readonly publish: (wake: ScheduledTaskWake) => void,
    private readonly clock: ScheduleHostClock = systemClock,
  ) {}

  sync(tasks: ScheduledTaskRecord[]): void {
    if (this.disposed) return;
    const incoming = new Map(tasks.map((task) => [task.id, task]));
    for (const [taskId, current] of this.timers) {
      const task = incoming.get(taskId);
      if (!task || fingerprint(task) !== current.fingerprint) {
        this.clock.clearTimeout(current.timer);
        this.timers.delete(taskId);
      }
    }
    for (const task of incoming.values()) {
      if (!task.enabled || this.timers.has(task.id)) continue;
      this.arm(task);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.timers.values()) this.clock.clearTimeout(timer.timer);
    this.timers.clear();
  }

  private arm(task: ScheduledTaskRecord): void {
    const now = this.clock.now();
    let due: ReturnType<typeof findLatestScheduleOccurrence> = null;
    let nextAt: number | null = null;
    try {
      due = findLatestScheduleOccurrence(task, now);
      if (!due) nextAt = findNextScheduleAt(task, now);
    } catch {
      // Keep invalid cron visible to the UI's task validator without waking in a loop.
      return;
    }
    const wake = due ?? (nextAt !== null
      ? { scheduledAt: nextAt, slotKey: localScheduleSlotKey(new Date(nextAt)) }
      : null);
    if (!wake) return;
    const entry: ScheduledTimer = {
      fingerprint: fingerprint(task),
      timer: undefined,
      wake: { taskId: task.id, ...wake },
    };
    const delay = Math.max(1, Math.min(MAX_TIMEOUT_MS, wake.scheduledAt - now));
    entry.timer = this.clock.setTimeout(() => this.fire(task.id, entry), delay);
    this.timers.set(task.id, entry);
  }

  private fire(taskId: string, entry: ScheduledTimer): void {
    if (this.disposed || this.timers.get(taskId) !== entry) return;
    const now = this.clock.now();
    if (entry.wake.scheduledAt > now) {
      const delay = Math.max(1, Math.min(MAX_TIMEOUT_MS, entry.wake.scheduledAt - now));
      entry.timer = this.clock.setTimeout(() => this.fire(taskId, entry), delay);
      return;
    }
    // Keep retrying this wake until sync acknowledges the slot or replaces the task.
    // SQLite CAS, not the notification counter, grants delivery ownership.
    entry.timer = this.clock.setTimeout(() => this.fire(taskId, entry), WAKE_RETRY_MS);
    this.publish(entry.wake);
  }
}

function fingerprint(task: ScheduledTaskRecord): string {
  return JSON.stringify([
    task.enabled,
    task.cron,
    task.prompt,
    task.target,
    task.sessionId ?? null,
    task.expiresAt ?? null,
    task.lastRunAt ?? null,
    task.createdAt,
  ]);
}
