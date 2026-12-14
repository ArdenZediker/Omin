import { describe, it, expect, vi, beforeEach } from "vitest";
import { createPersistentSubAgentRunner } from "./subAgentRunner";
import { runAgentHostTurn } from "../app/agentHostRuntime";
import { createAgentModelConfig } from "../app/agentHostClient";
import { getUsagePreferencesForModel } from "./storage";
import type { SubAgentRunContext } from "./subAgent";

vi.mock("../app/agentHostRuntime", () => ({
  runAgentHostTurn: vi.fn(),
}));

vi.mock("../app/agentHostClient", () => ({
  createAgentModelConfig: vi.fn((modelId: string, overrides?: Record<string, unknown>) => ({
    modelId,
    ...overrides,
  })),
}));

vi.mock("./storage", () => ({
  getUsagePreferencesForModel: vi.fn(() => ({ temperature: 0.2, maxOutputTokens: 1024 })),
}));

const mockedRunAgentHostTurn = vi.mocked(runAgentHostTurn);
const mockedCreateAgentModelConfig = vi.mocked(createAgentModelConfig);
const mockedGetUsagePreferencesForModel = vi.mocked(getUsagePreferencesForModel);

function makeContext(overrides?: Partial<SubAgentRunContext>): SubAgentRunContext {
  return {
    model: "main-model",
    dispatchBudget: { used: 0, max: 5 },
    parentSessionId: "parent-1",
    parentRunId: "parent-run-9",
    workspacePath: "D:/workspace",
    project: { id: "project-1", title: "演示项目" } as SubAgentRunContext["project"],
    tools: [
      { name: "read_file", description: "read", parameters: { type: "object", properties: {} } },
      { name: "web_search", description: "web", parameters: { type: "object", properties: {} } },
    ],
    executeToolCall: vi.fn(async () => "工具结果"),
    ...overrides,
  };
}

describe("createPersistentSubAgentRunner", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("把委派任务投递到独立 Host 会话，并固定子 Agent 运行身份与工作目录", async () => {
    mockedRunAgentHostTurn.mockResolvedValue({
      content: "子 Agent 报告",
      toolRounds: 2,
      usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
      estimated: false,
    } as never);
    const context = makeContext();
    const runner = createPersistentSubAgentRunner(context);

    const result = await runner({ task: "检查项目结构", model: "fast-model", systemPrompt: "只读调研提示", tools: context.tools });

    expect(result).toEqual({
      content: "子 Agent 报告",
      usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
      estimated: false,
      toolRounds: 2,
    });
    expect(mockedRunAgentHostTurn).toHaveBeenCalledOnce();
    const options = mockedRunAgentHostTurn.mock.calls[0][0];
    expect(options.omniSessionId).toMatch(/^subagent:parent-1:task_\d+_/);
    expect(options.cwd).toBe("D:/workspace");
    expect(options.project).toEqual({ id: "project-1", title: "演示项目" });
    expect(options.prompt).toBe("检查项目结构");
    expect(options.system).toBe("只读调研提示");
    expect(options.runIdentity?.source).toBe("subagent");
    expect(options.runIdentity?.parentRunId).toBe("parent-run-9");
    expect(mockedCreateAgentModelConfig).toHaveBeenCalledWith("fast-model", { temperature: 0.2, maxTokens: 1024 });
    expect(mockedGetUsagePreferencesForModel).toHaveBeenCalledWith("fast-model");
  });

  it("嵌套 agent 调用被拒绝，其余工具复用父执行器", async () => {
    mockedRunAgentHostTurn.mockResolvedValue({
      content: "报告",
      toolRounds: 0,
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      estimated: false,
    } as never);
    const context = makeContext();
    const runner = createPersistentSubAgentRunner(context);
    await runner({ task: "外层任务", model: "main-model", systemPrompt: "提示", tools: context.tools });

    const options = mockedRunAgentHostTurn.mock.calls[0][0];
    await expect(options.executeClientToolCall?.(
      { id: "call-nested", name: "agent", arguments: "{}" },
      { signal: new AbortController().signal },
    )).resolves.toContain("嵌套子 Agent 派遣已拒绝");

    const toolSignal = new AbortController().signal;
    await expect(options.executeClientToolCall?.(
      { id: "call-read", name: "read_file", arguments: "{}" },
      { signal: toolSignal },
    )).resolves.toBe("工具结果");
    expect(context.executeToolCall).toHaveBeenCalledWith(
      expect.objectContaining({ name: "read_file" }),
      toolSignal,
    );
  });

  it("无父会话与工作目录时回退 draft 会话标识与空 cwd", async () => {
    mockedRunAgentHostTurn.mockResolvedValue({
      content: "报告",
      toolRounds: 0,
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      estimated: false,
    } as never);
    const runner = createPersistentSubAgentRunner(makeContext({ parentSessionId: undefined, parentRunId: undefined, workspacePath: undefined }));
    await runner({ task: "任务", model: "main-model", systemPrompt: "提示", tools: [] });

    const options = mockedRunAgentHostTurn.mock.calls[0][0];
    expect(options.omniSessionId).toMatch(/^subagent:draft:task_\d+_/);
    expect(options.cwd).toBe("");
    expect(options.runIdentity?.parentRunId).toBeUndefined();
  });
});
