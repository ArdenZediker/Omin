import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { Message } from "../adapters/types";
import type { KnowledgeContextResult } from "./knowledgeTypes";
import type { Project } from "./types";
import type { AgentHostContextOptions } from "./agentHostContext";
import { buildKnowledgeContextBlock } from "./knowledgeContext";
import { loadPersonaConfig } from "./storage";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

vi.mock("./knowledgeContext", () => ({
  buildKnowledgeContextBlock: vi.fn(),
}));

vi.mock("./storage", () => ({
  loadPersonaConfig: vi.fn(),
}));

import { buildAgentHostContext, createAgentHostContextBuilder } from "./agentHostContext";

const project: Project = {
  id: "project-1",
  kind: "basic",
  title: "Project",
  description: "",
  workspacePath: "C:/workspace",
  systemPrompt: "PROJECT RULE",
  allowedToolIds: [],
  allowedSkillIds: [],
  memoryScope: "project",
  createdAt: 1,
  updatedAt: 1,
};

function toolStepMessages(user: Message = { role: "user", content: "question" }): Message[] {
  return [
    user,
    { role: "assistant", content: "", toolCalls: [{ id: "call-1", name: "read_file", arguments: "{}" }] },
    { role: "tool", content: "result", toolCallId: "call-1", toolCallName: "read_file" },
  ];
}

describe("buildAgentHostContext", () => {
  beforeEach(() => {
    vi.mocked(invoke).mockReset();
    vi.mocked(buildKnowledgeContextBlock).mockReset();
    vi.mocked(loadPersonaConfig).mockReset();
    vi.mocked(invoke).mockResolvedValue("");
    vi.mocked(buildKnowledgeContextBlock).mockResolvedValue(null);
    vi.mocked(loadPersonaConfig).mockResolvedValue({
      style: "efficient",
      customInstruction: "",
      userName: "",
      assistantName: "Omni",
      personaDescription: "",
      longTermMemory: "",
      agentsMd: "",
    });
  });

  it("复用同一次执行的知识检索，但每个纯工具 step 重新读取动态上下文", async () => {
    vi.mocked(invoke).mockResolvedValue("");
    vi.mocked(loadPersonaConfig).mockResolvedValue({
      style: "efficient",
      customInstruction: "",
      userName: "",
      assistantName: "Omni",
      personaDescription: "",
      longTermMemory: "",
      agentsMd: "",
    });
    const knowledge = { query: "question", block: "KNOWLEDGE", sources: [] } as KnowledgeContextResult;
    vi.mocked(buildKnowledgeContextBlock).mockResolvedValue(knowledge);
    const buildContext = createAgentHostContextBuilder({
      model: "model-a",
      messages: [{ role: "user", content: "question" }],
      project,
      knowledgeCollectionId: "collection-a",
    });

    await buildContext();
    vi.mocked(invoke).mockResolvedValue("UPDATED AGENTS");
    vi.mocked(loadPersonaConfig).mockResolvedValue({
      style: "efficient",
      customInstruction: "",
      userName: "",
      assistantName: "Omni",
      personaDescription: "",
      longTermMemory: "UPDATED PERSONA",
      agentsMd: "",
    });
    const refreshedProject = { ...project, workspacePath: "D:/new-workspace", systemPrompt: "NEW RULE" };
    const result = await buildContext({
      model: "model-a",
      messages: toolStepMessages(),
      project: refreshedProject,
      knowledgeCollectionId: "collection-a",
    });

    expect(buildKnowledgeContextBlock).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenLastCalledWith("read_project_agents_md", { projectPath: "D:/new-workspace" });
    expect(loadPersonaConfig).toHaveBeenCalledTimes(2);
    expect(result.system).toContain("NEW RULE");
    expect(result.system).toContain("UPDATED AGENTS");
    expect(result.system).toContain("UPDATED PERSONA");
    expect(result.knowledgeContext).toBe(knowledge);
  });

  it.each([
    { label: "模型", changed: { model: "model-b" } },
    {
      label: "最新问题",
      changed: { messages: [{ role: "user" as const, content: "another question" }, { role: "tool" as const, content: "result" }] },
    },
    { label: "知识库", changed: { knowledgeCollectionId: "collection-b" } },
  ])("纯工具 step 的 $label 改变时重新检索", async ({ changed }) => {
    vi.mocked(invoke).mockResolvedValue("");
    vi.mocked(loadPersonaConfig).mockResolvedValue({
      style: "efficient",
      customInstruction: "",
      userName: "",
      assistantName: "Omni",
      personaDescription: "",
      longTermMemory: "",
      agentsMd: "",
    });
    vi.mocked(buildKnowledgeContextBlock).mockResolvedValue(null);
    const initial: AgentHostContextOptions = {
      model: "model-a",
      messages: [{ role: "user", content: "question" }],
      knowledgeCollectionId: "collection-a",
    };
    const buildContext = createAgentHostContextBuilder(initial);
    await buildContext();
    await buildContext({
      ...initial,
      ...changed,
      messages: ("messages" in changed ? changed.messages : undefined) ?? [
        ...initial.messages,
        { role: "assistant", content: "", toolCalls: [{ id: "call-1", name: "read_file", arguments: "{}" }] },
        { role: "tool", content: "result", toolCallId: "call-1", toolCallName: "read_file" },
      ],
    });

    expect(buildKnowledgeContextBlock).toHaveBeenCalledTimes(2);
  });

  it("检索失败或构建期间取消后不缓存结果", async () => {
    vi.mocked(invoke).mockResolvedValue("");
    vi.mocked(loadPersonaConfig).mockResolvedValue({
      style: "efficient",
      customInstruction: "",
      userName: "",
      assistantName: "Omni",
      personaDescription: "",
      longTermMemory: "",
      agentsMd: "",
    });
    vi.mocked(buildKnowledgeContextBlock)
      .mockRejectedValueOnce(new Error("retrieval failed"))
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);
    const options: AgentHostContextOptions = {
      model: "model-a",
      messages: [{ role: "user", content: "question" }],
      knowledgeCollectionId: "collection-a",
    };
    const buildContext = createAgentHostContextBuilder(options);

    await expect(buildContext()).rejects.toThrow("retrieval failed");
    await buildContext({ ...options, messages: toolStepMessages() });
    const controller = new AbortController();
    const cancelledOptions = { ...options, model: "model-b", signal: controller.signal };
    const cancelledBuild = buildContext(cancelledOptions);
    controller.abort(new Error("cancelled"));
    await expect(cancelledBuild).rejects.toThrow("cancelled");
    await buildContext({ ...cancelledOptions, signal: undefined, messages: [
      ...cancelledOptions.messages,
      { role: "assistant", content: "", toolCalls: [{ id: "call-1", name: "read_file", arguments: "{}" }] },
      { role: "tool", content: "result", toolCallId: "call-1", toolCallName: "read_file" },
    ] });

    expect(buildKnowledgeContextBlock).toHaveBeenCalledTimes(4);
  });

  it("上下文组装失败时不缓存已完成的知识检索", async () => {
    vi.mocked(invoke).mockResolvedValue("");
    vi.mocked(loadPersonaConfig)
      .mockRejectedValueOnce(new Error("persona unavailable"))
      .mockResolvedValueOnce({
        style: "efficient",
        customInstruction: "",
        userName: "",
        assistantName: "Omni",
        personaDescription: "",
        longTermMemory: "",
        agentsMd: "",
      });
    vi.mocked(buildKnowledgeContextBlock).mockResolvedValue(null);
    const options: AgentHostContextOptions = {
      model: "model-a",
      messages: [{ role: "user", content: "question" }],
      knowledgeCollectionId: "collection-a",
    };
    const buildContext = createAgentHostContextBuilder(options);

    await expect(buildContext()).rejects.toThrow("persona unavailable");
    await buildContext({ ...options, messages: [
      ...options.messages,
      { role: "assistant", content: "", toolCalls: [{ id: "call-1", name: "read_file", arguments: "{}" }] },
      { role: "tool", content: "result", toolCallId: "call-1", toolCallName: "read_file" },
    ] });

    expect(buildKnowledgeContextBlock).toHaveBeenCalledTimes(2);
  });

  it("已取消时不启动知识检索", async () => {
    const controller = new AbortController();
    controller.abort(new Error("cancelled before build"));
    const buildContext = createAgentHostContextBuilder({
      model: "model-a",
      messages: [{ role: "user", content: "question" }],
      signal: controller.signal,
    });

    await expect(buildContext()).rejects.toThrow("cancelled before build");
    await expect(buildAgentHostContext({
      model: "model-a",
      messages: [{ role: "user", content: "question" }],
      signal: controller.signal,
    })).rejects.toThrow("cancelled before build");
    expect(buildKnowledgeContextBlock).not.toHaveBeenCalled();
  });

  it.each([
    { label: "用户输入", messages: [{ role: "user" as const, content: "question" }] },
    {
      label: "普通回复",
      messages: [...toolStepMessages(), { role: "assistant" as const, content: "final answer" }],
    },
  ])("相同检索条件下 $label 不复用知识缓存", async ({ messages }) => {
    const options = { model: "model-a", messages: [{ role: "user" as const, content: "question" }] };
    const buildContext = createAgentHostContextBuilder(options);
    await buildContext();
    await buildContext({ ...options, messages });

    expect(buildKnowledgeContextBlock).toHaveBeenCalledTimes(2);
  });

  it("按用户显式知识库判定缓存，而非被覆盖的项目默认知识库", async () => {
    const user: Message = {
      role: "user",
      content: "question",
      selectedKnowledgeCollection: { id: "selected-a", name: "Selected A" },
    };
    const options = { model: "model-a", messages: [user], knowledgeCollectionId: "default-a" };
    const buildContext = createAgentHostContextBuilder(options);
    await buildContext();
    await buildContext({ ...options, knowledgeCollectionId: "default-b", messages: toolStepMessages(user) });
    expect(buildKnowledgeContextBlock).toHaveBeenCalledTimes(1);

    await buildContext({ ...options, messages: toolStepMessages({
      ...user,
      selectedKnowledgeCollection: { id: "selected-b", name: "Selected B" },
    }) });
    expect(buildKnowledgeContextBlock).toHaveBeenCalledTimes(2);
  });

  it("附件阻止继承默认知识库时重新判定有效 collection", async () => {
    const options = {
      model: "model-a",
      messages: [{ role: "user" as const, content: "question" }],
      knowledgeCollectionId: "default-a",
    };
    const buildContext = createAgentHostContextBuilder(options);
    await buildContext();
    await buildContext({ ...options, messages: toolStepMessages({
      role: "user",
      content: "question",
      attachments: [{ path: "D:/document.txt", name: "document.txt", size: 12 }],
    }) });

    expect(buildKnowledgeContextBlock).toHaveBeenCalledTimes(2);
  });

  it("Host 仅携带附件标记时仍按无默认知识库复用缓存", async () => {
    const user: Message = { role: "user", content: "question", hasAttachments: true };
    const options = { model: "model-a", messages: [user], knowledgeCollectionId: "default-a" };
    const buildContext = createAgentHostContextBuilder(options);
    await buildContext();
    await buildContext({ ...options, knowledgeCollectionId: "default-b", messages: toolStepMessages(user) });
    expect(buildKnowledgeContextBlock).toHaveBeenCalledTimes(1);

    await buildContext({ ...options, messages: toolStepMessages({ ...user, hasAttachments: false }) });
    expect(buildKnowledgeContextBlock).toHaveBeenCalledTimes(2);
  });

  it("不同执行的 builder 不共享缓存", async () => {
    const options = { model: "model-a", messages: toolStepMessages() };
    await createAgentHostContextBuilder(options)();
    await createAgentHostContextBuilder(options)();

    expect(buildKnowledgeContextBlock).toHaveBeenCalledTimes(2);
  });

  it("缓存命中但调用已取消时不读取动态上下文", async () => {
    const options = { model: "model-a", messages: toolStepMessages(), project };
    const buildContext = createAgentHostContextBuilder(options);
    await buildContext();
    const controller = new AbortController();
    controller.abort(new Error("cancelled cached build"));

    await expect(buildContext({ ...options, signal: controller.signal })).rejects.toThrow("cancelled cached build");
    expect(buildKnowledgeContextBlock).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(loadPersonaConfig).toHaveBeenCalledTimes(1);
  });

  it("persona 读取期间取消后不返回或缓存已检索的结果", async () => {
    const controller = new AbortController();
    const persona = await loadPersonaConfig();
    vi.mocked(loadPersonaConfig).mockImplementationOnce(async () => {
      controller.abort(new Error("cancelled during persona"));
      return persona;
    });
    const options = { model: "model-a", messages: toolStepMessages() };
    const buildContext = createAgentHostContextBuilder(options);

    await expect(buildContext({ ...options, signal: controller.signal })).rejects.toThrow("cancelled during persona");
    await buildContext();
    expect(buildKnowledgeContextBlock).toHaveBeenCalledTimes(2);
  });

  it("assembles knowledge, project instructions, memory, and persona", async () => {
    vi.mocked(invoke).mockResolvedValue("AGENTS RULE");
    vi.mocked(loadPersonaConfig).mockResolvedValue({
      style: "efficient",
      customInstruction: "",
      userName: "Peng",
      assistantName: "Omni",
      personaDescription: "",
      longTermMemory: "LONG TERM RULE",
      agentsMd: "",
    });
    const knowledge = {
      query: "question",
      block: "KNOWLEDGE BLOCK",
      sources: [],
      documentInventory: {
        collectionName: "Docs",
        documents: [],
      },
    } as KnowledgeContextResult;
    vi.mocked(buildKnowledgeContextBlock).mockResolvedValue(knowledge);

    const result = await buildAgentHostContext({
      model: "test-model",
      messages: [{ role: "user", content: "question" }],
      baseSystemPrompt: "BASE",
      project,
      workspacePath: "D:/frozen-session-workspace",
      relatedContext: {
        memories: [{
          id: "memory-1",
          projectId: project.id,
          content: "MEMORY RULE",
          createdAt: 1,
          updatedAt: 1,
        }],
      },
      knowledgeCollectionId: "docs",
      tools: [{
        name: "read_file",
        description: "Read",
        parameters: { type: "object" },
      }],
    });

    expect(result.knowledgeContext).toBe(knowledge);
    expect(result.steps).toEqual([
      expect.objectContaining({
        type: "action",
        title: "Knowledge Search",
      }),
    ]);
    expect(result.system).toContain("BASE");
    expect(result.system).toContain("PROJECT RULE");
    expect(result.system).toContain("AGENTS RULE");
    expect(result.system).toContain("MEMORY RULE");
    expect(result.system).toContain("LONG TERM RULE");
    expect(result.system).toContain("KNOWLEDGE BLOCK");
    expect(invoke).toHaveBeenCalledWith("read_project_agents_md", {
      projectPath: "D:/frozen-session-workspace",
    });
  });

  it.each([
    ["未绑定项目", null],
    ["项目记忆已关闭", { ...project, memoryScope: "off" as const }],
  ])("%s 时不启用项目记忆提取，但仍生成会话摘要", async (_label, selectedProject) => {
    vi.mocked(invoke).mockResolvedValue("");
    vi.mocked(loadPersonaConfig).mockResolvedValue({
      style: "efficient",
      customInstruction: "",
      userName: "",
      assistantName: "Omni",
      personaDescription: "",
      longTermMemory: "",
      agentsMd: "",
    });
    vi.mocked(buildKnowledgeContextBlock).mockResolvedValue(null);

    const result = await buildAgentHostContext({
      model: "test-model",
      messages: [{ role: "user", content: "question" }],
      project: selectedProject,
    });

    expect(result.system).not.toContain("<omni_memory>");
    expect(result.system).toContain("<omni_summary>");
  });
});
