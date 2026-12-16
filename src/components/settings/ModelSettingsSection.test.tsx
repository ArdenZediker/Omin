import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { CustomModelConfig, DiscoveredModel, ModelProtocol } from "../../adapters/types";
import ModelSettingsSection from "./ModelSettingsSection";

const configuredModel: CustomModelConfig & { endpointId: string; endpointName: string } = {
  id: "endpoint-a:model-a",
  name: "模型 A",
  requestModelId: "model-a",
  supportsVision: true,
  supportsStreaming: true,
  toolCalling: true,
  endpointId: "endpoint-a",
  endpointName: "接口 A",
};

function baseProps() {
  return {
    endpoints: [
      { id: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1", protocol: "openai" as ModelProtocol, builtIn: true },
      { id: "endpoint-a", name: "接口 A", baseUrl: "https://example.com", protocol: "openai" as ModelProtocol },
    ],
    configuredProviders: ["openai", "endpoint-a"],
    providerEnabled: (id: string) => id !== "endpoint-a",
    providerHasKey: (id: string) => id === "openai",
    endpointModels: [configuredModel],
    availableModels: [],
    currentModel: configuredModel.id,
    discoveredModels: [] as DiscoveredModel[],
    discoveringModels: false,
    testingConnection: false,
    testResult: null,
    isModelFormOpen: false,
    editingModel: null,
    modelAddMode: "catalog" as const,
    modelEndpointId: "endpoint-a",
    modelProtocol: "openai" as ModelProtocol,
    endpointName: "接口 A",
    baseUrl: "https://example.com",
    apiKey: "",
    apiKeyAction: "unchanged" as const,
    retryPolicy: undefined,
    modelId: "model-a",
    modelDiscoveryError: "",
    onOpenNewModelForm: vi.fn(),
    onOpenEditModelForm: vi.fn(),
    onCloseModelForm: vi.fn(),
    onSetModelAddMode: vi.fn(),
    onChooseEndpoint: vi.fn(),
    onDiscoverModels: vi.fn(),
    onSetModelDiscoveryError: vi.fn(),
    onSetModelEndpointId: vi.fn(),
    onSetModelProtocol: vi.fn(),
    onSetEndpointName: vi.fn(),
    onSetBaseUrl: vi.fn(),
    onSetApiKey: vi.fn(),
    onSetApiKeyAction: vi.fn(),
    onSetRetryPolicy: vi.fn(),
    onSetModelId: vi.fn(),
    onTestConnection: vi.fn(),
    onSaveModel: vi.fn(),
    onRemoveModel: vi.fn(),
    onRemoveProvider: vi.fn(),
    onToggleProvider: vi.fn(),
    onModelChange: vi.fn(),
  };
}

describe("聊天模型设置", () => {
  it("saves reasoning wire mappings and reopening keeps them editable", async () => {
    const props = baseProps();
    const { rerender } = render(<ModelSettingsSection {...props} isModelFormOpen />);
    fireEvent.click(screen.getByRole("button", { name: "编辑 接口 A" }));
    fireEvent.click(screen.getByRole("button", { name: "模型 1：model-a" }));
    fireEvent.click(screen.getByRole("switch", { name: "自定义推理等级 1" }));
    fireEvent.change(screen.getByLabelText("模型 1 high API 参数值"), { target: { value: "ultra" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "应用" })); });
    expect(props.onSaveModel.mock.calls[0][0][0].reasoningEfforts).toEqual({ low: "low", medium: "medium", high: "ultra" });
    rerender(<ModelSettingsSection {...props} isModelFormOpen={false} />);
    rerender(<ModelSettingsSection {...props} isModelFormOpen endpointModels={[{ ...configuredModel, reasoningEfforts: { low: "low", medium: "medium", high: "ultra" } }]} />);
    fireEvent.click(screen.getByRole("button", { name: "模型 1：model-a" }));
    expect(screen.getByLabelText("模型 1 high API 参数值")).toHaveValue("ultra");
    fireEvent.click(screen.getByRole("switch", { name: "自定义推理等级 1" }));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "应用" })); });
    const saved = props.onSaveModel.mock.calls[1][0][0];
    expect(Object.prototype.hasOwnProperty.call(saved, "reasoningEfforts")).toBe(true);
    expect(saved.reasoningEfforts).toBeUndefined();
  });

  it("首页只列有已保存模型的提供商，编辑按目标提供商打开浮动编辑器", () => {
    const props = baseProps();
    const { rerender } = render(<ModelSettingsSection {...props} />);

    expect(screen.getByText("模型")).toBeInTheDocument();
    expect(screen.queryByText("OpenAI")).not.toBeInTheDocument();
    expect(screen.getByText("接口 A")).toBeInTheDocument();
    expect(screen.getByRole("status", { name: "未配置 API 密钥" })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "启用 接口 A" })).not.toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "编辑 接口 A" }));
    expect(props.onOpenNewModelForm).toHaveBeenCalledWith("endpoint-a");
    rerender(<ModelSettingsSection {...props} isModelFormOpen />);
    expect(screen.getByRole("dialog", { name: "编辑模型提供商" })).toBeInTheDocument();
  });

  it("没有已保存模型时默认不显示任何提供商", () => {
    const props = baseProps();
    render(<ModelSettingsSection {...props} endpointModels={[]} />);

    expect(screen.queryByText("OpenAI")).not.toBeInTheDocument();
    expect(screen.queryByText("接口 A")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "添加模型提供商" })).toBeInTheDocument();
  });

  it("新增卡片提供目录与自定义两种方式", async () => {
    const props = baseProps();
    const emptyProps = { ...props, configuredProviders: [] as string[], endpointModels: [] };
    const { rerender } = render(<ModelSettingsSection {...emptyProps} />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "添加模型提供商" }));
    });
    rerender(<ModelSettingsSection {...emptyProps} isModelFormOpen />);

    expect(screen.getByRole("button", { name: /第三方模型提供商/ })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: /自定义模型 API/ })).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(screen.getByRole("button", { name: /自定义模型 API/ }));
    expect(props.onSetModelAddMode).toHaveBeenCalledWith("custom");
  });

  it("新增自定义模型 API 时可以使用当前连接参数测试连接", async () => {
    const props = baseProps();
    const emptyProps = { ...props, configuredProviders: [] as string[], endpointModels: [] };
    const { rerender } = render(<ModelSettingsSection {...emptyProps} />);

    fireEvent.click(screen.getByRole("button", { name: "添加模型提供商" }));
    rerender(<ModelSettingsSection {...emptyProps} isModelFormOpen />);
    fireEvent.click(screen.getByRole("button", { name: /自定义模型 API/ }));
    const connectionProps = { ...emptyProps, isModelFormOpen: true, modelAddMode: "custom" as const, modelEndpointId: "", endpointName: "", modelId: "", baseUrl: "http://127.0.0.1:3425/v1" };
    rerender(<ModelSettingsSection {...connectionProps} />);

    const testConnectionButton = screen.getByRole("button", { name: "测试连接" });
    expect(testConnectionButton).toBeEnabled();
    fireEvent.click(testConnectionButton);
    expect(props.onTestConnection).toHaveBeenCalledTimes(1);

    rerender(<ModelSettingsSection {...connectionProps} testingConnection />);
    expect(screen.getByRole("button", { name: "测试中…" })).toBeDisabled();
    rerender(<ModelSettingsSection {...connectionProps} testResult={false} />);
    expect(screen.getByRole("status", { name: "连接失败" })).toBeInTheDocument();
    rerender(<ModelSettingsSection {...connectionProps} testResult />);
    expect(screen.getByRole("status", { name: "连接成功" })).toBeInTheDocument();
    rerender(<ModelSettingsSection {...connectionProps} baseUrl="" />);
    const disabledTestConnection = screen.getByRole("button", { name: "测试连接" });
    expect(disabledTestConnection).toBeEnabled();
    fireEvent.click(disabledTestConnection);
    expect(screen.getByText("请先填写 API 地址，再测试连接。")).toBeInTheDocument();
  });

  it("获取模型先进入候选弹窗，确认后才写入草稿", async () => {
    const props = baseProps();
    const emptyProps = { ...props, configuredProviders: [] as string[], endpointModels: [] };
    const discoveredModels: DiscoveredModel[] = [{ id: "model-b", name: "模型 B", maxContextWindow: 64_000 }];
    const { rerender } = render(<ModelSettingsSection {...emptyProps} discoveredModels={discoveredModels} />);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "添加模型提供商" }));
    });
    rerender(<ModelSettingsSection {...emptyProps} discoveredModels={discoveredModels} isModelFormOpen />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "获取可用模型" }));
    });
    expect(await screen.findByRole("dialog", { name: "选择模型" })).toBeInTheDocument();
    expect(props.onSaveModel).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "更新列表" }));
    });
    expect(screen.queryByRole("dialog", { name: "选择模型" })).not.toBeInTheDocument();
    expect(screen.getByText(/model-b/)).toBeInTheDocument();
  });

  it("模型发现失败时显示提示且不打开空候选窗口", async () => {
    const props = baseProps();
    const emptyProps = { ...props, configuredProviders: [] as string[], endpointModels: [] };
    const { rerender } = render(<ModelSettingsSection {...emptyProps} />);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "添加模型提供商" }));
    });
    rerender(<ModelSettingsSection {...emptyProps} isModelFormOpen modelDiscoveryError="获取模型失败：连接被拒绝" />);

    expect(screen.getByRole("alert")).toHaveTextContent("获取模型失败：连接被拒绝");
    expect(screen.queryByRole("dialog", { name: "可用模型" })).not.toBeInTheDocument();
  });

  it("自定义 API 未填写 Provider ID 时仍可获取模型", async () => {
    const props = baseProps();
    const discoveredModels: DiscoveredModel[] = [{ id: "model-b", name: "模型 B", maxContextWindow: 64_000 }];
    const onDiscoverModels = vi.fn(async () => discoveredModels);
    const emptyProps = { ...props, configuredProviders: [] as string[], endpointModels: [], onDiscoverModels, onSetModelDiscoveryError: vi.fn() };
    const { rerender } = render(<ModelSettingsSection {...emptyProps} />);
    fireEvent.click(screen.getByRole("button", { name: "添加模型提供商" }));

    const customProps = {
      ...emptyProps,
      isModelFormOpen: true,
      modelAddMode: "custom" as const,
      modelEndpointId: "",
      endpointName: "",
      baseUrl: "http://127.0.0.1:3425/v1",
      discoveredModels,
    };
    rerender(<ModelSettingsSection {...customProps} />);
    expect(screen.getByRole("button", { name: "获取可用模型" })).toBeEnabled();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "获取可用模型" }));
    });
    await waitFor(() => expect(onDiscoverModels).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole("dialog", { name: "选择模型" })).toBeInTheDocument();
    expect(screen.queryByText("正在获取可用模型，请稍候…")).not.toBeInTheDocument();
    expect(emptyProps.onSetModelDiscoveryError).toHaveBeenCalledWith("");

  });

  it("自定义 API 未填写 API 地址时获取模型按钮置灰", async () => {
    const props = baseProps();
    const emptyProps = { ...props, configuredProviders: [] as string[], endpointModels: [], onSetModelDiscoveryError: vi.fn() };
    const { rerender } = render(<ModelSettingsSection {...emptyProps} />);
    fireEvent.click(screen.getByRole("button", { name: "添加模型提供商" }));
    rerender(<ModelSettingsSection {...emptyProps} isModelFormOpen modelAddMode="custom" modelEndpointId="" baseUrl="" />);

    const fetchButton = screen.getByRole("button", { name: "获取可用模型" });
    expect(fetchButton).toBeDisabled();
    expect(fetchButton).toHaveAttribute("title", "请先填写 API 地址");
  });

  it("自定义 API 未填写显示名称时可直接按 Provider ID 创建", async () => {
    const props = baseProps();
    const onSaveModel = vi.fn();
    const onSetModelAddMode = vi.fn();
    const discoveredModels: DiscoveredModel[] = [{ id: "group/auto-zz", name: "group/auto-zz" }];
    const endpointModels: CustomModelConfig & { endpointId: string; endpointName: string } = {
      id: "zz:group/auto-zz",
      name: "group/auto-zz",
      requestModelId: "group/auto-zz",
      endpointId: "zz",
      endpointName: "",
    };
    const customProps = {
      ...props,
      configuredProviders: [] as string[],
      endpointModels: [endpointModels],
      discoveredModels,
      isModelFormOpen: true,
      modelAddMode: "custom" as const,
      modelEndpointId: "zz",
      endpointName: "",
      baseUrl: "http://127.0.0.1:3425/v1",
      modelId: "",
      onSaveModel,
      onSetModelAddMode,
    };
    const { rerender } = render(<ModelSettingsSection {...customProps} />);
    fireEvent.click(screen.getByRole("button", { name: "添加模型提供商" }));
    rerender(<ModelSettingsSection {...customProps} isModelFormOpen />);
    fireEvent.click(screen.getByRole("button", { name: /自定义模型 API/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "创建" }));
    });

    expect(screen.queryByText("请填写显示名称。")).not.toBeInTheDocument();
    expect(onSaveModel).toHaveBeenCalledTimes(1);
    expect(onSaveModel.mock.calls[0][2]).toBe("zz");
  });

  it("替换和清除 API 密钥使用独立动作", async () => {
    const props = baseProps();
    const emptyProps = { ...props, configuredProviders: [] as string[], endpointModels: [], apiKey: "" };
    const { rerender } = render(<ModelSettingsSection {...emptyProps} />);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "添加模型提供商" }));
    });
    rerender(<ModelSettingsSection {...emptyProps} isModelFormOpen />);
    fireEvent.change(screen.getByLabelText("API 密钥"), { target: { value: "sk-new" } });
    expect(props.onSetApiKey).toHaveBeenCalledWith("sk-new");
    expect(props.onSetApiKeyAction).toHaveBeenCalledWith("replace");
  });

  it("高级设置提供与 DeepSeek 一致的重试策略选择", () => {
    const props = baseProps();
    const { rerender } = render(<ModelSettingsSection {...props} />);

    fireEvent.click(screen.getByRole("button", { name: "编辑 接口 A" }));
    rerender(<ModelSettingsSection {...props} isModelFormOpen />);
    fireEvent.click(screen.getByRole("button", { name: /高级设置/ }));

    const select = screen.getByLabelText("重试策略");
    expect(select).toHaveTextContent("默认（仅临时错误）");
    fireEvent.change(select, { target: { value: "always" } });
    expect(props.onSetRetryPolicy).toHaveBeenCalledWith({
      mode: "always",
      backoff: { initialDelayMs: 500, maxDelayMs: 10000, jitterRatio: 0.1 },
    });
  });
});
