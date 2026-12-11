import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Bell, Check, CheckCheck, CircleAlert, Clock3, Copy, Eye, Trash2, X } from "lucide-react";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import {
  acknowledgeNotification, clearNotificationHistory, getNotifications, isUnresolvedNotification, markNotificationsRead, resolveNotification,
  subscribeNotifications, type AppNotification,
} from "../app/notificationStore";
import { getStorageWriteFailures, retryFailedStorageWrites, subscribeStorageWriteFailures } from "../app/sqliteStorage";
import type { ScheduleIssue } from "../hooks/useScheduledTasks";
import "./notificationCenter.css";

type Props = {
  issues: Record<string, ScheduleIssue>;
  onRetryReminder: (taskId: string) => Promise<void>;
  onOpenTask: (taskId: string) => void;
  onOpenWorkspace: (path: string) => Promise<void>;
};

function notificationTime(timestamp: number) {
  return new Date(timestamp).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

export default function NotificationCenter({ issues, onRetryReminder, onOpenTask, onOpenWorkspace }: Props) {
  const notifications = useSyncExternalStore(subscribeNotifications, getNotifications, getNotifications);
  const failures = useSyncExternalStore(subscribeStorageWriteFailures, getStorageWriteFailures, getStorageWriteFailures);
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<"all" | "active">("all");
  const [busy, setBusy] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState("");
  const panelRef = useRef<HTMLElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const unreadCount = notifications.filter((item) => !item.read).length;
  const entries = notifications.map((item) => {
    const unresolved = isUnresolvedNotification(item);
    const reminderIssue = item.source === "reminder" ? issues[item.subject] : undefined;
    const canRetry = unresolved && (item.source === "storage"
      ? failures.some((failure) => failure.key === item.subject)
      : reminderIssue?.code === "failed" || reminderIssue?.code === "unknown");
    const canOpenTask = unresolved && Boolean(reminderIssue);
    const canOpenWorkspace = unresolved && item.source === "workspace";
    const pending = item.status === "active" && (canRetry || canOpenTask || canOpenWorkspace);
    return { item, canRetry, canOpenTask, canOpenWorkspace, pending };
  });
  const pendingEntries = entries.filter((entry) => entry.pending);
  const visible = filter === "all" ? entries : pendingEntries;

  useEffect(() => {
    if (!open) return;
    closeRef.current?.focus();
    markNotificationsRead();
    const dismiss = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!panelRef.current?.contains(target) && !triggerRef.current?.contains(target)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", escape, true);
      triggerRef.current?.focus();
    };
  }, [open]);

  const copyDetails = async (item: AppNotification) => {
    const text = `${item.title}\n${item.message}\n${notificationTime(item.updatedAt)}\n${item.detail}`;
    try {
      if ("__TAURI_INTERNALS__" in window) await writeText(text);
      else await navigator.clipboard.writeText(text);
      setActionMessage("诊断信息已复制");
    } catch { setActionMessage("复制失败，请展开详情手动复制"); }
  };

  const retry = async (item: AppNotification) => {
    if (busy) return;
    setBusy(item.id);
    setActionMessage("");
    try {
      if (item.source === "storage") {
        const remaining = await retryFailedStorageWrites(item.subject);
        setActionMessage(remaining.some((failure) => failure.key === item.subject) ? "保存仍未成功，请查看错误详情" : "已保存到磁盘");
      } else {
        await onRetryReminder(item.subject);
      }
    } catch (error) { setActionMessage(`重试失败：${String(error)}`); }
    finally { setBusy(null); }
  };

  const openWorkspace = async (item: AppNotification) => {
    if (busy) return;
    setBusy(item.id);
    setActionMessage("");
    try {
      await onOpenWorkspace(item.subject);
      resolveNotification(item.id);
      setActionMessage("已在文件资源管理器中打开目录");
    } catch (error) { setActionMessage(`打开失败：${String(error)}`); }
    finally { setBusy(null); }
  };

  return <>
    <button ref={triggerRef} type="button" className="notification-center__trigger no-drag"
      aria-label={unreadCount ? `通知，${unreadCount} 条未读` : "通知"}
      title={unreadCount ? `通知（${unreadCount}）` : "通知"} aria-expanded={open} aria-live="polite" aria-controls={open ? panelId : undefined}
      onClick={() => setOpen((current) => !current)}>
      <Bell size={17} strokeWidth={1.8} aria-hidden="true" />
      {unreadCount > 0 && <span className="notification-center__badge">{unreadCount > 99 ? "99+" : unreadCount}</span>}
    </button>
    {open && createPortal(<section ref={panelRef} id={panelId} className="notification-center no-drag"
      role="region" aria-label="通知中心" onPointerDown={(event) => event.stopPropagation()}>
      <header className="notification-center__header">
        <h2>通知</h2>
        <button ref={closeRef} type="button" className="notification-center__icon" aria-label="关闭通知中心" onClick={() => setOpen(false)}><X size={18} /></button>
      </header>
      <div className="notification-center__toolbar">
        <div className="notification-center__filters" role="group" aria-label="通知筛选">
          <button type="button" aria-pressed={filter === "all"} onClick={() => setFilter("all")}>全部</button>
          <button type="button" aria-pressed={filter === "active"} onClick={() => setFilter("active")}>待处理{pendingEntries.length > 0 ? ` ${pendingEntries.length}` : ""}</button>
        </div>
        <button type="button" className="notification-center__icon" aria-label="全部标为已读" title="全部标为已读" disabled={!notifications.some((item) => !item.read)} onClick={markNotificationsRead}><CheckCheck size={16} /></button>
        <button type="button" className="notification-center__icon" aria-label="清除历史通知" title="清除历史通知" disabled={!notifications.some((item) => item.status !== "active")} onClick={clearNotificationHistory}><Trash2 size={16} /></button>
      </div>
      {actionMessage && <p className="notification-center__feedback" role="status">{actionMessage}</p>}
      <div className="notification-center__list">
        {visible.length === 0 ? <div className="notification-center__empty"><Bell size={26} strokeWidth={1.5} /><strong>{filter === "active" ? "暂无待处理事项" : "暂无通知"}</strong><p>保存状态和提醒异常会显示在这里</p></div> : visible.map(({ item, canRetry, canOpenTask, canOpenWorkspace, pending }) => {
          return <article key={item.id} className={`notification-center__item notification-center__item--${item.status}`}>
            <div className="notification-center__item-heading">
              {item.status === "resolved" ? <Check size={16} className="notification-center__state-icon" /> : item.status === "acknowledged" ? <Eye size={16} className="notification-center__state-icon" /> : item.status === "previous" ? <Clock3 size={16} className="notification-center__state-icon" /> : <CircleAlert size={16} className="notification-center__state-icon" />}
              <h3>{item.title}</h3>
              <span>{item.status === "active" ? (pending ? "待处理" : "未解决") : item.status === "acknowledged" ? "已知晓" : item.status === "resolved" ? "已处理" : "上次记录"}</span>
            </div>
            <p>{item.message}</p>
            {item.status === "acknowledged" && <p className="notification-center__hint">问题尚未解决。</p>}
            {item.status === "previous" && <p className="notification-center__hint">上次运行留下的诊断记录，请以当前状态为准。</p>}
            <div className="notification-center__meta"><time dateTime={new Date(item.updatedAt).toISOString()}>{notificationTime(item.updatedAt)}</time>{item.occurrences > 1 && <span>累计 {item.occurrences} 次</span>}</div>
            <details><summary>错误详情</summary><pre>{item.detail}</pre></details>
            <div className="notification-center__actions">
              {canRetry && <button type="button" disabled={busy !== null} onClick={() => void retry(item)}>{busy === item.id ? "正在重试…" : item.source === "storage" ? "重试保存" : "再次提醒"}</button>}
              {canOpenTask && <button type="button" onClick={() => { setOpen(false); onOpenTask(item.subject); }}>查看任务</button>}
              {canOpenWorkspace && <button type="button" disabled={busy !== null} onClick={() => void openWorkspace(item)}>{busy === item.id ? "正在打开…" : "打开文件夹"}</button>}
              {item.status === "active" && <button type="button" disabled={busy === item.id} onClick={() => { acknowledgeNotification(item.id); setActionMessage("已收起，可在“全部”查看"); }}>知道了，暂时收起</button>}
              <button type="button" aria-label={`复制诊断信息：${item.title}`} onClick={() => void copyDetails(item)}><Copy size={13} />复制诊断</button>
            </div>
          </article>;
        })}
      </div>
    </section>, document.body)}
  </>;
}
