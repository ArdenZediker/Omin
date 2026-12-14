import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import type {
  CSSProperties,
  Dispatch,
  MouseEvent,
  ReactNode,
  RefObject,
  SetStateAction,
} from "react";
import { useLayoutEffect, useSyncExternalStore } from "react";
import {
  ArrowDown,
  Cable,
  Clock,
  Clock3,
  CirclePlay,
  Compass,
  FolderOpen,
  GitCompareArrows,
  LayoutTemplate,
  MessageSquare,
  MoreHorizontal,
  Package,
  PanelRightClose,
  Pencil,
  PanelRightOpen,
  PanelLeftClose,
  PanelLeftOpen,
  Pin,
  PauseCircle,
  Play,
  Plus,
  ChevronDown,
  ChevronRight,
  Search,
  Settings,
  Settings2,
  Share2,
  Star,
  Terminal,
  Trash2,
  X,
  BookOpen,
} from "lucide-react";
import type { Message, ChatAttachment, ChatImage, ChatToolParam } from "../adapters/types";
import type { ModelConfig } from "../adapters/types";
import { modelRegistry } from "../adapters/registry";
import { resolveContextWindow } from "../adapters/chatOptions";
import { buildChatTools } from "../hooks/chatRuntimeHelpers";
import { assembleSkillCatalog } from "../chat/skillCatalog";
import { listActiveMcpTools } from "../plugins/mcp";
import type { ContextUsageSnapshot, ContextUsageItem } from "./ContextUsagePanel";
import { CapabilityIcon, ExpertIcon, ExpertTeamIcon, KnowledgeBaseIcon, SkillIcon } from "./icons/OmniIcons";
import { DEFAULT_PROJECT_ID, isUserCreatedSpace } from "../chat/storage";
import { requestConfirmation } from "../chat/confirmationGate";
import type { KnowledgeCollection } from "../chat/knowledgeTypes";
import type {
  ProjectDraft,
  ProjectMemoryRecord,
  ProjectMemorySourceType,
  Project,
  ChatSendOptions,
  ComposerFollowUp,
  ComposerQueueAction,
  ChatSession,
} from "../chat/types";
import { resolveSessionWorkspace } from "../chat/sessionWorkspace";
import type { ScheduleHistoryEntry } from "../hooks/scheduledTaskState";
import { buildScheduledSessionActivityMap } from "../chat/scheduledSessionActivity";
import {
  getMessageReferenceAnchor,
  makeMessageReference,
  type SessionMessageReference,
} from "../chat/sessionMessageReference";
import type { ScheduledTaskRecord } from "../chat/types";
import ArtifactsPanel from "./ArtifactsPanel";
import ChangesPanel from "./ChangesPanel";
import ShellJobsPanel, { type ShellJobSummary } from "./ShellJobsPanel";
import TerminalPanel, { TerminalGuide } from "./TerminalPanel";
import { openArtifactPath } from "./ArtifactCards";
import type { ChangeEntry } from "../chat/toolActionMap";
import {
  ARTIFACTS_CHANGED_EVENT,
  appendArtifact,
  artifactsForSession,
  notifyArtifactsChanged,
  NO_PROJECT_ARTIFACT_KEY,
  OPEN_ARTIFACT_EVENT,
  SHELL_JOBS_CHANGED_EVENT,
} from "../chat/artifacts";
import type { EmptyChatStarter } from "../app/constants";
import type { TaskExecutionResult } from "../chat/taskTypes";
import { getLatestTaskForSession } from "../chat/taskStorage";
import { InterruptedTaskBadge, InterruptedTaskNotice } from "./TaskStatusIndicators";

import { ALWAYS_ALLOWED_LOCAL_TOOL_IDS } from "../config/manifests/tools";
import {
  readSqliteBackedValue,
  saveSqliteBackedValue,
} from "../app/sqliteStorage";
import ChatInput from "./ChatInput";
import ChatMessage from "./ChatMessage";
import { buildTurnNavigationItems, type TurnNavigationItem } from "./turnNavigation";
import RowActionsMenu from "./ui/RowActionsMenu";
import {
  readAgentHostTurnOutlineWindow,
  readAgentHostTurnPrefix,
} from "../app/agentHostRuntime";
import type {
  AgentHostTurnOutlineEntry,
} from "../app/agentHostRuntime";
import CreateProjectDialog from "./CreateProjectDialog";
import CreateExpertDialog from "./CreateExpertDialog";
import OpenWorkspaceMenu from "./OpenWorkspaceMenu";
import OpenWorkspaceMenuItem from "./OpenWorkspaceMenuItem";
import { reportNotification, resolveNotification } from "../app/notificationStore";
import ProjectSettingsDialog from "./ProjectSettingsDialog";
import ProjectGroupManagerDialog from "./chat/ProjectGroupManagerDialog";
import PluginMarketplace from "./plugins/PluginMarketplace";
import type { MarketplaceSource } from "./plugins/PluginMarketplace";
import { pluginRegistry } from "../plugins/registry";
import { expertTeamRegistry } from "../plugins/expertTeams";
import { EXPERT_DRAFT_SAVED_EVENT, expertDraftRegistry } from "../plugins/expertDrafts";
import {
  setConnectorTrusted,
  ensureMcpConnector,
  parseMcpJson,
} from "../plugins/mcp";
import type { PluginManifest } from "../plugins/types";
import type { PluginKind } from "../plugins/types";
import { useCallback } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import {
  PROJECT_GROUPS_STORAGE_KEY,
  readProjectGroupsStorageValue,
  DEFAULT_TOPIC_PANEL_WIDTH,
  EMPTY_CHAT_GUIDE_COMPACT_STORAGE_KEY,
  MAIN_LAYOUT_TOPIC_WIDTH_STORAGE_KEY,
  MAX_TOPIC_PANEL_WIDTH,
  MIN_MAIN_CHAT_AREA_WIDTH,
  MIN_TOPIC_PANEL_WIDTH,
  clampPanelWidth,
  getSessionAvatarStyle,
  NewSessionInSpaceIcon,
  normalizeSearchText,
  readStoredPanelWidth,
  renderProjectAvatar,
  SessionAvatarIcon,
  truncateQuestionPreview,
} from "./mainChatViewUtils";

type SessionGroup = {
  label: string;
  sessions: ChatSession[];
};

type SidePanelTab =
  | "home"
  | "artifacts"
  | "changes"
  | "runs"
  | "jobs"
  | "terminal";

type SidePanelPage = {
  id: string;
  type: SidePanelTab;
  shellPath?: string;
  shellName?: string;
};

type ProjectNoticeState = {
  tone: "success" | "error";
  message: string;
} | null;

/** 顶部 toolbar 的「数据源」tabs：与 <PluginMarketplace> 内部的 source-tabs
 *  形状一致，但放在 main-chat-toolbar 顶部 chrome（替代 Marketplace 内嵌的版本）。
 *  仅 skill / connector / expert 三类有二级切换；tool / template 只走 local，
 *  直接返回 null 即可，避免无意义的「local」单按钮占位。 */
function MarketplaceSourceTabs({
  kind,
  source,
  onSourceChange,
}: {
  kind: PluginKind;
  source: MarketplaceSource;
  onSourceChange: (next: MarketplaceSource) => void;
}) {
  const items: {
    value: MarketplaceSource;
    label: string;
    Icon: typeof Package;
  }[] = useMemo(() => {
    if (kind === "skill") {
      return [
        { value: "local", label: "我的技能", Icon: LayoutTemplate },
        { value: "skillhub", label: "SkillHub 实时", Icon: ExpertIcon },
        { value: "suites", label: "技能套件", Icon: Package },
        { value: "connectors", label: "远程技能", Icon: Cable },
      ];
    }
    if (kind === "connector") {
      return [
        { value: "local", label: "我的连接器", Icon: Settings },
      ];
    }
    if (kind === "expert") {
      return [{ value: "my", label: "我的专家", Icon: ExpertIcon }];
    }
    return [];
  }, [kind]);
  if (items.length === 0) return null;
  return (
    <div
      className="main-chat-toolbar__marketplace-tabs plugin-marketplace__source-tabs"
      role="tablist"
      aria-label="数据源"
    >
      {items.map((it) => {
        const active = source === it.value;
        return (
          <button
            key={it.value}
            type="button"
            role="tab"
            aria-selected={active}
            className={`plugin-marketplace__source-tab ${active ? "plugin-marketplace__source-tab--active" : ""}`}
            onClick={() => onSourceChange(it.value)}
          >
            <it.Icon size={14} strokeWidth={1.8} />
            <span>{it.label}</span>
          </button>
        );
      })}
    </div>
  );
}

type MainChatViewProps = {
  activeProject: Project | null;
  activeProjectId: string;
  activeChatId: string | null;
  activeSession: ChatSession | null;
  projects: Project[];
  availableModels: ModelConfig[];
  currentModel: string;
  editingMessageIndex: number | null;
  emptyChatStarters: EmptyChatStarter[];
  error: string | null;
  groupedChatSessions: SessionGroup[];
  chatSessions: ChatSession[];
  hasModels: boolean;
  inputDraft: string;
  inputDraftImages: ChatImage[];
  inputDraftAttachments: ChatAttachment[];
  inputDraftKey: number;
  inputFocusKey: number;
  inputDraftScopeKey: string;
  executionModel: string;
  isLoading: boolean;
  isSendBlocked?: boolean;
  isStreaming: boolean;
  relatedContext: {
    summaries: Array<{ sessionId: string; title: string; summary: string }>;
    memories: Array<{
      id: string;
      content: string;
      sourceSessionId?: string | null;
    }>;
  };
  projectMemories: ProjectMemoryRecord[];
  messages: Message[];
  followUpInputs?: readonly ComposerFollowUp[];
  messagesScrollRef: RefObject<HTMLDivElement | null>;
  omniIconSrc: string;
  openChatMenu: { id: string; x: number; y: number } | null;
  windowControls?: ReactNode;
  onCancelEditUserMessage: () => void;
  onClearChat: () => void;
  onCopyMessage: (message: Message) => void | Promise<void>;
  onCreateProjectWorkspace?: (title: string) => Promise<string>;
  onCreateCustomProject: (input?: {
    title?: string;
    description?: string;
    systemPrompt?: string;
    avatarType?: "emoji" | "image";
    avatarValue?: string;
    defaultModelId?: string | null;
    allowedToolIds?: string[];
    allowedSkillIds?: string[];
    workspacePath?: string;
  }) => Project | null;
  onAddProjectMemory: (
    projectId: string,
    content: string,
    sourceSessionId?: string | null,
    sourceType?: ProjectMemorySourceType,
  ) => boolean;
  onClearProjectMemories: (projectId: string) => number;
  onDeleteProject: (projectId: string) => boolean | Promise<boolean>;
  onDeleteProjectMemory: (memoryId: string) => boolean;
  onUpdateProjectMemory: (memoryId: string, content: string) => boolean;
  onDeleteChat: (session: ChatSession) => void;
  onDraftChange: (
    text: string,
    images: ChatImage[],
    attachments: ChatAttachment[],
  ) => void;
  onEditUserMessage: (messageIndex: number) => void;
  onModelChange: (modelId: string) => void;
  onNewChat: () => void;
  onNewChatInProject: (projectId: string) => void;
  onRegenerateMessage: (messageIndex: number) => void | Promise<void>;
  onReplaceSessionMessages: (messages: Message[], compactionTrace?: import("../chat/compactionTrace").CompactionTrace) => void;
  onRenameChat: (session: ChatSession) => void;
  onSelectProject: (projectId: string) => void;
  onSelectChat: (sessionId: string) => void;
  onUpdateProject: (
    projectId: string,
    patch: Partial<Project>,
  ) => Project | null;
  onSend: (
    content: string,
    images?: ChatImage[],
    options?: ChatSendOptions,
  ) => void | string | Promise<void | string>;
  onCancelPendingInput?: (sessionId: string, promptId: string) => Promise<boolean>;
  onUpdateComposerQueue?: (sessionId: string, promptId: string, action: ComposerQueueAction) => Promise<boolean>;
  busyEnterBehavior?: ComposerFollowUp["mode"];
  supportsGenerationInput?: boolean;
  onSetOpenChatMenu: Dispatch<
    SetStateAction<{ id: string; x: number; y: number } | null>
  >;
  onSettingsOpen: () => void;
  onShareChat: (session: ChatSession) => void | Promise<void>;
  onStop: () => void;
  onSubmitEditedUserMessage: (
    messageIndex: number,
    content: string,
  ) => void | Promise<void>;
  onToggleFavoriteChat: (session: ChatSession) => void;
  onTogglePinChat: (session: ChatSession) => void;
  /** Copies a completed Host turn into a new branch; historical tools are not replayed. */
  onForkFromOutline: (
    sourceSessionId: string,
    turn: number,
    messages: Message[],
  ) => ChatSession | Promise<ChatSession>;
  /** 把一段文本放进输入框草稿（不直接发送）。空态起步卡与专家预设起手句共用。 */
  onUsePromptDraft: (prompt: string) => void;
  /** 召唤专家：新建绑定该专家快照的会话，并保留当前输入草稿。 */
  onSummonExpert?: (manifest: PluginManifest) => void;
  /** 悬浮胶囊删除当前会话绑定的专家；只清绑定，不删除对话记录。 */
  onUnbindSessionExpert?: () => void;
  onOpenKnowledge: () => void;
  onOpenBackgroundSession?: (runId: string) => void;
  getProjectLabel?: (projectId: string) => string | undefined;
  onOpenScheduledTasks: () => void;
  scheduledTasks?: ScheduledTaskRecord[];
  scheduledRunningTaskIds?: string[];
  onScheduledTaskAction?: (taskId: string, action: "run" | "toggle" | "edit" | "history" | "delete") => void;
  scheduledRunHistory?: ScheduleHistoryEntry[];
  scheduledRunSessionIds?: string[];
  scheduledRunSessionTasks?: Record<string, { taskId: string; source: "scheduled" | "manual"; scheduledAt: number }>;
  openMarketplace?: boolean;
  onMarketplaceChange?: (open: boolean) => void;
  /** 跳转到对话框并预填草稿（如「创建专家」入口）。 */
  onJumpToChat?: (text: string) => void;
  /**
   * 仍在输出的会话 id（来自 useChatRuntime 的 loadingSessionIds）。
   * 侧栏据此在对应会话行挂加载标识 —— 切到别的会话时，也能看出哪些会话还在跑。
   */
  loadingSessionIds: string[];
  /** Persisted task history, newest first, scoped to this webview. */
  taskHistory: TaskExecutionResult[];
  /** 全局默认工作目录；会话目录解析的最后一级用户配置。 */
  defaultWorkspacePath?: string;
};

export default function MainChatView({
  loadingSessionIds,
  taskHistory,
  defaultWorkspacePath = "",
  activeProject,
  activeProjectId,
  activeChatId,
  activeSession,
  projects,
  availableModels,
  currentModel,
  editingMessageIndex,
  emptyChatStarters,
  error,
  chatSessions,
  hasModels,
  inputDraft,
  inputDraftImages,
  inputDraftAttachments,
  inputDraftKey,
  inputFocusKey,
  inputDraftScopeKey,
  executionModel,
  isLoading,
  isSendBlocked = false,
  isStreaming,
  relatedContext,
  messages,
  messagesScrollRef,
  omniIconSrc,
  windowControls,
  onCancelEditUserMessage,
  onClearChat,
  onDeleteChat,
  onCopyMessage,
  onCreateCustomProject,
  onCreateProjectWorkspace,
  onDeleteProject,
  onDraftChange,
  onEditUserMessage,
  onModelChange,
  onNewChat,
  onNewChatInProject,
  onRegenerateMessage,
  onRenameChat,
  onReplaceSessionMessages,
  onSelectProject,
  onSelectChat,
  onUpdateProject,
  onSend,
  followUpInputs = [],
  onCancelPendingInput,
  onUpdateComposerQueue,
  busyEnterBehavior,
  supportsGenerationInput,
  onSettingsOpen,
  onShareChat,
  onStop,
  onSubmitEditedUserMessage,
  onToggleFavoriteChat,
  onTogglePinChat,
  onForkFromOutline,
  onUsePromptDraft,
  onSummonExpert,
  onUnbindSessionExpert,
  onJumpToChat,
  onOpenKnowledge,
  onOpenBackgroundSession,
  getProjectLabel,
  onOpenScheduledTasks,
  scheduledTasks = [],
  scheduledRunSessionIds = [],
  scheduledRunningTaskIds = [],
  onScheduledTaskAction,
  scheduledRunHistory = [],
  scheduledRunSessionTasks = {},
  openMarketplace,
  onMarketplaceChange,
}: MainChatViewProps) {
  const [workspaceElement, setWorkspaceElement] = useState<HTMLElement | null>(
    null,
  );
  const [composerElement, setComposerElement] = useState<HTMLDivElement | null>(
    null,
  );
  const [isTopicPanelAutoCollapsed, setIsTopicPanelAutoCollapsed] =
    useState(false);
  const [topicPanelManualVisible, setTopicPanelManualVisible] = useState<
    boolean | null
  >(null);
  const [isProjectPanelAutoCollapsed, setIsProjectPanelAutoCollapsed] =
    useState(false);
  const [projectPanelManualVisible, setProjectPanelManualVisible] = useState<
    boolean | null
  >(null);
  const [composerHeight, setComposerHeight] = useState(0);
  const [sidePanelPages, setSidePanelPages] = useState<SidePanelPage[]>([
    { id: "start", type: "home" },
  ]);
  const [activeSidePanelPageId, setActiveSidePanelPageId] = useState("start");
  const sidePanelPageIdRef = useRef(0);
  const activeSidePanelPage = sidePanelPages.find((page) => page.id === activeSidePanelPageId)
    ?? sidePanelPages[0];
  const sidePanelTab = activeSidePanelPage?.type ?? "home";
  const openSidePanelPage = useCallback((type: SidePanelTab, options?: { shellPath?: string; shellName?: string }) => {
    const current = sidePanelPages.find((page) => page.id === activeSidePanelPageId);
    if (current?.type === "home") {
      setSidePanelPages((pages) => pages.map((page) => page.id === current.id
        ? { ...page, type, shellPath: options?.shellPath, shellName: options?.shellName }
        : page));
      return;
    }
    const existing = type === "terminal" ? undefined : sidePanelPages.find((page) => page.type === type);
    if (existing) {
      setActiveSidePanelPageId(existing.id);
      return;
    }
    const id = `${type}-${++sidePanelPageIdRef.current}`;
    setSidePanelPages((pages) => [...pages, { id, type, shellPath: options?.shellPath, shellName: options?.shellName }]);
    setActiveSidePanelPageId(id);
  }, [activeSidePanelPageId, sidePanelPages]);
  const addSidePanelPage = useCallback(() => {
    const id = `start-${++sidePanelPageIdRef.current}`;
    setSidePanelPages((pages) => [...pages, { id, type: "home" }]);
    setActiveSidePanelPageId(id);
  }, []);
  const closeSidePanelPage = useCallback((pageId: string) => {
    if (sidePanelPages.length <= 1) {
      setSidePanelPages([{ id: "start", type: "home" }]);
      setActiveSidePanelPageId("start");
      return;
    }
    const index = sidePanelPages.findIndex((page) => page.id === pageId);
    const nextPages = sidePanelPages.filter((page) => page.id !== pageId);
    setSidePanelPages(nextPages);
    if (activeSidePanelPageId === pageId) {
      setActiveSidePanelPageId(nextPages[Math.max(0, index - 1)].id);
    }
  }, [activeSidePanelPageId, sidePanelPages]);
  useEffect(() => {
    setSidePanelPages([{ id: "start", type: "home" }]);
    setActiveSidePanelPageId("start");
  }, [activeChatId]);
  const [shellJobsSession, setShellJobsSession] = useState<{
    sessionId: string;
    jobIds: string[];
  } | null>(null);
  const hasSessionShellJobs = shellJobsSession?.sessionId === activeChatId &&
    shellJobsSession.jobIds.length > 0;
  useEffect(() => {
    if (hasSessionShellJobs) return;
    const jobsPage = sidePanelPages.find((page) => page.type === "jobs");
    if (jobsPage) closeSidePanelPage(jobsPage.id);
  }, [closeSidePanelPage, hasSessionShellJobs, sidePanelPages]);
  const [showPluginMarketplace, setShowPluginMarketplace] = useState(
    openMarketplace ?? false,
  );
  const [artifactCount, setArtifactCount] = useState(0);
  const prevArtifactCountRef = useRef(0);
  const [turnOutline, setTurnOutline] = useState<AgentHostTurnOutlineEntry[]>([]);
  const [turnOutlineLoading, setTurnOutlineLoading] = useState(false);
  const [turnOutlineLoadingMore, setTurnOutlineLoadingMore] = useState(false);
  const [turnOutlineAnchor, setTurnOutlineAnchor] = useState<number | null>(null);
  const [turnOutlineHasMore, setTurnOutlineHasMore] = useState(false);
  const [turnOutlineError, setTurnOutlineError] = useState<string | null>(null);
  const [turnNavigationLoading, setTurnNavigationLoading] = useState<number | null>(null);
  const [activeOutlineTurn, setActiveOutlineTurn] = useState<number | null>(null);
  const [turnPreview, setTurnPreview] = useState<{
    entry: TurnNavigationItem;
    left: number;
    centerY: number;
  } | null>(null);
  const turnPreviewRef = useRef<HTMLDivElement | null>(null);
  const turnOutlineSignature = useMemo(
    () => turnOutline.map((entry) => [entry.seq, entry.turn, entry.prompt, entry.response].join(":")).join("|"),
    [turnOutline],
  );
  const turnRailItems = useMemo(
    () => buildTurnNavigationItems(messages, turnOutline),
    [messages.length, messages[messages.length - 1], turnOutline, turnOutlineSignature],
  );
  const turnRailListRef = useRef<HTMLDivElement | null>(null);
  const turnRailPointerInsideRef = useRef(false);
  const turnPreviewEntry = turnPreview
    ? turnRailItems.find((entry) => turnPreview.entry.messageIndex !== undefined
      ? entry.messageIndex === turnPreview.entry.messageIndex
      : entry.turn === turnPreview.entry.turn) ?? turnPreview.entry
    : null;
  const [marketplaceFilter, setMarketplaceFilter] = useState<{
    kind: PluginKind;
    category: string;
  }>({ kind: "skill", category: "全部" });
  // Marketplace 二级数据源（local/skillhub/suites/connectors/my）。由本层
  // main-chat-toolbar 顶部的「我的技能 / SkillHub 实时 / 套件…」tabs 控制，
  // 受控传给 <PluginMarketplace>，与 Marketplace 内部 useEffect 联动互斥以避免
  // 双 state 不同步。一级 kind 切换会强制 Marketplace 重挂（key 含 kind），
  // 同 kind 内用户对 source tabs 的选择持久保留，跨 kind 时自动落到合理默认。
  const [marketplaceSource, setMarketplaceSource] = useState<MarketplaceSource>(
    () =>
      marketplaceFilter.kind === "skill"
        ? "skillhub"
        : marketplaceFilter.kind === "connector"
          ? "connectors"
          : marketplaceFilter.kind === "expert"
            ? "my"
            : "local",
  );
  // 新增 MCP 连接器（自定义本地 MCP 服务器）的弹窗与表单状态
  const [creatingMcp, setCreatingMcp] = useState(false);
  const [creatingExpert, setCreatingExpert] = useState(false);
  const [editingExpert, setEditingExpert] = useState<PluginManifest | null>(null);
  const [copyingExpert, setCopyingExpert] = useState<PluginManifest | null>(null);
  const [newMcp, setNewMcp] = useState({
    name: "",
    desc: "",
    json: "",
    mode: "stdio" as "stdio" | "http",
  });
  const [mcpJsonError, setMcpJsonError] = useState<string | null>(null);
  // 新增 MCP 弹窗的连接模式分段切换：把 JSON 草稿换成对应空骨架，
  // 与卡片内配置面板保持一致的视觉与交互。
  const switchNewMcpMode = (mode: "stdio" | "http") => {
    setNewMcp((value) => {
      if (value.mode === mode) return value;
      const skeleton =
        mode === "http"
          ? { url: "", headers: {} }
          : { command: "", args: [], env: {} };
      return { ...value, mode, json: JSON.stringify(skeleton, null, 2) };
    });
    setMcpJsonError(null);
  };
  // 强制 <PluginMarketplace> 重挂以刷新连接器列表（新建后立即可见）
  const [marketplaceNonce, setMarketplaceNonce] = useState(0);
  const [initialExpertSection, setInitialExpertSection] = useState<"experts" | "teams" | "mine">("experts");
  const [initialMyExpertSection, setInitialMyExpertSection] = useState<"experts" | "teams">("experts");

  useEffect(() => {
    const onDraftSaved = (event: Event) => {
      const kind = (event as CustomEvent<{ kind?: "expert" | "team" }>).detail?.kind;
      if (kind !== "expert" && kind !== "team") return;
      setMarketplaceFilter({ kind: "expert", category: "全部" });
      setMarketplaceSource("my");
      setInitialExpertSection("mine");
      setInitialMyExpertSection(kind === "team" ? "teams" : "experts");
      setMarketplaceNonce((current) => current + 1);
      setShowPluginMarketplace(true);
      onMarketplaceChange?.(true);
    };
    window.addEventListener(EXPERT_DRAFT_SAVED_EVENT, onDraftSaved);
    return () => window.removeEventListener(EXPERT_DRAFT_SAVED_EVENT, onDraftSaved);
  }, [onMarketplaceChange]);

  useEffect(() => {
    if (openMarketplace !== undefined) {
      setShowPluginMarketplace(openMarketplace);
    }
  }, [openMarketplace]);

  // 产物数量角标 + 新产物产出时自动切换到产物 tab（让效果即时可见）。
  // 初始加载只同步数量与默认 tab，不主动切换；仅运行时「事件触发且数量增加」才切到产物 tab，
  // 避免打开应用时历史产物把视图抢走。
  useEffect(() => {
    if (!activeChatId) return;
    const onArtifactsChanged = () => {
      const count = artifactsForSession(
        activeProject?.id ?? null,
        activeChatId,
      ).length;
      setArtifactCount(count);
      if (count > prevArtifactCountRef.current && count > 0) {
        openSidePanelPage("artifacts");
      }
      prevArtifactCountRef.current = count;
    };
    prevArtifactCountRef.current = artifactsForSession(
      activeProject?.id ?? null,
      activeChatId,
    ).length;
    setArtifactCount(prevArtifactCountRef.current);
    window.addEventListener(ARTIFACTS_CHANGED_EVENT, onArtifactsChanged);
    return () =>
      window.removeEventListener(ARTIFACTS_CHANGED_EVENT, onArtifactsChanged);
  }, [activeProject, activeChatId, openSidePanelPage]);

  useEffect(() => {
    if (!activeChatId) return;
    let cancelled = false;
    let requestId = 0;
    let knownJobIds = new Set<string>();
    const refreshJobs = async (autoOpen: boolean) => {
      const currentRequest = ++requestId;
      try {
        const jobs = await invoke<ShellJobSummary[]>("shell_job_list", {
          sessionId: activeChatId,
        });
        if (cancelled || currentRequest !== requestId) return;
        const hasNewJobs = jobs.some((job) => !knownJobIds.has(job.jobId));
        knownJobIds = new Set(jobs.map((job) => job.jobId));
        setShellJobsSession({ sessionId: activeChatId, jobIds: [...knownJobIds] });
        if (autoOpen && hasNewJobs) {
          setTopicPanelManualVisible(true);
          openSidePanelPage("jobs");
        } else if (jobs.length === 0) {
          if (sidePanelTab === "jobs") closeSidePanelPage(activeSidePanelPageId);
        }
      } catch {
        return;
      }
    };
    const onShellJobsChanged = (event: Event) => {
      const sessionId = (event as CustomEvent<{ sessionId?: string }>).detail?.sessionId;
      if (sessionId && sessionId !== activeChatId) return;
      void refreshJobs(true);
    };
    void refreshJobs(false);
    window.addEventListener(SHELL_JOBS_CHANGED_EVENT, onShellJobsChanged);
    return () => {
      cancelled = true;
      window.removeEventListener(SHELL_JOBS_CHANGED_EVENT, onShellJobsChanged);
    };
  }, [activeChatId, activeSidePanelPageId, closeSidePanelPage, openSidePanelPage, sidePanelTab]);

  const resetTurnOutline = useCallback(() => {
    setTurnOutline([]);
    setTurnOutlineAnchor(null);
    setTurnOutlineHasMore(false);
    setTurnOutlineError(null);
    setTurnOutlineLoading(false);
    setTurnOutlineLoadingMore(false);
  }, []);

  const turnOutlineRequestRef = useRef<{
    sessionId: string;
  } | null>(null);
  const loadTurnOutlinePage = useCallback(async (options: { more?: boolean } = {}) => {
    if (!activeChatId) return;
    if (turnOutlineRequestRef.current?.sessionId === activeChatId) return;
    if (options.more) {
      if (turnOutlineLoadingMore || !turnOutlineHasMore || turnOutlineAnchor === null) return;
      setTurnOutlineLoadingMore(true);
    } else {
      setTurnOutlineLoading(true);
      setTurnOutlineError(null);
    }
    const request = { sessionId: activeChatId };
    turnOutlineRequestRef.current = request;
    try {
      const page = await readAgentHostTurnOutlineWindow(activeChatId, {
        ...(options.more && turnOutlineAnchor !== null ? { afterTurnSeq: turnOutlineAnchor } : {}),
      });
      if (turnOutlineRequestRef.current !== request) return;
      setTurnOutlineError(null);
      setTurnOutlineAnchor(page.lastTurnSeq);
      setTurnOutlineHasMore(page.hasMore);
      setTurnOutline((current) => {
        if (!options.more) return page.turns;
        const merged = new Map(current.map((entry) => [entry.turn, entry]));
        for (const entry of page.turns) merged.set(entry.turn, entry);
        return [...merged.values()].sort((left, right) => left.turn - right.turn);
      });
    } catch (error: unknown) {
      if (turnOutlineRequestRef.current !== request) return;
      setTurnOutlineError(error instanceof Error ? error.message : String(error));
      setTurnOutlineHasMore(false);
    } finally {
      if (turnOutlineRequestRef.current === request) {
        turnOutlineRequestRef.current = null;
        setTurnOutlineLoading(false);
        setTurnOutlineLoadingMore(false);
      }
    }
  }, [activeChatId, turnOutlineAnchor, turnOutlineHasMore, turnOutlineLoadingMore]);

  useEffect(() => {
    resetTurnOutline();
    if (!activeChatId) return;
    void loadTurnOutlinePage();
    return () => { turnOutlineRequestRef.current = null; };
    // loadTurnOutlinePage changes whenever pagination state changes; keep the
    // initial page load tied to the session so async state updates cannot
    // immediately re-run it and overwrite a newly loaded window.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeChatId, resetTurnOutline]);

  const focusMessage = useCallback((messageIndex: number) => {
    const target = document.querySelector(`[data-message-index="${messageIndex}"]`);
    if (!(target instanceof HTMLElement)) return;
    target.scrollIntoView({ behavior: "smooth", block: "center" });
    target.classList.add("chat-message--pulse-highlight");
    window.setTimeout(() => target.classList.remove("chat-message--pulse-highlight"), 1600);
  }, []);

  const showTurnPreview = useCallback((entry: TurnNavigationItem, anchor: HTMLElement) => {
    const bounds = anchor.getBoundingClientRect();
    setTurnPreview({ entry, left: bounds.right + 12, centerY: bounds.top + bounds.height / 2 });
  }, []);

  useLayoutEffect(() => {
    const preview = turnPreviewRef.current;
    if (!turnPreview || !preview) return;
    const bounds = preview.getBoundingClientRect();
    preview.style.left = `${Math.max(12, Math.min(turnPreview.left, window.innerWidth - bounds.width - 12))}px`;
    preview.style.top = `${Math.max(12, Math.min(turnPreview.centerY - bounds.height / 2, window.innerHeight - bounds.height - 12))}px`;
  }, [turnPreview, turnPreviewEntry?.response]);

  useEffect(() => {
    setTurnPreview(null);
  }, [activeChatId, showPluginMarketplace]);

  useEffect(() => {
    if (!turnPreview) return;
    const closePreview = () => setTurnPreview(null);
    window.addEventListener("resize", closePreview);
    window.addEventListener("scroll", closePreview, true);
    return () => {
      window.removeEventListener("resize", closePreview);
      window.removeEventListener("scroll", closePreview, true);
    };
  }, [turnPreview]);

  useEffect(() => {
    const scrollElement = messagesScrollRef.current;
    if (!scrollElement) return;

    const updateActiveTurn = () => {
      const scrollTop = scrollElement.getBoundingClientRect().top + 96;
      const loaded = turnRailItems.flatMap((entry) => {
        if (entry.messageIndex === undefined) return [];
        const element = scrollElement.querySelector<HTMLElement>(`[data-message-index="${entry.messageIndex}"]`);
        return element ? [{ entry, element }] : [];
      });
      const current = loaded.slice().reverse().find(({ element }) => element.getBoundingClientRect().top <= scrollTop)
        ?? loaded[0];
      if (current) setActiveOutlineTurn(current.entry.turn);
    };

    updateActiveTurn();
    scrollElement.addEventListener("scroll", updateActiveTurn, { passive: true });
    const resizeObserver = new ResizeObserver(() => {
      updateActiveTurn();
    });
    resizeObserver.observe(scrollElement);
    return () => {
      scrollElement.removeEventListener("scroll", updateActiveTurn);
      resizeObserver.disconnect();
    };
  }, [turnRailItems, messagesScrollRef]);

  const revealActiveTurn = useCallback(() => {
    const list = turnRailListRef.current;
    if (!list || turnRailPointerInsideRef.current || activeOutlineTurn === null) return;
    const marker = list.querySelector<HTMLElement>(`[data-turn="${activeOutlineTurn}"]`);
    if (!marker) return;
    const top = marker.offsetTop;
    const bottom = top + marker.offsetHeight;
    if (top < list.scrollTop || bottom > list.scrollTop + list.clientHeight) {
      list.scrollTop = Math.max(0, top + marker.offsetHeight / 2 - list.clientHeight / 2);
    }
  }, [activeOutlineTurn]);

  useLayoutEffect(() => {
    revealActiveTurn();
    const list = turnRailListRef.current;
    if (!list) return;
    const observer = new ResizeObserver(revealActiveTurn);
    observer.observe(list);
    return () => observer.disconnect();
  }, [revealActiveTurn, turnRailItems.length]);

  useLayoutEffect(() => {
    if (!workspaceElement) return;
    const update = () => {
      workspaceElement.style.setProperty("--chat-workspace-height", `${workspaceElement.clientHeight}px`);
      turnRailPointerInsideRef.current = false;
      setTurnPreview(null);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(workspaceElement);
    return () => observer.disconnect();
  }, [workspaceElement]);

  const navigateToTurn = useCallback(async (entry: TurnNavigationItem) => {
    if (entry.messageIndex !== undefined) {
      focusMessage(entry.messageIndex);
      return;
    }
    const loadedIndex = messages.findIndex((message) =>
      message.agentHost?.sessionId && message.agentHost.turn === entry.turn,
    );
    if (loadedIndex >= 0) {
      focusMessage(loadedIndex);
      return;
    }
    if (!activeChatId || turnNavigationLoading !== null) return;
    setTurnNavigationLoading(entry.turn);
    try {
      const prefix = await readAgentHostTurnPrefix(activeChatId, entry.turn);
      if (prefix.length === 0) return;
      const laterReplyIndex = messages.findIndex((message) =>
        message.agentHost?.sessionId && message.agentHost.turn > entry.turn,
      );
      const suffix = laterReplyIndex < 0
        ? []
        : messages.slice(Math.max(0, laterReplyIndex - 1));
      onReplaceSessionMessages([...prefix, ...suffix]);
      requestAnimationFrame(() => focusMessage(prefix.length - 1));
    } catch (error: unknown) {
      setTurnOutlineError(error instanceof Error ? error.message : String(error));
    } finally {
      setTurnNavigationLoading(null);
    }
  }, [
    activeChatId,
    focusMessage,
    messages,
    onReplaceSessionMessages,
    turnNavigationLoading,
  ]);

  const forkFromTurn = useCallback(async (entry: AgentHostTurnOutlineEntry) => {
    const messageIndex = messages.findIndex((message) =>
      message.agentHost?.sessionId && message.agentHost.turn === entry.turn,
    );
    const prefix = messageIndex >= 0 ? messages.slice(0, messageIndex + 1) : [];
    await onForkFromOutline(activeChatId ?? "", entry.turn, prefix);
  }, [activeChatId, messages, onForkFromOutline]);

  const handleForkFromMessage = useCallback((messageIndex: number, turn: number) => {
    const entry = turnOutline.find((item) => item.turn === turn);
    if (entry) {
      void forkFromTurn(entry);
      return;
    }
    void onForkFromOutline(activeChatId ?? "", turn, messages.slice(0, messageIndex + 1));
  }, [activeChatId, forkFromTurn, messages, onForkFromOutline, turnOutline]);

  // 点击消息中的产物卡片时：展开右侧边栏并切换到产物 tab，让产物在面板中打开。
  // ArtifactsPanel 自己监听同事件；这里同时保证面板可见。
  useEffect(() => {
    const onOpenArtifact = (event: Event) => {
      const detail = (event as CustomEvent<{ artifactId: string }>).detail;
      if (!detail?.artifactId) return;
      setTopicPanelManualVisible(true);
      openSidePanelPage("artifacts");
    };
    window.addEventListener(OPEN_ARTIFACT_EVENT, onOpenArtifact);
    return () =>
      window.removeEventListener(OPEN_ARTIFACT_EVENT, onOpenArtifact);
  }, [openSidePanelPage]);

  // 点击 /search_files 命中行：解析为绝对路径后直接用系统默认应用打开。
  // 过程资料不属于产物，不再登记到产物面板。
  const handleOpenFileLocation = useCallback(
    (rawPath: string, line: number) => {
      void line;
      const isAbsolute =
        /^[a-zA-Z]:[\\/]/.test(rawPath) ||
        rawPath.startsWith("/") ||
        rawPath.startsWith("\\\\");
      const workspace = resolveSessionWorkspace({
        sessionId: activeChatId,
        session: activeSession,
        sessionProject: projects.find((project) => project.id === activeSession?.projectId) ?? null,
        activeProject,
        defaultWorkspacePath,
      }).replace(/[\\/]+$/, "");
      const absolute = isAbsolute
        ? rawPath
        : workspace
          ? `${workspace}/${rawPath.replace(/^[\\/]+/, "")}`
          : rawPath;
      void openArtifactPath(absolute);
    },
    [
      activeChatId,
      activeProject,
      activeSession,
      defaultWorkspacePath,
      projects,
    ],
  );

  // 点击 /search_sessions / /read_session 稳定锚点：跳回对应消息。
  // 当前会话直接复用「历史提问」的 pulse 高亮定位；跨会话先切换会话，等消息渲染后再重试定位
  // （selectChatSession 是同步 state 更新，DOM 渲染要等下一帧）。title 锚点只跳会话顶部。
  const handleJumpToMessageAnchor = useCallback(
    (anchor: string) => {
      const [anchorSessionId, anchorKind, rawMessageIndex] = anchor.split(":");
      if (!anchorSessionId) return;
      const messageIndex =
        anchorKind === "message" && rawMessageIndex != null ? Number(rawMessageIndex) : null;
      const reveal = (): boolean => {
        if (messageIndex == null || !Number.isFinite(messageIndex)) return false;
        const scroll = messagesScrollRef.current;
        if (scroll?.dataset.sessionId !== anchorSessionId) return false;
        const target = scroll.querySelector(`[data-message-index="${messageIndex}"]`);
        if (!(target instanceof HTMLElement)) return false;
        target.scrollIntoView({ behavior: "smooth", block: "center" });
        target.classList.add("chat-message--pulse-highlight");
        window.setTimeout(() => {
          target.classList.remove("chat-message--pulse-highlight");
        }, 1600);
        return true;
      };

      if (anchorSessionId !== activeChatId) onSelectChat(anchorSessionId);
      // title 锚点只负责切到对应会话（顶部由选中会话的默认滚动承担），不做消息定位
      if (messageIndex == null || !Number.isFinite(messageIndex)) return;
      if (reveal()) return;
      let attempts = 0;
      const timer = window.setInterval(() => {
        attempts += 1;
        if (reveal() || attempts >= 10) window.clearInterval(timer);
      }, 60);
    },
    [activeChatId, messagesScrollRef, onSelectChat],
  );

  const handleReferenceMessage = useCallback((messageIndex: number) => {
    const reference = makeMessageReference({
      sessionId: activeChatId ?? "",
      sessionTitle: activeSession?.title ?? "",
      message: messages[messageIndex],
      messageIndex,
    });
    if (!reference) {
      setProjectNotice({ tone: "error", message: "该消息不能被引用" });
      return;
    }
    const anchor = getMessageReferenceAnchor(reference);
    setSessionMessageReferences((current) => current.some((item) => getMessageReferenceAnchor(item) === anchor)
      ? current.filter((item) => getMessageReferenceAnchor(item) !== anchor)
      : [...current, reference]);
  }, [activeChatId, activeSession?.title, messages]);

  const handleRemoveSessionMessageReference = useCallback((anchor: string) => {
    setSessionMessageReferences((current) => current.filter((item) => getMessageReferenceAnchor(item) !== anchor));
  }, []);

  // 「变更」面板当前展示的条目：由消息内「查看所有变更」按钮把该条消息的工具步骤汇总传上来（非 git，任务级文件改动清单）。
  const [changesEntries, setChangesEntries] = useState<ChangeEntry[]>([]);

  // 点击消息中的文件附件：直接用系统默认应用打开；附件是输入资料，不是产物。
  const handleOpenAttachment = useCallback(
    (path: string) => {
      void openArtifactPath(path);
    },
    [],
  );

  const handleOpenChangesPanel = useCallback((entries: ChangeEntry[]) => {
    setChangesEntries(entries);
    setTopicPanelManualVisible(true);
    openSidePanelPage("changes");
  }, [openSidePanelPage]);

  // 一级 kind 切换时把 source 重置到该 kind 的默认视图（与 Marketplace 内部
  // 受控分支的「不再自动同步 kind→source」配对，保证切回 skill 仍先看到 SkillHub）。
  useEffect(() => {
    setMarketplaceSource(
      marketplaceFilter.kind === "skill"
        ? "skillhub"
        : marketplaceFilter.kind === "connector"
          ? "connectors"
          : marketplaceFilter.kind === "expert"
            ? "my"
            : "local",
    );
  }, [marketplaceFilter.kind]);

  const closeMarketplace = useCallback(() => {
    setShowPluginMarketplace(false);
    setInitialExpertSection("experts");
    setInitialMyExpertSection("experts");
    onMarketplaceChange?.(false);
  }, [onMarketplaceChange]);

  /** 「创建专家」：打开表单对话框直接创建（注册为本地插件，无需经过对话）。 */
  const handleCreateExpert = useCallback(() => {
    setEditingExpert(null);
    setCopyingExpert(null);
    setCreatingExpert(true);
  }, []);

  /** 「编辑专家」：打开表单对话框预填已有档案，保存走 updateManifest。 */
  const handleEditExpert = useCallback((manifest: PluginManifest) => {
    setEditingExpert(expertDraftRegistry.getExpert(manifest.id)?.manifest ?? manifest);
    setCopyingExpert(null);
    setCreatingExpert(true);
  }, []);

  const handleCopyExpert = useCallback((manifest: PluginManifest) => {
    setEditingExpert(null);
    setCopyingExpert(manifest);
    setCreatingExpert(true);
  }, []);

  /** 新增自定义 MCP 连接器：写入注册表 → 配置启动信息 → 信任并拉起。 */
  const createMcpConnector = useCallback(async () => {
    const name = newMcp.name.trim();
    const parsed = parseMcpJson(newMcp.json);
    if (!name || !newMcp.json.trim() || "error" in parsed) return;
    const slug = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
    // id 必须唯一：install() 按 id 覆盖，而 slug 会把中文名整体抹成 "user"
    // （两个中文名连接器 slug 完全相同），时间戳又只到毫秒 —— 撞上就静默覆盖。
    const base = `mcp-${slug || "user"}-${Date.now().toString(36)}`;
    let id = base;
    for (let n = 2; pluginRegistry.getManifest(id); n += 1) {
      id = `${base}-${n}`;
    }
    const manifest: PluginManifest = {
      id,
      name,
      description: newMcp.desc.trim() || `MCP 连接器：${name}`,
      version: "1.0.0",
      author: "用户",
      kind: "connector",
      category: "MCP",
      icon: "Cable",
      configFields: [],
    };
    pluginRegistry.install(manifest, { type: "local", path: "user" });
    if (parsed.type === "http") {
      pluginRegistry.setConnectorConfig(id, {
        url: parsed.url,
        headers: parsed.headers,
        rawJson: newMcp.json,
      });
    } else {
      pluginRegistry.setConnectorConfig(id, {
        command: parsed.command,
        args: parsed.args,
        env: parsed.env,
        rawJson: newMcp.json,
      });
    }
    const saved = pluginRegistry.getManifest(id);
    if (saved) {
      setConnectorTrusted(saved, true);
      try {
        await ensureMcpConnector(saved);
      } catch {
        // 启动失败不阻断创建，用户可在卡片上重试连接
      }
    }
    setCreatingMcp(false);
    setNewMcp({ name: "", desc: "", json: "", mode: "stdio" });
    setMcpJsonError(null);
    setMarketplaceSource("local");
    setMarketplaceNonce((current) => current + 1);
  }, [newMcp, setMarketplaceSource]);
  const [projectSearchQuery, setProjectSearchQuery] = useState("");
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [taskSectionCollapsed, setTaskSectionCollapsed] = useState(false);
  const [spaceSectionCollapsed, setSpaceSectionCollapsed] = useState(false);
  const [expandedSpaces, setExpandedSpaces] = useState<Set<string>>(new Set());
  const [createProjectDialogOpen, setCreateProjectDialogOpen] = useState(false);
  // 从专家预设目录「用它新建项目」带过来的 id。非空即表示这次新建项目不是
  // 用户手点侧栏按钮进来的，打开对话框时要把该预设的指令套上。
  // 关闭对话框必须清空 —— 否则下次普通「新建项目」会莫名带上上次的预设。
  const [pendingAgentPresetId, setPendingAgentPresetId] = useState<string | null>(null);
  const [projectGroupManagerOpen, setProjectGroupManagerOpen] = useState(false);
  const [projectGroupCreateMode, setProjectGroupCreateMode] = useState(false);
  const [projectGroupDraft, setProjectGroupDraft] = useState("");
  const [topicPanelWidth, setTopicPanelWidth] = useState(() =>
    readStoredPanelWidth(
      MAIN_LAYOUT_TOPIC_WIDTH_STORAGE_KEY,
      DEFAULT_TOPIC_PANEL_WIDTH,
      MIN_TOPIC_PANEL_WIDTH,
      MAX_TOPIC_PANEL_WIDTH,
    ),
  );
  const [projectGroups, setProjectGroups] = useState<string[]>(() => {
    const saved = readProjectGroupsStorageValue();
    if (!saved) return [];
    try {
      const parsed = JSON.parse(saved);
      return Array.isArray(parsed)
        ? parsed
            .filter(
              (item): item is string =>
                typeof item === "string" && item.trim().length > 0,
            )
            .map((item) => item.trim())
        : [];
    } catch {
      return [];
    }
  });
  const [editingProjectGroupName, setEditingProjectGroupName] = useState<
    string | null
  >(null);
  const [editingProjectGroupDraft, setEditingProjectGroupDraft] = useState("");
  const [projectNotice, setProjectNotice] = useState<ProjectNoticeState>(null);
  const [openProjectCardMenuId, setOpenProjectCardMenuId] = useState<
    string | null
  >(null);
  const [editingProjectId, setEditingProjectId] = useState<string | null>(null);
  const [editingProjectTitle, setEditingProjectTitle] = useState("");
  const [projectSettingsId, setProjectSettingsId] = useState<string | null>(null);
  const projectMenuRef = useRef<HTMLDivElement | null>(null);
  const projectCardMenuRefs = useRef<Record<string, HTMLSpanElement | null>>(
    {},
  );
  const layoutDragRef = useRef<{
    startX: number;
    startWidth: number;
  } | null>(null);

  const [presetStarterSignal, setPresetStarterSignal] = useState(0);
  const [presetKnowledgeCollectionId, setPresetKnowledgeCollectionId] = useState<string | null>(null);
  const [presetExpertTeamId, setPresetExpertTeamId] = useState<string | null>(null);
  const [sessionMessageReferences, setSessionMessageReferences] = useState<SessionMessageReference[]>([]);
  const [isEmptyGuideCompact, setIsEmptyGuideCompact] = useState(
    () => readSqliteBackedValue(EMPTY_CHAT_GUIDE_COMPACT_STORAGE_KEY) === "1",
  );
  const updateEmptyGuideCompact = useCallback((nextCompact: boolean) => {
    setIsEmptyGuideCompact(nextCompact);
    saveSqliteBackedValue(
      EMPTY_CHAT_GUIDE_COMPACT_STORAGE_KEY,
      nextCompact ? "1" : "0",
    );
  }, []);
  const currentTopicTitle =
    activeSession?.title ||
    (activeProject?.kind === "basic" ? "Omni" : activeProject?.title) ||
    "Omni";
  const latestSessionTask = getLatestTaskForSession(taskHistory, activeChatId);
  const isCurrentSessionInterrupted = latestSessionTask?.status === "aborted" && !loadingSessionIds.includes(activeChatId ?? "");
  const defaultTopicPanelVisible = !isTopicPanelAutoCollapsed;
  const isTopicPanelVisible =
    topicPanelManualVisible ?? defaultTopicPanelVisible;
  const defaultProjectPanelVisible = !isProjectPanelAutoCollapsed;
  const isProjectPanelVisible =
    projectPanelManualVisible ?? defaultProjectPanelVisible;
  const customProjects = projects.filter(isUserCreatedSpace);
  const projectGroupNames = useMemo(
    () =>
      Array.from(
        new Set([
          ...projectGroups,
          ...customProjects
            .map((project) => project.groupName?.trim())
            .filter((groupName): groupName is string => Boolean(groupName)),
        ]),
      ).sort((a, b) => a.localeCompare(b, "zh-CN")),
    [projectGroups, customProjects],
  );
  const handleLayoutDragPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      layoutDragRef.current = {
        startX: event.clientX,
        startWidth: topicPanelWidth,
      };
    },
    [topicPanelWidth],
  );

  useEffect(() => {
    const handlePointerMove = (event: PointerEvent) => {
      const state = layoutDragRef.current;
      if (!state) return;
      const delta = event.clientX - state.startX;
      // 不人为限制宽度：最宽可拖到「窗口宽 - 聊天区保底」，仅防止把聊天区完全盖住。
      const effectiveMax = Math.max(
        MIN_TOPIC_PANEL_WIDTH,
        window.innerWidth - MIN_MAIN_CHAT_AREA_WIDTH,
      );
      setTopicPanelWidth(
        clampPanelWidth(
          state.startWidth - delta,
          MIN_TOPIC_PANEL_WIDTH,
          effectiveMax,
        ),
      );
    };

    const handlePointerUp = () => {
      const state = layoutDragRef.current;
      if (!state) return;
      layoutDragRef.current = null;
      saveSqliteBackedValue(
        MAIN_LAYOUT_TOPIC_WIDTH_STORAGE_KEY,
        String(topicPanelWidth),
      );
    };

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerUp);
    return () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerUp);
    };
  }, [topicPanelWidth]);

  const allowedComposerToolIds = useMemo(
    () => [
      ...ALWAYS_ALLOWED_LOCAL_TOOL_IDS,
      ...(activeProject?.allowedToolIds ?? []),
    ],
    [activeProject?.allowedToolIds],
  );
  // 斜杠补全的技能列表 = 项目白名单 + 用户自行安装且启用的技能
  // （与 taskExecutor 的调用许可、普通对话的技能注入保持同一口径：
  //  安装即授权，全局开关是唯一入口；项目白名单只策展内置技能）。
  // 注册表版本号作为失效信号：安装/卸载/开关技能可能发生在本组件之外
  // （扩展中心、SkillHub 面板、对话里模型调用 /install_skill），不订阅的话
  // 斜杠列表会停留在旧快照上（装完却补全不出来）。
  const pluginVersion = useSyncExternalStore(
    (onStoreChange) => pluginRegistry.subscribe(onStoreChange),
    () => pluginRegistry.getVersion(),
  );
  const allowedComposerSkillIds = useMemo(
    () => assembleSkillCatalog().userEntries.map((entry) => entry.id),
    // pluginVersion 不参与计算，只作为「注册表已变更」的失效信号
    [pluginVersion],
  );
  const contextUsageSnapshot = useMemo<ContextUsageSnapshot>(() => {
    const modelConfig = modelRegistry.getModelConfig(executionModel);
    const contextWindow = resolveContextWindow(modelConfig);
    const toolItems: ContextUsageItem[] = buildChatTools(activeProject).map((t: ChatToolParam) => ({
      name: t.name,
      description: t.description,
      schema: t.parameters,
    }));
    const mcpItems: ContextUsageItem[] = listActiveMcpTools().map((t) => ({
      name: t.name,
      description: t.description,
      schema: t.parameters,
    }));
    const skillsPrompt = assembleSkillCatalog({ project: activeProject }).modelEntries
      .map((skill) => `- ${skill.id}: ${skill.description}`)
      .join("\n");
    const loadedSkillsPrompt = [...messages]
      .reverse()
      .find((message) => message.skillUsage?.length)?.skillUsage
      ?.filter((record) => record.state === "loaded-by-model" || record.state === "explicit-user-invoked")
      .map((record) => `loaded:${record.skillId}@${record.contentHash}`)
      .join("\n") ?? "";
    return {
      modelId: executionModel,
      contextWindow,
      systemPrompt: activeProject?.systemPrompt ?? "",
      tools: toolItems,
      mcpTools: mcpItems,
      skillsPrompt,
      loadedSkillsPrompt,
      messages,
      inputText: inputDraft,
      inputImages: inputDraftImages,
    };
  }, [executionModel, activeProject, messages, inputDraft, inputDraftImages, allowedComposerSkillIds]);
  const showContextRecallBanner =
    messages.length === 0 &&
    (relatedContext.memories.length > 0 || relatedContext.summaries.length > 0);
  const [isContextRecallBannerDismissed, setIsContextRecallBannerDismissed] =
    useState(false);
  const hasVisibleContextRecallBanner =
    showContextRecallBanner && !isContextRecallBannerDismissed;
  const useCompactEmptyGuideLayout =
    isEmptyGuideCompact && !hasVisibleContextRecallBanner;
  const composerContextPresetText = useMemo(() => "", []);
  const normalizedProjectSearchQuery = normalizeSearchText(projectSearchQuery);
  const filteredCustomProjects = customProjects.filter((project) => {
    if (!normalizedProjectSearchQuery) return true;
    return normalizeSearchText(
      `${project.title} ${project.description}`,
    ).includes(normalizedProjectSearchQuery);
  });
  const scheduledTaskBySessionId = useMemo(() => {
    const map = new Map<string, ScheduledTaskRecord>();
    for (const task of scheduledTasks) {
      if (task.sessionId) map.set(task.sessionId, task);
    }
    for (const entry of scheduledRunHistory) {
      if (!entry.sessionId) continue;
      const task = scheduledTasks.find((item) => item.id === entry.taskId);
      if (task) map.set(entry.sessionId, task);
    }
    for (const [sessionId, runTask] of Object.entries(scheduledRunSessionTasks)) {
      if (map.has(sessionId)) continue;
      const task = scheduledTasks.find((item) => item.id === runTask.taskId);
      if (task) map.set(sessionId, task);
    }
    return map;
  }, [scheduledRunHistory, scheduledRunSessionTasks, scheduledTasks]);
  const scheduledRunSessionIdSet = useMemo(
    () => new Set([
      ...scheduledRunSessionIds,
      ...scheduledRunHistory.flatMap((entry) => entry.sessionId ? [entry.sessionId] : []),
    ]),
    [scheduledRunHistory, scheduledRunSessionIds],
  );
  const scheduledSessionActivity = useMemo(
    () => buildScheduledSessionActivityMap(scheduledTasks, scheduledRunHistory),
    [scheduledRunHistory, scheduledTasks],
  );
  const getSessionActivityTime = (session: ChatSession) =>
    Math.max(session.updatedAt, scheduledSessionActivity.get(session.id) ?? -Infinity);
  const standaloneSessions = useMemo(
    () =>
      [...chatSessions]
        .filter((session) => session.projectId === DEFAULT_PROJECT_ID && !scheduledRunSessionIdSet.has(session.id))
        .sort(
          (a, b) =>
            Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) ||
            getSessionActivityTime(b) - getSessionActivityTime(a),
        ),
    [chatSessions, scheduledRunSessionIdSet, scheduledSessionActivity],
  );
  const sessionsByProject = useMemo(() => {
    const map = new Map<string, ChatSession[]>();
    for (const session of chatSessions) {
      if (session.projectId === DEFAULT_PROJECT_ID || scheduledRunSessionIdSet.has(session.id)) continue;
      const list = map.get(session.projectId) ?? [];
      list.push(session);
      map.set(session.projectId, list);
    }
    for (const list of map.values()) {
      list.sort(
        (a, b) =>
          Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) ||
          getSessionActivityTime(b) - getSessionActivityTime(a),
      );
    }
    return map;
  }, [chatSessions, scheduledRunSessionIdSet, scheduledSessionActivity]);
  const formatSessionTime = (updatedAt: number): string => {
    const diff = Date.now() - updatedAt;
    const minute = 60 * 1000;
    const hour = 60 * minute;
    const day = 24 * hour;
    if (diff < minute) return "刚刚";
    if (diff < hour) return `${Math.floor(diff / minute)}分钟前`;
    if (diff < day) return `${Math.floor(diff / hour)}小时前`;
    if (diff < 2 * day) return "昨天";
    if (diff < 7 * day) return `${Math.floor(diff / day)}天前`;
    const date = new Date(updatedAt);
    return `${date.getMonth() + 1}/${date.getDate()}`;
  };
  const [knowledgeCollections, setKnowledgeCollections] = useState<
    KnowledgeCollection[]
  >([]);
  // 可 @ 的专家（内置 + 已安装）；每次渲染即时读取注册表，安装/卸载后自然刷新
  const pluginRegistryVersion = useSyncExternalStore(
    (onStoreChange) => pluginRegistry.subscribe(onStoreChange),
    () => pluginRegistry.getVersion(),
  );
  const expertOptions = useMemo(
    () => pluginRegistry.listExperts(),
    [pluginRegistryVersion],
  );
  const expertTeams = useSyncExternalStore(
    expertTeamRegistry.subscribe.bind(expertTeamRegistry),
    expertTeamRegistry.getSnapshot.bind(expertTeamRegistry),
  );
  // 空态起步卡动态合并：专家(带起手句) > 专家团 > 知识库 > 通用起手句。
  // 每条记录仍保持标题/说明/起手句同源，避免回到跨数组下标 join 的旧 bug 类。
  const recommendedStarters = useMemo(() => {
    const expertStarters: EmptyChatStarter[] = expertOptions
      .filter((manifest) => Boolean(manifest.starterPrompt?.trim()))
      .slice(0, 2)
      .map((manifest) => ({
        title: manifest.name,
        description: manifest.description,
        prompt: manifest.starterPrompt!.trim(),
        kind: "expert" as const,
      }));
    const teamStarters: EmptyChatStarter[] = expertTeams.slice(0, 1).map((team) => ({
      title: team.name,
      description: team.description || "按工作流协作完成一件事",
      prompt: team.leadInstruction?.trim() || `使用「${team.name}」专家团处理这件事`,
      kind: "team" as const,
      expertTeamId: team.id,
    }));
    const knowledgeStarters: EmptyChatStarter[] = knowledgeCollections.slice(0, 1).map((collection) => ({
      title: collection.name,
      description: collection.description || "基于当前知识库检索后回答",
      prompt: `基于「${collection.name}」知识库回答我的问题：`,
      kind: "knowledge" as const,
      knowledgeCollectionId: collection.id,
    }));
    const genericStarters = emptyChatStarters
      .filter((starter) => starter.kind === "generic")
      .slice(0, 4);
    return [
      ...expertStarters,
      ...teamStarters,
      ...knowledgeStarters,
      ...genericStarters,
    ].slice(0, 4);
  }, [emptyChatStarters, expertOptions, expertTeams, knowledgeCollections]);
  const [isMessagesAtBottom, setIsMessagesAtBottom] = useState(true);
  const isMessagesAtBottomRef = useRef(true);
  /** 程序滚动宽限窗口的时间戳：窗口内的 scroll 事件不视为「用户滚走」。 */
  const programmaticScrollUntilRef = useRef(0);
  const lastAutoScrolledSessionRef = useRef<string | null>(null);
  const selectedExecutionModel =
    availableModels.find((model) => model.id === executionModel) ?? null;
  const showProjectNotice = useCallback(
    (message: string, tone: "success" | "error" = "success") => {
      setProjectNotice({ tone, message });
    },
    [],
  );
  const handleCreateProject = useCallback(() => {
    setPendingAgentPresetId(null);
    setCreateProjectDialogOpen(true);
  }, []);

  /**
   * 扩展中心「用它新建项目」：把预设带进新建项目对话框。
   *
   * 顺带关掉扩展中心（它是主舞台里的一个视图，不是弹窗）—— 项目创建完就该看到
   * 新项目的主界面，而不是还停在预设列表上。
   */
  const handleUseProjectPreset = useCallback(
    (manifest: PluginManifest) => {
      setPendingAgentPresetId(manifest.id);
      closeMarketplace();
      setCreateProjectDialogOpen(true);
    },
    [closeMarketplace],
  );

  const handleCreateProjectFromDialog = useCallback(
    (draft: ProjectDraft) => {
      const created = onCreateCustomProject(draft);
      if (created && created.id) {
        showProjectNotice("项目已创建");
      }
    },
    [onCreateCustomProject, showProjectNotice],
  );
  const handleShareActiveSession = useCallback(async () => {
    if (!activeSession) {
      showProjectNotice("当前没有可分享的会话", "error");
      return;
    }

    try {
      await onShareChat(activeSession);
      showProjectNotice("会话 Markdown 已复制");
    } catch {
      showProjectNotice("复制失败，请检查剪贴板权限", "error");
    }
  }, [activeSession, onShareChat, showProjectNotice]);
  const renderWorkspaceMenuItem = (workspacePath: string) => (
    <div className="chat-history-panel__menu-workspace-item">
      <OpenWorkspaceMenuItem
        workspacePath={workspacePath}
        onError={(message) => showProjectNotice(`无法打开工作目录：${message}`, "error")}
      />
    </div>
  );
  const resolveSessionWorkspacePath = (session: ChatSession) => resolveSessionWorkspace({
    sessionId: session.id,
    session,
    sessionProject: projects.find((project) => project.id === session.projectId),
    defaultWorkspacePath,
  });
  const renderSessionActions = (session: ChatSession) => {
    const task = scheduledTaskBySessionId.get(session.id);
    if (task && onScheduledTaskAction) {
      const running = scheduledRunningTaskIds.includes(task.id);
      return (
        <RowActionsMenu
          label={`更多操作：${session.title || "未命名会话"}`}
          groups={[
            [
              { id: "run", label: running ? "正在运行" : "立即运行", icon: <Play size={16} />, disabled: running || !task.enabled, onSelect: () => onScheduledTaskAction(task.id, "run") },
              { id: "toggle", label: task.enabled ? "暂停" : "启用", icon: task.enabled ? <PauseCircle size={16} /> : <CirclePlay size={16} />, onSelect: () => onScheduledTaskAction(task.id, "toggle") },
            ],
            [
              { id: "edit", label: "编辑", icon: <Pencil size={16} />, onSelect: () => onScheduledTaskAction(task.id, "edit") },
            ],
            [{ id: "history", label: "运行历史", icon: <Clock3 size={16} />, onSelect: () => {
              setTopicPanelManualVisible(true);
              openSidePanelPage("runs");
            } }],
            [{ id: "delete", label: "删除", icon: <Trash2 size={16} />, danger: true, onSelect: () => onScheduledTaskAction(task.id, "delete") }],
          ]}
          footer={renderWorkspaceMenuItem(resolveSessionWorkspacePath(session))}
        />
      );
    }
    return (
    <RowActionsMenu
      label={`更多操作：${session.title || "未命名会话"}`}
      groups={[
        [
          { id: "rename", label: "重命名", icon: <Pencil size={16} />, onSelect: () => onRenameChat(session) },
          { id: "pin", label: session.pinned ? "取消置顶" : "置顶", icon: <Pin size={16} />, onSelect: () => onTogglePinChat(session) },
          { id: "favorite", label: session.favorite ? "取消收藏" : "收藏", icon: <Star size={16} />, onSelect: () => onToggleFavoriteChat(session) },
        ],
        [
          { id: "share", label: "分享会话", icon: <Share2 size={16} />, onSelect: () => {
            void Promise.resolve(onShareChat(session)).then(
              () => showProjectNotice("会话 Markdown 已复制"),
              () => showProjectNotice("复制失败，请检查剪贴板权限", "error"),
            );
          } },
        ],
        [{ id: "delete", label: "删除会话", icon: <Trash2 size={16} />, danger: true, onSelect: () => onDeleteChat(session) }],
      ]}
        footer={renderWorkspaceMenuItem(resolveSessionWorkspacePath(session))}
    />
    );
  };
  const openSessionActionsFromContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    const trigger = event.currentTarget.querySelector<HTMLButtonElement>(
      ".row-actions-menu__trigger",
    );
    if (trigger?.getAttribute("aria-expanded") !== "true") {
      trigger?.click();
    }
  };
  const toggleSpaceExpanded = (projectId: string) => {
    setExpandedSpaces((current) => {
      const next = new Set(current);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  };
  const activeSessionWorkspace = useMemo(
    () => resolveSessionWorkspace({
      sessionId: activeChatId,
      session: activeSession,
      sessionProject: projects.find((project) => project.id === activeSession?.projectId) ?? null,
      activeProject,
      defaultWorkspacePath,
    }),
    [activeChatId, activeProject, activeSession, defaultWorkspacePath, projects],
  );
  const handleCopyMessageWithNotice = useCallback(
    async (message: Message) => {
      try {
        await onCopyMessage(message);
        showProjectNotice("消息已复制");
      } catch {
        showProjectNotice("复制失败，请检查剪贴板权限", "error");
      }
    },
    [onCopyMessage, showProjectNotice],
  );
  const handleSaveAsMarkdown = useCallback(
    async (message: Message) => {
      const content = message.content ?? "";
      if (!content.trim()) {
        showProjectNotice("这条消息没有可保存的内容", "error");
        return;
      }
      try {
        const ws = resolveSessionWorkspace({
          sessionId: activeChatId,
          session: activeSession,
          sessionProject: projects.find((project) => project.id === activeSession?.projectId) ?? null,
          activeProject,
          defaultWorkspacePath,
        });
        const baseDir =
          ws || (await invoke<string>("default_artifact_dir")).trim();
        const dir = ws ? ws : baseDir ? `${baseDir}/Omni` : "";
        if (!dir) {
          showProjectNotice("无法确定保存目录", "error");
          return;
        }
        // 从首行（去 #/标记）取文件名，清洗非法字符
        const firstLine =
          content
            .split(/\r?\n/)
            .map((l) => l.trim())
            .find((l) => l.length > 0) ?? "";
        const rawName =
          firstLine
            .replace(/^#+\s*/, "")
            .replace(/[*_`#]/g, "")
            .trim()
            .slice(0, 60) || "对话导出";
        const name =
          rawName
            .replace(/[\\/:*?"<>|\r\n\t]+/g, " ")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 80) || "对话导出";
        // 避免覆盖已有文件：追加 -1、-2……
        let path = `${dir}/${name}.md`;
        let n = 1;
        while (await invoke<boolean>("path_exists", { path })) {
          path = `${dir}/${name}-${n}.md`;
          n += 1;
        }
        const outcome = await invoke<{ path: string; size: number }>(
          "write_text_file",
          {
            path,
            content,
            overwrite: false,
            workspacePath: ws || null,
          },
        );
        appendArtifact({
          type: "file",
          title: outcome.path.split(/[\\/]/).pop() || "文档.md",
          path: outcome.path,
          size: outcome.size,
          content,
          projectId: activeProject?.id ?? NO_PROJECT_ARTIFACT_KEY,
          sessionId: activeChatId,
        });
        notifyArtifactsChanged();
        showProjectNotice(
          `已存为 Markdown：${outcome.path.split(/[\\/]/).pop()}`,
        );
      } catch (error) {
        showProjectNotice(
          `保存失败：${error instanceof Error ? error.message : String(error)}`,
          "error",
        );
      }
    },
  [
    activeChatId,
    activeProject,
    activeSession,
    defaultWorkspacePath,
    projects,
    showProjectNotice,
  ],
  );
  const layoutClassName = useMemo(() => {
    const classNames = ["main-chat-layout"];
    if (projectPanelManualVisible === true)
      classNames.push("main-chat-layout--project-forced-open");
    if (!isProjectPanelVisible)
      classNames.push("main-chat-layout--project-collapsed");
    if (topicPanelManualVisible === true)
      classNames.push("main-chat-layout--topic-forced-open");
    if (!isTopicPanelVisible || showPluginMarketplace)
      classNames.push("main-chat-layout--topic-collapsed");
    return classNames.join(" ");
  }, [
    projectPanelManualVisible,
    isProjectPanelVisible,
    isTopicPanelVisible,
    topicPanelManualVisible,
    showPluginMarketplace,
  ]);
  const layoutStyle = useMemo<CSSProperties>(
    () =>
      ({
        "--topic-panel-width": `${topicPanelWidth}px`,
      }) as CSSProperties,
    [topicPanelWidth],
  );

  const activeScheduledRun = useMemo(() => {
    if (!activeChatId) return null;
    const runEntry = scheduledRunHistory.find((entry) => entry.sessionId === activeChatId);
    const taskId = runEntry?.taskId
      ?? scheduledRunSessionTasks[activeChatId]?.taskId
      ?? scheduledTasks.find((task) => task.sessionId === activeChatId)?.id
      ?? null;
    const task = taskId ? scheduledTasks.find((item) => item.id === taskId) ?? null : null;
    return { taskId, task, runEntry };
  }, [activeChatId, scheduledRunHistory, scheduledRunSessionTasks, scheduledTasks]);

  useEffect(() => {
    if (!activeChatId || messages.length > 0) return;

    // A scheduled task's root session is only a container. Each actual run has
    // its own session, so opening an empty root should land on the newest run.
    const task = scheduledTasks.find((item) => item.sessionId === activeChatId);
    if (!task) return;

    const latestRunSessionId = scheduledRunHistory
      .filter((entry) => entry.taskId === task.id && entry.sessionId)
      .sort((a, b) => b.occurredAt - a.occurredAt)
      .find((entry) => chatSessions.some((session) => session.id === entry.sessionId))
      ?.sessionId;

    if (latestRunSessionId && latestRunSessionId !== activeChatId) {
      onSelectChat(latestRunSessionId);
    }
  }, [activeChatId, chatSessions, messages.length, onSelectChat, scheduledRunHistory, scheduledTasks]);

  useEffect(() => {
    if (activeScheduledRun?.task) openSidePanelPage("runs");
  }, [activeScheduledRun?.task?.id, activeChatId, openSidePanelPage]);

  useEffect(() => {
    isMessagesAtBottomRef.current = isMessagesAtBottom;
  }, [isMessagesAtBottom]);

  useEffect(() => {
    if (!projectNotice) {
      return;
    }
    const timeoutId = window.setTimeout(() => setProjectNotice(null), 2600);
    return () => window.clearTimeout(timeoutId);
  }, [projectNotice]);

  useEffect(() => {
    if (messages.length === 0 || isEmptyGuideCompact) {
      return;
    }
    updateEmptyGuideCompact(true);
  }, [isEmptyGuideCompact, messages.length, updateEmptyGuideCompact]);

  useEffect(() => {
    let cancelled = false;

    void invoke<{ collections: KnowledgeCollection[] }>(
      "load_knowledge_library_command",
    )
      .then((payload) => {
        if (!cancelled) {
          setKnowledgeCollections(
            Array.isArray(payload.collections) ? payload.collections : [],
          );
        }
      })
      .catch(() => {
        if (!cancelled) {
          setKnowledgeCollections([]);
        }
      });

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!composerElement) return;
    let frameId = 0;
    const updateComposerHeight = () => {
      const nextHeight = Math.max(
        0,
        Math.round(composerElement.getBoundingClientRect().height || 0),
      );
      setComposerHeight((current) =>
        current === nextHeight ? current : nextHeight,
      );

      const scrollElement = messagesScrollRef.current;
      if (scrollElement && isMessagesAtBottomRef.current) {
        programmaticScrollUntilRef.current = Date.now() + 150;
        scrollElement.scrollTop = scrollElement.scrollHeight;
      }
    };
    const scheduleComposerHeightUpdate = () => {
      if (frameId) {
        cancelAnimationFrame(frameId);
      }
      frameId = window.requestAnimationFrame(() => {
        frameId = 0;
        updateComposerHeight();
      });
    };
    scheduleComposerHeightUpdate();
    const observer = new ResizeObserver(scheduleComposerHeightUpdate);
    observer.observe(composerElement);
    return () => {
      if (frameId) {
        cancelAnimationFrame(frameId);
      }
      observer.disconnect();
    };
  }, [composerElement, messagesScrollRef]);

  useLayoutEffect(() => {
    const scrollElement = messagesScrollRef.current;
    if (!scrollElement) {
      return;
    }

    const sessionKey = activeChatId ?? "__empty__";
    if (lastAutoScrolledSessionRef.current !== sessionKey) {
      lastAutoScrolledSessionRef.current = sessionKey;
      programmaticScrollUntilRef.current = Date.now() + 150;
      scrollElement.scrollTop = scrollElement.scrollHeight;
      setIsMessagesAtBottom(true);
      isMessagesAtBottomRef.current = true;
      return;
    }

    if (messages.length > 0 && scrollElement.scrollTop <= 0) {
      programmaticScrollUntilRef.current = Date.now() + 150;
      scrollElement.scrollTop = scrollElement.scrollHeight;
      setIsMessagesAtBottom(true);
      isMessagesAtBottomRef.current = true;
    }
  }, [activeChatId, messages.length, messagesScrollRef]);

  useEffect(() => {
    const scrollElement = messagesScrollRef.current;
    if (!scrollElement) return;

    const distanceToBottom = () =>
      scrollElement.scrollHeight -
      scrollElement.scrollTop -
      scrollElement.clientHeight;

    // 贴底判定：scroll/resize 只能「重新贴底」（含程序滚动落底后的确认）；
    // 只有宽限窗口之外、离底超过阈值的滚动才视为用户主动滚走，解除跟随。
    const updateAtBottom = () => {
      if (distanceToBottom() < 36) {
        setIsMessagesAtBottom(true);
        isMessagesAtBottomRef.current = true;
      } else if (Date.now() > programmaticScrollUntilRef.current) {
        setIsMessagesAtBottom(false);
        isMessagesAtBottomRef.current = false;
      }
    };

    // 只有滚动位置确实离开底部时才显示回底按钮；贴底时的滚轮/触摸/按键
    // 可能不会产生 scroll 事件，不能仅凭输入意图把贴底状态误判成离底。
    const markAwayFromBottom = () => {
      if (distanceToBottom() < 36) return;
      setIsMessagesAtBottom(false);
      isMessagesAtBottomRef.current = false;
    };

    const handleWheel = (event: WheelEvent) => {
      if (event.deltaY < 0) {
        markAwayFromBottom();
      }
    };
    const handleTouchMove = () => {
      markAwayFromBottom();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (["ArrowUp", "PageUp", "Home"].includes(event.key)) {
        markAwayFromBottom();
      }
    };

    updateAtBottom();
    scrollElement.addEventListener("scroll", updateAtBottom, { passive: true });
    const resizeObserver = new ResizeObserver(updateAtBottom);
    resizeObserver.observe(scrollElement);
    // wheel/touch/keydown 捕获用户主动离开底部的意图；内容增长引发的
    // scroll/resize 只会「重新确认贴底」，不会中断流式跟随。
    scrollElement.addEventListener("wheel", handleWheel, { passive: true });
    scrollElement.addEventListener("touchmove", handleTouchMove, { passive: true });
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      scrollElement.removeEventListener("scroll", updateAtBottom);
      resizeObserver.disconnect();
      scrollElement.removeEventListener("wheel", handleWheel);
      scrollElement.removeEventListener("touchmove", handleTouchMove);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [messagesScrollRef]);

  useEffect(() => {
    const scrollElement = messagesScrollRef.current;
    if (!scrollElement || !isStreaming || !isMessagesAtBottom) {
      return;
    }
    // 流式跟随必须瞬时跳底：smooth 动画在高频更新下持续滞后，
    // 且动画中途会被观察者判为「离底过远」而中断跟随。
    programmaticScrollUntilRef.current = Date.now() + 150;
    scrollElement.scrollTop = scrollElement.scrollHeight;
  }, [isMessagesAtBottom, isStreaming, messages, followUpInputs, messagesScrollRef]);

  const scrollMessagesToBottom = useCallback(() => {
    const scrollElement = messagesScrollRef.current;
    if (!scrollElement) return;
    // 平滑滚动动画期间的 scroll 事件不应视为「用户滚走」
    programmaticScrollUntilRef.current = Date.now() + 600;
    scrollElement.scrollTo({
      top: scrollElement.scrollHeight,
      behavior: "smooth",
    });
  }, [messagesScrollRef]);

  useEffect(() => {
    saveSqliteBackedValue(
      PROJECT_GROUPS_STORAGE_KEY,
      JSON.stringify(projectGroups),
    );
  }, [projectGroups]);

  useEffect(() => {
    if (!workspaceElement) return;

    const topicCollapseThreshold = 1080;
    const topicExpandThreshold = 1160;
    const projectCollapseThreshold = 980;
    const projectExpandThreshold = 1040;

    const updateAutoCollapsed = () => {
      const viewportWidth =
        window.innerWidth ||
        document.documentElement.clientWidth ||
        workspaceElement.getBoundingClientRect().width ||
        0;

      setIsTopicPanelAutoCollapsed((current) => {
        const next = current
          ? viewportWidth < topicExpandThreshold
          : viewportWidth < topicCollapseThreshold;
        return next;
      });

      setIsProjectPanelAutoCollapsed((current) => {
        const next = current
          ? viewportWidth < projectExpandThreshold
          : viewportWidth < projectCollapseThreshold;
        return next;
      });
    };

    updateAutoCollapsed();
    let frameId = 0;
    const scheduleUpdate = () => {
      if (frameId) cancelAnimationFrame(frameId);
      frameId = window.requestAnimationFrame(() => {
        frameId = 0;
        updateAutoCollapsed();
      });
    };
    window.addEventListener("resize", scheduleUpdate);
    return () => {
      if (frameId) cancelAnimationFrame(frameId);
      window.removeEventListener("resize", scheduleUpdate);
    };
  }, [workspaceElement]);

  useEffect(() => {
    if (!projectMenuOpen) return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (projectMenuRef.current?.contains(target)) return;
      setProjectMenuOpen(false);
      setProjectGroupDraft("");
    };

    window.addEventListener("pointerdown", handlePointerDown);
    return () => window.removeEventListener("pointerdown", handlePointerDown);
  }, [projectMenuOpen]);

  useEffect(() => {
    if (!openProjectCardMenuId) return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (target instanceof Element && target.closest('[data-omni-nested-menu="true"]')) return;
      const activeMenu = projectCardMenuRefs.current[openProjectCardMenuId];
      if (activeMenu?.contains(target)) return;
      setOpenProjectCardMenuId(null);
    };

    window.addEventListener("pointerdown", handlePointerDown);
    return () => window.removeEventListener("pointerdown", handlePointerDown);
  }, [openProjectCardMenuId]);

  const handleCreateProjectGroup = () => {
    const nextGroupName = projectGroupDraft.trim();
    if (!nextGroupName) {
      return;
    }
    const exists = projectGroupNames.some(
      (groupName) => groupName === nextGroupName,
    );
    if (!exists) {
      setProjectGroups((current) => [...current, nextGroupName]);
    }
    setProjectGroupDraft("");
  };

  const handleDeleteProjectGroup = (groupName: string) => {
    setProjectGroups((current) => current.filter((item) => item !== groupName));
    customProjects
      .filter((project) => (project.groupName?.trim() || "") === groupName)
      .forEach((project) => {
        onUpdateProject(project.id, { groupName: null });
      });
  };

  const handleRenameProjectGroup = (groupName: string) => {
    const nextGroupName = editingProjectGroupDraft.trim();
    if (!nextGroupName || nextGroupName === groupName) {
      setEditingProjectGroupName(null);
      setEditingProjectGroupDraft("");
      return;
    }
    setProjectGroups((current) =>
      current.map((item) => (item === groupName ? nextGroupName : item)),
    );
    customProjects
      .filter((project) => (project.groupName?.trim() || "") === groupName)
      .forEach((project) => {
        onUpdateProject(project.id, { groupName: nextGroupName });
      });
    setEditingProjectGroupName(null);
    setEditingProjectGroupDraft("");
  };

  const handleDeleteProject = async (project: Project) => {
    setOpenProjectCardMenuId(null);
    const approved = await requestConfirmation({
      source: "ui:delete_project",
      title: "删除空间",
      summary: "将删除该空间及其全部会话和记忆。",
      riskLevel: "destructive",
      details: [],
      targets: [project.title],
      warning: "删除后无法恢复。",
      confirmLabel: "确认删除",
    });
    if (!approved) return;
    await onDeleteProject(project.id);
  };

  return (
    <div className={layoutClassName} style={layoutStyle}>
      <aside className="main-chat-nav">
        <button
          type="button"
          className="main-chat-nav__brand no-drag"
          title="Omni"
          aria-label="Omni"
        >
          <img src={omniIconSrc} alt="" className="omni-knowledge-brand-icon" />
        </button>
        <div className="main-chat-nav__items">
          <button
            type="button"
            className={`main-chat-nav__item no-drag ${!showPluginMarketplace ? "main-chat-nav__item--active" : ""}`}
            title="聊天"
            aria-label="聊天"
            onClick={closeMarketplace}
          >
            <MessageSquare size={18} strokeWidth={1.8} />
          </button>
          <button
            type="button"
            className={`main-chat-nav__item no-drag ${showPluginMarketplace ? "main-chat-nav__item--active" : ""}`}
            title="扩展中心"
            onClick={() => {
              setShowPluginMarketplace((current) => {
                const next = !current;
                if (next) setProjectPanelManualVisible(true);
                return next;
              });
            }}
          >
            <CapabilityIcon size={18} strokeWidth={1.8} />
          </button>
          <button
            type="button"
            className="main-chat-nav__item no-drag"
            title="自动化任务"
            aria-label="自动化任务"
            onClick={onOpenScheduledTasks}
          >
            <Clock3 size={18} strokeWidth={1.8} />
          </button>
          <button
            type="button"
            className="main-chat-nav__item no-drag"
            title="知识"
            aria-label="知识"
            onClick={onOpenKnowledge}
          >
            <KnowledgeBaseIcon size={18} strokeWidth={1.8} />
          </button>
        </div>
        <button
          type="button"
          className="main-chat-nav__item main-chat-nav__item--bottom no-drag"
          title="设置"
          aria-label="设置"
          onClick={onSettingsOpen}
        >
          <Settings size={18} strokeWidth={1.8} />
        </button>
      </aside>

      <aside className="chat-history-panel">
        <div className="chat-history-panel__brand">
          <div className="chat-history-panel__brand-mark">
            <img src={omniIconSrc} alt="Omni" />
          </div>
          <div className="chat-history-panel__brand-copy">
            <strong>Omni</strong>
            <span>桌面 AI 工作台</span>
          </div>
        </div>

        {showPluginMarketplace ? (
          <div className="chat-history-panel__marketplace-nav">
            <div className="chat-history-panel__marketplace-nav-header">
              <span>扩展中心</span>
            </div>
            <div className="chat-history-panel__marketplace-kind-list">
              {[
                { kind: "skill" as const, label: "技能", icon: SkillIcon },
                { kind: "connector" as const, label: "连接器", icon: Cable },
                { kind: "expert" as const, label: "专家", icon: ExpertIcon },
              ].map((item) => (
                <button
                  key={item.kind}
                  type="button"
                  className={`chat-history-panel__marketplace-kind ${marketplaceFilter.kind === item.kind ? "chat-history-panel__marketplace-kind--active" : ""}`}
                  onClick={() =>
                    setMarketplaceFilter((current) => ({
                      ...current,
                      kind: item.kind,
                      category: "全部",
                    }))
                  }
                >
                  <item.icon size={16} strokeWidth={1.8} />
                  <span>{item.label}</span>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <>
            <div className="chat-history-panel__project-search">
              <Search size={14} strokeWidth={1.8} />
              <input
                value={projectSearchQuery}
                onChange={(event) => setProjectSearchQuery(event.target.value)}
                placeholder="搜索项目..."
              />
            </div>

            <div className="chat-history-panel__projects">
              <div className="chat-history-panel__section task-section">
                <div className="chat-history-panel__section-head">
                  <button
                    type="button"
                    className="chat-history-panel__section-toggle"
                    onClick={() =>
                      setTaskSectionCollapsed((current) => !current)
                    }
                    aria-label={taskSectionCollapsed ? "展开任务" : "收起任务"}
                  >
                    {taskSectionCollapsed ? (
                      <ChevronRight size={14} strokeWidth={1.8} />
                    ) : (
                      <ChevronDown size={14} strokeWidth={1.8} />
                    )}
                  </button>
                  <span className="chat-history-panel__section-label">
                    任务
                  </span>
                  <span className="chat-history-panel__section-count">
                    {standaloneSessions.length}
                  </span>
                  <button
                    type="button"
                    className="chat-history-panel__section-add"
                    onClick={() => onNewChatInProject(DEFAULT_PROJECT_ID)}
                    title="新建任务"
                    aria-label="新建任务"
                  >
                    <Plus size={14} strokeWidth={1.8} />
                  </button>
                </div>
                {!taskSectionCollapsed && (
                  <div className="chat-history-panel__session-list">
                    {standaloneSessions.length === 0 ? (
                      <div className="chat-history-panel__empty">
                        暂无任务，点击 + 新建
                      </div>
                    ) : (
                      standaloneSessions.map((session) => (
                        <div
                          key={session.id}
                          role="button"
                          tabIndex={0}
                          className={`chat-history-panel__session ${activeChatId === session.id ? "chat-history-panel__session--active" : ""}`}
                          onClick={() => onSelectChat(session.id)}
                          onContextMenu={openSessionActionsFromContextMenu}
                          onKeyDown={(event) => {
                            if (event.key === "Enter" || event.key === " ") {
                              event.preventDefault();
                              onSelectChat(session.id);
                            }
                          }}
                        >
                          <span
                            className="chat-history-panel__session-avatar"
                            style={getSessionAvatarStyle(session.id)}
                          >
                            <SessionAvatarIcon size={12} />
                          </span>
                          <span className="chat-history-panel__session-title">
                            {session.title || "未命名会话"}
                          </span>
                          {loadingSessionIds.includes(session.id) && (
                            <span
                              className="chat-history-panel__session-spinner"
                              role="img"
                              aria-label="正在输出"
                              title="正在输出"
                            />
                          )}
                          {!loadingSessionIds.includes(session.id) && getLatestTaskForSession(taskHistory, session.id)?.status === "aborted" && (
                            <InterruptedTaskBadge />
                          )}
                          <span className="chat-history-panel__session-meta">
                            <span className="chat-history-panel__session-time">
                              {formatSessionTime(getSessionActivityTime(session))}
                            </span>
                            {renderSessionActions(session)}
                          </span>
                        </div>
                      ))
                    )}
                  </div>
                )}
              </div>

              <div className="chat-history-panel__section space-section">
                <div className="chat-history-panel__section-head">
                  <button
                    type="button"
                    className="chat-history-panel__section-toggle"
                    onClick={() =>
                      setSpaceSectionCollapsed((current) => !current)
                    }
                    aria-label={spaceSectionCollapsed ? "展开空间" : "收起空间"}
                  >
                    {spaceSectionCollapsed ? (
                      <ChevronRight size={14} strokeWidth={1.8} />
                    ) : (
                      <ChevronDown size={14} strokeWidth={1.8} />
                    )}
                  </button>
                  <span className="chat-history-panel__section-label">
                    空间
                  </span>
                  <span className="chat-history-panel__section-count">
                    {filteredCustomProjects.length}
                  </span>

                  <div className="chat-history-panel__section-actions">
                    <div
                      ref={projectMenuRef}
                      className="chat-history-panel__section-menu"
                    >
                      <button
                        type="button"
                        className={`chat-history-panel__section-action ${projectMenuOpen ? "chat-history-panel__section-action--active" : ""}`}
                        onClick={() =>
                          setProjectMenuOpen((current) => !current)
                        }
                        title="空间菜单"
                      >
                        <MoreHorizontal size={14} strokeWidth={1.8} />
                      </button>
                      {projectMenuOpen && (
                        <div className="chat-history-panel__section-dropdown">
                          <button
                            type="button"
                            onClick={() => {
                              setProjectMenuOpen(false);
                              void handleCreateProject();
                            }}
                          >
                            <Plus size={14} strokeWidth={1.8} />
                            <span>新建空间</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setProjectMenuOpen(false);
                              setProjectGroupManagerOpen(true);
                            }}
                          >
                            <FolderOpen size={14} strokeWidth={1.8} />
                            <span>分组管理</span>
                          </button>
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      className="chat-history-panel__section-add"
                      onClick={() => void handleCreateProject()}
                      title="新建空间"
                      aria-label="新建空间"
                    >
                      <Plus size={14} strokeWidth={1.8} />
                    </button>
                  </div>
                </div>
                {!spaceSectionCollapsed && (
                  <div className="chat-history-panel__space-list">
                    {filteredCustomProjects.length === 0 ? (
                      <div className="chat-history-panel__empty">
                        暂无空间，点击 + 新建
                      </div>
                    ) : (
                      filteredCustomProjects.map((project) => {
                        const isExpanded = expandedSpaces.has(project.id);
                        const projectSessions =
                          sessionsByProject.get(project.id) ?? [];
                        const isActiveSpace = activeProjectId === project.id;
                        return (
                          <div
                            key={project.id}
                            className={`chat-history-panel__space ${isActiveSpace ? "chat-history-panel__space--active" : ""}`}
                          >
                            <div
                              role="button"
                              tabIndex={0}
                              aria-expanded={isExpanded}
                              className="chat-history-panel__space-head"
                              onContextMenu={(event) => {
                                event.preventDefault();
                                event.stopPropagation();
                                setOpenProjectCardMenuId(project.id);
                              }}
                              onClick={() => {
                                onSelectProject(project.id);
                                toggleSpaceExpanded(project.id);
                              }}
                              onKeyDown={(event) => {
                                if (
                                  event.key === "Enter" ||
                                  event.key === " "
                                ) {
                                  event.preventDefault();
                                  onSelectProject(project.id);
                                  toggleSpaceExpanded(project.id);
                                }
                              }}
                            >
                              {project.avatarType === "image" &&
                              project.avatarValue ? (
                                <span className="chat-history-panel__project-icon chat-history-panel__project-icon--custom">
                                  {renderProjectAvatar(project)}
                                </span>
                              ) : (
                                <span className="chat-history-panel__project-folder-icon-wrapper">
                                  {renderProjectAvatar(project)}
                                </span>
                              )}
                              {editingProjectId === project.id ? (
                                <input
                                  type="text"
                                  className="chat-history-panel__space-title-input"
                                  value={editingProjectTitle}
                                  onChange={(event) =>
                                    setEditingProjectTitle(event.target.value)
                                  }
                                  onClick={(event) => event.stopPropagation()}
                                  onBlur={() => {
                                    const trimmed = editingProjectTitle.trim();
                                    if (trimmed && trimmed !== project.title) {
                                      onUpdateProject(project.id, {
                                        title: trimmed,
                                      });
                                    }
                                    setEditingProjectId(null);
                                    setEditingProjectTitle("");
                                  }}
                                  onKeyDown={(event) => {
                                    event.stopPropagation();
                                    if (event.key === "Enter") {
                                      event.currentTarget.blur();
                                    } else if (event.key === "Escape") {
                                      setEditingProjectId(null);
                                      setEditingProjectTitle("");
                                    }
                                  }}
                                  ref={(el) => {
                                    if (el) {
                                      el.focus();
                                      el.select();
                                    }
                                  }}
                                />
                              ) : (
                                <span className="chat-history-panel__space-title">
                                  {project.title}
                                </span>
                              )}
                              <span
                                className="chat-history-panel__space-spacer"
                                aria-hidden="true"
                              />
                              <span
                                className="chat-history-panel__project-menu"
                                ref={(el) => {
                                  projectCardMenuRefs.current[project.id] = el;
                                }}
                                onClick={(event) => event.stopPropagation()}
                                onKeyDown={(event) => event.stopPropagation()}
                              >
                                <button
                                  type="button"
                                  className={`chat-history-panel__project-action ${openProjectCardMenuId === project.id ? "chat-history-panel__project-action--active" : ""}`}
                                  title="更多操作"
                                  aria-label="更多操作"
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    setOpenProjectCardMenuId((current) =>
                                      current === project.id
                                        ? null
                                        : project.id,
                                    );
                                  }}
                                >
                                  <MoreHorizontal size={13} strokeWidth={1.8} />
                                </button>
                                {openProjectCardMenuId === project.id && (
                                  <div className="chat-history-panel__project-dropdown">
                                        <div className="chat-history-panel__project-dropdown-workspace">
                                          <OpenWorkspaceMenuItem
                                            workspacePath={project.workspacePath ?? ""}
                                            disabled={!project.workspacePath}
                                            onError={(message) => showProjectNotice(`无法打开工作目录：${message}`, "error")}
                                          />
                                        </div>
                                        <button
                                          type="button"
                                          onClick={(event) => {
                                            event.stopPropagation();
                                            setOpenProjectCardMenuId(null);
                                            setExpandedSpaces((current) => {
                                              const next = new Set(current);
                                              next.add(project.id);
                                              return next;
                                            });
                                            setEditingProjectId(project.id);
                                            setEditingProjectTitle(
                                              project.title,
                                            );
                                          }}
                                        >
                                          <Pencil size={13} strokeWidth={1.8} />
                                          <span>重命名</span>
                                        </button>
                                        <button
                                          type="button"
                                          onClick={(event) => {
                                            event.stopPropagation();
                                            setOpenProjectCardMenuId(null);
                                            setProjectSettingsId(project.id);
                                          }}
                                        >
                                          <Settings2 size={13} strokeWidth={1.8} />
                                          <span>项目设置</span>
                                        </button>
                                        {project.id !== DEFAULT_PROJECT_ID && (
                                          <>
                                            <div className="chat-history-panel__project-dropdown-divider" />
                                            <button
                                              type="button"
                                              className="chat-history-panel__project-dropdown-danger"
                                              onClick={(event) => {
                                                event.stopPropagation();
                                                void handleDeleteProject(project);
                                              }}
                                            >
                                              <Trash2
                                                size={13}
                                                strokeWidth={1.8}
                                              />
                                              <span>从列表中移除</span>
                                            </button>
                                          </>
                                        )}
                                  </div>
                                )}
                              </span>
                              <button
                                type="button"
                                className="chat-history-panel__space-add"
                                title="在空间内新建会话"
                                aria-label="在空间内新建会话"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  onNewChatInProject(project.id);
                                }}
                              >
                                <NewSessionInSpaceIcon size={16} />
                              </button>
                            </div>
                            {isExpanded && (
                              <div className="chat-history-panel__session-list chat-history-panel__session-list--nested">
                                {projectSessions.length === 0 ? (
                                  <div className="chat-history-panel__empty">
                                    该空间暂无会话
                                  </div>
                                ) : (
                                  projectSessions.map((session) => (
                                    <div
                                      key={session.id}
                                      role="button"
                                      tabIndex={0}
                                      className={`chat-history-panel__session ${activeChatId === session.id ? "chat-history-panel__session--active" : ""}`}
                                      onClick={() => onSelectChat(session.id)}
                                      onContextMenu={openSessionActionsFromContextMenu}
                                      onKeyDown={(event) => {
                                        if (
                                          event.key === "Enter" ||
                                          event.key === " "
                                        ) {
                                          event.preventDefault();
                                          onSelectChat(session.id);
                                        }
                                      }}
                                    >
                                      <span className="chat-history-panel__session-title">
                                        {session.title || "未命名会话"}
                                      </span>
                                      {loadingSessionIds.includes(session.id) && (
                                        <span
                                          className="chat-history-panel__session-spinner"
                                          role="img"
                                          aria-label="正在输出"
                                          title="正在输出"
                                        />
                                      )}
                                      <span className="chat-history-panel__session-meta">
                                        <span className="chat-history-panel__session-time">
                                          {formatSessionTime(getSessionActivityTime(session))}
                                        </span>
                                        {renderSessionActions(session)}
                                      </span>
                                    </div>
                                  ))
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>
                )}
              </div>
            </div>
          </>
        )}
      </aside>

      {projectGroupManagerOpen && (
        <ProjectGroupManagerDialog
          groupNames={projectGroupNames}
          draft={projectGroupDraft}
          onDraftChange={setProjectGroupDraft}
          createMode={projectGroupCreateMode}
          onCreateModeChange={setProjectGroupCreateMode}
          editingGroupName={editingProjectGroupName}
          onEditingGroupNameChange={setEditingProjectGroupName}
          editingDraft={editingProjectGroupDraft}
          onEditingDraftChange={setEditingProjectGroupDraft}
          onCreateGroup={handleCreateProjectGroup}
          onRenameGroup={handleRenameProjectGroup}
          onDeleteGroup={handleDeleteProjectGroup}
          onClose={() => {
            setProjectGroupManagerOpen(false);
            setProjectGroupDraft("");
          }}
        />
      )}

      <section className="main-chat-stage">
        {showPluginMarketplace && (
          <PluginMarketplace
            key={`marketplace-${marketplaceFilter.kind}-${marketplaceFilter.category}-${marketplaceNonce}`}
            mainView
            initialFilter={marketplaceFilter}
            initialExpertSection={initialExpertSection}
            initialMyExpertSection={initialMyExpertSection}
            onClose={closeMarketplace}
            onCreateExpert={handleCreateExpert}
            onEditExpert={handleEditExpert}
            onCopyExpert={handleCopyExpert}
            onDraftExpert={(prompt) => {
              closeMarketplace();
              if (onJumpToChat) onJumpToChat(prompt);
              else onUsePromptDraft(prompt);
            }}
            onSummonExpert={(manifest) => {
              closeMarketplace();
              onSummonExpert?.(manifest);
            }}
            onAddMcp={() => setCreatingMcp(true)}
            source={marketplaceSource}
            onSourceChange={setMarketplaceSource}
            omitTopTabs
            onUseAgentPreset={handleUseProjectPreset}
          />
        )}
        {creatingMcp && (
          <div
            className="omni-mcp-create-overlay"
            onClick={() => setCreatingMcp(false)}
          >
            <div
              className="omni-mcp-create-modal"
              onClick={(event) => event.stopPropagation()}
            >
              <div className="omni-mcp-create-modal__head">
                <h3>新增 MCP 服务器</h3>
                <button
                  type="button"
                  className="omni-mcp-create-modal__close"
                  onClick={() => setCreatingMcp(false)}
                  aria-label="关闭"
                >
                  <X size={16} strokeWidth={1.8} />
                </button>
              </div>
              <p className="omni-mcp-create-modal__hint">
                以 JSON 填写 MCP 连接配置。支持 stdio 子进程（如{" "}
                <code>npx -y @modelcontextprotocol/server-github</code>
                ）或 Streamable HTTP 远程地址（ <code>url / headers</code>
                ）。支持直接对象或 Claude Desktop 的 mcpServers 包装格式。
              </p>
              <label className="omni-mcp-create-field">
                <span>名称 *</span>
                <input
                  value={newMcp.name}
                  onChange={(event) =>
                    setNewMcp((value) => ({
                      ...value,
                      name: event.target.value,
                    }))
                  }
                  placeholder="如 GitHub MCP"
                />
              </label>
              <label className="omni-mcp-create-field">
                <span>描述（可选）</span>
                <input
                  value={newMcp.desc}
                  onChange={(event) =>
                    setNewMcp((value) => ({
                      ...value,
                      desc: event.target.value,
                    }))
                  }
                  placeholder="一句话说明用途"
                />
              </label>
              <div className="omni-mcp-create-section">
                <div
                  className="omni-mcp-seg"
                  role="tablist"
                  aria-label="连接模式"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={newMcp.mode === "http"}
                    className={`omni-mcp-seg__btn ${
                      newMcp.mode === "http" ? "omni-mcp-seg__btn--active" : ""
                    }`}
                    onClick={() => switchNewMcpMode("http")}
                  >
                    Remote
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={newMcp.mode === "stdio"}
                    className={`omni-mcp-seg__btn ${
                      newMcp.mode === "stdio" ? "omni-mcp-seg__btn--active" : ""
                    }`}
                    onClick={() => switchNewMcpMode("stdio")}
                  >
                    Stdio
                  </button>
                </div>
                <span className="plugin-card__config-section-label">
                  MCP 启动配置（JSON）
                </span>
              </div>
              <label className="omni-mcp-create-field">
                <span>配置 *</span>
                <textarea
                  className="omni-mcp-create-json"
                  rows={10}
                  value={newMcp.json}
                  spellCheck={false}
                  onChange={(event) => {
                    const value = event.target.value;
                    setNewMcp((current) => ({ ...current, json: value }));
                    if (!value.trim()) {
                      setMcpJsonError(null);
                      return;
                    }
                    const result = parseMcpJson(value);
                    setMcpJsonError("error" in result ? result.error : null);
                  }}
                  placeholder={
                    '{\n  "command": "npx",\n  "args": ["-y", "@modelcontextprotocol/server-github"],\n  "env": { "GITHUB_TOKEN": "ghp_xxxx" }\n}\n\n// 或远程 Streamable HTTP：\n{\n  "url": "https://api.example.com/mcp",\n  "headers": { "Authorization": "Bearer xxx" }\n}'
                  }
                />
                {mcpJsonError && (
                  <span className="omni-mcp-create-field__error">
                    {mcpJsonError}
                  </span>
                )}
              </label>
              <div className="omni-mcp-create-actions">
                <button
                  type="button"
                  className="plugin-card__button plugin-card__button--secondary"
                  onClick={() => setCreatingMcp(false)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="plugin-card__button plugin-card__button--primary"
                  onClick={() => void createMcpConnector()}
                  disabled={
                    !newMcp.name.trim() ||
                    !newMcp.json.trim() ||
                    mcpJsonError !== null
                  }
                >
                  创建并连接
                </button>
              </div>
            </div>
          </div>
        )}
        {projectNotice && (
          <div
            className={`main-chat-notice main-chat-notice--${projectNotice.tone}`}
            role={projectNotice.tone === "error" ? "alert" : "status"}
            aria-live="polite"
          >
            {projectNotice.message}
          </div>
        )}
        <header className="main-chat-header drag-region">
          <div className="omni-workbench-header main-chat-toolbar">
            <div className="main-chat-toolbar__session main-chat-toolbar__session--hero">
              <div className="main-chat-toolbar__project main-chat-toolbar__project--single-line">
                <button
                  type="button"
                  className="main-chat-toolbar__icon-button main-chat-toolbar__back-button no-drag"
                  aria-label={
                    isProjectPanelVisible ? "收起项目栏" : "展开项目栏"
                  }
                  title={isProjectPanelVisible ? "收起项目栏" : "展开项目栏"}
                  onClick={() =>
                    setProjectPanelManualVisible((currentValue) => {
                      const currentVisible =
                        currentValue ?? defaultProjectPanelVisible;
                      const nextVisible = !currentVisible;
                      return nextVisible === defaultProjectPanelVisible
                        ? null
                        : nextVisible;
                    })
                  }
                >
                  {isProjectPanelVisible ? (
                    <PanelLeftClose
                      className="main-chat-toolbar__icon"
                      strokeWidth={1.8}
                    />
                  ) : (
                    <PanelLeftOpen
                      className="main-chat-toolbar__icon"
                      strokeWidth={1.8}
                    />
                  )}
                </button>
                {!showPluginMarketplace && (
                  <>
                    <div className="main-chat-toolbar__project-mark">
                      {renderProjectAvatar(activeProject)}
                    </div>
                    <div className="main-chat-toolbar__project-copy main-chat-toolbar__project-copy--single-line">
                      <strong>{currentTopicTitle}</strong>
                      {activeScheduledRun?.task ? <span className="main-chat-toolbar__schedule-badge">自动化任务</span> : null}
                    </div>
                  </>
                )}
                {showPluginMarketplace && (
                  <MarketplaceSourceTabs
                    kind={marketplaceFilter.kind}
                    source={marketplaceSource}
                    onSourceChange={setMarketplaceSource}
                  />
                )}
              </div>

            </div>

            <div className="main-chat-toolbar__actions no-drag">
              {!showPluginMarketplace && activeSessionWorkspace && (
                <OpenWorkspaceMenu
                  workspacePath={activeSessionWorkspace}
                  onError={(message) => reportNotification({
                    id: `workspace:${activeSessionWorkspace}`,
                    source: "workspace",
                    subject: activeSessionWorkspace,
                    title: "无法打开工作目录",
                    message: "检查目录是否存在，以及当前账户是否有访问权限。",
                    detail: `目录：${activeSessionWorkspace}\n${message}`,
                  })}
                  onSuccess={() => resolveNotification(`workspace:${activeSessionWorkspace}`)}
                />
              )}
              {!showPluginMarketplace && messages.length > 0 && (
                <button
                  onClick={onClearChat}
                  className="main-chat-toolbar__icon-button"
                  title="清空对话"
                  aria-label="清空对话"
                  type="button"
                >
                  <Trash2
                    className="main-chat-toolbar__icon"
                    strokeWidth={1.8}
                  />
                </button>
              )}
              {!showPluginMarketplace && (
                <button
                  className="main-chat-toolbar__icon-button"
                  title="分享会话"
                  aria-label="分享会话"
                  type="button"
                  onClick={() => void handleShareActiveSession()}
                  disabled={!activeSession}
                >
                  <Share2
                    className="main-chat-toolbar__icon"
                    strokeWidth={1.8}
                  />
                </button>
              )}
              {!showPluginMarketplace && (
                <button
                  type="button"
                  className="main-chat-toolbar__icon-button main-chat-toolbar__collapse-button"
                  aria-label={isTopicPanelVisible ? "收起话题栏" : "展开话题栏"}
                  title={isTopicPanelVisible ? "收起话题栏" : "展开话题栏"}
                  onClick={() =>
                    setTopicPanelManualVisible((currentValue) => {
                      const currentVisible =
                        currentValue ?? defaultTopicPanelVisible;
                      const nextVisible = !currentVisible;
                      return nextVisible === defaultTopicPanelVisible
                        ? null
                        : nextVisible;
                    })
                  }
                >
                  {isTopicPanelVisible ? (
                    <PanelRightClose
                      className="main-chat-toolbar__icon"
                      strokeWidth={1.8}
                    />
                  ) : (
                    <PanelRightOpen
                      className="main-chat-toolbar__icon"
                      strokeWidth={1.8}
                    />
                  )}
                </button>
              )}
              <div className="omni-window-control-slot">{windowControls}</div>
            </div>
          </div>
        </header>

        <div className="main-chat-body">
          <section
            ref={setWorkspaceElement}
            className="main-chat-workspace"
            style={
              { "--composer-height": `${composerHeight}px` } as CSSProperties
            }
          >
            {showPluginMarketplace ? null : (
              <aside
                className="main-chat-turn-rail no-drag"
                aria-label="对话轮次导航"
                onMouseEnter={() => { turnRailPointerInsideRef.current = true; }}
                onMouseLeave={() => {
                  turnRailPointerInsideRef.current = false;
                  setTurnPreview(null);
                  revealActiveTurn();
                }}
              >
                <div
                  className="main-chat-turn-rail__body"
                >
                  <div ref={turnRailListRef} className="main-chat-turn-rail__markers">
                    {turnRailItems.map((entry) => (
                      <div
                        key={`${entry.turn}-${entry.seq}`}
                        data-turn={entry.turn}
                        className={`main-chat-turn-rail__item${activeOutlineTurn === entry.turn ? " is-active" : ""}`}
                        onMouseEnter={(event) => showTurnPreview(entry, event.currentTarget)}
                        onMouseLeave={() => setTurnPreview(null)}
                      >
                        <button
                          type="button"
                          className="main-chat-turn-rail__jump"
                          aria-current={activeOutlineTurn === entry.turn ? "true" : undefined}
                          disabled={turnNavigationLoading === entry.turn}
                          onClick={() => void navigateToTurn(entry)}
                          onFocus={(event) => showTurnPreview(entry, event.currentTarget)}
                          onBlur={() => setTurnPreview(null)}
                          onKeyDown={(event) => {
                            if (event.key === "Escape") setTurnPreview(null);
                          }}
                          aria-describedby={turnPreviewEntry?.turn === entry.turn ? "main-chat-turn-preview" : undefined}
                        >
                          <span className="main-chat-turn-rail__marker" aria-hidden="true" />
                          <span className="main-chat-turn-rail__turn">第 {entry.turn} 轮</span>
                        </button>
                      </div>
                    ))}
                    {turnOutlineLoading && turnRailItems.length === 0 ? (
                      <div className="main-chat-turn-rail__empty">读取中…</div>
                    ) : turnOutlineError ? (
                      <div className="main-chat-turn-rail__empty">{turnOutlineError}</div>
                    ) : turnRailItems.length === 0 ? (
                      <div className="main-chat-turn-rail__empty">暂无轮次</div>
                    ) : null}
                  </div>
                </div>
                {turnOutlineLoadingMore ? (
                  <div className="main-chat-turn-rail__empty">加载中…</div>
                ) : turnOutlineHasMore ? (
                  <button
                    type="button"
                    className="main-chat-turn-rail__more"
                    onClick={() => void loadTurnOutlinePage({ more: true })}
                  >
                    更多
                  </button>
                ) : null}
              </aside>
            )}
            {turnPreview && createPortal(
              <div
                ref={turnPreviewRef}
                id="main-chat-turn-preview"
                role="tooltip"
                className="main-chat-turn-rail__preview"
                style={{ left: turnPreview.left, top: turnPreview.centerY }}
              >
                <span className="main-chat-turn-rail__preview-title">
                  {turnPreviewEntry?.prompt || `第 ${turnPreviewEntry?.turn ?? turnPreview.entry.turn} 轮`}
                </span>
                {turnPreviewEntry?.response ? (
                  <>
                    <span className="main-chat-turn-rail__preview-text">{turnPreviewEntry.response}</span>
                  </>
                ) : null}
              </div>,
              document.body,
            )}
            <main className="main-chat-pane">
              <>
                <div
                  ref={messagesScrollRef}
                  className="main-chat-scroll hide-scrollbar"
                  data-session-id={activeChatId ?? ""}
                >
                  {!hasModels && messages.length === 0 && (
                    <div className="empty-chat-state">
                      <div className="empty-chat-state__hero">
                        <div className="empty-chat-state__icon">
                          <img src={omniIconSrc} alt="Omni" />
                        </div>
                        <h2>欢迎使用 Omni</h2>
                        <p>
                          请先配置一个可用模型，再开始对话、搜索或执行工作流。
                        </p>
                      </div>
                      <button
                        onClick={onSettingsOpen}
                        className="empty-chat-state__primary"
                        type="button"
                      >
                        打开设置
                      </button>
                    </div>
                  )}

                  {hasModels && messages.length === 0 && (
                    <div
                      className={`empty-chat-state${useCompactEmptyGuideLayout ? " empty-chat-state--compact" : ""}`}
                    >
                      {showContextRecallBanner &&
                        !isContextRecallBannerDismissed && (
                          <div className="chat-recall-banner">
                            <div className="chat-recall-banner__copy">
                              <strong>已为当前会话准备相关上下文</strong>
                              <span>
                                {relatedContext.memories.length > 0
                                  ? `召回 ${relatedContext.memories.length} 条记忆`
                                  : ""}
                                {relatedContext.memories.length > 0 &&
                                relatedContext.summaries.length > 0
                                  ? " · "
                                  : ""}
                                {relatedContext.summaries.length > 0
                                  ? `关联 ${relatedContext.summaries.length} 条摘要`
                                  : ""}
                              </span>
                            </div>
                            <button
                              type="button"
                              className="chat-recall-banner__action"
                              onClick={() => {
                                setTopicPanelManualVisible(true);
                              }}
                            >
                              查看内容
                            </button>
                            <button
                              type="button"
                              className="chat-recall-banner__action"
                              onClick={() =>
                                setIsContextRecallBannerDismissed(true)
                              }
                            >
                              关闭
                            </button>
                          </div>
                        )}
                      <div className="empty-chat-state__hero">
                        <div className="empty-chat-state__icon">
                          <img src={omniIconSrc} alt="Omni" />
                        </div>
                        <h2>从当前项目开始</h2>
                      </div>
                      {isEmptyGuideCompact && (
                        <button
                          type="button"
                          className="empty-chat-state__secondary"
                          onClick={() => updateEmptyGuideCompact(false)}
                          aria-expanded="false"
                        >
                          展开推荐方式
                        </button>
                      )}
                      {!isEmptyGuideCompact && (
                        <>
                          <div className="empty-chat-state__subhead">
                            <CapabilityIcon size={14} strokeWidth={1.8} />
                            <span>推荐起步方式</span>
                            <button
                              type="button"
                              className="empty-chat-state__toggle"
                              onClick={() =>
                                updateEmptyGuideCompact(!isEmptyGuideCompact)
                              }
                              aria-expanded="true"
                              aria-controls="empty-chat-starter-list"
                            >
                              收起
                            </button>
                          </div>
                          <div className="empty-chat-state__cards" id="empty-chat-starter-list">
                            {recommendedStarters.map((starter) => (
                              <button
                                key={starter.title}
                                type="button"
                                className="empty-chat-state__card"
                                onClick={() => {
                                  setPresetKnowledgeCollectionId(starter.knowledgeCollectionId ?? null);
                                  setPresetExpertTeamId(starter.expertTeamId ?? null);
                                  setPresetStarterSignal((value) => value + 1);
                                  onUsePromptDraft(starter.prompt);
                                }}
                              >
                                <div className="empty-chat-state__card-icon">
                                  {starter.kind === "expert" ? (
                                    <ExpertIcon size={18} strokeWidth={1.8} />
                                  ) : starter.kind === "team" ? (
                                    <ExpertTeamIcon size={18} strokeWidth={1.8} />
                                  ) : starter.kind === "knowledge" ? (
                                    <BookOpen size={18} strokeWidth={1.8} />
                                  ) : (
                                    <SkillIcon size={18} strokeWidth={1.8} />
                                  )}
                                </div>
                                <div className="empty-chat-state__card-copy">
                                  <strong>{starter.title}</strong>
                                  <span>{starter.description}</span>
                                </div>
                              </button>
                            ))}
                          </div>
                        </>
                      )}
                    </div>
                  )}

                  {messages.map((msg, index) => {
                    const isCurrentStreamingMessage =
                      isStreaming && index === messages.length - 1;
                    if (
                      msg.role === "project" &&
                      !msg.content.trim() &&
                      !isCurrentStreamingMessage
                    ) {
                      return null;
                    }

                    return (
                      <ChatMessage
                        key={index}
                        message={msg}
                        index={index}
                        isStreaming={isCurrentStreamingMessage}
                        isEditing={editingMessageIndex === index}
                        currentSessionId={activeChatId}
                        isReferenced={sessionMessageReferences.some((reference) => reference.sessionId === activeChatId && reference.messageIndex === index)}
                        onCopy={handleCopyMessageWithNotice}
                        onEdit={onEditUserMessage}
                        onCancelEdit={onCancelEditUserMessage}
                        onSubmitEdit={onSubmitEditedUserMessage}
                        onRegenerate={onRegenerateMessage}
                        onSaveAsMarkdown={handleSaveAsMarkdown}
                        onOpenChangesPanel={handleOpenChangesPanel}
                        onOpenFileLocation={handleOpenFileLocation}
                        onJumpToMessageAnchor={handleJumpToMessageAnchor}
                        onReferenceMessage={handleReferenceMessage}
                        onOpenBackgroundSession={onOpenBackgroundSession}
                        getProjectLabel={getProjectLabel}
                        onOpenAttachment={handleOpenAttachment}
                        onForkFromTurn={handleForkFromMessage}
                      />
                    );
                  })}

                  {followUpInputs.filter((item) => (
                    item.mode === "steer" && (item.deliveryMode ?? item.mode) === "steer"
                  ) || item.admitted).map((item) => (
                    <ChatMessage
                      key={item.id}
                      message={item.message}
                      onCopy={handleCopyMessageWithNotice}
                      onOpenAttachment={handleOpenAttachment}
                    />
                  ))}

                  {error && (
                    <div className="main-chat-error animate-fade-in">
                      {error}
                    </div>
                  )}
                </div>

                {messages.length > 0 && !isMessagesAtBottom && (
                  <button
                    type="button"
                    className="main-chat-scroll-bottom no-drag"
                    aria-label="滚动到底部"
                    title="滚动到底部"
                    onClick={scrollMessagesToBottom}
                  >
                    <ArrowDown size={17} strokeWidth={1.8} />
                  </button>
                )}

                {isCurrentSessionInterrupted && <InterruptedTaskNotice task={latestSessionTask} />}

                <div
                  ref={setComposerElement}
                  className="main-chat-composer-outer"
                >
                  <ChatInput
                    allowedToolIds={allowedComposerToolIds}
                    allowedSkillIds={allowedComposerSkillIds}
                    currentModel={currentModel}
                    sessionId={activeChatId}
                    onReplaceSessionMessages={onReplaceSessionMessages}
                    messages={messages}
                    sessionUsage={activeSession?.usage}
                    onModelChange={onModelChange}
                    modelTitle={
                      selectedExecutionModel && executionModel !== currentModel
                        ? `当前项目会优先使用：${selectedExecutionModel.name}`
                        : undefined
                    }
                    canStartNewTopic={Boolean(activeProject)}
                    contextPresetText={composerContextPresetText}
                    knowledgeCollections={knowledgeCollections}
                    workspacePath={activeSessionWorkspace}
                    presetKnowledgeCollectionId={presetKnowledgeCollectionId}
                    presetExpertTeamId={presetExpertTeamId}
                    presetSignal={presetStarterSignal}
                    experts={expertOptions}
                    expertTeams={expertTeams}
                    boundExpert={activeSession?.expertBinding ?? null}
                    onUnbindExpert={onUnbindSessionExpert}
                    onSummonExpert={onSummonExpert}
                    onSend={onSend}
                    queuedInputs={followUpInputs.filter((item) => (item.deliveryMode ?? item.mode) === "followup" && !item.admitted)}
                    onCancelPendingInput={onCancelPendingInput}
                    onUpdateComposerQueue={onUpdateComposerQueue}
                    busyEnterBehavior={busyEnterBehavior}
                    supportsGenerationInput={supportsGenerationInput}
                    hasConversation={messages.some(
                      (message) => message.role === "user",
                    )}
                    contextUsage={contextUsageSnapshot}
                    isLoading={isLoading}
                    isSendBlocked={isSendBlocked}
                    onStop={onStop}
                    onStartNewTopic={onNewChat}
                    focusSignal={inputFocusKey}
                    draftScopeKey={inputDraftScopeKey}
                    draftValue={inputDraft}
                    draftImages={inputDraftImages}
                    draftAttachments={inputDraftAttachments}
                    draftSignal={inputDraftKey}
                    onDraftChange={onDraftChange}
                    sessionMessageReferences={sessionMessageReferences}
                    onRemoveSessionMessageReference={handleRemoveSessionMessageReference}
                    onJumpToMessageAnchor={handleJumpToMessageAnchor}
                    onSessionMessageReferencesConsumed={() => setSessionMessageReferences([])}
                  />
                </div>
              </>
            </main>
          </section>

      <div
        className="main-chat-layout__splitter main-chat-layout__splitter--topic no-drag"
        role="separator"
        aria-orientation="vertical"
        aria-label="调整工作台宽度"
        onPointerDown={handleLayoutDragPointerDown}
      />

      <aside className="chat-topic-panel">
        <div className="chat-topic-panel__body">
          <div className="chat-topic-pages" role="tablist" aria-label="工作区页面">
            {sidePanelPages.map((page) => {
              const title = page.type === "home" ? "开始"
                : page.type === "artifacts" ? "产物"
                : page.type === "changes" ? "变更"
                : page.type === "jobs" ? "后台任务"
                : page.type === "terminal" ? page.shellName ?? "终端" : "运行记录";
              return (
                <div key={page.id} className={`chat-topic-pages__item${page.id === activeSidePanelPageId ? " is-active" : ""}`}>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={page.id === activeSidePanelPageId}
                    className="chat-topic-pages__select"
                    onClick={() => setActiveSidePanelPageId(page.id)}
                  >
                    {title}
                    {page.type === "artifacts" && artifactCount > 0 ? <span className="chat-topic-guide__badge">{artifactCount > 99 ? "99+" : artifactCount}</span> : null}
                  </button>
                  <button type="button" className="chat-topic-pages__close" aria-label={`关闭${title}页面`} onClick={() => closeSidePanelPage(page.id)}>
                    <X size={12} strokeWidth={1.8} />
                  </button>
                </div>
              );
            })}
            {!sidePanelPages.some((page) => page.type === "home") ? (
              <button type="button" className="chat-topic-pages__add" aria-label="新建工作区页面" title="新建页面" onClick={addSidePanelPage}>
                <Plus size={16} strokeWidth={1.8} />
              </button>
            ) : null}
          </div>
          {sidePanelTab === "home" ? (
            <div className="chat-topic-guide" aria-label="工作区工具">
              <Compass className="chat-topic-guide__hero" size={48} strokeWidth={1.6} aria-hidden="true" />
              <div className="chat-topic-guide__entries">
                <button type="button" className="chat-topic-guide__entry" onClick={() => openSidePanelPage("artifacts")}>
                  <FolderOpen size={22} strokeWidth={1.8} />
                  <span className="chat-topic-guide__entry-copy"><strong>产物</strong><small>查看本次对话生成的文件和内容</small></span>
                  {artifactCount > 0 ? <span className="chat-topic-guide__badge">{artifactCount > 99 ? "99+" : artifactCount}</span> : null}
                </button>
                <button type="button" className="chat-topic-guide__entry" onClick={() => openSidePanelPage("changes")}>
                  <GitCompareArrows size={22} strokeWidth={1.8} />
                  <span className="chat-topic-guide__entry-copy"><strong>变更</strong><small>查看对话中修改的文件</small></span>
                </button>
                {activeScheduledRun?.task ? (
                  <button type="button" className="chat-topic-guide__entry" onClick={() => openSidePanelPage("runs")}>
                    <Clock3 size={22} strokeWidth={1.8} />
                    <span className="chat-topic-guide__entry-copy"><strong>运行记录</strong><small>查看自动化任务的运行结果</small></span>
                  </button>
                ) : null}
                {hasSessionShellJobs ? (
                  <button type="button" className="chat-topic-guide__entry" onClick={() => openSidePanelPage("jobs")}>
                    <Terminal size={22} strokeWidth={1.8} />
                    <span className="chat-topic-guide__entry-copy"><strong>后台任务</strong><small>查看当前对话中的后台命令</small></span>
                  </button>
                ) : null}
                <TerminalGuide onOpen={(shell) => openSidePanelPage("terminal", {
                  shellPath: shell?.path,
                  shellName: shell?.name === "命令提示符" ? "cmd.exe" : shell?.name,
                })} />
              </div>
            </div>
          ) : null}

          {sidePanelPages.some((page) => page.type === "artifacts") ? (
            <div className="chat-topic-page-content" hidden={sidePanelTab !== "artifacts"}>
            <ArtifactsPanel
              projectId={activeProject?.id ?? null}
              sessionId={activeChatId}
              onJumpToSession={onSelectChat}
              onClose={() => closeSidePanelPage(activeSidePanelPageId)}
            />
            </div>
          ) : null}

          {sidePanelPages.some((page) => page.type === "changes") ? (
            <div className="chat-topic-page-content" hidden={sidePanelTab !== "changes"}>
            <ChangesPanel
              changes={changesEntries}
              onClose={() => closeSidePanelPage(activeSidePanelPageId)}
              onRevert={async (entry) => {
                if (!entry.path) return false;
                try {
                  await invoke("undo_file_edit", { path: entry.path });
                  return true;
                } catch {
                  return false;
                }

              }}
            />
            </div>
          ) : null}

          {sidePanelPages.some((page) => page.type === "jobs") && hasSessionShellJobs ? (
            <div className="chat-topic-page-content" hidden={sidePanelTab !== "jobs"}>
              <ShellJobsPanel key={activeChatId} sessionId={activeChatId} />
            </div>
          ) : null}

          {sidePanelPages.filter((page) => page.type === "terminal").map((page) => (
            <div key={page.id} className="chat-topic-page-content" hidden={page.id !== activeSidePanelPageId}>
              <TerminalPanel
                cwd={activeSessionWorkspace}
                shellPath={page.shellPath}
                active={sidePanelTab === "terminal" && page.id === activeSidePanelPageId}
              />
            </div>
          ))}

          {sidePanelPages.some((page) => page.type === "runs") && activeScheduledRun?.task ? <div className="chat-topic-page-content" hidden={sidePanelTab !== "runs"}>{(() => {
            const task = activeScheduledRun.task;
            const runs = scheduledRunHistory
              .filter((entry) => entry.taskId === task.id)
              .sort((a, b) => b.occurredAt - a.occurredAt);
            const currentRun = activeChatId ? scheduledRunSessionTasks[activeChatId] : undefined;
            const currentRunPersisted = runs.some((entry) => entry.sessionId === activeChatId);
            if (currentRun && !currentRunPersisted && activeChatId) {
              runs.unshift({
                version: 1,
                id: `active:${activeChatId}`,
                taskId: currentRun.taskId,
                scheduledAt: currentRun.scheduledAt,
                occurredAt: currentRun.scheduledAt,
                status: loadingSessionIds.includes(activeChatId) ? "claimed" : "delivered",
                source: currentRun.source,
                sessionId: activeChatId,
              });
            }
            return (
              <div className="chat-topic-panel__section">
                <div className="chat-topic-panel__section-title">
                  <Clock size={13} strokeWidth={1.8} />
                  <span>{task.title} · 运行记录</span>
                  <span className="chat-topic-panel__section-count">{runs.length}</span>
                </div>
                {runs.length === 0 ? (
                  <div className="chat-topic-panel__empty">任务还没有运行记录</div>
                ) : (
                  <div className="chat-topic-panel__list scheduled-run-list">
                    {runs.map((entry) => {
                      const runSession = entry.sessionId ? chatSessions.find((session) => session.id === entry.sessionId) : null;
                      const firstProjectReply = runSession?.messages.find((message) => message.role === "project");
                      const reply = entry.summary ?? firstProjectReply?.content ?? entry.message ?? task.prompt;
                      const canOpen = Boolean(entry.sessionId && chatSessions.some((session) => session.id === entry.sessionId));
                      const isActive = entry.sessionId === activeChatId;
                      const statusLabel = entry.status === "delivered" ? "已完成"
                        : entry.status === "failed" ? "失败"
                        : entry.status === "claimed" ? "处理中"
                        : entry.status === "unknown" ? "待确认" : "已触发";
                      return (
                        <button
                          key={entry.id}
                          type="button"
                          className={`chat-topic-panel__item scheduled-run-item${isActive ? " is-active" : ""}${canOpen ? "" : " is-disabled"}`}
                          disabled={!canOpen}
                          aria-current={isActive ? "true" : undefined}
                          onClick={() => {
                            if (entry.sessionId) onSelectChat(entry.sessionId);
                          }}
                          title={canOpen ? `打开 ${entry.source === "manual" ? "手动" : "定时"}运行会话` : "旧记录未关联独立会话"}
                        >
                          <Clock3 size={13} strokeWidth={1.8} className="chat-topic-panel__item-icon" />
                          <span className="chat-topic-panel__item-copy">
                            <span className="chat-topic-panel__item-title scheduled-run-item__time">
                              {new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(entry.occurredAt)}
                              <em>{entry.source === "manual" ? "手动" : "定时"} · {statusLabel}</em>
                            </span>
                            <span className="chat-topic-panel__item-meta">{truncateQuestionPreview(reply, 52)}</span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })()}</div> : null}
        </div>
      </aside>
        </div>
      </section>

      <CreateProjectDialog
        open={createProjectDialogOpen}
        initialAgentPresetId={pendingAgentPresetId}
        onClose={() => {
          setCreateProjectDialogOpen(false);
          setPendingAgentPresetId(null);
        }}
        onCreate={handleCreateProjectFromDialog}
        onCreateWorkspacePath={onCreateProjectWorkspace}
      />

      <ProjectSettingsDialog
        open={projectSettingsId !== null}
        project={customProjects.find((project) => project.id === projectSettingsId) ?? null}
        onClose={() => setProjectSettingsId(null)}
        onUpdate={onUpdateProject}
      />

      <CreateExpertDialog
        open={creatingExpert}
        editing={editingExpert}
        copying={copyingExpert}
        onClose={() => {
          setCreatingExpert(false);
          setEditingExpert(null);
          setCopyingExpert(null);
        }}
        onCreated={() => setMarketplaceNonce((current) => current + 1)}
      />
    </div>
  );
}
