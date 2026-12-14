import { useCallback, useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  rehydrateAgentHostProviders,
  startAgentHost,
  subscribeAgentHostScheduleDue,
  subscribeAgentHostStatus,
  syncAgentHostSchedules,
} from "../app/agentHostClient";
import type { AgentHostScheduleWake } from "../app/agentHostClient";
import type { PermissionMode } from "../chat/permissionMode";
import type { ScheduledTaskRecord } from "../chat/types";
import type { ChatImage } from "../adapters/types";
import { findLatestScheduleOccurrence } from "../chat/scheduledTaskCron";
import { scheduledTaskFingerprint } from "../chat/scheduledTaskFingerprint";
import { ScheduledTaskSetupError } from "../chat/scheduledTaskResources";
import { scheduleHistoryStore, scheduleStateStore,
  type ScheduleDeliveryRecord, type ScheduleDeliveryStatus, type ScheduleHistoryEntry, type ScheduleRecoveryAudit, type ScheduleStateStore } from "./scheduledTaskState";

export type ScheduleIssue = {
  taskId: string;
  code: "invalid" | "storage" | "unavailable" | "failed" | "unknown";
  message: string;
  slotKey?: string;
};

export type ScheduledReminderActions = {
  setDraft: (draft: string, images?: ChatImage[]) => Promise<void>;
  /** Must actually request/send a system notification; reject on permission/delivery failure. */
  sendSystemNotification?: (title: string, body: string) => Promise<void>;
  /** Select and open the named session, then place the prompt only in that session.
   * Reject a deleted session; never fall back to whichever session happens to be active. */
  openSessionReminder?: (sessionId: string, draft: string) => Promise<void>;
  /** 指定会话投递时直接在该会话执行一轮模型回复；未传时退回 openSessionReminder。 */
  runScheduledSessionTurn?: (sessionId: string, prompt: string, options?: {
    background?: boolean;
    scheduledTaskRun?: boolean;
    runId?: string;
    modelId?: string;
    projectId?: string;
    permissionMode?: PermissionMode;
    skillIds?: string[];
    knowledgeCollectionId?: string | null;
    knowledgeCollectionName?: string | null;
    expertId?: string | null;
    expertName?: string | null;
    connectorIds?: string[];
    resumePromptId?: string;
    taskFingerprint?: string;
  }) => Promise<string | void>;
  readScheduledRunOutcome?: (sessionId: string, runId: string) => Promise<{
    status: "queued" | "running" | "completed" | "failed" | "interrupted" | "outcome_unknown";
    promptId?: string;
    source?: "chat" | "scheduled" | "subagent" | "expert-team";
    report?: string;
    error?: string;
    recovery?: ScheduleRecoveryAudit;
  } | null>;
  /** 为一次任务运行创建独立聊天会话；返回 null 表示创建失败。 */
  createScheduledRunSession?: (input: {
    taskId: string;
    taskTitle: string;
    scheduledAt: number;
    source: "scheduled" | "manual";
    projectId?: string;
    taskSessionId?: string | null;
  }) => string | null;
  openChat?: (focusInput?: boolean) => Promise<void>;
  notify?: (title: string, body: string) => void | Promise<void>;
};

export type UseScheduledTasksArgs = {
  scheduledTasks: ScheduledTaskRecord[];
  setScheduledTasks: React.Dispatch<React.SetStateAction<ScheduledTaskRecord[]>>;
  desktopActions: ScheduledReminderActions;
  ready?: boolean;
  /** In a browser preview explicitly pass true; Tauri owner is derived from label=main. */
  isOwner?: boolean;
  onIssue?: (issue: ScheduleIssue) => void;
  stateStore?: ScheduleStateStore;
};

type DeleteTaskRecords = (
  taskId: string,
  finish?: (records: ScheduleHistoryEntry[]) => void | Promise<void>,
) => Promise<ScheduleHistoryEntry[]>;

let activeOwner: symbol | null = null;
const inFlightTasks = new Set<string>();
const inFlightManualRuns = new Set<string>();
const deletingTasks = new Set<string>();

function mayOwnScheduling(explicit?: boolean): boolean {
  if (explicit === false || typeof window === "undefined") return false;
  if (!("__TAURI_INTERNALS__" in window)) return explicit === true;
  try { return getCurrentWindow().label === "main"; } catch { return false; }
}

function deliveryFor(task: ScheduledTaskRecord, actions: ScheduledReminderActions): () => Promise<string | void> {
  switch (task.target) {
    case "desktop": return () => actions.setDraft(task.prompt);
    case "notification": {
      if (!actions.sendSystemNotification) throw new Error("系统通知尚未接通，提醒未投递");
      return () => actions.sendSystemNotification!(task.title, task.prompt);
    }
    case "session": {
      if (!task.sessionId) {
        if (actions.createScheduledRunSession && actions.runScheduledSessionTurn) {
          // 每次运行都会先创建独立会话；这里只是占位，实际 sessionId 由调用方注入。
          return () => { throw new Error("运行会话创建失败"); };
        }
        throw new Error("提醒未指定会话，不能投递到当前会话");
      }
      if (actions.runScheduledSessionTurn) {
        return () => actions.runScheduledSessionTurn!(task.sessionId!, task.prompt, {
          ...(task.modelId !== undefined ? { modelId: task.modelId } : {}),
          ...(task.projectId !== undefined ? { projectId: task.projectId } : {}),
          ...(task.permissionMode !== undefined ? { permissionMode: task.permissionMode } : {}),
          ...(task.skillIds !== undefined ? { skillIds: task.skillIds } : {}),
          ...(task.knowledgeCollectionId !== undefined ? { knowledgeCollectionId: task.knowledgeCollectionId } : {}),
          ...(task.knowledgeCollectionName !== undefined ? { knowledgeCollectionName: task.knowledgeCollectionName } : {}),
          ...(task.expertId !== undefined ? { expertId: task.expertId } : {}),
          ...(task.expertName !== undefined ? { expertName: task.expertName } : {}),
          ...(task.connectorIds !== undefined ? { connectorIds: task.connectorIds } : {}),
        });
      }
      if (!actions.openSessionReminder) throw new Error("会话提醒尚未接通，提醒未投递");
      return () => actions.openSessionReminder!(task.sessionId!, task.prompt);
    }
    default: throw new Error("不支持的提醒目标");
  }
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

function compactRunSummary(value: string | void): string | undefined {
  if (!value) return undefined;
  const compact = value
    .replace(/<omni_(summary|memory)\b[^>]*>[\s\S]*?(?:<\/omni_\1\s*>|$)/gi, " ")
    .replace(/<\/?omni_[^>]*>/gi, " ")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[>#*_`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!compact) return undefined;
  return compact.length > 360 ? `${compact.slice(0, 359).trimEnd()}…` : compact;
}

export function useScheduledTasks(args: UseScheduledTasksArgs) {
  const current = useRef(args);
  current.current = args;
  const [issues, setIssues] = useState<Record<string, ScheduleIssue>>({});
  const [deliveries, setDeliveries] = useState<Record<string, ScheduleDeliveryRecord>>({});
  const [runningTaskIds, setRunningTaskIds] = useState<string[]>([]);
  const [history, setHistory] = useState<Record<string, ScheduleHistoryEntry>>({});
  const [historyHydrated, setHistoryHydrated] = useState(false);
  const [runSessionIds, setRunSessionIds] = useState<string[]>([]);
  const [runSessionTasks, setRunSessionTasks] = useState<Record<string, { taskId: string; source: "scheduled" | "manual"; scheduledAt: number }>>({});
  const retryRef = useRef<(taskId: string) => Promise<void>>(async () => undefined);
  const runNowRef = useRef<(taskId: string) => Promise<void>>(async () => undefined);
  const deleteTaskRecordsRef = useRef<DeleteTaskRecords>(async () => []);
  const syncHostRef = useRef<(() => void) | null>(null);
  const isOwner = mayOwnScheduling(args.isOwner);
  const ready = args.ready ?? true;
  const store = args.stateStore ?? scheduleStateStore;

  useEffect(() => {
    if (!isOwner || !ready || !historyHydrated) return;
    const token = Symbol("schedule-owner");
    let cancelled = false;
    let ticking = false;
    const hostActiveTasks = new Set<string>();
    const published = new Map<string, string>();
    const owns = () => !cancelled && activeOwner === token;
    const report = (issue: ScheduleIssue) => {
      if (!owns()) return;
      const signature = JSON.stringify(issue);
      if (published.get(issue.taskId) === signature) return;
      published.set(issue.taskId, signature);
      setIssues((old) => ({ ...old, [issue.taskId]: issue }));
      current.current.onIssue?.(issue);
    };
    const clearIssue = (id: string) => {
      if (!owns()) return;
      published.delete(id);
      setIssues((old) => {
        if (!(id in old)) return old;
        const next = { ...old }; delete next[id]; return next;
      });
    };
    const showRecord = (record: ScheduleDeliveryRecord | null) => {
      if (!record || !owns()) return;
      setDeliveries((old) => ({ ...old, [record.taskId]: record }));
      current.current.setScheduledTasks((old) => {
        const item = old.find((task) => task.id === record.taskId);
        if (!item) return old;
        // A Host reservation proves the slot was claimed, not that delivery or
        // model execution settled. Advancing lastRunAt here would make Host
        // discard its durable wake before the UI accepts or settles the run.
        if (record.status === "claimed") return old;
        const lastRunAt = Math.max(item.lastRunAt ?? -Infinity, record.scheduledAt);
        const shouldDisable = record.status === "delivered" && typeof item.expiresAt === "number"
          && item.expiresAt >= record.scheduledAt && item.expiresAt - record.scheduledAt < 60_000;
        const enabled = item.enabled && !shouldDisable;
        if (item.lastRunAt === lastRunAt && item.enabled === enabled) return old;
        return old.map((task) => task.id === item.id ? { ...task, lastRunAt, enabled } : task);
      });
      if (record.status === "claimed" && record.hostReserved) {
        clearIssue(record.taskId);
      } else if (record.status === "claimed" || record.status === "unknown") {
        report({ taskId: record.taskId, code: "unknown", slotKey: record.slotKey,
          message: record.message ?? "上次运行结果待确认，可查看记录后重新运行；后续仍按计划执行。" });
      } else if (record.status === "failed") {
        report({ taskId: record.taskId, code: "failed", slotKey: record.slotKey,
          message: record.message ?? "提醒投递失败；不会自动重复，可手动再提醒。" });
      } else {
        clearIssue(record.taskId);
      }
    };

    const recordHistory = async (input: {
      id?: string; taskId: string; scheduledAt: number; occurredAt?: number; status: ScheduleDeliveryStatus; message?: string; summary?: string; source: "scheduled" | "manual"; sessionId?: string; recovery?: ScheduleRecoveryAudit;
    }) => {
      const entry: ScheduleHistoryEntry = {
        version: 1,
        id: input.id ?? crypto.randomUUID(),
        taskId: input.taskId,
        scheduledAt: input.scheduledAt,
        occurredAt: input.occurredAt ?? Date.now(),
        status: input.status,
        message: input.message,
        summary: input.summary,
        source: input.source,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.recovery ? { recovery: input.recovery } : {}),
      };
      let saved;
      try { saved = await scheduleHistoryStore.append(entry); }
      catch (error) {
        report({ taskId: entry.taskId, code: "storage", message: `运行历史保存失败：${errorText(error)}` });
        return false;
      }
      if (!owns()) return true;
      setHistory((old) => JSON.stringify(old[saved.id]) === JSON.stringify(saved) ? old : { ...old, [saved.id]: saved });
      if (saved.sessionId) {
        const sessionId = saved.sessionId;
        setRunSessionIds((ids) => ids.includes(sessionId) ? ids : [...ids, sessionId]);
        setRunSessionTasks((items) => items[sessionId] ? items : { ...items, [sessionId]: {
          taskId: saved.taskId, source: saved.source, scheduledAt: saved.scheduledAt,
        } });
      }
      return true;
    };

    const projectDelivery = (record: ScheduleDeliveryRecord) => recordHistory({
      id: record.claimId,
      taskId: record.taskId,
      scheduledAt: record.scheduledAt,
      occurredAt: record.claimedAt,
      status: record.status,
      message: record.message,
      summary: record.summary,
      source: "scheduled",
      sessionId: record.sessionId,
      recovery: record.recovery,
    });

    const attempt = async (task: ScheduledTaskRecord, retryClaimId?: string) => {
      if (!owns() || inFlightTasks.has(task.id) || deletingTasks.has(task.id)) return;
      inFlightTasks.add(task.id);
      let hostActive = false;
      const markRunning = () => setRunningTaskIds((ids) => ids.includes(task.id) ? ids : [...ids, task.id]);
      try {
        let previous: ScheduleDeliveryRecord | null;
        try { previous = await store.load(task.id); }
        catch (error) { report({ taskId: task.id, code: "storage", message: `无法读取提醒状态：${errorText(error)}` }); return; }
        if (!owns()) return;
        if (previous?.status === "unknown" && previous.sessionId && current.current.desktopActions.readScheduledRunOutcome) {
          try {
            const outcome = await current.current.desktopActions.readScheduledRunOutcome(previous.sessionId, previous.claimId);
            if (!owns()) return;
            if (outcome?.status === "running") {
              hostActive = true;
              markRunning();
              showRecord(previous);
              clearIssue(task.id);
              return;
            }
            if (outcome?.status === "queued") {
              if (!previous.message?.startsWith("定时运行恢复未能确认：")
                && outcome.promptId && outcome.source === "scheduled"
                && previous.taskFingerprint === scheduledTaskFingerprint(task)
                && task.target === "session" && current.current.desktopActions.runScheduledSessionTurn) {
                const reconciled = await store.reconcileUnknown(previous, "claimed");
                if (!reconciled) return;
                previous = reconciled;
              } else {
                showRecord(previous);
                return;
              }
            }
            if (outcome?.status === "completed" || outcome?.status === "failed") {
              const reconciled = await store.reconcileUnknown(previous, outcome.status === "completed" ? "delivered" : "failed",
                outcome.error, compactRunSummary(outcome.report), outcome.recovery);
              if (!reconciled) return;
              previous = reconciled;
              showRecord(previous);
              await projectDelivery(previous);
              if (retryClaimId && previous.status === "delivered") return;
            }
          } catch (error) {
            report({ taskId: task.id, code: "unavailable", message: `暂时无法核对上次运行结果：${errorText(error)}` });
            if (retryClaimId) return;
          }
        }
        let hostReservationRecord: ScheduleDeliveryRecord | null = null;
        if (previous?.status === "claimed" && previous.hostReserved) {
          // Both live wakeups and the startup/periodic sweep consume the same
          // persisted claim. An event is only a wakeup, never delivery authority.
          const latest = current.current.scheduledTasks.find((item) => item.id === task.id);
          if (retryClaimId || !latest?.enabled || !previous.taskSnapshot
            || previous.scheduledAt > Date.now()
            || scheduledTaskFingerprint(latest) !== previous.taskFingerprint) return;
          showRecord(previous);
          try { deliveryFor(latest, current.current.desktopActions); }
          catch (error) { report({ taskId: task.id, code: "unavailable", message: errorText(error) }); return; }
          hostReservationRecord = previous;
        }
        if (previous?.status === "claimed" && !hostReservationRecord) {
          if (previous.sessionId && current.current.desktopActions.readScheduledRunOutcome) {
            let resumeAttempted = false;
            try {
              const outcome = await current.current.desktopActions.readScheduledRunOutcome(previous.sessionId, previous.claimId);
              if (!owns()) return;
              if (outcome?.status === "queued") {
                if (!outcome.promptId || outcome.source !== "scheduled"
                  || previous.taskFingerprint !== scheduledTaskFingerprint(task)
                  || task.target !== "session" || !current.current.desktopActions.runScheduledSessionTurn) {
                  const message = "待执行输入与当前定时任务配置不一致，已停止自动恢复；请核对运行历史后手动重试。";
                  const reconciled = await store.settle(previous, "unknown", message);
                  if (!reconciled) return;
                  previous = reconciled;
                  await projectDelivery(reconciled);
                  report({ taskId: task.id, code: "unknown", slotKey: previous.slotKey, message });
                  return;
                }
                resumeAttempted = true;
                markRunning();
                const resumed = await current.current.desktopActions.runScheduledSessionTurn(
                  previous.sessionId,
                  task.prompt,
                  {
                    background: true,
                    scheduledTaskRun: true,
                    runId: previous.claimId,
                    resumePromptId: outcome.promptId,
                    taskFingerprint: previous.taskFingerprint,
                    ...(task.modelId !== undefined ? { modelId: task.modelId } : {}),
                    ...(task.projectId !== undefined ? { projectId: task.projectId } : {}),
                    ...(task.permissionMode !== undefined ? { permissionMode: task.permissionMode } : {}),
                    ...(task.skillIds !== undefined ? { skillIds: task.skillIds } : {}),
                    ...(task.knowledgeCollectionId !== undefined ? { knowledgeCollectionId: task.knowledgeCollectionId } : {}),
                    ...(task.knowledgeCollectionName !== undefined ? { knowledgeCollectionName: task.knowledgeCollectionName } : {}),
                    ...(task.expertId !== undefined ? { expertId: task.expertId } : {}),
                    ...(task.expertName !== undefined ? { expertName: task.expertName } : {}),
                    ...(task.connectorIds !== undefined ? { connectorIds: task.connectorIds } : {}),
                  },
                );
                const resumedOutcome = await current.current.desktopActions.readScheduledRunOutcome(previous.sessionId, previous.claimId);
                if (resumedOutcome?.status !== "completed") {
                  hostActive = resumedOutcome?.status === "running" || resumedOutcome?.status === "queued";
                  showRecord(previous);
                  if (resumedOutcome?.status === "running") clearIssue(task.id);
                  return;
                }
                const reconciled = await store.settle(
                  previous,
                  "delivered",
                  undefined,
                  compactRunSummary(resumedOutcome.report) ?? compactRunSummary(resumed),
                  resumedOutcome.recovery,
                );
                if (!reconciled) return;
                previous = reconciled;
                await projectDelivery(reconciled);
              } else if (outcome?.status === "running") {
                hostActive = true;
                markRunning();
                showRecord(previous);
                clearIssue(task.id);
                return;
              }
              if (outcome?.status === "completed" || outcome?.status === "failed"
                || outcome?.status === "interrupted" || outcome?.status === "outcome_unknown") {
                const recoveredStatus: Exclude<ScheduleDeliveryStatus, "claimed"> = outcome.status === "completed"
                  ? "delivered"
                  : outcome.status === "failed" ? "failed" : "unknown";
                const reconciled = await store.settle(
                  previous,
                  recoveredStatus,
                  outcome.error ?? (outcome.status === "completed" ? undefined : "已从 Agent Host 运行事件恢复定时任务结果。"),
                  outcome.report ? compactRunSummary(outcome.report) : undefined,
                  outcome.recovery,
                );
                if (!reconciled) return;
                previous = reconciled;
              }
            } catch (error) {
              if (!resumeAttempted) {
                // A failed observation is not a failed delivery. Preserve the
                // claim and let the next sweep read Host evidence again.
                report({ taskId: task.id, code: "unavailable", slotKey: previous.slotKey,
                  message: `暂时无法读取定时运行结果，将再次核对：${errorText(error)}` });
                return;
              }
              // A recovery dispatch can fail after the Host boundary. Retire this claim as unknown;
              // never poll by repeatedly trying a prompt whose admission may be ambiguous.
              const message = `定时运行恢复未能确认：${errorText(error)}；不会自动重复执行，请核对后手动重试。`;
              try {
                const reconciled = await store.settle(previous, "unknown", message);
                if (reconciled) {
                  previous = reconciled;
                  showRecord(reconciled);
                  await projectDelivery(reconciled);
                } else {
                  showRecord(previous);
                }
              } catch {
                showRecord(previous);
              }
              report({ taskId: task.id, code: "unknown", slotKey: previous.slotKey, message });
              return;
            }
          }
          if (previous.status === "claimed") {
            try {
              const recovered = await store.settle(
                previous,
                "unknown",
                "上次运行结果待确认，恢复后会继续核对；未自动重跑，后续仍按计划执行。",
              );
              // A different writer won the transition. Recheck on the next tick.
              if (!recovered) return;
              previous = recovered;
            } catch (error) {
              report({ taskId: task.id, code: "storage", message: `无法恢复上次运行记录：${errorText(error)}` });
              return;
            }
          }
        }
        showRecord(previous);
        if (previous && (previous.status === "unknown" || previous.settledAt !== undefined)) {
          // Do not replace the only durable receipt before its history is saved.
          if (!await projectDelivery(previous)) return;
        }
        if (!task.enabled) {
          clearIssue(task.id);
          return;
        }
        if (!owns() || !task.enabled) return;
        let occurrence;
        try { occurrence = retryClaimId && previous ? previous : hostReservationRecord ?? findLatestScheduleOccurrence(task, Date.now()); }
        catch (error) { report({ taskId: task.id, code: "invalid", message: errorText(error) }); return; }
        if (!occurrence || (!retryClaimId && !hostReservationRecord && previous && occurrence.slotKey <= previous.slotKey)) return;
        clearIssue(task.id);
        let deliver: () => Promise<string | void>;
        try { deliver = deliveryFor(task, current.current.desktopActions); }
        catch (error) { report({ taskId: task.id, code: "unavailable", message: errorText(error) }); return; }
        const latest = current.current.scheduledTasks.find((item) => item.id === task.id);
        if (!latest?.enabled || scheduledTaskFingerprint(latest) !== scheduledTaskFingerprint(task)) return;
        if ("__TAURI_INTERNALS__" in window && !hostReservationRecord && !retryClaimId) return;
        let result;
        try {
          result = hostReservationRecord
            ? { claimed: true, record: hostReservationRecord }
            : await store.claim(task.id, occurrence, Date.now(), retryClaimId, scheduledTaskFingerprint(task));
        }
        catch (error) { report({ taskId: task.id, code: "storage", message: `提醒认领保存失败，未投递：${errorText(error)}` }); return; }
        if (!result.claimed || !result.record) { showRecord(result.record); return; }
        let record = result.record;
        markRunning();
        const fingerprint = scheduledTaskFingerprint(task);
        const canDispatch = () => current.current.scheduledTasks.some((item) =>
          item.id === task.id && item.enabled && scheduledTaskFingerprint(item) === fingerprint) && owns();
        if (!record.hostReserved) {
          await projectDelivery(record);
          setDeliveries((old) => ({ ...old, [record.taskId]: record }));
        }
        let summary: string | undefined;
        let status: Exclude<ScheduleDeliveryStatus, "claimed"> = "unknown";
        let message: string | undefined;
        if (!canDispatch()) {
          if (record.hostReserved) return;
          message = "认领后窗口退出或提醒已修改，未继续投递；可手动再提醒。";
        } else {
          try {
            if (task.target === "session" && current.current.desktopActions.createScheduledRunSession) {
              const runSessionId = record.sessionId ?? await current.current.desktopActions.createScheduledRunSession({
                taskId: task.id,
                taskTitle: task.title,
                scheduledAt: record.scheduledAt,
                source: "scheduled",
                ...(task.projectId !== undefined ? { projectId: task.projectId } : {}),
                ...(task.sessionId ? { taskSessionId: task.sessionId } : {}),
              });
              if (!runSessionId) throw new Error("运行会话创建失败");
              if (!canDispatch() && record.hostReserved) return;
              const accepted = record.hostReserved
                ? await store.acceptHostReservation(record, runSessionId)
                : await store.attachSession(record, runSessionId);
              // Losing the CAS is not a failure of the run: another consumer or
              // a newer Host reservation already owns this record.
              if (!accepted) return;
              record = accepted;
              deliver = () => current.current.desktopActions.runScheduledSessionTurn!(runSessionId, task.prompt, {
                background: true,
                scheduledTaskRun: true,
                runId: record.claimId,
                taskFingerprint: fingerprint,
                ...(task.modelId !== undefined ? { modelId: task.modelId } : {}),
                ...(task.projectId !== undefined ? { projectId: task.projectId } : {}),
                ...(task.permissionMode !== undefined ? { permissionMode: task.permissionMode } : {}),
                ...(task.skillIds !== undefined ? { skillIds: task.skillIds } : {}),
                ...(task.knowledgeCollectionId !== undefined ? { knowledgeCollectionId: task.knowledgeCollectionId } : {}),
                ...(task.knowledgeCollectionName !== undefined ? { knowledgeCollectionName: task.knowledgeCollectionName } : {}),
                ...(task.expertId !== undefined ? { expertId: task.expertId } : {}),
                ...(task.expertName !== undefined ? { expertName: task.expertName } : {}),
                ...(task.connectorIds !== undefined ? { connectorIds: task.connectorIds } : {}),
              });
            } else if (record.hostReserved) {
              const accepted = await store.acceptHostReservation(record);
              if (!accepted) return;
              record = accepted;
            }
            if (!await projectDelivery(record)) throw new Error("运行历史无法保存，任务未启动");
            if (!canDispatch()) throw new Error("调度窗口已关闭或任务配置已修改，任务未启动");
            summary = compactRunSummary(await deliver());
            status = "delivered";
          }
          catch (error) {
            if (record.hostReserved) {
              // Before the ownership CAS nothing could have run. Leave the
              // Host entry pending for the next sweep instead of retiring it.
              report({ taskId: task.id, code: "unavailable", slotKey: record.slotKey, message: errorText(error) });
              return;
            }
            if (error instanceof ScheduledTaskSetupError) {
              status = "failed";
              message = error.message;
              report({ taskId: task.id, code: "unavailable", slotKey: record.slotKey, message });
            } else {
              message = `提醒投递未确认：${errorText(error)}；不会自动重复，可手动再提醒。`;
            }
          }
        }
        try {
          const settled = await store.settle(record, status, message, summary);
          if (!settled) return;
          if (status === "delivered") clearIssue(task.id);
          showRecord(settled);
          await projectDelivery(settled);
        } catch (error) {
          showRecord({ ...record, status: "unknown", message: `提醒结果保存失败：${errorText(error)}；不会自动重复。` });
        }
      } finally {
        inFlightTasks.delete(task.id);
        if (hostActive) hostActiveTasks.add(task.id);
        else {
          hostActiveTasks.delete(task.id);
          setRunningTaskIds((ids) => ids.filter((id) => id !== task.id));
        }
      }
    };

    const tick = async () => {
      if (cancelled || ticking) return;
      if (activeOwner === null) activeOwner = token;
      if (!owns()) return;
      ticking = true;
      try {
        for (const task of current.current.scheduledTasks) {
          if (!owns()) break;
          await attempt(task);
        }
      } finally { ticking = false; }
    };
    retryRef.current = async (taskId) => {
      if (!owns() || inFlightTasks.has(taskId) || hostActiveTasks.has(taskId) || deletingTasks.has(taskId)) return;
      const task = current.current.scheduledTasks.find((item) => item.id === taskId && item.enabled);
      if (!task) return;
      try {
        const record = await store.load(taskId);
        if (record && record.status !== "delivered") await attempt(task, record.claimId);
      } catch (error) { report({ taskId, code: "storage", message: errorText(error) }); }
    };
    runNowRef.current = async (taskId) => {
      if (!owns() || inFlightTasks.has(taskId) || hostActiveTasks.has(taskId) || deletingTasks.has(taskId)) return;
      const task = current.current.scheduledTasks.find((item) => item.id === taskId && item.enabled);
      if (!task) return;
      let deliver: () => Promise<string | void>;
      let runSessionId: string | null = null;
      let summary: string | undefined;
      try { deliver = deliveryFor(task, current.current.desktopActions); }
      catch (error) { report({ taskId, code: "unavailable", message: errorText(error) }); return; }
      const startedAt = Date.now();
      const manualRunId = crypto.randomUUID();
      inFlightManualRuns.add(manualRunId);
      inFlightTasks.add(taskId);
      setRunningTaskIds((ids) => ids.includes(taskId) ? ids : [...ids, taskId]);
      try {
        clearIssue(taskId);
        if (!await recordHistory({ id: manualRunId, taskId, scheduledAt: startedAt, status: "claimed", source: "manual" })) {
          throw new Error("运行历史无法保存，任务未启动");
        }
        if (!owns()) throw new Error("调度窗口已关闭，任务未启动");
        if (task.target === "session" && current.current.desktopActions.createScheduledRunSession && current.current.desktopActions.runScheduledSessionTurn) {
          runSessionId = await current.current.desktopActions.createScheduledRunSession({
            taskId,
            taskTitle: task.title,
            scheduledAt: startedAt,
            source: "manual",
            ...(task.projectId !== undefined ? { projectId: task.projectId } : {}),
            ...(task.sessionId ? { taskSessionId: task.sessionId } : {}),
          });
          if (!runSessionId) throw new Error("运行会话创建失败");
          if (!await recordHistory({ id: manualRunId, taskId, scheduledAt: startedAt, status: "claimed", source: "manual", sessionId: runSessionId })) {
            throw new Error("运行会话关联未能保存，任务未启动");
          }
          if (!owns()) throw new Error("调度窗口已关闭，任务未启动");
          deliver = () => current.current.desktopActions.runScheduledSessionTurn!(runSessionId!, task.prompt, {
            scheduledTaskRun: true,
            runId: manualRunId,
            ...(task.modelId !== undefined ? { modelId: task.modelId } : {}),
            ...(task.projectId !== undefined ? { projectId: task.projectId } : {}),
            ...(task.permissionMode !== undefined ? { permissionMode: task.permissionMode } : {}),
              ...(task.skillIds !== undefined ? { skillIds: task.skillIds } : {}),
              ...(task.knowledgeCollectionId !== undefined ? { knowledgeCollectionId: task.knowledgeCollectionId } : {}),
              ...(task.knowledgeCollectionName !== undefined ? { knowledgeCollectionName: task.knowledgeCollectionName } : {}),
              ...(task.expertId !== undefined ? { expertId: task.expertId } : {}),
              ...(task.expertName !== undefined ? { expertName: task.expertName } : {}),
              ...(task.connectorIds !== undefined ? { connectorIds: task.connectorIds } : {}),
          });
        }
        summary = compactRunSummary(await deliver());
        await recordHistory({
          id: manualRunId, taskId, scheduledAt: startedAt, status: "delivered", summary, source: "manual", sessionId: runSessionId ?? undefined,
        });
      } catch (error) {
        const message = `立即运行失败：${errorText(error)}`;
        await recordHistory({ id: manualRunId, taskId, scheduledAt: startedAt, status: "failed", message, source: "manual", sessionId: runSessionId ?? undefined });
        report({ taskId, code: "failed", message });
      } finally {
        inFlightManualRuns.delete(manualRunId);
        inFlightTasks.delete(taskId);
        setRunningTaskIds((ids) => ids.filter((id) => id !== taskId));
      }
    };
    deleteTaskRecordsRef.current = async (taskId, finish) => {
      if (inFlightTasks.has(taskId) || deletingTasks.has(taskId)) throw new Error("请等待任务运行结束后再删除");
      deletingTasks.add(taskId);
      try {
        const removed = await scheduleHistoryStore.removeTask(taskId);
        await store.remove(taskId);
        const removedSessionIds = new Set(removed.flatMap((entry) => entry.sessionId ? [entry.sessionId] : []));
        if (owns()) {
          setHistory((entries) => Object.fromEntries(Object.entries(entries).filter(([, entry]) => entry.taskId !== taskId)));
          setDeliveries((items) => {
            const next = { ...items };
            delete next[taskId];
            return next;
          });
          setIssues((items) => {
            const next = { ...items };
            delete next[taskId];
            return next;
          });
          setRunSessionIds((ids) => ids.filter((id) => !removedSessionIds.has(id)));
          setRunSessionTasks((items) => Object.fromEntries(Object.entries(items).filter(([, item]) => item.taskId !== taskId)));
        }
        await finish?.(removed);
        return removed;
      } finally {
        deletingTasks.delete(taskId);
      }
    };
    const wake = () => { void tick(); };
    wake();
    const timer = window.setInterval(wake, 30_000);
    const unlisten: Array<() => void> = [];
    if ("__TAURI_INTERNALS__" in window) {
      let hostRunning = false;
      const register = (cleanup: () => void) => {
        if (cancelled) cleanup();
        else unlisten.push(cleanup);
      };
      let pending: Promise<void> = Promise.resolve();
      const syncHost = () => {
        pending = pending.then(async () => {
          if (!owns()) return;
          if (!hostRunning && current.current.scheduledTasks.some((task) => task.enabled)) {
            const status = await rehydrateAgentHostProviders(await startAgentHost());
            hostRunning = status.running;
          }
          if (owns()) await syncAgentHostSchedules(current.current.scheduledTasks);
        }).catch(() => { /* The polling path remains available if Host setup fails. */ });
      };
      void (async () => {
        register(await subscribeAgentHostScheduleDue((wake: AgentHostScheduleWake) => {
          if (!owns()) return;
          const currentTask = current.current.scheduledTasks.find((item) => item.id === wake.taskId && item.enabled);
          if (!currentTask || scheduledTaskFingerprint(currentTask) !== wake.taskFingerprint) return;
          void attempt(currentTask);
        }));
        if (cancelled) return;
        register(await subscribeAgentHostStatus((status) => {
          hostRunning = status.running;
          if (!status.running) {
            // Rehydrating immediately makes the next explicit Host call ready
            // for prompts; schedule sync follows once the restart status event
            // reports running. Provider secrets never enter persisted state.
            void startAgentHost().then((status) => rehydrateAgentHostProviders(status)).catch(() => undefined);
          }
          if (status.running) syncHost();
        }));
        if (cancelled) return;
        syncHostRef.current = syncHost;
        syncHost();
      })().catch(() => { /* The polling path remains available if subscriptions fail. */ });
    }
    window.addEventListener("focus", wake);
    document.addEventListener("visibilitychange", wake);
    return () => {
      cancelled = true;
      if (activeOwner === token) activeOwner = null;
      retryRef.current = async () => undefined;
      runNowRef.current = async () => undefined;
      deleteTaskRecordsRef.current = async () => [];
      syncHostRef.current = null;
      for (const cleanup of unlisten) cleanup();
      window.clearInterval(timer);
      window.removeEventListener("focus", wake);
      document.removeEventListener("visibilitychange", wake);
    };
  }, [isOwner, ready, store, historyHydrated]);

  useEffect(() => {
    syncHostRef.current?.();
  }, [args.scheduledTasks]);

  const retryReminder = useCallback((taskId: string) => retryRef.current(taskId), []);
  const runNow = useCallback((taskId: string) => runNowRef.current(taskId), []);
  const deleteTaskRecords = useCallback<DeleteTaskRecords>((taskId, finish) => deleteTaskRecordsRef.current(taskId, finish), []);
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const originalEntries = await scheduleHistoryStore.list();
        if (!active) return;
        const entries: ScheduleHistoryEntry[] = [];
        for (const entry of originalEntries) {
          if (!active) return;
          if (isOwner && ready && entry.source === "manual" && entry.status === "claimed"
            && (!entry.sessionId || !current.current.desktopActions.readScheduledRunOutcome)) {
            const recovered = await scheduleHistoryStore.recoverManualRun(
              entry.id,
              "上次运行结果待确认，未自动重跑；请查看记录后决定是否重新运行。",
              () => !active || inFlightManualRuns.has(entry.id) || deletingTasks.has(entry.taskId),
            );
            if (recovered) entries.push(recovered);
          } else {
            entries.push(entry);
          }
        }
        const reconciledEntries: ScheduleHistoryEntry[] = [];
        for (const entry of entries) {
          if (!active) return;
          if (isOwner && ready && entry.sessionId && (entry.status === "claimed" || entry.status === "unknown")
            && current.current.desktopActions.readScheduledRunOutcome) {
            try {
              const outcome = await current.current.desktopActions.readScheduledRunOutcome(entry.sessionId, entry.id);
              const terminal = outcome?.status === "completed" || outcome?.status === "failed"
                || outcome?.status === "interrupted" || outcome?.status === "outcome_unknown";
              if (terminal) {
                const status = outcome.status === "completed" ? "delivered"
                  : outcome.status === "failed" ? "failed" : "unknown";
                const updated = await scheduleHistoryStore.append({
                  ...entry,
                  status,
                  message: outcome.error,
                  ...(outcome.report ? { summary: compactRunSummary(outcome.report) } : {}),
                });
                reconciledEntries.push(updated);
                continue;
              }
            } catch { /* Keep the durable history as-is; reconciliation is best-effort and never replays. */ }
          }
          reconciledEntries.push(entry);
        }
        entries.splice(0, entries.length, ...reconciledEntries);
        if (!active) return;
        setRunSessionIds((ids) => [...new Set([...entries.flatMap((entry) => entry.sessionId ? [entry.sessionId] : []), ...ids])]);
        setRunSessionTasks((items) => ({ ...Object.fromEntries(entries.flatMap((entry) => entry.sessionId
          ? [[entry.sessionId, { taskId: entry.taskId, source: entry.source, scheduledAt: entry.scheduledAt }]]
          : [])), ...items }));
        setHistory((old) => ({ ...Object.fromEntries(entries.map((entry) => [entry.id, entry])), ...old }));
      } catch { /* 运行记录损坏时不阻断任务调度 */ }
      finally { if (active) setHistoryHydrated(true); }
    })();
    return () => { active = false; };
  }, [isOwner, ready]);
  return { issues, deliveries, history, runningTaskIds, runSessionIds, runSessionTasks, retryReminder, runNow, deleteTaskRecords };
}
