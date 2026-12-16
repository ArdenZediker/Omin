import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import type { AgentHostTurnMetadata, ChatToolCall, ChatAttachment, ChatImage, Message, ModelConfig } from "../adapters/types";
import { loadProviderConfigs, modelRegistry } from "../adapters/registry";
import { isMainWindowUserVisible } from "../app/window";
import { resolveMaxOutputTokens } from "../adapters/chatOptions";
import { COMPACT_WINDOW_LABEL, CURRENT_MODEL_STORAGE_KEY, MAIN_WINDOW_LABEL, PET_THOUGHT_WINDOW_LABEL, BASIC_SETTINGS_STORAGE_KEY, DEFAULT_BASIC_SETTINGS } from "../app/constants";
import { readSqliteBackedValue } from "../app/sqliteStorage";
import { loadBasicSettings } from "../app/settingsStore";
import { snapshotAttachments } from "../app/outputStorage";
import { cancelAgentHostTurn, createAgentModelConfig, detachAgentHostSession, getActiveAgentHostTurn, readAgentHostTurnOutcome, removePendingAgentHostInput, runAgentHostTurn, steerAgentHostTurn, submitAgentHostComposerInput, updateAgentHostComposerQueue } from "../app/agentHostRuntime";
import { upsertModelRetryStep } from "../chat/agentHostProjection";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { executeInputTask, executeTask } from "../chat/taskExecutor";
import { buildAttachmentContext } from "../chat/attachmentContext";
import { buildWorkspaceFileMentions } from "../chat/workspaceFileMention";
import { MAX_SUB_AGENT_DISPATCHES_PER_TURN, runExpertTeamMembers, runSubAgent, type SubAgentRunContext } from "../chat/subAgent";
import { createPersistentSubAgentRunner } from "../chat/subAgentRunner";
import { formatExpertTeamReports, runExpertTeamRound } from "../chat/expertTeamRuntime";
import type { ToolCallOutcome } from "../chat/engine";
import { resolveCurrentModelId, resolveExecutionModelId, resolveScheduledTaskModelId } from "../chat/modelSelection";
import { createTaskHistoryStore } from "../chat/taskStorage";
import { createBackgroundSubAgentRecord, findBackgroundSubAgentByChildSession, isBackgroundSubAgentActive, listBackgroundSubAgents, readBackgroundSubAgent, reconcileBackgroundSubAgent, transitionBackgroundSubAgent } from "../chat/backgroundSubAgent";
import {
  isBackgroundSubAgentNotificationStatus,
  notifyBackgroundSubAgentOutcome,
} from "../chat/backgroundSubAgentNotifications";
import { notifyExpertTeamTaskAssignment } from "../chat/expertTeamNotifications";
import { buildMessageReferenceContext } from "../chat/sessionMessageReference";
import { DEFAULT_PROJECT_ID, getChatSessionTitle, getDefaultWorkspacePath, getUsagePreferencesForModel, isPendingProjectPlaceholder, stripPendingPlaceholder } from "../chat/storage";
import { resolveSessionWorkspace } from "../chat/sessionWorkspace";
import { resolveScheduledTaskResources, ScheduledTaskSetupError } from "../chat/scheduledTaskResources";
import { assembleSkillCatalog } from "../chat/skillCatalog";
import { settleInterruptedSteps } from "../chat/stepSettlement";
import { createTurnUsage } from "../chat/turnUsage";
import { executeLocalTool } from "../chat/localTools";
import { checkToolDispatch, waitForToolDispatch } from "../agent-core/tools";
import { createExpertSessionBinding } from "../chat/expertSession";

export function mergeFinalProjectMessage(
  conversationMessages: Message[],
  finalMessage: Message,
  replaceAt?: number,
): Message[] {
  if (replaceAt === undefined) return [...conversationMessages, finalMessage];
  return [...conversationMessages.slice(0, replaceAt), finalMessage];
}
import { pluginRegistry } from "../plugins/registry";
import { getExpertCapabilityLabel } from "../plugins/expertProfiles";
import { expertTeamRegistry } from "../plugins/expertTeams";
import { requestConfirmation, type ConfirmationScope } from "../chat/confirmationGate";
import { createPlanApprovalRun, PLAN_APPROVAL_TOOL, SUBMIT_PLAN_FOR_APPROVAL } from "../chat/planApproval";
import { buildBuiltinSessionContext, migrateBuiltinSessionState, readBuiltinSessionState } from "../chat/builtinCommandState";
import { promoteDraftPermissionMode, setPermissionMode, type PermissionMode } from "../chat/permissionMode";
import { CLARIFICATION_TOOL, clarificationStore, createClarificationHandler } from "../chat/clarification";
import { CLARIFICATION_TOOL_NAME } from "../chat/clarificationProtocol";
import { appendArtifact, notifyArtifactsChanged, NO_PROJECT_ARTIFACT_KEY, type Artifact } from "../chat/artifacts";
import { executeMcpToolCall, isConnectorTrusted, listActiveMcpTools, listConnectedMcpServers } from "../plugins/mcp";
import type { TaskExecutionResult, TaskRuntimeState } from "../chat/taskTypes";
import type { Project, ChatExecutionResult, ChatSendOptions, ChatStep, ChatSession, ComposerFollowUp, ComposerQueueAction, ScheduledTaskRecord } from "../chat/types";
import type { ProjectMemoryRecord, SessionSummaryRecord } from "../chat/types";
import type { PetThoughtState } from "../app/types";
import type { ViewMode } from "../app/types";
import { getPetThoughtKey, matchesPetThought } from "../app/petThoughts";
import {
  type SessionLite,
  requestsSessionHistory,
  resolveEnabledToolNames,
  buildChatTools,
  extractToolCallArgsDetailed,
  toolCallNameToCommand,
  formatToolCallResult,
  PET_THOUGHT_QUEUE_LIMIT,
  PET_THOUGHT_DISMISS_DELAY_MS,
  type PetThoughtSyncRequestPayload,
  type PetThoughtSyncResponsePayload,
  createPreviewThrottler,
  createStructuredOutputFilter,
  backgroundSubAgentCardProjection,
  resolveRunReply,
  stripStructuredOutputBlocks,
  safelyEmitPetThoughtEvent,
  safelyEmitPetThoughtEventTo,
  canUseTauriEvents,
} from "./chatRuntimeHelpers";

// 工具执行结果的扩展形态：携带本次落库产物的引用（engine 据此追加 artifact step）
type ToolResultWithArtifact = import("../chat/toolRegistry").ToolExecutionResult & {
  savedArtifact?: { artifactId: string; title: string };
};

// 写类本地工具：任务级隔离对这些入口做「按工作区串行 + 并发任务冲突确认」。
// 与 WorkBuddy「每个 task 是独立沙箱单元」对齐——Omni 用逻辑围栏替代容器沙箱。
const WRITE_TOOL_IDS = new Set<string>([
  "export_docx",
  "export_xlsx",
  "export_pptx",
  "export_md",
  "git_commit",
  "git_pr",
  "update_persona",
  "install_expert",
  "install_skill",
]);

type ToolRunScope = ConfirmationScope & {
  project: Project | null;
  modelId: string;
  allowSessionHistoryTools?: boolean;
  plan?: ReturnType<typeof createPlanApprovalRun>;
};

function generateTaskId(): string {
  return `task_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 整轮任务的硬性看门狗（分钟）。
 * 流式请求已有空闲/总超时兜底，但工具调用、MCP 子进程等环节仍可能永久挂起，
 * 导致 UI 一直停在「正在思考」。这里做最后一道保险，超时即中断并给出明确错误。
 */
const RUN_WATCHDOG_MINUTES = 20;
const RUN_WATCHDOG_MS = RUN_WATCHDOG_MINUTES * 60_000;

const EMPTY_FOLLOW_UPS: readonly ComposerFollowUp[] = [];

function composeAgentHostTurnMessages(
  baseMessages: Message[],
  pendingInputs: readonly ComposerFollowUp[],
  turnReplies: NonNullable<ChatExecutionResult["agentHostTurnReplies"]>,
  artifacts: Artifact[],
): Message[] {
  const pendingById = new Map(pendingInputs.map((item) => [item.id, item.message]));
  const messages = [...stripPendingPlaceholder(baseMessages)];
  for (const turn of turnReplies) {
    const existingIndex = messages.findIndex((message) =>
      message.role === "project"
      && message.agentHost?.sessionId === turn.message.agentHost?.sessionId
      && message.agentHost?.turn === turn.turn
    );
    const existing = existingIndex >= 0 ? messages[existingIndex] : undefined;
    for (const promptId of turn.promptIds) {
      const prompt = pendingById.get(promptId);
      if (!prompt) continue;
      if (!existing) messages.push(prompt);
      pendingById.delete(promptId);
    }
    const artifactIds = new Set(turn.message.steps?.flatMap((step) => step.type === "artifact" ? [step.artifactId] : []));
    const turnArtifacts = artifacts.filter((artifact) => artifactIds.has(artifact.id));
    const projectedMessage: Message = {
      ...existing,
      ...turn.message,
      content: stripStructuredOutputBlocks(turn.message.content).trim(),
      ...(turn.message.workspaceChanges ?? existing?.workspaceChanges
        ? { workspaceChanges: turn.message.workspaceChanges ?? existing?.workspaceChanges }
        : {}),
      ...((existing?.artifacts?.length || turn.message.artifacts?.length || turnArtifacts.length)
        ? {
            artifacts: [...new Map(
              [...(existing?.artifacts ?? []), ...(turn.message.artifacts ?? []), ...turnArtifacts]
                .map((artifact) => [artifact.id, artifact]),
            ).values()],
          }
        : {}),
    };
    if (existingIndex >= 0) messages[existingIndex] = projectedMessage;
    else messages.push(projectedMessage);
  }
  return messages;
}

type UseChatRuntimeArgs = {
  activeChatId: string | null;
  activeProject: Project | null;
  availableModels: ModelConfig[];
  messages: Message[];
  applyUsageToSession: (sessionId: string, result: ChatExecutionResult, conversationMessages: Message[]) => void;
  commitConversationContext: (sessionId: string, conversationMessages: Message[], result: ChatExecutionResult) => void;
  // 返回完整 ChatSession（含 title）：附件快照需要用 title 生成与镜像一致的会话目录名。
  createSessionFromMessages: (conversationMessages: Message[], projectId?: string, expertBinding?: ChatSession["expertBinding"], options?: { draft?: boolean }) => ChatSession;
  createDetachedSession: (projectId: string, title: string) => ChatSession;
  bindChatSessionExpert: (sessionId: string, expertBinding: NonNullable<ChatSession["expertBinding"]>) => void;
  currentModel: string;
  getProjectById: (projectId: string) => Project | null;
  getChatSessionById: (sessionId: string) => SessionLite | null;
  getRelatedContextForProject: (query: string) => {
    summaries: SessionSummaryRecord[];
    memories: ProjectMemoryRecord[];
  };
  searchChatSessions: (query: string) => SessionLite[];
  setActiveProjectId: React.Dispatch<React.SetStateAction<string>>;
  setActiveChatId: React.Dispatch<React.SetStateAction<string | null>>;
  setInputDraft: React.Dispatch<React.SetStateAction<string>>;
  setInputDraftImages: React.Dispatch<React.SetStateAction<ChatImage[]>>;
  setInputDraftKey: React.Dispatch<React.SetStateAction<number>>;
  setMessages: React.Dispatch<React.SetStateAction<Message[]>>;
  setOpenChatMenu: React.Dispatch<React.SetStateAction<{ id: string; x: number; y: number } | null>>;
  updateChatSessionMessages: (sessionId: string, nextMessages: Message[] | ((current: Message[]) => Message[])) => void;
  /** 定时任务工具保存成功后，由 App 层写回 useChatSessions 状态并触发既有持久化链。 */
  onScheduledTaskUpsert?: (task: ScheduledTaskRecord) => void;
  isCompactWindow: boolean;
  view: ViewMode;
};

// 会话运行时辅助函数（工具解析 / 宠物思考事件同步 / 节流器）已抽到 ./chatRuntimeHelpers。

export function useChatRuntime({
  activeChatId,
  activeProject,
  availableModels,
  messages,
  applyUsageToSession,
  commitConversationContext,
  createSessionFromMessages,
  createDetachedSession,
  bindChatSessionExpert,
  currentModel,
  getProjectById,
  getChatSessionById,
  getRelatedContextForProject,
  searchChatSessions,
  setActiveProjectId,
  setActiveChatId,
  setInputDraft,
  setInputDraftImages,
  setInputDraftKey,
  setMessages,
  setOpenChatMenu,
  updateChatSessionMessages,
  onScheduledTaskUpsert,
  isCompactWindow,
  view,
}: UseChatRuntimeArgs) {
  const shouldSearchSessionHistory = useCallback((query: string) => {
    const settings = loadBasicSettings(BASIC_SETTINGS_STORAGE_KEY, DEFAULT_BASIC_SETTINGS);
    return requestsSessionHistory(query, settings.autoSearchSessionHistory);
  }, []);

  // 全局「默认工作空间」：未单独配置工作目录的项目/任务会话自动共用此目录。
  const defaultWorkspacePath = useMemo(() => {
    try {
      return loadBasicSettings(BASIC_SETTINGS_STORAGE_KEY, DEFAULT_BASIC_SETTINGS).defaultWorkspacePath || "";
    } catch {
      return "";
    }
  }, []);

  // 把全局默认工作空间回填到未配目录的项目上：工具读写/导出自动跟随「设置空间」，
  // 但保留项目自身的 allowedToolIds 等配置（仅覆盖 workspacePath）。
  // 二者皆空时固化到应用默认目录（对齐 DeepSeek 默认 cwd），不让工作空间为空。
  const resolvedActiveProject = useMemo<Project | null>(() => {
    if (!activeProject) return null;
    if (activeProject.workspacePath) return activeProject;
    if (!defaultWorkspacePath) return { ...activeProject, workspacePath: getDefaultWorkspacePath() };
    return { ...activeProject, workspacePath: defaultWorkspacePath };
  }, [activeProject, defaultWorkspacePath]);
  const [error, setError] = useState<string | null>(null);
  const [loadingSessionIds, setLoadingSessionIds] = useState<string[]>([]);
  const [editingMessageIndex, setEditingMessageIndex] = useState<number | null>(null);
  const [taskRuntimeState, setTaskRuntimeState] = useState<TaskRuntimeState>({
    activeTask: null,
    history: [],
  });
  const taskHistoryStoreRef = useRef(createTaskHistoryStore(isCompactWindow ? COMPACT_WINDOW_LABEL : MAIN_WINDOW_LABEL));
  const loadingSessionIdsRef = useRef<Set<string>>(new Set());
  const abortControllersRef = useRef<Map<string, AbortController>>(new Map());
  const sessionRunIdsRef = useRef<Map<string, number>>(new Map());
  const [composerFollowUps, setComposerFollowUps] = useState<ReadonlyMap<string, ComposerFollowUp[]>>(() => new Map());
  const pendingAgentHostFollowUpsRef = useRef<Map<string, ComposerFollowUp[]>>(new Map());
  // 任务级隔离状态：当前 run 的 taskId、按工作区的写串行队列、当前写占用者（taskId）。
  const currentTaskIdRef = useRef<Map<string, string>>(new Map());
  const workspaceWriteQueueRef = useRef<Map<string, Promise<unknown>>>(new Map());
  const workspaceWriteOwnerRef = useRef<Map<string, string>>(new Map());
  /** Latest turn's run signal; background wait uses it only when no per-call signal is available. */
  const contextSignalRef = useRef<AbortSignal | undefined>(undefined);
  /** 子 Agent 调度上下文：每轮任务开始时注入（模型/项目/信号/工具/执行器/步骤回调），
   *  executeToolCall 拦截 `agent` 调用时读取；运行结束在 finishSessionRun 中清除。 */
  const subAgentContextRef = useRef<SubAgentRunContext | null>(null);
  /**
   * 按 id 解析专家 manifest；kind 非 expert 或已被停用一律视为无效。
   *
   * 停用即不可用：`listExperts()` 已按 enabled 过滤，若这里不判，被关掉的专家仍能通过
   * `@专家` 手动激活，与「开启才可用」的口径矛盾。
   */
  const resolveExpertForSubAgent = useCallback((id: string) => {
    if (!pluginRegistry.isEnabled(id)) return null;
    const manifest = pluginRegistry.getInstalledExpertManifest(id) ?? pluginRegistry.getManifest(id);
    return manifest && manifest.kind === "expert" ? manifest : null;
  }, []);
  /** 整轮任务看门狗定时器；被看门狗中断的会话（用于区分用户手动停止） */
  const runWatchdogRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const watchdogAbortedSessionIdsRef = useRef<Set<string>>(new Set());
  /** 本轮任务执行期间产生的产物，最终消息提交时挂到消息上 */
  const pendingArtifactsRef = useRef<Artifact[]>([]);
  const petThoughtRef = useRef<PetThoughtState | null>(null);
  const petThoughtQueueRef = useRef<PetThoughtState[]>([]);
  const activePetThoughtIdRef = useRef<string | null>(null);
  const activeChatIdRef = useRef<string | null>(activeChatId);
  const pendingPetThoughtSessionIdsRef = useRef<Set<string>>(new Set());
  const petThoughtClearTimerRef = useRef<number | null>(null);
  const isLoading = loadingSessionIds.length > 0;
  const loadingSessionId = loadingSessionIds[0] ?? null;

  useEffect(() => {
    activeChatIdRef.current = activeChatId;
  }, [activeChatId]);

  const updateComposerFollowUps = useCallback((sessionId: string, update: (items: ComposerFollowUp[]) => ComposerFollowUp[]) => {
    const current = pendingAgentHostFollowUpsRef.current;
    const items = current.get(sessionId) ?? [];
    const next = update(items);
    if (items === next || (!items.length && !next.length)) return;
    const pending = new Map(current);
    if (next.length > 0) pending.set(sessionId, next);
    else pending.delete(sessionId);
    pendingAgentHostFollowUpsRef.current = pending;
    setComposerFollowUps(pending);
  }, []);

  const takePendingAgentHostFollowUpEntries = useCallback((
    sessionId: string | null | undefined,
    promptIds: readonly string[],
  ): readonly ComposerFollowUp[] => {
    if (!sessionId) return [];
    const pending = pendingAgentHostFollowUpsRef.current.get(sessionId);
    if (!pending?.length) return [];
    const consumedIds = new Set(promptIds);
    if (consumedIds.size === 0) return [];
    const consumed = pending.filter((item) => consumedIds.has(item.id));
    if (consumed.length === 0) return [];
    updateComposerFollowUps(sessionId, (items) => items.filter((item) => !consumedIds.has(item.id)));
    return consumed;
  }, [updateComposerFollowUps]);

  const clearPendingAgentHostFollowUpEntries = useCallback((sessionId: string | null | undefined) => {
    if (!sessionId) return;
    updateComposerFollowUps(sessionId, () => []);
  }, [updateComposerFollowUps]);

  const setSessionLoading = useCallback((sessionId: string, loading: boolean) => {
    const next = new Set(loadingSessionIdsRef.current);
    if (loading) {
      next.add(sessionId);
    } else {
      next.delete(sessionId);
    }
    loadingSessionIdsRef.current = next;
    setLoadingSessionIds(Array.from(next));
  }, []);

  const isSessionLoading = useCallback((sessionId: string | null | undefined) => {
    return Boolean(sessionId && loadingSessionIdsRef.current.has(sessionId));
  }, []);

  const handleRemovePendingAgentHostInput = useCallback(async (sessionId: string, promptId: string) => {
    const removed = await removePendingAgentHostInput(sessionId, promptId);
    if (!removed) return false;
    updateComposerFollowUps(sessionId, (items) => items.filter((item) => item.id !== promptId));
    return true;
  }, [updateComposerFollowUps]);

  const handleUpdateComposerQueue = useCallback(async (sessionId: string, promptId: string, action: ComposerQueueAction) => {
    const updated = await updateAgentHostComposerQueue(sessionId, promptId, action);
    if (!updated) return false;
    updateComposerFollowUps(sessionId, (items) => items.map((item) => item.id !== promptId ? item : action.kind === "steer"
      ? { ...item, mode: "steer", deliveryMode: "steer" }
      : { ...item, message: { ...item.message, content: action.content.trim() } }));
    return true;
  }, [updateComposerFollowUps]);

  const startSessionRun = useCallback(
    (sessionId: string | null | undefined, abortController: AbortController) => {
      if (!sessionId) return 0;
      const runId = (sessionRunIdsRef.current.get(sessionId) ?? 0) + 1;
      sessionRunIdsRef.current.set(sessionId, runId);
      abortControllersRef.current.set(sessionId, abortController);
      // 兜底看门狗：任何环节永久挂起时硬性中断，交由错误处理给出提示
      const previous = runWatchdogRef.current.get(sessionId);
      if (previous) clearTimeout(previous);
      const watchdog = setTimeout(() => {
        if (sessionRunIdsRef.current.get(sessionId) !== runId) return;
        if (abortControllersRef.current.get(sessionId) !== abortController) return;
        watchdogAbortedSessionIdsRef.current.add(sessionId);
        abortController.abort();
      }, RUN_WATCHDOG_MS);
      runWatchdogRef.current.set(sessionId, watchdog);
      setSessionLoading(sessionId, true);
      return runId;
    },
    [setSessionLoading]
  );

  const isCurrentSessionRun = useCallback((sessionId: string | null | undefined, runId: number, abortController: AbortController) => {
    if (!sessionId) return !abortController.signal.aborted;
    return sessionRunIdsRef.current.get(sessionId) === runId && !abortController.signal.aborted;
  }, []);

  const canAppendRunStep = useCallback((sessionId: string | null | undefined, runId: number, controller: AbortController, step: ChatStep) => {
    // The Host continues to emit durable tool receipts after a stop request.
    // Allow them only while this is still the run that owns the transcript.
    if (sessionId && sessionRunIdsRef.current.get(sessionId) !== runId) return false;
    return !controller.signal.aborted
      || (step.type === "tool_call" && step.id !== undefined)
      || (step.type === "model_retry" && ["completed", "failed", "interrupted"].includes(step.phase));
  }, []);

  const finishSessionRun = useCallback(
    (sessionId: string | null | undefined, runId: number, abortController: AbortController) => {
      clarificationStore.abortRun(sessionId, runId);
      if (!sessionId) return;
      if (sessionRunIdsRef.current.get(sessionId) !== runId) return;
      if (abortControllersRef.current.get(sessionId) !== abortController) return;
      abortControllersRef.current.delete(sessionId);
      subAgentContextRef.current = null;
      const watchdog = runWatchdogRef.current.get(sessionId);
      if (watchdog) {
        clearTimeout(watchdog);
        runWatchdogRef.current.delete(sessionId);
      }
      setSessionLoading(sessionId, false);
    },
    [setSessionLoading]
  );

  const setConversationMessagesForSession = useCallback(
    (sessionId: string | null | undefined, nextMessages: Message[] | ((current: Message[]) => Message[])) => {
      if (sessionId) {
        updateChatSessionMessages(sessionId, nextMessages);
        return;
      }
      setMessages(nextMessages);
    },
    [setMessages, updateChatSessionMessages]
  );

  const markInterruptedHostTurn = useCallback((sessionId: string | null | undefined, runId: number, turn: AgentHostTurnMetadata) => {
    if (sessionId && sessionRunIdsRef.current.get(sessionId) !== runId) return;
    setConversationMessagesForSession(sessionId, (messages) => {
      const last = messages[messages.length - 1];
      if (last?.role !== "project") return messages;
      return [...messages.slice(0, -1), { ...last, agentHost: turn }];
    });
  }, [setConversationMessagesForSession]);

  const setLastProjectContent = useCallback(
    (sessionId: string | null | undefined, content: string) => {
      const updateLastProject = (prev: Message[]) => {
        if (prev.length === 0) {
          return prev;
        }
        const lastIdx = prev.length - 1;
        const lastMessage = prev[lastIdx];
        if (lastMessage.role !== "project") {
          return prev;
        }
        if (lastMessage.content === content) {
          return prev;
        }
        const updated = [...prev];
        updated[lastIdx] = { ...lastMessage, content };
        return updated;
      };

      if (sessionId) {
        updateChatSessionMessages(sessionId, updateLastProject);
        return;
      }

      setMessages(updateLastProject);
    },
    [setMessages, updateChatSessionMessages]
  );

  /** 流式思考链写入最后一条 project 消息（与 setLastProjectContent 互不覆盖） */
  const setLastProjectReasoning = useCallback(
    (sessionId: string | null | undefined, reasoning: string) => {
      const updateLastProject = (prev: Message[]) => {
        if (prev.length === 0) {
          return prev;
        }
        const lastIdx = prev.length - 1;
        const lastMessage = prev[lastIdx];
        if (lastMessage.role !== "project") {
          return prev;
        }
        if ((lastMessage.reasoning ?? "") === reasoning) {
          return prev;
        }
        const updated = [...prev];
        updated[lastIdx] = { ...lastMessage, reasoning };
        return updated;
      };

      if (sessionId) {
        updateChatSessionMessages(sessionId, updateLastProject);
        return;
      }

      setMessages(updateLastProject);
    },
    [setMessages, updateChatSessionMessages]
  );

  /** 流式追加工具调用步骤到最后一条 project 消息的 steps 字段（实时上屏 UI）。
   *  running 过渡态步骤在完成后由同工具同参数的最终步骤「原地升级」，保持时间线顺序。 */
  const appendLastProjectStep = useCallback(
    (sessionId: string | null | undefined, step: ChatStep) => {
      const updateLastProject = (prev: Message[]) => {
        if (prev.length === 0) return prev;
        const lastIdx = prev.length - 1;
        const lastMessage = prev[lastIdx];
        if (lastMessage.role !== "project") return prev;
        const existing = (lastMessage.steps ?? []) as ChatStep[];
        /** 两步「同一调用」的匹配：当 arguments 字符串完全一致时按精确匹配升级；
         *  fallthrough 时允许同名工具完成 step 替换最近一条同名 running step（兜底 streaming 期间
         *  与完成态 arguments 出现空白/编码/重试参数微差的场景，避免运行步孤立被打成 interrupted）。 */
        const sameCall = (a: ChatStep, b: ChatStep): a is Extract<ChatStep, { type: "tool_call" }> =>
          a.type === "tool_call" && b.type === "tool_call" && a.name === b.name && a.arguments === b.arguments;
        const sameToolName = (a: ChatStep, b: Extract<ChatStep, { type: "tool_call" }>): a is Extract<ChatStep, { type: "tool_call" }> =>
          a.type === "tool_call" && a.name === b.name;

        let nextSteps: ChatStep[];
        if (step.type === "action" && step.dispatchId) {
          // 子智能体派遣 / 专家团阶段卡片：按 dispatchId 原地升级，实时把内部步骤并入嵌套容器。
          const dispatchIdx = existing.findIndex(
            (candidate) => candidate.type === "action" && candidate.dispatchId === step.dispatchId
          );
          if (dispatchIdx >= 0) {
            nextSteps = existing.slice();
            nextSteps[dispatchIdx] = step;
          } else {
            nextSteps = [...existing, step];
          }
        } else if (step.type === "tool_call" && step.status === "running") {
          // running 过渡态：优先按 Host 调用 ID 幂等去重；旧链路没有 ID 时按同工具同参数去重。
          if (
            (step.id && existing.some((s) => s.type === "tool_call" && s.id === step.id))
            || existing.some((s) => sameCall(s, step) && s.status === "running")
          ) {
            return prev;
          }
          nextSteps = [...existing, step];
        } else if (step.type === "tool_call") {
          // 完成态：先尝试精确匹配（同名+同参数）的 running 步骤原地升级；
          // 失败时回退到「同名最近一条 running 步骤」兜底升级，避免因参数序列化差异导致
          // 运行步骤孤立被 settlement 误判为 interrupted。
          const runningIdx = existing.findIndex(
            (s) => step.id !== undefined && s.type === "tool_call" && s.id === step.id
              || (step.id === undefined && sameCall(s, step) && s.status === "running"),
          );
          let replaceIdx = runningIdx;
          if (replaceIdx < 0) {
            for (let i = existing.length - 1; i >= 0; i--) {
              const candidate = existing[i];
              if (step.id === undefined && candidate.type === "tool_call" && candidate.status === "running" && sameToolName(candidate, step)) {
                replaceIdx = i;
                break;
              }
            }
          }
          if (replaceIdx >= 0) {
            nextSteps = existing.slice();
            nextSteps[replaceIdx] = step;
          } else if (existing.some((s) => sameCall(s, step) && s.status !== "running")) {
            return prev;
          } else {
            nextSteps = [...existing, step];
          }
        } else if (step.type === "model_retry") {
          nextSteps = upsertModelRetryStep(existing, step);
          if (nextSteps === existing) return prev;
        } else {
          // artifact 等其他类型：按 artifactId 幂等去重
          if (step.type === "artifact" && existing.some((s) => s.type === "artifact" && s.artifactId === step.artifactId)) {
            return prev;
          }
          nextSteps = [...existing, step];
        }
        const updated = [...prev];
        updated[lastIdx] = { ...lastMessage, steps: nextSteps };
        return updated;
      };
      if (sessionId) {
        updateChatSessionMessages(sessionId, updateLastProject);
        return;
      }
      setMessages(updateLastProject);
    },
    [setMessages, updateChatSessionMessages]
  );

  const updateBackgroundSubAgentStep = useCallback(
    (sessionId: string | null | undefined, step: ChatStep) => {
      if (step.type !== "action" || !step.dispatchId) return;
      const update = (current: Message[]) => {
        let found = false;
        const next = current.map((message) => {
          if (message.role !== "project" || !message.steps?.length) return message;
          const steps = message.steps as ChatStep[];
          const index = steps.findIndex((candidate) => candidate.type === "action" && candidate.dispatchId === step.dispatchId);
          if (index < 0) return message;
          found = true;
          const updatedSteps = [...steps];
          updatedSteps[index] = step;
          return { ...message, steps: updatedSteps };
        });
        if (found) return next;
        const lastIndex = next.length - 1;
        if (lastIndex >= 0 && next[lastIndex].role === "project") {
          const message = next[lastIndex];
          return [...next.slice(0, lastIndex), { ...message, steps: [...(message.steps ?? []), step] }];
        }
        return next;
      };
      if (sessionId) updateChatSessionMessages(sessionId, update);
      else setMessages(update);
    },
    [setMessages, updateChatSessionMessages],
  );

  const updateExpertTeamParentStep = useCallback(
    (sessionId: string | null | undefined, step: ChatStep) => {
      if (step.type !== "action" || !step.expertTeamId || !step.backgroundRunId) {
        updateBackgroundSubAgentStep(sessionId, step);
        return;
      }
      const update = (prev: Message[]) => {
        if (prev.length === 0) return prev;
        const lastIndex = prev.length - 1;
        if (prev[lastIndex].role !== "project") return prev;
        const steps = [...(prev[lastIndex].steps ?? [])];
        const existing = steps.find((candidate) =>
          candidate.type === "action"
          && candidate.expertTeamId === step.expertTeamId
          && Boolean(candidate.backgroundRunId));
        if (!existing || existing.type !== "action") {
          steps.push(step);
        } else {
          const existingMembers = (existing.subSteps ?? []).filter((member) =>
            member.type === "action" && member.backgroundRunId && member.backgroundRunId !== step.backgroundRunId);
          const nextExisting: ChatStep = {
            ...existing,
            ...(step.detail ? { detail: step.detail } : {}),
            ...(step.status ? { status: step.status } : { status: existing.status }),
            subSteps: [...existingMembers, step],
          };
          steps[steps.indexOf(existing)] = nextExisting;
        }
        const next = [...prev];
        next[lastIndex] = { ...next[lastIndex], steps };
        return next;
      };
      if (sessionId) updateChatSessionMessages(sessionId, update);
      else setMessages(update);
    },
    [setMessages, updateBackgroundSubAgentStep, updateChatSessionMessages],
  );

  const persistBackgroundSubAgentOutcome = useCallback(
    (sessionId: string, task: string, content: string) => {
      updateChatSessionMessages(sessionId, (current) => {
        const taskIndex = current.findIndex((message) => message.role === "user" && message.content === task);
        const projectIndex = taskIndex >= 0
          ? current.findIndex((message, index) => index > taskIndex && message.role === "project")
          : -1;
        const outcome: Message = { role: "project", content };
        if (projectIndex < 0) return [...current, outcome];
        const next = [...current];
        next[projectIndex] = { ...next[projectIndex], ...outcome };
        return next;
      });
    },
    [updateChatSessionMessages],
  );

  const createBackgroundSubAgentStarter = useCallback(
    (options: {
      getParentSessionId: () => string | null;
      project: Project | null;
      cwd: string;
      parentRunId: string;
      /** Marks child runs that must not wait for an interactive UI. */
      unattended?: boolean;
      /** Selected expert-team identity, if this turn was dispatched as a team. */
      expertTeamId?: string;
      expertTeamName?: string;
      /** Selected expert-team run, if this turn was dispatched as a team. */
      teamRunId?: string;
      teamMemberId?: string;
    }): NonNullable<SubAgentRunContext["startBackgroundSubAgent"]> => async (task) => {
      const parentSessionId = options.getParentSessionId();
      if (!parentSessionId) throw new Error("请先保存父会话，再派遣后台子 Agent。");
      const allowedTools = new Set(task.tools.map((tool) => tool.name));
      const childSession = createDetachedSession(
        options.project?.id ?? DEFAULT_PROJECT_ID,
        `后台子 Agent · ${task.task.slice(0, 48)}`,
      );
      const childSessionId = childSession.id;
      createBackgroundSubAgentRecord({
        runId: task.runId,
        parentSessionId,
        childSessionId,
        task: task.task,
        model: task.model,
        ...(task.expertId ? { expertId: task.expertId } : {}),
        ...(task.expertName ? { expertName: task.expertName } : {}),
        ...(task.expertTeamId ? { expertTeamId: task.expertTeamId } : {}),
        ...(task.expertTeamName ? { expertTeamName: task.expertTeamName } : {}),
        ...(task.teamRunId ? { teamRunId: task.teamRunId } : {}),
        ...(task.teamMemberId ? { teamMemberId: task.teamMemberId } : {}),
        projectId: task.projectId,
      });
      updateChatSessionMessages(childSessionId, [
        { role: "user", content: task.task },
        { role: "project", content: "", reasoning: "", steps: [] },
      ]);
      transitionBackgroundSubAgent(task.runId, "running");
      const childAbortController = new AbortController();
      abortControllersRef.current.set(childSession.id, childAbortController);
      setSessionLoading(childSession.id, true);
      const childStreamFilter = createStructuredOutputFilter();
      const updateChildStreamPreview = createPreviewThrottler(16, () =>
        setLastProjectContent(childSessionId, childStreamFilter.getVisibleText()),
      );
      let childReasoning = "";
      const updateChildReasoningPreview = createPreviewThrottler(33, () =>
        setLastProjectReasoning(childSessionId, childReasoning),
      );
      void runAgentHostTurn({
        omniSessionId: childSession.id,
        cwd: options.cwd,
        title: childSession.title,
        project: options.project?.id ? { id: options.project.id, title: options.project.title } : undefined,
        history: [],
        prompt: task.task,
        modelId: task.model,
        modelConfig: createAgentModelConfig(task.model, {
          temperature: getUsagePreferencesForModel(task.model).temperature,
          maxTokens: resolveMaxOutputTokens(modelRegistry.getModelConfig(task.model), getUsagePreferencesForModel(task.model).maxOutputTokens),
        }),
        system: task.systemPrompt,
        tools: task.tools,
        signal: childAbortController.signal,
        runIdentity: {
          runId: task.runId,
          source: "subagent",
          parentRunId: options.parentRunId,
          ...(options.unattended ? { unattended: true } : {}),
          ...(options.expertTeamId ? { expertTeamId: options.expertTeamId } : {}),
          ...(options.expertTeamName ? { expertTeamName: options.expertTeamName } : {}),
          ...(options.teamRunId ? { teamRunId: options.teamRunId } : {}),
        },
        executeClientToolCall: async (call, { signal }) => {
          signal.throwIfAborted();
          if (!allowedTools.has(call.name) || call.name === "agent") {
            throw new Error("后台子 Agent 无权调用此工具。");
          }
          if (call.name.startsWith("mcp__")) {
            return executeMcpToolCall(call.name, call.arguments, undefined, signal);
          }
          const { args, rawObject } = extractToolCallArgsDetailed(call.arguments);
          const result = await executeLocalTool({
            activeProject: options.project,
            activeChatId: childSessionId,
            confirmationScope: {
              sessionId: childSessionId,
              workspacePath: options.cwd,
              signal,
            },
            getChatSessionById,
            searchChatSessions,
            getWorkspacePathForSession: (targetSessionId) => targetSessionId === childSessionId
              ? options.cwd
              : workspacePathResolverRef.current(targetSessionId),
          }, { command: toolCallNameToCommand(call.name), args, rawObject });
          return formatToolCallResult(result);
        },
        onChunk: (chunk) => {
          childStreamFilter.append(chunk);
          updateChildStreamPreview();
        },
        onReasoning: (reasoning) => {
          childReasoning += reasoning;
          updateChildReasoningPreview();
        },
        onToolStep: (step) => {
          appendLastProjectStep(childSessionId, step);
          task.onToolStep(step);
        },
        onPromptQueued: (sessionId, promptId) => {
          transitionBackgroundSubAgent(task.runId, "running", { hostInput: { sessionId, promptId } });
        },
      }).then((result) => {
        const report = result.content.trim();
        const completed = Boolean(report);
        updateChildStreamPreview(true);
        updateChildReasoningPreview(true);
        transitionBackgroundSubAgent(task.runId, completed ? "completed" : "failed", {
          ...(report ? { report } : {}),
          ...(!report ? { error: "子 Agent 未返回有效报告" } : {}),
        });
        void notifyBackgroundSubAgentOutcome({
          status: completed ? "completed" : "failed",
          task: task.task,
          ...(report ? { report } : {}),
          ...(!report ? { error: "子 Agent 未返回有效报告" } : {}),
          ...(task.expertName ? { expertName: task.expertName } : {}),
        });
        task.onComplete({
          status: completed ? "completed" : "failed",
          ...(report ? { report } : {}),
          ...(!report ? { error: "子 Agent 未返回有效报告" } : {}),
        });
        updateChatSessionMessages(childSession.id, (current) => {
          const projectIndex = current.findIndex((message, index) => index > 0 && message.role === "project");
          const outcome: Message = {
            role: "project",
            content: report || "子 Agent 未返回有效报告。",
            reasoning: result.reasoning ?? childReasoning,
            steps: result.steps,
            toolCallResults: result.toolCallResults,
          };
          if (projectIndex < 0) return [...current, outcome];
          const next = [...current];
          next[projectIndex] = { ...next[projectIndex], ...outcome };
          return next;
        });
      }).catch((error: unknown) => {
        const aborted = error instanceof DOMException && error.name === "AbortError";
        const message = error instanceof Error ? error.message : String(error);
        updateChildStreamPreview(true);
        updateChildReasoningPreview(true);
        transitionBackgroundSubAgent(task.runId, aborted ? "interrupted" : "failed", { error: message });
        void notifyBackgroundSubAgentOutcome({
          status: aborted ? "interrupted" : "failed",
          task: task.task,
          error: message,
          ...(task.expertName ? { expertName: task.expertName } : {}),
        });
        task.onComplete({ status: aborted ? "interrupted" : "failed", error: message });
        persistBackgroundSubAgentOutcome(
          childSession.id,
          task.task,
          `子 Agent ${aborted ? "已中断" : "执行失败"}：${message}`,
        );
      }).finally(() => {
        if (abortControllersRef.current.get(childSession.id) === childAbortController) {
          abortControllersRef.current.delete(childSession.id);
        }
        setSessionLoading(childSession.id, false);
      });
      updateBackgroundSubAgentStep(parentSessionId, {
        type: "action",
        label: "后台子 Agent 运行中",
        ...(task.expertName ? { title: task.expertName } : { title: "Sub Agent" }),
        detail: `${task.task.slice(0, 80)} · ${task.model}`,
        icon: "UserCog",
        ...(task.expertTeamId ? { expertTeamId: task.expertTeamId } : {}),
        ...(task.expertTeamName ? { expertTeamName: task.expertTeamName } : {}),
        dispatchId: task.runId,
        backgroundRunId: task.runId,
        status: "running",
        subSteps: [],
      });
    },
    [appendLastProjectStep, createDetachedSession, getChatSessionById, persistBackgroundSubAgentOutcome, searchChatSessions, setLastProjectContent, setLastProjectReasoning, setSessionLoading, updateBackgroundSubAgentStep, updateChatSessionMessages],
  );

  const createBackgroundSubAgentManager = useCallback(
    (getParentSessionId: () => string | null): NonNullable<SubAgentRunContext["manageBackgroundSubAgent"]> => async (request) => {
      const parentSessionId = getParentSessionId();
      if (!parentSessionId) throw new Error("当前对话尚未建立后台任务所有权。");
      const records = listBackgroundSubAgents(parentSessionId);
      if (request.action === "list") {
        return records.length
          ? records.map((record) => `${record.runId} | ${record.status} | ${record.task.slice(0, 100)}`).join("\n")
          : "当前会话没有后台子 Agent 任务。";
      }
      if (request.action === "create-task") {
        const teamRun = expertTeamRegistry.listRunsForParentSession(parentSessionId)
          .find((entry) => entry.id === request.runId);
        if (!teamRun) throw new Error("找不到当前会话拥有的团队运行 runId");
        const task = expertTeamRegistry.createTask(teamRun.id, {
          title: request.title ?? "",
          description: request.description ?? "",
          ownerMemberId: request.ownerMemberId ?? "",
          ...(request.blockedBy?.length ? { blockedBy: request.blockedBy } : {}),
        });
        const ownerMemberId = task.ownerMemberId;
        if (!ownerMemberId) throw new Error("追加任务结果缺少负责人");
        const notification = await notifyExpertTeamTaskAssignment({
          parentSessionId,
          taskId: task.id,
          taskTitle: task.title,
          ownerMemberId,
          reason: "created",
        });
        return `已追加团队任务 ${task.id} | pending | 负责人 ${ownerMemberId}${task.blockedBy.length ? ` | 依赖 ${task.blockedBy.join("、")}` : ""}${notification === "notified" ? " | 已通知活跃后台会话" : " | 将由下次派遣消费"}`;
      }
      if (request.action === "update-task") {
        const teamRun = expertTeamRegistry.listRunsForParentSession(parentSessionId)
          .find((entry) => entry.id === request.runId);
        if (!teamRun) throw new Error("找不到当前会话拥有的团队运行 runId");
        const task = expertTeamRegistry.updateTaskStatus(teamRun.id, request.taskId ?? "", {
          status: request.taskStatus ?? "in_progress",
          claimedBy: request.ownerMemberId ?? "",
          ...(request.taskReport?.trim() ? { report: request.taskReport.trim() } : {}),
        });
        const suffix = task.status === "in_progress"
          ? "已认领"
          : task.status === "completed"
            ? "已完成"
            : "受阻";
        return `团队任务 ${task.id} | ${task.status} | ${suffix}`;
      }
      if (request.action === "reassign-task") {
        const teamRun = expertTeamRegistry.listRunsForParentSession(parentSessionId)
          .find((entry) => entry.id === request.runId);
        if (!teamRun) throw new Error("找不到当前会话拥有的团队运行 runId");
        const task = expertTeamRegistry.reassignTask(teamRun.id, request.taskId ?? "", {
          ownerMemberId: request.ownerMemberId ?? "",
          ...(request.reason?.trim() ? { reason: request.reason.trim() } : {}),
        });
        const ownerMemberId = task.ownerMemberId;
        if (!ownerMemberId) throw new Error("重派结果缺少新负责人");
        const notification = await notifyExpertTeamTaskAssignment({
          parentSessionId,
          taskId: task.id,
          taskTitle: task.title,
          ownerMemberId,
          reason: "reassigned",
        });
        return notification === "notified"
          ? `团队任务 ${task.id} | ${task.status} | 负责人 ${ownerMemberId}；已通知其活跃后台会话接手。`
          : `团队任务 ${task.id} | ${task.status} | 负责人 ${ownerMemberId}；该成员没有活跃后台会话，将在下次派遣时消费。`;
      }
      const record = request.runId ? readBackgroundSubAgent(request.runId) : null;
      if (!record || record.parentSessionId !== parentSessionId) {
        throw new Error("找不到当前会话拥有的后台子 Agent runId");
      }
      const isActive = isBackgroundSubAgentActive(record.status);
      const reconcile = () => reconcileBackgroundSubAgent(record, {
        readOutcome: readAgentHostTurnOutcome,
        shouldApply: () => !abortControllersRef.current.has(record.childSessionId),
        onSettled: (next) => {
          if (isBackgroundSubAgentNotificationStatus(next.status)) {
            void notifyBackgroundSubAgentOutcome({
              status: next.status,
              task: next.task,
              report: next.report,
              error: next.error,
              expertName: next.expertName,
            });
          }
        },
        persistOutcome: persistBackgroundSubAgentOutcome,
      });
      const summarizeRun = (latest: ReturnType<typeof readBackgroundSubAgent>) => {
        const current = latest ?? record;
        return `${current.runId} | ${current.status} | ${current.task}${current.report ? `\n\n${current.report}` : ""}${current.error ? `\n\n${current.error}` : ""}`;
      };
      if (request.action === "wait") {
        if (!isActive) {
          await reconcile();
          return summarizeRun(readBackgroundSubAgent(record.runId) ?? record);
        }
        const timeoutMs = Math.max(1, Math.min(request.timeoutMs ?? 30_000, 120_000));
        const deadline = Date.now() + timeoutMs;
        const poll = request.signal ?? contextSignalRef.current;
        while (Date.now() < deadline) {
          const current = readBackgroundSubAgent(record.runId);
          if (current && !isBackgroundSubAgentActive(current.status)) return summarizeRun(current);
          if (poll?.aborted) throw new Error("等待后台子 Agent 已取消");
          await new Promise((resolve) => setTimeout(resolve, Math.min(500, Math.max(1, deadline - Date.now()))));
        }
        await reconcile();
        const latest = readBackgroundSubAgent(record.runId) ?? record;
        if (!isBackgroundSubAgentActive(latest.status)) return summarizeRun(latest);
        return `${latest.runId} | wait-timeout | ${latest.task}\n\n等待 ${timeoutMs}ms 后仍在运行；请稍后用 status 查询，不要自动重跑。`;
      }
      if (!isActive && request.action === "interrupt") {
        // A run can settle between the model's status check and its interrupt
        // request. Returning the durable summary is more useful than forcing
        // another status round-trip.
        await reconcile();
        const settled = readBackgroundSubAgent(record.runId) ?? record;
        return `后台子 Agent ${settled.runId} | ${settled.status} | ${settled.task}${settled.report ? `\n\n${settled.report}` : ""}${settled.error ? `\n\n${settled.error}` : ""}`;
      }
      if (!isActive && request.action === "message") {
        throw new Error("该后台子 Agent 已结束，追加指令不生效，请使用 status 查看结果。");
      }
      if (request.action === "interrupt") {
        const cancelled = await cancelAgentHostTurn(record.childSessionId, "已由父会话中断");
        if (!cancelled) throw new Error("后台子 Agent 没有可中断的 Agent Host 会话");
        await reconcile();
        const final = readBackgroundSubAgent(record.runId) ?? record;
        if (isBackgroundSubAgentActive(final.status)) {
          return `已请求停止后台子 Agent ${final.runId}；尚未取得执行终态，请稍后用 status 核对。`;
        }
        const card = backgroundSubAgentCardProjection(final);
        updateExpertTeamParentStep(parentSessionId, {
          type: "action",
          ...card,
        });
        return `后台子 Agent ${final.runId} | ${final.status} | ${final.task}${final.report ? `\n\n${final.report}` : ""}${final.error ? `\n\n${final.error}` : ""}`;
      }
      if (request.action === "message") {
        if (!request.message?.trim()) throw new Error("追加指令不能为空");
        await steerAgentHostTurn({
          omniSessionId: record.childSessionId,
          content: request.message.trim(),
          modelId: record.model,
          startupTimeoutMs: 2_000,
        });
        return `已将补充指令发送给后台子 Agent ${record.runId}。`;
      }
      await reconcile();
      const latest = readBackgroundSubAgent(record.runId) ?? record;
      return summarizeRun(latest);
    }, [persistBackgroundSubAgentOutcome, updateExpertTeamParentStep],
  );

  useEffect(() => {
    if (!activeChatId) return;
    let cancelled = false;
    const parentRuns = listBackgroundSubAgents(activeChatId);
    const activeChildRun = findBackgroundSubAgentByChildSession(activeChatId);
    const runs = activeChildRun && !parentRuns.some((record) => record.runId === activeChildRun.runId)
      ? [...parentRuns, activeChildRun]
      : parentRuns;
    void Promise.all(runs.map(async (record) => {
      try {
        const next = await reconcileBackgroundSubAgent(record, {
          readOutcome: readAgentHostTurnOutcome,
          shouldApply: () => !cancelled && !abortControllersRef.current.has(record.childSessionId),
          onSettled: (settled) => {
            if (isBackgroundSubAgentNotificationStatus(settled.status)) {
              void notifyBackgroundSubAgentOutcome({
                status: settled.status,
                task: settled.task,
                report: settled.report,
                error: settled.error,
                expertName: settled.expertName,
              });
            }
          },
          persistOutcome: persistBackgroundSubAgentOutcome,
        });
        if (cancelled || !next) return;
        setSessionLoading(next.childSessionId, isBackgroundSubAgentActive(next.status));
        if (isBackgroundSubAgentActive(next.status)) return;
        const card = backgroundSubAgentCardProjection(next);
        updateBackgroundSubAgentStep(record.parentSessionId, {
          type: "action",
          ...card,
          subSteps: [],
        });
      } catch (error) {
        // The Host may still be starting. Leave durable state untouched and
        // let the next explicit status request reconcile it.
        console.warn("恢复后台子 Agent 状态失败", error);
      }
    }));
    return () => { cancelled = true; };
  }, [activeChatId, persistBackgroundSubAgentOutcome, setSessionLoading, updateBackgroundSubAgentStep]);

  /** 流式推理增量合入时间线：最后一段是 reasoning 则追加文本（逐字上屏），否则新开一段 reasoning 步骤。
   *  与 appendLastProjectStep 配合，保证流式期间「思考 → 工具 → 思考」在时间线里实时可见。 */
  const appendReasoningStepDelta = useCallback(
    (sessionId: string | null | undefined, delta: string) => {
      if (!delta) return;
      const updateLastProject = (prev: Message[]) => {
        if (prev.length === 0) return prev;
        const lastIdx = prev.length - 1;
        const lastMessage = prev[lastIdx];
        if (lastMessage.role !== "project") return prev;
        const existing = (lastMessage.steps ?? []) as ChatStep[];
        const last = existing[existing.length - 1];
        let nextSteps: ChatStep[];
        if (last && last.type === "reasoning") {
          nextSteps = existing.slice();
          nextSteps[nextSteps.length - 1] = { type: "reasoning", text: last.text + delta };
        } else {
          nextSteps = [...existing, { type: "reasoning", text: delta }];
        }
        const updated = [...prev];
        updated[lastIdx] = { ...lastMessage, steps: nextSteps };
        return updated;
      };
      if (sessionId) {
        updateChatSessionMessages(sessionId, updateLastProject);
        return;
      }
      setMessages(updateLastProject);
    },
    [setMessages, updateChatSessionMessages]
  );

  const executionModel = resolveExecutionModelId({
    projectModelId: activeProject?.defaultModelId,
    currentModelId: currentModel,
    availableModels,
  });
  const projectSystemPrompt = activeProject?.systemPrompt?.trim() ? activeProject.systemPrompt.trim() : undefined;

  const getScopedConversationMessages = useCallback(() => {
    if (!activeChatId) {
      return messages;
    }

    const session = getChatSessionById(activeChatId);
    if (!session) {
      return messages;
    }

    if (activeProject?.id && session.projectId && session.projectId !== activeProject.id) {
      return [] as Message[];
    }

    // Use the visible pane messages as the source of truth to avoid
    // stale-session races right after switching/creating conversations.
    return messages;
  }, [activeProject?.id, activeChatId, getChatSessionById, messages]);

  const resolveProjectSystemPrompt = useCallback(
    (projectOverride?: Project | null) => {
      const targetProject = projectOverride ?? activeProject;
      return targetProject?.systemPrompt?.trim() ? targetProject.systemPrompt.trim() : undefined;
    },
    [activeProject]
  );

  const resolvePetThoughtTitle = useCallback(
    (sessionId: string | null | undefined, conversationMessages: Message[]) => {
      const sessionTitle = sessionId ? getChatSessionById(sessionId)?.title?.trim() : "";
      const placeholderTitle = getChatSessionTitle([]).trim();
      if (sessionTitle && sessionTitle !== placeholderTitle) {
        return sessionTitle;
      }

      const inferredTitle = getChatSessionTitle(conversationMessages).trim();
      if (inferredTitle && inferredTitle !== placeholderTitle) {
        return inferredTitle;
      }

      if (sessionTitle) {
        return sessionTitle;
      }

      return activeProject?.kind === "basic" ? "Omni" : activeProject?.title?.trim() || "Omni";
    },
    [activeProject?.kind, activeProject?.title, getChatSessionById]
  );

  const resolvePetThoughtResponseCount = useCallback((sessionId: string | null | undefined) => {
    if (sessionId) {
      pendingPetThoughtSessionIdsRef.current.add(sessionId);
    }
    return Math.max(1, pendingPetThoughtSessionIdsRef.current.size || (sessionId ? 1 : 0));
  }, []);

  const clearPetThoughtSession = useCallback((sessionId: string | null | undefined) => {
    if (!sessionId) {
      return;
    }
    pendingPetThoughtSessionIdsRef.current.delete(sessionId);
  }, []);

  const clearPetThoughtTimer = useCallback(() => {
    if (petThoughtClearTimerRef.current !== null) {
      window.clearTimeout(petThoughtClearTimerRef.current);
      petThoughtClearTimerRef.current = null;
    }
  }, []);

  const broadcastPetThoughtQueue = useCallback((queue: PetThoughtState[], currentThought: PetThoughtState | null) => {
    if (!canUseTauriEvents()) {
      return;
    }

    safelyEmitPetThoughtEvent("omni-pet-thought-changed", currentThought);
    safelyEmitPetThoughtEvent("omni-pet-thought-queue-changed", queue);
    safelyEmitPetThoughtEventTo(COMPACT_WINDOW_LABEL, "omni-pet-thought-changed", currentThought);
    safelyEmitPetThoughtEventTo(COMPACT_WINDOW_LABEL, "omni-pet-thought-queue-changed", queue);
    safelyEmitPetThoughtEventTo(PET_THOUGHT_WINDOW_LABEL, "omni-pet-thought-queue-changed", queue);
  }, []);

  const emitPetThoughtQueue = useCallback(
    (queue: PetThoughtState[]) => {
      petThoughtQueueRef.current = queue;
      const currentThought = queue[0] ?? null;
      petThoughtRef.current = currentThought;
      broadcastPetThoughtQueue(queue, currentThought);
    },
    [broadcastPetThoughtQueue]
  );

  const emitPetThought = useCallback((state: PetThoughtState | null) => {
    if (!state) {
      emitPetThoughtQueue([]);
      return;
    }

    const nextKey = getPetThoughtKey(state);
    const currentQueue = petThoughtQueueRef.current;
    const currentIndex = currentQueue.findIndex((item) => getPetThoughtKey(item) === nextKey);
    const nextQueue =
      currentIndex >= 0
        ? currentQueue.map((item, index) => (index === currentIndex ? state : item))
        : currentQueue[0]?.status === "thinking"
          ? [currentQueue[0], state, ...currentQueue.slice(1)]
          : [state, ...currentQueue];

    emitPetThoughtQueue(nextQueue.slice(0, PET_THOUGHT_QUEUE_LIMIT));
  }, [emitPetThoughtQueue]);

  const removePetThought = useCallback(
    (target: { sessionId?: string | null; thoughtId?: string | null }) => {
      const nextQueue = petThoughtQueueRef.current.filter((thought) => !matchesPetThought(thought, target));
      emitPetThoughtQueue(nextQueue);
    },
    [emitPetThoughtQueue]
  );

  const createPetThoughtId = useCallback((sessionId: string | null | undefined) => {
    return `${sessionId || "adhoc"}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
  }, []);

  const isCurrentPetThought = useCallback((thoughtId: string | null | undefined, sessionId: string | null | undefined) => {
    if (!thoughtId) {
      return true;
    }

    const currentThought = sessionId
      ? petThoughtQueueRef.current.find((item) => item.sessionId === sessionId)
      : petThoughtQueueRef.current.find((item) => item.thoughtId === thoughtId);
    return !currentThought || currentThought.thoughtId === thoughtId;
  }, []);

  const dismissPetThoughtForVisibleMainSession = useCallback(
    async (target: { sessionId?: string | null; thoughtId?: string | null } = {}) => {
      if (isCompactWindow) {
        return;
      }

      const sessionId = target.sessionId ?? activeChatIdRef.current;
      if (!sessionId || activeChatIdRef.current !== sessionId) {
        return;
      }
      if (view !== "chat" || !(await isMainWindowUserVisible())) {
        return;
      }

      const matchingThought = target.thoughtId
        ? petThoughtQueueRef.current.find((thought) => matchesPetThought(thought, target))
        : petThoughtQueueRef.current.find((thought) => thought.sessionId === sessionId);
      if (!matchingThought) {
        return;
      }
      if (matchingThought.status === "thinking") {
        return;
      }
      if (!isCurrentPetThought(target.thoughtId ?? matchingThought.thoughtId ?? null, sessionId)) {
        return;
      }

      removePetThought({
        sessionId,
        thoughtId: target.thoughtId ?? matchingThought.thoughtId,
      });
      clearPetThoughtSession(sessionId);
    },
    [clearPetThoughtSession, isCompactWindow, isCurrentPetThought, removePetThought, view]
  );

  const startPetThought = useCallback(
    (sessionId: string | null | undefined, conversationMessages: Message[]) => {
      clearPetThoughtTimer();
      const thoughtId = createPetThoughtId(sessionId);
      activePetThoughtIdRef.current = thoughtId;
      const responseCount = resolvePetThoughtResponseCount(sessionId);
      emitPetThought({
        thoughtId,
        sessionId: sessionId ?? null,
        sessionTitle: resolvePetThoughtTitle(sessionId, conversationMessages),
        previewText: "",
        responseCount,
        status: "thinking",
        updatedAt: Date.now(),
      });
      return thoughtId;
    },
    [clearPetThoughtTimer, createPetThoughtId, emitPetThought, resolvePetThoughtResponseCount, resolvePetThoughtTitle]
  );

  const updatePetThought = useCallback(
    (thoughtId: string | null, sessionId: string | null | undefined, conversationMessages: Message[], previewText: string) => {
      if (!isCurrentPetThought(thoughtId, sessionId)) {
        return;
      }

      const responseCount = resolvePetThoughtResponseCount(sessionId);
      emitPetThought({
        thoughtId: thoughtId ?? activePetThoughtIdRef.current ?? undefined,
        sessionId: sessionId ?? null,
        sessionTitle: resolvePetThoughtTitle(sessionId, conversationMessages),
        previewText,
        responseCount,
        status: "thinking",
        updatedAt: Date.now(),
      });
    },
    [emitPetThought, isCurrentPetThought, resolvePetThoughtResponseCount, resolvePetThoughtTitle]
  );

  const completePetThought = useCallback(
    (thoughtId: string | null, sessionId: string | null | undefined, conversationMessages: Message[], previewText: string) => {
      if (!isCurrentPetThought(thoughtId, sessionId)) {
        return;
      }

      clearPetThoughtTimer();
      const responseCount = resolvePetThoughtResponseCount(sessionId);
      emitPetThought({
        thoughtId: thoughtId ?? activePetThoughtIdRef.current ?? undefined,
        sessionId: sessionId ?? null,
        sessionTitle: resolvePetThoughtTitle(sessionId, conversationMessages),
        previewText,
        responseCount,
        status: "complete",
        updatedAt: Date.now(),
      });
    },
    [clearPetThoughtTimer, emitPetThought, isCurrentPetThought, resolvePetThoughtResponseCount, resolvePetThoughtTitle]
  );

  const dismissPetThoughtWhenSessionVisible = useCallback(
    (sessionId: string | null | undefined, thoughtId: string | null | undefined) => {
      if (!sessionId) {
        return;
      }
      if (isCompactWindow) {
        return;
      }
      if (activeChatIdRef.current !== sessionId) {
        return;
      }
      clearPetThoughtTimer();
      petThoughtClearTimerRef.current = window.setTimeout(() => {
        petThoughtClearTimerRef.current = null;
        void dismissPetThoughtForVisibleMainSession({
          sessionId,
          thoughtId: thoughtId ?? undefined,
        });
      }, PET_THOUGHT_DISMISS_DELAY_MS);
    },
    [clearPetThoughtTimer, dismissPetThoughtForVisibleMainSession, isCompactWindow]
  );

  useEffect(() => {
    if (isCompactWindow || !canUseTauriEvents()) {
      return;
    }

    let unlistenRequest: (() => void) | undefined;
    let unlistenSyncRequest: (() => void) | undefined;
    let unlistenViewed: (() => void) | undefined;
    let unlistenClose: (() => void) | undefined;
    let unlistenFocus: (() => void) | undefined;
    void listen("omni-pet-thought-request", () => {
      const nextThought = petThoughtRef.current;
      const queue = petThoughtQueueRef.current;
      broadcastPetThoughtQueue(queue, nextThought);
    }).then((cleanup) => {
      unlistenRequest = cleanup;
    });
    void listen<PetThoughtSyncRequestPayload>("omni-pet-thought-sync-request", (event) => {
      const queue = [...petThoughtQueueRef.current];
      const currentThought = petThoughtRef.current;
      const requesterLabel = event.payload?.requesterLabel?.trim();
      if (!requesterLabel) {
        broadcastPetThoughtQueue(queue, currentThought);
        return;
      }
      const responsePayload: PetThoughtSyncResponsePayload = {
        requestId: event.payload?.requestId,
        queue,
        currentThought,
      };
      safelyEmitPetThoughtEventTo(requesterLabel, "omni-pet-thought-changed", currentThought);
      safelyEmitPetThoughtEventTo(requesterLabel, "omni-pet-thought-queue-changed", queue);
      safelyEmitPetThoughtEventTo(requesterLabel, "omni-pet-thought-sync-response", responsePayload);
    }).then((cleanup) => {
      unlistenSyncRequest = cleanup;
    });
    void listen<{ sessionId?: string | null; thoughtId?: string | null }>("omni-pet-thought-viewed", (event) => {
      void dismissPetThoughtForVisibleMainSession(event.payload ?? {});
    }).then((cleanup) => {
      unlistenViewed = cleanup;
    });
    void listen<{ sessionId?: string | null; thoughtId?: string | null }>("omni-pet-thought-close", (event) => {
      removePetThought(event.payload ?? {});
    }).then((cleanup) => {
      unlistenClose = cleanup;
    });
    void WebviewWindow.getByLabel(MAIN_WINDOW_LABEL)
      .then((mainWindow) =>
        mainWindow?.onFocusChanged(({ payload }) => {
          if (payload) {
            void dismissPetThoughtForVisibleMainSession();
          }
        })
      )
      .then((cleanup) => {
        unlistenFocus = cleanup;
      });

    return () => {
      unlistenRequest?.();
      unlistenSyncRequest?.();
      unlistenViewed?.();
      unlistenClose?.();
      unlistenFocus?.();
    };
  }, [broadcastPetThoughtQueue, dismissPetThoughtForVisibleMainSession, isCompactWindow, removePetThought]);

  useEffect(() => {
    if (isCompactWindow || view !== "chat" || !activeChatId) {
      return;
    }

    void dismissPetThoughtForVisibleMainSession({ sessionId: activeChatId });
  }, [activeChatId, dismissPetThoughtForVisibleMainSession, isCompactWindow, view]);

  useEffect(() => {
    return () => {
      clearPetThoughtTimer();
    };
  }, [clearPetThoughtTimer]);

  useEffect(() => {
    let cancelled = false;
    void taskHistoryStoreRef.current.load().then(() => {
      if (cancelled) return;
      const history = taskHistoryStoreRef.current.getHistory();
      setTaskRuntimeState((current) => ({
        activeTask: current.activeTask ?? history[0] ?? null,
        history,
      }));
    }).catch((loadError) => {
      if (!cancelled) setError(`读取任务历史失败：${String(loadError)}`);
    });

    return () => {
      cancelled = true;
    };
  }, []);

  const persistTaskState = useCallback(async (task: TaskExecutionResult, sessionId?: string | null) => {
    const sessionTask = { ...task, sessionId: task.sessionId ?? sessionId ?? null };
    await taskHistoryStoreRef.current.record(sessionTask);
    setTaskRuntimeState((current) => ({
      activeTask: sessionTask,
      history: [sessionTask, ...current.history.filter((item) => item.taskId !== sessionTask.taskId)].slice(0, 12),
    }));
  }, []);

  const finishTaskResult = useCallback(
    (taskResult: TaskExecutionResult, sessionId: string | null | undefined, fallbackMessages: Message[],
      projectedHostMessages?: Message[],
      commitContext?: boolean,
      options?: { replaceAt?: number },
    ) => {
      const sessionTask = { ...taskResult, sessionId: taskResult.sessionId ?? sessionId ?? null };
      setTaskRuntimeState((current) => ({
        activeTask: sessionTask,
        history: [sessionTask, ...current.history.filter((item) => item.taskId !== sessionTask.taskId)].slice(0, 12),
      }));

      const conversationMessages = taskResult.conversationMessages ?? fallbackMessages;

      if (taskResult.finalResult) {
        const pendingArtifacts = pendingArtifactsRef.current;
        pendingArtifactsRef.current = [];
        const finalToolResults = taskResult.finalResult.toolCallResults;
        const finalSteps = taskResult.finalResult.steps;
        const turnDurationMs = taskResult.plan?.createdAt
          ? Math.max(1_000, Date.now() - taskResult.plan.createdAt)
          : undefined;
        const turnUsage = createTurnUsage(
          turnDurationMs
            ? { ...taskResult.finalResult, turnDurationMs }
            : taskResult.finalResult,
        );
        if (projectedHostMessages) {
          const renderedMessages = projectedHostMessages.map((message, index) => {
            if (index < conversationMessages.length || message.role !== "project") return message;
            const isInitialReply = index === conversationMessages.length
              || projectedHostMessages.slice(conversationMessages.length, index).every((item) => item.role !== "project");
            return {
              ...message,
              ...(isInitialReply && taskResult.finalResult?.compactionTraces?.length
                ? { compactionTraces: taskResult.finalResult.compactionTraces }
                : {}),
            };
          });
          setConversationMessagesForSession(sessionId, renderedMessages);
          if (sessionId) {
            applyUsageToSession(sessionId, taskResult.finalResult, renderedMessages);
            commitConversationContext(sessionId, renderedMessages, taskResult.finalResult);
          }
          return;
        }
        const finalMessage: Message = {
            role: "project",
            content: taskResult.finalResult.content,
            knowledgeContext: taskResult.finalResult.knowledgeContext ?? null,
            reasoning: taskResult.finalResult.reasoning || undefined,
            artifacts: pendingArtifacts.length ? pendingArtifacts : undefined,
            toolCallResults: finalToolResults?.length ? finalToolResults : undefined,
            steps: finalSteps?.length ? finalSteps : undefined,
            ...(taskResult.finalResult.skillUsage?.length
              ? { skillUsage: taskResult.finalResult.skillUsage }
              : {}),
            ...(taskResult.finalResult.compactionTraces?.length
              ? { compactionTraces: taskResult.finalResult.compactionTraces }
              : {}),
            ...(turnUsage ? { turnUsage } : {}),
            ...(taskResult.finalResult.workspaceChanges
              ? { workspaceChanges: taskResult.finalResult.workspaceChanges }
              : {}),
            ...(taskResult.finalResult.agentHost
              ? { agentHost: taskResult.finalResult.agentHost }
              : {}),
          };
        setConversationMessagesForSession(
          sessionId,
          mergeFinalProjectMessage(conversationMessages, finalMessage, options?.replaceAt),
        );
        if (sessionId) {
          applyUsageToSession(sessionId, taskResult.finalResult, conversationMessages);
          if (commitContext !== false) {
            commitConversationContext(sessionId, conversationMessages, taskResult.finalResult);
          }
        }
        return;
      }

      if (taskResult.toolResult?.outputText) {
        setConversationMessagesForSession(sessionId, [...conversationMessages, { role: "project", content: taskResult.toolResult.outputText }]);
      }

      if (taskResult.status === "failed") {
        setError(taskResult.error || "任务执行失败");
      }
    },
    [applyUsageToSession, commitConversationContext, setConversationMessagesForSession]
  );

  const applyProjectReplyToTaskResult = useCallback((taskResult: TaskExecutionResult, projectReply: string): TaskExecutionResult => {
    if (!taskResult.finalResult) {
      return taskResult;
    }
    return {
      ...taskResult,
      finalResult: {
        ...taskResult.finalResult,
        content: projectReply,
      },
    };
  }, []);

  const runConversationTurn = useCallback(
    async (
      conversationMessages: Message[],
      options: {
        sessionId?: string | null;
        createSession?: boolean;
        hiddenContext?: string;
        projectOverride?: Project | null;
        replaceAt?: number;
      } = {}
    ) => {
      let sessionId = options.sessionId ?? activeChatId;
      if (options.replaceAt !== undefined && sessionId) {
        detachAgentHostSession(sessionId);
      }
      if (!sessionId && options.createSession) {
        const nextSession = createSessionFromMessages(conversationMessages, options.projectOverride?.id ?? activeProject?.id ?? undefined);
        sessionId = nextSession.id;
      }

      const abortController = new AbortController();
      const runId = startSessionRun(sessionId, abortController);
      const taskId = generateTaskId();
      const petThoughtId = startPetThought(sessionId, conversationMessages);
      const executionProject = options.projectOverride ?? resolvedActiveProject;
      const latestUserQuery = [...conversationMessages].reverse().find((message) => message.role === "user")?.content ?? "";
      const allowSessionHistoryTools = shouldSearchSessionHistory(latestUserQuery);
      const autoUpdatePersonaProfile = loadBasicSettings(
        BASIC_SETTINGS_STORAGE_KEY,
        DEFAULT_BASIC_SETTINGS,
      ).autoUpdatePersonaProfile;
      const builtin = sessionId ? readBuiltinSessionState(sessionId) : null;
      const toolScope: ToolRunScope = {
        sessionId,
        project: executionProject,
        modelId: executionModel,
        workspacePath: getWorkspacePathForSession(sessionId),
        allowSessionHistoryTools,
        signal: abortController.signal,
      };
      const plan = createPlanApprovalRun(builtin?.planMode ?? false, () => toolScope, taskId);
      toolScope.plan = plan;
      const systemPrompt = resolveProjectSystemPrompt(options.projectOverride);
      const knowledgeCollectionId = executionProject?.knowledgeCollectionId ?? null;
      const relatedContext = getRelatedContextForProject(latestUserQuery);
      let streamedProjectReply = "";
      const streamedFilter = createStructuredOutputFilter();
      let streamedReasoning = "";
      const updateStreamPreview = createPreviewThrottler(80, () => setLastProjectContent(sessionId, streamedFilter.getVisibleText()));
      const updateThoughtPreview = createPreviewThrottler(66, () => updatePetThought(petThoughtId, sessionId, conversationMessages, streamedFilter.getVisibleText()));
      const updateReasoningPreview = createPreviewThrottler(80, () => setLastProjectReasoning(sessionId, streamedReasoning));
      // 推理增量合入时间线（WorkBuddy 式逐字上屏）：33ms 节流冲刷，避免每个网络分片触发一次 setState
      let pendingReasoningDelta = "";
      const flushReasoningDelta = createPreviewThrottler(33, () => {
        if (!pendingReasoningDelta) return;
        const delta = pendingReasoningDelta;
        pendingReasoningDelta = "";
        appendReasoningStepDelta(sessionId, delta);
      });

      const targetLength = options.replaceAt ?? conversationMessages.length;
      setConversationMessagesForSession(sessionId, [
        ...conversationMessages.slice(0, targetLength),
        { role: "project", content: "" },
      ]);
      setError(null);

      try {
        if (!executionModel) {
          throw new Error("请先在设置中配置一个可用模型");
        }

        const { toolNames, toolDescriptions } =
          resolveEnabledToolNames(executionProject, { includeSessionHistoryTools: allowSessionHistoryTools });

        // 子 Agent 调度上下文：本轮任务运行期间允许主模型通过 agent 工具派出只读子 Agent
        const runTools = [...buildChatTools(executionProject, { includeSessionHistoryTools: allowSessionHistoryTools }), ...listActiveMcpTools()];
        const handleToolStep = (step: ChatStep) => {
          if (!canAppendRunStep(sessionId, runId, abortController, step)) {
            updateExpertTeamParentStep(sessionId, step);
            return;
          }
          // 实时上屏：每完成一个工具调用立刻把步骤追加到最后一条消息的思考块
          appendLastProjectStep(sessionId, step);
        };
        const subAgentSettings = loadBasicSettings(BASIC_SETTINGS_STORAGE_KEY, DEFAULT_BASIC_SETTINGS);
        contextSignalRef.current = abortController.signal;
        subAgentContextRef.current = {
          model: executionModel,
          dispatchBudget: { used: 0, max: MAX_SUB_AGENT_DISPATCHES_PER_TURN },
          parentSessionId: sessionId ?? undefined,
          parentRunId: taskId,
          workspacePath: toolScope.workspacePath,
          capableModel: subAgentSettings.subAgentModel?.trim() || undefined,
          fastModel: subAgentSettings.subAgentFastModel?.trim() || undefined,
          project: executionProject,
          signal: abortController.signal,
          tools: runTools,
          executeToolCall: (call) => executeToolCall(call, undefined, undefined, undefined, sessionId, toolScope.signal, toolScope),
          resolveExpert: resolveExpertForSubAgent,
          onToolStep: handleToolStep,
        };
        const turnSubAgentContext = subAgentContextRef.current;
        turnSubAgentContext.executeToolCall = (toolCall, callSignal) =>
          executeToolCall(toolCall, undefined, turnSubAgentContext, undefined, sessionId, toolScope.signal, toolScope, callSignal);
        turnSubAgentContext.manageBackgroundSubAgent = createBackgroundSubAgentManager(() => sessionId);
        turnSubAgentContext.signal = abortController.signal;
        turnSubAgentContext.runPersistentSubAgent = createPersistentSubAgentRunner(turnSubAgentContext);
        turnSubAgentContext.startBackgroundSubAgent = createBackgroundSubAgentStarter({
          getParentSessionId: () => sessionId,
          project: executionProject,
          cwd: getWorkspacePathForSession(sessionId),
          parentRunId: taskId,
          unattended: false,
        });
        const canAsk = !isCompactWindow && view === "chat" && modelRegistry.getModelConfig(executionModel)?.toolCalling !== false;
        const ask = createClarificationHandler(() =>
          canAsk && sessionId && isCurrentSessionRun(sessionId, runId, abortController)
            ? { sessionId, runId, signal: abortController.signal } : null);
        const resolvedToolNames = canAsk ? [...toolNames, "Ask User Question"] : toolNames;
        const resolvedToolDescriptions = canAsk
          ? { ...toolDescriptions, "Ask User Question": CLARIFICATION_TOOL.description ?? "" }
          : toolDescriptions;
        const taskResult = await executeTask({
          model: executionModel,
          onTaskState: (task) => persistTaskState(task, sessionId),
          messages: conversationMessages,
          signal: abortController.signal,
          systemPrompt: [systemPrompt, options.hiddenContext?.trim(), builtin && buildBuiltinSessionContext(builtin)].filter(Boolean).join("\n\n") || undefined,
          project: executionProject,
          workspacePath: toolScope.workspacePath,
          relatedContext,
          enabledToolNames: resolvedToolNames,
          enabledToolDescriptions: resolvedToolDescriptions,
          knowledgeCollectionId,
          tools: [...runTools, ...(canAsk ? [CLARIFICATION_TOOL] : []), ...(builtin?.planMode ? [PLAN_APPROVAL_TOOL] : [])],
          executeToolCall: (toolCall, callSignal) => toolCall.name === CLARIFICATION_TOOL_NAME
            ? ask(toolCall, callSignal) : turnSubAgentContext.executeToolCall(toolCall, callSignal),
          onChunk: (chunk) => {
            if (!isCurrentSessionRun(sessionId, runId, abortController)) {
              return;
            }
            streamedProjectReply += chunk;
            streamedFilter.append(chunk);
            updateThoughtPreview();
            updateStreamPreview();
          },
          onReasoning: (reasoning) => {
            if (!isCurrentSessionRun(sessionId, runId, abortController)) {
              return;
            }
            streamedReasoning += reasoning;
            pendingReasoningDelta += reasoning;
            flushReasoningDelta();
            updateReasoningPreview();
          },
          onToolStep: handleToolStep,
          agentHost: {
            omniSessionId: sessionId ?? null,
            cwd: toolScope.workspacePath,
          enableProfileExtraction: autoUpdatePersonaProfile,
            onInterruptedTurn: (turn) => markInterruptedHostTurn(sessionId, runId, turn),
            runIdentity: { runId: taskId, source: "chat" as const },
            modelConfig: createAgentModelConfig(executionModel, {
              temperature: getUsagePreferencesForModel(executionModel).temperature,
              maxTokens: resolveMaxOutputTokens(modelRegistry.getModelConfig(executionModel), getUsagePreferencesForModel(executionModel).maxOutputTokens),
            }),
          },
        });

        if (!isCurrentSessionRun(sessionId, runId, abortController)) {
          return;
        }

        if (!taskResult.finalResult && taskResult.status === "aborted") {
          // 保留这一轮已产出的可见内容（正文/思考/工具步骤），只丢掉真正空白的占位。
          setConversationMessagesForSession(sessionId, (prev) =>
            prev.filter(
              (message, index) => index < conversationMessages.length || !isPendingProjectPlaceholder(message)
            )
          );
          clearPetThoughtSession(sessionId);
          return;
        }

        if (!taskResult.finalResult && !taskResult.toolResult?.outputText) {
          setError(taskResult.error || "回复失败");
          // 注意：不回滚消息列表，保留流式期间已渲染的 partial 内容（对齐 atomcode PRESERVE 语义）
          if (isCurrentPetThought(petThoughtId, sessionId)) {
            const responseCount = resolvePetThoughtResponseCount(sessionId);
            emitPetThought({
              thoughtId: petThoughtId,
              sessionId: sessionId ?? null,
              sessionTitle: resolvePetThoughtTitle(sessionId, conversationMessages),
              previewText: "",
              responseCount,
              status: "error",
              updatedAt: Date.now(),
            });
          }
          return;
        }

        const { reply: projectReply, hasStructuredOutput } = resolveRunReply({
          finalResult: taskResult.finalResult,
          toolOutput: taskResult.toolResult?.outputText,
        }, streamedProjectReply);
        if (!projectReply.trim() && !hasStructuredOutput) {
          updateStreamPreview(true);
          updateThoughtPreview(true);
          updateReasoningPreview(true);
          flushReasoningDelta(true);
          const emptyMessage = taskResult.error || "模型没有返回任何内容：请检查该模型的接口地址、密钥或额度后重试";
          setError(emptyMessage);
          // 注意：不回滚消息列表，保留流式期间已渲染的 partial 内容
          if (isCurrentPetThought(petThoughtId, sessionId)) {
            const responseCount = resolvePetThoughtResponseCount(sessionId);
            emitPetThought({
              thoughtId: petThoughtId,
              sessionId: sessionId ?? null,
              sessionTitle: resolvePetThoughtTitle(sessionId, conversationMessages),
              previewText: emptyMessage,
              responseCount,
              status: "error",
              updatedAt: Date.now(),
            });
          }
          return;
        }
        updateStreamPreview(true);
        updateThoughtPreview(true);
        completePetThought(
          petThoughtId,
          sessionId,
          conversationMessages,
          projectReply
        );
        dismissPetThoughtWhenSessionVisible(sessionId, petThoughtId);
        finishTaskResult(
          applyProjectReplyToTaskResult(taskResult, projectReply),
          sessionId,
          conversationMessages,
          undefined,
          undefined,
          options.replaceAt === undefined ? undefined : { replaceAt: options.replaceAt },
        );
        return;
      } catch (runError) {
        // 这里不能用 isCurrentSessionRun 做守卫：它把「signal 已 abort」也算作「非当前」，
        // 而用户点停止 / 看门狗超时恰恰就是 abort —— 会导致下面的清理与超时提示分支永远不可达
        // （空占位不被清、也永远看不到超时提示）。只判断是否已被更晚的 run 取代，是则交给新 run。
        if (sessionId && sessionRunIdsRef.current.get(sessionId) !== runId) {
          return;
        }
        // 以「signal 已中止」为准判断中断，而不是只看异常类型：
        // 部分 WebView/fetch 实现在 abort 时抛出的是 TypeError 而非 AbortError，
        // 只认类型会把中止误判成失败（乱报错），或反之漏掉清理。
        if (abortController.signal.aborted || (runError instanceof DOMException && runError.name === "AbortError")) {
          // 中断（用户点停止 / 看门狗超时）：回到发送前快照，但保留这一轮**已产出的可见内容**。
          // 判据必须与 finally 的 stripPendingPlaceholder 同源（isPendingProjectPlaceholder）——
          // 此前只判 message.content，会把「已渲染工具调用、正文还没开始」的部分回复一并丢掉。
          setConversationMessagesForSession(sessionId, (prev) =>
            prev.filter(
              (message, index) => index < conversationMessages.length || !isPendingProjectPlaceholder(message)
            )
          );
          clearPetThoughtSession(sessionId);
          if (sessionId && watchdogAbortedSessionIdsRef.current.delete(sessionId)) {
            setError(`任务执行超时（${RUN_WATCHDOG_MINUTES} 分钟），已自动停止`);
          }
          return;
        }

        updateStreamPreview(true);
        updateThoughtPreview(true);
        updateReasoningPreview(true);
        flushReasoningDelta(true);
        setError(runError instanceof Error ? runError.message : "回复失败");
        // 注意：不回滚消息列表，保留流式期间已渲染的 partial 内容（模型/网络报错时 PRESERVE，而非 UNDO）
        if (isCurrentPetThought(petThoughtId, sessionId)) {
          const errorPreview = runError instanceof Error ? runError.message : "回复失败";
          const responseCount = resolvePetThoughtResponseCount(sessionId);
          emitPetThought({
            thoughtId: petThoughtId,
            sessionId: sessionId ?? null,
            sessionTitle: resolvePetThoughtTitle(sessionId, conversationMessages),
            previewText: errorPreview,
            responseCount,
            status: "error",
            updatedAt: Date.now(),
          });
        }
        return;
      } finally {
        plan.close();
        finishSessionRun(sessionId, runId, abortController);
        // 中断收尾：把遗留的 running 过渡态步骤定案为 interrupted，随消息持久化（成功路径已替换为完整步骤、无 running，天然空操作）。
        // 并统一清理末尾残留的空 assistant 占位（stripPendingPlaceholder）——主发送流程此前漏了这一步，
        // 而空占位一旦被 260ms 防抖写进磁盘，重启后 App 会把它当成仍在流式（输入框锁死 + 永远「正在思考」）。
        setConversationMessagesForSession(sessionId, (prev) => settleInterruptedSteps(stripPendingPlaceholder(prev)));
      }
    },
    [
      createBackgroundSubAgentManager,
      createBackgroundSubAgentStarter,
      activeProject?.id,
      activeProject?.knowledgeCollectionId,
      activeChatId,
      applyProjectReplyToTaskResult,
      clearPetThoughtSession,
      completePetThought,
      createSessionFromMessages,
      emitPetThought,
      executionModel,
      finishTaskResult,
      finishSessionRun,
      dismissPetThoughtWhenSessionVisible,
      canAppendRunStep,
      isCompactWindow,
      isCurrentSessionRun,
      isCurrentPetThought,
      resolvePetThoughtResponseCount,
      resolvePetThoughtTitle,
      resolveProjectSystemPrompt,
      setConversationMessagesForSession,
      updateExpertTeamParentStep,
      setLastProjectContent,
      setLastProjectReasoning,
      startSessionRun,
      startPetThought,
      updatePetThought,
      view,
    ]
  );

  const executeTool = useCallback(
    async (
      command: {
        command: string;
        args: string;
        /** 未经变换的原始入参对象（仅 function calling 路径提供），供参数校验使用。 */
        rawObject?: Record<string, unknown> | null;
      },
      allowedSkillIds?: readonly string[],
      scope?: ToolRunScope,
    ): Promise<ToolResultWithArtifact | void> => {
      if (scope?.plan) scope.plan.assertToolAllowed(command.command.replace(/^\//, ""));
      const toolSessionId = scope ? scope.sessionId : activeChatIdRef.current;
      const result = await executeLocalTool(
        {
          activeProject: scope ? scope.project : resolvedActiveProject,
          currentModelId: scope?.modelId ?? executionModel,
          allowedSkillIds,
          activeChatId: toolSessionId,
          confirmationScope: scope ?? {
            sessionId: toolSessionId,
            workspacePath: workspacePathResolverRef.current(toolSessionId),
          },
          getChatSessionById,
          searchChatSessions,
          getWorkspacePathForSession: (sid) => scope && sid === toolSessionId ? scope.workspacePath : workspacePathResolverRef.current(sid),
          onScheduledTaskUpsert,
        },
        command
      );
      // 工具执行产出的交付内容 → 落库 + 收集，最终消息提交时挂到消息上。
      // 放在 executeTool 而非 executeToolCall，可同时覆盖 function calling 与 slash 命令两条路径。
      const artifact = result?.artifact;
      if (artifact && result) {
        // 产物始终保存：有项目则归属项目，无项目则归入全局产物。
        const saved = appendArtifact({
          ...artifact,
          projectId: (scope ? scope.project : resolvedActiveProject)?.id ?? NO_PROJECT_ARTIFACT_KEY,
          sessionId: toolSessionId,
        });
        pendingArtifactsRef.current.push(saved);
        notifyArtifactsChanged();
        // 把落库产物引用随结果带回：engine 据此在 tool_call step 后追加 artifact step
        return { ...result, savedArtifact: { artifactId: saved.id, title: saved.title }, artifacts: [saved] };
      }
      return result;
    },
    [
      resolvedActiveProject,
      executionModel,
      getChatSessionById,
      searchChatSessions,
      onScheduledTaskUpsert,
    ]
  );

  /**
   * function calling 的执行器：把模型发起的工具调用（name + JSON arguments）
   * 映射回本地 slash 命令或 MCP 工具执行，结果转成文本回填给模型继续推理。
   */
  const executeToolCall = useCallback(
    async (
      toolCall: ChatToolCall,
      /** 该次运行所属专家的技能边界；必须随调用传入，避免后台任务串用 UI 当前专家。 */
      allowedSkillIds?: readonly string[],
      /** Bind agent dispatch to the originating turn instead of the shared latest-run ref. */
      runSubAgentContext?: SubAgentRunContext,
      /** 任务级连接器范围；undefined 表示使用全局可用连接器，空数组表示禁用连接器。 */
      selectedConnectorIds?: string[],
      sessionId?: string | null,
      signal?: AbortSignal,
      toolRunScope?: ToolRunScope,
      callSignal?: AbortSignal,
    ): Promise<string | ToolCallOutcome> => {
      checkToolDispatch(callSignal);
      if ((toolCall.name === "search_sessions" || toolCall.name === "read_session") && !toolRunScope?.allowSessionHistoryTools) {
        return "历史会话访问仅在用户明确请求查找过往会话时可用。";
      }
      if (toolCall.name === SUBMIT_PLAN_FOR_APPROVAL) {
        if (!toolRunScope?.plan) throw new Error("计划审批工具只能在计划运行上下文中使用");
        return toolRunScope.plan.submit(toolCall.arguments ?? "", callSignal);
      }
      (callSignal ?? toolRunScope?.signal ?? signal)?.throwIfAborted();
      toolRunScope?.plan?.assertToolAllowed(toolCall.name);
      if (toolCall.name === CLARIFICATION_TOOL_NAME) {
        throw new Error("当前执行环境不支持交互式追问，请报告无法自行确定的信息。");
      }
      // 子 Agent 调度：主模型发起 agent 调用 → 独立上下文 + 只读白名单跑一轮子任务
      if (toolCall.name === "agent") {
        const context = runSubAgentContext ?? subAgentContextRef.current;
        if (!context) {
          return "子 Agent 不可用：当前没有正在运行的对话任务上下文";
        }
        return runSubAgent({ args: toolCall.arguments, context: callSignal ? { ...context, signal: callSignal } : context });
      }
      // MCP 连接器工具：mcp__{serverId}__{toolName}
      if (toolCall.name.startsWith("mcp__")) {
        return executeMcpToolCall(toolCall.name, toolCall.arguments, selectedConnectorIds, callSignal ?? toolRunScope?.signal ?? signal);
      }
      // 校验用未经变换的原始对象：args 在上游被有意拆过（单字段拆成裸值、manifest 拆包），
      // 拿它比对 schema 会误判；执行仍用 args，行为完全不变。
      const { args, rawObject } = extractToolCallArgsDetailed(toolCall.arguments);
      const result = await executeTool({
        command: toolCallNameToCommand(toolCall.name),
        args,
        rawObject,
      }, allowedSkillIds, {
        ...(toolRunScope ?? {
        sessionId: sessionId ?? activeChatIdRef.current,
        workspacePath: workspacePathResolverRef.current(sessionId ?? activeChatIdRef.current),
        project: resolvedActiveProject,
        modelId: executionModel,
        }),
        signal: callSignal ?? toolRunScope?.signal ?? signal,
      });
      return {
        outputText: formatToolCallResult(result),
        artifact: result?.savedArtifact,
        path: result?.path,
        fileDiff: result?.fileDiff,
        skillUsage: result?.skillUsage,
      };
    },
    [executeTool]
  );

  const getWorkspacePathForSession = (sid: string | null): string => {
    return resolveSessionWorkspace({
      sessionId: sid,
      session: sid ? getChatSessionById(sid) : null,
      sessionProject: (() => {
        const session = sid ? getChatSessionById(sid) : null;
        return session?.projectId ? getProjectById(session.projectId) : null;
      })(),
      activeProject,
      defaultWorkspacePath,
    });
  };
  // 上面的解析器每次渲染都重建，而 executeTool 的 useCallback 依赖数组里没有它；
  // 用 ref 转发，保证工具执行时读到最新 props（改项目工作目录/默认工作空间后不「瞬移」）。
  const workspacePathResolverRef = useRef(getWorkspacePathForSession);
  workspacePathResolverRef.current = getWorkspacePathForSession;

  // 任务级工具执行器：写类工具按工作区串行化，并在检测到另一并发任务占用同工作区时走确认门。
  const makeTaskToolExecutor = useCallback(
    (
      sessionId: string | null | (() => string | null),
      taskId: string,
      workspacePath: string,
      allowedSkillIds?: readonly string[],
      runSubAgentContext?: SubAgentRunContext,
      selectedConnectorIds?: string[],
      toolRunScope?: ToolRunScope,
    ) =>
      async (toolCall: ChatToolCall, callSignal?: AbortSignal): Promise<string | ToolCallOutcome> => {
        checkToolDispatch(callSignal);
        const command = toolCallNameToCommand(toolCall.name);
        const currentSessionId = typeof sessionId === "function" ? sessionId() : sessionId;
        const scopedToolRun = toolRunScope
          ? { ...toolRunScope, signal: callSignal ?? toolRunScope.signal }
          : undefined;
        scopedToolRun?.plan?.assertToolAllowed(toolCall.name);
        if (WRITE_TOOL_IDS.has(command)) {
          const wsKey = workspacePath || "__no_project__";
          const liveTaskId = currentTaskIdRef.current.get(currentSessionId ?? "") ?? taskId ?? wsKey;
          const owner = workspaceWriteOwnerRef.current.get(wsKey);
          if (owner && owner !== liveTaskId) {
            const approved = await requestConfirmation({
              source: "task_concurrent_write",
              title: "另一任务正在写入该工作区",
              summary: "检测到并发任务正在写入同一项目工作区，可能产生文件互相覆盖。",
              riskLevel: "write",
              details: [
                { label: "工作区", value: workspacePath || "(未绑定项目)" },
                { label: "当前任务", value: liveTaskId },
                { label: "占用任务", value: owner },
              ],
              targets: workspacePath ? [workspacePath] : [],
              warning:
                "两个任务同时写同一工作区会互相覆盖文件。确认后本任务仍可写入；取消则本次写操作被跳过。",
              confirmLabel: "仍要写入",
            }, scopedToolRun);
            if (!approved) {
              checkToolDispatch(callSignal ?? scopedToolRun?.signal);
              throw new Error("已取消：检测到并发任务写入同一工作区");
            }
          }
          const prev = workspaceWriteQueueRef.current.get(wsKey) ?? Promise.resolve();
          const run = waitForToolDispatch(prev, callSignal ?? scopedToolRun?.signal)
            .then(() => {
              checkToolDispatch(callSignal ?? scopedToolRun?.signal);
              workspaceWriteOwnerRef.current.set(wsKey, liveTaskId);
              return executeToolCall(toolCall, allowedSkillIds, runSubAgentContext, selectedConnectorIds, currentSessionId, scopedToolRun?.signal, scopedToolRun, callSignal);
            });
          // A stopped queued call can report immediately, but it cannot let
          // the next call bypass the write that is still in progress.
          const tail = Promise.allSettled([prev, run]).then(() => {
            if (workspaceWriteQueueRef.current.get(wsKey) === tail) {
              workspaceWriteQueueRef.current.delete(wsKey);
              if (workspaceWriteOwnerRef.current.get(wsKey) === liveTaskId) {
                workspaceWriteOwnerRef.current.delete(wsKey);
              }
            }
          });
          workspaceWriteQueueRef.current.set(wsKey, tail);
          return run;
        }
        return executeToolCall(toolCall, allowedSkillIds, runSubAgentContext, selectedConnectorIds, currentSessionId, scopedToolRun?.signal, scopedToolRun, callSignal);
      },
    [executeToolCall, requestConfirmation]
  );

  const handlePetThoughtReply = useCallback(
    async (sessionId: string, content: string, options?: {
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
    }): Promise<string | undefined> => {
      if (isSessionLoading(sessionId)) {
        return;
      }

      const session = getChatSessionById(sessionId);
      if (!session) {
        return;
      }

      const targetProjectId = options?.projectId !== undefined ? options.projectId : session.projectId;
      const targetProject = targetProjectId ? getProjectById(targetProjectId) : null;
      if (options?.scheduledTaskRun && options.projectId && session.projectId !== options.projectId) {
        throw new ScheduledTaskSetupError("定时任务运行会话所属项目与任务配置不一致，已停止执行。");
      }
      if (options?.scheduledTaskRun && targetProjectId && !targetProject) {
        throw new ScheduledTaskSetupError(`定时任务绑定的项目「${targetProjectId}」已不存在，请恢复该项目或在可用项目下新建任务。`);
      }
      const projectSystemPrompt = resolveProjectSystemPrompt(targetProject);
      const selectedExpertId = resolveScheduledTaskResources(options ?? {}, {
        sessionExpertId: session.expertBinding?.id,
      }).expertId;
      const selectedExpertManifest = selectedExpertId ? resolveExpertForSubAgent(selectedExpertId) : null;
      if (selectedExpertId && !selectedExpertManifest) {
        throw new ScheduledTaskSetupError(`定时任务绑定的专家「${options?.expertName || session.expertBinding?.name || selectedExpertId}」不存在或未启用`);
      }
      const activeExpert = selectedExpertManifest
        ? {
            ...(pluginRegistry.getManifest(selectedExpertManifest.id) ?? {}),
            ...selectedExpertManifest,
            ...pluginRegistry.getExpertCapabilities(selectedExpertManifest.id) ?? {},
          }
        : null;
      const resources = resolveScheduledTaskResources(options ?? {}, {
        project: targetProject,
        expertSkillIds: activeExpert?.defaultSkillIds,
        scheduled: options?.scheduledTaskRun,
      });
      const selectedKnowledgeCollectionId = options?.knowledgeCollectionId?.trim() || null;
      const { skillIds: enabledSkillIds, connectorIds: selectedConnectorIds } = resources;
      if (options?.scheduledTaskRun && enabledSkillIds?.length) {
        const catalog = assembleSkillCatalog({ project: targetProject, expertSkillIds: enabledSkillIds });
        const usable = new Set([...catalog.modelEntries, ...catalog.userEntries].map((skill) => skill.id));
        const unavailable = enabledSkillIds.filter((id) => !usable.has(id));
        if (unavailable.length) throw new ScheduledTaskSetupError(`定时任务选择的技能不可用：${unavailable.join("、")}。请检查任务的技能选择与扩展中心的启用状态。`);
      }
      if (options?.scheduledTaskRun && selectedConnectorIds?.length) {
        const connected = new Set(listConnectedMcpServers().map((server) => server.connectorId));
        const connectors = pluginRegistry.listEnabledConnectors();
        const unavailable = selectedConnectorIds.filter((id) => {
          const manifest = connectors.find((connector) => connector.id === id);
          return !manifest || !isConnectorTrusted(manifest) || !connected.has(id);
        });
        if (unavailable.length) {
          throw new ScheduledTaskSetupError(`定时任务选择的连接器不可用：${unavailable.join("、")}。请检查连接器是否已启用、信任并连接。`);
        }
      }
      const systemPrompt = [
        activeExpert?.templatePrompt,
        activeExpert?.instruction && !projectSystemPrompt?.includes(activeExpert.instruction) ? activeExpert.instruction : undefined,
        projectSystemPrompt,
      ].filter(Boolean).join("\n\n") || undefined;
      if (targetProject && !options?.background) {
        setActiveProjectId(targetProject.id);
      }
      if (!options?.background) {
        setActiveChatId(session.id);
        // Keep the visible chat pane aligned with the replied session immediately.
        setMessages(session.messages);
      }
      try {
        await loadProviderConfigs();
      } catch {
        // Keep fallback model resolution below; reply should not fail on config hydration glitches.
      }

      const preferredProjectModelId = targetProject?.defaultModelId?.trim() ?? "";
      const availableConfiguredModels = modelRegistry.getAvailableModels();
      const boundModelId = resolveScheduledTaskModelId(options?.modelId, availableConfiguredModels);
      const resolvedModelId = boundModelId ||
        resolveExecutionModelId({
          projectModelId: preferredProjectModelId,
          currentModelId: readSqliteBackedValue(CURRENT_MODEL_STORAGE_KEY) ?? modelRegistry.getCurrentModel(),
          availableModels: availableConfiguredModels,
        }) ||
        resolveCurrentModelId({
          savedModelId: executionModel,
          registryModelId: modelRegistry.getCurrentModel(),
          availableModels,
        });
      if (!resolvedModelId) {
        throw new ScheduledTaskSetupError(options?.scheduledTaskRun
          ? "定时任务无法启动：请先在设置中配置一个可用模型。"
          : "请先在设置中配置一个可用模型");
      }

      const abortController = new AbortController();
      const runId = startSessionRun(session.id, abortController);
      const taskId = generateTaskId();
      currentTaskIdRef.current.set(session.id, taskId);
      const taskWs = options?.scheduledTaskRun
        ? resolveSessionWorkspace({ sessionId, session, sessionProject: targetProject, defaultWorkspacePath })
        : getWorkspacePathForSession(session.id);
      const builtin = readBuiltinSessionState(session.id);
      const unattended = options?.background || options?.scheduledTaskRun;
      if (options?.scheduledTaskRun && options.permissionMode) {
        setPermissionMode(options.permissionMode, session.id);
      }
      const toolScope: ToolRunScope = {
        sessionId: session.id,
        project: targetProject,
        modelId: resolvedModelId,
        workspacePath: taskWs,
        allowSessionHistoryTools: !options?.scheduledTaskRun && shouldSearchSessionHistory(content),
        signal: abortController.signal,
        unattended,
      };
      const plan = createPlanApprovalRun(builtin.planMode, () => toolScope, taskId);
      toolScope.plan = plan;
      setError(null);

      let conversationMessagesForTask = session.messages;
      let petThoughtId: string | null = null;
      let streamedProjectReply = "";
      const streamedFilter = createStructuredOutputFilter();
      let streamedReasoning = "";
      const updateStreamPreview = createPreviewThrottler(80, () => setLastProjectContent(session.id, streamedFilter.getVisibleText()));
      const updateThoughtPreview = createPreviewThrottler(66, () => updatePetThought(petThoughtId, session.id, conversationMessagesForTask, streamedFilter.getVisibleText()));
      const updateReasoningPreview = createPreviewThrottler(80, () => setLastProjectReasoning(session.id, streamedReasoning));
      // 推理增量合入时间线：33ms 节流冲刷
      let pendingReasoningDelta = "";
      const flushReasoningDelta = createPreviewThrottler(33, () => {
        if (!pendingReasoningDelta) return;
        const delta = pendingReasoningDelta;
        pendingReasoningDelta = "";
        appendReasoningStepDelta(session.id, delta);
      });

      try {
        // 子 Agent 调度上下文：本轮任务运行期间允许主模型通过 agent 工具派出只读子 Agent
        const runTools = [
          ...buildChatTools(targetProject, { includeSessionHistoryTools: toolScope.allowSessionHistoryTools }).filter((tool) => !options?.scheduledTaskRun || tool.name !== "save_scheduled_task"),
          ...listActiveMcpTools(selectedConnectorIds),
        ];
        const handleToolStep = (step: ChatStep) => {
          if (!canAppendRunStep(session.id, runId, abortController, step)) {
            updateExpertTeamParentStep(session.id, step);
            return;
          }
          appendLastProjectStep(session.id, step);
        };
        const subAgentSettings = loadBasicSettings(BASIC_SETTINGS_STORAGE_KEY, DEFAULT_BASIC_SETTINGS);
        const executeRunToolCall = (toolCall: ChatToolCall, context?: SubAgentRunContext, callSignal?: AbortSignal) => {
          if (options?.scheduledTaskRun && toolCall.name === "save_scheduled_task") {
            throw new Error("这是一轮已存在定时任务的运行，不能在运行过程中再创建或修改定时任务。");
          }
          return makeTaskToolExecutor(session.id, taskId, taskWs, enabledSkillIds, context, selectedConnectorIds, toolScope)(toolCall, callSignal);
        };
        contextSignalRef.current = abortController.signal;
        subAgentContextRef.current = {
          model: resolvedModelId,
          dispatchBudget: { used: 0, max: MAX_SUB_AGENT_DISPATCHES_PER_TURN },
          parentSessionId: session.id,
          parentRunId: options?.runId ?? taskId,
          workspacePath: taskWs,
          capableModel: subAgentSettings.subAgentModel?.trim() || undefined,
          fastModel: subAgentSettings.subAgentFastModel?.trim() || undefined,
          project: targetProject,
          signal: abortController.signal,
          tools: runTools,
          executeToolCall: (toolCall) => executeRunToolCall(toolCall),
          resolveExpert: resolveExpertForSubAgent,
          onToolStep: handleToolStep,
        };
        const turnSubAgentContext = subAgentContextRef.current;
        turnSubAgentContext.executeToolCall = (toolCall) => executeRunToolCall(toolCall, turnSubAgentContext);
        turnSubAgentContext.manageBackgroundSubAgent = createBackgroundSubAgentManager(() => session.id);
        turnSubAgentContext.signal = abortController.signal;
        turnSubAgentContext.runPersistentSubAgent = createPersistentSubAgentRunner(turnSubAgentContext);
        turnSubAgentContext.startBackgroundSubAgent = createBackgroundSubAgentStarter({
          getParentSessionId: () => session.id,
          project: targetProject,
          cwd: taskWs,
          parentRunId: options?.runId ?? taskId,
          unattended,
        });

        const taskResult = await executeInputTask({
          input: content,
          enableProfileExtraction: loadBasicSettings(
            BASIC_SETTINGS_STORAGE_KEY,
            DEFAULT_BASIC_SETTINGS,
          ).autoUpdatePersonaProfile,
          onTaskState: (task) => persistTaskState(task, session.id),
          currentMessages: session.messages,
          model: resolvedModelId,
          onPrepareConversation: (preparedMessages) => {
            conversationMessagesForTask = preparedMessages;
            const nextMessages: Message[] = [...preparedMessages, { role: "project", content: "" }];
            setConversationMessagesForSession(sessionId, nextMessages);
            petThoughtId = startPetThought(session.id, preparedMessages);
          },
          signal: abortController.signal,
          systemPrompt,
          project: targetProject,
          workspacePath: taskWs,
          knowledgeCollectionId: resources.knowledgeCollectionId,
          selectedKnowledgeCollection: selectedKnowledgeCollectionId
            ? { id: selectedKnowledgeCollectionId, name: options?.knowledgeCollectionName || selectedKnowledgeCollectionId }
            : undefined,
          selectedExpert: activeExpert ? { id: activeExpert.id, name: activeExpert.name } : undefined,
          hiddenContext: [
            options?.scheduledTaskRun && "你正在执行一个已经存在的定时任务。本轮只执行下面的任务内容并返回结果；不要创建、修改、重复设置或安排任何定时任务。",
            buildBuiltinSessionContext(builtin, { unattended }),
          ].filter(Boolean).join("\n\n") || undefined,
          onChunk: (chunk) => {
            if (!isCurrentSessionRun(session.id, runId, abortController)) {
              return;
            }
            streamedProjectReply += chunk;
            streamedFilter.append(chunk);
            updateThoughtPreview();
            updateStreamPreview();
          },
          onReasoning: (reasoning) => {
            if (!isCurrentSessionRun(session.id, runId, abortController)) {
              return;
            }
            streamedReasoning += reasoning;
            pendingReasoningDelta += reasoning;
            flushReasoningDelta();
            updateReasoningPreview();
          },
          onToolStep: handleToolStep,
          executeTool: (command) => {
            if (options?.scheduledTaskRun && command.command === "/save_scheduled_task") {
              throw new Error("定时任务执行期间不能创建或修改定时任务。");
            }
            return executeTool(command, enabledSkillIds, toolScope);
          },
          tools: [...runTools, ...(builtin.planMode ? [PLAN_APPROVAL_TOOL] : [])],
          executeToolCall: (toolCall, callSignal) => executeRunToolCall(toolCall, turnSubAgentContext, callSignal),
          enabledSkillIds,
          agentHost: {
            omniSessionId: session.id,
            cwd: taskWs,
            title: session.title,
            prompt: content,
            onInterruptedTurn: (turn) => markInterruptedHostTurn(session.id, runId, turn),
            runIdentity: {
              runId: options?.runId ?? taskId,
              source: options?.scheduledTaskRun ? "scheduled" : "chat",
              ...(options?.scheduledTaskRun && options.runId ? { deliveryId: options.runId } : {}),
              ...(options?.scheduledTaskRun && options.taskFingerprint ? { taskFingerprint: options.taskFingerprint } : {}),
            ...(unattended ? { unattended: true } : {}),
            },
            ...(options?.resumePromptId && options.runId ? {
              resumeQueuedRun: { promptId: options.resumePromptId, runId: options.runId },
            } : {}),
          },
        });

        if (!isCurrentSessionRun(session.id, runId, abortController)) {
          return;
        }

        // 斜杠工具命令：本地确定性执行，没有模型回复，工具输出就是这一轮的答复。
        // 必须与主发送流程同构地处理它 —— 否则会掉进下面的 `!finalResult` 分支，
        // 把一次**成功**的工具执行误报成「任务执行失败」，输出也上不了屏。
        if (taskResult.intent === "local_command") {
          const outputText = taskResult.toolResult?.outputText ?? "";
          void persistTaskState(taskResult, session.id);
          if (taskResult.status === "failed") {
            setError(taskResult.error || "工具执行失败");
          }
          if (outputText) {
            setConversationMessagesForSession(sessionId, [
              ...conversationMessagesForTask,
              { role: "project", content: outputText },
            ]);
          }
          if (isCurrentPetThought(petThoughtId, session.id)) {
            completePetThought(petThoughtId, session.id, conversationMessagesForTask, outputText);
          }
          dismissPetThoughtWhenSessionVisible(session.id, petThoughtId);
          return outputText;
        }

        const conversationMessages = taskResult.conversationMessages ?? conversationMessagesForTask;
        if (!taskResult.finalResult) {
          if (taskResult.status === "aborted") {
            // 保留这一轮已产出的可见内容（正文/思考/工具步骤），只丢掉真正空白的占位。
            setConversationMessagesForSession(sessionId, (prev) =>
              prev.filter(
                (message, index) => index < conversationMessages.length || !isPendingProjectPlaceholder(message)
              )
            );
            clearPetThoughtSession(session.id);
            return;
          }

          updateStreamPreview(true);
          updateThoughtPreview(true);
          updateReasoningPreview(true);
          flushReasoningDelta(true);
          setError(taskResult.error || "任务执行失败");
          // A failed model call can already have streamed text/tool steps. Keep
          // the persisted reply instead of replacing it with the input snapshot.
          setConversationMessagesForSession(sessionId, (prev) =>
            prev.filter((message, index) => index < conversationMessages.length || !isPendingProjectPlaceholder(message))
          );
          if (isCurrentPetThought(petThoughtId, session.id)) {
            const responseCount = resolvePetThoughtResponseCount(session.id);
            emitPetThought({
              thoughtId: petThoughtId ?? undefined,
              sessionId: session.id,
              sessionTitle: resolvePetThoughtTitle(session.id, conversationMessages),
              previewText: taskResult.error || "回复失败",
              responseCount,
              status: "error",
              updatedAt: Date.now(),
            });
          }
          return;
        }

        const { reply: projectReply } = resolveRunReply({
          finalResult: taskResult.finalResult,
          toolOutput: taskResult.toolResult?.outputText,
        }, streamedProjectReply);
        updateStreamPreview(true);
        updateThoughtPreview(true);
        if (isCurrentPetThought(petThoughtId, session.id)) {
          completePetThought(
            petThoughtId,
            session.id,
            conversationMessages,
            projectReply
          );
        }
        dismissPetThoughtWhenSessionVisible(session.id, petThoughtId);
        finishTaskResult(
          applyProjectReplyToTaskResult(taskResult, projectReply),
          session.id,
          conversationMessages,
          undefined,
          false,
        );
        return projectReply;
      } catch (replyError) {
        if (options?.scheduledTaskRun && replyError instanceof ScheduledTaskSetupError) {
          throw replyError;
        }
        // 同主发送流程：不能用 isCurrentSessionRun 守卫——abort 后它恒为 false，
        // 会让下面的清理与超时提示分支永远不可达。
        if (sessionRunIdsRef.current.get(session.id) !== runId) {
          return;
        }
        if (abortController.signal.aborted || (replyError instanceof DOMException && replyError.name === "AbortError")) {
          clearPetThoughtSession(session.id);
          if (watchdogAbortedSessionIdsRef.current.delete(session.id)) {
            setError(`任务执行超时（${RUN_WATCHDOG_MINUTES} 分钟），已自动停止`);
          }
          return;
        }

        updateStreamPreview(true);
        updateThoughtPreview(true);
        updateReasoningPreview(true);
        flushReasoningDelta(true);
        const message = replyError instanceof Error ? replyError.message : "发送消息失败";
        setError(message);
        setConversationMessagesForSession(sessionId, conversationMessagesForTask);
        if (isCurrentPetThought(petThoughtId, session.id)) {
          const responseCount = resolvePetThoughtResponseCount(session.id);
          emitPetThought({
            thoughtId: petThoughtId ?? undefined,
            sessionId: session.id,
            sessionTitle: resolvePetThoughtTitle(session.id, conversationMessagesForTask),
            previewText: message,
            responseCount,
            status: "error",
            updatedAt: Date.now(),
          });
        }
      } finally {
        plan.close();
        finishSessionRun(session.id, runId, abortController);
        // 统一清理可能残留的空 assistant 占位消息：流式成功时内容已填充不会被误删；
        // 失败/中止时删除占位，避免当前会话或重启后 UI 认为仍在流式中而锁死输入框；
        // 同时把遗留的 running 过渡态步骤定案为 interrupted（中断信息随消息持久化）。
        setConversationMessagesForSession(session.id, (prev) => settleInterruptedSteps(stripPendingPlaceholder(prev)));
      }
    },
    [
      createBackgroundSubAgentManager,
      createBackgroundSubAgentStarter,
      applyProjectReplyToTaskResult,
      clearPetThoughtSession,
      completePetThought,
      defaultWorkspacePath,
      executeTool,
      executionModel,
      finishTaskResult,
      finishSessionRun,
      dismissPetThoughtWhenSessionVisible,
      canAppendRunStep,
      getProjectById,
      getChatSessionById,
      isCurrentSessionRun,
      markInterruptedHostTurn,
      isCurrentPetThought,
      isSessionLoading,
      resolveProjectSystemPrompt,
      resolvePetThoughtResponseCount,
      resolvePetThoughtTitle,
      setActiveProjectId,
      setActiveChatId,
      setConversationMessagesForSession,
      setLastProjectContent,
      setLastProjectReasoning,
      startSessionRun,
      startPetThought,
      updatePetThought,
    ]
  );

  /**
   * 定时任务触发时在指定会话自动执行一轮。复用宠物思考回复链路：
   * 它能在后台会话上调用模型并把结果写回该会话，不依赖当前 UI 焦点。
   */
  const runScheduledSessionTurn = useCallback(
    async (sessionId: string, prompt: string, options?: {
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
    }) => {
      return await handlePetThoughtReply(sessionId, prompt, options);
    },
    [handlePetThoughtReply]
  );

  useEffect(() => {
    if (isCompactWindow || !canUseTauriEvents()) {
      return;
    }

    let unlistenReply: (() => void) | undefined;
    void listen<{ sessionId?: string | null; content?: string }>("omni-pet-thought-reply", (event) => {
      const sessionId = event.payload?.sessionId?.trim();
      const content = event.payload?.content?.trim();
      if (!sessionId || !content) {
        return;
      }

      void handlePetThoughtReply(sessionId, content);
    }).then((cleanup) => {
      unlistenReply = cleanup;
    });

    return () => {
      unlistenReply?.();
    };
  }, [handlePetThoughtReply, isCompactWindow]);

  const handleSend = useCallback(
    async (content: string, images?: ChatImage[], options: ChatSendOptions = {}) => {
      const abortController = new AbortController();
      setError(null);
      if (options.generationInputMode && !isSessionLoading(activeChatId)) {
        throw new Error("当前回答已结束，请将这条消息作为新消息发送。");
      }
      const hiddenContext = options.hiddenContext;
      const selectedKnowledgeCollectionId = options.knowledgeCollectionId?.trim() || null;
      const selectedKnowledgeCollection = selectedKnowledgeCollectionId && options.knowledgeCollectionName?.trim()
        ? { id: selectedKnowledgeCollectionId, name: options.knowledgeCollectionName.trim() }
        : null;
      const selectedExpertId = options.expertId?.trim() || null;
      const selectedExpert = selectedExpertId && options.expertName?.trim()
        ? { id: selectedExpertId, name: options.expertName.trim() }
        : null;
      const sessionExpertBinding = activeChatId ? getChatSessionById(activeChatId)?.expertBinding ?? null : null;
      const selectedExpertTeamId = options.expertTeamId?.trim() || null;
      const selectedExpertTeam = selectedExpertTeamId && options.expertTeamName?.trim()
        ? { id: selectedExpertTeamId, name: options.expertTeamName.trim() }
        : null;
      if (sessionExpertBinding && selectedExpertId && selectedExpertId !== sessionExpertBinding.id) {
        setError(`此会话已绑定专家「${sessionExpertBinding.name}」，请新建对话后再使用其他专家`);
        return;
      }
      if (sessionExpertBinding && selectedExpertTeam) {
        setError(`此会话已绑定专家「${sessionExpertBinding.name}」，请新建对话后再使用专家团`);
        return;
      }
      const selectedExpertManifest = selectedExpertId ? resolveExpertForSubAgent(selectedExpertId) : null;
      if (selectedExpertId && !sessionExpertBinding && !selectedExpertManifest) {
        setError("所选专家不存在或未启用，请重新选择");
        return;
      }
      const expertBinding = sessionExpertBinding
        ?? (selectedExpertManifest ? createExpertSessionBinding(selectedExpertManifest) : null);
      const activeExpertTeam = selectedExpertTeamId ? expertTeamRegistry.get(selectedExpertTeamId) : null;
      if (selectedExpertTeam && !activeExpertTeam) {
        setError(`专家团「${selectedExpertTeam.name}」已不存在，请重新选择`);
        return;
      }
      const unavailableTeamMember = activeExpertTeam?.members.find((member) => !resolveExpertForSubAgent(member.expertId));
      if (unavailableTeamMember) {
        setError(`专家团成员「${unavailableTeamMember.name}」绑定的专家不存在或未启用，请先修复团队配置`);
        return;
      }
      const selectedMode = options.selectedMode ?? null;
      const references = options.sessionMessageReferences ?? [];
      // let：发送前会落快照，把路径改写成会话产物目录下的快照路径（见下方 try 内）
      let attachments = options.attachments ?? [];
      if (isSessionLoading(activeChatId)) {
        if (clarificationStore.get(activeChatId)) {
          throw new Error("请先在输入区回答或取消当前追问。");
        }
        if (!activeChatId) {
          throw new Error("当前引擎不支持在回答过程中追加消息");
        }
        const mode = options.generationInputMode ?? "followup";
        const expected = getActiveAgentHostTurn(activeChatId);
        if (!expected) throw new Error("当前没有可追加的生成轮次，请稍后重试。");
        if (selectedKnowledgeCollection || selectedExpert || selectedExpertTeam || selectedMode || hiddenContext?.trim()) {
          throw new Error("生成期间追加消息沿用当前会话能力。请在当前任务结束后发送带新选择的消息。");
        }
        if (references.length > 0) {
          throw new Error("生成期间追加消息暂不支持携带历史消息引用。");
        }
        const generationRunId = sessionRunIdsRef.current.get(activeChatId);
        const fileReferences = buildWorkspaceFileMentions(
          content,
          getWorkspacePathForSession(activeChatId),
        );

        const pendingMessage: Message = {
          role: "user",
          content,
          ...(images?.length ? { images } : {}),
          ...(attachments.length ? { attachments } : {}),
          ...(selectedKnowledgeCollection ? { selectedKnowledgeCollection } : {}),
          ...(selectedExpert ? { selectedExpert } : {}),
          ...(selectedExpertTeam ? { selectedExpertTeam } : {}),
          ...(selectedMode ? { selectedMode } : {}),
          ...(fileReferences.mentions.length ? { workspaceFileMentions: fileReferences.mentions } : {}),
        };
        const pendingId = generateTaskId();
        updateComposerFollowUps(activeChatId, (items) => [...items, { id: pendingId, mode, message: pendingMessage }]);
        try {
          const attachmentContext = await buildAttachmentContext(attachments);
          if (!isSessionLoading(activeChatId) || sessionRunIdsRef.current.get(activeChatId) !== generationRunId) {
            throw new Error("当前回答已结束，请将这条消息作为新消息发送。");
          }
          const acceptedMode = await submitAgentHostComposerInput({
            omniSessionId: activeChatId,
            promptId: pendingId,
            content: [content, attachmentContext, fileReferences.context].filter(Boolean).join("\n\n"),
            images,
            userContext: {
              hasAttachments: attachments.length > 0,
              ...(selectedKnowledgeCollection ? { selectedKnowledgeCollection } : {}),
            },
            modelId: executionModel,
            modelConfig: createAgentModelConfig(executionModel, {
              temperature: getUsagePreferencesForModel(executionModel).temperature,
              maxTokens: resolveMaxOutputTokens(modelRegistry.getModelConfig(executionModel), getUsagePreferencesForModel(executionModel).maxOutputTokens),
            }),
            expected: mode === "steer" ? expected : undefined,
          });
          updateComposerFollowUps(activeChatId, (items) => items.map((item) => item.id === pendingId
            ? { ...item, deliveryMode: acceptedMode, ready: true }
            : item));
          return pendingId;
        } catch (steerError) {
          updateComposerFollowUps(activeChatId, (items) => items.filter((item) => item.id !== pendingId));
          throw steerError;
        }
        return;
      }

      let sessionId = activeChatId;
      let runId = startSessionRun(sessionId, abortController);
      if (sessionId && expertBinding && !sessionExpertBinding) bindChatSessionExpert(sessionId, expertBinding);
      const taskId = generateTaskId();
      currentTaskIdRef.current.set(sessionId ?? "", taskId);
      const taskWs = getWorkspacePathForSession(sessionId);
      const sourceScope = sessionId ?? options.permissionDraftScope;
      const builtinState = sourceScope ? readBuiltinSessionState(sourceScope) : null;
      const planning = builtinState?.planMode ?? options.planMode === true;
      const toolScope: ToolRunScope = {
        sessionId,
        project: resolvedActiveProject,
        modelId: executionModel,
        workspacePath: taskWs,
        allowSessionHistoryTools: shouldSearchSessionHistory(content),
        signal: abortController.signal,
      };
      const plan = createPlanApprovalRun(planning, () => toolScope, taskId);
      toolScope.plan = plan;
      const adoptToolScope = (id: string) => {
        toolScope.sessionId = id;
        if (options.permissionDraftScope) {
          promoteDraftPermissionMode(options.permissionDraftScope, id);
          migrateBuiltinSessionState(options.permissionDraftScope, id);
        }
      };
      const agentHostOptions = {
        omniSessionId: sessionId,
        cwd: taskWs,
        prompt: content,
        runIdentity: { runId: taskId, source: "chat" as const },
        enableProfileExtraction: loadBasicSettings(
          BASIC_SETTINGS_STORAGE_KEY,
          DEFAULT_BASIC_SETTINGS,
        ).autoUpdatePersonaProfile,
      };
      const scopedCurrentMessages = getScopedConversationMessages();
      let conversationMessagesForTask = scopedCurrentMessages;
      let hasPetThought = false;
      let petThoughtId: string | null = null;
      let streamedProjectReply = "";
      let streamedFilter = createStructuredOutputFilter();
      let streamedReasoning = "";
      const updateStreamPreview = createPreviewThrottler(80, () => setLastProjectContent(sessionId, streamedFilter.getVisibleText()));
      const updateThoughtPreview = createPreviewThrottler(66, () => {
        if (!hasPetThought) {
          return;
        }
        updatePetThought(petThoughtId, sessionId, conversationMessagesForTask, streamedFilter.getVisibleText());
      });
      const updateReasoningPreview = createPreviewThrottler(80, () => setLastProjectReasoning(sessionId, streamedReasoning));
      // 推理增量合入时间线：sessionId 可能在 onPrepareConversation 中才确定，闭包读取当时的值
      let pendingReasoningDelta = "";
      const flushReasoningDelta = createPreviewThrottler(33, () => {
        if (!pendingReasoningDelta) return;
        const delta = pendingReasoningDelta;
        pendingReasoningDelta = "";
        appendReasoningStepDelta(sessionId, delta);
      });

      try {
        // 发送前把附件复制一份到会话产物目录（快照）。
        // 此前附件只存原始绝对路径，用户移动/重命名/删除原文件后，模型回看历史消息时
        // /read_file 就读不到了。落快照后路径恒定；图片是 base64 内联进消息体，本就不受此影响。
        if (attachments.length > 0) {
          // 快照目录按「会话」分桶，因此全新会话要先建会话拿到 id（已有会话不会重复创建）。
          // 注意：getChatSessionById 读的是闭包里的 chatSessions，新建会话的同一次 tick 内读不到
          // （ref 要等 effect 才同步），所以新会话直接用 createSessionFromMessages 的返回值。
          if (!sessionId) {
            const draftSession = createSessionFromMessages(
              [...scopedCurrentMessages, {
                role: "user" as const,
                content,
                images,
                attachments,
                selectedKnowledgeCollection: selectedKnowledgeCollection ?? undefined,
                selectedExpert: selectedExpert ?? undefined,
                selectedExpertTeam: selectedExpertTeam ?? undefined,
                selectedMode: selectedMode ?? undefined,
              }],
              activeProject?.id ?? undefined,
              expertBinding ?? undefined,
            );
            sessionId = draftSession.id;
            adoptToolScope(sessionId);
            runId = startSessionRun(sessionId, abortController);
            currentTaskIdRef.current.set(sessionId, taskId);
            agentHostOptions.omniSessionId = sessionId;
          }
          // 附件快照落在会话目录内（<chat-sessions>/<sessionId>/attachments）：归属由 sessionId
          // 决定，不再需要项目名——产出与对话同目录，删除会话时一并被清掉。
          attachments = await snapshotAttachments(attachments, { sessionId });
        }
        const attachmentContext = await buildAttachmentContext(attachments);
        // 专家定义角色提示词与专属技能；工具和 MCP 继承当前会话经过项目范围过滤的能力。
        const activeExpert = selectedExpertTeam ? null : expertBinding
          ? {
              ...(pluginRegistry.getManifest(expertBinding.id) ?? {}),
              ...expertBinding,
              ...pluginRegistry.getExpertCapabilities(expertBinding.id) ?? {},
              kind: "expert" as const,
              description: pluginRegistry.getManifest(expertBinding.id)?.description ?? "会话绑定的专家",
              version: pluginRegistry.getManifest(expertBinding.id)?.version ?? "1.0.0",
            }
          : selectedExpertId ? resolveExpertForSubAgent(selectedExpertId) : null;
        // 子 Agent 也继承本轮可用工具；执行层继续应用项目范围、MCP 信任及写操作确认门。
        const allowSessionHistoryTools = shouldSearchSessionHistory(content);
      const autoUpdatePersonaProfile = loadBasicSettings(
        BASIC_SETTINGS_STORAGE_KEY,
        DEFAULT_BASIC_SETTINGS,
      ).autoUpdatePersonaProfile;
        const runTools = [...buildChatTools(activeProject, { includeSessionHistoryTools: allowSessionHistoryTools }), ...listActiveMcpTools()];
        const handleToolStep = (step: ChatStep) => {
          if (!canAppendRunStep(sessionId, runId, abortController, step)) {
            updateExpertTeamParentStep(sessionId, step);
            return;
          }
          appendLastProjectStep(sessionId, step);
        };
        const subAgentSettings = loadBasicSettings(BASIC_SETTINGS_STORAGE_KEY, DEFAULT_BASIC_SETTINGS);
        contextSignalRef.current = abortController.signal;
        subAgentContextRef.current = {
          model: executionModel,
          dispatchBudget: { used: 0, max: MAX_SUB_AGENT_DISPATCHES_PER_TURN },
          parentSessionId: sessionId ?? undefined,
          parentRunId: taskId,
          workspacePath: taskWs,
          capableModel: subAgentSettings.subAgentModel?.trim() || undefined,
          fastModel: subAgentSettings.subAgentFastModel?.trim() || undefined,
          project: activeProject,
          signal: abortController.signal,
          tools: runTools,
          executeToolCall: makeTaskToolExecutor(
            () => sessionId,
            taskId,
            taskWs,
            activeExpert ? activeExpert.defaultSkillIds ?? [] : undefined,
            undefined, undefined, toolScope,
          ),
          resolveExpert: resolveExpertForSubAgent,
          onToolStep: handleToolStep,
          selectedExpertTeam: activeExpertTeam,
          ...(activeExpertTeam ? {
            selectedExpertTeamId: activeExpertTeam.id,
            selectedExpertTeamName: activeExpertTeam.name,
          } : {}),
        };
        const turnSubAgentContext = subAgentContextRef.current;
        turnSubAgentContext.executeToolCall = makeTaskToolExecutor(
          () => sessionId,
          taskId,
          taskWs,
          activeExpert ? activeExpert.defaultSkillIds ?? [] : undefined,
          turnSubAgentContext,
          undefined, toolScope,
        );
        turnSubAgentContext.manageBackgroundSubAgent = createBackgroundSubAgentManager(() => sessionId);
        turnSubAgentContext.signal = abortController.signal;
        turnSubAgentContext.runPersistentSubAgent = createPersistentSubAgentRunner(turnSubAgentContext);
        turnSubAgentContext.startBackgroundSubAgent = createBackgroundSubAgentStarter({
          getParentSessionId: () => sessionId,
          project: activeProject,
          cwd: taskWs,
          parentRunId: taskId,
          unattended: false,
        });
        if (activeExpertTeam) {
          const teamSubAgentContext = turnSubAgentContext;
          teamSubAgentContext.runExpertTeam = async (teamId, memberIds, task, workflowId) => {
            if (teamId !== activeExpertTeam.id) throw new Error("只能运行本轮已选择的专家团");
            const selectedMembers = activeExpertTeam.members.filter((member) => memberIds.includes(member.id));
            let result: Awaited<ReturnType<typeof runExpertTeamRound>>;
            try {
              result = await runExpertTeamRound({
                team: activeExpertTeam,
                sessionId: sessionId ?? "draft-session",
                task,
                memberIds,
                workflowId,
                signal: abortController.signal,
                runMembers: (memberTasks) => runExpertTeamMembers({
                  tasks: memberTasks.map((memberTask) => {
                    const member = selectedMembers.find((entry) => entry.id === memberTask.memberId);
                    if (!member) throw new Error(`协作阶段引用了未授权成员：${memberTask.memberId}`);
                    const capability = getExpertCapabilityLabel(pluginRegistry.getManifest(member.expertId), member.name);
                    return {
                      memberId: member.id,
                      memberName: capability,
                      role: member.role,
                      expertId: member.expertId,
                      task: memberTask.task,
                      tier: "capable" as const,
                    };
                  }),
                  context: teamSubAgentContext,
                }),
              });
            } catch (error) {
              if (error instanceof Error && error.message === "团队任务版本冲突，请刷新后重试") {
                return { status: "failed", outputText: "专家团任务并发写入冲突，请重试或刷新任务板后继续。" };
              }
              throw error;
            }
            return {
              status: result.run.status === "completed" ? "completed" : "failed",
              outputText: formatExpertTeamReports(activeExpertTeam, result.reports),
              teamReportStep: {
                type: "action" as const,
                label: "专家团协作",
                title: activeExpertTeam.name,
                icon: "Users",
                teamReport: {
                  teamName: activeExpertTeam.name,
                  phases: [...new Set(result.reports.map((report) => report.phaseName ?? "专家团协作"))].map(
                    (phaseName) => ({
                      name: phaseName,
                      members: result.reports
                        .filter((report) => (report.phaseName ?? "专家团协作") === phaseName)
                        .map((report) => {
                          const member = selectedMembers.find((entry) => entry.id === report.memberId);
                          return {
                            name: report.memberName,
                            role: member?.role ?? "专家意见",
                            status: report.status === "failed" ? ("failed" as const) : ("completed" as const),
                            summary: report.outputText.slice(0, 160),
                          };
                        }),
                    })
                  ),
                },
              },
            };
          };
          teamSubAgentContext.runPersistentExpert = async ({ expert, task, model, systemPrompt, tools, signal, onToolStep }) => {
            const member = activeExpertTeam.members.find((entry) => entry.expertId === expert.id);
            if (!member) throw new Error(`专家「${expert.name}」不属于当前专家团`);
            const capability = getExpertCapabilityLabel(expert, member.name);
            const result = await runAgentHostTurn({
              omniSessionId: `expert-team:${activeExpertTeam.id}:${member.id}`,
              cwd: taskWs,
              title: `${activeExpertTeam.name} · ${capability}`,
              history: [],
              prompt: task,
              modelId: model,
              modelConfig: createAgentModelConfig(model, {
                temperature: getUsagePreferencesForModel(model).temperature,
                maxTokens: resolveMaxOutputTokens(modelRegistry.getModelConfig(model), getUsagePreferencesForModel(model).maxOutputTokens),
              }),
              system: systemPrompt,
              tools,
              executeClientToolCall: (toolCall, { signal }) => {
                signal.throwIfAborted();
                return toolCall.name === "agent"
                  ? Promise.resolve("嵌套子 Agent 派遣已拒绝：请在当前成员任务内完成并汇报。")
                  : teamSubAgentContext.executeToolCall(toolCall, signal);
              },
              signal,
              onToolStep,
            });
            return {
              content: result.content,
              usage: result.usage,
              estimated: result.estimated,
              toolRounds: result.toolRounds,
            };
          };
        }
        const canAsk = !isCompactWindow && view === "chat" && modelRegistry.getModelConfig(executionModel)?.toolCalling !== false;
        const ask = createClarificationHandler(() =>
          canAsk && sessionId && isCurrentSessionRun(sessionId, runId, abortController)
            ? { sessionId, runId, signal: abortController.signal } : null);
        const runTool = makeTaskToolExecutor(
          () => sessionId,
          taskId,
          taskWs,
          activeExpert ? activeExpert.defaultSkillIds ?? [] : undefined,
          turnSubAgentContext,
          undefined, toolScope,
        );
        const fileReferences = buildWorkspaceFileMentions(content, taskWs);
        const runtimeAgentHostOptions = Object.assign(agentHostOptions, {
          modelConfig: createAgentModelConfig(executionModel, {
            temperature: getUsagePreferencesForModel(executionModel).temperature,
            maxTokens: resolveMaxOutputTokens(modelRegistry.getModelConfig(executionModel), getUsagePreferencesForModel(executionModel).maxOutputTokens),
          }),
          onPromptAdmitted: (promptId: string) => {
            if (!sessionId || sessionRunIdsRef.current.get(sessionId) !== runId) return;
            updateComposerFollowUps(sessionId, (items) => items.map((item) => item.id === promptId && !item.admitted
              ? { ...item, admitted: true }
              : item));
          },
          onInterruptedTurn: (turn: Parameters<typeof markInterruptedHostTurn>[2]) => markInterruptedHostTurn(sessionId, runId, turn),
          onInterruptedQueue: (replies: NonNullable<ChatExecutionResult["agentHostTurnReplies"]>) => {
            if (!sessionId || sessionRunIdsRef.current.get(sessionId) !== runId) return;
            const promptIds = replies.flatMap((reply) => reply.promptIds);
            const pendingInputs = takePendingAgentHostFollowUpEntries(sessionId, promptIds);
            const messages = composeAgentHostTurnMessages(conversationMessagesForTask, pendingInputs, replies, pendingArtifactsRef.current);
            setConversationMessagesForSession(sessionId, messages);
          },
          onTurnCompleted: (replies: NonNullable<ChatExecutionResult["agentHostTurnReplies"]>) => {
            if (!sessionId || sessionRunIdsRef.current.get(sessionId) !== runId) return;
            const promptIds = replies.flatMap((reply) => reply.promptIds);
            const pendingInputs = takePendingAgentHostFollowUpEntries(sessionId, promptIds);
            const projectedMessages = composeAgentHostTurnMessages(
              conversationMessagesForTask,
              pendingInputs,
              replies,
              pendingArtifactsRef.current,
            );
            conversationMessagesForTask = [
              ...projectedMessages,
              { role: "project", content: "" },
            ];
            setConversationMessagesForSession(sessionId, conversationMessagesForTask);
            streamedProjectReply = "";
            streamedReasoning = "";
            pendingReasoningDelta = "";
            streamedFilter = createStructuredOutputFilter();
            setLastProjectReasoning(sessionId, "");
          },
        });
        const taskResult = await executeInputTask({
          input: content,
          enableProfileExtraction: autoUpdatePersonaProfile,
          onTaskState: (task) => persistTaskState(task, sessionId),
          images,
          hiddenContext: [hiddenContext, attachmentContext].filter(Boolean).join("\n\n") || undefined,
          workspaceFileMentionContext: fileReferences.context,
          workspaceFileMentions: fileReferences.mentions,
          ...(references.length > 0 ? {
            sessionMessageReferenceContext: buildMessageReferenceContext(references)?.context,
            sessionMessageReferences: references,
          } : {}),
          attachments,
          currentMessages: scopedCurrentMessages,
          model: executionModel,
          project: activeProject,
          workspacePath: taskWs,
          onPrepareConversation: (preparedMessages) => {
            conversationMessagesForTask = preparedMessages;
            if (!sessionId) {
              const nextSession = createSessionFromMessages(preparedMessages, activeProject?.id ?? undefined, expertBinding ?? undefined);
              sessionId = nextSession.id;
              adoptToolScope(sessionId);
              runId = startSessionRun(sessionId, abortController);
              currentTaskIdRef.current.set(sessionId, taskId);
              agentHostOptions.omniSessionId = sessionId;
            }
            setConversationMessagesForSession(sessionId, [...preparedMessages, { role: "project", content: "" }]);
            petThoughtId = startPetThought(sessionId, preparedMessages);
            hasPetThought = true;
          },
          signal: abortController.signal,
          systemPrompt: [
            activeExpert?.templatePrompt,
            activeExpert?.instruction && !projectSystemPrompt?.includes(activeExpert.instruction)
              ? activeExpert.instruction
              : undefined,
            projectSystemPrompt,
            hiddenContext?.trim(),
          ].filter(Boolean).join("\n\n") || undefined,
          knowledgeCollectionId: selectedKnowledgeCollectionId ?? activeProject?.knowledgeCollectionId ?? null,
          selectedKnowledgeCollection,
          selectedExpert,
          selectedExpertTeam: activeExpertTeam,
          sessionId: sessionId ?? "draft-session",
          selectedMode,
          onChunk: (chunk) => {
            if (!isCurrentSessionRun(sessionId, runId, abortController)) {
              return;
            }
            streamedProjectReply += chunk;
            streamedFilter.append(chunk);
            updateThoughtPreview();
            updateStreamPreview();
          },
          onReasoning: (reasoning) => {
            if (!isCurrentSessionRun(sessionId, runId, abortController)) {
              return;
            }
            streamedReasoning += reasoning;
            pendingReasoningDelta += reasoning;
            flushReasoningDelta();
            updateReasoningPreview();
          },
          onToolStep: handleToolStep,
          executeTool: (command) => executeTool(command, undefined, toolScope),
          tools: [...runTools, ...(canAsk ? [CLARIFICATION_TOOL] : []), ...(planning ? [PLAN_APPROVAL_TOOL] : [])],
          executeToolCall: (toolCall, signal) => toolCall.name === CLARIFICATION_TOOL_NAME ? ask(toolCall, signal) : runTool(toolCall, signal),
          enabledSkillIds: activeExpert ? activeExpert.defaultSkillIds ?? [] : undefined,
          agentHost: runtimeAgentHostOptions,
        });

        if (!isCurrentSessionRun(sessionId, runId, abortController)) {
          return;
        }

        if (taskResult.intent === "local_command") {
          void persistTaskState(taskResult, sessionId);
          if (taskResult.status === "failed") {
            setError(taskResult.error || "工具执行失败");
          }
          if (taskResult.toolResult?.outputText) {
            // 基底必须是 `conversationMessagesForTask`（onPrepareConversation 里准备的、
            // 已含用户刚敲下的 `/xxx args`），不能用 scopedCurrentMessages —— 那是**发送前**
            // 的快照，会把用户这一条整条丢掉（「发出去的消息不上屏」的根因之一）。
            setConversationMessagesForSession(sessionId, [
              ...conversationMessagesForTask,
              { role: "project", content: taskResult.toolResult.outputText },
            ]);
          }
          // onPrepareConversation 已经起了宠物气泡（hasPetThought），而工具命令没有模型
          // 回复流去收尾它 —— 不在这里 complete，桌面宠物的气泡会一直转圈。
          if (hasPetThought && isCurrentPetThought(petThoughtId, sessionId)) {
            completePetThought(
              petThoughtId,
              sessionId,
              conversationMessagesForTask,
              taskResult.toolResult?.outputText ?? ""
            );
          }
          dismissPetThoughtWhenSessionVisible(sessionId, petThoughtId);
          return;
        }

        const conversationMessages = taskResult.conversationMessages ?? conversationMessagesForTask;
        if (!taskResult.finalResult) {
          if (taskResult.status === "aborted") {
            // 保留这一轮已产出的可见内容（正文/思考/工具步骤），只丢掉真正空白的占位。
            setConversationMessagesForSession(sessionId, (prev) =>
              prev.filter(
                (message, index) => index < conversationMessages.length || !isPendingProjectPlaceholder(message)
              )
            );
            if (hasPetThought) {
              clearPetThoughtSession(sessionId);
            }
            return;
          }

          updateStreamPreview(true);
          updateThoughtPreview(true);
          updateReasoningPreview(true);
          flushReasoningDelta(true);
          setError(taskResult.error || "任务执行失败");
          setConversationMessagesForSession(sessionId, (prev) =>
            prev.filter((message, index) => index < conversationMessages.length || !isPendingProjectPlaceholder(message))
          );
          if (hasPetThought && isCurrentPetThought(petThoughtId, sessionId)) {
            const responseCount = resolvePetThoughtResponseCount(sessionId);
            emitPetThought({
              thoughtId: petThoughtId ?? undefined,
              sessionId: sessionId ?? null,
              sessionTitle: resolvePetThoughtTitle(sessionId, conversationMessages),
              previewText: "",
              responseCount,
              status: "error",
              updatedAt: Date.now(),
            });
          }
          return;
        }

        const { reply: projectReply } = resolveRunReply({
          finalResult: taskResult.finalResult,
          toolOutput: taskResult.toolResult?.outputText,
        }, streamedProjectReply);
        const finalTurnReplies = taskResult.finalResult.agentHostTurnReplies ?? [];
        const completedPromptIds = finalTurnReplies.flatMap((turn) => turn.promptIds);
        const pendingHostInputs = takePendingAgentHostFollowUpEntries(sessionId, completedPromptIds);
        const completedConversationMessages = finalTurnReplies.length > 0
          ? composeAgentHostTurnMessages(
              conversationMessagesForTask,
              pendingHostInputs,
              finalTurnReplies,
              pendingArtifactsRef.current,
            )
          : conversationMessages;
        updateStreamPreview(true);
        updateThoughtPreview(true);
        if (hasPetThought && isCurrentPetThought(petThoughtId, sessionId)) {
          completePetThought(
            petThoughtId,
            sessionId,
            completedConversationMessages,
            projectReply
          );
        }
        dismissPetThoughtWhenSessionVisible(sessionId, petThoughtId);
        const replyTask = applyProjectReplyToTaskResult(taskResult, projectReply);
        finishTaskResult(
          replyTask,
          sessionId,
          conversationMessages,
          finalTurnReplies.length > 0 ? completedConversationMessages : undefined,
        );
      } catch (sendError) {
        // 同主发送流程：不能用 isCurrentSessionRun 守卫——abort 后它恒为 false，
        // 会让下面的清理与超时提示分支永远不可达。
        if (sessionId && sessionRunIdsRef.current.get(sessionId) !== runId) {
          return;
        }
        if (abortController.signal.aborted || (sendError instanceof DOMException && sendError.name === "AbortError")) {
          if (hasPetThought) {
            clearPetThoughtSession(sessionId);
          }
          if (sessionId && watchdogAbortedSessionIdsRef.current.delete(sessionId)) {
            setError(`任务执行超时（${RUN_WATCHDOG_MINUTES} 分钟），已自动停止`);
          }
          return;
        }
        updateStreamPreview(true);
        updateThoughtPreview(true);
        updateReasoningPreview(true);
        flushReasoningDelta(true);
        setError(sendError instanceof Error ? sendError.message : "发送消息失败");
        if (hasPetThought) {
          const responseCount = resolvePetThoughtResponseCount(sessionId);
          emitPetThought({
            thoughtId: petThoughtId ?? undefined,
            sessionId: sessionId ?? null,
            sessionTitle: resolvePetThoughtTitle(sessionId, conversationMessagesForTask),
            previewText: "",
            responseCount,
            status: "error",
            updatedAt: Date.now(),
          });
        }
      } finally {
        plan.close();
        finishSessionRun(sessionId, runId, abortController);
        // 统一清理可能残留的空 assistant 占位消息：流式成功时内容已填充不会被误删；
        // 失败/中止时删除占位，避免当前会话或重启后 UI 认为仍在流式中而锁死输入框；
        // 同时把遗留的 running 过渡态步骤定案为 interrupted（中断信息随消息持久化）。
        if (abortController.signal.aborted) clearPendingAgentHostFollowUpEntries(sessionId);
        setConversationMessagesForSession(sessionId, (prev) => settleInterruptedSteps(stripPendingPlaceholder(prev)));
      }
    },
    [
      createBackgroundSubAgentManager,
      createBackgroundSubAgentStarter,
      activeProject?.id,
      activeProject?.knowledgeCollectionId,
      activeChatId,
      applyProjectReplyToTaskResult,
      projectSystemPrompt,
      clearPetThoughtSession,
      completePetThought,
      createSessionFromMessages,
      emitPetThought,
      executeTool,
      executionModel,
      finishTaskResult,
      finishSessionRun,
      dismissPetThoughtWhenSessionVisible,
      canAppendRunStep,
      getScopedConversationMessages,
      isCompactWindow,
      isCurrentSessionRun,
      markInterruptedHostTurn,
      isCurrentPetThought,
      isSessionLoading,
      resolvePetThoughtResponseCount,
      resolvePetThoughtTitle,
      setConversationMessagesForSession,
      setLastProjectContent,
      setLastProjectReasoning,
      startSessionRun,
      startPetThought,
      takePendingAgentHostFollowUpEntries,
      clearPendingAgentHostFollowUpEntries,
      updateComposerFollowUps,
      updatePetThought,
      view,
    ]
  );

  const handleStop = useCallback(() => {
    if (!activeChatId) {
      return;
    }
    const abortController = abortControllersRef.current.get(activeChatId);
    if (abortController) {
      abortController.abort();
    } else {
      const backgroundRun = findBackgroundSubAgentByChildSession(activeChatId);
      if (backgroundRun && (backgroundRun.status === "queued" || backgroundRun.status === "running")) {
        void cancelAgentHostTurn(activeChatId, "已从子 Agent 会话停止").then((cancelled) => {
          if (!cancelled) return;
          transitionBackgroundSubAgent(backgroundRun.runId, "interrupted", { error: "已从子 Agent 会话停止" });
          updateExpertTeamParentStep(backgroundRun.parentSessionId, {
            type: "action",
            label: "后台子 Agent 已中断",
            title: "Sub Agent",
            detail: backgroundRun.task.slice(0, 80),
            icon: "UserCog",
            ...(backgroundRun.expertTeamId ? { expertTeamId: backgroundRun.expertTeamId } : {}),
            ...(backgroundRun.expertTeamName ? { expertTeamName: backgroundRun.expertTeamName } : {}),
            dispatchId: backgroundRun.runId,
            backgroundRunId: backgroundRun.runId,
            status: "interrupted",
          });
        }).catch((error: unknown) => setError(error instanceof Error ? error.message : String(error)));
      }
    }
    abortControllersRef.current.delete(activeChatId);
    // 清理看门狗，避免 20 分钟后再次触发 abort 并弹出“任务执行超时”误导提示
    const watchdog = runWatchdogRef.current.get(activeChatId);
    if (watchdog) {
      clearTimeout(watchdog);
      runWatchdogRef.current.delete(activeChatId);
    }
    // 如果流式请求已插入空 assistant 占位但尚未产出内容，手动停止后必须清理它，
    // 否则 App.tsx 的 hasPendingProjectPlaceholder 会让 UI 一直判定为“正在生成”，
    // 导致输入框禁用、思考框不收起、停止按钮不消失。
    // 若部分消息已有内容/步骤，则把遗留的 running 过渡态步骤定案为 interrupted，
    // 时间线不再无限转圈（渲染为「已中断」），该状态随消息持久化。
    setConversationMessagesForSession(activeChatId, (prev) => settleInterruptedSteps(stripPendingPlaceholder(prev)));
    setSessionLoading(activeChatId, false);
  }, [activeChatId, setConversationMessagesForSession, setError, setSessionLoading]);

  const handleEditUserMessage = useCallback(
    (messageIndex: number) => {
      if (isSessionLoading(activeChatId)) {
        return;
      }
      const scopedMessages = getScopedConversationMessages();
      const targetMessage = scopedMessages[messageIndex];
      if (!targetMessage || targetMessage.role !== "user") {
        return;
      }
      setEditingMessageIndex(messageIndex);
      setError(null);
    },
    [activeChatId, getScopedConversationMessages, isSessionLoading]
  );

  const handleCancelEditUserMessage = useCallback(() => {
    setEditingMessageIndex(null);
  }, []);

  const handleSubmitEditedUserMessage = useCallback(
    async (messageIndex: number, content: string, images?: ChatImage[], attachments?: ChatAttachment[]) => {
      if (isSessionLoading(activeChatId)) {
        return;
      }
      const scopedMessages = getScopedConversationMessages();
      const targetMessage = scopedMessages[messageIndex];
      if (!targetMessage || targetMessage.role !== "user" || !content.trim()) {
        return;
      }
      // 编辑态可能删除/新增附件：用回传的 images/attachments 覆盖（空则清掉字段）。
      // 不传则沿用原消息自带的附件，保持旧行为不变。
      const nextMessage: Message = { ...targetMessage, content: content.trim() };
      if (images !== undefined) {
        if (images.length > 0) nextMessage.images = images;
        else delete nextMessage.images;
      }
      if (attachments !== undefined) {
        if (attachments.length > 0) nextMessage.attachments = attachments;
        else delete nextMessage.attachments;
      }
      const conversationMessages = [...scopedMessages.slice(0, messageIndex), nextMessage];
      setEditingMessageIndex(null);
      await runConversationTurn(conversationMessages, { sessionId: activeChatId });
    },
    [activeChatId, getScopedConversationMessages, isSessionLoading, runConversationTurn]
  );

  const handleRegenerateMessage = useCallback(
    async (messageIndex: number) => {
      if (isSessionLoading(activeChatId)) {
        return;
      }
      const scopedMessages = getScopedConversationMessages();
      const targetMessage = scopedMessages[messageIndex];
      if (!targetMessage || targetMessage.role !== "project") {
        return;
      }
      const conversationMessages = scopedMessages.slice(0, messageIndex);
      if (!conversationMessages.some((message) => message.role === "user")) {
        return;
      }
      await runConversationTurn(conversationMessages, {
        sessionId: activeChatId,
        replaceAt: conversationMessages.length,
      });
    },
    [activeChatId, getScopedConversationMessages, isSessionLoading, runConversationTurn]
  );

  const handleClearChat = useCallback(() => {
    setMessages([]);
    setError(null);
    setEditingMessageIndex(null);
  }, [setMessages]);

  const handleUseEmptyPrompt = useCallback(
    (prompt: string) => {
      setInputDraft(prompt);
      setInputDraftImages([]);
      setInputDraftKey((value) => value + 1);
    },
    [setInputDraft, setInputDraftImages, setInputDraftKey]
  );

  const handleNewChat = useCallback(() => {
    createSessionFromMessages([], activeProject?.id ?? undefined, undefined, { draft: true });
    setMessages([]);
    setInputDraft("");
    setInputDraftImages([]);
    setInputDraftKey((value) => value + 1);
    setError(null);
    setOpenChatMenu(null);
    setEditingMessageIndex(null);
  }, [activeProject?.id, createSessionFromMessages, setEditingMessageIndex, setError, setInputDraft, setInputDraftImages, setInputDraftKey, setMessages, setOpenChatMenu]);

  const handleNewChatInProject = useCallback(
    (projectId: string) => {
      createSessionFromMessages([], projectId, undefined, { draft: true });
      setActiveProjectId(projectId);
      setMessages([]);
      setInputDraft("");
      setInputDraftImages([]);
      setInputDraftKey((value) => value + 1);
      setError(null);
      setOpenChatMenu(null);
      setEditingMessageIndex(null);
    },
    [createSessionFromMessages, setActiveProjectId, setEditingMessageIndex, setError, setInputDraft, setInputDraftImages, setInputDraftKey, setMessages, setOpenChatMenu]
  );

  return {
    resolvedActiveProject,
    defaultWorkspacePath,
    editingMessageIndex,
    error,
    handleCancelEditUserMessage,
    handleClearChat,
    handleEditUserMessage,
    handleNewChat,
    handleNewChatInProject,
    handleRegenerateMessage,
    handleSend,
    handleRemovePendingAgentHostInput,
    handleUpdateComposerQueue,
    followUpInputs: (activeChatId && composerFollowUps.get(activeChatId)) || EMPTY_FOLLOW_UPS,
    runScheduledSessionTurn,
    handlePetThoughtReply,
    handleStop,
    handleSubmitEditedUserMessage,
    handleUseEmptyPrompt,
    isLoading,
    loadingSessionIds,
    taskRuntimeState,
    runConversationTurn,
    setEditingMessageIndex,
    setError,
    loadingSessionId,
  };
}
