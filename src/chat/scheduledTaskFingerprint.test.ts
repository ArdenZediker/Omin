import { describe, expect, it } from "vitest";
import { scheduledTaskFingerprint } from "./scheduledTaskFingerprint";
import type { ScheduledTaskRecord } from "./types";

const task: ScheduledTaskRecord = {
  id: "task", title: "任务", prompt: "执行", cron: "0 9 * * *",
  target: "session", enabled: true, createdAt: 1, updatedAt: 1,
};

describe("scheduledTaskFingerprint", () => {
  it("changes when the frozen permission mode changes", () => {
    expect(scheduledTaskFingerprint(task)).not.toBe(scheduledTaskFingerprint({ ...task, permissionMode: "danger-full-access" }));
    expect(scheduledTaskFingerprint({ ...task, permissionMode: "workspace-write" }))
      .not.toBe(scheduledTaskFingerprint({ ...task, permissionMode: "danger-full-access" }));
  });
});
