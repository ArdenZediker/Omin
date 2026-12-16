export type AppNotification = {
  id: string;
  source: "storage" | "reminder" | "workspace" | "chat-entry";
  subject: string;
  title: string;
  message: string;
  detail: string;
  status: "active" | "acknowledged" | "resolved" | "previous";
  createdAt: number;
  updatedAt: number;
  occurrences: number;
  read: boolean;
};

export const NOTIFICATIONS_STORAGE_KEY = "omni.notifications.v1";
const listeners = new Set<() => void>();
let snapshot: AppNotification[] | undefined;

export function isUnresolvedNotification(item: AppNotification) {
  return item.status === "active" || item.status === "acknowledged";
}

function readJournal(): AppNotification[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(NOTIFICATIONS_STORAGE_KEY) ?? "[]");
    if (!Array.isArray(saved)) return [];
    return saved.filter((item): item is AppNotification => item
      && typeof item.id === "string" && typeof item.subject === "string"
      && ["storage", "reminder", "workspace", "chat-entry"].includes(item.source)
      && ["active", "acknowledged", "resolved", "previous"].includes(item.status)
      && typeof item.title === "string" && typeof item.message === "string" && typeof item.detail === "string"
      && Number.isFinite(item.createdAt) && Number.isFinite(item.updatedAt)
      && Number.isFinite(item.occurrences) && typeof item.read === "boolean");
  } catch {
    return [];
  }
}

export function getNotifications(): AppNotification[] {
  if (!snapshot) snapshot = readJournal().map((item) => isUnresolvedNotification(item) ? { ...item, status: "previous" } : item);
  return snapshot;
}

function publish(items: AppNotification[]) {
  const active = items.filter((item) => item.status === "active");
  const history = items.filter((item) => item.status !== "active").slice(0, 100);
  snapshot = [...active, ...history].sort((left, right) => right.updatedAt - left.updatedAt);
  try { localStorage.setItem(NOTIFICATIONS_STORAGE_KEY, JSON.stringify(snapshot)); } catch {}
  listeners.forEach((listener) => listener());
}

function syncJournal(event: StorageEvent) {
  if (event.key !== NOTIFICATIONS_STORAGE_KEY && event.key !== null) return;
  snapshot = readJournal();
  listeners.forEach((listener) => listener());
}

export function subscribeNotifications(listener: () => void) {
  if (!listeners.size && typeof window !== "undefined") window.addEventListener("storage", syncJournal);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size && typeof window !== "undefined") window.removeEventListener("storage", syncJournal);
  };
}

type NotificationInput = Pick<AppNotification, "id" | "source" | "subject" | "title" | "message" | "detail">;

export function reportNotification(input: NotificationInput) {
  const items = getNotifications();
  const previous = items.find((item) => item.id === input.id);
  const now = Date.now();
  const notification: AppNotification = {
    ...input,
    detail: input.detail.slice(0, 8000),
    status: "active",
    createdAt: previous?.createdAt ?? now,
    updatedAt: now,
    occurrences: (previous?.occurrences ?? 0) + 1,
    read: false,
  };
  publish([notification, ...items.filter((item) => item.id !== input.id)]);
}

export function resolveNotification(id: string) {
  const items = getNotifications();
  if (!items.some((item) => item.id === id && item.status !== "resolved")) return;
  publish(items.map((item) => item.id === id ? { ...item, status: "resolved", updatedAt: Date.now() } : item));
}

export function acknowledgeNotification(id: string) {
  const items = getNotifications();
  if (!items.some((item) => item.id === id && item.status === "active")) return;
  publish(items.map((item) => item.id === id ? { ...item, status: "acknowledged", read: true } : item));
}

export function markNotificationsRead() {
  const items = getNotifications();
  if (items.some((item) => !item.read)) publish(items.map((item) => ({ ...item, read: true })));
}

export function clearNotificationHistory() {
  publish(getNotifications().filter((item) => item.status === "active"));
}

export function storageSubject(key: string): string {
  const labels: Record<string, string> = {
    chat: "聊天与空间", memory: "记忆与摘要", automation: "定时任务",
    omni_basic_settings: "基本设置", omni_provider_configs: "模型配置",
    omni_current_model: "当前模型", omni_task_history: "任务记录",
    omni_schedule_history_v1: "定时任务运行记录", omni_model_connection_status: "模型连接状态",
  };
  if (key.startsWith("omni_schedule_")) return labels[key] ?? "定时任务状态";
  return labels[key] ?? "应用设置";
}

export function reportStorageFailure(key: string, message: string) {
  const reason = /locked|SQLITE_BUSY|database.*locked|锁定|锁住|被占用/i.test(message) ? "数据库被其他操作占用"
    : /disk.*full|not enough space|空间不足|SQLITE_FULL|磁盘.*满/i.test(message) ? "磁盘空间不足"
    : /permission|access.*denied|拒绝访问|权限|readonly|read-only|只读/i.test(message) ? "存储位置无法写入"
    : /failed to open database|no such file|cannot open|找不到.*数据库/i.test(message) ? "数据库文件无法访问"
    : /SQLITE_CORRUPT|malformed|not a database|数据库.*损坏/i.test(message) ? "数据库文件异常"
    : /SQLITE_IOERR|disk I\/O|输入\/输出错误/i.test(message) ? "磁盘读写异常"
    : "本地数据保存失败";
  reportNotification({
    id: `storage:${key}`, source: "storage", subject: key,
    title: reason, message: `${storageSubject(key)}尚未保存，请重试保存。`,
    detail: `数据项：${key}\n${message}`,
  });
}
