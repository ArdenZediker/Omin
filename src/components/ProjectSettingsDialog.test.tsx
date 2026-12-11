import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import ProjectSettingsDialog from "./ProjectSettingsDialog";
import { PromptDialogProvider } from "./PromptDialog";
import { pluginRegistry } from "../plugins/registry";
import { saveAgentPreset, userPresetId } from "../plugins/agentPresets";
import type { Project } from "../chat/types";

/**
 * 项目设置（改）与新建项目（建）是同一件事的两个入口，字段口径必须对齐。
 *
 * 空间只保存名称、指令和工作目录；技能、专家与 MCP 是否可用由扩展中心统一决定。
 */
const makeProject = (overrides: Partial<Project> = {}): Project => ({
  id: "project-settings-test",
  kind: "custom",
  title: "周报项目",
  description: "",
  workspacePath: "",
  systemPrompt: "",
  allowedToolIds: [],
  allowedSkillIds: [],
  memoryScope: "session",
  createdAt: 0,
  updatedAt: 0,
  ...overrides,
});

const renderDialog = (overrides: Partial<Project> = {}) => {
  const onUpdate = vi.fn();
  const onClose = vi.fn();
  render(
    <PromptDialogProvider>
      <ProjectSettingsDialog
        open
        project={makeProject(overrides)}
        onClose={onClose}
        onUpdate={onUpdate}
      />
    </PromptDialogProvider>,
  );
  return { onClose, onUpdate };
};

const instructionField = () => screen.getByLabelText("指令") as HTMLTextAreaElement;
const saveButton = () => screen.getByRole("button", { name: /保存为专家预设/ });
const saveSubmit = () => screen.getByRole("button", { name: "保存" });
const presetSubmit = () => screen.getByRole("button", { name: "保存专家预设" });

describe("ProjectSettingsDialog「另存为预设」", () => {
  const createdIds: string[] = [];

  afterEach(async () => {
    // 必须包 act：本 hook 早于 RTL 自动 cleanup 执行，此刻对话框仍挂着注册表订阅，
    // `uninstall` 的同步广播会让订阅者当场 setState —— 落在 act 外即触发
    // 「update not wrapped in act」。
    await act(async () => {
      while (createdIds.length > 0) {
        const id = createdIds.pop();
        if (id) pluginRegistry.uninstall(id);
      }
    });
  });

  it("焦点位于关闭按钮时仍可用 Escape 关闭", () => {
    const { onClose } = renderDialog();

    fireEvent.keyDown(screen.getByRole("button", { name: "关闭" }), { key: "Escape" });

    expect(onClose).toHaveBeenCalledOnce();
  });

  it("指令为空时按钮禁用", () => {
    renderDialog({ systemPrompt: "" });

    expect((saveButton() as HTMLButtonElement).disabled).toBe(true);
  });

  it("存的是 textarea 里当前编辑的内容（不要求先保存项目），并落进注册表", async () => {
    pluginRegistry.load();
    const edited = "刚改过的新指令：只输出结论，不写过程。";

    renderDialog({ systemPrompt: "项目里原来存的旧指令" });

    // 用户在这个对话框里改了指令，但还没点「保存」——「另存为」要存的是眼前这一份
    fireEvent.change(instructionField(), { target: { value: edited } });
    fireEvent.click(saveButton());

    const nameInput = await screen.findByLabelText("专家名称");
    // 名称默认取项目名，避免用户从零开始打字
    expect((nameInput as HTMLInputElement).value).toBe("周报项目");
    fireEvent.change(nameInput, { target: { value: "周报口径" } });
    fireEvent.change(screen.getByLabelText(/一句话说明/), {
      target: { value: "每周五出周报" },
    });
    fireEvent.click(presetSubmit());

    createdIds.push(userPresetId("周报口径"));

    await waitFor(() => {
      expect(pluginRegistry.getManifest(userPresetId("周报口径"))?.instruction).toBe(edited);
    });
    expect(pluginRegistry.isUserCreated(userPresetId("周报口径"))).toBe(true);
    // 反馈必须告诉用户去哪儿找，否则「存了但找不到」等于没存
    expect(await screen.findByText(/可在专家管理和项目选择器中使用/)).toBeTruthy();
  });

  it("同名再存一次提示「已覆盖」，不产生第二条", async () => {
    pluginRegistry.load();

    renderDialog({ systemPrompt: "同名覆盖用例指令。" });
    createdIds.push(userPresetId("同名用例"));

    for (const expected of [/可在专家管理和项目选择器中使用/, /已更新同名专家预设/]) {
      fireEvent.click(saveButton());
      const nameInput = await screen.findByLabelText("专家名称");
      fireEvent.change(nameInput, { target: { value: "同名用例" } });
      fireEvent.click(presetSubmit());
      expect(await screen.findByText(expected)).toBeTruthy();
    }

    expect(pluginRegistry.listAgentPresets().filter((m) => m.name === "同名用例")).toHaveLength(1);
  });

  it("取消名称输入时不写注册表", async () => {
    pluginRegistry.load();
    const before = pluginRegistry.listAgentPresets().length;

    renderDialog({ systemPrompt: "这段指令不应该被存下来。" });
    const trigger = saveButton();
    trigger.focus();
    fireEvent.click(trigger);
    await screen.findByLabelText("专家名称");
    // 必须限定在提示弹窗内取「取消」：项目设置自己的 footer 里也有一个「取消」
    fireEvent.click(
      within(screen.getByRole("dialog", { name: "保存为专家预设" })).getByRole("button", {
        name: "取消",
      }),
    );

    await waitFor(() => {
      expect(screen.queryByLabelText("专家名称")).toBeNull();
    });
    expect(document.activeElement).toBe(trigger);
    expect(pluginRegistry.listAgentPresets()).toHaveLength(before);
  });
});

describe("ProjectSettingsDialog 能力集与预设选择", () => {
  const createdPresetIds: string[] = [];

  afterEach(async () => {
    await act(async () => {
      while (createdPresetIds.length > 0) {
        const id = createdPresetIds.pop();
        if (id) pluginRegistry.uninstall(id);
      }
    });
  });

  it("「选择预设」是覆盖式套用，并给出提示", async () => {
    pluginRegistry.load();
    const saved = saveAgentPreset({ name: "项目设置应用专家用例", instruction: "只用于验证项目设置的专家选择。" });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    createdPresetIds.push(saved.manifest.id);
    const target = saved.manifest;

    renderDialog({ systemPrompt: "原来自己写的指令" });

    fireEvent.click(screen.getByRole("button", { name: "选择专家预设" }));
    fireEvent.click(screen.getByRole("option", { name: target.name }));

    expect(instructionField().value).toBe(target.instruction);
    expect(await screen.findByText(new RegExp(`已套用专家预设「${target.name}」`))).toBeTruthy();
    // 覆盖是有代价的动作，常驻提示必须一直在（不能只靠一次性 notice）
    expect(screen.getByText(/套用预设会覆盖/)).toBeTruthy();
  });

  it("does not ask for skills, experts, or MCP connectors inside a space", () => {
    pluginRegistry.load();

    renderDialog();

    expect(screen.queryByText("绑定专家")).toBeNull();
    expect(screen.queryByText("技能")).toBeNull();
    expect(screen.queryByText("连接器")).toBeNull();
  });

  it("keeps existing space capability fields untouched when saving other fields", () => {
    pluginRegistry.load();
    const { onUpdate } = renderDialog({
      boundExpertIds: ["legacy-expert"],
      allowedSkillIds: ["plan"],
      allowedConnectorIds: ["legacy-connector"],
    });

    fireEvent.click(saveSubmit());

    const patch = onUpdate.mock.calls[0][1];
    expect(patch.boundExpertIds).toBeUndefined();
    expect(patch.allowedSkillIds).toBeUndefined();
    expect(patch.allowedConnectorIds).toBeUndefined();
  });
});
