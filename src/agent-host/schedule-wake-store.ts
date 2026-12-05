import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import type { ScheduledTaskWake } from "./schedule-controller";

export type PendingScheduleWake = {
  wake: ScheduledTaskWake;
  fingerprint: string;
};

export interface ScheduleWakeStore {
  load(): Promise<PendingScheduleWake[]>;
  save(records: readonly PendingScheduleWake[]): Promise<void>;
}

type ScheduleWakeSnapshot = {
  version: 1;
  records: PendingScheduleWake[];
};

/** Atomic, fsynced snapshot for due wake receipts that the UI has not acknowledged yet. */
export class FileScheduleWakeStore implements ScheduleWakeStore {
  constructor(private readonly filePath: string) {}

  async load(): Promise<PendingScheduleWake[]> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error: unknown) {
      if (isMissingFile(error)) return [];
      throw error;
    }
    const parsed = JSON.parse(raw) as Partial<ScheduleWakeSnapshot> | null;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.records)) {
      throw new Error("Agent Host 定时唤醒账本格式损坏");
    }
    return parsed.records.map(decodePendingWake);
  }

  async save(records: readonly PendingScheduleWake[]): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const temporaryPath = `${this.filePath}.${randomUUID()}.tmp`;
    const handle = await open(temporaryPath, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify({ version: 1, records: [...records] } satisfies ScheduleWakeSnapshot), "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await rename(temporaryPath, this.filePath);
    } catch (error: unknown) {
      await rm(temporaryPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}

function decodePendingWake(value: unknown): PendingScheduleWake {
  if (!value || typeof value !== "object") throw new Error("Agent Host 定时唤醒记录损坏");
  const record = value as Partial<PendingScheduleWake>;
  const wake = record.wake as Partial<ScheduledTaskWake> | undefined;
  if (!wake || typeof wake.taskId !== "string" || !wake.taskId
    || typeof wake.scheduledAt !== "number" || !Number.isFinite(wake.scheduledAt)
    || typeof wake.slotKey !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(wake.slotKey)
    || typeof wake.taskFingerprint !== "string" || !wake.taskFingerprint
    || typeof record.fingerprint !== "string" || !record.fingerprint) {
    throw new Error("Agent Host 定时唤醒记录损坏");
  }
  return { wake: wake as ScheduledTaskWake, fingerprint: record.fingerprint };
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
