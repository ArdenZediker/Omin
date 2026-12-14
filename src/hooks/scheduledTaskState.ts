import { compareAndSwapScheduleStorage, loadAppKvEntries, removeAppKvEntry, saveAppKvEntry } from "../app/sqliteStorage";
import type { ScheduleOccurrence } from "../chat/scheduledTaskCron";
import { scheduledTaskFingerprint } from "../chat/scheduledTaskFingerprint";
import type { ScheduledTaskRecord } from "../chat/types";

export type ScheduleDeliveryStatus = "claimed" | "delivered" | "failed" | "unknown";
export type ScheduleRecoveryAudit = {
  attempt: number;
  acceptanceSeq: number;
  provider: string;
  model: string;
  taskFingerprint?: string;
  toolSchemaFingerprint: string;
  systemContextFingerprint: string;
  authorization: "current-executor-policy";
};
export type ScheduleDeliveryRecord = ScheduleOccurrence & {
  version: 1;
  taskId: string;
  claimId: string;
  claimedAt: number;
  status: ScheduleDeliveryStatus;
  message?: string;
  summary?: string;
  settledAt?: number;
  /** Legacy records used the same claim ID across attempts. */
  retryToken?: string;
  /** Previous claim when this occurrence was explicitly retried. */
  retryOfClaimId?: string;
  /** Run chat created for this delivery, persisted before model execution starts. */
  sessionId?: string;
  /** Rust SQLite CAS created this claim; the UI has not yet accepted dispatch ownership. */
  hostReserved?: boolean;
  taskFingerprint?: string;
  /** Frozen configuration used only while the Host reservation is awaiting UI acceptance. */
  taskSnapshot?: ScheduledTaskRecord;
  recovery?: ScheduleRecoveryAudit;
};
export type ScheduleKvStorage = {
  read(key: string): Promise<string | null>;
  write(key: string, value: string): Promise<void>;
  remove?(key: string): Promise<void>;
  compareAndSwap?(key: string, expected: string | null, value: string | null): Promise<boolean>;
};
export const SCHEDULE_STATE_PREFIX = "omni_schedule_delivery_v1:";
const queues = new Map<string, Promise<unknown>>();

function normalizeRecoveryMessage(message: string | undefined) {
  return message === "应用在投递完成前退出，结果未知；为避免重复执行，未自动重跑。"
    || message === "应用在任务完成前退出，结果未知；为避免重复执行，未自动重跑。"
    ? "上次运行结果待确认，未自动重跑；请查看记录后决定是否重新运行。"
    : message;
}

/** Local serialization; the desktop adapter also uses a native SQLite CAS. */
function serialize<T>(key: string, action: () => Promise<T>): Promise<T> {
  const next = (queues.get(key) ?? Promise.resolve()).catch(() => undefined).then(action);
  queues.set(key, next);
  void next.finally(() => { if (queues.get(key) === next) queues.delete(key); }).catch(() => undefined);
  return next;
}

function decode(raw: string | null, taskId: string): ScheduleDeliveryRecord | null {
  if (raw === null) return null;
  const value = JSON.parse(raw) as Partial<ScheduleDeliveryRecord> | null;
  if (!value || value.version !== 1 || value.taskId !== taskId || typeof value.claimId !== "string"
    || !value.claimId || typeof value.slotKey !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value.slotKey)
    || typeof value.scheduledAt !== "number" || !Number.isFinite(value.scheduledAt)
    || typeof value.claimedAt !== "number" || !Number.isFinite(value.claimedAt)
    || !["claimed", "delivered", "failed", "unknown"].includes(value.status ?? "")
    || (value.message !== undefined && typeof value.message !== "string")
    || (value.summary !== undefined && typeof value.summary !== "string")
    || (value.settledAt !== undefined && !Number.isFinite(value.settledAt))
    || (value.retryToken !== undefined && typeof value.retryToken !== "string")
    || (value.retryOfClaimId !== undefined && typeof value.retryOfClaimId !== "string")
    || (value.sessionId !== undefined && typeof value.sessionId !== "string")
    || (value.hostReserved !== undefined && typeof value.hostReserved !== "boolean")
    || (value.taskFingerprint !== undefined && typeof value.taskFingerprint !== "string")
    || (value.taskSnapshot !== undefined && (!isScheduledTaskSnapshot(value.taskSnapshot)
      || value.taskSnapshot.id !== taskId
      || value.taskSnapshot.enabled !== true
      || !value.taskFingerprint
      || scheduledTaskFingerprint(value.taskSnapshot) !== value.taskFingerprint))
    || (value.recovery !== undefined && !isValidRecoveryAudit(value.recovery))) {
    throw new Error("提醒投递记录损坏，已停止自动投递以避免重复提醒");
  }
  return { ...value, message: normalizeRecoveryMessage(value.message) } as ScheduleDeliveryRecord;
}

export function createScheduleStateStore(storage: ScheduleKvStorage) {
  const keyOf = (taskId: string) => SCHEDULE_STATE_PREFIX + encodeURIComponent(taskId);
  const read = async (taskId: string) => decode(await storage.read(keyOf(taskId)), taskId);
  const updateActiveClaim = (record: ScheduleDeliveryRecord, update: (current: ScheduleDeliveryRecord) => ScheduleDeliveryRecord | null) => {
    const key = keyOf(record.taskId);
    return serialize(key, async () => {
      const raw = await storage.read(key);
      const current = decode(raw, record.taskId);
      if (!current || current.status !== "claimed" || current.claimId !== record.claimId
        || current.retryToken !== record.retryToken) return null;
      const next = update(current);
      if (!next) return null;
      const value = JSON.stringify(next);
      if (storage.compareAndSwap) {
        if (!await storage.compareAndSwap(key, raw, value)) return null;
      } else {
        await storage.write(key, value);
      }
      return next;
    });
  };
  return {
    load(taskId: string) { return serialize(keyOf(taskId), () => read(taskId)); },
    claim(taskId: string, occurrence: ScheduleOccurrence, now: number, retryClaimId?: string, taskFingerprint?: string) {
      return serialize(keyOf(taskId), async () => {
        const previousRaw = await storage.read(keyOf(taskId));
        const previous = decode(previousRaw, taskId);
        if (retryClaimId !== undefined) {
          // Explicit user retry uses the displayed failed/unknown claim ID.
          if (!previous || previous.claimId !== retryClaimId || !["failed", "unknown"].includes(previous.status)) {
            return { claimed: false, record: previous };
          }
          occurrence = { scheduledAt: previous.scheduledAt, slotKey: previous.slotKey };
        } else if (previous && occurrence.slotKey <= previous.slotKey) {
          // A monotonic wall-clock high water suppresses clock/time-zone rollback.
          return { claimed: false, record: previous };
        }
        const record: ScheduleDeliveryRecord = {
          version: 1,
          taskId,
          ...occurrence,
          claimId: crypto.randomUUID(),
          claimedAt: now,
          status: "claimed",
          ...(retryClaimId ? { retryOfClaimId: retryClaimId } : {}),
          ...(taskFingerprint ? { taskFingerprint } : {}),
        };
        const encoded = JSON.stringify(record);
        if (storage.compareAndSwap) {
          if (!await storage.compareAndSwap(keyOf(taskId), previousRaw, encoded)) {
            return { claimed: false, record: await read(taskId) };
          }
        } else {
          await storage.write(keyOf(taskId), encoded);
        }
        return { claimed: true, record };
      });
    },
    settle(record: ScheduleDeliveryRecord, status: Exclude<ScheduleDeliveryStatus, "claimed">, message?: string, summary?: string, recovery?: ScheduleRecoveryAudit) {
      return updateActiveClaim(record, (current) => ({
        ...current,
        status,
        message,
        summary,
        ...(recovery ? { recovery } : {}),
        settledAt: Date.now(),
      }));
    },
    reconcileUnknown(record: ScheduleDeliveryRecord, status: Exclude<ScheduleDeliveryStatus, "unknown">, message?: string, summary?: string, recovery?: ScheduleRecoveryAudit) {
      const key = keyOf(record.taskId);
      return serialize(key, async () => {
        const raw = await storage.read(key);
        const current = decode(raw, record.taskId);
        if (!current || current.status !== "unknown" || current.claimId !== record.claimId
          || current.retryToken !== record.retryToken) return null;
        const next: ScheduleDeliveryRecord = {
          ...current,
          status,
          message,
          summary,
          ...(recovery ? { recovery } : {}),
          settledAt: status === "claimed" ? undefined : Date.now(),
        };
        const value = JSON.stringify(next);
        if (storage.compareAndSwap) {
          if (!await storage.compareAndSwap(key, raw, value)) return null;
        } else {
          await storage.write(key, value);
        }
        return next;
      });
    },
    attachSession(record: ScheduleDeliveryRecord, sessionId: string) {
      return updateActiveClaim(record, (current) => ({ ...current, sessionId }));
    },
    acceptHostReservation(record: ScheduleDeliveryRecord, sessionId?: string) {
      if (!record.hostReserved || !record.taskSnapshot) return Promise.resolve(null);
      return updateActiveClaim(record, (current) => {
        if (!current.hostReserved || !current.taskSnapshot
          || current.taskFingerprint !== record.taskFingerprint
          || (sessionId && current.sessionId && current.sessionId !== sessionId)) return null;
        const {
          hostReserved: _hostReserved,
          taskSnapshot: _taskSnapshot,
          ...accepted
        } = current;
        return { ...accepted, ...(sessionId ? { sessionId } : {}) };
      });
    },
    remove(taskId: string) {
      return serialize(keyOf(taskId), async () => {
        if (storage.remove) await storage.remove(keyOf(taskId));
        else await storage.write(keyOf(taskId), "{}");
      });
    },
  };
}

export type ScheduleStateStore = ReturnType<typeof createScheduleStateStore>;
export const scheduleStateStore = createScheduleStateStore({
  async read(key) {
    if (typeof window === "undefined") throw new Error("提醒存储不可用");
    if ("__TAURI_INTERNALS__" in window) return (await loadAppKvEntries([key]))[key] ?? null;
    return localStorage.getItem(key);
  },
  async write(key, value) {
    if (typeof window === "undefined") throw new Error("提醒存储不可用");
    if ("__TAURI_INTERNALS__" in window) await saveAppKvEntry(key, value);
    else localStorage.setItem(key, value);
  },
  async remove(key) {
    if (typeof window === "undefined") throw new Error("提醒存储不可用");
    if ("__TAURI_INTERNALS__" in window) await removeAppKvEntry(key);
    else localStorage.removeItem(key);
  },
  async compareAndSwap(key, expected, value) {
    if (typeof window === "undefined") throw new Error("提醒存储不可用");
    if ("__TAURI_INTERNALS__" in window) return compareAndSwapScheduleStorage(key, expected, value);
    if (localStorage.getItem(key) !== expected) return false;
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    return true;
  },
});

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

export type ScheduleHistoryEntry = {
  version: 1;
  id: string;
  taskId: string;
  /** 计划触发时间；手动运行时等于实际运行时间。 */
  scheduledAt: number;
  occurredAt: number;
  status: ScheduleDeliveryStatus;
  message?: string;
  /** 本次运行结束时固定保存的任务回答摘要；不随会话后续问答变化。 */
  summary?: string;
  source: "scheduled" | "manual";
  /** 每次运行对应的独立聊天会话；旧记录可能没有该字段。 */
  sessionId?: string;
  recovery?: ScheduleRecoveryAudit;
};
export const SCHEDULE_HISTORY_STORAGE_KEY = "omni_schedule_history_v1";
const MAX_HISTORY_ENTRIES = 200;

function decodeHistory(raw: string | null): ScheduleHistoryEntry[] {
  if (raw === null) return [];
  const value = JSON.parse(raw) as unknown;
  if (!Array.isArray(value)) throw new Error("运行记录格式损坏");
  return value.filter((item): item is ScheduleHistoryEntry => {
    const entry = item as Partial<ScheduleHistoryEntry> | null;
    return !!entry && entry.version === 1 && typeof entry.id === "string" && typeof entry.taskId === "string"
      && typeof entry.scheduledAt === "number" && Number.isFinite(entry.scheduledAt)
      && typeof entry.occurredAt === "number" && Number.isFinite(entry.occurredAt)
      && ["claimed", "delivered", "failed", "unknown"].includes(entry.status ?? "")
      && (entry.source === "scheduled" || entry.source === "manual")
      && (entry.message === undefined || typeof entry.message === "string")
      && (entry.summary === undefined || typeof entry.summary === "string")
      && (entry.sessionId === undefined || typeof entry.sessionId === "string")
      && (entry.recovery === undefined || isValidRecoveryAudit(entry.recovery));
  }).map((entry) => ({ ...entry, message: normalizeRecoveryMessage(entry.message) }));
}

export function createScheduleHistoryStore(storage: ScheduleKvStorage) {
  const update = <T>(mutate: (previous: ScheduleHistoryEntry[]) => { next: ScheduleHistoryEntry[]; result: T }) =>
    serialize(SCHEDULE_HISTORY_STORAGE_KEY, async () => {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const previousRaw = await storage.read(SCHEDULE_HISTORY_STORAGE_KEY);
        const previous = decodeHistory(previousRaw);
        const { next, result } = mutate(previous);
        if (next === previous) return result;
        const value = JSON.stringify(next);
        if (storage.compareAndSwap) {
          if (await storage.compareAndSwap(SCHEDULE_HISTORY_STORAGE_KEY, previousRaw, value)) return result;
        } else {
          await storage.write(SCHEDULE_HISTORY_STORAGE_KEY, value);
          return result;
        }
      }
      throw new Error("运行历史正在被其他窗口更新，请重试");
    });

  return {
    list() {
      return serialize(SCHEDULE_HISTORY_STORAGE_KEY, async () =>
        decodeHistory(await storage.read(SCHEDULE_HISTORY_STORAGE_KEY)));
    },
    append(entry: ScheduleHistoryEntry) {
      return update((previous) => {
        const index = previous.findIndex((item) => item.id === entry.id);
        if (index < 0) return { next: [...previous, entry].slice(-MAX_HISTORY_ENTRIES), result: entry };
        const existing = previous[index];
        if ((entry.status === "claimed" && existing.status !== "claimed")
          || (existing.status === "delivered" && entry.status !== "delivered")
          || (existing.status === "failed" && (entry.status === "claimed" || entry.status === "unknown"))
          || (existing.status === entry.status && existing.message === entry.message
            && existing.summary === entry.summary && existing.sessionId === entry.sessionId
            && JSON.stringify(existing.recovery) === JSON.stringify(entry.recovery))) {
          return { next: previous, result: existing };
        }
        const result = { ...existing, ...entry, occurredAt: existing.occurredAt };
        return { next: previous.map((item, i) => i === index ? result : item), result };
      });
    },
    recoverManualRun(id: string, message: string, isActive: () => boolean) {
      return update<ScheduleHistoryEntry | undefined>((previous) => {
        const existing = previous.find((item) => item.id === id);
        if (existing?.source !== "manual" || existing.status !== "claimed" || isActive()) {
          return { next: previous, result: existing };
        }
        const result = { ...existing, status: "unknown" as const, message };
        return { next: previous.map((item) => item === existing ? result : item), result };
      });
    },
    async remove(entryId: string) {
      return update((previous) => ({
        next: previous.filter((item) => item.id !== entryId),
        result: undefined,
      }));
    },
    async removeTask(taskId: string) {
      return update((previous) => {
        const removed = previous.filter((item) => item.taskId === taskId);
        return { next: previous.filter((item) => item.taskId !== taskId), result: removed };
      });
    },
  };
}

function isValidRecoveryAudit(value: unknown): value is ScheduleRecoveryAudit {
  if (!value || typeof value !== "object") return false;
  const audit = value as Partial<ScheduleRecoveryAudit>;
  return Number.isInteger(audit.attempt) && (audit.attempt ?? 0) > 0
    && Number.isInteger(audit.acceptanceSeq) && (audit.acceptanceSeq ?? -1) >= 0
    && typeof audit.provider === "string" && audit.provider.length > 0
    && typeof audit.model === "string" && audit.model.length > 0
    && (audit.taskFingerprint === undefined || typeof audit.taskFingerprint === "string")
    && typeof audit.toolSchemaFingerprint === "string" && audit.toolSchemaFingerprint.length > 0
    && typeof audit.systemContextFingerprint === "string" && audit.systemContextFingerprint.length > 0
    && audit.authorization === "current-executor-policy";
}

export type ScheduleHistoryStore = ReturnType<typeof createScheduleHistoryStore>;
export const scheduleHistoryStore = createScheduleHistoryStore({
  async read(key) {
    if (typeof window === "undefined") throw new Error("提醒存储不可用");
    if ("__TAURI_INTERNALS__" in window) return (await loadAppKvEntries([key]))[key] ?? null;
    return localStorage.getItem(key);
  },
  async write(key, value) {
    if (typeof window === "undefined") throw new Error("提醒存储不可用");
    if ("__TAURI_INTERNALS__" in window) await saveAppKvEntry(key, value);
    else localStorage.setItem(key, value);
  },
  async compareAndSwap(key, expected, value) {
    if (typeof window === "undefined") throw new Error("提醒存储不可用");
    if ("__TAURI_INTERNALS__" in window) return compareAndSwapScheduleStorage(key, expected, value);
    if (localStorage.getItem(key) !== expected) return false;
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    return true;
  },
});
