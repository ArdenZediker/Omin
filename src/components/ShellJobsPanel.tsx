import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Loader2, Square, Terminal } from "lucide-react";
import { SHELL_JOBS_CHANGED_EVENT } from "../chat/artifacts";

export type ShellJobSummary = {
  jobId: string;
  status: "running" | "completed" | "failed" | "stopped";
  command: string;
  exitCode: number | null;
  startedAtMs: number;
  finishedAtMs: number | null;
};

type ShellJobOutputResult = {
  jobId: string;
  status: string;
  output: string;
  offset: number;
  truncatedPrefix: boolean;
};

type ShellJobStopResult = {
  jobId: string;
  stopped: boolean;
  status: string;
};

type ShellJobOutputState = {
  text: string;
  offset: number;
  truncatedPrefix: boolean;
  status: string;
};

function formatTime(value: number): string {
  const date = new Date(value);
  const pad = (input: number) => String(input).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function statusLabel(status: string): string {
  const normalized = status.trim().toLowerCase();
  if (normalized === "running") return "运行中";
  if (normalized === "completed") return "已完成";
  if (normalized === "failed") return "失败";
  if (normalized === "stopped") return "已停止";
  return status || "未知";
}

/** Session-local UI console over the existing /bash background job registry. */
export default function ShellJobsPanel({ sessionId }: {
  sessionId?: string | null;
}) {
  const [jobs, setJobs] = useState<ShellJobSummary[]>([]);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [output, setOutput] = useState<ShellJobOutputState | null>(null);
  const [loadingList, setLoadingList] = useState(false);
  const [loadingOutput, setLoadingOutput] = useState(false);
  const [stoppingJobId, setStoppingJobId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const outputOffsetsRef = useRef<Map<string, number>>(new Map());

  const hasActiveJobs = useMemo(
    () => jobs.some((job) => job.status === "running"),
    [jobs],
  );

  const loadJobs = useCallback(async (options: { quiet?: boolean } = {}) => {
    if (!sessionId) return;
    if (!options.quiet) setLoadingList(true);
    try {
      const nextJobs = await invoke<ShellJobSummary[]>("shell_job_list", {
        sessionId,
      });
      setJobs(nextJobs);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (!options.quiet) setLoadingList(false);
    }
  }, [sessionId]);

  const loadOutput = useCallback(async (jobId: string, options: { reset?: boolean } = {}) => {
    const fromOffset = options.reset ? 0 : outputOffsetsRef.current.get(jobId);
    setLoadingOutput(true);
    try {
      const result = await invoke<ShellJobOutputResult>("shell_job_output", {
        jobId,
        sessionId,
        ...(fromOffset == null ? {} : { fromOffset }),
      });
      outputOffsetsRef.current.set(jobId, result.offset);
      setOutput({
        text: result.output,
        offset: result.offset,
        truncatedPrefix: result.truncatedPrefix,
        status: result.status,
      });
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoadingOutput(false);
    }
  }, [sessionId]);

  useEffect(() => {
    outputOffsetsRef.current = new Map();
    setSelectedJobId(null);
    setOutput(null);
    setError(null);
    void loadJobs();
  }, [sessionId, loadJobs]);

  useEffect(() => {
    const onJobsChanged = (event: Event) => {
      const changedSessionId = (event as CustomEvent<{
        sessionId?: string;
      }>).detail?.sessionId;
      if (changedSessionId && changedSessionId !== sessionId) return;
      void loadJobs({ quiet: true });
    };
    window.addEventListener(SHELL_JOBS_CHANGED_EVENT, onJobsChanged);
    return () => window.removeEventListener(SHELL_JOBS_CHANGED_EVENT, onJobsChanged);
  }, [sessionId, loadJobs]);

  // Running session jobs refresh the list once per second. Finished jobs do not
  // need polling; stopping a job explicitly refreshes the list.
  useEffect(() => {
    if (!hasActiveJobs) return;
    const timer = window.setInterval(() => {
      void loadJobs({ quiet: true });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [hasActiveJobs, loadJobs]);

  useEffect(() => {
    if (!selectedJobId) return;
    void loadOutput(selectedJobId, { reset: true });
    // Selection intentionally reloads from the registry. Keep identity-only to
    // avoid repeated reads caused by callback identity changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedJobId]);

  useEffect(() => {
    const selectedRunning = selectedJobId != null &&
      jobs.some((job) => job.jobId === selectedJobId && job.status === "running");
    if (!selectedRunning) return;
    const timer = window.setInterval(() => {
      void loadOutput(selectedJobId!);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [selectedJobId, jobs, loadOutput]);

  const stopJob = useCallback(async (jobId: string) => {
    setStoppingJobId(jobId);
    try {
      await invoke<ShellJobStopResult>("shell_job_stop", {
        jobId,
        sessionId,
      });
      await loadJobs({ quiet: true });
      if (selectedJobId === jobId) await loadOutput(jobId);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setStoppingJobId(null);
    }
  }, [selectedJobId, loadJobs, loadOutput, sessionId]);

  return (
    <div className="chat-topic-panel__section shell-jobs-panel" aria-label="后台 Shell 任务">
      <div className="chat-topic-panel__section-title">
        <Terminal size={13} strokeWidth={1.8} />
        <span>后台 Shell 任务</span>
        <span className="chat-topic-panel__section-count">{jobs.length}</span>
      </div>

      {loadingList && jobs.length === 0 ? (
        <div className="chat-topic-panel__empty">正在读取任务…</div>
      ) : jobs.length === 0 ? (
        <div className="chat-topic-panel__empty">当前会话没有后台任务</div>
      ) : (
        <div className="chat-topic-panel__list shell-jobs-panel__list">
          {jobs.map((job) => {
            const active = job.status === "running";
            return (
              <div
                key={job.jobId}
                className={`shell-jobs-panel__item${job.jobId === selectedJobId ? " is-selected" : ""}${active ? " is-active" : ""}`}
              >
                <button
                  type="button"
                  className="shell-jobs-panel__select"
      onClick={() => setSelectedJobId(job.jobId)}
                  aria-expanded={job.jobId === selectedJobId}
                >
                  <span className={`shell-jobs-panel__status shell-jobs-panel__status--${job.status}`}>
                    {statusLabel(job.status)}
                  </span>
                  <span className="shell-jobs-panel__time">
                    {formatTime(job.startedAtMs)}
                    {job.exitCode != null ? ` · exit=${job.exitCode}` : ""}
                  </span>
                  <span className="shell-jobs-panel__command" title={job.command}>
                    {job.command}
                  </span>
                </button>
                {active ? (
                  <button
                    type="button"
                    className="shell-jobs-panel__stop"
                    onClick={() => void stopJob(job.jobId)}
                    disabled={stoppingJobId === job.jobId}
                    aria-label={`停止后台任务 ${job.jobId}`}
                  >
                    {stoppingJobId === job.jobId ? (
                      <Loader2 size={12} strokeWidth={1.8} className="shell-jobs-panel__icon--spin" />
                    ) : (
                      <Square size={12} strokeWidth={1.8} />
                    )}
                    停止
                  </button>
                ) : null}
                {job.jobId === selectedJobId ? (
                  <div className="shell-jobs-panel__output-wrap">
                    <div className="shell-jobs-panel__output-head">
                        <span>{statusLabel(job.status)}</span>
                      {output?.truncatedPrefix ? <span>早期输出已截断</span> : null}
                      {loadingOutput ? <span>读取中…</span> : null}
                    </div>
                    <pre className="shell-jobs-panel__output">
                      {output?.text?.trim() ? output.text : "（暂无输出）"}
                    </pre>
                  </div>
                ) : null}
            </div>
            );
          })}
        </div>
      )}

      {error ? <div className="shell-jobs-panel__error">{error}</div> : null}
    </div>
  );
}
