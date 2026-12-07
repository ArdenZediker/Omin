import { beforeEach, describe, expect, it, vi } from "vitest";

const sendSystemNotification = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock("../app/systemNotifications", () => ({
  sendSystemNotification,
}));

import {
  describeBackgroundSubAgentNotification,
  isBackgroundSubAgentNotificationStatus,
  notifyBackgroundSubAgentOutcome,
} from "./backgroundSubAgentNotifications";

describe("background sub-agent completion notifications", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("summarizes completed expert work without exposing the full report", () => {
    const notification = describeBackgroundSubAgentNotification({
      status: "completed",
      task: "  检查\n回归风险  ",
      report: `${"x".repeat(180)}`,
      expertName: "写作专家",
    });

    expect(notification.title).toBe("后台子 Agent 已完成");
    expect(notification.body.startsWith("写作专家 · 检查 回归风险\n")).toBe(true);
    expect(notification.body.length).toBeLessThanOrEqual(200);
  });

  it("uses safe wording when an outcome is unknown", () => {
    const notification = describeBackgroundSubAgentNotification({
      status: "failed",
      task: "整理证据",
      error: "Agent Host 结果需要核对",
    });

    expect(notification.title).toBe("后台子 Agent 未完成");
    expect(notification.body).toContain("结果需要核对");
  });

  it("excludes non-terminal observation states from OS notifications", () => {
    expect(isBackgroundSubAgentNotificationStatus("completed")).toBe(true);
    expect(isBackgroundSubAgentNotificationStatus("failed")).toBe(true);
    expect(isBackgroundSubAgentNotificationStatus("interrupted")).toBe(true);
    expect(isBackgroundSubAgentNotificationStatus("outcome_unknown")).toBe(false);
    expect(isBackgroundSubAgentNotificationStatus("running")).toBe(false);
    expect(isBackgroundSubAgentNotificationStatus("queued")).toBe(false);
  });

  it("sends the notification but swallows permission failures", async () => {
    sendSystemNotification.mockRejectedValueOnce(new Error("permission denied"));

    await expect(notifyBackgroundSubAgentOutcome({
      status: "interrupted",
      task: "整理证据",
      error: "已取消",
    })).resolves.toBeUndefined();

    expect(sendSystemNotification).toHaveBeenCalledWith("后台子 Agent 已中断", expect.stringContaining("已取消"));
    expect(console.warn).toHaveBeenCalled();
  });
});
