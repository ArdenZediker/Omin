import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMPACT_MENU_EDGE_PADDING,
  COMPACT_MENU_GAP,
  COMPACT_MENU_WIDTH,
  getCompactMenuTotalWidth,
} from "../hooks/compactMenuGeometry";
import {
  COMPACT_MENU_WINDOW_CONFIG_KEY,
  COMPACT_MENU_WINDOW_LAYOUT_EVENT,
  COMPACT_MENU_WINDOW_RENDER_READY_EVENT,
  followCompactMenuWindow,
  hideCompactMenuWindow,
  resolveCompactMenuWindowLayout,
  showCompactMenuWindow,
} from "./compactMenuWindow";

const nativeMenu = vi.hoisted(() => ({
  hide: vi.fn(async () => undefined),
  setPosition: vi.fn(async (_position: unknown): Promise<void> => undefined),
  setSize: vi.fn(async (_size: unknown) => undefined),
  setAlwaysOnTop: vi.fn(async () => undefined),
  outerSize: vi.fn(async () => ({ width: 314, height: 456 })),
  isVisible: vi.fn(async () => true),
  emit: vi.fn(async (_event: string, _payload: { renderId: string }) => undefined),
  show: vi.fn(async () => undefined),
  getByLabel: vi.fn(),
  listen: vi.fn(),
  emitTo: vi.fn(async (_label: string, _event: string, _payload: unknown) => undefined),
}));

vi.mock("@tauri-apps/api/webviewWindow", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tauri-apps/api/webviewWindow")>();
  return { ...actual, WebviewWindow: { getByLabel: nativeMenu.getByLabel } };
});

vi.mock("@tauri-apps/api/event", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tauri-apps/api/event")>(),
  listen: nativeMenu.listen,
  emitTo: nativeMenu.emitTo,
}));

vi.mock("@tauri-apps/api/window", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tauri-apps/api/window")>(),
  monitorFromPoint: async () => ({
    scaleFactor: 1.5,
    position: { x: 0, y: 0 },
    size: { width: 2560, height: 1440 },
    workArea: { position: { x: 0, y: 0 }, size: { width: 2560, height: 1440 } },
  }),
}));

const WORK_AREA = {
  left: 0,
  top: 0,
  right: 1920,
  bottom: 1080,
  width: 1920,
  height: 1080,
};

describe("compact menu window geometry", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    nativeMenu.outerSize.mockResolvedValue({ width: 314, height: 456 });
    nativeMenu.isVisible.mockResolvedValue(true);
    nativeMenu.emitTo.mockResolvedValue(undefined);
  });

  it("跟随宠物移动并同步更新菜单的贴边方向", async () => {
    await hideCompactMenuWindow();
    vi.clearAllMocks();
    localStorage.setItem(COMPACT_MENU_WINDOW_CONFIG_KEY, JSON.stringify({
      renderId: "pet-menu",
      compactAppearance: "pet",
      characterScale: 1,
      followCursorScreen: false,
      menuSide: "right",
      submenuSide: "right",
      menuPosition: { x: 18, y: 18 },
      entries: [],
    }));
    nativeMenu.getByLabel.mockResolvedValue(nativeMenu);
    nativeMenu.outerSize.mockResolvedValue({ width: 471, height: 684 });

    await followCompactMenuWindow(
      { x: 2450, y: 420 },
      { x: 2380, y: 350, width: 140, height: 140 }
    );

    expect(nativeMenu.setPosition).toHaveBeenCalledOnce();
    expect(nativeMenu.setSize).not.toHaveBeenCalled();
    expect(nativeMenu.emitTo).toHaveBeenCalledExactlyOnceWith(
      "compact-menu",
      COMPACT_MENU_WINDOW_LAYOUT_EVENT,
      { side: "left", menuPosition: { x: 160, y: 18 } }
    );
  });

  it("位置 IPC 尚未完成时合并移动事件，只写入最新宠物位置", async () => {
    await hideCompactMenuWindow();
    vi.clearAllMocks();
    localStorage.setItem(COMPACT_MENU_WINDOW_CONFIG_KEY, JSON.stringify({
      renderId: "pet-menu",
      compactAppearance: "pet",
      characterScale: 1,
      followCursorScreen: false,
      menuSide: "right",
      submenuSide: "right",
      menuPosition: { x: 18, y: 18 },
      entries: [],
    }));
    nativeMenu.getByLabel.mockResolvedValue(nativeMenu);
    nativeMenu.outerSize.mockResolvedValue({ width: 314, height: 456 });
    let finishFirstMove!: () => void;
    nativeMenu.setPosition.mockImplementationOnce(() => new Promise<void>((resolve) => {
      finishFirstMove = resolve;
    }));

    const firstMove = followCompactMenuWindow(
      { x: 600, y: 400 },
      { x: 530, y: 330, width: 140, height: 140 }
    );
    await vi.waitFor(() => expect(nativeMenu.setPosition).toHaveBeenCalledOnce());
    const nextMove = followCompactMenuWindow(
      { x: 900, y: 430 },
      { x: 830, y: 360, width: 140, height: 140 }
    );
    finishFirstMove();
    await Promise.all([firstMove, nextMove]);

    expect(nativeMenu.setPosition).toHaveBeenCalledTimes(2);
    expect(nativeMenu.setPosition.mock.calls[1]?.[0]).toEqual(expect.objectContaining({ x: 952, y: 379 }));
  });

  it("先在隐藏状态定位到目标屏，再设置尺寸并等菜单渲染完成后显示", async () => {
    const unlisten = vi.fn();
    nativeMenu.getByLabel.mockResolvedValue(nativeMenu);
    nativeMenu.listen.mockImplementation(async (event, onReady) => {
      expect(event).toBe(COMPACT_MENU_WINDOW_RENDER_READY_EVENT);
      nativeMenu.emit.mockImplementation(async (_event, payload) => {
        expect(nativeMenu.show).not.toHaveBeenCalled();
        onReady({ payload: { renderId: payload.renderId } });
      });
      return unlisten;
    });

    const layout = await showCompactMenuWindow(
      { x: 2500, y: 500 },
      { compactAppearance: "pet", characterScale: 1, followCursorScreen: false, entries: [] },
      { x: 2416, y: 450, width: 144, height: 134 }
    );

    expect(nativeMenu.getByLabel).toHaveBeenCalledExactlyOnceWith("compact-menu");
    expect(nativeMenu.hide.mock.invocationCallOrder[0]).toBeLessThan(nativeMenu.setPosition.mock.invocationCallOrder[0]);
    expect(nativeMenu.setPosition.mock.invocationCallOrder[0]).toBeLessThan(nativeMenu.setSize.mock.invocationCallOrder[0]);
    expect(nativeMenu.setSize).toHaveBeenCalledWith(expect.objectContaining({ width: layout.width, height: layout.height }));
    expect(nativeMenu.emit.mock.invocationCallOrder[0]).toBeLessThan(nativeMenu.show.mock.invocationCallOrder[0]);
    expect(unlisten).toHaveBeenCalledOnce();
    expect(nativeMenu.show).toHaveBeenCalledOnce();
  });

  it("显示前按真实面板高度校准底部位置，拖动继续沿用测量值", async () => {
    await hideCompactMenuWindow();
    vi.clearAllMocks();
    nativeMenu.getByLabel.mockResolvedValue(nativeMenu);
    let notifyReady: ((event: { payload: { renderId: string; menuHeight: number } }) => void) | undefined;
    let renderId = "";
    nativeMenu.listen.mockImplementation(async (_event, onReady) => {
      notifyReady = onReady;
      return vi.fn();
    });
    nativeMenu.emit.mockImplementation(async (_event, payload) => {
      renderId = payload.renderId;
      notifyReady?.({ payload: { renderId, menuHeight: 196 } });
    });
    nativeMenu.emitTo.mockImplementation(async () => {
      expect(nativeMenu.show).not.toHaveBeenCalled();
      notifyReady?.({ payload: { renderId, menuHeight: 196 } });
    });

    const layout = await showCompactMenuWindow(
      { x: 800, y: 1390 },
      { compactAppearance: "pet", characterScale: 1, followCursorScreen: false, entries: [] },
      { x: 730, y: 1300, width: 140, height: 140 }
    );
    const expectedLayout = resolveCompactMenuWindowLayout(
      { x: 800, y: 1390 },
      { left: 0, top: 0, right: 2560, bottom: 1440 },
      1.5,
      { x: 730, y: 1300, width: 140, height: 140 },
      196
    );

    expect(layout).toEqual(expectedLayout);
    expect(JSON.parse(localStorage.getItem(COMPACT_MENU_WINDOW_CONFIG_KEY)!)).toMatchObject({
      menuHeight: 196,
      menuPosition: expectedLayout.menuPosition,
    });
    expect(nativeMenu.emitTo).toHaveBeenCalledOnce();
    nativeMenu.emitTo.mockResolvedValue(undefined);

    await followCompactMenuWindow(
      { x: 850, y: 1390 },
      { x: 780, y: 1300, width: 140, height: 140 }
    );

    expect(nativeMenu.emitTo).toHaveBeenCalledOnce();
    expect(nativeMenu.setSize).toHaveBeenCalledOnce();
  });

  it("把独立窗口放在悬浮球右侧，并让一级菜单保持固定间距", () => {
    const layout = resolveCompactMenuWindowLayout({ x: 300, y: 300 }, WORK_AREA, 1);
    const menuScreenX = layout.x + layout.menuPosition.x;

    expect(layout.side).toBe("right");
    expect(menuScreenX).toBe(300 + COMPACT_MENU_GAP);
    expect(layout.x).toBeGreaterThanOrEqual(WORK_AREA.left);
    expect(layout.x + layout.width).toBeLessThanOrEqual(WORK_AREA.right);
  });

  it("靠近右边缘时整体翻到左侧，而不是移动悬浮球宿主窗口", () => {
    const layout = resolveCompactMenuWindowLayout({ x: 1900, y: 300 }, WORK_AREA, 1);
    const menuScreenRight =
      layout.x + layout.menuPosition.x + COMPACT_MENU_WIDTH;

    expect(layout.side).toBe("left");
    expect(menuScreenRight).toBe(1900 - COMPACT_MENU_GAP);
    expect(layout.x).toBeGreaterThanOrEqual(WORK_AREA.left);
    expect(layout.x + layout.width).toBeLessThanOrEqual(WORK_AREA.right);
  });

  it("靠近屏幕底部时让可见菜单贴近宠物，同时钳制透明窗口", () => {
    const layout = resolveCompactMenuWindowLayout({ x: 300, y: 1060 }, WORK_AREA, 1);
    const menuTop = layout.y + layout.menuPosition.y;

    expect(layout.y).toBeGreaterThanOrEqual(WORK_AREA.top);
    expect(layout.y + layout.height).toBeLessThanOrEqual(WORK_AREA.bottom);
    expect(menuTop + 208).toBe(WORK_AREA.bottom - COMPACT_MENU_EDGE_PADDING);
    expect(layout.menuPosition.y).toBeGreaterThan(COMPACT_MENU_EDGE_PADDING);
  });

  it.each([1, 1.5, 2])("%s 倍缩放及负坐标屏幕下可见菜单贴近底边且不被裁切", (scale) => {
    const workArea = { left: -1920 * scale, top: -1080 * scale, right: 0, bottom: 0 };
    const menuHeight = 206;
    const layout = resolveCompactMenuWindowLayout(
      { x: -800 * scale, y: -30 * scale },
      workArea,
      scale,
      undefined,
      menuHeight
    );
    const menuBottom = layout.y + (layout.menuPosition.y + menuHeight) * scale;

    expect(Math.abs(menuBottom - (workArea.bottom - COMPACT_MENU_EDGE_PADDING * scale))).toBeLessThanOrEqual(1);
    expect(layout.y + layout.height).toBeLessThanOrEqual(workArea.bottom);
    expect(layout.y).toBeGreaterThanOrEqual(workArea.top);
  });

  it("高 DPI 下按物理像素定位，并按比例换算菜单内边距", () => {
    const scaledWorkArea = {
      left: 0,
      top: 0,
      right: 3840,
      bottom: 2160,
      width: 3840,
      height: 2160,
    };
    const layout = resolveCompactMenuWindowLayout({ x: 600, y: 600 }, scaledWorkArea, 2);

    expect(layout.side).toBe("right");
    expect(layout.width).toBe((getCompactMenuTotalWidth() + COMPACT_MENU_EDGE_PADDING * 2) * 2);
    expect(layout.x + layout.menuPosition.x * 2).toBe(600 + COMPACT_MENU_GAP * 2);
  });

  it("按悬浮窗完整边界展开，不覆盖球体", () => {
    const host = { x: 1200, y: 600, width: 162, height: 84 };
    const layout = resolveCompactMenuWindowLayout(
      { x: 1218, y: 630 },
      WORK_AREA,
      1.5,
      host
    );
    const menuScreenLeft = layout.x + layout.menuPosition.x * 1.5;

    expect(layout.side).toBe("right");
    expect(menuScreenLeft).toBe(host.x + host.width + COMPACT_MENU_GAP * 1.5);
  });
});
