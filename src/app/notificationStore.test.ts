import { beforeEach, describe, expect, it, vi } from "vitest";
import { NOTIFICATIONS_STORAGE_KEY } from "./notificationStore";

describe("notificationStore", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.resetModules();
  });

  it("merges repeated failures and keeps the underlying detail", async () => {
    const store = await import("./notificationStore");
    const failure = { id: "storage:chat", source: "storage" as const, subject: "chat", title: "保存失败", message: "聊天尚未保存", detail: "SQLITE_FULL" };
    store.reportNotification(failure);
    store.reportNotification(failure);

    expect(store.getNotifications()).toEqual([expect.objectContaining({ id: "storage:chat", status: "active", occurrences: 2, detail: "SQLITE_FULL" })]);
    expect(JSON.parse(localStorage.getItem(NOTIFICATIONS_STORAGE_KEY) ?? "[]")).toHaveLength(1);
  });

  it("translates common local-storage failures to actionable causes", async () => {
    const store = await import("./notificationStore");
    store.reportStorageFailure("chat", "database is locked: SQLITE_BUSY");
    expect(store.getNotifications()[0]).toMatchObject({
      title: "数据库被其他操作占用",
      message: "聊天与空间尚未保存，请重试保存。",
    });
  });

  it("restores unresolved notices as previous-run diagnostics", async () => {
    const firstRun = await import("./notificationStore");
    firstRun.reportNotification({ id: "storage:chat", source: "storage", subject: "chat", title: "保存失败", message: "聊天尚未保存", detail: "disk unavailable" });
    vi.resetModules();
    const nextRun = await import("./notificationStore");

    expect(nextRun.getNotifications()[0]).toMatchObject({ status: "previous", detail: "disk unavailable" });
  });

  it("moves a recovered issue out of the active queue", async () => {
    const store = await import("./notificationStore");
    store.reportNotification({ id: "reminder:task-1", source: "reminder", subject: "task-1", title: "提醒失败", message: "任务未执行", detail: "access denied" });
    store.resolveNotification("reminder:task-1");

    expect(store.getNotifications()[0]).toMatchObject({ status: "resolved" });
  });

  it("acknowledges an unresolved issue without marking it resolved", async () => {
    const store = await import("./notificationStore");
    store.reportNotification({ id: "storage:chat", source: "storage", subject: "chat", title: "保存失败", message: "聊天尚未保存", detail: "disk unavailable" });
    store.acknowledgeNotification("storage:chat");

    expect(store.getNotifications()[0]).toMatchObject({ status: "acknowledged", read: true });
    store.resolveNotification("storage:chat");
    expect(store.getNotifications()[0]).toMatchObject({ status: "resolved", read: true });
  });

  it("restores an acknowledged failure as a read diagnostic on the next run", async () => {
    const firstRun = await import("./notificationStore");
    firstRun.reportStorageFailure("chat", "disk unavailable");
    firstRun.acknowledgeNotification("storage:chat");
    vi.resetModules();
    const nextRun = await import("./notificationStore");

    expect(nextRun.getNotifications()[0]).toMatchObject({ status: "previous", read: true });
  });

  it("lets users clear acknowledged issues from notification history", async () => {
    const store = await import("./notificationStore");
    store.reportStorageFailure("chat", "disk unavailable");
    store.acknowledgeNotification("storage:chat");
    store.clearNotificationHistory();

    expect(store.getNotifications()).toEqual([]);
  });

  it("raises an acknowledged issue again when the same failure recurs", async () => {
    const store = await import("./notificationStore");
    const failure = { id: "storage:chat", source: "storage" as const, subject: "chat", title: "保存失败", message: "聊天尚未保存", detail: "disk unavailable" };
    store.reportNotification(failure);
    store.acknowledgeNotification("storage:chat");
    store.reportNotification(failure);

    expect(store.getNotifications()[0]).toMatchObject({ status: "active", read: false, occurrences: 2 });
  });

  it("uses a readable cause for common SQLite failures", async () => {
    const store = await import("./notificationStore");
    store.reportStorageFailure("chat", "database is locked: SQLITE_BUSY");

    expect(store.getNotifications()[0]).toMatchObject({
      title: "数据库被其他操作占用",
      message: "聊天与空间尚未保存，请重试保存。",
    });
  });

  it("ignores compact-window notifications left by previous versions", async () => {
    localStorage.setItem("omni.notifications.v1", JSON.stringify([{
      id: "compact-window:show", source: "compact", subject: "show", title: "悬浮球未能显示",
      message: "旧版悬浮球通知", detail: "window remained hidden",
      status: "active", createdAt: 1, updatedAt: 1, occurrences: 1, read: false,
    }]));
    const store = await import("./notificationStore");
    expect(store.getNotifications()).toEqual([]);
  });
});
