import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  getWorkspaceOpenAppIconMock,
  listWorkspaceOpenAppsMock,
  openPathMock,
  openWorkspaceWithMock,
} = vi.hoisted(() => ({
  getWorkspaceOpenAppIconMock: vi.fn(),
  listWorkspaceOpenAppsMock: vi.fn(),
  openPathMock: vi.fn(),
  openWorkspaceWithMock: vi.fn(),
}));

vi.mock("../app/storageApi", () => ({
  getWorkspaceOpenAppIcon: getWorkspaceOpenAppIconMock,
  listWorkspaceOpenApps: listWorkspaceOpenAppsMock,
  openPath: openPathMock,
  openWorkspaceWith: openWorkspaceWithMock,
}));

import OpenWorkspaceMenuItem, { sharedOpenWorkspaceState } from "./OpenWorkspaceMenuItem";
import RowActionsMenu from "./ui/RowActionsMenu";

const APPS = [
  { id: "explorer", name: "文件资源管理器" },
  { id: "vscode", name: "VS Code" },
  { id: "intellij", name: "IntelliJ IDEA" },
];

beforeEach(() => {
  Object.assign(sharedOpenWorkspaceState, {
    apps: [],
    icons: {},
    loadPromise: null,
    loadFailed: false,
  });
  sharedOpenWorkspaceState.subscribers.clear();
});

describe("OpenWorkspaceMenuItem", () => {
  beforeEach(() => {
    localStorage.clear();
    getWorkspaceOpenAppIconMock.mockReset();
    getWorkspaceOpenAppIconMock.mockResolvedValue(null);
    listWorkspaceOpenAppsMock.mockReset();
    listWorkspaceOpenAppsMock.mockResolvedValue(APPS);
    openPathMock.mockReset();
    openPathMock.mockResolvedValue(undefined);
    openWorkspaceWithMock.mockReset();
    openWorkspaceWithMock.mockResolvedValue(undefined);
  });

  it("在应用中打开会列出已安装应用并按目标目录启动", async () => {
    const onSuccess = vi.fn();
    render(
      <OpenWorkspaceMenuItem
        workspacePath="D:/Code/omni/session"
        onError={vi.fn()}
        onSuccess={onSuccess}
      />,
    );

    fireEvent.click(screen.getByRole("menuitem", { name: /在应用中打开/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "VS Code" }));

    await waitFor(() => expect(openWorkspaceWithMock).toHaveBeenCalledWith("D:/Code/omni/session", "vscode"));
    expect(openPathMock).not.toHaveBeenCalled();
    expect(onSuccess).toHaveBeenCalledOnce();
  });

  it("目录为空时不展开应用菜单", () => {
    render(<OpenWorkspaceMenuItem workspacePath="" onError={vi.fn()} />);

    const trigger = screen.getByRole("menuitem", { name: /在应用中打开/ });
    expect(trigger).toBeDisabled();
    fireEvent.click(trigger);
    expect(listWorkspaceOpenAppsMock).not.toHaveBeenCalled();
  });

  it("嵌在父菜单中时，应用选择点击仍会启动目标目录", async () => {
    const onParentToggle = vi.fn();
    render(
      <RowActionsMenu
        label="更多操作"
        groups={[[{
          id: "noop",
          label: "占位",
          icon: <span />,
          onSelect: onParentToggle,
        }]]}
        footer={<OpenWorkspaceMenuItem workspacePath="D:/workspace" onError={vi.fn()} />}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /在应用中打开/ }));
    expect(onParentToggle).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("menuitem", { name: "文件资源管理器" }));

    await waitFor(() => expect(openPathMock).toHaveBeenCalledWith("D:/workspace"));
    expect(openWorkspaceWithMock).not.toHaveBeenCalled();
  });
});
