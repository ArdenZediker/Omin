import type { ScheduledTaskRecord } from "../chat/types";
import { findLatestScheduleOccurrence, findNextScheduleAt, localScheduleSlotKey } from "../chat/scheduledTaskCron";
import type { PendingScheduleWake, ScheduleWakeStore } from "./schedule-wake-store";
import { scheduledTaskFingerprint } from "../chat/scheduledTaskFingerprint";
import type { ScheduleTaskStore } from "./schedule-task-store";

export type ScheduledTaskWake = {
  taskId: string;
  scheduledAt: number;
  slotKey: string;
  taskFingerprint: string;
  taskSnapshot: ScheduledTaskRecord;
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
  private pending: PendingScheduleWake[] = [];
  private hydration: Promise<void> | null = null;
  private pendingWrites: Promise<void> = Promise.resolve();
  private taskCatalogSnapshot: string | null = null;

  constructor(
    private readonly publish: (wake: ScheduledTaskWake) => void,
    private readonly clock: ScheduleHostClock = systemClock,
    private readonly store?: ScheduleWakeStore,
    private readonly taskStore?: ScheduleTaskStore,
  ) {}

  async restore(): Promise<void> {
    if (!this.taskStore || this.disposed) return;
    const tasks = await this.taskStore.load();
    this.taskCatalogSnapshot = JSON.stringify(tasks);
    await this.sync(tasks);
  }

  async sync(tasks: ScheduledTaskRecord[]): Promise<void> {
    if (this.disposed) return;
    await this.hydrate();
    if (this.disposed) return;
    const taskCatalogSnapshot = JSON.stringify(tasks);
    if (taskCatalogSnapshot !== this.taskCatalogSnapshot) {
      try {
        await this.taskStore?.save(tasks);
      } catch (error) {
        for (const current of this.timers.values()) this.clock.clearTimeout(current.timer);
        this.timers.clear();
        throw error;
      }
      this.taskCatalogSnapshot = taskCatalogSnapshot;
    }
    if (this.disposed) return;
    const incoming = new Map(tasks.map((task) => [task.id, task]));
    for (const [taskId, current] of this.timers) {
      const task = incoming.get(taskId);
      if (!task || !task.enabled || scheduledTaskFingerprint(task) !== current.fingerprint
        || (task.lastRunAt ?? -Infinity) >= current.wake.scheduledAt) {
        this.clock.clearTimeout(current.timer);
        this.timers.delete(taskId);
      }
    }
    await this.updatePending((records) => {
      const retained = records.flatMap((receipt) => {
        const task = incoming.get(receipt.wake.taskId);
        if (!task || !task.enabled || scheduledTaskFingerprint(task) !== receipt.fingerprint
          || (task.lastRunAt ?? -Infinity) >= receipt.wake.scheduledAt) return [];
        return [{
          ...receipt,
          wake: receipt.wake.taskSnapshot
            ? receipt.wake
            : { ...receipt.wake, taskSnapshot: snapshotTask(task) },
        }];
      });
      return JSON.stringify(retained) === JSON.stringify(records) ? records : retained;
    });
    for (const receipt of this.pending) {
      const task = incoming.get(receipt.wake.taskId);
      if (!task || !task.enabled || scheduledTaskFingerprint(task) !== receipt.fingerprint
        || (task.lastRunAt ?? -Infinity) >= receipt.wake.scheduledAt) continue;
      if (!this.timers.has(task.id)) this.armReceipt(receipt);
    }
    for (const task of incoming.values()) {
      if (!task.enabled || this.timers.has(task.id)) continue;
      if (this.pending.some((receipt) => receipt.wake.taskId === task.id)) continue;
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
      fingerprint: scheduledTaskFingerprint(task),
      timer: undefined,
      wake: {
        taskId: task.id,
        ...wake,
        taskFingerprint: scheduledTaskFingerprint(task),
        taskSnapshot: snapshotTask(task),
      },
    };
    const delay = Math.max(1, Math.min(MAX_TIMEOUT_MS, wake.scheduledAt - now));
    entry.timer = this.clock.setTimeout(() => this.fire(task.id, entry), delay);
    this.timers.set(task.id, entry);
  }

  private armReceipt(receipt: PendingScheduleWake): void {
    if (!receipt.wake.taskSnapshot) {
      throw new Error("持久化定时唤醒缺少任务快照");
    }
    const entry: ScheduledTimer = {
      fingerprint: receipt.fingerprint,
      timer: undefined,
      wake: receipt.wake as ScheduledTaskWake,
    };
    entry.timer = this.clock.setTimeout(() => this.fire(entry.wake.taskId, entry), 1);
    this.timers.set(entry.wake.taskId, entry);
  }

  private async fire(taskId: string, entry: ScheduledTimer): Promise<void> {
    if (this.disposed || this.timers.get(taskId) !== entry) return;
    const now = this.clock.now();
    if (entry.wake.scheduledAt > now) {
      const delay = Math.max(1, Math.min(MAX_TIMEOUT_MS, entry.wake.scheduledAt - now));
      entry.timer = this.clock.setTimeout(() => this.fire(taskId, entry), delay);
      return;
    }
    // Persist before notifying. After a Host restart sync can re-emit this exact
    // slot until SQLite-backed task state confirms it was claimed.
    try {
      await this.updatePending((records) => {
        if (this.timers.get(taskId) !== entry) return records;
        if (records.some((receipt) => receipt.wake.taskId === taskId
          && receipt.wake.slotKey === entry.wake.slotKey
          && receipt.fingerprint === entry.fingerprint)) return records;
        return [...records, { wake: entry.wake, fingerprint: entry.fingerprint }];
      });
    } catch {
      // Never publish an unpersisted wake as though it survived a restart.
      entry.timer = this.clock.setTimeout(() => this.fire(taskId, entry), WAKE_RETRY_MS);
      return;
    }
    if (this.disposed || this.timers.get(taskId) !== entry) return;
    // SQLite CAS, not the notification counter, grants delivery ownership.
    entry.timer = this.clock.setTimeout(() => this.fire(taskId, entry), WAKE_RETRY_MS);
    this.publish(entry.wake);
  }

  private async hydrate(): Promise<void> {
    if (!this.store || this.pending.length > 0) return;
    this.hydration ??= this.store.load().then((records) => { this.pending = records; });
    await this.hydration;
  }

  private updatePending(transform: (records: PendingScheduleWake[]) => PendingScheduleWake[]): Promise<void> {
    const update = this.pendingWrites.catch(() => undefined).then(async () => {
      const next = transform(this.pending);
      if (next === this.pending) return;
      await this.store?.save(next);
      this.pending = next;
    });
    this.pendingWrites = update;
    return update;
  }
}

function snapshotTask(task: ScheduledTaskRecord): ScheduledTaskRecord {
  return JSON.parse(JSON.stringify(task)) as ScheduledTaskRecord;
}
