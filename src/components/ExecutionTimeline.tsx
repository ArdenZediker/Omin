// WorkBuddy 式交错执行时间线（共享组件）。
// 把 reasoning / tool_call / action / artifact 步骤按时间顺序渲染为
// 「可折叠推理段 + 人类可读动作行 + 产物迷你卡片」，供聊天消息（ChatMessage）
// 与任务面板（MainChatView 回答链路）两处复用。
import { memo, useState } from "react";
import {
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleX,
  Clock3,
  File,
  FolderSearch,
  Loader2,
  PackagePlus,
  Terminal as TerminalIcon,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { ReasoningIcon } from "./icons/OmniIcons";
import type { ChatStep, ChatToolCallResult, SkillUsageRecord } from "../adapters/types";
import {
  getToolActionMeta,
  getFileBadgeLabel,
  extractToolFilePath,
  iconByName,
} from "../chat/toolActionMap";
import { parseSearchMatches, type ParsedSearchMatch } from "../chat/searchResultText";
import {
  inferPresentView,
  parseDiffLines,
  MAX_READ_PREVIEW_CHARS,
  type ToolPresentView,
} from "../chat/presentViews";
import { requestOpenArtifactInPanel } from "../chat/artifacts";
import { openArtifactPath, revealArtifactPath, openArtifactUrl } from "./ArtifactCards";
import { renderMarkdown } from "../app/renderMarkdown";
import BackgroundRunDetails from "./BackgroundRunDetails";

/** 从工具参数 JSON 提取一句简短摘要（取首个关键字段值），截断 60 字 */
export function formatToolArgs(args: string): string {
  const trimmed = (args ?? "").trim();
  if (!trimmed) return "";
  try {
    const obj = JSON.parse(trimmed);
    const priorityKeys = ["path", "query", "keyword", "url", "command", "message", "title", "name"];
    for (const key of priorityKeys) {
      const value = obj?.[key];
      if (typeof value === "string" && value.trim()) {
        return value.length > 60 ? `${value.slice(0, 57)}…` : value;
      }
    }
    const first = Object.values(obj ?? {}).find((v) => typeof v === "string" && (v as string).trim());
    if (typeof first === "string") {
      return first.length > 60 ? `${first.slice(0, 57)}…` : first;
    }
    return "";
  } catch {
    return trimmed.length > 60 ? `${trimmed.slice(0, 57)}…` : trimmed;
  }
}

/** 结果首行预览（截断 200 字；空结果不显示） */
export function formatToolResult(result: string): string {
  const trimmed = (result ?? "").trim();
  if (!trimmed) return "";
  const firstLine = trimmed.split(/\r?\n/).find((line) => line.trim()) ?? "";
  return firstLine.length > 200 ? `${firstLine.slice(0, 197)}…` : firstLine;
}

/**
 * 卡片内联输出的默认行数上限：超出时只铺前 N 行，其余由「展开全部」开关按需铺开。
 * 存在的理由：卡片自己不再做 max-height/overflow 滚动（滚动只归消息列表一个容器），
 * 若不设上限，一条 32k 字符的命令输出会把整条消息撑成上千行。
 */
const MAX_CARD_PREVIEW_LINES = 24;

/** 按行截断文本，返回预览正文与被省略的行数 */
function limitLines(text: string, maxLines: number): { text: string; omitted: number } {
  const lines = text.split("\n");
  if (lines.length <= maxLines) return { text, omitted: 0 };
  return { text: lines.slice(0, maxLines).join("\n"), omitted: lines.length - maxLines };
}

/** 把技能证据四态翻译成时间线上的短标签；哈希只作版本追溯，不做主展示。 */
function formatSkillUsageEvidence(record: SkillUsageRecord): string {
  const stateLabels = {
    "catalog-visible": "目录可见",
    "loaded-by-model": "已加载",
    "explicit-user-invoked": "用户调用",
    "load-failed": "加载失败",
  } as const;
  const version = record.version ? ` v${record.version}` : "";
  const reason = record.failureReason ? ` · ${record.failureReason}` : "";
  return `${stateLabels[record.state]}${version}${reason}`;
}

/**
 * WorkBuddy 式交错时间线：把 reasoning / tool_call / action / artifact 按时间顺序渲染。
 * reasoning 段为可折叠的「深度思考」块；tool_call / action 渲染为带人类可读标签的动作行。
 */
export function ExecutionTimeline({
  steps,
  legacyReasoning,
  legacyTools,
  isStreaming,
  mode = "all",
  onOpenFileLocation,
  onJumpToMessageAnchor,
  onOpenBackgroundSession,
  getProjectLabel,
}: {
  steps?: ChatStep[];
  legacyReasoning?: string;
  legacyTools?: ChatToolCallResult[];
  isStreaming?: boolean;
  /**
   * 渲染模式（方向 B：把 reasoning 与工具时间线拆成两个独立面板）。
   * - "all"（默认，任务面板兼容）：reasoning 与 tool 按原顺序交错渲染
   * - "reasoning"：只渲染推理段（历史 reasoning 或 steps 中的 reasoning）
   * - "execution"：只渲染工具 / 动作 / 产物段（历史 toolCallResults 或 steps 中非 reasoning）
   */
  mode?: "all" | "reasoning" | "execution";
  /** 点击 /search_files 命中行回调：参数为匹配路径（相对工作区或绝对路径）与行号 */
  onOpenFileLocation?: (path: string, line: number) => void;
  /** 点击 /search_sessions / /read_session 锚点：跳回对应会话消息（跨会话由调用方切换会话） */
  onJumpToMessageAnchor?: (anchor: string) => void;
  onOpenBackgroundSession?: (runId: string) => void;
  /** Resolves a persisted project id into its current title; missing ids fall back in details. */
  getProjectLabel?: (projectId: string) => string | undefined;
}) {
  const items: ChatStep[] =
    steps && steps.length > 0
      ? steps.filter((s) => {
          if (mode === "reasoning") return s.type === "reasoning";
          if (mode === "execution") return s.type !== "reasoning";
          return true;
        })
      : [
          ...(mode !== "execution" && legacyReasoning?.trim()
            ? [{ type: "reasoning", text: legacyReasoning.trim() } as ChatStep]
            : []),
          ...(mode !== "reasoning" && (legacyTools ?? []).length > 0
            ? (legacyTools ?? []).map(
                (tool): ChatStep => ({
                  type: "tool_call",
                  name: tool.name,
                  arguments: tool.arguments,
                  result: tool.result,
                  isError: tool.isError,
                  recovery: tool.recovery,
                })
              )
            : []),
        ];
  const visibleItems = items.filter((step, index) => {
    if (step.type === "tool_call" && step.recovery === "policy-stopped") {
      return false;
    }
    if (step.type !== "action" || !step.expertTeamId || !step.backgroundRunId) return true;
    return !items.some((candidate, candidateIndex) =>
      candidateIndex < index
      && candidate.type === "action"
      && candidate.expertTeamId === step.expertTeamId
      && Boolean(candidate.backgroundRunId));
  });
  const lastReasoningIndex = visibleItems.reduce(
    (lastIndex, item, index) => item.type === "reasoning" ? index : lastIndex,
    -1,
  );

  return (
    <div className="exec-timeline">
      {visibleItems.map((step, index) => {
        if (step.type === "model_retry" && (mode === "all" || mode === "execution")) {
          const pending = step.phase === "scheduled" || step.phase === "started";
          const waitSeconds = Math.max(1, Math.ceil(step.delayMs / 1000));
          const reasonLabels = {
            "first-byte-timeout": "首包超时",
            "rate-limited": "服务限流",
            "server-error": "服务端错误",
            "request-timeout": "请求超时",
            conflict: "请求冲突",
            "network-error": "网络连接失败",
            "transport-error": "传输中断",
            "empty-response": "模型返回为空",
            "invalid-tool-arguments": "工具参数无效",
          } as const;
          const phaseLabels = {
            scheduled: `等待 ${waitSeconds} 秒后重试`,
            started: "正在重试",
            completed: "重试成功",
            failed: "重试失败",
            interrupted: "重试已取消",
          } as const;
          const RetryIcon = step.phase === "scheduled"
            ? Clock3
            : step.phase === "started"
              ? Loader2
              : step.phase === "completed"
                ? CircleCheck
                : step.phase === "interrupted"
                  ? CircleX
                  : CircleAlert;
          return (
            <div
              key={`retry-${step.id}`}
              className={`exec-retry exec-retry--${step.phase}`}
              role={isStreaming ? "status" : undefined}
            >
              <RetryIcon
                size={13}
                strokeWidth={1.8}
                aria-hidden="true"
                className={`exec-retry__icon ${isStreaming && step.phase === "started" ? "exec-retry__icon--spin" : ""}`}
              />
              <span className="exec-retry__label">第 {step.attempt} 次模型重试</span>
              <span className="exec-retry__detail">
                {reasonLabels[step.reason]} · {pending && !isStreaming ? "重试未结算" : phaseLabels[step.phase]}
                {step.phase !== "scheduled" && ` · 退避设为 ${waitSeconds} 秒`}
              </span>
            </div>
          );
        }
        if (step.type === "reasoning") {
          if (isStreaming && index !== lastReasoningIndex) return null;
          const text = step.text.trim();
          if (!text) return null;
          return (
            <ReasoningSegmentMemo
              key={`r-${index}`}
              text={text}
              isStreaming={Boolean(isStreaming) && index === lastReasoningIndex}
            />
          );
        }
        if (step.type === "tool_call") {
          const meta = getToolActionMeta(step.name);
          // 子 Agent 的通用工具行与专属派遣卡片二选一：已有 dispatchId 卡片时隐藏通用行，
          // 避免同一派遣在时间线里重复出现；无卡片时（如派遣被拒绝、旧消息兼容）保留工具行展示原因。
          if (
            step.name === "agent" &&
            items.some((candidate) => candidate.type === "action" && candidate.dispatchId)
          ) {
            return null;
          }
          // running 过渡态仅在流式进行中有意义（转圈）；定案态 interrupted（或流式结束后仍遗留
          // running 步骤的旧数据兜底）一律弱化为「已中断」呈现，不再无限转圈。
          //
          // 兜底：当一条 running 步骤其实带回了成功结果（result 非空且 ！isError）—— 例如
          // arguments 序列化差异导致 appendLastProjectStep 没把它升级为完成态、或 onToolStep 比
          // finishTaskResult 慢一拍时遗留——不要把它误判为已中断，按成功完成渲染。
          const stepStatus = step.status;
          const recovery = step.recovery;
          const hasSuccessResult =
            recovery === undefined
            && typeof step.result === "string"
            && step.result.trim().length > 0
            && step.isError !== true;
          const isRunning = !recovery && stepStatus === "running" && !hasSuccessResult && Boolean(isStreaming);
          const isInterrupted = !recovery && (
            stepStatus === "interrupted" || (stepStatus === "running" && !hasSuccessResult && !isStreaming)
          );
          const filePath = isRunning || isInterrupted || recovery ? null : extractToolFilePath(step.arguments, step.name);
          // /search_files 结果解析为可点击命中行（解析失败/无命中回退普通文本预览）
          const searchMatches =
            step.name === "search_files" && hasSuccessResult ? parseSearchMatches(step.result) : [];
          const skillEvidence = step.skillUsage ? formatSkillUsageEvidence(step.skillUsage) : undefined;
          // 展示卡：按工具名 + 已持久化字段推导类型化视图（失败/中断/运行中不走卡片）
          const presentView =
            hasSuccessResult && !isRunning && !isInterrupted
              ? inferPresentView(step.name, step.arguments, step.result, step.fileDiff)
              : null;
          return (
            <ActionStep
              key={`t-${index}-${step.name}`}
              icon={meta.icon}
              verb={meta.verb}
              title={meta.title}
              argsSummary={formatToolArgs(step.arguments)}
              resultPreview={formatToolResult(step.result)}
              skillEvidence={skillEvidence}
              searchMatches={searchMatches.length > 0 ? searchMatches : undefined}
              presentView={presentView}
              onOpenFileLocation={onOpenFileLocation}
              onJumpToMessageAnchor={onJumpToMessageAnchor}
              file={filePath ? { path: filePath, badge: getFileBadgeLabel(step.name) } : undefined}
              isError={recovery ? false : step.isError}
              recovery={recovery}
              isRunning={isRunning}
              isInterrupted={isInterrupted}
              hasSuccessResult={hasSuccessResult}
            />
          );
        }
        if (step.type === "action") {
          const isPolicySummary = step.title === "搜索调用已停止" || step.title === "工具调用已停止";
          const Icon = iconByName(isPolicySummary ? "ListChecks" : step.icon) ?? TerminalIcon;
          return (
            <ActionStep
              key={`a-${index}`}
              icon={Icon}
              verb={isPolicySummary ? "整理" : step.label}
              title={isPolicySummary ? "已有信息" : step.title}
              argsSummary={isPolicySummary ? "" : step.detail ?? ""}
              file={step.file}
              subSteps={step.subSteps}
              dispatchStatus={step.status}
              teamReport={step.teamReport}
              backgroundRunId={step.backgroundRunId}
              expertTeamId={step.expertTeamId}
              getProjectLabel={getProjectLabel}
              onOpenBackgroundSession={onOpenBackgroundSession}
            />
          );
        }
        if (step.type === "artifact") {
          return <ArtifactMiniRow key={`art-${index}`} artifactId={step.artifactId} title={step.title} />;
        }
        return null;
      })}
    </div>
  );
}

/** DSH 式「思考」行：收起显示首行，流式中显示最新已完成段落；展开渲染完整 Markdown。 */
function ReasoningSegment({ text, isStreaming }: { text: string; isStreaming: boolean }) {
  const [open, setOpen] = useState(false);
  const preview = reasoningPreview(text, isStreaming);
  return (
    <div className="exec-seg" data-state={isStreaming ? "running" : "ok"}>
      <button
        type="button"
        className="exec-seg__toggle"
        onClick={() => setOpen((current) => !current)}
        aria-expanded={open}
      >
        <ReasoningIcon size={14} strokeWidth={1.8} className="exec-seg__icon" />
        <span className="exec-seg__label">思考</span>
        <span className="exec-seg__separator" aria-hidden="true" />
        {!open && preview ? <span className="exec-seg__preview">{preview}</span> : null}
        <ChevronRight
          size={12}
          strokeWidth={1.8}
          className={`exec-seg__chevron ${open ? "exec-seg__chevron--open" : ""}`}
        />
      </button>
      {open && <div className="exec-seg__text markdown-body">{renderMarkdown(text)}</div>}
    </div>
  );
}

const ReasoningSegmentMemo = memo(ReasoningSegment);

/** DSH reasoning-row summary: settled uses first line; running uses latest completed paragraph. */
function reasoningPreview(text: string, running: boolean): string {
  const normalized = text.split("**").join("");
  const compact = (value: string) => {
    const trimmed = value.trim();
    return trimmed.length > 96 ? `${trimmed.slice(0, 95).trimEnd()}…` : trimmed;
  };
  if (!running) {
    return compact(normalized.split(/\r?\n/).find((line) => line.trim()) ?? normalized);
  }
  let summary = "";
  let paragraphStart = 0;
  const separator = /\r?\n(?:[\t ]*\r?\n)+/g;
  while (true) {
    const nextParagraph = separator.exec(normalized);
    const paragraphEnd =
      nextParagraph === null ? normalized.length : nextParagraph.index + nextParagraph[0].indexOf("\n");
    const paragraph = normalized.slice(paragraphStart, paragraphEnd);
    const firstLine = paragraph.split(/\r?\n/).find((line) => line.trim());
    if (firstLine) summary = firstLine.trim();
    if (nextParagraph === null) return compact(summary);
    paragraphStart = nextParagraph.index + nextParagraph[0].length;
  }
}

/** 单个动作行：图标 + 中文动词 + 英文标题 + 参数摘要 + 可选迷你文件卡片 + 结果首行预览。
 *  isRunning 时渲染旋转 spinner、隐藏文件卡片与结果（工具尚未完成）；
 *  isInterrupted 为流式中断后遗留的 running 步骤，弱化呈现为「已中断」。
 *  hasSuccessResult 则即便上游因 race condition 把步骤留在 running 状态（result 已带回）
 *  也按完成态渲染，文件卡片照常出现，避免被误标「已中断」。 */
function ActionStep({
  icon: Icon,
  verb,
  title,
  argsSummary,
  skillEvidence,
  resultPreview,
  searchMatches,
  presentView,
  onOpenFileLocation,
  onJumpToMessageAnchor,
  file,
  isError,
  recovery,
  isRunning,
  isInterrupted,
  hasSuccessResult,
  subSteps,
  dispatchStatus,
  teamReport,
  expertTeamId,
  backgroundRunId,
  getProjectLabel,
  onOpenBackgroundSession,
}: {
  icon: LucideIcon;
  verb: string;
  title: string;
  argsSummary?: string;
  skillEvidence?: string;
  resultPreview?: string;
  /** /search_files 的结构化命中行：非空时以可点击列表替代纯文本预览 */
  searchMatches?: ParsedSearchMatch[];
  /** 展示卡视图：非空时按类型渲染结构化卡片（优先级低于 searchMatches） */
  presentView?: ToolPresentView | null;
  onOpenFileLocation?: (path: string, line: number) => void;
  onJumpToMessageAnchor?: (anchor: string) => void;
  file?: { path: string; badge: string };
  isError?: boolean;
  recovery?: "unknown-outcome" | "not-dispatched" | "policy-stopped";
  isRunning?: boolean;
  isInterrupted?: boolean;
  hasSuccessResult?: boolean;
  /** 子智能体派遣卡片的嵌套内部步骤 */
  subSteps?: ChatStep[];
  /** 派遣卡片状态：running / completed / interrupted */
  dispatchStatus?: "running" | "completed" | "interrupted";
  /** 专家团结构化报告：阶段分组 + 成员状态 */
  teamReport?: {
    teamName: string;
    phases: Array<{
      name: string;
      members: Array<{
        name: string;
        role: string;
        status: "completed" | "failed";
        summary?: string;
      }>;
    }>;
  };
  backgroundRunId?: string;
  /** 同团父卡片在 ActionStep 内默认展开成员子卡。 */
  expertTeamId?: string;
  getProjectLabel?: (projectId: string) => string | undefined;
  onOpenBackgroundSession?: (runId: string) => void;
}) {
  const [subOpen, setSubOpen] = useState(Boolean(expertTeamId));
  const [detailsOpen, setDetailsOpen] = useState(false);
  const fileName = file ? file.path.split(/[\\/]/).pop() || file.path : "";
  // 有 result 但 status 字段仍为 running/interrupted（race 兜底）：按完成态渲染，不显示「已中断」。
  const effectivelyResolved = hasSuccessResult && !isError;
  const showSpinner = (isRunning && !effectivelyResolved) || dispatchStatus === "running";
  const showInterrupted =
    (isInterrupted && !effectivelyResolved) || dispatchStatus === "interrupted";
  const showPolicyStopped = recovery === "policy-stopped";
  const stateClass = recovery === "unknown-outcome"
    ? "exec-action--outcome-unknown"
    : recovery === "not-dispatched"
      ? "exec-action--not-dispatched"
      : showPolicyStopped
        ? "exec-action--not-dispatched"
        : showSpinner
        ? "exec-action--running"
        : showInterrupted
          ? "exec-action--interrupted"
          : "";
  if (teamReport) {
    return <TeamReportCard report={teamReport} />;
  }
  return (
    <div className={`exec-action ${isError ? "exec-action--error" : ""} ${stateClass}`}>
      {showSpinner ? (
        <Loader2 size={13} strokeWidth={1.8} className="exec-action__icon exec-action__icon--spin" />
      ) : (
        <Icon size={13} strokeWidth={1.8} className="exec-action__icon" />
      )}
      <div className="exec-action__body">
        <div className="exec-action__head">
          <span className="exec-action__verb">
            {recovery === "unknown-outcome"
              ? "结果待核对"
              : recovery === "not-dispatched"
                ? "未派发"
                : recovery === "policy-stopped"
                  ? "已拦截"
                : showSpinner
                  ? `正在${verb}`
                  : showInterrupted
                    ? "已中断"
                    : verb}
          </span>
          <span className="exec-action__title">{title}</span>
          {argsSummary ? <span className="exec-action__args" title={argsSummary}>{argsSummary}</span> : null}
          {skillEvidence ? <span className="exec-action__args" title={skillEvidence}>{skillEvidence}</span> : null}
          {backgroundRunId && onOpenBackgroundSession ? (
            <>
              <button
                type="button"
                className="exec-action__background-open"
                onClick={() => setDetailsOpen((current) => !current)}
                aria-expanded={detailsOpen}
              >
                {detailsOpen ? "收起详情" : "运行详情"}
              </button>
              <button
                type="button"
                className="exec-action__background-open exec-action__background-open--quiet"
                onClick={() => onOpenBackgroundSession(backgroundRunId)}
              >
                打开会话
              </button>
            </>
          ) : null}
        </div>
        {!isRunning && !isInterrupted && file ? (
          <div className="exec-action__file-wrap">
            <button
              type="button"
              className="exec-action__file"
              title={`打开文件：${file.path}`}
              onClick={() => void openArtifactPath(file.path)}
            >
              <File size={13} strokeWidth={1.8} className="exec-action__file-icon" />
              <span className="exec-action__file-name">{fileName}</span>
              <span className="exec-action__file-badge">{file.badge}</span>
            </button>
            <button
              type="button"
              className="exec-action__file-action"
              title="在文件夹中显示"
              aria-label="在文件夹中显示"
              onClick={() => void revealArtifactPath(file.path)}
            >
              <FolderSearch size={14} strokeWidth={1.8} />
            </button>
          </div>
        ) : null}
        {subSteps && subSteps.length > 0 ? (
          <div className="exec-substeps">
            <button
              type="button"
              className="exec-substeps__toggle"
              onClick={() => setSubOpen((current) => !current)}
              aria-expanded={subOpen}
            >
              <ChevronRight
                size={12}
                strokeWidth={1.8}
                className={`exec-substeps__chevron ${subOpen ? "exec-substeps__chevron--open" : ""}`}
              />
              <span>{subOpen ? "收起执行过程" : `${subSteps.length} 个内部步骤`}</span>
            </button>
            {subOpen && (
              <div className="exec-substeps__body">
                <ExecutionTimeline steps={subSteps} isStreaming={dispatchStatus === "running"} />
              </div>
            )}
          </div>
        ) : null}
        {backgroundRunId && detailsOpen ? <BackgroundRunDetails runId={backgroundRunId} getProjectLabel={getProjectLabel} /> : null}
        {searchMatches && searchMatches.length > 0 ? (
          <div className="exec-search-matches">
            {searchMatches.map((match, matchIndex) => (
              <div key={`${match.path}:${match.line}:${matchIndex}`} className="exec-search-match">
                <button
                  type="button"
                  className="exec-search-match__loc"
                  title={`在产物面板打开 ${match.path} 并定位到第 ${match.line} 行`}
                  onClick={() => onOpenFileLocation?.(match.path, match.line)}
                >
                  {match.path}:{match.line}
                </button>
                <span className="exec-search-match__text">{match.text}</span>
              </div>
            ))}
          </div>
        ) : presentView ? (
          <PresentCard view={presentView} onJumpToMessageAnchor={onJumpToMessageAnchor} />
        ) : resultPreview ? (
          <div className="exec-action__result">{resultPreview}</div>
        ) : null}
      </div>
    </div>
  );
}

/** action step 携带的产物引用：点击在右侧产物面板打开 */
function ArtifactMiniRow({ artifactId, title }: { artifactId: string; title: string }) {
  return (
    <button type="button" className="exec-artifact" aria-label={`在产物面板打开 ${title}`} onClick={() => requestOpenArtifactInPanel(artifactId)}>
      <PackagePlus size={13} strokeWidth={1.8} className="exec-artifact__icon" />
      <span className="exec-artifact__title">{title}</span>
      <span className="exec-artifact__open">在产物面板打开</span>
    </button>
  );
}

/** 专家团结构化报告：团 → 阶段 → 成员状态行（对齐 DSH WorkflowRunPanel 的两级披露）。 */
function TeamReportCard({ report }: {
  report: {
    teamName: string;
    phases: Array<{
      name: string;
      members: Array<{
        name: string;
        role: string;
        status: "completed" | "failed";
        summary?: string;
      }>;
    }>;
  };
}) {
  const [openPhases, setOpenPhases] = useState<Set<string>>(() => new Set());
  const togglePhase = (name: string) =>
    setOpenPhases((current) => {
      const next = new Set(current);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  return (
    <div className="exec-action exec-action--dispatch">
      <div className="exec-team">
        <div className="exec-team__name">{report.teamName}</div>
        {report.phases.map((phase) => {
          const open = openPhases.has(phase.name);
          return (
            <div key={phase.name} className="exec-team__phase">
              <button
                type="button"
                className="exec-team__phase-toggle"
                onClick={() => togglePhase(phase.name)}
                aria-expanded={open}
              >
                <ChevronRight
                  size={12}
                  strokeWidth={1.8}
                  className={`exec-team__phase-chev ${open ? "exec-team__phase-chev--open" : ""}`}
                />
                {phase.name}
              </button>
              {open && (
                <div className="exec-team__members">
                  {phase.members.map((member, memberIndex) => (
                    <div key={`${member.name}-${memberIndex}`} className="exec-team__member">
                      <span className="exec-team__member-name">{member.name}</span>
                      <span className="exec-team__member-role">{member.role}</span>
                      <span className={`exec-team__status exec-team__status--${member.status}`}>
                        {member.status === "completed" ? "已完成" : "执行失败"}
                      </span>
                      {member.summary ? <span title={member.summary} /> : null}
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** 展示卡分发：按视图类型渲染对应卡片（harness presentationMeta 思路） */
function PresentCard({
  view,
  onJumpToMessageAnchor,
}: {
  view: ToolPresentView;
  onJumpToMessageAnchor?: (anchor: string) => void;
}) {
  if (view.kind === "terminal") return <TerminalCard view={view} />;
  if (view.kind === "diff") return <DiffCard view={view} />;
  if (view.kind === "read") return <ReadCard view={view} />;
  if (view.kind === "session") {
    return <SessionReadbackCard view={view} onJumpToMessageAnchor={onJumpToMessageAnchor} />;
  }
  return <WebCard view={view} />;
}

/** session 卡：会话搜索命中 / 历史回读。每条稳定锚点可点击跳回对应消息。 */
function SessionReadbackCard({
  view,
  onJumpToMessageAnchor,
}: {
  view: Extract<ToolPresentView, { kind: "session" }>;
  onJumpToMessageAnchor?: (anchor: string) => void;
}) {
  const headLabel = view.mode === "search" ? `搜索「${view.sessionTitle}」` : view.sessionTitle;
  const groups = view.sessions?.length
    ? view.sessions
    : [{ sessionId: view.sessionId, title: view.sessionTitle, matches: view.matches }];
  return (
    <div className="exec-card">
      <div className="exec-card__head">
        <span className="exec-card__badge exec-card__badge--session">session</span>
        <span className="exec-card__cmd" title={view.sessionTitle}>
          {headLabel}
        </span>
        <span className="exec-card__status">
          {view.mode === "search" ? `${groups.length} 个会话 · ${view.matches.length} 个锚点` : view.query ? `关键词「${view.query}」` : "最近预览"}
        </span>
      </div>
      <div className="exec-session-items">
        {groups.map((group) => (
          <div key={group.sessionId} className="exec-session-group">
            <div className="exec-session-group__title" title={group.title}>
              {group.title}
              {group.messageCount != null ? <span> · {group.messageCount} 条消息</span> : null}
            </div>
            {group.matches.map((match, matchIndex) => (
              <div key={`${match.anchor}:${matchIndex}`} className="exec-session-item">
                <button
                  type="button"
                  className="exec-session-item__anchor"
                  title="跳转到这条会话消息"
                  onClick={() => onJumpToMessageAnchor?.(match.anchor)}
                >
                  {match.role}
                </button>
                <span className="exec-session-item__excerpt">{match.excerpt}</span>
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

/** terminal 卡：命令 + 退出码/超时徽标 + 内联输出（超长默认只铺前 24 行）+ 重置/截断注记。
 *  卡片不再自带 max-height 滚动条：内容随消息向下流动，超长输出由「展开全部」按需铺开。 */
function TerminalCard({
  view,
}: {
  view: Extract<ToolPresentView, { kind: "terminal" }>;
}) {
  const [outputExpanded, setOutputExpanded] = useState(false);
  /** 内联输出预览：默认只铺前 N 行，展开后铺全量（卡片自身不再做滚动） */
  const outputPreview = outputExpanded
    ? { text: view.output, omitted: 0 }
    : limitLines(view.output, MAX_CARD_PREVIEW_LINES);
  const statusLabel = view.timedOut
    ? "超时"
    : view.exitCode != null && view.exitCode !== 0
      ? `exit ${view.exitCode}`
      : "exit 0";
  const statusClass =
    view.timedOut || (view.exitCode != null && view.exitCode !== 0)
      ? "exec-card__status--fail"
      : "exec-card__status--ok";
  return (
    <div className="exec-card">
      <div className="exec-card__head">
        <span className="exec-card__badge exec-card__badge--terminal">terminal</span>
        {view.command ? (
          <code className="exec-card__cmd" title={view.command}>
            {view.command}
          </code>
        ) : null}
        <span className={`exec-card__status ${statusClass}`}>{statusLabel}</span>
      </div>
      {view.output ? (
        <pre className="exec-card__pre">{outputPreview.text}</pre>
      ) : null}
      {outputPreview.omitted > 0 ? (
        <button type="button" className="exec-more-toggle" onClick={() => setOutputExpanded(true)}>
          还有 {outputPreview.omitted} 行 — 展开全部输出
        </button>
      ) : outputExpanded ? (
        <button type="button" className="exec-more-toggle" onClick={() => setOutputExpanded(false)}>
          收起输出
        </button>
      ) : null}
      {view.shellReset ? (
        <div className="exec-card__note">持久 shell 已自动重置，cwd/环境变量回到初始状态</div>
      ) : null}
      {view.timedOut ? (
        <div className="exec-card__note">命令超时；持久会话仍存活，长命令可在末尾加 &quot; &amp;&quot; 转后台后轮询</div>
      ) : null}
      {view.clipped ? <div className="exec-card__note">输出被截断 — 用 head/tail/grep 精确提取后重试</div> : null}
    </div>
  );
}

/** diff 卡：文件名 + 增删统计，默认折叠，展开为行级着色的 unified-diff */
function DiffCard({ view }: { view: Extract<ToolPresentView, { kind: "diff" }> }) {
  const [open, setOpen] = useState(false);
  const { lines, omitted } = parseDiffLines(view.diffContent);
  return (
    <div className="exec-card">
      <button
        type="button"
        className="exec-card__head exec-card__head--btn"
        onClick={() => setOpen((current) => !current)}
        aria-expanded={open}
      >
        <span className="exec-card__badge exec-card__badge--diff">diff</span>
        <code className="exec-card__cmd" title={view.filename}>
          {view.filename}
        </code>
        <span className="exec-card__stats">
          <span className="exec-card__stat-add">+{view.insertions}</span>
          <span className="exec-card__stat-del">−{view.deletions}</span>
        </span>
        <ChevronRight
          size={12}
          strokeWidth={1.8}
          className={`exec-seg__chevron ${open ? "exec-seg__chevron--open" : ""}`}
        />
      </button>
      {open ? (
        <pre className="exec-card__diff">
          {lines.map((line, lineIndex) => (
            <span key={lineIndex} className={`exec-diff-line exec-diff-line--${line.type}`}>
              {line.text || " "}
            </span>
          ))}
          {omitted > 0 ? <span className="exec-card__note">其余 {omitted} 行省略 — 完整 diff 在变更面板查看</span> : null}
        </pre>
      ) : null}
    </div>
  );
}

/** read 卡：路径 + 行区间 + 阅读进度，默认折叠，展开为带滚动的内容预览 */
function ReadCard({ view }: { view: Extract<ToolPresentView, { kind: "read" }> }) {
  const [open, setOpen] = useState(false);
  const pct = view.total > 0 ? Math.round((view.returned / view.total) * 100) : 100;
  const preview =
    view.content.length > MAX_READ_PREVIEW_CHARS
      ? `${view.content.slice(0, MAX_READ_PREVIEW_CHARS)}\n…（预览截断，完整内容在编辑器打开）`
      : view.content;
  return (
    <div className="exec-card">
      <button
        type="button"
        className="exec-card__head exec-card__head--btn"
        onClick={() => setOpen((current) => !current)}
        aria-expanded={open}
      >
        <span className="exec-card__badge">read</span>
        <code className="exec-card__cmd" title={view.path}>
          {view.path}
        </code>
        <span className="exec-card__status">
          {view.lineFrom != null ? `第 ${view.lineFrom}-${view.lineTo} 行 · ` : ""}
          {view.returned}/{view.total} 字符（{pct}%）
        </span>
        <ChevronRight
          size={12}
          strokeWidth={1.8}
          className={`exec-seg__chevron ${open ? "exec-seg__chevron--open" : ""}`}
        />
      </button>
      {open && preview ? <pre className="exec-card__pre">{preview}</pre> : null}
      {view.clipped ? (
        <div className="exec-card__note">内容被截断 — 先用 search_files 定位行号，再按 offsetChars 续读</div>
      ) : null}
    </div>
  );
}

/** web 卡：搜索结果列表（标题可点击打开链接）或抓取页标题+地址 */
function WebCard({ view }: { view: Extract<ToolPresentView, { kind: "web" }> }) {
  const [open, setOpen] = useState(false);
  const isSearch = view.mode === "search";
  return (
    <div className="exec-card">
      {isSearch ? (
        <button type="button" className="exec-card__head exec-card__head--btn" onClick={() => setOpen((current) => !current)} aria-expanded={open}>
          <span className="exec-card__badge exec-card__badge--web">web</span>
          <span className="exec-card__cmd" title={view.source}>搜索「{view.source}」</span>
          <span className="exec-card__status">{view.items.length} 条结果</span>
          <ChevronRight size={12} strokeWidth={1.8} className={`exec-seg__chevron ${open ? "exec-seg__chevron--open" : ""}`} />
        </button>
      ) : (
        <div className="exec-card__head">
          <span className="exec-card__badge exec-card__badge--web">web</span>
          <span className="exec-card__cmd" title={view.source}>{view.source}</span>
        </div>
      )}
      {(!isSearch || open) && <div className="exec-web-items">
        {view.items.map((item, itemIndex) => (
          <div key={`${item.url}:${itemIndex}`} className="exec-web-item">
            {item.url ? (
              <button
                type="button"
                className="exec-web-item__title"
                title={item.url}
                onClick={() => void openArtifactUrl(item.url)}
              >
                {item.title || item.url}
              </button>
            ) : (
              <span className="exec-web-item__title">{item.title}</span>
            )}
            {item.snippet ? <span className="exec-web-item__snippet">{item.snippet}</span> : null}
          </div>
        ))}
      </div>}
    </div>
  );
}
