import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const storageMocks = vi.hoisted(() => ({
  failures: [] as Array<{ key: string; message: string; failedAt: number }>,
  retry: vi.fn(async () => [] as Array<{ key: string; message: string; failedAt: number }>),
}));

vi.mock("../app/sqliteStorage", () => ({
  getStorageWriteFailures: () => storageMocks.failures,
  subscribeStorageWriteFailures: () => () => undefined,
  retryFailedStorageWrites: storageMocks.retry,
}));

import { clearNotificationHistory, getNotifications, reportNotification, resolveNotification } from "../app/notificationStore";
import NotificationCenter from "./NotificationCenter";

describe("NotificationCenter", () => {
  beforeEach(() => {
    getNotifications().forEach((item) => resolveNotification(item.id));
    clearNotificationHistory();
    localStorage.clear();
    storageMocks.failures.splice(0);
    storageMocks.retry.mockReset().mockResolvedValue([]);
  });

  it("clears the unread badge when opened and retries only that data key", async () => {
    reportNotification({
      id: "storage:chat", source: "storage", subject: "chat", title: "磁盘空间不足",
      message: "聊天与空间尚未保存，请重试保存。", detail: "SQLITE_FULL",
    });
    storageMocks.failures.push({ key: "chat", message: "disk full", failedAt: Date.now() });
    storageMocks.retry.mockImplementationOnce(async (key?: string) => {
      expect(key).toBe("chat");
      storageMocks.failures.splice(0);
      resolveNotification("storage:chat");
      return [];
    });
    render(<NotificationCenter issues={{}} onRetryReminder={vi.fn(async () => undefined)} onOpenTask={vi.fn()} onOpenWorkspace={vi.fn(async () => undefined)} />);

    fireEvent.click(screen.getByRole("button", { name: "通知，1 条未读" }));
    expect(screen.getByRole("button", { name: "通知" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "待处理 1" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "通知中心" })).toHaveTextContent("磁盘空间不足");
    fireEvent.click(screen.getByRole("button", { name: "重试保存" }));

    await waitFor(() => expect(storageMocks.retry).toHaveBeenCalledWith("chat"));
    expect(screen.getByText("已保存到磁盘")).toBeInTheDocument();
    expect(screen.getByText("已处理")).toBeInTheDocument();
  });

  it("lets users remove an actionable failure from pending without losing retry or diagnostics", () => {
    reportNotification({
      id: "storage:chat", source: "storage", subject: "chat", title: "保存失败",
      message: "聊天尚未保存。", detail: "session lock timeout",
    });
    storageMocks.failures.push({ key: "chat", message: "session lock timeout", failedAt: Date.now() });
    render(<NotificationCenter issues={{}} onRetryReminder={vi.fn(async () => undefined)} onOpenTask={vi.fn()} onOpenWorkspace={vi.fn(async () => undefined)} />);

    fireEvent.click(screen.getByRole("button", { name: "通知，1 条未读" }));
    fireEvent.click(screen.getByRole("button", { name: "待处理 1" }));
    fireEvent.click(screen.getByRole("button", { name: "知道了，暂时收起" }));

    expect(screen.getByText("暂无待处理事项")).toBeInTheDocument();
    expect(screen.getByText("已收起，可在“全部”查看")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "通知" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "全部" }));
    expect(screen.getByText("保存失败")).toBeInTheDocument();
    expect(screen.getByText("已知晓")).toBeInTheDocument();
    expect(screen.getByText("问题尚未解决。")).toBeInTheDocument();
    expect(screen.queryByText("已处理")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重试保存" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "复制诊断信息：保存失败" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "清除历史通知" })).toBeEnabled();
  });

  it("shows a failure with no available recovery action only in all notifications", () => {
    reportNotification({
      id: "storage:chat", source: "storage", subject: "chat", title: "保存失败",
      message: "聊天尚未保存。", detail: "database unavailable",
    });
    render(<NotificationCenter issues={{}} onRetryReminder={vi.fn(async () => undefined)} onOpenTask={vi.fn()} onOpenWorkspace={vi.fn(async () => undefined)} />);

    fireEvent.click(screen.getByRole("button", { name: "通知，1 条未读" }));
    expect(screen.getByText("未解决")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "重试保存" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "复制诊断信息：保存失败" })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "待处理" }));
    expect(screen.getByText("暂无待处理事项")).toBeInTheDocument();
    expect(screen.queryByText("保存失败")).not.toBeInTheDocument();
  });

  it("routes actionable reminder failures to the retry handler", async () => {
    reportNotification({
      id: "reminder:task-1", source: "reminder", subject: "task-1", title: "定时提醒未确认完成",
      message: "每日复盘：系统通知未送达。", detail: "notification permission denied",
    });
    const retry = vi.fn(async () => undefined);
    render(<NotificationCenter issues={{ "task-1": { taskId: "task-1", code: "failed", message: "系统通知未送达" } }} onRetryReminder={retry} onOpenTask={vi.fn()} onOpenWorkspace={vi.fn(async () => undefined)} />);
    fireEvent.click(screen.getByRole("button", { name: /通知/ }));
    fireEvent.click(screen.getByRole("button", { name: "再次提醒" }));

    await waitFor(() => expect(retry).toHaveBeenCalledWith("task-1"));
  });

});
