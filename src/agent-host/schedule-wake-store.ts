import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import type { ScheduledTaskWake } from "./schedule-controller";
import { scheduledTaskFingerprint } from "../chat/scheduledTaskFingerprint";
import type { ScheduledTaskRecord } from "../chat/types";

export type PendingScheduleWake = {
  wake: Omit<ScheduledTaskWake, "taskSnapshot"> & { taskSnapshot?: ScheduledTaskRecord };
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
    let parsed: Partial<ScheduleWakeSnapshot> | null;
    try {
      parsed = JSON.parse(raw) as Partial<ScheduleWakeSnapshot> | null;
    } catch {
      throw new Error("Agent Host 定时唤醒账本格式损坏");
    }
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
  if (wake.taskFingerprint !== record.fingerprint) throw new Error("Agent Host 定时唤醒记录损坏");
  if (wake.taskSnapshot !== undefined
    && (!isScheduledTaskSnapshot(wake.taskSnapshot) || wake.taskSnapshot.id !== wake.taskId
      || wake.taskSnapshot.enabled !== true
      || scheduledTaskFingerprint(wake.taskSnapshot) !== record.fingerprint)) {
    throw new Error("Agent Host 定时任务快照损坏");
  }
  return { wake: wake as ScheduledTaskWake, fingerprint: record.fingerprint };
}

function isScheduledTaskSnapshot(value: unknown): value is ScheduledTaskRecord {
  if (!value || typeof value !== "object") return false;
  const task = value as Partial<ScheduledTaskRecord>;
  return typeof task.id === "string" && task.id.length > 0
    && typeof task.title === "string" && typeof task.prompt === "string" && typeof task.cron === "string"
    && (task.modelId === undefined || typeof task.modelId === "string")
    && (task.projectId === undefined || typeof task.projectId === "string")
    && (task.target === "desktop" || task.target === "notification" || task.target === "session")
    && typeof task.enabled === "boolean"
    && typeof task.createdAt === "number" && Number.isFinite(task.createdAt)
    && typeof task.updatedAt === "number" && Number.isFinite(task.updatedAt)
    && (task.sessionId === undefined || task.sessionId === null || typeof task.sessionId === "string")
    && (task.skillIds === undefined || (Array.isArray(task.skillIds) && task.skillIds.every((id) => typeof id === "string")))
    && (task.connectorIds === undefined || (Array.isArray(task.connectorIds) && task.connectorIds.every((id) => typeof id === "string")))
    && (task.knowledgeCollectionId === undefined || task.knowledgeCollectionId === null || typeof task.knowledgeCollectionId === "string")
    && (task.knowledgeCollectionName === undefined || task.knowledgeCollectionName === null || typeof task.knowledgeCollectionName === "string")
    && (task.expertId === undefined || task.expertId === null || typeof task.expertId === "string")
    && (task.expertName === undefined || task.expertName === null || typeof task.expertName === "string")
    && (task.expiresAt === undefined || task.expiresAt === null || (typeof task.expiresAt === "number" && Number.isFinite(task.expiresAt)))
    && (task.lastRunAt === undefined || task.lastRunAt === null || (typeof task.lastRunAt === "number" && Number.isFinite(task.lastRunAt)));
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
