import { useEffect, useState } from "react";
import { AlertCircle, Check, CircleDashed, Clock3, RefreshCw, ShieldAlert, Square } from "lucide-react";
import { subscribeAgentHostEvents } from "../app/agentHostClient";
import { inspectAgentHostRun } from "../app/agentHostRuntime";
import type { AgentEvent } from "../agent-core";
import { readBackgroundSubAgent, subscribeBackgroundSubAgent } from "../chat/backgroundSubAgent";
import { projectBackgroundRunDetail, type BackgroundRunDetail, type BackgroundRunDetailStatus } from "../chat/backgroundRunDetails";

const STATUS_LABEL: Record<BackgroundRunDetailStatus, string> = {
  queued: "排队中",
  running: "运行中",
  completed: "已完成",
  failed: "执行失败",
  interrupted: "已中断",
  outcome_unknown: "结果待确认",
};

function formatDuration(ms: number | null): string {
  if (ms === null) return "—";
  const seconds = Math.max(0, Math.round(ms / 1_000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0 ? `${minutes} 分钟` : `${minutes} 分 ${rest} 秒`;
}
function formatTokens(detail: BackgroundRunDetail): string {
  if (!detail.usageExact) return detail.usage.totalTokens > 0 ? "部分记录" : "未记录";
  return `${detail.usage.totalTokens.toLocaleString()} tokens`;
}

function statusIcon(status: BackgroundRunDetailStatus) {
  if (status === "completed") return Check;
  if (status === "failed" || status === "interrupted") return AlertCircle;
  if (status === "outcome_unknown") return ShieldAlert;
  if (status === "running") return RefreshCw;
  return CircleDashed;
}

export default function BackgroundRunDetails({ runId, getProjectLabel }: {
  runId: string;
  getProjectLabel?: (projectId: string) => string | undefined;
}) {
  const [detail, setDetail] = useState<BackgroundRunDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    let active = true;
    let hostSessionId = "";
    let requestVersion = 0;
    let timer: number | undefined;
    let unlistenHost: (() => void) | undefined;
    let unlistenRun: (() => void) | undefined;
    let releaseTimer: number | undefined;

    const load = async (showLoading = false) => {
      const version = ++requestVersion;
      if (showLoading && active) setLoading(true);
      try {
        const record = readBackgroundSubAgent(runId);
        if (!record) throw new Error("找不到这次后台运行记录");
        const snapshot = await inspectAgentHostRun(record.childSessionId);
        if (!active || version !== requestVersion) return;
        hostSessionId = snapshot.hostSessionId;
        setError(null);
        setDetail(projectBackgroundRunDetail(record, snapshot.events, snapshot.running));
        if (snapshot.running && timer === undefined) {
          timer = window.setInterval(() => {
            if (releaseTimer !== undefined) window.clearTimeout(releaseTimer);
            releaseTimer = window.setTimeout(() => { void load(); }, 180);
          }, 1_000);
        }
        if (!snapshot.running && timer !== undefined) {
          window.clearInterval(timer);
          timer = undefined;
        }
      } catch (cause) {
        if (!active || version !== requestVersion) return;
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        if (active && version === requestVersion) setLoading(false);
      }
    };

    const relevantEvent = (event: AgentEvent) => [
      "agent/status", "turn/started", "turn/completed", "step/started", "step/completed",
      "tool/call", "tool/result", "assistant/message", "model/retry",
    ].includes(event.type);
    void subscribeAgentHostEvents((notification) => {
      if (notification.kind !== "event" || !hostSessionId || notification.event.sessionId !== hostSessionId
        || !relevantEvent(notification.event)) return;
      if (releaseTimer !== undefined) window.clearTimeout(releaseTimer);
      releaseTimer = window.setTimeout(() => { void load(); }, 140);
    }).then((cleanup) => {
      if (active) unlistenHost = cleanup;
      else cleanup();
    }).catch(() => undefined);
    unlistenRun = subscribeBackgroundSubAgent(runId, () => { void load(); });
    void load(true);

    return () => {
      active = false;
      requestVersion += 1;
      unlistenHost?.();
      unlistenRun?.();
      if (timer !== undefined) window.clearInterval(timer);
      if (releaseTimer !== undefined) window.clearTimeout(releaseTimer);
    };
  }, [runId, refreshKey]);

  if (loading && !detail) {
    return <div className="background-run-details background-run-details--loading">正在读取运行事件…</div>;
  }
  if (error && !detail) {
    return (
      <div className="background-run-details background-run-details--error">
        <AlertCircle size={13} aria-hidden="true" />
        <span>{error}</span>
        <button type="button" onClick={() => setRefreshKey((value) => value + 1)}>重试</button>
      </div>
    );
  }
  if (!detail) return null;
  const projectRecord = readBackgroundSubAgent(runId);
  const projectLabel = projectRecord?.projectId
    ? getProjectLabel?.(projectRecord.projectId) ?? detail.projectLabel
    : detail.projectLabel;
  const StatusIcon = statusIcon(detail.status);
  return (
    <div className="background-run-details" aria-label="后台运行详情">
      <div className="background-run-details__head">
        <span className={`background-run-details__status background-run-details__status--${detail.status}`}>
          <StatusIcon size={13} aria-hidden="true" className={detail.status === "running" ? "background-run-details__spin" : undefined} />
          {STATUS_LABEL[detail.status]}
        </span>
        <span className="background-run-details__id">运行 {detail.runId.slice(0, 8)}</span>
        <button type="button" className="background-run-details__refresh" onClick={() => setRefreshKey((value) => value + 1)} disabled={loading}>
          <RefreshCw size={12} className={loading ? "background-run-details__spin" : undefined} aria-hidden="true" />
          刷新
        </button>
      </div>
      <div className="background-run-details__metrics">
        <span><Clock3 size={12} aria-hidden="true" />{formatDuration(detail.durationMs)}</span>
        <span><Square size={11} aria-hidden="true" />{detail.turns} 轮 · {detail.steps} 步</span>
        <span>{detail.toolCalls} 次工具 · {detail.toolResults} 个结果</span>
        {detail.expertLabel ? <span>专家 {detail.expertLabel}</span> : null}
        {detail.expertTeamLabel ? <span>专家团 {detail.expertTeamLabel}</span> : null}
        {projectLabel ? <span>项目 {projectLabel}</span> : null}
        {detail.modelRetries > 0 ? (
          <span>模型重试 {detail.modelRetries} 次{detail.failedModelRetries > 0 ? ` · ${detail.failedModelRetries} 次失败` : ""}</span>
        ) : null}
        <span>{formatTokens(detail)}</span>
      </div>
      {detail.expertTeamTasks && detail.expertTeamTasks.length > 0 ? (
        <div className="background-run-details__team-ledger" aria-label="专家团运行台账">
          <span className="background-run-details__ledger-title">任务台账</span>
          {detail.expertTeamTasks.map((task) => (
            <div key={task.id} className="background-run-details__ledger-row">
              <span className="background-run-details__ledger-name">{task.title}</span>
              <span className={`background-run-details__ledger-state background-run-details__ledger-state--${task.status}`}>
                {task.status === "completed" ? "已完成" : task.status === "in_progress" ? "进行中" : task.status === "blocked" ? "受阻" : "待处理"}
              </span>
            </div>
          ))}
        </div>
      ) : null}
      {detail.expertTeamReports && detail.expertTeamReports.length > 0 ? (
        <div className="background-run-details__team-ledger" aria-label="专家团成员汇报">
          <span className="background-run-details__ledger-title">成员汇报</span>
          {detail.expertTeamReports.slice(0, 4).map((report) => (
            <article key={`${report.runId}:${report.fromMemberId}:${report.createdAt}`} className="background-run-details__report">
              <strong>{report.memberName}</strong>
              <p>{report.content}</p>
            </article>
          ))}
          {detail.expertTeamReports.length > 4 ? (
            <span className="background-run-details__ledger-more">还有 {detail.expertTeamReports.length - 4} 条汇报</span>
          ) : null}
        </div>
      ) : null}
      {detail.toolFailures > 0 || detail.notDispatchedTools > 0 || detail.pendingToolCalls > 0 || detail.unknownToolOutcomes > 0 ? (
        <div className="background-run-details__notice">
          {detail.toolFailures > 0 ? `${detail.toolFailures} 次工具执行失败` : null}
          {detail.notDispatchedTools > 0 ? `${detail.notDispatchedTools} 次工具未执行` : null}
          {detail.pendingToolCalls > 0 ? `${detail.pendingToolCalls} 次工具未结算` : null}
          {detail.unknownToolOutcomes > 0 ? `${detail.unknownToolOutcomes} 个结果待确认` : null}
        </div>
      ) : null}
      {detail.toolNames.length > 0 ? (
        <div className="background-run-details__tools" title={detail.toolNames.join("、")}>
          工具：{detail.toolNames.slice(0, 4).join("、")}{detail.toolNames.length > 4 ? ` 等 ${detail.toolNames.length} 项` : ""}
        </div>
      ) : null}
      {detail.skillIds.length > 0 ? (
        <div className="background-run-details__tools" title={detail.skillIds.join("、")}>
          技能：{detail.skillIds.slice(0, 4).join("、")}{detail.skillIds.length > 4 ? ` 等 ${detail.skillIds.length} 项` : ""}
        </div>
      ) : null}
      {detail.toolRehydrations && detail.toolRehydrations.length > 0 ? (
        <div className="background-run-details__recovery">
          已恢复工具目录：{detail.toolRehydrations.length} 次 · {detail.toolRehydrations[0].toolCount} 项
        </div>
      ) : null}
      {detail.recoveryCredentials ? (
        <div className="background-run-details__recovery">
          已安全恢复：执行凭据 {detail.recoveryCredentials.provider} · {detail.recoveryCredentials.model}，第 {detail.recoveryCredentials.attempt} 次恢复。
        </div>
      ) : null}
    </div>
  );
}
