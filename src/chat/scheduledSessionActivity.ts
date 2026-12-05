import type { ScheduledTaskRecord } from "./types";
import type { ScheduleHistoryEntry } from "../hooks/scheduledTaskState";

/** Latest real activity time for the parent chat session of each scheduled task. */
export function buildScheduledSessionActivityMap(
  tasks: ScheduledTaskRecord[],
  history: ScheduleHistoryEntry[],
): Map<string, number> {
  const taskById = new Map(tasks.map((task) => [task.id, task]));
  const activityBySession = new Map<string, number>();

  for (const task of tasks) {
    if (task.sessionId && typeof task.lastRunAt === "number") {
      activityBySession.set(task.sessionId, task.lastRunAt);
    }
  }

  for (const entry of history) {
    const sessionId = taskById.get(entry.taskId)?.sessionId;
    if (!sessionId) continue;
    activityBySession.set(
      sessionId,
      Math.max(activityBySession.get(sessionId) ?? -Infinity, entry.occurredAt),
    );
  }

  return activityBySession;
}
