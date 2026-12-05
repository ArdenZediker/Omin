import { useCallback, useRef, type MutableRefObject } from "react";
import type * as React from "react";
import { PhysicalPosition } from "@tauri-apps/api/dpi";
import { cursorPosition, monitorFromPoint } from "@tauri-apps/api/window";
import {
  PET_WINDOW_DECORATION_MARGIN_TOP,
  PET_WINDOW_TOP_OVERSCROLL,
} from "../app/pets/codexPetSizing";
import { clearPendingDragTimer } from "./compactInteractionGuards";
import { isCharacterPointerInHitArea, persistCompactPosition, toCompactPhysicalPosition } from "../app/window";
import {
  clampDragTargetToWorkArea,
  resolveCharacterDragMotion,
  toVisualPetWindowY,
  waitForNextAnimationFrame,
  type CharacterDragPosition,
  type DragScreenBounds,
} from "./compactWindowGeometry";
import { appWindow } from "./compactWindowRuntime";

type UseCompactCharacterDragArgs = {
  compactSize: { width: number; height: number };
  onRestoreMain: (focusInput?: boolean, options?: { restoreGeometry?: boolean }) => Promise<void>;
  resetCompactFloatingUi: () => void;
  setIsCharacterDragging: React.Dispatch<React.SetStateAction<boolean>>;
  setCharacterDragMotion: React.Dispatch<
    React.SetStateAction<"running-left" | "running-right" | "running" | null>
  >;
  // 交叉依赖：由主控制器注入其它子系统的回调。
  markCompactInteraction: () => void;
  suppressCompactBlur: (durationMs?: number) => void;
  raiseCompactWindow: () => Promise<void>;
  releaseCharacterDragWindowMove: () => void;
  hidePetThoughtWindowForDrag: () => Promise<void>;
  updatePetThoughtWindowForRect: (petRect: { left: number; top: number; width: number; height: number }) => Promise<void>;
  compactMenuCloseTimerRef: MutableRefObject<number | null>;
  characterPointerDownRef: MutableRefObject<{ screenX: number; screenY: number } | null>;
  characterDragOriginRef: MutableRefObject<{
    screenX: number;
    screenY: number;
    // ⚠️ windowX/windowY/cursorX/cursorY 均为**物理像素**：window 来自
    // outerPosition() 原生返回值、cursor 来自 cursorPosition()（GetCursorPos
    // 全局虚拟屏幕坐标）。位置源**禁止**用 event.screenX/screenY——它在
    // Windows 高 DPI 下是 DIP，且按光标所在显示器的 scale 换算，跨 DPI 屏
    // 瞬间同一物理光标点的换算值会跳变（如主屏 100% 时 x=1920 ↔ 副屏 150%
    // 同一点 x≈1280），导致「跨屏落点与鼠标移入位置错位」。
    windowX: number;
    windowY: number;
    cursorX: number;
    cursorY: number;
    scaleFactor: number;
    petViewportOffsetY: number;
    petViewportOffsetX: number;
  } | null>;
  characterDragRafRef: MutableRefObject<number | null>;
  characterDragPendingRef: MutableRefObject<CharacterDragPosition | null>;
  characterDragMoveDrainRef: MutableRefObject<Promise<void> | null>;
  characterDragWindowMoveActiveRef: MutableRefObject<boolean>;
  characterDragLastTargetRef: MutableRefObject<CharacterDragPosition | null>;
  characterDragLastPersistedRef: MutableRefObject<CharacterDragPosition | null>;
  characterPointerMovedRef: MutableRefObject<boolean>;
  lastCharacterDragPointerRef: MutableRefObject<{ screenX: number; screenY: number } | null>;
  characterDragLastHandledPointerRef: MutableRefObject<{ screenX: number; screenY: number } | null>;
  characterDragMotionAccumRef: MutableRefObject<{ x: number; y: number }>;
  characterDragMotionRef: MutableRefObject<"running-left" | "running-right" | "running" | null>;
  isCharacterDraggingRef: MutableRefObject<boolean>;
  compactInternalMoveRef: MutableRefObject<boolean>;
  suppressPetClickUntilRef: MutableRefObject<number>;
  lastAppliedPetViewportOffsetRef: MutableRefObject<{ x: number; y: number }>;
  // 宠物本体尺寸（逻辑像素）。拖拽钳制必须按宠物本体算而不是按窗口算：
  // 想法气泡/菜单展开时窗口被撑大，用窗口尺寸会把宠物误判成越界。
  lastAppliedPetSizeRef: MutableRefObject<{ width: number; height: number } | null>;
};

/**
 * 由物理光标位置（cursorPosition，GetCursorPos 全局虚拟屏幕坐标）解出窗口
 * 目标位置。全程物理像素：窗口物理基准 + 光标物理位移，不经过逻辑/DIP
 * 换算，跨 DPI 屏连续，落点与鼠标实际位置精确一致。
 */
function resolveDragTarget(
  origin: {
    windowX: number;
    windowY: number;
    cursorX: number;
    cursorY: number;
    scaleFactor: number;
    petViewportOffsetY: number;
    petViewportOffsetX: number;
  },
  cursorX: number,
  cursorY: number,
): CharacterDragPosition {
  const scale = origin.scaleFactor || 1;
  const nextWindowX = Math.round(origin.windowX + (cursorX - origin.cursorX));
  // 上边界按「宠物本体的视觉顶边」算：想法气泡/菜单展开时宠物会被
  // --pet-viewport-offset-y 推离窗口顶边，只限制窗口顶边的话，宠物就再也
  // 贴不到屏幕最上方。
  const minWindowVisualPhysicalY = -(PET_WINDOW_TOP_OVERSCROLL + origin.petViewportOffsetY) * scale;
  const rawVisualY = origin.windowY + PET_WINDOW_DECORATION_MARGIN_TOP * scale + (cursorY - origin.cursorY);
  const nextWindowY = Math.round(Math.max(minWindowVisualPhysicalY, rawVisualY) - PET_WINDOW_DECORATION_MARGIN_TOP * scale);
  return { x: nextWindowX, y: nextWindowY };
}

/**
 * 角色/宠物拖拽子系统：JS 驱动拖拽循环（复用窗口级 mousemove 捕获监听）、
 * 运动方向判定、拖拽后位置持久化与想法窗口重同步。
 */
export function useCompactCharacterDrag(args: UseCompactCharacterDragArgs) {
  const {
    compactSize,
    onRestoreMain,
    resetCompactFloatingUi,
    setIsCharacterDragging,
    setCharacterDragMotion,
    markCompactInteraction,
    suppressCompactBlur,
    raiseCompactWindow,
    releaseCharacterDragWindowMove,
    hidePetThoughtWindowForDrag,
    updatePetThoughtWindowForRect,
    compactMenuCloseTimerRef,
    characterPointerDownRef,
    characterDragOriginRef,
    characterDragRafRef,
    characterDragPendingRef,
    characterDragMoveDrainRef,
    characterDragWindowMoveActiveRef,
    characterDragLastTargetRef,
    characterDragLastPersistedRef,
    characterPointerMovedRef,
    lastCharacterDragPointerRef,
    characterDragLastHandledPointerRef,
    characterDragMotionAccumRef,
    characterDragMotionRef,
    isCharacterDraggingRef,
    compactInternalMoveRef,
    suppressPetClickUntilRef,
    lastAppliedPetViewportOffsetRef,
    lastAppliedPetSizeRef,
  } = args;

  // 光标所在显示器的工作区（物理像素）。拖拽循环每帧用它把窗口钳制在可见
  // 区域内，避免被拖进「虚拟桌面上没有显示器的死区」后整块消失。
  const characterDragWorkAreaRef = useRef<DragScreenBounds | null>(null);
  const characterDragWorkAreaRefreshingRef = useRef(false);
  // 显示器查询失败/平台不支持时置位：此后放弃钳制，退回「无边界」的旧行为——
  // 宁可少一层保护，也不能让宠物完全拖不动。
  const characterDragWorkAreaUnavailableRef = useRef(false);

  const PET_CLICK_DRAG_THRESHOLD_PX = 4;
  const PET_CLICK_SUPPRESS_AFTER_DRAG_MS = 320;
  const PET_DRAG_MOTION_SWITCH_PX = 9;
  const PET_DRAG_VERTICAL_SWITCH_PX = 12;

  const setCharacterDragMotionFromPointer = useCallback(
    (
      pointerScreenX: number,
      pointerScreenY: number,
      fallbackMotion: "running-left" | "running-right" | "running" = "running"
    ) => {
      const previousPointer = lastCharacterDragPointerRef.current;
      lastCharacterDragPointerRef.current = { screenX: pointerScreenX, screenY: pointerScreenY };

      let nextMotion: "running-left" | "running-right" | "running" = fallbackMotion;
      if (previousPointer) {
        const instantDeltaX = pointerScreenX - previousPointer.screenX;
        const instantDeltaY = pointerScreenY - previousPointer.screenY;
        characterDragMotionAccumRef.current = {
          x: characterDragMotionAccumRef.current.x + instantDeltaX,
          y: characterDragMotionAccumRef.current.y + instantDeltaY,
        };
        const accumulatedX = characterDragMotionAccumRef.current.x;
        const accumulatedY = characterDragMotionAccumRef.current.y;

        if (Math.abs(accumulatedX) >= PET_DRAG_MOTION_SWITCH_PX) {
          nextMotion = accumulatedX < 0 ? "running-left" : "running-right";
          characterDragMotionAccumRef.current = { x: 0, y: 0 };
        } else if (Math.abs(accumulatedY) >= PET_DRAG_VERTICAL_SWITCH_PX && Math.abs(accumulatedY) > Math.abs(accumulatedX) * 1.35) {
          nextMotion = "running";
          characterDragMotionAccumRef.current = { x: 0, y: 0 };
        } else if (characterDragMotionRef.current) {
          nextMotion = characterDragMotionRef.current;
        }
      }

      if (characterDragMotionRef.current !== nextMotion) {
        characterDragMotionRef.current = nextMotion;
        setCharacterDragMotion(nextMotion);
      }
    },
    []
  );

  /**
   * 查询光标所在显示器的工作区（物理像素）并记下，供拖拽循环做边界钳制。
   */
  const resolveDragWorkArea = useCallback(async (cursorX: number, cursorY: number) => {
    const monitor = await monitorFromPoint(Math.round(cursorX), Math.round(cursorY)).catch(() => null);
    if (!monitor) {
      return;
    }
    characterDragWorkAreaRef.current = {
      left: monitor.workArea.position.x,
      top: monitor.workArea.position.y,
      right: monitor.workArea.position.x + monitor.workArea.size.width,
      bottom: monitor.workArea.position.y + monitor.workArea.size.height,
    };
  }, []);

  /**
   * 每帧检查光标是否还在已知工作区内：一旦离开就异步刷新一次。
   *
   * 两种情况会离开：① 跨屏，需要换成新显示器的工作区；② 被拖向「虚拟桌面上
   * 没有显示器的死区」——此时 monitorFromPoint 会返回**最近的**显示器，所以
   * 刷新后窗口会被重新钳制回屏幕，而不是跟着光标一起消失。
   */
  const syncDragWorkArea = useCallback(
    (cursorX: number, cursorY: number) => {
      const bounds = characterDragWorkAreaRef.current;
      const isInsideBounds =
        bounds != null &&
        cursorX >= bounds.left &&
        cursorX <= bounds.right &&
        cursorY >= bounds.top &&
        cursorY <= bounds.bottom;
      if (isInsideBounds || characterDragWorkAreaRefreshingRef.current) {
        return;
      }
      characterDragWorkAreaRefreshingRef.current = true;
      void resolveDragWorkArea(cursorX, cursorY).finally(() => {
        characterDragWorkAreaRefreshingRef.current = false;
      });
    },
    [resolveDragWorkArea]
  );

  /**
   * 把拖拽目标钳制在可见区域内。**这是「悬浮窗移着移着自动消失」的修复点**：
   * 原始目标只是「按下时的位置 + 光标位移」，没有任何边界概念，拖进多屏死区
   * 或屏幕外侧就会整块不可见。
   */
  const clampCharacterDragTarget = useCallback(
    (target: CharacterDragPosition, origin: { scaleFactor: number; petViewportOffsetX: number; petViewportOffsetY: number }) =>
      clampDragTargetToWorkArea(target, characterDragWorkAreaRef.current, {
        scaleFactor: origin.scaleFactor,
        // 非宠物外观没有「宠物本体尺寸」的概念（lastAppliedPetSizeRef 只在宠物外观下
        // 被赋值），退回窗口尺寸——那几种外观本来就是窗口即本体。
        petSize: lastAppliedPetSizeRef.current ?? compactSize,
        petViewportOffset: { x: origin.petViewportOffsetX, y: origin.petViewportOffsetY },
        topOverscroll: PET_WINDOW_TOP_OVERSCROLL,
      }),
    [compactSize, lastAppliedPetSizeRef]
  );

  const flushCharacterDragPosition = useCallback(() => {
    if (characterDragMoveDrainRef.current) {
      return characterDragMoveDrainRef.current;
    }

    if (!characterDragPendingRef.current && !isCharacterDraggingRef.current) {
      return Promise.resolve();
    }

    characterDragWindowMoveActiveRef.current = true;
    compactInternalMoveRef.current = true;
    const drain = (async () => {
      try {
        // 拖拽循环：每帧查询 cursorPosition()（物理像素、全局连续，GetCursorPos
        // 不经过 DIP 换算），与按下时校准的物理基准做差得目标位置，fire-and-forget
        // 发送 setPosition。相比「pointermove 里用 event.screenX 算目标」：
        // ① 位置源是原生物理值，跨 DPI 屏不随光标所在屏的 scale 换算基准变化，
        //    落点与鼠标实际位置精确一致（修复「跨屏落点错位」）；
        // ② 每帧取的都是那一刻的最新光标位置，天然跟手——鼠标快速甩动时循环
        //    每帧都在采样，而不是等下一个 mousemove 事件；
        // ③ 不 await IPC 返回，更新率 = rAF 频率，不受 IPC 往返延迟钳制。
        while (isCharacterDraggingRef.current && characterDragOriginRef.current) {
          const origin = characterDragOriginRef.current;
          const cursor = await cursorPosition().catch(() => null);
          if (!cursor) {
            await waitForNextAnimationFrame();
            continue;
          }
          // 边界未知时先取一次（首帧的边界查询与校准是并发的，很可能还没回来）：
          // 拿到边界之前绝不放行未钳制的目标，否则第一帧就会把宠物甩到屏幕外。
          if (!characterDragWorkAreaRef.current && !characterDragWorkAreaUnavailableRef.current) {
            await resolveDragWorkArea(cursor.x, cursor.y);
            if (!characterDragWorkAreaRef.current) {
              characterDragWorkAreaUnavailableRef.current = true;
            }
          }
          syncDragWorkArea(cursor.x, cursor.y);
          const target = clampCharacterDragTarget(resolveDragTarget(origin, cursor.x, cursor.y), origin);
          characterDragLastTargetRef.current = target;
          // 物理像素写入：跨 DPI 屏时 PhysicalPosition 不经过 scale 换算，
          // 窗口物理位置直接落在目标物理坐标上，避免 LogicalPosition 抖动。
          appWindow
            .setPosition(new PhysicalPosition(target.x, target.y))
            .catch(() => undefined);
          await waitForNextAnimationFrame();
        }
      } finally {
        characterDragMoveDrainRef.current = null;
        // 收尾落位：循环退出（松手）后，把最终目标 await 发送一次，保证窗口
        // 真正停在最后位置（fire-and-forget 的 in-flight 写入可能未完成，直接
        // 读 outerPosition 会拿到旧值）。最终目标优先取松手时写回的 pending。
        const finalTarget = characterDragPendingRef.current ?? characterDragLastTargetRef.current;
        if (finalTarget) {
          characterDragPendingRef.current = null;
          await appWindow
            .setPosition(new PhysicalPosition(Math.round(finalTarget.x), Math.round(finalTarget.y)))
            .catch(() => undefined);
        }
        if (!characterPointerDownRef.current && !isCharacterDraggingRef.current && !characterDragPendingRef.current) {
          releaseCharacterDragWindowMove();
        }
      }
    })();
    characterDragMoveDrainRef.current = drain;
    return drain;
  }, [clampCharacterDragTarget, releaseCharacterDragWindowMove, syncDragWorkArea]);

  const continueCharacterDrag = useCallback(
    (pointerScreenX: number, pointerScreenY: number) => {
      const pointerDown = characterPointerDownRef.current;
      if (!pointerDown) {
        return false;
      }

      const deltaX = pointerScreenX - pointerDown.screenX;
      const deltaY = pointerScreenY - pointerDown.screenY;
      const moveDistance = Math.hypot(deltaX, deltaY);
      if (moveDistance < PET_CLICK_DRAG_THRESHOLD_PX) {
        return false;
      }

      const lastHandledPointer = characterDragLastHandledPointerRef.current;
      if (
        lastHandledPointer &&
        lastHandledPointer.screenX === pointerScreenX &&
        lastHandledPointer.screenY === pointerScreenY
      ) {
        return true;
      }
      characterDragLastHandledPointerRef.current = { screenX: pointerScreenX, screenY: pointerScreenY };

      markCompactInteraction();
      characterPointerMovedRef.current = true;
      if (!isCharacterDraggingRef.current) {
        setIsCharacterDragging(true);
        void hidePetThoughtWindowForDrag();
      }
      isCharacterDraggingRef.current = true;
      // event.screenX/screenY 仅用于拖动判定与运动方向（同屏内 DIP 近似物理）；
      // 窗口目标位置一律由拖拽循环内的 cursorPosition() 物理像素计算。
      setCharacterDragMotionFromPointer(pointerScreenX, pointerScreenY, resolveCharacterDragMotion(deltaX, deltaY));

      if (!characterDragOriginRef.current) {
        // 基准坐标用物理像素：outerPosition() 原生物理值 + cursorPosition()
        // 原生物理光标位置。先占位、随后用 Tauri 官方 API 异步校准。
        // ⚠️ 不要用 window.screenX / event.screenX 做位置基准——它是逻辑/DIP
        // 值，多 DPI 下与物理像素有 scale 差，跨屏落点会错位。
        characterDragOriginRef.current = {
          screenX: pointerDown.screenX,
          screenY: pointerDown.screenY,
          windowX: Number(window.screenX || 0),
          windowY: Number(window.screenY || 0),
          cursorX: pointerScreenX,
          cursorY: pointerScreenY,
          scaleFactor: 1,
          petViewportOffsetY: lastAppliedPetViewportOffsetRef.current.y,
          petViewportOffsetX: lastAppliedPetViewportOffsetRef.current.x,
        };
        void Promise.all([appWindow.outerPosition(), cursorPosition(), appWindow.scaleFactor()])
          .then(async ([position, cursor, scale]) => {
            const origin = characterDragOriginRef.current;
            if (!origin || origin.screenX !== pointerDown.screenX) {
              return;
            }
            origin.windowX = position.x;
            origin.windowY = position.y;
            origin.cursorX = cursor.x;
            origin.cursorY = cursor.y;
            origin.scaleFactor = scale;
            // 先把光标所在显示器的工作区拿回来，再做第一次落位——否则首帧
            // 会因为「还没有边界」把窗口放到可见区域之外。
            await resolveDragWorkArea(cursor.x, cursor.y);
            // 校准完成：立即用可靠基准算一次当前位置，把第一帧基于占位基准
            // 的偏差拉回来。
            const calibratedTarget = clampCharacterDragTarget(resolveDragTarget(origin, cursor.x, cursor.y), origin);
            characterDragLastTargetRef.current = calibratedTarget;
            appWindow
              .setPosition(new PhysicalPosition(calibratedTarget.x, calibratedTarget.y))
              .catch(() => undefined);
            void flushCharacterDragPosition();
          })
          .catch(() => undefined);
      }

      // 确保拖拽循环在跑：目标位置由循环内每帧 cursorPosition() 计算，
      // pointermove 只负责唤醒/维持循环，位置永远是最新光标物理值。
      void flushCharacterDragPosition();
      return true;
    },
    [
      clampCharacterDragTarget,
      flushCharacterDragPosition,
      hidePetThoughtWindowForDrag,
      markCompactInteraction,
      resolveDragWorkArea,
      setCharacterDragMotionFromPointer,
    ]
  );

  const handleCharacterPointerDown = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      event.stopPropagation();
      markCompactInteraction();
      if (event.button !== 0) {
        characterPointerDownRef.current = null;
        characterDragOriginRef.current = null;
        characterDragLastTargetRef.current = null;
        characterPointerMovedRef.current = false;
        isCharacterDraggingRef.current = false;
        characterDragWindowMoveActiveRef.current = false;
        compactInternalMoveRef.current = false;
        setIsCharacterDragging(false);
        lastCharacterDragPointerRef.current = null;
        characterDragLastHandledPointerRef.current = null;
        characterDragMotionAccumRef.current = { x: 0, y: 0 };
        characterDragMotionRef.current = null;
        setCharacterDragMotion(null);
        return;
      }

      const isInCharacterHitArea = isCharacterPointerInHitArea(event.currentTarget, event.clientX, event.clientY);
      if (!isInCharacterHitArea) {
        clearPendingDragTimer(compactMenuCloseTimerRef.current);
        compactMenuCloseTimerRef.current = null;
        characterPointerDownRef.current = null;
        characterDragOriginRef.current = null;
        characterDragLastTargetRef.current = null;
        characterPointerMovedRef.current = false;
        characterDragWindowMoveActiveRef.current = false;
        compactInternalMoveRef.current = false;
        setIsCharacterDragging(false);
        lastCharacterDragPointerRef.current = null;
        characterDragLastHandledPointerRef.current = null;
        characterDragMotionAccumRef.current = { x: 0, y: 0 };
        characterDragMotionRef.current = null;
        setCharacterDragMotion(null);
        resetCompactFloatingUi();
        return;
      }

      isCharacterDraggingRef.current = false;
      characterDragLastTargetRef.current = null;
      lastCharacterDragPointerRef.current = null;
      characterDragLastHandledPointerRef.current = null;
      characterDragMotionAccumRef.current = { x: 0, y: 0 };
      characterDragMotionRef.current = null;
      setCharacterDragMotion(null);
      characterPointerDownRef.current = { screenX: event.screenX, screenY: event.screenY };
      characterDragOriginRef.current = null;
      // 丢弃上一次拖动残留的显示器工作区，避免用别的屏幕的边界去钳制本次拖动。
      characterDragWorkAreaRef.current = null;
      characterDragWorkAreaUnavailableRef.current = false;
      characterPointerMovedRef.current = false;
    },
    [markCompactInteraction, resetCompactFloatingUi]
  );

  const handleCharacterPointerMove = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      if (continueCharacterDrag(event.screenX, event.screenY)) {
        event.preventDefault();
      }
    },
    [continueCharacterDrag]
  );

  const handleCharacterPointerUp = useCallback(async () => {
    const pendingDragPosition = characterDragPendingRef.current ?? characterDragLastTargetRef.current;
    const didDrag = characterPointerMovedRef.current || isCharacterDraggingRef.current;
    // ⚠️ 必须**同步**落闸（在任何 await 之前）：浏览器的 click 事件紧跟 mouseup
    // 派发，而本函数在第一个 await 之后就被挂起了（等 rAF / IPC 往返，几十到
    // 几百 ms）。若把落闸放在 await 之后，click 早就先执行完了——表现为
    //「拖动宠物松手也会唤起主界面」，这是本次修复的根因。
    if (didDrag) {
      suppressPetClickUntilRef.current = Date.now() + PET_CLICK_SUPPRESS_AFTER_DRAG_MS;
    }
    // 松手：先把最终目标写回 pending（drain 收尾以它为准 await 落位），再清
    // 拖拽状态让循环退出，最后 await flush 等待最终位置真正写入完成。
    if (pendingDragPosition) {
      characterDragPendingRef.current = pendingDragPosition;
    }
    characterPointerDownRef.current = null;
    characterDragOriginRef.current = null;
    characterDragLastTargetRef.current = null;
    isCharacterDraggingRef.current = false;
    // 拖拽放置后刷新交互豁免：松手瞬间若不延长，followCursorScreen（鼠标随航）
    // 的 monitor sync 会在 900ms 豁免到期后把宠物拉回光标所在屏，表现为
    // 「拖到副屏一松手就弹回原屏」。
    markCompactInteraction();
    if (characterDragRafRef.current !== null) {
      window.cancelAnimationFrame(characterDragRafRef.current);
      characterDragRafRef.current = null;
    }
    await flushCharacterDragPosition();
    // 与 onMoved 一致：持久化「宠物本体」的视觉位置。拖拽目标本身就是物理像素、
    // 松手后窗口物理位置即目标，所以这里读回逻辑位置后按同一 scaleFactor 换算成
    // 物理再落库（存储口径见 persistCompactPosition）。
    const scaleFactor = await appWindow.scaleFactor();
    const position = (await appWindow.outerPosition()).toLogical(scaleFactor);
    const petOffset = lastAppliedPetViewportOffsetRef.current;
    const finalVisualPosition = {
      x: Math.round(position.x + petOffset.x),
      y: toVisualPetWindowY(position.y) + petOffset.y,
    };
    // 持久化口径统一为「物理像素 + 所属屏 scale」：拖拽目标本身就是物理像素，
    // 松手后窗口物理位置即目标；这里把逻辑空间的视觉位置按同一 scaleFactor 换算成物理。
    // （想法气泡窗口要的是逻辑矩形，所以 finalVisualPosition 仍按逻辑值传下去。）
    const physicalVisualPosition = toCompactPhysicalPosition(finalVisualPosition, scaleFactor);
    const lastPersisted = characterDragLastPersistedRef.current;
    if (
      !lastPersisted ||
      lastPersisted.x !== physicalVisualPosition.x ||
      lastPersisted.y !== physicalVisualPosition.y
    ) {
      persistCompactPosition(physicalVisualPosition, scaleFactor);
      characterDragLastPersistedRef.current = physicalVisualPosition;
    }
    await updatePetThoughtWindowForRect({
      left: finalVisualPosition.x,
      top: finalVisualPosition.y,
      width: compactSize.width,
      height: compactSize.height,
    });
    characterPointerMovedRef.current = false;
    setIsCharacterDragging(false);
    lastCharacterDragPointerRef.current = null;
    characterDragLastHandledPointerRef.current = null;
    characterDragMotionAccumRef.current = { x: 0, y: 0 };
    characterDragMotionRef.current = null;
    setCharacterDragMotion(null);
    if (!pendingDragPosition && !characterDragMoveDrainRef.current) {
      releaseCharacterDragWindowMove();
    }
  }, [compactSize.height, compactSize.width, flushCharacterDragPosition, markCompactInteraction, releaseCharacterDragWindowMove, updatePetThoughtWindowForRect]);

  // Pet-mode window drag.
  //
  // Reuses the SAME JS-driven drag loop the character uses: arming the press by
  // setting characterPointerDownRef makes the always-on window-capture listener
  // (continueCharacterDrag) drive the drag. That loop moves the window via
  // setPosition on every pointer move AND updates characterDragMotion to the
  // running direction, so the webview keeps repainting and the pet's running
  // animation actually plays.
  //
  // A previous version used appWindow.startDragging() (OS-native drag). That
  // freezes the webview for the duration of the drag, so the animation never
  // repaints — the pet looked like it only ever waved. JS-driven drag avoids
  // that. The capture-phase listener also keeps working even when the cursor
  // leaves the (small) pet button, which fixed the earlier "unresponsive drag".
  const handlePetPointerDown = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      if (!isCharacterPointerInHitArea(event.currentTarget, event.clientX, event.clientY)) {
        return;
      }
      event.preventDefault();
      markCompactInteraction();
      void raiseCompactWindow();
      if (event.button !== 0) {
        return;
      }
      if (isCharacterDraggingRef.current || characterPointerDownRef.current) {
        return;
      }
      // Arm the shared drag loop. No hit-area check here — any press on the
      // pet body should start a drag.
      characterPointerDownRef.current = { screenX: event.screenX, screenY: event.screenY };
      characterDragOriginRef.current = null;
      // 丢弃上一次拖动残留的显示器工作区，避免用别的屏幕的边界去钳制本次拖动。
      characterDragWorkAreaRef.current = null;
      characterDragWorkAreaUnavailableRef.current = false;
      characterPointerMovedRef.current = false;
      characterDragLastTargetRef.current = null;
      characterDragLastHandledPointerRef.current = null;
      lastCharacterDragPointerRef.current = null;
      characterDragMotionAccumRef.current = { x: 0, y: 0 };
      characterDragMotionRef.current = null;
      setCharacterDragMotion(null);
      isCharacterDraggingRef.current = false;
      setIsCharacterDragging(false);
      compactInternalMoveRef.current = false;
      characterDragWindowMoveActiveRef.current = false;
    },
    [markCompactInteraction, raiseCompactWindow]
  );

  // Kept for wiring compatibility; the always-on window-capture mouseup
  // listener owns the canonical drag cleanup (handleCharacterPointerUp).
  const handlePetPointerMove = useCallback(() => {}, []);

  // The shared drag loop's window mouseup handler already calls
  // handleCharacterPointerUp, which resets state and persists the position.
  // This is a no-op kept for wiring compatibility.
  const handlePetPointerUp = useCallback(() => {}, []);

  /**
   * 同步判断「这次 click 其实是拖拽的收尾」。click 一定晚于 mouseup，而
   * handleCharacterPointerUp 的重置逻辑排在 await 之后，所以此刻这些 ref 还
   * 保留着刚结束的那次拖拽的信息，可被 click 直接读取。
   */
  const shouldSuppressPetClick = useCallback(
    () =>
      isCharacterDraggingRef.current ||
      characterPointerMovedRef.current ||
      Date.now() <= suppressPetClickUntilRef.current,
    []
  );

  const handlePetPrimaryClick = useCallback(async () => {
    // 拖拽收尾的 click：直接吞掉，不动主界面。
    if (shouldSuppressPetClick()) {
      isCharacterDraggingRef.current = false;
      characterPointerMovedRef.current = false;
      return;
    }
    suppressCompactBlur();

    // 单击只做一件事：把主界面唤到最前（show + unminimize + focus）。
    //
    // 这里原本是「切换」：`isVisible() && !isMinimized()` 时改为 `minimize()`。
    // 但 Windows 的 isVisible 只表示「窗口没有最小化」，主窗口被别的应用挡住时同样
    // 为真 → 第一次点击只是把它**悄悄最小化**（用户什么都看不到），要点第二次才真正
    // 出现，表现为「宠物有时要点两次才能打开主页面」。
    // 也不能改用「主窗口是否处于前台」来判定：点击小窗会激活小窗，主窗口随即失焦，
    // 等 click 回调执行时查焦点必然是 false。
    // 于是不再保留任何不可见的动作——可见 / 最小化 / 被挡住，一律前置。
    // 收起主界面仍可用主窗口标题栏的收起按钮（`onMinimizeToCompact`）。
    await onRestoreMain(false, { restoreGeometry: false });
  }, [onRestoreMain, shouldSuppressPetClick, suppressCompactBlur]);

  return {
    shouldSuppressPetClick,
    setCharacterDragMotionFromPointer,
    flushCharacterDragPosition,
    continueCharacterDrag,
    handleCharacterPointerDown,
    handleCharacterPointerMove,
    handleCharacterPointerUp,
    handlePetPointerDown,
    handlePetPointerMove,
    handlePetPointerUp,
    handlePetPrimaryClick,
  };
}
