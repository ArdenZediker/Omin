import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ScheduledTaskRecord } from "../chat/types";
import { FileScheduleTaskStore } from "./schedule-task-store";

const temporaryDirs: string[] = [];

async function createStore(): Promise<{ store: FileScheduleTaskStore; path: string }> {
  const directory = await mkdtemp(join(tmpdir(), "omni-schedule-tasks-"));
  temporaryDirs.push(directory);
  const path = join(directory, "schedule-tasks.json");
  return { store: new FileScheduleTaskStore(path), path };
}

afterEach(async () => {
  await Promise.all(temporaryDirs.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function task(extra: Partial<ScheduledTaskRecord> = {}): ScheduledTaskRecord {
  return {
    id: "task-1", title: "任务", prompt: "执行", cron: "0 9 * * *",
    target: "session", sessionId: "session-1", enabled: true,
    skillIds: ["skill-a"], connectorIds: ["connector-a"],
    createdAt: 1_800_000_000_000, updatedAt: 1_800_000_000_000,
    ...extra,
  };
}

describe("FileScheduleTaskStore", () => {
  it("atomically persists the latest complete schedule catalog", async () => {
    const { store, path } = await createStore();
    const tasks = [task(), task({ id: "disabled-task", enabled: false })];

    await store.save(tasks);

    await expect(new FileScheduleTaskStore(path).load()).resolves.toEqual(tasks);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ version: 1, tasks });
  });

  it("returns an empty catalog before the first sync", async () => {
    await expect((await createStore()).store.load()).resolves.toEqual([]);
  });

  it("fails closed when the snapshot is malformed", async () => {
    const { store, path } = await createStore();
    await store.save([task()]);
    await writeFile(path, JSON.stringify({ version: 1, tasks: [task({ id: "" })] }), "utf8");
    await expect(store.load()).rejects.toThrow("定时任务快照损坏");
  });

  it("rejects duplicate task identities", async () => {
    const { store } = await createStore();
    await expect(store.save([task(), task()])).rejects.toThrow("任务快照无效");
  });
});
