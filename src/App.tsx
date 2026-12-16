import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, Dispatch, SetStateAction } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import { sendSystemNotification } from "./app/systemNotifications";
import type { Message, ChatAttachment, ChatImage } from "./adapters/types";
import type { ChatSession } from "./chat/types";
import type { PluginManifest } from "./plugins/types";
import { createExpertSessionBinding } from "./chat/expertSession";
import { createDesktopActions } from "./app/desktopActions";
import { modelRegistry } from "./adapters/registry";
import { resolveCurrentModelId, resolveExecutionModelId } from "./chat/modelSelection";
import TitleBar from "./components/TitleBar";
import SettingsWindow from "./components/SettingsWindow";
import MainChatView from "./components/MainChatView";
import CompactWindow from "./components/CompactWindow";
import CompactMenuWindow from "./components/CompactMenuWindow";
import PetThoughtWindow from "./components/PetThoughtWindow";
import { usePromptDialog } from "./components/PromptDialog";
import { ConfirmationDialog } from "./components/ConfirmationDialog";
import { loadCodexPetPackages } from "./app/pets/codexPetStore";
import { getCodexPetViewportSize } from "./app/pets/codexPetSizing";
import type { CodexPetPackage } from "./app/pets/codexPetTypes";
import {
  CHARACTER_SCALE_BASELINE,
  BASIC_SETTINGS_STORAGE_KEY,
  CODEX_PET_LIBRARY_STATE_STORAGE_KEY,
  CURRENT_MODEL_STORAGE_KEY,
  EMPTY_CHAT_STARTERS,
  PET_THOUGHT_WINDOW_LABEL,
  COMPACT_MENU_WINDOW_LABEL,
  omniIconSrc,
  omniSmallIconSrc,
} from "./app/constants";
import {
  hideCompactMenuWindow,
  type CompactMenuWindowAction,
} from "./app/compactMenuWindow";
import type { BasicSettings } from "./app/types";
import { saveBasicSettings } from "./app/settingsStore";
import { bootstrapSqliteStorage, saveSqliteBackedValue } from "./app/sqliteStorage";
import { getPetWindowScale } from "./app/compactPetScale";
import {
  getBasicSettings,
  getCompactWindowSize,
  getCompactQueryViewportSize,
  getExpandedCompactViewportSizeForAppearance,
  getPetCompactViewportSize,
  getPetThoughtAnchorOffset,
  getStoredMainView,
  isCharacterPointerInHitArea,
} from "./app/window";
import { useChatSessions } from "./hooks/useChatSessions";
import { useChatRuntime } from "./hooks/useChatRuntime";
import { useScheduledTasks, type ScheduledReminderActions } from "./hooks/useScheduledTasks";
import { useMainWindowController } from "./hooks/useMainWindowController";
import { useCompactWindowController } from "./hooks/useCompactWindowController";
import { useWindowRoundedCorners } from "./hooks/useWindowRoundedCorners";
import ErrorBoundary from "./components/ErrorBoundary";
import NotificationCenter from "./components/NotificationCenter";
import { reportNotification, resolveNotification } from "./app/notificationStore";
import {
  type CompactAppearance,
  useCompactWindowState,
} from "./hooks/useCompactWindowState";
import { initializePluginRegistry } from "./plugins/registry";
import { useThemeSync } from "./hooks/useThemeSync";
import { formatMessageClipboardText, writeClipboardWithFiles } from "./chat/messageClipboard";
import { DEFAULT_PROJECT_ID, isPendingProjectPlaceholder } from "./chat/storage";
import { readAgentHostRunOutcome, recoverAgentHostSession } from "./app/agentHostRuntime";
import { readBackgroundSubAgent } from "./chat/backgroundSubAgent";
import { resolveSessionWorkspace } from "./chat/sessionWorkspace";
import { createProjectWorkspace, openPath } from "./app/storageApi";
import "./App.css";

const KnowledgeBaseView = lazy(() => import("./components/KnowledgeBaseView"));
const ScheduledTasksView = lazy(() => import("./components/ScheduledTasksView"));

type ComposerDraft = {
  text: string;
  images: ChatImage[];
  /** 非图片类本地文件附件（绝对路径引用）；随草稿一起恢复，发送时清空 */
  attachments: ChatAttachment[];
};

const EMPTY_COMPOSER_DRAFT: ComposerDraft = {
  text: "",
  images: [],
  attachments: [],
};

/** 等待「窗口几何已应用」的兜底时长：超过它就不再等，直接放行气泡渲染。 */
const PET_THOUGHT_VIEWPORT_SETTLE_GRACE_MS = 1200;

function formatShareRole(role: Message["role"]) {
  switch (role) {
    case "project":
      return "项目";
    case "system":
      return "系统";
    case "user":
    default:
      return "用户";
  }
}

function formatSharedChatMarkdown(session: ChatSession) {
  const title = session.title?.trim() || "Omni 会话";
  const exportedAt = new Date().toLocaleString("zh-CN");
  const sections = session.messages.map((message, index) => {
    const roleLabel = formatShareRole(message.role);
    const content = message.content.trim() || "（空消息）";
    const imageLines = (message.images ?? []).map((_, imageIndex) => `[图片 ${imageIndex + 1}]`);
    const sourceLines =
      message.knowledgeContext?.sources?.map((source, sourceIndex) => {
        const title = source.chunkTitle || source.sourceName;
        return `${sourceIndex + 1}. ${title}（${source.collectionName}，score ${source.score.toFixed(2)}）`;
      }) ?? [];
    const sourceBlock = sourceLines.length > 0 ? ["### 知识来源", ...sourceLines].join("\n") : "";
    return [`## ${index + 1}. ${roleLabel}`, content, ...imageLines, sourceBlock].filter(Boolean).join("\n\n");
  });

  return [`# ${title}`, `导出时间：${exportedAt}`, ...sections].join("\n\n");
}

function getSafeCurrentWindow() {
  try {
    return getCurrentWindow();
  } catch {
    return null;
  }
}

const appWindow = getSafeCurrentWindow();
const isCompactWindow = appWindow?.label === "compact";
const isPetThoughtWindow = appWindow?.label === PET_THOUGHT_WINDOW_LABEL;
const isCompactMenuWindow = appWindow?.label === COMPACT_MENU_WINDOW_LABEL;

function App() {
  if (isPetThoughtWindow) {
    return (
      <ErrorBoundary>
        <PetThoughtWindow petSize={getCompactWindowSize("pet", getPetWindowScale())} />
      </ErrorBoundary>
    );
  }

  if (isCompactMenuWindow) {
    return (
      <ErrorBoundary>
        <CompactMenuWindow />
      </ErrorBoundary>
    );
  }

  return (
    <ErrorBoundary>
      <MainApp />
    </ErrorBoundary>
  );
}

function MainApp() {
  useThemeSync(false);
  useWindowRoundedCorners(!isCompactWindow);
  const { openPrompt } = usePromptDialog();
  const [view, setView] = useState<"chat" | "knowledge" | "scheduled-tasks">(getStoredMainView);
  const {
    activeProject,
    activeProjectId,
    activeChatId,
    activeSession,
    addProjectMemory,
    applyUsageToSession,
    bindChatSessionExpert,
    unbindChatSessionExpert,
    projects,
    chatSessions,
    clearProjectMemories,
    commitConversationContext,
    createCustomProjectProfile,
    createDetachedSession,
    createSessionFromMessages,
    createForkedSession,
    deleteProjectProfile,
    deleteProjectMemory,
    deleteChatSession,
    deleteChatSessions,
    getChatSessionById,
    getProjectMemories,
    getRelatedContextForProject,
    groupedChatSessions,
    messages,
    renameChatSession,
    selectProject,
    selectChatSession,
    searchChatSessions,
    setActiveProjectId,
    setActiveChatId,
    setScheduledTasks,
    setMessages,
    scheduledTasks,
    isAutomationReady,
    isStorageHydrated,
    toggleFavoriteChatSession,
    togglePinnedChatSession,
    updateChatSessionMessages,
    updateProjectMemory,
    updateProjectProfile,
  } = useChatSessions({ persist: true, role: isCompactWindow ? "follower" : "owner", isChatVisible: view === "chat" });

  const {
    characterMenuPosition,
    characterScale,
    closeCompactMenuPanels,
    closeCompactMenus,
    compactAppearance,
    compactMenuSide,
    compactSubmenuSide,
    compactQuery,
    compactReply,
    isCompactAppearanceOpen,
    isCompactMenuOpen,
    isCompactModelOpen,
    isCompactQueryOpen,
    isCompactReplyLoading,
    resetCompactFloatingUi,
    petThoughtPlacement,
    petThoughtCount,
    arePetThoughtsCollapsed,
    setCharacterMenuPosition,
    setCharacterScale,
    setCompactAppearance,
    setCompactQuery,
    setCompactReply,
    setCompactMenuSide,
    setCompactSubmenuSide,
    setIsCompactAppearanceOpen,
    setIsCompactMenuOpen,
    setIsCompactModelOpen,
    setIsCompactQueryOpen,
    setIsCompactReplyLoading,
    petThought,
    petThoughtQueue,
    setPetThoughtPlacement,
    setArePetThoughtsCollapsed,
  } = useCompactWindowState({ isCompactWindow });

  const [currentModel, setCurrentModel] = useState("");
  const [openMarketplace, setOpenMarketplace] = useState(false);
  const [scheduledTaskActionRequest, setScheduledTaskActionRequest] = useState<{
    taskId: string;
    action: "edit" | "history" | "delete";
  } | null>(null);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [inputFocusKey, setInputFocusKey] = useState(0);
  const [projectDrafts, setProjectDrafts] = useState<Record<string, ComposerDraft>>({});
  const [inputDraftKey, setInputDraftKey] = useState(0);
  const [basicSettings, setBasicSettings] = useState<BasicSettings>(getBasicSettings);
  const [previousModel, setPreviousModel] = useState<string | null>(null);
  const [openChatMenu, setOpenChatMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [codexPetPackage, setCodexPetPackage] = useState<CodexPetPackage | null>(null);
  const messagesScrollRef = useRef<HTMLDivElement>(null);
  const recoveredHostSessionsRef = useRef(new Set<string>());

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void listen<{ settings: BasicSettings }>("omni-basic-settings-changed", (event) => {
      if (event.payload?.settings) setBasicSettings(event.payload.settings);
    }).then((cleanup) => {
      if (disposed) {
        cleanup();
        return;
      }
      unlisten = cleanup;
    });
    return () => unlisten?.();
  }, []);

  useEffect(() => {
    if (isCompactWindow || !isStorageHydrated || !activeChatId) return;
    if (recoveredHostSessionsRef.current.has(activeChatId)) return;
    const session = getChatSessionById(activeChatId);
    if (!session) return;
    recoveredHostSessionsRef.current.add(activeChatId);

    void recoverAgentHostSession({
      omniSessionId: activeChatId,
      messages: session.messages,
    }).then((messages) => {
      if (messages) {
        updateChatSessionMessages(activeChatId, messages);
      }
    }).catch((error: unknown) => {
      // eslint-disable-next-line no-console
      console.warn("恢复 Agent Host 会话失败", error);
    });
  }, [
    activeChatId,
    getChatSessionById,
    isStorageHydrated,
    updateChatSessionMessages,
  ]);

  useEffect(() => {
    if (isCompactWindow) {
      return;
    }

    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void listen("omni-open-settings", () => setIsSettingsOpen(true)).then((stopListening) => {
      if (cancelled) {
        stopListening();
      } else {
        unlisten = stopListening;
      }
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  const isAnimatedCompactAppearance = compactAppearance === "pet";
  const effectiveCompactScale = compactAppearance === "pet" ? characterScale * CHARACTER_SCALE_BASELINE : 1;
  const compactSize = useMemo(
    () => getCompactWindowSize(compactAppearance, effectiveCompactScale),
    [compactAppearance, effectiveCompactScale]
  );
  // 只关心「有没有想法气泡」这个布尔，而不是 petThought 对象本身：
  // 流式期间 preview 每 66ms 就会产生一个新对象，若把对象塞进 compactViewportSize
  // 的依赖数组，窗口几何 effect 会每秒空转十几次（每次数个 IPC 往返），
  // 把 setSize 的落地时间从几毫秒拖到几百毫秒——气泡在这段时间里被窗口边界裁切，
  // 看起来就是「卡了一下只剩一小块」。
  const hasPetThought = Boolean(petThought);
  const shouldReservePetThoughtSpace =
    compactAppearance === "pet" &&
    (petThoughtCount > 0 || petThoughtQueue.length > 0 || hasPetThought) &&
    !arePetThoughtsCollapsed &&
    !isCompactMenuOpen &&
    !isCompactQueryOpen &&
    !isCompactReplyLoading &&
    !compactReply;
  const compactViewportSize = useMemo(() => {
    if (compactAppearance === "pet") {
      return getPetCompactViewportSize({
        compactSize,
        isCompactMenuOpen,
        isCompactQueryOpen,
        isCompactReplyLoading,
        hasCompactReply: Boolean(compactReply),
        thoughtPlacement: petThoughtPlacement,
        reservePetThoughtSpace: shouldReservePetThoughtSpace,
      });
    }
    if (isCompactQueryOpen && !isCompactReplyLoading && !compactReply) {
      return getCompactQueryViewportSize(compactSize);
    }
    if (isCompactQueryOpen || isCompactReplyLoading || compactReply) {
      return getExpandedCompactViewportSizeForAppearance(compactAppearance, effectiveCompactScale, {
        includeReply: Boolean(isCompactReplyLoading || compactReply),
        includeHorizontalPanel: false,
      });
    }
    return null;
  }, [
    compactAppearance,
    compactReply,
    compactSize.height,
    compactSize.width,
    effectiveCompactScale,
    hasPetThought,
    isCompactMenuOpen,
    isCompactQueryOpen,
    isCompactReplyLoading,
    petThoughtCount,
    petThoughtQueue.length,
    petThoughtPlacement,
    shouldReservePetThoughtSpace,
  ]);

  // 宠物视口偏移由 useCompactWindowController 内部在窗口几何（位置/大小）更新完成后
  // 才提交（committedPetOffset），避免菜单展开/收起时的那一帧跳变。

  const availableModels = modelRegistry.getAvailableModels();
  const availableModelIdsKey = availableModels.map((model) => model.id).join("\n");
  const hasModels = availableModels.length > 0;
  const visibleMessages = messages;
  const activeComposerDraft = projectDrafts[activeProjectId] ?? EMPTY_COMPOSER_DRAFT;
  const relatedContextQuery = useMemo(() => {
    const latestUserMessage = [...visibleMessages].reverse().find((message) => message.role === "user")?.content ?? "";
    return latestUserMessage.trim();
  }, [visibleMessages]);

  const updateProjectDraft = useCallback((projectId: string, updater: (draft: ComposerDraft) => ComposerDraft) => {
    setProjectDrafts((current) => {
      const previousDraft = current[projectId] ?? EMPTY_COMPOSER_DRAFT;
      const nextDraft = updater(previousDraft);
      const hasSameText = previousDraft.text === nextDraft.text;
      const hasSameImages =
        previousDraft.images.length === nextDraft.images.length &&
        previousDraft.images.every((image, index) => image.src === nextDraft.images[index].src);
      const hasSameAttachments =
        previousDraft.attachments.length === nextDraft.attachments.length &&
        previousDraft.attachments.every((attachment, index) => attachment.path === nextDraft.attachments[index].path);

      if (hasSameText && hasSameImages && hasSameAttachments) {
        return current;
      }

      if (!nextDraft.text && nextDraft.images.length === 0 && nextDraft.attachments.length === 0) {
        if (!(projectId in current)) {
          return current;
        }
        const { [projectId]: _removed, ...rest } = current;
        return rest;
      }

      return {
        ...current,
        [projectId]: {
          text: nextDraft.text,
          images: [...nextDraft.images],
          attachments: [...nextDraft.attachments],
        },
      };
    });
  }, []);

  const setInputDraft = useCallback<Dispatch<SetStateAction<string>>>(
    (value) => {
      updateProjectDraft(activeProjectId, (draft) => ({
        ...draft,
        text: typeof value === "function" ? value(draft.text) : value,
      }));
    },
    [activeProjectId, updateProjectDraft]
  );

  const setInputDraftImages = useCallback<Dispatch<SetStateAction<ChatImage[]>>>(
    (value) => {
      updateProjectDraft(activeProjectId, (draft) => ({
        ...draft,
        images: typeof value === "function" ? value(draft.images) : value,
      }));
    },
    [activeProjectId, updateProjectDraft]
  );

  const handleComposerDraftChange = useCallback(
    (text: string, images: ChatImage[], attachments: ChatAttachment[]) => {
      updateProjectDraft(activeProjectId, () => ({
        text,
        images,
        attachments,
      }));
    },
    [activeProjectId, updateProjectDraft]
  );

  /** 跳到对话框：预填草稿并聚焦输入框（draftSignal/focusSignal 递增触发 ChatInput 应用）。 */
  const handleJumpToChat = useCallback(
    (text: string) => {
      updateProjectDraft(activeProjectId, () => ({
        text,
        images: [],
        attachments: [],
      }));
      setInputDraftKey((key) => key + 1);
      setInputFocusKey((key) => key + 1);
    },
    [activeProjectId, updateProjectDraft]
  );

  const handleSummonExpert = useCallback((manifest: PluginManifest) => {
    const binding = createExpertSessionBinding(manifest);
    if (!binding) return;
    setView("chat");
    createSessionFromMessages([], activeProjectId, binding, { draft: true });
    setInputFocusKey((key) => key + 1);
  }, [activeProjectId, createSessionFromMessages]);

  useEffect(() => {
    saveSqliteBackedValue("omni_main_view", view);
  }, [view]);

  const handleModelChange = useCallback((modelId: string) => {
    setCurrentModel((current) => {
      if (current && current !== modelId) {
        setPreviousModel(current);
      }
      return modelId;
    });
    modelRegistry.setCurrentModel(modelId);
    saveSqliteBackedValue(CURRENT_MODEL_STORAGE_KEY, modelId);
  }, []);

  useEffect(() => {
    const resolvedModel = resolveCurrentModelId({
      savedModelId: currentModel,
      registryModelId: modelRegistry.getCurrentModel(),
      availableModels,
    });

    if (resolvedModel === currentModel) {
      return;
    }

    setCurrentModel(resolvedModel);
    modelRegistry.setCurrentModel(resolvedModel);
    if (resolvedModel) {
      saveSqliteBackedValue(CURRENT_MODEL_STORAGE_KEY, resolvedModel);
    }
  }, [availableModelIdsKey, currentModel]);

  const updateBasicSettings = useCallback((patch: Partial<BasicSettings>) => {
    setBasicSettings((current) => {
      const next = { ...current, ...patch };
      saveBasicSettings(BASIC_SETTINGS_STORAGE_KEY, next);
      return next;
    });
  }, []);

  const getProjectById = useCallback(
    (projectId: string) => projects.find((project) => project.id === projectId) ?? null,
    [projects],
  );

  const getProjectLabel = useCallback(
    (projectId: string) => getProjectById(projectId)?.title,
    [getProjectById],
  );

  const {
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
    followUpInputs,
    runScheduledSessionTurn,
    handleStop,
    handleSubmitEditedUserMessage,
    handleUseEmptyPrompt,
    loadingSessionIds,
    taskRuntimeState,
    resolvedActiveProject,
    defaultWorkspacePath,
    setEditingMessageIndex,
    setError,
  } = useChatRuntime({
    activeChatId,
    activeProject,
    availableModels,
    messages,
    applyUsageToSession,
    bindChatSessionExpert,
    commitConversationContext,
    createDetachedSession,
    createSessionFromMessages,
    currentModel,
    getProjectById,
    getRelatedContextForProject,
    getChatSessionById,
    searchChatSessions,
    setActiveProjectId,
    setActiveChatId,
    setInputDraft,
    setInputDraftImages,
    setInputDraftKey,
    setMessages,
    setOpenChatMenu,
    updateChatSessionMessages,
    onScheduledTaskUpsert: (task) => {
      setScheduledTasks((current) => {
        if (current.some((item) => item.id === task.id)) {
          return current.map((item) => (item.id === task.id
            ? {
                ...task,
                modelId: item.modelId ?? task.modelId,
                projectId: task.sessionId ? (task.projectId ?? item.projectId) : (item.projectId ?? task.projectId),
                createdAt: item.createdAt,
                lastRunAt: item.lastRunAt,
              }
            : item));
        }
        return [{ ...task, createdAt: Date.now() }, ...current];
      });
    },
    isCompactWindow,
    view,
  });

  const relatedContext = useMemo(
    () => getRelatedContextForProject(relatedContextQuery),
    [getRelatedContextForProject, relatedContextQuery]
  );
  const activeExecutionModel = resolveExecutionModelId({
    projectModelId: activeProject?.defaultModelId,
    currentModelId: currentModel,
    availableModels,
  });

  const { handleOpenCompact, handleRestoreMain } = useMainWindowController({
    basicSettings,
    compactAppearance,
    effectiveCompactScale,
    isCompactWindow,
    messages,
    messagesScrollRef,
    previousModel,
    setBasicSettings,
    setCurrentModel,
    setInputDraft,
    setInputDraftImages,
    setInputDraftKey,
    setInputFocusKey,
    setView,
    view,
    onModelChange: handleModelChange,
  });

  const compactController = useCompactWindowController({
    basicSettings,
    characterScale,
    closeCompactMenuPanels,
    closeCompactMenus,
    compactAppearance,
    compactMenuSide,
    compactSubmenuSide,
    compactQuery,
    compactReply,
    compactSize,
    compactViewportSize,
    petThought,
    petThoughtQueue,
    petThoughtCount,
    petThoughtPlacement,
    arePetThoughtsCollapsed,
    currentModel,
    isCompactAppearanceOpen,
    isCompactMenuOpen,
    isCompactModelOpen,
    isCompactQueryOpen,
    isCompactReplyLoading,
    isCompactWindow,
    onRestoreMain: handleRestoreMain,
    resetCompactFloatingUi,
    setCharacterMenuPosition,
    setCharacterScale,
    setCompactAppearance,
    setCompactQuery,
    setCompactReply,
    setCompactMenuSide,
    setCompactSubmenuSide,
    setCurrentModel,
    setIsCompactAppearanceOpen,
    setIsCompactMenuOpen,
    setIsCompactModelOpen,
    setIsCompactQueryOpen,
    setIsCompactReplyLoading,
    setPetThoughtPlacement,
    chatSessions,
    activeProjectId,
    createSessionFromMessages,
    updateChatSessionMessages,
  });

  // 内联气泡的显示门控：等窗口几何（位置 + 大小）真正落地后再渲染。
  //
  // 时序问题是这样的：petThought 数据到达的那一帧，React 就会把气泡挂上去，
  // 而 Tauri 的 setPosition/setSize 是异步 IPC —— 此时窗口还停在宠物本体尺寸，
  // 250px 宽的气泡会被窗口边界物理裁成一条残片，几帧后才恢复正常。
  // committedPetOffset 只在窗口几何更新完成后才追上目标偏移，正好可以作为
  // 「几何已应用」的信号：两者一致才放行气泡。
  //
  // 兜底：拖拽等场景会让几何更新被提前 return 跳过，若一直不自愈就超时放行，
  // 宁可退回旧行为也不能让气泡永久不显示。
  const petThoughtViewportOffset = useMemo(
    () =>
      shouldReservePetThoughtSpace && compactViewportSize
        ? getPetThoughtAnchorOffset(compactViewportSize, compactSize)
        : { x: 0, y: 0 },
    [compactSize, compactViewportSize, shouldReservePetThoughtSpace]
  );
  const isPetThoughtViewportSettled =
    compactController.committedPetOffset.x === petThoughtViewportOffset.x &&
    compactController.committedPetOffset.y === petThoughtViewportOffset.y;
  const [isPetThoughtViewportGraceElapsed, setIsPetThoughtViewportGraceElapsed] = useState(false);
  useEffect(() => {
    // 只在「确实要为本轮气泡撑大窗口」时才倒计时；收起态（不需要预留空间）直接复位，
    // 否则倒计时会在收起期间被耗尽，等用户再展开时门控就失效了。
    if (!shouldReservePetThoughtSpace || isPetThoughtViewportSettled) {
      setIsPetThoughtViewportGraceElapsed(false);
      return;
    }
    const timer = window.setTimeout(
      () => setIsPetThoughtViewportGraceElapsed(true),
      PET_THOUGHT_VIEWPORT_SETTLE_GRACE_MS
    );
    return () => window.clearTimeout(timer);
  }, [isPetThoughtViewportSettled, shouldReservePetThoughtSpace]);
  // 收起态 / 无气泡时不门控：那时气泡靠 max-height 动画收起，挡掉会让动画跳变。
  const canRenderPetThoughtBubbles =
    !shouldReservePetThoughtSpace || isPetThoughtViewportSettled || isPetThoughtViewportGraceElapsed;

  const displayCompactSize =
    compactAppearance === "pet" && typeof compactController.previewCharacterScale === "number"
      ? getCompactWindowSize(compactAppearance, compactController.previewCharacterScale * CHARACTER_SCALE_BASELINE)
      : compactSize;
  const compactStyle = useMemo<CSSProperties>(() => {
    const buttonSize =
      isAnimatedCompactAppearance ? Math.max(26, Math.round(displayCompactSize.width * 0.36)) : Math.max(30, displayCompactSize.height - 24);
    const iconSize =
      isAnimatedCompactAppearance ? Math.max(14, Math.round(buttonSize * 0.48)) : Math.max(14, Math.round(buttonSize * 0.5));
    const characterReplyGap = Math.min(108, Math.max(40, Math.round(displayCompactSize.width * 0.3)));
    const compactGap = isAnimatedCompactAppearance ? Math.max(4, Math.round(displayCompactSize.width * 0.04)) : 8;
    const compactPadding =
      isAnimatedCompactAppearance
        ? Math.max(3, Math.round(displayCompactSize.width * 0.03))
        : 8;
    const inlineBarWidth = isAnimatedCompactAppearance ? displayCompactSize.width : buttonSize * 2 + compactGap + compactPadding * 2;
    const minCompactBarWidth = compactAppearance === "compact" ? 96 : 104;
    const minCompactBarHeight = compactAppearance === "compact" ? 48 : 54;
    const compactPetViewportSize = getCodexPetViewportSize(displayCompactSize);
    const compactCharacterSize = compactPetViewportSize.height;
    return {
      "--compact-bar-width": `${Math.max(minCompactBarWidth, inlineBarWidth)}px`,
      "--compact-bar-height": `${Math.max(minCompactBarHeight, buttonSize + compactPadding * 2)}px`,
      "--compact-button-size": `${buttonSize}px`,
      "--compact-button-icon-size": `${iconSize}px`,
      "--compact-gap": `${compactGap}px`,
      "--compact-padding": `${compactPadding}px`,
      "--compact-character-size": `${compactCharacterSize}px`,
      "--compact-character-reply-gap": `${characterReplyGap}px`,
      "--pet-viewport-offset-x": `${compactController.committedPetOffset.x}px`,
      "--pet-viewport-offset-y": `${compactController.committedPetOffset.y}px`,
    } as CSSProperties;
  }, [
    compactViewportSize,
    displayCompactSize.height,
    displayCompactSize.width,
    isAnimatedCompactAppearance,
    compactAppearance,
    compactController.committedPetOffset.x,
    compactController.committedPetOffset.y,
    petThoughtPlacement,
  ]);

  const lastMessage = visibleMessages[visibleMessages.length - 1];
  // 「占位中」必须严格等价于「这一轮真的什么都还没有」：正文、思考链、工具步骤三者皆空。
  // 判据抽到 chat/storage 的 isPendingProjectPlaceholder，与落盘清理 stripPendingPlaceholder
  // 共用同一份实现——历史上这条规则在这里和 storage.ts 各写了一份、只修了这里，
  // 导致 storage 侧把「已渲染出工具调用、正文还没开始」的回合当成空占位整条删除。
  const hasPendingProjectPlaceholder = isPendingProjectPlaceholder(lastMessage);
  const isActiveSessionLoading = Boolean((activeChatId && loadingSessionIds.includes(activeChatId)) || hasPendingProjectPlaceholder);
  const isStreaming = Boolean(isActiveSessionLoading && lastMessage?.role === "project");

  const handleCopyMessage = useCallback(async (message: Message) => {
    const text = formatMessageClipboardText(message);
    const filePaths = (message.attachments ?? [])
      .map((attachment) => attachment.path)
      .filter((path): path is string => Boolean(path));
    const clipboardImages = (message.images ?? []).map((image) => ({
      name: image.name ?? null,
      src: image.src,
    }));

    await writeClipboardWithFiles(text, filePaths, clipboardImages);
  }, []);

  useEffect(() => {
    let cancelled = false;

    void bootstrapSqliteStorage([
      "omni_installed_plugins",
      "omni_expert_drafts_v1",
      "omni_expert_library_v1",
      "omni_workbuddy_expert_catalog_v1",
      "omni_expert_teams_v1",
    ]).then(() => {
      if (cancelled) return;
      initializePluginRegistry();
      // Restore enabled, trusted connectors only after the persisted registry snapshot is ready.
      void import("./plugins/mcp").then((module) => {
        if (!cancelled) return module.syncMcpConnectors();
        return undefined;
      });
    });

    const syncActivePet = async () => {
      try {
        const payload = await loadCodexPetPackages();
        if (cancelled) return;
        const rawState = typeof window === "undefined" ? null : localStorage.getItem(CODEX_PET_LIBRARY_STATE_STORAGE_KEY);
        const persistedActivePetId = rawState ? (JSON.parse(rawState) as { activePetId?: string | null }).activePetId ?? null : null;
        const active =
          payload.packages.find((pet) => pet.id === persistedActivePetId) ??
          payload.packages.find((pet) => pet.id === payload.activePetId) ??
          payload.packages[0] ??
          null;
        setCodexPetPackage(active);
      } catch {
        if (!cancelled) {
          setCodexPetPackage(null);
        }
      }
    };

    void syncActivePet();

    const onStorage = (event: StorageEvent) => {
      if (!event.key || event.key === CODEX_PET_LIBRARY_STATE_STORAGE_KEY) {
        void syncActivePet();
      }
    };

    window.addEventListener("storage", onStorage);

    return () => {
      cancelled = true;
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const handleSelectChat = useCallback(
    (sessionId: string) => {
      if (sessionId === activeChatId) {
        return;
      }
      const session = selectChatSession(sessionId);
      if (!session) {
        return;
      }
      setError(null);
      setEditingMessageIndex(null);
    },
    [activeChatId, selectChatSession, setEditingMessageIndex, setError]
  );

  const handleRenameChat = useCallback(
    async (session: { id: string; title: string }) => {
      const values = await openPrompt({
        title: "\u91cd\u547d\u540d\u4f1a\u8bdd",
        description: "\u4fee\u6539\u5f53\u524d\u4f1a\u8bdd\u540d\u79f0\u540e\u4f1a\u7acb\u5373\u4fdd\u5b58\u3002",
        confirmLabel: "\u4fdd\u5b58",
        fields: [
          {
            label: "\u4f1a\u8bdd\u540d\u79f0",
            defaultValue: session.title,
            placeholder: "\u8bf7\u8f93\u5165\u4f1a\u8bdd\u540d\u79f0",
            autoFocus: true,
          },
        ],
      });
      const nextTitle = values?.[0]?.trim();
      if (!nextTitle) {
        return;
      }
      renameChatSession(session.id, nextTitle);
      setOpenChatMenu(null);
    },
    [openPrompt, renameChatSession]
  );

  const handleToggleFavoriteChat = useCallback((session: { id: string }) => {
    toggleFavoriteChatSession(session.id);
  }, [toggleFavoriteChatSession]);

  const handleTogglePinChat = useCallback((session: { id: string }) => {
    togglePinnedChatSession(session.id);
  }, [togglePinnedChatSession]);

  const handleForkChatFromOutline = useCallback(
    async (sourceSessionId: string, turn: number, messages: Message[]) => {
      const session = await createForkedSession({
        sourceSessionId,
        messages,
        turn,
      });
      selectChatSession(session.id);
      setError(null);
      setEditingMessageIndex(null);
      return session;
    },
    [createForkedSession, selectChatSession, setEditingMessageIndex, setError],
  );

  const handleShareChat = useCallback(async (session: ChatSession) => {
    const text = formatSharedChatMarkdown(session);
    await navigator.clipboard.writeText(text);
    setOpenChatMenu(null);
  }, []);

  const handleDeleteChat = useCallback(
    (session: { id: string }) => {
      deleteChatSession(session.id);
      if (session.id === activeChatId) {
        setError(null);
        setEditingMessageIndex(null);
      }
      setOpenChatMenu(null);
    },
    [activeChatId, deleteChatSession, setEditingMessageIndex, setError]
  );

  const desktopActions = useMemo(
    () =>
      createDesktopActions({
        onNewChat: handleNewChat,
        onRestoreMain: handleRestoreMain,
        onNotify: async (title, body) => {
          console.info("[scheduled-notify]", title, body);
        },
      }),
    [handleNewChat, handleRestoreMain]
  );

  const scheduledReminderActions = useMemo<ScheduledReminderActions>(() => ({
    ...desktopActions,
    sendSystemNotification,
    runScheduledSessionTurn: async (sessionId, prompt, taskOptions) => {
      return await runScheduledSessionTurn(sessionId, prompt, { ...taskOptions, background: true, scheduledTaskRun: true });
    },
    readScheduledRunOutcome: readAgentHostRunOutcome,
    createScheduledRunSession: (input) => {
      const taskSession = input.taskSessionId ? getChatSessionById(input.taskSessionId) : null;
      const projectId = input.projectId ?? taskSession?.projectId ?? DEFAULT_PROJECT_ID;
      const occurred = new Intl.DateTimeFormat("zh-CN", {
        month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
      }).format(input.scheduledAt);
      const title = `${input.taskTitle} · ${occurred}`;
      if (input.source === "scheduled") return createDetachedSession(projectId, title).id;
      const session = createSessionFromMessages([], projectId);
      renameChatSession(session.id, title);
      return session.id;
    },
    async openSessionReminder(sessionId: string, draft: string) {
      if (!getChatSessionById(sessionId)) throw new Error("提醒指定的会话已被删除");
      await handleRestoreMain(true);
      const session = selectChatSession(sessionId);
      if (!session) throw new Error("无法打开提醒指定的会话");
      updateProjectDraft(session.projectId, (current) => ({ ...current, text: draft, images: [] }));
      setInputDraftKey((value) => value + 1);
    },
  }), [createDetachedSession, createSessionFromMessages, desktopActions, getChatSessionById, handleRestoreMain, renameChatSession, runScheduledSessionTurn, selectChatSession, setInputDraftKey, updateProjectDraft]);

  const scheduledReminderState = useScheduledTasks({
    scheduledTasks,
    setScheduledTasks,
    desktopActions: scheduledReminderActions,
    isOwner: !isCompactWindow,
    ready: isAutomationReady,
  });

  const reportedReminderIssuesRef = useRef<Record<string, string>>({});
  useEffect(() => {
    const previous = reportedReminderIssuesRef.current;
    const current = Object.fromEntries(Object.entries(scheduledReminderState.issues).map(([taskId, issue]) => [taskId, JSON.stringify(issue)]));
    Object.entries(scheduledReminderState.issues).forEach(([taskId, issue]) => {
      if (previous[taskId] === current[taskId]) return;
      const task = scheduledTasks.find((candidate) => candidate.id === taskId);
      reportNotification({
        id: `reminder:${taskId}`,
        source: "reminder",
        subject: taskId,
        title: issue.code === "storage" ? "定时任务记录保存失败" : issue.code === "invalid" ? "定时任务配置无效" : issue.code === "unavailable" ? "定时提醒暂不可用" : "定时提醒未确认完成",
        message: `${task?.title ?? "定时任务"}：${issue.message}`,
        detail: `任务：${task?.title ?? taskId}\n错误类型：${issue.code}\n${issue.message}${issue.slotKey ? `\n计划时间：${issue.slotKey}` : ""}`,
      });
    });
    Object.keys(previous).forEach((taskId) => {
      if (!current[taskId]) resolveNotification(`reminder:${taskId}`);
    });
    reportedReminderIssuesRef.current = current;
  }, [scheduledReminderState.issues, scheduledTasks]);

  const notificationControls = <>
    <NotificationCenter
      issues={scheduledReminderState.issues}
      onRetryReminder={scheduledReminderState.retryReminder}
      onOpenWorkspace={openPath}
      onOpenTask={(taskId) => {
        setScheduledTaskActionRequest({ taskId, action: "history" });
        setView("scheduled-tasks");
      }}
    />
    <TitleBar inline onMinimizeToCompact={handleOpenCompact} minimizeBehavior={basicSettings.minimizeBehavior} />
  </>;

  useEffect(() => {
    if (!isCompactWindow) {
      return;
    }

    let unlisten: (() => void) | undefined;
    let disposed = false;
    let lastActionAt = 0;
    void listen<CompactMenuWindowAction>("omni-compact-menu-action", (event) => {
      const action = event.payload;
      if (!action || typeof action !== "object") {
        return;
      }
      if (action.type !== "close" && action.type !== "update-basic-settings") {
        lastActionAt = Date.now();
      }

      switch (action.type) {
        case "appearance":
          compactController.handleCompactAppearanceChange(action.appearance);
          break;
        case "external-chat": {
          const entry = action.entry;
          void compactController.handleOpenExternalChat(entry).then(() => {
            resolveNotification(`chat-entry:${entry.id}`);
          }).catch((error) => {
            console.error("[Omni] 聊天入口打开失败", error);
            reportNotification({
              id: `chat-entry:${entry.id}`,
              source: "chat-entry",
              subject: "聊天入口",
              title: `无法打开“${entry.title}”`,
              message: "Omni 内嵌窗口打开失败。",
              detail: `网址：${entry.url ?? "无"}\n${error instanceof Error ? error.message : String(error)}`,
            });
          });
          break;
        }
        case "settings":
          closeCompactMenus();
          void desktopActions.openSettings();
          break;
        case "scale-reset":
          compactController.handleCompactScaleReset();
          break;
        case "update-basic-settings":
          updateBasicSettings(action.patch);
          break;
        case "close":
          if (lastActionAt && Date.now() - lastActionAt < 1000) {
            lastActionAt = 0;
            return;
          }
          lastActionAt = 0;
          closeCompactMenus();
          break;
      }
    }).then((cleanup) => {
      if (disposed) {
        cleanup();
        return;
      }
      unlisten = cleanup;
    });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [
    closeCompactMenus,
    compactController.handleCompactAppearanceChange,
    compactController.handleCompactScaleReset,
    compactController.handleOpenExternalChat,
    desktopActions.openSettings,
    isCompactWindow,
    updateBasicSettings,
  ]);

  useEffect(() => {
    if (!isCompactWindow || isCompactMenuOpen) {
      return;
    }
    void hideCompactMenuWindow();
  }, [isCompactMenuOpen, isCompactWindow]);

  if (isCompactWindow) {
    return (
      <CompactWindow
        appearanceOptions={compactController.appearanceOptions}
        basicSettings={basicSettings}
        menuPosition={characterMenuPosition}
        codexPetPackage={codexPetPackage}
        characterScale={characterScale}
        compactAppearance={compactAppearance as CompactAppearance}
        compactQuery={compactQuery}
        compactReply={compactReply}
        petThought={petThought}
        petThoughtQueue={petThoughtQueue}
        petThoughtCount={petThoughtCount}
        petThoughtPlacement={petThoughtPlacement}
        arePetThoughtsCollapsed={arePetThoughtsCollapsed}
        canRenderPetThoughtBubbles={canRenderPetThoughtBubbles}
        compactSize={displayCompactSize}
        compactStyle={compactStyle}
        entries={compactController.entries}
        isCompactAppearanceOpen={isCompactAppearanceOpen}
        isCompactMenuOpen={isCompactMenuOpen}
        isCompactModelOpen={isCompactModelOpen}
        compactMenuSide={compactMenuSide}
        visibleCompactMenuSide={compactController.visibleCompactMenuSide}
        compactSubmenuSide={compactSubmenuSide}
        isCompactQueryOpen={isCompactQueryOpen}
        isNormalCompactGeometryReady={compactController.isNormalCompactGeometryReady}
        isCompactReplyLoading={isCompactReplyLoading}
        isCharacterDragging={compactController.isCharacterDragging}
        previewCharacterScale={compactController.previewCharacterScale}
        characterDragMotion={compactController.characterDragMotion}
        omniSmallIconSrc={omniSmallIconSrc}
        onCharacterContextMenu={compactController.handleCharacterContextMenu}
        onCharacterPointerDown={compactController.handleCharacterPointerDown}
        onCharacterPointerMove={compactController.handleCharacterPointerMove}
        onCharacterPointerUp={compactController.handleCharacterPointerUp}
        onPetPointerDown={compactController.handlePetPointerDown}
        onPetPointerMove={compactController.handlePetPointerMove}
        onPetPointerUp={compactController.handlePetPointerUp}
        onCancelCompactMenuClose={compactController.cancelCompactMenuClose}
        onCloseCompactMenu={(reason) => compactController.closeCompactMenu(undefined, reason)}
        onCloseCompactMenuNow={compactController.closeCompactMenuNow}
        onCompactAppearanceChange={compactController.handleCompactAppearanceChange}
        onCompactDrag={compactController.handleCompactDrag}
        onCompactQuerySubmit={compactController.handleCompactQuerySubmit}
        onCompactScaleReset={compactController.handleCompactScaleReset}
        onCompactWheel={compactController.handleCompactWheel}
        onOpenCompactMenu={compactController.openCompactMenu}
        onOpenCompactQuery={compactController.handleOpenCompactQuery}
        onOpenExternalChat={compactController.handleOpenExternalChat}
        onPetPrimaryClick={compactController.handlePetPrimaryClick}
        onIsPetClickSuppressed={compactController.shouldSuppressPetClick}
        onOpenSettingsFromCompact={desktopActions.openSettings}
        onPointerHitTest={isCharacterPointerInHitArea}
        onSetCompactQuery={setCompactQuery}
        onSetCompactReply={setCompactReply}
        onSetArePetThoughtsCollapsed={setArePetThoughtsCollapsed}
        onUpdateBasicSettings={updateBasicSettings}
        onSetIsCompactAppearanceOpen={setIsCompactAppearanceOpen}
        onSetIsCompactModelOpen={setIsCompactModelOpen}
        onSetIsCompactQueryOpen={setIsCompactQueryOpen}
        onSetIsCompactReplyLoading={setIsCompactReplyLoading}
      />
    );
  }

  return (
    <div className="app-shell glass flex flex-col h-screen w-screen overflow-hidden">
      {view === "chat" ? (
        <MainChatView
          activeProject={resolvedActiveProject ?? activeProject}
          activeProjectId={activeProjectId}
          activeChatId={activeChatId}
          activeSession={activeSession}
          projects={projects}
          availableModels={availableModels}
          currentModel={currentModel}
          editingMessageIndex={editingMessageIndex}
          emptyChatStarters={EMPTY_CHAT_STARTERS}
          error={error}
          groupedChatSessions={groupedChatSessions}
          chatSessions={chatSessions}
          hasModels={hasModels}
          executionModel={activeExecutionModel}
          inputDraft={activeComposerDraft.text}
          inputDraftImages={activeComposerDraft.images}
          inputDraftAttachments={activeComposerDraft.attachments}
          inputDraftKey={inputDraftKey}
          inputDraftScopeKey={activeProjectId}
          inputFocusKey={inputFocusKey}
          isLoading={isActiveSessionLoading}
          loadingSessionIds={loadingSessionIds}
          taskHistory={taskRuntimeState.history}
          defaultWorkspacePath={defaultWorkspacePath}
          isSendBlocked={!hasModels}
          isStreaming={isStreaming}
          relatedContext={relatedContext}
          projectMemories={activeProject ? getProjectMemories(activeProject.id) : []}
          messages={visibleMessages}
          followUpInputs={isActiveSessionLoading ? followUpInputs : undefined}
          messagesScrollRef={messagesScrollRef}
          omniIconSrc={omniIconSrc}
          openChatMenu={openChatMenu}
          windowControls={notificationControls}
          onCancelEditUserMessage={handleCancelEditUserMessage}
          onClearChat={handleClearChat}
          onCopyMessage={handleCopyMessage}
          onDeleteChat={handleDeleteChat}
          onEditUserMessage={handleEditUserMessage}
          onModelChange={handleModelChange}
          onUnbindSessionExpert={() => {
            if (activeChatId) unbindChatSessionExpert(activeChatId);
          }}
          onNewChat={handleNewChat}
          onNewChatInProject={handleNewChatInProject}
          onCreateCustomProject={createCustomProjectProfile}
          onCreateProjectWorkspace={(title) => createProjectWorkspace(title, basicSettings.spaceStorageRootPath)}
          onAddProjectMemory={addProjectMemory}
          onClearProjectMemories={clearProjectMemories}
          onDeleteProject={deleteProjectProfile}
          onDeleteProjectMemory={deleteProjectMemory}
          onUpdateProjectMemory={updateProjectMemory}
          onRegenerateMessage={handleRegenerateMessage}
          onReplaceSessionMessages={(nextMessages, compactionTrace) => {
            if (activeChatId) {
              updateChatSessionMessages(activeChatId, nextMessages, { compactionTrace });
            }
          }}
          onRenameChat={handleRenameChat}
          onSelectProject={selectProject}
          onSelectChat={handleSelectChat}
          onUpdateProject={updateProjectProfile}
          onSend={handleSend}
          onCancelPendingInput={handleRemovePendingAgentHostInput}
          onUpdateComposerQueue={handleUpdateComposerQueue}
          busyEnterBehavior={basicSettings.busyEnterBehavior}
          supportsGenerationInput
          onSetOpenChatMenu={setOpenChatMenu}
          onSettingsOpen={desktopActions.openSettings}
          onShareChat={handleShareChat}
          onStop={handleStop}
          onSubmitEditedUserMessage={handleSubmitEditedUserMessage}
          onToggleFavoriteChat={handleToggleFavoriteChat}
          onTogglePinChat={handleTogglePinChat}
          onForkFromOutline={handleForkChatFromOutline}
          onUsePromptDraft={handleUseEmptyPrompt}
          onSummonExpert={handleSummonExpert}
          onDraftChange={handleComposerDraftChange}
          onJumpToChat={handleJumpToChat}
          onOpenKnowledge={() => setView("knowledge")}
          onOpenBackgroundSession={(runId) => {
            const run = readBackgroundSubAgent(runId);
            if (run) handleSelectChat(run.childSessionId);
          }}
          getProjectLabel={getProjectLabel}
          onOpenScheduledTasks={() => setView("scheduled-tasks")}
          scheduledTasks={scheduledTasks}
          scheduledRunningTaskIds={scheduledReminderState.runningTaskIds}
          onScheduledTaskAction={(taskId, action) => {
            if (action === "run") {
              void scheduledReminderState.runNow(taskId);
            } else if (action === "toggle") {
              setScheduledTasks((current) => current.map((task) => task.id === taskId
                ? { ...task, enabled: !task.enabled, updatedAt: Date.now() } : task));
            } else if (action !== "history") {
              setScheduledTaskActionRequest({ taskId, action });
              setView("scheduled-tasks");
            }
          }}
          scheduledRunHistory={Object.values(scheduledReminderState.history)}
          scheduledRunSessionIds={scheduledReminderState.runSessionIds}
          scheduledRunSessionTasks={scheduledReminderState.runSessionTasks}
          openMarketplace={openMarketplace}
          onMarketplaceChange={setOpenMarketplace}
        />
      ) : view === "knowledge" ? (
        <Suspense
          fallback={
            <div className="omni-view-loading">
              <span>正在打开知识库...</span>
            </div>
          }
        >
          <KnowledgeBaseView
            onBackToChat={() => setView("chat")}
            onOpenMarketplace={() => {
              setOpenMarketplace(true);
              setView("chat");
            }}
            onOpenScheduledTasks={() => setView("scheduled-tasks")}
            onSettingsOpen={desktopActions.openSettings}
            windowControls={notificationControls}
          />
        </Suspense>
      ) : (
        <Suspense fallback={<div className="omni-view-loading"><span>正在打开定时任务...</span></div>}>
          <ScheduledTasksView
            taskActionRequest={scheduledTaskActionRequest}
            onTaskActionHandled={() => setScheduledTaskActionRequest(null)}
            tasks={scheduledTasks}
            deliveries={scheduledReminderState.deliveries}
            runningTaskIds={scheduledReminderState.runningTaskIds}
            history={Object.values(scheduledReminderState.history)}
            issues={scheduledReminderState.issues}
            onRetry={(taskId) => { void scheduledReminderState.retryReminder(taskId); }}
            onDeleteTaskRecords={(taskId) => scheduledReminderState.deleteTaskRecords(taskId, async (removed) => {
              const taskSessionId = scheduledTasks.find((task) => task.id === taskId)?.sessionId;
              await deleteChatSessions([...new Set([
                ...(taskSessionId ? [taskSessionId] : []),
                ...removed.flatMap((entry) => entry.sessionId ? [entry.sessionId] : []),
              ])]);
              setScheduledTasks((current) => current.filter((task) => task.id !== taskId));
            }).then(() => undefined)}
            onRunNow={(taskId) => {
              setView("chat");
              void scheduledReminderState.runNow(taskId);
            }}
            onTasksChange={(update) => setScheduledTasks(update)}
            currentModel={activeExecutionModel}
            projects={projects}
            onCreateProject={async ({ title, workspacePath }) => {
              const fixedWorkspacePath = workspacePath?.trim()
                || await createProjectWorkspace(title, basicSettings.spaceStorageRootPath);
              return createCustomProjectProfile({ title, workspacePath: fixedWorkspacePath }, { activate: false });
            }}
            getSessionProjectId={(sessionId) => getChatSessionById(sessionId)?.projectId ?? null}
            getSessionWorkspacePath={(task) => {
              const session = task.sessionId ? getChatSessionById(task.sessionId) : null;
              const project = projects.find((item) => item.id === (task.projectId ?? session?.projectId));
              return resolveSessionWorkspace({
                sessionId: session?.id,
                session,
                sessionProject: project,
                defaultWorkspacePath,
              });
            }}
            onBackToChat={() => setView("chat")}
            onOpenKnowledge={() => setView("knowledge")}
            onOpenRunSession={(sessionId) => {
              if (selectChatSession(sessionId)) setView("chat");
            }}
            onJumpToChat={handleJumpToChat}
            onCreateChatSession={(input) => {
              const session = createSessionFromMessages([], input.projectId ?? DEFAULT_PROJECT_ID);
              if (input.title.trim()) renameChatSession(session.id, input.title);
              return session.id;
            }}
            onOpenMarketplace={() => {
              setOpenMarketplace(true);
              setView("chat");
            }}
            onSettingsOpen={desktopActions.openSettings}
            windowControls={notificationControls}
          />
        </Suspense>
      )}
      {/* 全局危险操作确认门：AI 工具与 UI 动作共用，未经批准不执行 */}
      <ConfirmationDialog />
      {isSettingsOpen && (
        <SettingsWindow onClose={() => setIsSettingsOpen(false)} />
      )}
    </div>
  );
}

export default App;
