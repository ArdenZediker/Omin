import { useCallback, type MutableRefObject } from "react";
import type * as React from "react";
import { currentMonitor, cursorPosition, monitorFromPoint } from "@tauri-apps/api/window";
import { LogicalSize, PhysicalPosition, PhysicalSize } from "@tauri-apps/api/dpi";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { loadProviderConfigs, modelRegistry } from "../adapters/registry";
import type { Message } from "../adapters/types";
import {
  CHARACTER_SCALE_BASELINE,
  CURRENT_MODEL_STORAGE_KEY,
  getCompactChatEntries,
  MAIN_WINDOW_LABEL,
} from "../app/constants";
import type { BasicSettings, CompactReply } from "../app/types";
import type { ChatSession } from "../chat/types";
import {
  getCompactWindowSize,
  getCompactQueryViewportSize,
  getPetCompactMenuViewport,
  openInternalChatWindow,
  persistCompactPosition,
  showSettingsWindow,
  toCompactPhysicalPosition,
} from "../app/window";
import { readSqliteBackedValue } from "../app/sqliteStorage";
import { showCompactMenuWindow } from "../app/compactMenuWindow";
import { runAgentHostTurn, createAgentModelConfig } from "../app/agentHostRuntime";
import { getDefaultWorkspacePath } from "../chat/storage";
import { resolveCurrentModelId } from "../chat/modelSelection";
import {
  getCompactMenuViewportMinWidth,
  resolveCompactMenuPositionFromViewport,
  resolveCompactMenuSidesFromSpace,
  resolvePetMenuAnchorX,
  resolvePetMenuAnchorY,
} from "./compactMenuGeometry";
import {
  toNativePetWindowY,
  toVisualPetWindowY,
} from "./compactWindowGeometry";
import {
  clearPendingDragTimer,
  isNoDragTarget,
  shouldCloseCharacterReplyPanel,
} from "./compactInteractionGuards";
import { appWindow } from "./compactWindowRuntime";
import type { CompactAppearance } from "./useCompactWindowState";
import { clampCharacterScale } from "./useCompactWindowState";
import { beginPetMenuTrace, petMenuDiagnostic } from "./petMenuDiagnostics";

type UseCompactMenusArgs = {
  basicSettings: BasicSettings;
  characterScale: number;
  compactAppearance: CompactAppearance;
  compactMenuSide: "left" | "right";
  compactSize: { width: number; height: number };
  compactViewportSize: { width: number; height: number } | null;
  compactQuery: string;
  currentModel: string;
  isCompactWindow: boolean;
  isCompactMenuOpen: boolean;
  isCompactQueryOpen: boolean;
  onRestoreMain: (focusInput?: boolean, options?: { restoreGeometry?: boolean }) => Promise<void>;
  closeCompactMenus: (reason?: string) => void;
  activeProjectId: string;
  createSessionFromMessages: (messages: Message[], projectId?: string) => ChatSession;
  updateChatSessionMessages: (
    sessionId: string,
    nextMessages: Message[] | ((current: Message[]) => Message[])
  ) => void;
  setCharacterMenuPosition: React.Dispatch<React.SetStateAction<{ x: number; y: number } | null>>;
  setCharacterScale: React.Dispatch<React.SetStateAction<number>>;
  setCompactAppearance: React.Dispatch<React.SetStateAction<CompactAppearance>>;
  setCompactMenuSide: React.Dispatch<React.SetStateAction<"left" | "right">>;
  setCompactSubmenuSide: React.Dispatch<React.SetStateAction<"left" | "right">>;
  setCompactQuery: React.Dispatch<React.SetStateAction<string>>;
  setCompactReply: React.Dispatch<React.SetStateAction<CompactReply | null>>;
  setCurrentModel: React.Dispatch<React.SetStateAction<string>>;
  setIsCompactAppearanceOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setIsCompactMenuOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setIsCompactModelOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setIsCompactQueryOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setIsCompactReplyLoading: React.Dispatch<React.SetStateAction<boolean>>;
  setPreviewCharacterScale: React.Dispatch<React.SetStateAction<number | null>>;
  setScaleGestureVersion: React.Dispatch<React.SetStateAction<number>>;
  // 交叉依赖：由主控制器注入其它子系统的回调/ref。
  markCompactInteraction: () => void;
  suppressCompactBlur: (durationMs?: number) => void;
  raiseCompactWindow: () => Promise<void>;
  /** 原生拖拽结束后让窗口几何 effect 用最新位置重跑一次（防止过期写入把窗口拽回去）。 */
  requestCompactGeometrySync: () => void;
  updatePetThoughtWindowForCurrentPositionAndSize: (size: { width: number; height: number }) => Promise<void>;
  compactMenuCloseTimerRef: MutableRefObject<number | null>;
  compactMenuOpeningRef: MutableRefObject<boolean>;
  nativeCompactDragActiveRef: MutableRefObject<boolean>;
  compactGeometryTaskRef: MutableRefObject<Promise<void>>;
  scaleWheelTimerRef: MutableRefObject<number | null>;
  scaleGestureScaleRef: MutableRefObject<number | null>;
  scaleGestureSequenceRef: MutableRefObject<number>;
  isScaleGestureActiveRef: MutableRefObject<boolean>;
  lastAppliedCompactSizeRef: MutableRefObject<{ width: number; height: number } | null>;
  lastAppliedPetSizeRef: MutableRefObject<{ width: number; height: number } | null>;
  lastAppliedPetViewportOffsetRef: MutableRefObject<{ x: number; y: number }>;
  activePetSessionIdRef: MutableRefObject<string | null>;
  petSessionMessagesRef: MutableRefObject<Message[]>;
  isCharacterDraggingRef: MutableRefObject<boolean>;
  lastCharacterDragPointerRef: MutableRefObject<{ screenX: number; screenY: number } | null>;
  characterDragLastHandledPointerRef: MutableRefObject<{ screenX: number; screenY: number } | null>;
  characterDragMotionAccumRef: MutableRefObject<{ x: number; y: number }>;
  characterDragMotionRef: MutableRefObject<"running-left" | "running-right" | "running" | null>;
  setCharacterDragMotion: React.Dispatch<
    React.SetStateAction<"running-left" | "running-right" | "running" | null>
  >;
  setIsCharacterDragging: React.Dispatch<React.SetStateAction<boolean>>;
};

type CompactWindowMetrics = {
  scaleFactor: number;
  position: PhysicalPosition;
  size: PhysicalSize;
};

/**
 * 紧凑窗口菜单/缩放/操作子系统：菜单定位、右键菜单、缩放手势、查询提交、外部操作入口。
 */
export function useCompactMenus(args: UseCompactMenusArgs) {
  const {
    basicSettings,
    characterScale,
    compactAppearance,
    compactMenuSide,
    compactSize,
    compactViewportSize,
    compactQuery,
    currentModel,
    isCompactWindow,
    isCompactMenuOpen,
    isCompactQueryOpen,
    onRestoreMain,
    closeCompactMenus,
    activeProjectId,
    createSessionFromMessages,
    updateChatSessionMessages,
    setCharacterMenuPosition,
    setCharacterScale,
    setCompactAppearance,
    setCompactMenuSide,
    setCompactSubmenuSide,
    setCompactQuery,
    setCompactReply,
    setCurrentModel,
    setIsCompactAppearanceOpen,
    setIsCompactMenuOpen,
    setIsCompactModelOpen,
    setIsCompactQueryOpen,
    setIsCompactReplyLoading,
    setPreviewCharacterScale,
    setScaleGestureVersion,
    markCompactInteraction,
    suppressCompactBlur,
    raiseCompactWindow,
    requestCompactGeometrySync,
    updatePetThoughtWindowForCurrentPositionAndSize,
    compactMenuCloseTimerRef,
    compactMenuOpeningRef,
    nativeCompactDragActiveRef,
    compactGeometryTaskRef,
    scaleWheelTimerRef,
    scaleGestureScaleRef,
    scaleGestureSequenceRef,
    isScaleGestureActiveRef,
    lastAppliedCompactSizeRef,
    lastAppliedPetSizeRef,
    lastAppliedPetViewportOffsetRef,
    activePetSessionIdRef,
    petSessionMessagesRef,
    isCharacterDraggingRef,
    lastCharacterDragPointerRef,
    characterDragLastHandledPointerRef,
    characterDragMotionAccumRef,
    characterDragMotionRef,
    setCharacterDragMotion,
    setIsCharacterDragging,
  } = args;

  const readCompactWindowMetrics = useCallback(async (): Promise<CompactWindowMetrics> => {
    const [scaleFactor, position, size] = await Promise.all([
      appWindow.scaleFactor(),
      appWindow.outerPosition(),
      appWindow.outerSize(),
    ]);
    return { scaleFactor, position, size };
  }, []);

  const resolveCompactMenuSides = useCallback(async (
    anchorX?: number,
    anchorY?: number,
    viewportOverride?: { width: number; height: number },
    anchorXOverride?: number,
    petCompactSize?: { width: number; height: number },
    metrics?: CompactWindowMetrics
  ) => {
    if (!isCompactWindow) {
      return { menuSide: "right" as const, submenuSide: "right" as const };
    }

    const { scaleFactor, position: currentPosition, size: currentSize } =
      metrics ?? await readCompactWindowMetrics();
    const pointer = Number.isFinite(anchorX) && Number.isFinite(anchorY)
      ? null
      : await cursorPosition().catch(() => null);
    const anchorPhysicalX = Number.isFinite(anchorX)
      ? currentPosition.x + Number(anchorX) * scaleFactor
      : pointer
        ? pointer.x
        : currentPosition.x + currentSize.width / 2;
    const anchorPhysicalY = Number.isFinite(anchorY)
      ? currentPosition.y + Number(anchorY) * scaleFactor
      : pointer
        ? pointer.y
        : currentPosition.y + currentSize.height / 2;
    const monitor = (await monitorFromPoint(Math.round(anchorPhysicalX), Math.round(anchorPhysicalY))) ?? (await currentMonitor());
    const monitorScale = monitor?.scaleFactor || scaleFactor || 1;
    const workAreaLeft = monitor ? monitor.workArea.position.x : 0;
    const workAreaRight = monitor
      ? monitor.workArea.position.x + monitor.workArea.size.width
      : Number(window.screen.availWidth || window.screen.width || 0) * monitorScale;
    const leftSpace = Math.max(0, (anchorPhysicalX - workAreaLeft) / monitorScale);
    const rightSpace = Math.max(0, (workAreaRight - anchorPhysicalX) / monitorScale);
    const viewportWidth = viewportOverride?.width ?? compactViewportSize?.width ?? currentSize.width / scaleFactor;
    const viewportAnchorX = typeof anchorXOverride === "number" ? anchorXOverride : Number(anchorX);
    // 只有宠物外观才有「已算好的扩展视口」可依据。普通紧凑外观（default/compact/large）
    // 走到这里时菜单还没打开，compactViewportSize 必然为 null，viewportWidth 会退化成
    // **展开前那颗小悬浮球的窗口宽度**；把它当成视口约束会让 viewportOverflow（×1000）
    // 彻底压过真正决定成败的屏幕空间项（×100），于是永远算成「向右展开」而被屏幕右缘裁切。
    // 普通外观的窗口会按算出的方向重新贴边扩展（见 useCompactWindowController 的几何 effect），
    // 所以这里只让屏幕空间与「同侧展开」约束参与决策。
    const hasMeasuredMenuViewport = Boolean(petCompactSize && viewportOverride);
    const viewportLeftSpace =
      hasMeasuredMenuViewport && Number.isFinite(viewportAnchorX) ? Math.max(0, viewportAnchorX) : undefined;
    const viewportRightSpace =
      hasMeasuredMenuViewport && Number.isFinite(viewportAnchorX) ? Math.max(0, viewportWidth - viewportAnchorX) : undefined;
    return resolveCompactMenuSidesFromSpace(leftSpace, rightSpace, {
      viewportLeftSpace,
      viewportRightSpace,
      petCompactSize,
      petViewportSize: viewportOverride,
      requiredViewportWidth: hasMeasuredMenuViewport ? undefined : getCompactMenuViewportMinWidth(),
      allowSplitSides: hasMeasuredMenuViewport,
    });
  }, [compactViewportSize, isCompactWindow, readCompactWindowMetrics]);

  const resolveCompactMenuPosition = useCallback(
    async (
      anchorX: number,
      anchorY: number,
      side: "left" | "right",
      submenuSide: "left" | "right",
      viewportOverride?: { width: number; height: number },
      metrics?: CompactWindowMetrics
    ) => {
      let viewportWidth = viewportOverride?.width ?? compactViewportSize?.width;
      let viewportHeight = viewportOverride?.height ?? compactViewportSize?.height;
      if (
        typeof viewportWidth !== "number" ||
        !Number.isFinite(viewportWidth) ||
        typeof viewportHeight !== "number" ||
        !Number.isFinite(viewportHeight)
      ) {
        const { scaleFactor, size } = metrics ?? await readCompactWindowMetrics();
        const windowSize = size.toLogical(scaleFactor);
        if (typeof viewportWidth !== "number" || !Number.isFinite(viewportWidth)) {
          viewportWidth = windowSize.width;
        }
        if (typeof viewportHeight !== "number" || !Number.isFinite(viewportHeight)) {
          viewportHeight = windowSize.height;
        }
      }
      return resolveCompactMenuPositionFromViewport(
        anchorX,
        anchorY,
        side,
        submenuSide,
        viewportWidth,
        viewportHeight
      );
    },
    [compactViewportSize, readCompactWindowMetrics]
  );

  const handleOpenSettingsFromCompact = useCallback(async () => {
    closeCompactMenus("open-settings");
    await showSettingsWindow();
  }, [closeCompactMenus]);

  const handleOpenCompactQuery = useCallback(async () => {
    suppressCompactBlur();
    closeCompactMenus("open-query");
    if (compactAppearance !== "pet" && isCompactWindow) {
      // The ask bar replaces the ball. Pick the side with room before the
      // native viewport grows, including after the ball has been dragged.
      try {
        const position = await appWindow.outerPosition();
        const size = await appWindow.outerSize();
        const scale = await appWindow.scaleFactor();
        const ballHalfWidth = compactSize.width * scale / 2;
        const centerX = position.x + Math.round(compactMenuSide === "left" ? size.width - ballHalfWidth : ballHalfWidth);
        const centerY = position.y + Math.round(size.height / 2);
        const monitor = (await monitorFromPoint(centerX, centerY)) ?? (await currentMonitor());
        if (monitor) {
          const area = monitor.workArea;
          const need = getCompactQueryViewportSize(compactSize).width * (monitor.scaleFactor || 1);
          const left = centerX - area.position.x;
          const right = area.position.x + area.size.width - centerX;
          setCompactMenuSide(right >= need || right >= left ? "right" : "left");
        }
      } catch {
        // Keep the current side if monitor geometry is temporarily unavailable.
      }
    }
    setIsCompactQueryOpen(true);
  }, [closeCompactMenus, compactAppearance, compactMenuSide, compactSize, isCompactWindow, setCompactMenuSide, setIsCompactQueryOpen, suppressCompactBlur]);

  const handleOpenExternalChat = useCallback(
    async (entry: ReturnType<typeof getCompactChatEntries>[number]) => {
      closeCompactMenus("open-external-chat");

      if (entry.kind === "main") {
        // 主窗口此时通常只是被隐藏，仍保留着用户刚拉伸过的尺寸。
        // 从悬浮球重新打开时若再次套用设置中的默认宽高，会让窗口每次都被缩小。
        await onRestoreMain(true, { restoreGeometry: false });
        return;
      }

      await openInternalChatWindow(entry);
    },
    [closeCompactMenus, onRestoreMain]
  );

  const handleCompactQuerySubmit = useCallback(
    async (openMain = false) => {
      const draft = compactQuery.trim();
      if (!draft) {
        return;
      }

      await loadProviderConfigs();
      const savedModel = readSqliteBackedValue(CURRENT_MODEL_STORAGE_KEY);
      const resolvedModel = resolveCurrentModelId({
        savedModelId: savedModel,
        registryModelId: modelRegistry.getCurrentModel(),
        availableModels: modelRegistry.getAvailableModels(),
      });
      if (!resolvedModel) {
        return;
      }
      modelRegistry.setCurrentModel(resolvedModel);
      if (resolvedModel !== currentModel) {
        setCurrentModel(resolvedModel);
      }

      if (openMain) {
        await onRestoreMain(true);
        const mainWindow = await WebviewWindow.getByLabel(MAIN_WINDOW_LABEL);
        if (mainWindow) {
          await mainWindow.emit("omni-set-draft", { draft });
        }
        setIsCompactQueryOpen(false);
        setCompactQuery("");
        return;
      }

      try {
        setIsCompactReplyLoading(true);

        let streamedAnswer = "";
        const result = await runAgentHostTurn({
          omniSessionId: `pet:${activePetSessionIdRef.current ?? crypto.randomUUID()}`,
          cwd: getDefaultWorkspacePath(),
          title: "Pet",
          history: petSessionMessagesRef.current,
          prompt: draft,
          modelId: resolvedModel,
          modelConfig: createAgentModelConfig(resolvedModel),
          onChunk: (chunk) => {
            streamedAnswer += chunk;
          },
        });
        const finalAnswer = result.content || streamedAnswer;

        // 把这一轮问答写入共享持久化 store，使宠物对话重启后不丢失，
        // 并出现在工作台的话题列表中。
        const nextMessages: Message[] = [
          ...petSessionMessagesRef.current,
          { role: "user", content: draft },
          { role: "project", content: finalAnswer },
        ];
        petSessionMessagesRef.current = nextMessages;
        if (activePetSessionIdRef.current) {
          updateChatSessionMessages(activePetSessionIdRef.current, nextMessages);
        } else {
          const session = createSessionFromMessages(nextMessages, activeProjectId);
          activePetSessionIdRef.current = session.id;
        }

        setIsCompactQueryOpen(false);
        setCompactQuery("");
        setIsCompactQueryOpen(false);
        setCompactQuery("");
      } catch (error) {
        // 回答气泡已移除，错误不再显示在宠物窗口；需要时可在工作台查看。
      } finally {
        setIsCompactReplyLoading(false);
      }
    },
    [compactQuery, currentModel, onRestoreMain, setCompactQuery, setCurrentModel, setIsCompactQueryOpen, setIsCompactReplyLoading, activeProjectId, createSessionFromMessages, updateChatSessionMessages]
  );

  const handleCompactWheel = useCallback(
    (event: React.WheelEvent<HTMLDivElement>) => {
      if (compactAppearance !== "pet") {
        return;
      }
      // 鼠标在可滚动面板上滚动时，让面板自己处理滚动，不要缩放宠物。
      const target = event.target;
      if (
        target instanceof Element &&
        (target.closest(".compact-reply") ||
          target.closest(".pet-thought-bubble") ||
          target.closest(".compact-query"))
      ) {
        return;
      }
      markCompactInteraction();
      event.preventDefault();
      if (!isScaleGestureActiveRef.current) {
        isScaleGestureActiveRef.current = true;
        scaleGestureScaleRef.current = null;
      }

      const nextScale = clampCharacterScale(
        (scaleGestureScaleRef.current ?? characterScale) + (event.deltaY < 0 ? 0.08 : -0.08)
      );
      scaleGestureScaleRef.current = nextScale;
      const gestureSequence = (scaleGestureSequenceRef.current += 1);
      const previewSize = getCompactWindowSize("pet", nextScale * CHARACTER_SCALE_BASELINE);
      setPreviewCharacterScale(nextScale);
      void updatePetThoughtWindowForCurrentPositionAndSize(previewSize).catch(() => undefined);
      void (async () => {
        try {
          const scaleFactor = await appWindow.scaleFactor();
          const currentPosition = (await appWindow.outerPosition()).toLogical(scaleFactor);
          // 以「宠物中心」为锚点：想法气泡存在时窗口被撑大、宠物被 offset 推开，
          // 所以要用 offset + 宠物本体尺寸/2 算中心，而不是用窗口尺寸。
          const previousPetSize = lastAppliedPetSizeRef.current ?? compactSize;
          const previousPetViewportOffset = lastAppliedPetViewportOffsetRef.current;
          const prevCenterX = previousPetViewportOffset.x + previousPetSize.width / 2;
          const prevCenterY = previousPetViewportOffset.y + previousPetSize.height / 2;
          const nextX = Math.round(currentPosition.x + prevCenterX - previewSize.width / 2);
          const nextVisualY = toVisualPetWindowY(currentPosition.y) + prevCenterY - previewSize.height / 2;
          // nextX / nextVisualY 属于「窗口当前所在屏」的逻辑空间，按同一 scaleFactor
          // 显式换算成物理再写入（写 LogicalPosition 的换算基准是隐含的，跨屏会错）。
          const nextNativePosition = toCompactPhysicalPosition(
            { x: nextX, y: toNativePetWindowY(nextVisualY) },
            scaleFactor
          );
          await appWindow.setPosition(new PhysicalPosition(nextNativePosition.x, nextNativePosition.y));
          await appWindow.setSize(new LogicalSize(previewSize.width, previewSize.height));
          lastAppliedCompactSizeRef.current = { ...previewSize };
          lastAppliedPetSizeRef.current = { ...previewSize };
          // 预览缩放期间不预留气泡空间，窗口就是宠物本体，offset 归零。
          lastAppliedPetViewportOffsetRef.current = { x: 0, y: 0 };
        } catch {
          // Fall back to React-driven resizing if the immediate native resize fails.
        }
        if (scaleGestureSequenceRef.current !== gestureSequence || scaleGestureScaleRef.current !== nextScale) {
          return;
        }
        void updatePetThoughtWindowForCurrentPositionAndSize(previewSize).catch(() => undefined);
      })();
      if (scaleWheelTimerRef.current !== null) {
        window.clearTimeout(scaleWheelTimerRef.current);
      }

      scaleWheelTimerRef.current = window.setTimeout(() => {
        scaleWheelTimerRef.current = null;
        const committedScale = scaleGestureScaleRef.current;
        scaleGestureScaleRef.current = null;
        scaleGestureSequenceRef.current += 1;
        setPreviewCharacterScale(null);
        if (typeof committedScale === "number") {
          setCharacterScale(committedScale);
        }
        isScaleGestureActiveRef.current = false;
        setScaleGestureVersion((value) => value + 1);
      }, 120);
    },
    [characterScale, compactAppearance, compactSize, markCompactInteraction, setCharacterScale, updatePetThoughtWindowForCurrentPositionAndSize]
  );

  const handleCompactAppearanceChange = useCallback(
    (appearance: CompactAppearance) => {
      setCompactAppearance(appearance);
      closeCompactMenus("appearance-change");
    },
    [closeCompactMenus, setCompactAppearance]
  );

  const handleCompactScaleReset = useCallback(() => {
    scaleGestureScaleRef.current = null;
    setPreviewCharacterScale(null);
    setCharacterScale(1);
    closeCompactMenus("scale-reset");
  }, [closeCompactMenus, setCharacterScale]);

  const handleCompactDrag = useCallback(
    async (event: React.MouseEvent<HTMLDivElement>) => {
      markCompactInteraction();
      void raiseCompactWindow();
      const target = event.target as HTMLElement;
      if (compactAppearance === "pet" && shouldCloseCharacterReplyPanel(target)) {
        setIsCompactQueryOpen(false);
        setCompactReply(null);
      }

      if (isNoDragTarget(target)) {
        return;
      }
      if (event.button === 0) {
        // Claim native position ownership before waiting for outstanding
        // geometry IPC. No resize, monitor-follow or menu-open may write a
        // stale position while the OS owns the window during startDragging().
        nativeCompactDragActiveRef.current = true;
        try {
          await compactGeometryTaskRef.current.catch(() => undefined);
          await appWindow.startDragging();
          const scale = await appWindow.scaleFactor();
          const position = await appWindow.outerPosition();
          // Moved notifications can be skipped while a previous internal-move
          // guard is pending; always persist the final native drag position.
          persistCompactPosition({ x: position.x, y: position.y }, scale);
        } finally {
          nativeCompactDragActiveRef.current = false;
          requestCompactGeometrySync();
        }
      }
    },
    [
      compactAppearance,
      markCompactInteraction,
      raiseCompactWindow,
      requestCompactGeometrySync,
      compactGeometryTaskRef,
      nativeCompactDragActiveRef,
      setCompactReply,
      setIsCompactQueryOpen,
    ]
  );

  const openCompactMenu = useCallback(async (anchorClientX?: number, anchorClientY?: number) => {
    // Hover and click can arrive before the first IPC resolves. Claim the
    // opening lock synchronously so only one call changes the menu geometry.
    if (compactMenuOpeningRef.current || isCompactMenuOpen || nativeCompactDragActiveRef.current) {
      if (compactAppearance === "pet") {
        petMenuDiagnostic("open-ignored", {
          opening: compactMenuOpeningRef.current,
          alreadyOpen: isCompactMenuOpen,
          dragging: nativeCompactDragActiveRef.current,
        });
      }
      return;
    }
    if (compactAppearance === "pet") {
      beginPetMenuTrace({ anchorClientX, anchorClientY });
    }
    compactMenuOpeningRef.current = true;
    petMenuDiagnostic("open-handler-start", { compactAppearance });
    markCompactInteraction();
    suppressCompactBlur();
    if (compactMenuCloseTimerRef.current !== null) {
      window.clearTimeout(compactMenuCloseTimerRef.current);
      compactMenuCloseTimerRef.current = null;
    }
    try {
      if (isCompactQueryOpen || nativeCompactDragActiveRef.current) {
        return;
      }
      if (compactAppearance !== "pet") {
        await raiseCompactWindow();
      }
      if (nativeCompactDragActiveRef.current) {
        return;
      }
      const needsPointer =
        !Number.isFinite(anchorClientX) || !Number.isFinite(anchorClientY);
      const [metrics, pointer] = await Promise.all([
        readCompactWindowMetrics(),
        needsPointer ? cursorPosition().catch(() => null) : Promise.resolve(null),
      ]);
      const { scaleFactor, position: nativeWindowPosition, size: nativeWindowSize } = metrics;
      petMenuDiagnostic("window-metrics-read", {
        scaleFactor,
        position: { x: nativeWindowPosition.x, y: nativeWindowPosition.y },
        size: { width: nativeWindowSize.width, height: nativeWindowSize.height },
      });
      const windowPosition = nativeWindowPosition.toLogical(scaleFactor);
      const fallbackSize = nativeWindowSize.toLogical(scaleFactor);
      const anchorX =
        typeof anchorClientX === "number"
          ? anchorClientX
          : pointer
            ? pointer.x / scaleFactor - windowPosition.x
            : Math.max(0, fallbackSize.width / 2);
      const anchorY =
        typeof anchorClientY === "number"
          ? anchorClientY
          : pointer
            ? pointer.y / scaleFactor - windowPosition.y
            : Math.max(0, fallbackSize.height / 2);
      if (compactAppearance !== "pet") {
        const anchorPhysical = {
          x: Math.round(nativeWindowPosition.x + anchorX * scaleFactor),
          y: Math.round(nativeWindowPosition.y + anchorY * scaleFactor),
        };
        const layout = await showCompactMenuWindow(
          anchorPhysical,
          {
            compactAppearance,
            characterScale,
            followCursorScreen: basicSettings.followCursorScreen,
            entries: getCompactChatEntries(basicSettings),
          },
          {
            x: nativeWindowPosition.x,
            y: nativeWindowPosition.y,
            width: nativeWindowSize.width,
            height: nativeWindowSize.height,
          }
        );
        if (nativeCompactDragActiveRef.current) {
          return;
        }
        setCompactMenuSide(layout.side);
        setCompactSubmenuSide(layout.side);
        setCharacterMenuPosition(layout.menuPosition);
        setIsCompactMenuOpen(true);
        setIsCompactModelOpen(false);
        setIsCompactAppearanceOpen(false);
        setIsCompactQueryOpen(false);
        return;
      }
      const petMenuViewport =
        compactAppearance === "pet"
          ? getPetCompactMenuViewport(compactSize)
          : null;
      const { menuSide, submenuSide } = await resolveCompactMenuSides(
        anchorX,
        anchorY,
        petMenuViewport ?? undefined,
        undefined,
        compactSize,
        metrics
      );
      if (nativeCompactDragActiveRef.current) {
        return;
      }
      const menuAnchorX = petMenuViewport
        ? resolvePetMenuAnchorX(compactSize, petMenuViewport, { menuSide, submenuSide })
        : anchorX;
      const menuAnchorY = petMenuViewport
        ? resolvePetMenuAnchorY(compactSize, petMenuViewport, anchorY, { menuSide, submenuSide })
        : anchorY;
      const menuPosition = await resolveCompactMenuPosition(
        menuAnchorX,
        menuAnchorY,
        menuSide,
        submenuSide,
        petMenuViewport ?? undefined,
        metrics
      );
      petMenuDiagnostic("menu-layout-resolved", {
        menuSide,
        submenuSide,
        anchor: { x: menuAnchorX, y: menuAnchorY },
        menuPosition,
        viewport: petMenuViewport,
      });
      if (nativeCompactDragActiveRef.current) {
        return;
      }
      // Commit side selection and open state together. Committing the side
      // earlier lets the geometry effect reposition the collapsed window,
      // then reposition it again when the open state expands the viewport.
      setCompactMenuSide(menuSide);
      setCompactSubmenuSide(submenuSide);
      setCharacterMenuPosition(menuPosition);
      setIsCompactMenuOpen(true);
      petMenuDiagnostic("open-state-committed", { menuSide, submenuSide, menuPosition });
      setIsCompactModelOpen(false);
      setIsCompactAppearanceOpen(false);
      setIsCompactQueryOpen(false);
    } finally {
      compactMenuOpeningRef.current = false;
      petMenuDiagnostic("open-handler-finished");
    }
  }, [
    basicSettings.followCursorScreen,
    characterScale,
    compactAppearance,
    compactSize,
    readCompactWindowMetrics,
    resolveCompactMenuSides,
    resolveCompactMenuPosition,
    isCompactMenuOpen,
    isCompactQueryOpen,
    nativeCompactDragActiveRef,
    markCompactInteraction,
    raiseCompactWindow,
    suppressCompactBlur,
    setIsCompactAppearanceOpen,
    setIsCompactMenuOpen,
    setIsCompactModelOpen,
    setCharacterMenuPosition,
    setCompactMenuSide,
    setCompactSubmenuSide,
    setIsCompactQueryOpen,
  ]);

  const handleCharacterContextMenu = useCallback(
    async (event: React.MouseEvent<HTMLDivElement>) => {
      event.preventDefault();
      event.stopPropagation();
      suppressCompactBlur();
      isCharacterDraggingRef.current = false;
      setIsCharacterDragging(false);
      lastCharacterDragPointerRef.current = null;
      characterDragLastHandledPointerRef.current = null;
      characterDragMotionAccumRef.current = { x: 0, y: 0 };
      characterDragMotionRef.current = null;
      setCharacterDragMotion(null);
      clearPendingDragTimer(compactMenuCloseTimerRef.current);
      compactMenuCloseTimerRef.current = null;

      const metrics = isCompactWindow ? await readCompactWindowMetrics() : undefined;
      const petMenuViewport =
        compactAppearance === "pet"
          ? getPetCompactMenuViewport(compactSize)
          : null;
      const { menuSide, submenuSide } = await resolveCompactMenuSides(
        event.clientX,
        event.clientY,
        petMenuViewport ?? undefined,
        undefined,
        compactSize,
        metrics
      );
      const menuAnchorX = petMenuViewport
        ? resolvePetMenuAnchorX(compactSize, petMenuViewport, { menuSide, submenuSide })
        : event.clientX;
      const menuAnchorY = petMenuViewport
        ? resolvePetMenuAnchorY(compactSize, petMenuViewport, event.clientY, { menuSide, submenuSide })
        : event.clientY;
      const menuPosition = await resolveCompactMenuPosition(
        menuAnchorX,
        menuAnchorY,
        menuSide,
        submenuSide,
        petMenuViewport ?? undefined,
        metrics
      );

      setCompactMenuSide(menuSide);
      setCompactSubmenuSide(submenuSide);
      setCharacterMenuPosition(menuPosition);
      setIsCompactMenuOpen(true);
      setIsCompactModelOpen(false);
      setIsCompactAppearanceOpen(false);
      setIsCompactQueryOpen(false);
    },
    [
      resolveCompactMenuSides,
      readCompactWindowMetrics,
      suppressCompactBlur,
      setCharacterMenuPosition,
      setIsCompactAppearanceOpen,
      setIsCompactMenuOpen,
      setIsCompactModelOpen,
      setIsCompactQueryOpen,
      setCompactMenuSide,
      setCompactSubmenuSide,
      // 修复：原实现漏掉这三个依赖，存在 stale closure 风险。
      resolveCompactMenuPosition,
      compactAppearance,
      compactSize,
      isCompactWindow,
    ]
  );

  return {
    resolveCompactMenuSides,
    resolveCompactMenuPosition,
    handleOpenSettingsFromCompact,
    handleOpenCompactQuery,
    handleOpenExternalChat,
    handleCompactQuerySubmit,
    handleCompactWheel,
    handleCompactAppearanceChange,
    handleCompactScaleReset,
    handleCompactDrag,
    openCompactMenu,
    handleCharacterContextMenu,
  };
}
