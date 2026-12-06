import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import type { ScheduledTaskRecord } from "../chat/types";

export interface ScheduleTaskStore {
  load(): Promise<ScheduledTaskRecord[]>;
  save(tasks: readonly ScheduledTaskRecord[]): Promise<void>;
}

type ScheduleTaskSnapshot = {
  version: 1;
  tasks: ScheduledTaskRecord[];
};

/** Atomic, private snapshot of the latest task catalog received by Agent Host. */
export class FileScheduleTaskStore implements ScheduleTaskStore {
  constructor(private readonly filePath: string) {}

  async load(): Promise<ScheduledTaskRecord[]> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error: unknown) {
      if (isMissingFile(error)) return [];
      throw error;
    }
    let parsed: Partial<ScheduleTaskSnapshot> | null;
    try {
      parsed = JSON.parse(raw) as Partial<ScheduleTaskSnapshot> | null;
    } catch {
      throw new Error("Agent Host 定时任务快照损坏");
    }
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.tasks)
      || !isScheduleTaskCatalog(parsed.tasks)) {
      throw new Error("Agent Host 定时任务快照损坏");
    }
    return parsed.tasks;
  }

  async save(tasks: readonly ScheduledTaskRecord[]): Promise<void> {
    if (!isScheduleTaskCatalog(tasks)) throw new Error("Agent Host 定时任务快照无效");
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const temporaryPath = `${this.filePath}.${randomUUID()}.tmp`;
    const handle = await open(temporaryPath, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify({ version: 1, tasks: [...tasks] } satisfies ScheduleTaskSnapshot), "utf8");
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

function isScheduledTaskRecord(value: unknown): value is ScheduledTaskRecord {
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

function isScheduleTaskCatalog(value: readonly unknown[]): value is ScheduledTaskRecord[] {
  const ids = new Set<string>();
  for (const task of value) {
    if (!isScheduledTaskRecord(task) || ids.has(task.id)) return false;
    ids.add(task.id);
  }
  return true;
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
