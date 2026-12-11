import type { ScheduledTaskRecord } from "./types";

/** Stable digest used only to reject stale schedule receipts; it is not an authorization token. */
export function scheduledTaskFingerprint(task: ScheduledTaskRecord): string {
  const source = JSON.stringify([
    task.enabled,
    task.cron,
    task.title,
    task.prompt,
    task.target,
    task.sessionId ?? null,
    task.expiresAt ?? null,
    task.skillIds ?? null,
    task.knowledgeCollectionId ?? null,
    task.knowledgeCollectionName ?? null,
    task.expertId ?? null,
    task.expertName ?? null,
    task.connectorIds ?? null,
    task.createdAt,
    // Keep the original fingerprint for already-persisted legacy reservations.
    ...(task.modelId ? [task.modelId] : []),
    ...(task.projectId ? [["projectId", task.projectId]] : []),
    ...(task.permissionMode ? [["permissionMode", task.permissionMode]] : []),
  ]);
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(source)) {
    hash ^= BigInt(byte);
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, "0");
}
