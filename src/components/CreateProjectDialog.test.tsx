import { act, fireEvent, render, screen } from "@testing-library/react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { afterEach, describe, expect, it, vi } from "vitest";
import CreateProjectDialog from "./CreateProjectDialog";
import { pluginRegistry } from "../plugins/registry";
import { saveAgentPreset } from "../plugins/agentPresets";

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(async () => "D:/tmp/omni-test-ws"),
}));

describe("CreateProjectDialog", () => {
  const createdPresetIds: string[] = [];

  afterEach(async () => {
    await act(async () => {
      while (createdPresetIds.length) {
        const id = createdPresetIds.pop();
        if (id) pluginRegistry.uninstall(id);
      }
    });
  });

  it("uses the compact reference layout without preset controls", () => {
    render(<CreateProjectDialog open onClose={vi.fn()} onCreate={vi.fn()} />);

    expect(screen.getByRole("heading", { name: "新建空间" })).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "空间名称" })).toHaveFocus();
    expect(screen.getByText(/空间可用于整理你的任务列表/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "关联电脑上的文件夹" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "选择专家预设" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "指令" })).toBeNull();
    expect(screen.queryByRole("button", { name: /高级设置/ })).toBeNull();
    expect(screen.queryByText("工作目录")).toBeNull();
  });

  it("does not ask for skills, experts, or MCP connectors inside a space", () => {
    pluginRegistry.load();
    render(<CreateProjectDialog open onClose={vi.fn()} onCreate={vi.fn()} />);

    expect(screen.queryByText("绑定专家")).toBeNull();
    expect(screen.queryByText("技能")).toBeNull();
    expect(screen.queryByText("连接器")).toBeNull();
    expect(screen.queryByText(/扩展中心/)).toBeNull();
  });

  it("uses a marketplace preset instruction when creating from a preset", async () => {
    pluginRegistry.load();
    const saved = saveAgentPreset({
      name: "项目应用入口用例",
      instruction: "仅用于验证专家应用到项目。",
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    createdPresetIds.push(saved.manifest.id);
    const onCreate = vi.fn();
    const onCreateWorkspacePath = vi.fn().mockResolvedValue("D:/spaces/预设空间");

    render(
      <CreateProjectDialog
        open
        initialAgentPresetId={saved.manifest.id}
        onClose={vi.fn()}
        onCreate={onCreate}
        onCreateWorkspacePath={onCreateWorkspacePath}
      />,
    );

    fireEvent.change(screen.getByRole("textbox", { name: "空间名称" }), { target: { value: "预设空间" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "保存" })));

    expect(onCreate).toHaveBeenCalledExactlyOnceWith({
      title: "预设空间",
      systemPrompt: saved.manifest.instruction,
      workspacePath: "D:/spaces/预设空间",
    });
  });

  it("uses the linked folder and inherits enabled capabilities", async () => {
    const onCreate = vi.fn();
    const onCreateWorkspacePath = vi.fn();
    pluginRegistry.load();
    render(<CreateProjectDialog open onClose={vi.fn()} onCreate={onCreate} onCreateWorkspacePath={onCreateWorkspacePath} />);

    fireEvent.change(screen.getByRole("textbox", { name: "空间名称" }), { target: { value: "能力继承空间" } });
    fireEvent.click(screen.getByRole("button", { name: "关联电脑上的文件夹" }));
    await screen.findByText("D:/tmp/omni-test-ws");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "保存" })));

    expect(onCreateWorkspacePath).not.toHaveBeenCalled();
    expect(onCreate).toHaveBeenCalledExactlyOnceWith({
      title: "能力继承空间",
      systemPrompt: "",
      workspacePath: "D:/tmp/omni-test-ws",
    });
  });

  it("creates the default directory once when only a name is entered", async () => {
    const onCreate = vi.fn();
    const onClose = vi.fn();
    let resolveWorkspace!: (path: string) => void;
    const workspacePromise = new Promise<string>((resolve) => { resolveWorkspace = resolve; });
    const onCreateWorkspacePath = vi.fn(() => workspacePromise);
    render(<CreateProjectDialog open onClose={onClose} onCreate={onCreate} onCreateWorkspacePath={onCreateWorkspacePath} />);

    fireEvent.change(screen.getByRole("textbox", { name: "空间名称" }), { target: { value: " 默认目录 " } });
    const save = screen.getByRole("button", { name: "保存" });
    expect(save).toBeEnabled();
    act(() => {
      fireEvent.click(save);
      fireEvent.click(save);
    });
    expect(onCreateWorkspacePath).toHaveBeenCalledExactlyOnceWith("默认目录");
    expect(save).toBeDisabled();
    expect(onCreate).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => resolveWorkspace("D:/spaces/默认目录"));

    expect(onCreate).toHaveBeenCalledExactlyOnceWith({
      title: "默认目录",
      systemPrompt: "",
      workspacePath: "D:/spaces/默认目录",
    });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("keeps the linked folder when the picker is canceled and allows unlinking it", async () => {
    render(<CreateProjectDialog open onClose={vi.fn()} onCreate={vi.fn()} />);
    const folderLink = screen.getByRole("button", { name: "关联电脑上的文件夹" });
    await act(async () => fireEvent.click(folderLink));
    vi.mocked(openDialog).mockResolvedValueOnce(null);
    await act(async () => fireEvent.click(folderLink));
    expect(screen.getByText("D:/tmp/omni-test-ws")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "取消关联文件夹" }));
    expect(screen.queryByText("D:/tmp/omni-test-ws")).toBeNull();
  });

  it("keeps the name and enables retry if default directory creation fails", async () => {
    const onCreate = vi.fn();
    const onClose = vi.fn();
    const onCreateWorkspacePath = vi.fn().mockRejectedValueOnce(new Error("权限不足"));
    render(<CreateProjectDialog open onClose={onClose} onCreate={onCreate} onCreateWorkspacePath={onCreateWorkspacePath} />);

    const name = screen.getByRole("textbox", { name: "空间名称" });
    fireEvent.change(name, { target: { value: "重试空间" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "保存" })));

    expect(screen.getByRole("alert")).toHaveTextContent(/空间创建失败/);
    expect(screen.getByRole("button", { name: "保存" })).toBeEnabled();
    expect(name).toHaveValue("重试空间");
    expect(onCreate).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    onCreateWorkspacePath.mockResolvedValueOnce("D:/spaces/重试空间");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "保存" })));
    expect(onCreate).toHaveBeenCalledExactlyOnceWith({
      title: "重试空间",
      systemPrompt: "",
      workspacePath: "D:/spaces/重试空间",
    });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("焦点位于关闭按钮时仍可用 Escape 关闭", () => {
    const onClose = vi.fn();
    render(<CreateProjectDialog open onClose={onClose} onCreate={vi.fn()} />);

    fireEvent.keyDown(screen.getByRole("button", { name: "关闭" }), { key: "Escape" });

    expect(onClose).toHaveBeenCalledOnce();
  });
});
