import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileScheduleWakeStore } from "./schedule-wake-store";

const temporaryDirs: string[] = [];

async function createStore(): Promise<{ store: FileScheduleWakeStore; path: string }> {
  const directory = await mkdtemp(join(tmpdir(), "omni-schedule-wake-"));
  temporaryDirs.push(directory);
  const path = join(directory, "schedule-pending-wakes.json");
  return { store: new FileScheduleWakeStore(path), path };
}

afterEach(async () => {
  await Promise.all(temporaryDirs.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("FileScheduleWakeStore", () => {
  it("persists and reloads pending wakes as a snapshot", async () => {
    const { store, path } = await createStore();
    const records = [{
      wake: { taskId: "task-1", scheduledAt: 1_800_000_000_000, slotKey: "2027-01-15T09:00", taskFingerprint: "task-fingerprint" },
      fingerprint: "task-fingerprint",
    }];

    await store.save(records);

    const reopened = new FileScheduleWakeStore(path);
    await expect(reopened.load()).resolves.toEqual(records);
    const raw = await readFile(path, "utf8");
    expect(JSON.parse(raw)).toMatchObject({ version: 1, records });
  });

  it("returns an empty list before the first snapshot exists", async () => {
    await expect((await createStore()).store.load()).resolves.toEqual([]);
  });

  it("fails closed on a malformed snapshot or wake record", async () => {
    const { store } = await createStore();
    await store.save([{ wake: { taskId: "task", scheduledAt: 1, slotKey: "2027-01-15T09:00", taskFingerprint: "task-fp" }, fingerprint: "fp" }]);
    await store.save([{ wake: { taskId: "task", scheduledAt: Number.NaN, slotKey: "bad", taskFingerprint: "task-fp" }, fingerprint: "fp" }]);
    await expect(store.load()).rejects.toThrow("定时唤醒记录损坏");
  });

  it("rejects a frozen task snapshot that does not match the wake identity", async () => {
    const { store } = await createStore();
    const taskSnapshot = {
      id: "another-task", title: "任务", prompt: "执行", cron: "0 9 * * *",
      target: "desktop" as const, enabled: true, createdAt: 1, updatedAt: 1,
    };
    await store.save([{
      wake: {
        taskId: "task", scheduledAt: 1_800_000_000_000, slotKey: "2027-01-15T09:00",
        taskFingerprint: "task-fingerprint", taskSnapshot,
      },
      fingerprint: "task-fingerprint",
    }]);

    await expect(store.load()).rejects.toThrow("定时任务快照损坏");
  });
});
