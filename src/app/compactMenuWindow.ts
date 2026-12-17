import { PhysicalPosition, PhysicalSize } from "@tauri-apps/api/dpi";
import { emitTo, listen } from "@tauri-apps/api/event";
import { monitorFromPoint } from "@tauri-apps/api/window";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import type { BasicSettings, ExternalChatEntry } from "./types";
import type { CompactAppearance } from "../hooks/useCompactWindowState";
import {
  COMPACT_MENU_EDGE_PADDING,
  COMPACT_MENU_GAP,
  COMPACT_MENU_SUBMENU_HEIGHT,
  COMPACT_MENU_WIDTH,
  clampToRange,
  getCompactMenuTotalWidth,
} from "../hooks/compactMenuGeometry";
import { COMPACT_MENU_WINDOW_LABEL } from "./constants";
import { getPhysicalWorkArea } from "./window";

const COMPACT_MENU_WINDOW_WIDTH =
  getCompactMenuTotalWidth() + COMPACT_MENU_EDGE_PADDING * 2;
const COMPACT_MENU_WINDOW_HEIGHT =
  COMPACT_MENU_SUBMENU_HEIGHT + COMPACT_MENU_EDGE_PADDING * 2;
const COMPACT_MENU_PANEL_HEIGHT = 208;
const MENU_ANCHOR_OFFSET_Y = 16;
export const COMPACT_MENU_WINDOW_CONFIG_KEY = "omni_compact_menu_window_config";
export const COMPACT_MENU_WINDOW_RENDER_READY_EVENT = "omni-compact-menu-render-ready";
export const COMPACT_MENU_WINDOW_LAYOUT_EVENT = "omni-compact-menu-layout";

type CompactMenuSide = "left" | "right";

type PhysicalRect = {
  left: number;
  top: number;
  right: number;
  bottom: number;
};

export type CompactMenuHostBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
};

type CompactMenuWindowLayout = {
  side: CompactMenuSide;
  x: number;
  y: number;
  width: number;
  height: number;
  menuPosition: { x: number; y: number };
};

export type CompactMenuWindowLayoutPayload = Pick<
  CompactMenuWindowLayout,
  "side" | "menuPosition"
>;

export type CompactMenuWindowShowPayload = {
  renderId: string;
  compactAppearance: CompactAppearance;
  characterScale: number;
  followCursorScreen: boolean;
  menuSide: CompactMenuSide;
  submenuSide: CompactMenuSide;
  menuPosition: { x: number; y: number };
  menuHeight?: number;
  entries: ExternalChatEntry[];
};

export type CompactMenuWindowRenderReadyPayload = {
  renderId: string;
  menuHeight?: number;
};

export type CompactMenuWindowAction =
  | { type: "appearance"; appearance: CompactAppearance }
  | { type: "external-chat"; entry: ExternalChatEntry }
  | { type: "settings" }
  | { type: "scale-reset" }
  | { type: "update-basic-settings"; patch: Partial<BasicSettings> }
  | { type: "close" };

export function resolveCompactMenuWindowLayout(
  anchor: { x: number; y: number },
  workArea: PhysicalRect,
  scaleFactor: number,
  hostBounds?: CompactMenuHostBounds,
  panelHeight = COMPACT_MENU_PANEL_HEIGHT
): CompactMenuWindowLayout {
  const scale = scaleFactor > 0 ? scaleFactor : 1;
  const width = Math.round(COMPACT_MENU_WINDOW_WIDTH * scale);
  const height = Math.round(COMPACT_MENU_WINDOW_HEIGHT * scale);
  const padding = Math.round(COMPACT_MENU_EDGE_PADDING * scale);
  const gap = Math.round(COMPACT_MENU_GAP * scale);
  const menuHeight = Math.round(panelHeight * scale);
  const menuWidth = Math.round(COMPACT_MENU_WIDTH * scale);
  const submenuWidth = Math.round((COMPACT_MENU_WINDOW_WIDTH - COMPACT_MENU_EDGE_PADDING * 2 - COMPACT_MENU_WIDTH - COMPACT_MENU_GAP) * scale);
  const hostRight = hostBounds ? hostBounds.x + hostBounds.width : anchor.x;
  const hostLeft = hostBounds ? hostBounds.x : anchor.x;
  const hostCenterX = hostBounds ? hostBounds.x + hostBounds.width / 2 : anchor.x;
  const rightSpace = workArea.right - hostRight;
  const leftSpace = hostLeft - workArea.left;
  const side: CompactMenuSide =
    rightSpace >= width || (leftSpace < width && workArea.right - hostCenterX >= hostCenterX - workArea.left)
      ? "right"
      : "left";
  const menuX = side === "right" ? padding : padding + submenuWidth + gap;
  const desiredX =
    side === "right"
      ? hostRight + gap - menuX
      : hostLeft - gap - (menuX + menuWidth);
  const preferredMenuTop = anchor.y - Math.round(MENU_ANCHOR_OFFSET_Y * scale);
  const minMenuTop = workArea.top + padding;
  const maxMenuTop = Math.max(minMenuTop, workArea.bottom - padding - menuHeight);
  const menuTop = clampToRange(
    preferredMenuTop,
    minMenuTop,
    maxMenuTop
  );
  const desiredY = menuTop - padding;
  const maxX = Math.max(workArea.left, workArea.right - width);
  const maxY = Math.max(workArea.top, workArea.bottom - height);
  const y = Math.round(clampToRange(desiredY, workArea.top, maxY));

  return {
    side,
    x: Math.round(clampToRange(desiredX, workArea.left, maxX)),
    y,
    width,
    height,
    menuPosition: {
      x: Math.round(menuX / scale),
      y: Math.round((menuTop - y) / scale),
    },
  };
}

async function ensureCompactMenuWindow() {
  const menuWindow = await WebviewWindow.getByLabel(COMPACT_MENU_WINDOW_LABEL);
  if (menuWindow) {
    return menuWindow;
  }
  throw new Error(
    `紧凑菜单窗口未初始化：请确认 Tauri 配置包含 ${COMPACT_MENU_WINDOW_LABEL} 窗口`
  );
}

async function createMenuRenderWaiter(renderId: string) {
  let settled = false;
  let resolveRendered: ((payload: CompactMenuWindowRenderReadyPayload) => void) | undefined;
  const rendered = new Promise<CompactMenuWindowRenderReadyPayload>((resolve) => {
    resolveRendered = resolve;
  });
  const unlisten = await listen<CompactMenuWindowRenderReadyPayload>(
    COMPACT_MENU_WINDOW_RENDER_READY_EVENT,
    (event) => {
      if (event.payload?.renderId === renderId) {
        settled = true;
        resolveRendered?.(event.payload);
      }
    }
  );

  return {
    wait: async () => {
      let timeoutId: number | undefined;
      try {
        return await Promise.race([
          rendered,
          new Promise<undefined>((resolve) => {
            timeoutId = window.setTimeout(resolve, 1200);
          }),
        ]);
      } finally {
        if (timeoutId !== undefined) {
          window.clearTimeout(timeoutId);
        }
        settled = true;
        unlisten();
      }
    },
    dispose: () => {
      if (!settled) {
        unlisten();
      }
    },
  };
}

export async function showCompactMenuWindow(
  anchor: { x: number; y: number },
  payload: Omit<
    CompactMenuWindowShowPayload,
    "renderId" | "menuSide" | "submenuSide" | "menuPosition"
  >,
  hostBounds?: CompactMenuHostBounds
) {
  const monitor = await monitorFromPoint(Math.round(anchor.x), Math.round(anchor.y));
  if (!monitor) {
    throw new Error("无法定位紧凑菜单所在显示器");
  }
  const workArea = getPhysicalWorkArea(monitor);
  let layout = resolveCompactMenuWindowLayout(
    anchor,
    workArea,
    monitor.scaleFactor || 1,
    hostBounds
  );
  const showPayload: CompactMenuWindowShowPayload = {
    renderId: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
    ...payload,
    menuSide: layout.side,
    submenuSide: layout.side,
    menuPosition: layout.menuPosition,
  };
  localStorage.setItem(COMPACT_MENU_WINDOW_CONFIG_KEY, JSON.stringify(showPayload));
  const menuWindow = await ensureCompactMenuWindow();

  // Keep every native mutation behind the hidden window. Once the window is
  // visible, do not move, resize, refocus, or change its z-order; each of those
  // operations can make a transparent WebView2 surface flash for one frame.
  await menuWindow.hide().catch(() => undefined);
  await menuWindow.setPosition(new PhysicalPosition(layout.x, layout.y));
  await menuWindow.setSize(new PhysicalSize(layout.width, layout.height));
  await menuWindow.setAlwaysOnTop(true);
  const renderWaiter = await createMenuRenderWaiter(showPayload.renderId);
  try {
    await menuWindow.emit("omni-compact-menu-show", showPayload).catch(() => undefined);
    const rendered = await renderWaiter.wait();
    if (rendered?.menuHeight && Number.isFinite(rendered.menuHeight) && rendered.menuHeight > 0) {
      showPayload.menuHeight = rendered.menuHeight;
      const measuredLayout = resolveCompactMenuWindowLayout(
        anchor,
        workArea,
        monitor.scaleFactor || 1,
        hostBounds,
        rendered.menuHeight
      );
      if (layout.y !== measuredLayout.y) {
        await menuWindow.setPosition(new PhysicalPosition(measuredLayout.x, measuredLayout.y));
      }
      if (layout.menuPosition.y !== measuredLayout.menuPosition.y) {
        showPayload.menuPosition = measuredLayout.menuPosition;
        const measuredRenderWaiter = await createMenuRenderWaiter(showPayload.renderId);
        try {
          await emitTo(COMPACT_MENU_WINDOW_LABEL, COMPACT_MENU_WINDOW_LAYOUT_EVENT, {
            side: measuredLayout.side,
            menuPosition: measuredLayout.menuPosition,
          } satisfies CompactMenuWindowLayoutPayload);
          await measuredRenderWaiter.wait();
        } finally {
          measuredRenderWaiter.dispose();
        }
      }
      layout = measuredLayout;
      localStorage.setItem(COMPACT_MENU_WINDOW_CONFIG_KEY, JSON.stringify(showPayload));
    }
  } finally {
    renderWaiter.dispose();
  }
  cachedFollowMonitor = monitor;
  cachedFollowWindowSize = { width: layout.width, height: layout.height };
  cachedFollowPosition = { x: layout.x, y: layout.y };
  cachedFollowLayout = {
    side: layout.side,
    menuPosition: layout.menuPosition,
  };
  await menuWindow.show();
  return layout;
}

let followLayoutRequest = 0;
let pendingFollowLayout: {
  anchor: { x: number; y: number };
  hostBounds: CompactMenuHostBounds;
} | null = null;
let followLayoutDrain: Promise<void> | null = null;
let cachedFollowMonitor: Awaited<ReturnType<typeof monitorFromPoint>> = null;
let cachedFollowWindowSize: { width: number; height: number } | null = null;
let cachedFollowPosition: { x: number; y: number } | null = null;
let cachedFollowLayout: CompactMenuWindowLayoutPayload | null = null;

export async function followCompactMenuWindow(
  anchor: { x: number; y: number },
  hostBounds: CompactMenuHostBounds
) {
  pendingFollowLayout = { anchor, hostBounds };
  ++followLayoutRequest;
  if (!followLayoutDrain) {
    followLayoutDrain = drainCompactMenuFollowLayouts().finally(() => {
      followLayoutDrain = null;
      if (pendingFollowLayout) {
        void followCompactMenuWindow(
          pendingFollowLayout.anchor,
          pendingFollowLayout.hostBounds
        );
      }
    });
  }
  return followLayoutDrain;
}

async function drainCompactMenuFollowLayouts() {
  const menuWindow = await ensureCompactMenuWindow();
  const showPayload = readCompactMenuConfiguration();
  if (!showPayload || !(await menuWindow.isVisible())) {
    pendingFollowLayout = null;
    return;
  }

  while (pendingFollowLayout) {
    const request = followLayoutRequest;
    const { anchor, hostBounds } = pendingFollowLayout;
    pendingFollowLayout = null;
    const anchorPoint = { x: Math.round(anchor.x), y: Math.round(anchor.y) };
    let monitor = cachedFollowMonitor;
    if (!monitor || !isPointWithinMonitor(anchorPoint, monitor)) {
      monitor = await monitorFromPoint(anchorPoint.x, anchorPoint.y);
      if (request !== followLayoutRequest) {
        continue;
      }
      cachedFollowMonitor = monitor;
    }
    if (!monitor) {
      continue;
    }

    const layout = resolveCompactMenuWindowLayout(
      anchorPoint,
      getPhysicalWorkArea(monitor),
      monitor.scaleFactor || 1,
      hostBounds,
      showPayload.menuHeight
    );
    if (!cachedFollowWindowSize) {
      const currentSize = await menuWindow.outerSize();
      cachedFollowWindowSize = { width: currentSize.width, height: currentSize.height };
    }
    if (
      cachedFollowWindowSize?.width !== layout.width ||
      cachedFollowWindowSize.height !== layout.height
    ) {
      await menuWindow.setSize(new PhysicalSize(layout.width, layout.height));
      cachedFollowWindowSize = { width: layout.width, height: layout.height };
    }
    if (request !== followLayoutRequest) {
      continue;
    }
    if (cachedFollowPosition?.x !== layout.x || cachedFollowPosition.y !== layout.y) {
      await menuWindow.setPosition(new PhysicalPosition(layout.x, layout.y));
      cachedFollowPosition = { x: layout.x, y: layout.y };
    }
    if (request !== followLayoutRequest) {
      continue;
    }

    const nextPayload: CompactMenuWindowLayoutPayload = {
      side: layout.side,
      menuPosition: layout.menuPosition,
    };
    if (
      cachedFollowLayout?.side !== nextPayload.side ||
      cachedFollowLayout.menuPosition.x !== nextPayload.menuPosition.x ||
      cachedFollowLayout.menuPosition.y !== nextPayload.menuPosition.y
    ) {
      showPayload.menuSide = layout.side;
      showPayload.submenuSide = layout.side;
      showPayload.menuPosition = layout.menuPosition;
      cachedFollowLayout = nextPayload;
      localStorage.setItem(COMPACT_MENU_WINDOW_CONFIG_KEY, JSON.stringify(showPayload));
      await emitTo(COMPACT_MENU_WINDOW_LABEL, COMPACT_MENU_WINDOW_LAYOUT_EVENT, nextPayload).catch(() => undefined);
    }
  }
}

function isPointWithinMonitor(
  point: { x: number; y: number },
  monitor: NonNullable<Awaited<ReturnType<typeof monitorFromPoint>>>
) {
  const left = monitor.position.x;
  const top = monitor.position.y;
  const right = left + monitor.size.width;
  const bottom = top + monitor.size.height;
  return point.x >= left && point.x < right && point.y >= top && point.y < bottom;
}

function readCompactMenuConfiguration(): CompactMenuWindowShowPayload | null {
  try {
    const raw = localStorage.getItem(COMPACT_MENU_WINDOW_CONFIG_KEY);
    return raw ? (JSON.parse(raw) as CompactMenuWindowShowPayload) : null;
  } catch {
    return null;
  }
}

export async function hideCompactMenuWindow() {
  pendingFollowLayout = null;
  ++followLayoutRequest;
  cachedFollowMonitor = null;
  cachedFollowWindowSize = null;
  cachedFollowPosition = null;
  cachedFollowLayout = null;
  const menuWindow = await WebviewWindow.getByLabel(COMPACT_MENU_WINDOW_LABEL);
  await menuWindow?.hide().catch(() => undefined);
}
