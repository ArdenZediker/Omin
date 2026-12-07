import { sendSystemNotification } from "../app/systemNotifications";

export type BackgroundSubAgentNotificationStatus =
  | "completed"
  | "failed"
  | "interrupted";

export function isBackgroundSubAgentNotificationStatus(
  status: string,
): status is BackgroundSubAgentNotificationStatus {
  return status === "completed" || status === "failed" || status === "interrupted";
}

export function describeBackgroundSubAgentNotification(options: {
  status: BackgroundSubAgentNotificationStatus;
  task: string;
  report?: string;
  error?: string;
  expertName?: string;
}): { title: string; body: string } {
  const title = options.status === "completed"
    ? "后台子 Agent 已完成"
    : options.status === "interrupted"
      ? "后台子 Agent 已中断"
      : "后台子 Agent 未完成";
  const owner = options.expertName?.trim() || "Sub Agent";
  const task = options.task.replace(/\s+/g, " ").trim().slice(0, 80);
  const detail = options.status === "completed"
    ? (options.report?.trim() || "已返回结果，可在后台运行详情查看。").slice(0, 160)
    : (options.error?.trim() || "结果需要核对，请勿自动重跑。").slice(0, 160);
  return { title, body: `${owner} · ${task}\n${detail}` };
}

/**
 * Completion notifications are best effort: they must not turn a durable child
 * outcome into a failed dispatch just because the OS notification is denied.
 */
export async function notifyBackgroundSubAgentOutcome(
  options: Parameters<typeof describeBackgroundSubAgentNotification>[0],
): Promise<void> {
  const { title, body } = describeBackgroundSubAgentNotification(options);
  try {
    await sendSystemNotification(title, body);
  } catch (error) {
    console.warn("后台子 Agent 完成通知失败", error);
  }
}
