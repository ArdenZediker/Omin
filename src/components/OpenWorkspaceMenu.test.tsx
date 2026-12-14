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

import OpenWorkspaceMenu from "./OpenWorkspaceMenu";

const APPS = [
  { id: "explorer", name: "文件资源管理器" },
  { id: "vscode", name: "VS Code" },
  { id: "intellij", name: "IntelliJ IDEA" },
  { id: "pycharm", name: "PyCharm" },
];

describe("OpenWorkspaceMenu", () => {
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

  it("默认资源管理器显示参考图中的黄色文件夹图标", () => {
    render(
      <OpenWorkspaceMenu workspacePath="D:/Code/omni" onError={vi.fn()} />,
    );

    const button = screen.getByRole("button", {
      name: "用 文件资源管理器 打开项目",
    });

    expect(button.querySelector('svg path[fill="#FFC83D"]')).toBeInTheDocument();
    expect(button.querySelector('svg path[fill="#2F8BF0"]')).toBeNull();
  });

  it("启动时主按钮立即可用，应用列表等展开菜单后才检测", async () => {
    render(
      <OpenWorkspaceMenu workspacePath="D:/Code/omni" onError={vi.fn()} />,
    );

    const button = screen.getByRole("button", {
      name: "用 文件资源管理器 打开项目",
    });
    expect(button).toHaveAttribute("title", "用 文件资源管理器 打开工作目录：D:/Code/omni");
    expect(button).toBeEnabled();
    expect(listWorkspaceOpenAppsMock).not.toHaveBeenCalled();
    expect(getWorkspaceOpenAppIconMock).not.toHaveBeenCalled();
    fireEvent.click(button);

    await waitFor(() => expect(openPathMock).toHaveBeenCalledWith("D:/Code/omni"));
    expect(openWorkspaceWithMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "选择打开方式" }));
    await waitFor(() => expect(listWorkspaceOpenAppsMock).toHaveBeenCalledOnce());
  });

  it("下拉菜单来自后端检测出的已安装应用", async () => {
    render(
      <OpenWorkspaceMenu workspacePath="D:/Code/omni" onError={vi.fn()} />,
    );

    const toggle = await screen.findByRole("button", {
      name: "选择打开方式",
    });
    fireEvent.click(toggle);
    expect(listWorkspaceOpenAppsMock).toHaveBeenCalledOnce();
    fireEvent.click(await screen.findByRole("menuitem", { name: "IntelliJ IDEA" }));

    await waitFor(() =>
      expect(openWorkspaceWithMock).toHaveBeenCalledWith(
        "D:/Code/omni",
        "intellij",
      ),
    );
    expect(localStorage.getItem("omni.open-workspace.choice")).toBe(
      "intellij",
    );
  });

  it("主按钮跟随上次选择的应用", async () => {
    localStorage.setItem("omni.open-workspace.choice", "intellij");
    render(
      <OpenWorkspaceMenu workspacePath="D:/Code/omni" onError={vi.fn()} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "用 IntelliJ IDEA 打开项目" }));

    await waitFor(() =>
      expect(openWorkspaceWithMock).toHaveBeenCalledWith(
        "D:/Code/omni",
        "intellij",
      ),
    );
  });

  it("启动失败时把后端错误交给页面提示", async () => {
    const onError = vi.fn();
    openWorkspaceWithMock.mockRejectedValueOnce("未检测到 PyCharm");
    render(
      <OpenWorkspaceMenu workspacePath="D:/Code/omni" onError={onError} />,
    );

    const toggle = await screen.findByRole("button", {
      name: "选择打开方式",
    });
    fireEvent.click(toggle);
    fireEvent.click(await screen.findByRole("menuitem", { name: "PyCharm" }));

    await waitFor(() =>
      expect(onError).toHaveBeenCalledWith("未检测到 PyCharm"),
    );
  });
});
