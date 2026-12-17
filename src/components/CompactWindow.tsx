import { useEffect, useRef, useState, type CSSProperties, type Dispatch, type MouseEvent, type SetStateAction, type WheelEvent } from "react";
import type { CompactReply } from "../app/types";
import { emit, emitTo } from "@tauri-apps/api/event";
import { ChevronDown, MessageCirclePlus } from "lucide-react";
import { PET_THOUGHT_WINDOW_LABEL } from "../app/constants";
import { getPetThoughtKey } from "../app/petThoughts";
import type { PetThoughtState } from "../app/types";
import type { PetThoughtPlacement } from "../app/window";
import type { CompactAppearance } from "../hooks/useCompactWindowState";
import { resolveCompactBallEdge } from "../hooks/compactWindowGeometry";
import { getCodexPetViewportSize } from "../app/pets/codexPetSizing";
import type { CodexPetPackage } from "../app/pets/codexPetTypes";
import DesktopPet, { type DesktopPetState } from "./DesktopPet";
import CompactQueryPanel from "./compact/CompactQueryPanel";
import PetThoughtBubble from "./compact/PetThoughtBubble";

type CompactWindowProps = {
  codexPetPackage: CodexPetPackage | null;
  compactAppearance: CompactAppearance;
  compactQuery: string;
  compactReply: CompactReply | null;
  petThought: PetThoughtState | null;
  petThoughtQueue: PetThoughtState[];
  petThoughtCount: number;
  petThoughtPlacement: PetThoughtPlacement;
  arePetThoughtsCollapsed: boolean;
  /** 窗口几何是否已撑到气泡所需尺寸；false 时先不渲染气泡，避免被窗口边界裁切。 */
  canRenderPetThoughtBubbles: boolean;
  compactSize: { width: number; height: number };
  compactStyle: CSSProperties;
  isCompactMenuOpen: boolean;
  isCompactQueryOpen: boolean;
  isCompactReplyLoading: boolean;
  isCharacterDragging: boolean;
  previewCharacterScale: number | null;
  visibleCompactMenuSide: "left" | "right";
  isNormalCompactGeometryReady: boolean;
  characterDragMotion: DesktopPetState | null;
  omniSmallIconSrc: string;
  onCharacterContextMenu: (e: MouseEvent<HTMLDivElement>) => void | Promise<void>;
  onCharacterPointerDown: (e: MouseEvent<HTMLButtonElement>) => void;
  onCharacterPointerMove: (e: MouseEvent<HTMLButtonElement>) => void;
  onCharacterPointerUp: () => void;
  onPetPointerDown: (e: MouseEvent<HTMLButtonElement>) => void;
  onPetPointerMove: (e: MouseEvent<HTMLButtonElement>) => void;
  onPetPointerUp: () => void;
  onCancelCompactMenuClose: () => void;
  onCloseCompactMenuNow: (reason?: string) => void;
  onCompactDrag: (e: MouseEvent<HTMLDivElement>) => void | Promise<void>;
  onCompactQuerySubmit: (openMain?: boolean) => void | Promise<void>;
  onCompactWheel: (e: WheelEvent<HTMLDivElement>) => void;
  onOpenCompactMenu: (
    clientX?: number,
    clientY?: number,
    anchorBounds?: { x: number; y: number; width: number; height: number }
  ) => void | Promise<void>;
  onOpenCompactQuery: () => void | Promise<void>;
  onPetPrimaryClick: () => void | Promise<void>;
  /** 同步判断本次 click 是否只是拖拽收尾（用于跳过点击反馈动画）。 */
  onIsPetClickSuppressed: () => boolean;
  onPointerHitTest: (element: HTMLElement, clientX: number, clientY: number) => boolean;
  onSetCompactQuery: Dispatch<SetStateAction<string>>;
  onSetCompactReply: Dispatch<SetStateAction<CompactReply | null>>;
  onSetArePetThoughtsCollapsed: Dispatch<SetStateAction<boolean>>;
  onSetIsCompactQueryOpen: Dispatch<SetStateAction<boolean>>;
  onSetIsCompactReplyLoading: Dispatch<SetStateAction<boolean>>;
};

export default function CompactWindow({
  codexPetPackage,
  compactAppearance,
  compactQuery,
  compactReply,
  petThought,
  petThoughtQueue,
  petThoughtCount,
  petThoughtPlacement,
  arePetThoughtsCollapsed,
  canRenderPetThoughtBubbles,
  compactSize,
  compactStyle,
  isCompactMenuOpen,
  isCompactQueryOpen,
  isCompactReplyLoading,
  isCharacterDragging,
  previewCharacterScale,
  characterDragMotion,
  omniSmallIconSrc,
  visibleCompactMenuSide,
  isNormalCompactGeometryReady,
  onCharacterContextMenu,
  onCharacterPointerDown,
  onCharacterPointerMove,
  onCharacterPointerUp,
  onPetPointerDown,
  onPetPointerMove,
  onPetPointerUp,
  onCancelCompactMenuClose,
  onCloseCompactMenuNow,
  onCompactDrag,
  onCompactQuerySubmit,
  onCompactWheel,
  onOpenCompactMenu,
  onOpenCompactQuery,
  onPetPrimaryClick,
  onIsPetClickSuppressed,
  onPointerHitTest,
  onSetCompactQuery,
  onSetCompactReply,
  onSetArePetThoughtsCollapsed,
  onSetIsCompactQueryOpen,
  onSetIsCompactReplyLoading,
}: CompactWindowProps) {
  const closeReply = () => {
    onSetCompactReply(null);
    onSetIsCompactReplyLoading(false);
  };
  const isPetAppearance = compactAppearance === "pet";
  const isAnimatedAppearance = isPetAppearance;
  const isFloatingUiOpen =
    isCompactMenuOpen || isCompactQueryOpen || isCompactReplyLoading || Boolean(compactReply);
  const isPetThoughtToggleVisible =
    isPetAppearance &&
    petThoughtCount > 0 &&
    !isCharacterDragging &&
    !isCompactMenuOpen &&
    !isCompactQueryOpen &&
    !isCompactReplyLoading &&
    !compactReply;
  const resolvedPetThoughtQueue = petThoughtQueue.length > 0 ? petThoughtQueue : petThought ? [petThought] : [];
  const visiblePetThoughts = petThoughtPlacement === "top" ? [...resolvedPetThoughtQueue].reverse() : resolvedPetThoughtQueue;
  const isInlinePetThoughtStackVisible =
    isPetThoughtToggleVisible &&
    resolvedPetThoughtQueue.length > 0 &&
    typeof previewCharacterScale !== "number" &&
    // 窗口还没撑到气泡所需尺寸时先不渲染：否则 250px 宽的气泡会被窗口边界裁成残片。
    canRenderPetThoughtBubbles;
  const petViewportSize = getCodexPetViewportSize(compactSize);
  const petRenderHeight = petViewportSize.height;
  const petRenderWidth = petViewportSize.width;
  const petThoughtBubbleWidth = 250;
  const petThoughtSafeGap = 12;
  const compactStyleVars = compactStyle as CSSProperties & Record<string, string | number | undefined>;
  const rawPetThoughtViewportOffsetX = compactStyleVars["--pet-viewport-offset-x"];
  const parsedPetThoughtViewportOffsetX =
    typeof rawPetThoughtViewportOffsetX === "number"
      ? rawPetThoughtViewportOffsetX
      : typeof rawPetThoughtViewportOffsetX === "string"
        ? Number.parseFloat(rawPetThoughtViewportOffsetX)
        : 0;
  const petThoughtViewportOffsetX = Number.isFinite(parsedPetThoughtViewportOffsetX) ? parsedPetThoughtViewportOffsetX : 0;
  const petThoughtViewportWidth = compactSize.width + petThoughtViewportOffsetX * 2;
  const petThoughtStackMinLeft = -petThoughtViewportOffsetX + petThoughtSafeGap;
  const petThoughtStackMaxLeft = compactSize.width + petThoughtViewportOffsetX - petThoughtBubbleWidth - petThoughtSafeGap;
  const petThoughtStackPreferredLeft = (petThoughtViewportWidth - petThoughtBubbleWidth) / 2 - petThoughtViewportOffsetX;
  const petThoughtStackLeft = Math.round(
    Math.min(petThoughtStackMaxLeft, Math.max(petThoughtStackMinLeft, petThoughtStackPreferredLeft))
  );
  const petThoughtTailX = Math.max(
    18,
    Math.min(
      petThoughtBubbleWidth - 18,
      Math.round(petRenderWidth * 0.74 - petThoughtStackLeft)
    )
  );
  const petButtonRef = useRef<HTMLButtonElement | null>(null);
  const petAnchorRef = useRef<HTMLDivElement | null>(null);
  const [petCelebrateReply, setPetCelebrateReply] = useState(false);
  const [petClickBounce, setPetClickBounce] = useState(false);
  const [isPetHovered, setIsPetHovered] = useState(false);
  const [petWavingHold, setPetWavingHold] = useState(false);
  const petHoverGraceRef = useRef<number | null>(null);
  const petState: DesktopPetState = characterDragMotion
    ? characterDragMotion
    : petClickBounce
      ? "jumping"
    : compactReply?.isError
      ? "failed"
      : petCelebrateReply
        ? "review"
        : isCompactReplyLoading || compactReply
          ? "waiting"
          : isCompactMenuOpen || isCompactQueryOpen || isPetHovered || petWavingHold
            ? "waving"
            : "idle";

  useEffect(() => {
    if (!compactReply || compactReply.isError) {
      setPetCelebrateReply(false);
      return;
    }
    setPetCelebrateReply(true);
    const timer = window.setTimeout(() => {
      setPetCelebrateReply(false);
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [compactReply]);

  useEffect(() => {
    if (!petClickBounce) {
      return;
    }
    const timer = window.setTimeout(() => {
      setPetClickBounce(false);
    }, 760);
    return () => window.clearTimeout(timer);
  }, [petClickBounce]);

  useEffect(() => {
    if (isCompactMenuOpen || isCompactQueryOpen || isPetHovered) {
      setPetWavingHold(true);
      return;
    }
    const timer = window.setTimeout(() => {
      setPetWavingHold(false);
    }, 220);
    return () => window.clearTimeout(timer);
  }, [isCompactMenuOpen, isCompactQueryOpen, isPetHovered]);

  useEffect(() => {
    if (petThoughtCount <= 0) {
      onSetArePetThoughtsCollapsed(false);
    }
  }, [onSetArePetThoughtsCollapsed, petThoughtCount]);


  const isPointerInsideVisibleFloatingUi = (target: EventTarget | null) => {
    if (!(target instanceof HTMLElement)) {
      return false;
    }

    return Boolean(
      target.closest(
        ".compact-menu, .compact-submenu, .compact-query, .compact-ask-popover, .compact-reply, .compact-menu-anchor, .compact-button--pet, .pet-thought-compact-toggle, .compact-pet-thought-stack"
      )
    );
  };

  // 悬浮球贴窗口哪一边。判据与窗口几何共用 resolveCompactBallEdge —— 只认**持久**的
  // 菜单方向，绝不能掺 isCompactMenuOpen：这个 class 在 React 提交那一帧就换边，而窗口
  // x 的补偿要晚数个 IPC 往返；掺了开关态就会在展开/收起的那几帧把球画到窗口另一侧，
  // 展开态窗口宽达 812，于是看起来就是「球瞬移一整个窗口宽」。
  const isQueryPresentationReady = isPetAppearance || !isCompactQueryOpen || isNormalCompactGeometryReady;
  const isBallRightAnchored = !isAnimatedAppearance && resolveCompactBallEdge(visibleCompactMenuSide) === "right";

  return (
    <div
      className={`compact-shell ${isFloatingUiOpen ? "" : "drag-region"} ${
        isBallRightAnchored ? "compact-shell--menu-left" : ""
      } ${
        isCompactQueryOpen && !isPetAppearance && isQueryPresentationReady ? "compact-shell--query-open" : ""
      } ${
        isPetAppearance && (isCompactQueryOpen || isCompactReplyLoading || compactReply)
          ? "compact-shell--pet-expanded"
          : ""
      }`}
      onMouseDownCapture={(e) => {
        const target = e.target as HTMLElement;
        // The ball owns its press in every appearance. Hover can open the
        // menu before mousedown, so treating the ball as an outside click here
        // closes it before the button's click handler even runs.
        if (target.closest(".compact-button--brand")) {
          return;
        }
        const isInsideFloatingPanel = Boolean(
          target.closest(".compact-query") || target.closest(".compact-ask-popover") ||
          target.closest(".compact-reply") || target.closest(".compact-menu") || target.closest(".compact-submenu")
        );
        const hasFloatingPanel = Boolean(isCompactMenuOpen || isCompactQueryOpen || isCompactReplyLoading || compactReply);

        if (hasFloatingPanel && !isInsideFloatingPanel) {
          e.preventDefault();
          e.stopPropagation();
          onCloseCompactMenuNow();
          onSetIsCompactQueryOpen(false);
          closeReply();
          return;
        }

        if (isPetAppearance && isCompactQueryOpen && !isInsideFloatingPanel) {
          e.preventDefault();
          e.stopPropagation();
          onSetIsCompactQueryOpen(false);
          closeReply();
          return;
        }

      }}
      onMouseDown={onCompactDrag}
      onWheel={onCompactWheel}
    >
      <div
        className={`compact-hover-zone ${isAnimatedAppearance ? "compact-hover-zone--character" : ""} ${
          isPetAppearance ? "compact-hover-zone--pet" : ""
        }`}
        onMouseMove={(event) => {
          if (isPetAppearance) {
            return;
          }
          // 菜单由进入/离开整个悬浮窗口（根 div 处理器）控制。
          if (isCompactMenuOpen && isPointerInsideVisibleFloatingUi(event.target)) {
            onCancelCompactMenuClose();
          }
        }}
        onMouseEnter={
          () => {
            if (isPetAppearance) {
              if (petHoverGraceRef.current !== null) {
                window.clearTimeout(petHoverGraceRef.current);
                petHoverGraceRef.current = null;
              }
              setIsPetHovered(true);
              // 宠物菜单改为右键展开，hover 不再自动打开。
              return;
            }
            if (!isCompactQueryOpen) {
              onCancelCompactMenuClose();
            }
          }
        }
        onMouseLeave={
          () => {
            if (isPetAppearance) {
              if (petHoverGraceRef.current !== null) {
                window.clearTimeout(petHoverGraceRef.current);
              }
              petHoverGraceRef.current = window.setTimeout(() => {
                setIsPetHovered(false);
                petHoverGraceRef.current = null;
              }, 140);
            }
          }
        }
      >
        <div
          className={`compact-bar ${isAnimatedAppearance ? "compact-bar--character" : ""} ${
            isPetAppearance ? "compact-bar--pet" : ""
          }`}
          style={
            isPetAppearance
              ? ({
                  ...compactStyle,
                  "--pet-decoration-offset-top": "16px",
                  "--pet-thought-toggle-x": `${Math.round(petRenderWidth * 1.02)}px`,
                  "--pet-thought-toggle-y": `${Math.round(petRenderHeight * 0.02)}px`,
                } as CSSProperties)
              : compactStyle
          }
        >
          <div
            className="compact-menu-anchor no-drag"
            onContextMenu={
              isAnimatedAppearance || isPetAppearance
                ? onCharacterContextMenu
                : undefined
            }
          >
            <button
              ref={petButtonRef}
              type="button"
              className={`compact-button compact-button--brand no-drag ${isAnimatedAppearance ? "compact-button--character" : ""} ${
                isPetAppearance ? "compact-button--pet" : ""
              }`}
              onMouseDown={
                isPetAppearance
                  ? onPetPointerDown
                  : isAnimatedAppearance
                  ? onCharacterPointerDown
                  : (e) => {
                      e.preventDefault();
                      e.stopPropagation();
                    }
              }
              onDoubleClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
              }}
              onMouseMove={
                isPetAppearance
                  ? (e) => {
                      const nextCursor = onPointerHitTest(e.currentTarget, e.clientX, e.clientY) ? "grab" : "default";
                      e.currentTarget.style.cursor = nextCursor;
                      onPetPointerMove(e);
                    }
                  : isAnimatedAppearance
                  ? (e) => {
                      const nextCursor = onPointerHitTest(e.currentTarget, e.clientX, e.clientY) ? "grab" : "default";
                      e.currentTarget.style.cursor = nextCursor;
                      onCharacterPointerMove(e);
                    }
                  : undefined
              }
              onMouseUp={isPetAppearance ? onPetPointerUp : isAnimatedAppearance ? onCharacterPointerUp : undefined}
              onMouseLeave={
                isAnimatedAppearance
                  ? (e) => {
                      e.currentTarget.style.cursor = "default";
                    }
                  : undefined
              }
              onClick={(event) => {
                if (isPetAppearance) {
                  event.stopPropagation();
                  if (!onPointerHitTest(event.currentTarget, event.clientX, event.clientY)) {
                    return;
                  }
                  // 拖拽收尾触发的 click 不做点击反馈（回弹动画），否则看起来
                  // 像是「拖完还被点了一下」。
                  if (!onIsPetClickSuppressed()) {
                    setPetClickBounce(true);
                  }
                  void onPetPrimaryClick();
                  return;
                }
                event.stopPropagation();
                if (isCompactQueryOpen) {
                  onSetIsCompactQueryOpen(false);
                  return;
                }
                if (isCompactMenuOpen) {
                  onCloseCompactMenuNow("pet-click-toggle");
                  return;
                }
                const rect = event.currentTarget.getBoundingClientRect();
                void onOpenCompactMenu(
                  rect.left + rect.width / 2,
                  rect.top + rect.height / 2,
                  isPetAppearance
                    ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
                    : undefined
                );
              }}
              data-hit-mode={isPetAppearance ? "pet" : undefined}
              aria-label={isPetAppearance ? "\u6253\u5f00\u4e3b\u754c\u9762" : "\u6253\u5f00\u83dc\u5355"}
            >
              {isPetAppearance ? (
                <DesktopPet
                  ref={petAnchorRef}
                  width={petRenderWidth}
                  height={petRenderHeight}
                  state={petState}
                  packageData={codexPetPackage}
                />
              ) : (
                <img src={omniSmallIconSrc} alt="Omni" className="compact-button__icon" />
              )}
            </button>

            {isPetThoughtToggleVisible ? (
              <button
                type="button"
                className={`pet-thought-compact-toggle ${arePetThoughtsCollapsed ? "pet-thought-compact-toggle--collapsed" : ""} no-drag`}
                onMouseDown={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                }}
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  const nextCollapsed = !arePetThoughtsCollapsed;
                  onSetArePetThoughtsCollapsed(nextCollapsed);
                  void emit("omni-pet-thought-collapse-changed", { collapsed: nextCollapsed });
                  void emitTo(PET_THOUGHT_WINDOW_LABEL, "omni-pet-thought-collapse-changed", { collapsed: nextCollapsed });
                }}
                aria-label={arePetThoughtsCollapsed ? `Expand ${petThoughtCount} thought bubbles` : "Collapse thought bubbles"}
                title={arePetThoughtsCollapsed ? `${petThoughtCount} topics` : "Collapse thought bubbles"}
              >
                {arePetThoughtsCollapsed ? petThoughtCount : <ChevronDown size={16} strokeWidth={1.8} aria-hidden="true" focusable="false" />}
              </button>
            ) : null}

            {isInlinePetThoughtStackVisible ? (
              <div
                className={`compact-pet-thought-stack compact-pet-thought-stack--${petThoughtPlacement} ${
                  arePetThoughtsCollapsed ? "compact-pet-thought-stack--collapsed" : ""
                } no-drag`}
                style={
                  {
                    "--pet-thought-inline-width": `${petThoughtBubbleWidth}px`,
                    "--pet-thought-inline-safe-gap": `${petThoughtSafeGap}px`,
                    "--pet-thought-inline-left": `${petThoughtStackLeft}px`,
                    "--pet-thought-tail-x": `${petThoughtTailX}px`,
                  } as CSSProperties
                }
              >
                {visiblePetThoughts.slice(0, 3).map((thought) => (
                  <PetThoughtBubble
                    key={getPetThoughtKey(thought)}
                    thought={thought}
                    placement={petThoughtPlacement}
                    usePortal={false}
                    stacked
                    collapsed={arePetThoughtsCollapsed}
                  />
                ))}
              </div>
            ) : null}

          </div>

          {isCompactQueryOpen && !isPetAppearance && isQueryPresentationReady && (
            <CompactQueryPanel
              compactQuery={compactQuery}
              isCharacterAppearance={isAnimatedAppearance}
              variant="default"
              onChange={onSetCompactQuery}
              onClose={() => onSetIsCompactQueryOpen(false)}
              onSubmit={onCompactQuerySubmit}
            />
          )}

          {isCompactQueryOpen && isPetAppearance && (
            <CompactQueryPanel
              compactQuery={compactQuery}
              isCharacterAppearance={isAnimatedAppearance}
              variant="pet"
              onChange={onSetCompactQuery}
              onClose={() => onSetIsCompactQueryOpen(false)}
              onSubmit={onCompactQuerySubmit}
            />
          )}

          {!isPetAppearance && (!isCompactQueryOpen || !isQueryPresentationReady) && (
            <div className={`compact-bar__actions no-drag ${isPetAppearance ? "compact-bar__actions--pet" : ""}`}>
              <button
                type="button"
                className="compact-button compact-button--quick-ask no-drag"
                onMouseDown={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                }}
                onDoubleClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                }}
                onClick={() => {
                  void onOpenCompactQuery();
                }}
                aria-label="快速提问"
                title="快速提问"
              >
                <MessageCirclePlus className="compact-button__quick-ask" strokeWidth={1.8} aria-hidden="true" />
              </button>

            </div>
          )}
        </div>

      </div>
    </div>
  );
}
