import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { CustomModelConfig, DiscoveredModel, ModelProtocol } from "../../adapters/types";
import ModelSettingsSection from "./ModelSettingsSection";

const baseModel: CustomModelConfig & { endpointId: string; endpointName: string } = {
  id: "model-a",
  name: "模型 A",
  requestModelId: "model-a-id",
  supportsVision: true,
  supportsStreaming: true,
  toolCalling: true,
  thinking: false,
  endpointId: "endpoint-a",
  endpointName: "接口 A",
};

const baseProps = {
  endpoints: [
    { id: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1", protocol: "openai" as ModelProtocol, builtIn: true },
    { id: "endpoint-a", name: "接口 A", baseUrl: "https://example.com", protocol: "openai" as ModelProtocol },
  ],
  endpointModels: [baseModel],
  availableModels: [
    {
      id: "model-a",
      name: "模型 A",
      provider: "openai",
      requestModelId: "model-a-id",
      supportsVision: true,
      supportsStreaming: true,
    },
  ],
  currentModel: "model-a",
  discoveredModels: [] as DiscoveredModel[],
  discoveringModels: false,
  testingConnection: false,
  testResult: null,
  isModelFormOpen: false,
  editingModel: null,
  modelEndpointId: "endpoint-a",
  modelProtocol: "openai" as ModelProtocol,
  endpointName: "接口 A",
  baseUrl: "",
  apiKey: "",
  modelId: "model-a",
  modelDiscoveryError: "",
  onOpenNewModelForm: vi.fn(),
  onOpenEditModelForm: vi.fn(),
  onCloseModelForm: vi.fn(),
  onChooseEndpoint: vi.fn(),
  onDiscoverModels: vi.fn(),
  onSetModelEndpointId: vi.fn(),
  onSetModelProtocol: vi.fn(),
  onSetEndpointName: vi.fn(),
  onSetBaseUrl: vi.fn(),
  onSetApiKey: vi.fn(),
  onSetModelId: vi.fn(),
  onTestConnection: vi.fn(),
  onSaveModel: vi.fn(),
  onRemoveModel: vi.fn(),
  onSelectDiscoveredModel: vi.fn(),
  onModelChange: vi.fn(),
};

describe("聊天模型设置", () => {
  it("模型列表使用语义卡片并标记当前主模型", () => {
    render(<ModelSettingsSection {...baseProps} />);

    const card = screen.getByRole("button", { name: /模型 A/ }).closest(".omni-model-card");
    expect(card).toHaveClass("omni-knowledge-model-card");
    expect(card).toHaveAttribute("data-active", "true");
    expect(screen.getByRole("button", { name: /新增模型/ })).toHaveClass("omni-model-add-button");
  });

  it("模型编辑弹窗使用主题语义类并接入焦点管理", () => {
    render(<ModelSettingsSection {...baseProps} isModelFormOpen editingModel={baseModel} />);

    const dialog = screen.getByRole("dialog", { name: "编辑模型" });
    expect(dialog).toHaveClass("omni-model-dialog");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(screen.getByText("保存模型")).toHaveClass("omni-knowledge-button--primary");
    expect(screen.getByText("删除模型")).toHaveClass("omni-knowledge-button--danger");
  });

  it("新增模型提供第三方和自定义 API 两种入口，不显示高级参数", () => {
    render(<ModelSettingsSection {...baseProps} isModelFormOpen />);

    expect(screen.getByRole("button", { name: /第三方模型提供商/ })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: /自定义模型 API/ })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByLabelText("模型提供商")).toBeInTheDocument();
    expect(screen.queryByText("模型高级设置")).not.toBeInTheDocument();
    expect(screen.queryByText("模型显示名称")).not.toBeInTheDocument();
    expect(screen.queryByText("上下文窗口")).not.toBeInTheDocument();
  });

  it("批量选择发现模型并将选中项交给保存处理器", () => {
    const discoveredModels: DiscoveredModel[] = [
      { id: "model-a", name: "模型 A", maxContextWindow: 32000 },
      { id: "model-b", name: "模型 B", maxContextWindow: 64000 },
    ];
    const onSaveModel = vi.fn();
    render(
      <ModelSettingsSection
        {...baseProps}
        isModelFormOpen
        discoveredModels={discoveredModels}
        onSaveModel={onSaveModel}
      />,
    );

    expect(screen.getByRole("checkbox", { name: "导入 模型 A" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "导入 模型 B" })).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "取消全选" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "导入 模型 B" }));
    fireEvent.click(screen.getByRole("button", { name: "导入 1 个模型" }));

    expect(onSaveModel).toHaveBeenCalledWith([discoveredModels[1]]);
  });
});
