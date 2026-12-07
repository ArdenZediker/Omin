import { describe, it, expect, vi, beforeEach } from "vitest";
import type { PluginManifest } from "../plugins/types";
import type { ChatStep } from "../adapters/types";
import type { Project } from "./types";
import {
  SUB_AGENT_TOOL_IDS,
  MAX_SUB_AGENT_DEPTH,
  MAX_SUB_AGENT_OUTPUT_CHARS,
  MAX_SUB_AGENT_BATCH,
  MAX_SUB_AGENT_DISPATCHES_PER_TURN,
  filterSubAgentTools,
  parseSubAgentBatchArgs,
  parseSubAgentArgs,
  parseSubAgentTier,
  resolveSubAgentModel,
  truncateSubAgentOutput,
  runSubAgent,
  isSubAgentActive,
  type SubAgentRunContext,
} from "./subAgent";
import { executeChatTurn } from "./engine";
import { expertTeamRegistry, projectTeamTasks } from "../plugins/expertTeams";

vi.mock("./engine", () => ({
  executeChatTurn: vi.fn(),
}));

const expertTeamStorage = vi.hoisted(() => new Map<string, string>());
vi.mock("../app/sqliteStorage", () => ({
  readSqliteBackedValue: (key: string) => expertTeamStorage.get(key) ?? null,
  readSqliteBackedJson: <T,>(key: string, fallback: T): T => {
    const raw = expertTeamStorage.get(key);
    if (!raw) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  },
  saveSqliteBackedValue: (key: string, value: string) => {
    expertTeamStorage.set(key, value);
  },
}));

const mockedExecuteChatTurn = vi.mocked(executeChatTurn);

function makeContext(overrides?: Partial<SubAgentRunContext>): SubAgentRunContext {
  return {
    model: "gpt-test",
    dispatchBudget: { used: 0, max: MAX_SUB_AGENT_DISPATCHES_PER_TURN },
    project: null,
    tools: [
      { name: "read_file", description: "read", parameters: { type: "object", properties: {} } },
      { name: "write_file", description: "write", parameters: { type: "object", properties: {} } },
      { name: "export_md", description: "export", parameters: { type: "object", properties: {} } },
      { name: "web_search", description: "web", parameters: { type: "object", properties: {} } },
      { name: "agent", description: "sub agent", parameters: { type: "object", properties: {} } },
      { name: "mcp__server__tool", description: "mcp", parameters: { type: "object", properties: {} } },
    ],
    executeToolCall: vi.fn(async () => "工具结果"),
    onToolStep: vi.fn(),
    ...overrides,
  };
}

describe("parseSubAgentBatchArgs", () => {
  it("批量形态：tasks 数组解析为多个子任务（对象/字符串混排 + expertId）", () => {
    const parsed = parseSubAgentBatchArgs(
      JSON.stringify({
        tasks: [{ task: "调研 A", expertId: "writer-expert" }, "调研 B", { task: "调研 C" }],
      })
    );
    expect(parsed).toEqual({
      tasks: [
        { task: "调研 A", expertId: "writer-expert" },
        { task: "调研 B" },
        { task: "调研 C" },
      ],
    });
  });

  it("单任务形态 / 纯文本自动包装为单元素批量", () => {
    expect(parseSubAgentBatchArgs(JSON.stringify({ task: "单任务" }))).toEqual({ tasks: [{ task: "单任务" }] });
    expect(parseSubAgentBatchArgs("纯文本任务")).toEqual({ tasks: [{ task: "纯文本任务" }] });
  });

  it("无效条目 / 空数组 / 超上限返回 error", () => {
    expect(parseSubAgentBatchArgs(JSON.stringify({ tasks: [{ goal: "x" }] }))).toHaveProperty("error");
    expect(parseSubAgentBatchArgs(JSON.stringify({ tasks: [] }))).toHaveProperty("error");
    const tooMany = parseSubAgentBatchArgs(
      JSON.stringify({ tasks: Array.from({ length: MAX_SUB_AGENT_BATCH + 1 }, (_, i) => ({ task: `任务 ${i}` })) })
    );
    expect(tooMany).toHaveProperty("error");
  });

  it("上限边界值恰好可派发", () => {
    const atLimit = parseSubAgentBatchArgs(
      JSON.stringify({ tasks: Array.from({ length: MAX_SUB_AGENT_BATCH }, (_, i) => ({ task: `任务 ${i}` })) })
    );
    expect(atLimit).toHaveProperty("tasks");
  });

  it("批量/单任务形态携带 tier 并透传给规格", () => {
    const batch = parseSubAgentBatchArgs(
      JSON.stringify({ tasks: [{ task: "A", tier: "fast" }, { task: "B", expertId: "e", tier: "capable" }] })
    );
    expect(batch).toEqual({
      tasks: [
        { task: "A", tier: "fast" },
        { task: "B", expertId: "e", tier: "capable" },
      ],
    });
    const single = parseSubAgentBatchArgs(JSON.stringify({ task: "单任务", tier: "capable" }));
    expect(single).toEqual({ tasks: [{ task: "单任务", tier: "capable" }] });
  });

  it("未知 tier 值被忽略（走自动路由）", () => {
    const parsed = parseSubAgentBatchArgs(JSON.stringify({ task: "t", tier: "quick" }));
    expect(parsed).toEqual({ tasks: [{ task: "t" }] });
  });
});

describe("parseSubAgentArgs", () => {
  it("parses an explicit team dispatch and deduplicates member ids", () => {
    expect(parseSubAgentArgs(JSON.stringify({
      teamId: "team-1",
      memberIds: ["researcher", "reviewer", "researcher"],
      task: "核查发布风险",
    }))).toEqual({ teamId: "team-1", memberIds: ["researcher", "reviewer"], task: "核查发布风险", background: false });
  });

  it("requires a task and at least one member for a team dispatch", () => {
    expect(parseSubAgentArgs(JSON.stringify({ teamId: "team-1", task: "检查" }))).toHaveProperty("error");
    expect(parseSubAgentArgs(JSON.stringify({ teamId: "team-1", memberIds: ["a"] }))).toHaveProperty("error");
  });

  it("parses a saved team workflow without manually selecting members", () => {
    expect(parseSubAgentArgs(JSON.stringify({ teamId: "team-1", workflowId: "risk-review", task: "评估上线" })))
      .toEqual({ teamId: "team-1", memberIds: [], task: "评估上线", background: false, workflowId: "risk-review" });
    expect(parseSubAgentArgs(JSON.stringify({ teamId: "team-1", workflowId: "risk-review", memberIds: ["a"], task: "评估上线" })))
      .toHaveProperty("error");
  });
});

describe("filterSubAgentTools", () => {
  it("只保留只读白名单内的工具，排除写类/agent 自身/MCP 工具", () => {
    const filtered = filterSubAgentTools(makeContext().tools);
    expect(filtered.map((t) => t.name)).toEqual(["read_file", "web_search"]);
    const whitelist = new Set<string>(SUB_AGENT_TOOL_IDS);
    for (const tool of filtered) {
      expect(whitelist.has(tool.name)).toBe(true);
    }
  });

  it("父运行未启用的白名单工具不会出现在子 Agent 工具集里", () => {
    const filtered = filterSubAgentTools([{ name: "read_file", parameters: { type: "object", properties: {} } }]);
    expect(filtered.map((t) => t.name)).toEqual(["read_file"]);
  });
});

describe("truncateSubAgentOutput", () => {
  it("不超过上限时原样返回", () => {
    expect(truncateSubAgentOutput("短报告")).toBe("短报告");
  });

  it("超长时截断并附提示", () => {
    const long = "x".repeat(MAX_SUB_AGENT_OUTPUT_CHARS + 100);
    const truncated = truncateSubAgentOutput(long);
    expect(truncated.length).toBeLessThanOrEqual(MAX_SUB_AGENT_OUTPUT_CHARS + 120);
    expect(truncated).toContain("已省略中间");
  });

  // 回归：只留开头会把「结论与建议」这段最有价值的内容砍掉 —— 报告结构是过程在前、结论在后。
  it("超长时保留开头与结尾，结论不被砍掉", () => {
    const head = "调研过程：";
    const tail = "结论：建议采用方案 B。";
    const long = head + "过".repeat(MAX_SUB_AGENT_OUTPUT_CHARS) + tail;

    const truncated = truncateSubAgentOutput(long);

    expect(truncated.startsWith(head)).toBe(true);
    expect(truncated).toContain(tail);
    expect(truncated).toContain("中间省略");
  });
});

describe("parseSubAgentTier", () => {
  it("接受 fast / capable（含前后空白）", () => {
    expect(parseSubAgentTier("fast")).toBe("fast");
    expect(parseSubAgentTier("capable")).toBe("capable");
    expect(parseSubAgentTier("  FAST ")).toBe("fast");
    expect(parseSubAgentTier("Capable")).toBe("capable");
  });

  it("拒绝未知值 / 缺失 / 非字符串", () => {
    expect(parseSubAgentTier("quick")).toBeUndefined();
    expect(parseSubAgentTier("")).toBeUndefined();
    expect(parseSubAgentTier(undefined)).toBeUndefined();
    expect(parseSubAgentTier(null)).toBeUndefined();
    expect(parseSubAgentTier(123)).toBeUndefined();
  });
});

describe("resolveSubAgentModel（强弱路由）", () => {
  it("通用只读调研默认走 fast 档：fastModel 优先", () => {
    expect(resolveSubAgentModel({ model: "main", capableModel: "cap", fastModel: "fast" }, { task: "t" })).toBe("fast");
  });

  it("通用调研 fast 档未配置时回落 capableModel", () => {
    expect(resolveSubAgentModel({ model: "main", capableModel: "cap" }, { task: "t" })).toBe("cap");
  });

  it("通用调研两档均未配置时回落主运行模型", () => {
    expect(resolveSubAgentModel({ model: "main" }, { task: "t" })).toBe("main");
  });

  it("专家委派默认走 capable 档：capableModel 优先", () => {
    expect(resolveSubAgentModel({ model: "main", capableModel: "cap", fastModel: "fast" }, { task: "t", expertId: "e" })).toBe("cap");
  });

  it("专家委派 capable 档未配置时回落主运行模型（不走 fast）", () => {
    expect(resolveSubAgentModel({ model: "main", fastModel: "fast" }, { task: "t", expertId: "e" })).toBe("main");
  });

  it("显式 tier=fast 可让专家也走 fast 档", () => {
    expect(resolveSubAgentModel({ model: "main", capableModel: "cap", fastModel: "fast" }, { task: "t", expertId: "e", tier: "fast" })).toBe("fast");
  });

  it("显式 tier=capable 可让通用调研走 capable 档", () => {
    expect(resolveSubAgentModel({ model: "main", capableModel: "cap", fastModel: "fast" }, { task: "t", tier: "capable" })).toBe("cap");
  });

  it("tier 覆盖时即使未配置对应档也回落到兜底模型", () => {
    expect(resolveSubAgentModel({ model: "main" }, { task: "t", tier: "capable" })).toBe("main");
    expect(resolveSubAgentModel({ model: "main" }, { task: "t", tier: "fast" })).toBe("main");
  });
});

describe("runSubAgent", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    expertTeamStorage.clear();
  });

  const expertManifest: PluginManifest = {
    id: "writer-expert",
    name: "写作专家",
    description: "擅长产出文稿",
    version: "1.0.0",
    kind: "expert",
    templatePrompt: "你是写作专家，擅长输出 Markdown 文稿。",
    defaultToolIds: ["read_file", "export_md"],
    defaultSkillIds: ["weekly-report"],
  };

  /** 专家委派默认受「项目绑定」约束：给一个绑定了 writer-expert 的项目 = 生产默认口径。 */
  function makeExpertContext(expert: PluginManifest | null, overrides?: Partial<SubAgentRunContext>): SubAgentRunContext {
    return makeContext({
      project: { id: "project-1", boundExpertIds: ["writer-expert"] } as unknown as Project,
      resolveExpert: (id) => (expert && id === expert.id ? expert : null),
      ...overrides,
    });
  }

  it("专家模式：注入专家提示词、继承父会话工具并按 defaultSkillIds 过滤技能", async () => {
    mockedExecuteChatTurn.mockResolvedValue({ content: "专家报告", toolRounds: 1, usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }, estimated: false } as never);
    const { outputText } = await runSubAgent({
      args: JSON.stringify({ task: "写一篇周报", expertId: "writer-expert" }),
      context: makeExpertContext(expertManifest),
    });

    expect(outputText).toContain("专家报告");
    const call = mockedExecuteChatTurn.mock.calls[0][0];
    expect(call.systemPrompt).toContain("你是写作专家");
    expect(call.systemPrompt).toContain("子 Agent 运行规则");
    // 专家继承父会话全部可用工具，包括写工具与已纳入父会话的 MCP；安全门仍在执行器中。
    expect(call.tools?.map((t) => t.name)).toEqual([
      "read_file", "write_file", "export_md", "web_search", "agent", "mcp__server__tool",
    ]);
    expect(call.enabledSkillIds).toEqual(["weekly-report"]);
    expect(call.enableKnowledgeContext).toBe(false);
  });

  it("团队专家优先交给持久会话 runner，继续继承父会话工具", async () => {
    const runPersistentExpert = vi.fn(async (_options: Parameters<NonNullable<SubAgentRunContext["runPersistentExpert"]>>[0]) => ({
      content: "持久成员报告",
      usage: { promptTokens: 12, completionTokens: 6, totalTokens: 18 },
      estimated: false,
      toolRounds: 2,
    }));
    const { outputText } = await runSubAgent({
      args: JSON.stringify({ task: "审查发布" , expertId: "writer-expert" }),
      context: makeExpertContext(expertManifest, { runPersistentExpert }),
    });

    expect(outputText).toContain("持久成员报告");
    expect(runPersistentExpert).toHaveBeenCalledOnce();
    expect(runPersistentExpert.mock.calls[0][0].tools.map((tool) => tool.name)).toEqual([
      "read_file", "write_file", "export_md", "web_search", "agent", "mcp__server__tool",
    ]);
    expect(mockedExecuteChatTurn).not.toHaveBeenCalled();
  });

  it("专家 id 无法解析时返回错误文本", async () => {
    const { outputText } = await runSubAgent({
      args: JSON.stringify({ task: "任务", expertId: "ghost-expert" }),
      context: makeExpertContext(expertManifest),
    });
    expect(outputText).toContain("不存在");
    expect(mockedExecuteChatTurn).not.toHaveBeenCalled();
  });

  // 专家是「本项目可指派的工作角色」：未绑定即不可被模型委派（技能/MCP 不适用此口径）。
  it("未绑定到当前项目的专家被拒绝委派，且明确说明原因", async () => {
    const { outputText } = await runSubAgent({
      args: JSON.stringify({ task: "写周报", expertId: "writer-expert" }),
      context: makeExpertContext(expertManifest, {
        project: { id: "project-2", boundExpertIds: ["dev-expert"] } as unknown as Project,
      }),
    });
    expect(outputText).toContain("未绑定到当前项目");
    expect(mockedExecuteChatTurn).not.toHaveBeenCalled();
  });

  it("无项目（临时会话）默认不放行；打开「允许指派任意专家」后放行", async () => {
    const rejected = await runSubAgent({
      args: JSON.stringify({ task: "写周报", expertId: "writer-expert" }),
      context: makeExpertContext(expertManifest, { project: null }),
    });
    expect(rejected.outputText).toContain("未绑定到当前项目");
    expect(mockedExecuteChatTurn).not.toHaveBeenCalled();

    mockedExecuteChatTurn.mockResolvedValue({
      content: "专家报告",
      toolRounds: 1,
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
      estimated: false,
    } as never);
    const allowed = await runSubAgent({
      args: JSON.stringify({ task: "写周报", expertId: "writer-expert" }),
      context: makeExpertContext(expertManifest, { project: null, allowAnyExpertDelegation: true }),
    });
    expect(allowed.outputText).toContain("专家报告");
  });

  it("专家未绑定技能时仍可使用父会话工具（不报错）", async () => {
    mockedExecuteChatTurn.mockResolvedValue({ content: "纯文本产出", toolRounds: 0, usage: { promptTokens: 8, completionTokens: 4, totalTokens: 12 }, estimated: false } as never);
    const noToolExpert = { ...expertManifest, defaultToolIds: [], defaultSkillIds: [] };
    const { outputText } = await runSubAgent({
      args: JSON.stringify({ task: "写段文案", expertId: "writer-expert" }),
      context: makeExpertContext(noToolExpert),
    });
    expect(outputText).toContain("纯文本产出");
    expect(mockedExecuteChatTurn.mock.calls[0][0].tools?.map((tool) => tool.name)).toContain("write_file");
    expect(mockedExecuteChatTurn.mock.calls[0][0].tools?.map((tool) => tool.name)).toContain("mcp__server__tool");
    expect(mockedExecuteChatTurn.mock.calls[0][0].enabledSkillIds).toEqual([]);
  });

  it("以独立上下文调用引擎：白名单工具集、无知识检索/记忆抽取、任务作为 user 消息", async () => {
    mockedExecuteChatTurn.mockResolvedValue({ content: "子任务报告正文", toolRounds: 2, usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 }, estimated: false } as never);
    const context = makeContext();
    const { outputText } = await runSubAgent({
      args: JSON.stringify({ task: "调研项目结构" }),
      context,
    });

    expect(outputText).toContain("子 Agent 报告（2 轮工具调用）");
    expect(outputText).toContain("子任务报告正文");
    expect(mockedExecuteChatTurn).toHaveBeenCalledTimes(1);
    const call = mockedExecuteChatTurn.mock.calls[0][0];
    expect(call.model).toBe("gpt-test");
    expect(call.messages).toEqual([{ role: "user", content: "调研项目结构" }]);
    expect(call.tools?.map((t) => t.name)).toEqual(["read_file", "web_search"]);
    expect(call.enableKnowledgeContext).toBe(false);
    expect(call.enableMemoryExtraction).toBe(false);
    expect(call.enableSummaryExtraction).toBe(false);
    expect(context.executeToolCall).not.toHaveBeenCalled();
  });

  it("background 模式仅持久派遣并立即把 runId 返回给父轮次", async () => {
    const startBackgroundSubAgent = vi.fn(async (_options: Parameters<NonNullable<SubAgentRunContext["startBackgroundSubAgent"]>>[0]) => undefined);
    const context = makeContext({ startBackgroundSubAgent });
    const result = await runSubAgent({
      args: JSON.stringify({ task: "长时间只读调查", background: true }),
      context,
    });

    expect(result.status).toBe("completed");
    expect(result.outputText).toContain("后台子 Agent");
    expect(startBackgroundSubAgent).toHaveBeenCalledOnce();
    expect(startBackgroundSubAgent.mock.calls[0][0].tools.map((tool) => tool.name)).toEqual([
      "read_file", "web_search",
    ]);
    expect(mockedExecuteChatTurn).not.toHaveBeenCalled();
  });

  it("background 派遣透传专家团身份供无人值守标记使用", async () => {
    const startBackgroundSubAgent = vi.fn(async (
      options: Parameters<NonNullable<SubAgentRunContext["startBackgroundSubAgent"]>>[0],
    ) => {
      expect(options.expertTeamId).toBe("team-1");
      expect(options.expertTeamName).toBe("评审团");
    });
    const result = await runSubAgent({
      args: JSON.stringify({ task: "长时间只读调查", background: true }),
      context: makeContext({
        startBackgroundSubAgent,
        selectedExpertTeamId: "team-1",
        selectedExpertTeamName: "评审团",
      }),
    });
    expect(result.status).toBe("completed");
    expect(startBackgroundSubAgent).toHaveBeenCalledOnce();
  });

  it("background 派遣步骤携带专家团身份，供父时间线聚合团队卡片", async () => {
    const startBackgroundSubAgent = vi.fn(async () => undefined);
    const onToolStep = vi.fn();
    await runSubAgent({
      args: JSON.stringify({ task: "长时间只读调查", background: true }),
      context: makeContext({
        startBackgroundSubAgent,
        onToolStep,
        selectedExpertTeamId: "team-1",
        selectedExpertTeamName: "评审团",
      }),
    });
    const teamSteps = onToolStep.mock.calls
      .map(([step]) => step as Extract<ChatStep, { type: "action" }>)
      .filter((step) => step.type === "action" && step.dispatchId);
    expect(teamSteps.length).toBeGreaterThan(0);
    expect(teamSteps.every((step) => step.expertTeamId === "team-1")).toBe(true);
    expect(teamSteps.every((step) => step.expertTeamName === "评审团")).toBe(true);
  });

  it("后台 wait 操作透传 runId、timeout 和取消信号", async () => {
    const manageBackgroundSubAgent = vi.fn(async (
      options: Parameters<NonNullable<SubAgentRunContext["manageBackgroundSubAgent"]>>[0],
    ) => {
      expect(options.action).toBe("wait");
      expect(options.runId).toBe("run-1");
      expect(options.timeoutMs).toBe(45_000);
      expect(options.signal).toBeInstanceOf(AbortSignal);
      return "run-1 | completed | 报告";
    });
    const result = await runSubAgent({
      args: JSON.stringify({ action: "wait", runId: "run-1", timeoutMs: 45_000 }),
      context: makeContext({ manageBackgroundSubAgent, signal: new AbortController().signal }),
    });
    expect(result.status).toBe("completed");
    expect(result.outputText).toContain("run-1 | completed");
  });

  it("后台 wait 超时上限收敛到 120 秒", async () => {
    const manageBackgroundSubAgent = vi.fn(async (
      options: Parameters<NonNullable<SubAgentRunContext["manageBackgroundSubAgent"]>>[0],
    ) => {
      expect(options.timeoutMs).toBe(120_000);
      return "run-1 | running";
    });
    await runSubAgent({
      args: JSON.stringify({ action: "wait", runId: "run-1", timeoutMs: 500_000 }),
      context: makeContext({ manageBackgroundSubAgent }),
    });
    expect(manageBackgroundSubAgent).toHaveBeenCalledOnce();
  });

  it("create-task 操作转发团队任务字段并去重依赖", async () => {
    const manageBackgroundSubAgent = vi.fn(async (
      options: Parameters<NonNullable<SubAgentRunContext["manageBackgroundSubAgent"]>>[0],
    ) => {
      expect(options.action).toBe("create-task");
      expect(options.runId).toBe("team-run-1");
      expect(options.title).toBe("补充风险评估");
      expect(options.description).toBe("复述已完成调研中的发布风险，并给出缓解建议。");
      expect(options.ownerMemberId).toBe("reviewer");
      expect(options.blockedBy).toEqual(["task-1", "task-2"]);
      expect(options.signal).toBeInstanceOf(AbortSignal);
      return "已追加团队任务 task-3 | pending | 负责人 reviewer";
    });
    const result = await runSubAgent({
      args: JSON.stringify({
        action: "create-task",
        runId: " team-run-1 ",
        title: " 补充风险评估 ",
        description: " 复述已完成调研中的发布风险，并给出缓解建议。 ",
        ownerMemberId: " reviewer ",
        blockedBy: [" task-1 ", "", "task-2", "task-1"],
      }),
      context: makeContext({ manageBackgroundSubAgent, signal: new AbortController().signal }),
    });

    expect(result.status).toBe("completed");
    expect(result.outputText).toContain("task-3");
    expect(manageBackgroundSubAgent).toHaveBeenCalledOnce();
  });

  it("create-task 缺少必填参数时拒绝且不透传", async () => {
    const manageBackgroundSubAgent = vi.fn();
    const result = await runSubAgent({
      args: JSON.stringify({ action: "create-task", runId: "team-run-1", title: "补充风险评估", description: "  " }),
      context: makeContext({ manageBackgroundSubAgent }),
    });

    expect(result.status).toBe("rejected");
    expect(result.outputText).toContain("create-task 需要 runId、title、description 和 ownerMemberId");
    expect(manageBackgroundSubAgent).not.toHaveBeenCalled();
  });

  it("create-task 上层校验失败时降级为失败结果", async () => {
    const manageBackgroundSubAgent = vi.fn(async () => {
      throw new Error("找不到当前会话拥有的团队运行 runId");
    });
    const result = await runSubAgent({
      args: JSON.stringify({
        action: "create-task",
        runId: "team-run-1",
        title: "补充风险评估",
        description: "输出风险清单。",
        ownerMemberId: "reviewer",
      }),
      context: makeContext({ manageBackgroundSubAgent }),
    });

    expect(result.status).toBe("failed");
    expect(result.outputText).toContain("追加团队任务失败：找不到当前会话拥有的团队运行 runId");
  });

  it("update-task 操作转发认领与完成字段", async () => {
    const manageBackgroundSubAgent = vi.fn(async (
      options: Parameters<NonNullable<SubAgentRunContext["manageBackgroundSubAgent"]>>[0],
    ) => {
      expect(options.action).toBe("update-task");
      expect(options.runId).toBe("team-run-1");
      expect(options.taskId).toBe("task-3");
      expect(options.taskStatus).toBe("completed");
      expect(options.ownerMemberId).toBe("reviewer");
      expect(options.taskReport).toBe("已完成补充复核，未发现阻塞项。");
      expect(options.signal).toBeInstanceOf(AbortSignal);
      return "团队任务 task-3 | completed | 已完成";
    });
    const result = await runSubAgent({
      args: JSON.stringify({
        action: "update-task",
        runId: " team-run-1 ",
        taskId: " task-3 ",
        taskStatus: "completed",
        ownerMemberId: " reviewer ",
        taskReport: " 已完成补充复核，未发现阻塞项。 ",
      }),
      context: makeContext({ manageBackgroundSubAgent, signal: new AbortController().signal }),
    });

    expect(result.status).toBe("completed");
    expect(result.outputText).toContain("task-3 | completed");
    expect(manageBackgroundSubAgent).toHaveBeenCalledOnce();
  });

  it("update-task 缺少必要字段时拒绝且不透传", async () => {
    const manageBackgroundSubAgent = vi.fn();
    const result = await runSubAgent({
      args: JSON.stringify({
        action: "update-task",
        runId: "team-run-1",
        taskId: "task-3",
        taskStatus: "completed",
        ownerMemberId: "reviewer",
      }),
      context: makeContext({ manageBackgroundSubAgent }),
    });

    expect(result.status).toBe("rejected");
    expect(result.outputText).toContain("结束时还需 taskReport");
    expect(manageBackgroundSubAgent).not.toHaveBeenCalled();
  });

  it("update-task 上层校验失败时降级为失败结果", async () => {
    const manageBackgroundSubAgent = vi.fn(async () => {
      throw new Error("任务已被其他成员认领，请刷新任务板后重试");
    });
    const result = await runSubAgent({
      args: JSON.stringify({
        action: "update-task",
        runId: "team-run-1",
        taskId: "task-3",
        taskStatus: "in_progress",
        ownerMemberId: "reviewer",
      }),
      context: makeContext({ manageBackgroundSubAgent }),
    });

    expect(result.status).toBe("failed");
    expect(result.outputText).toContain("更新团队任务失败：任务已被其他成员认领");
  });

  it("reassign-task 操作转发新负责人和原因", async () => {
    const manageBackgroundSubAgent = vi.fn(async (
      options: Parameters<NonNullable<SubAgentRunContext["manageBackgroundSubAgent"]>>[0],
    ) => {
      expect(options.action).toBe("reassign-task");
      expect(options.runId).toBe("team-run-1");
      expect(options.taskId).toBe("task-3");
      expect(options.ownerMemberId).toBe("reviewer");
      expect(options.reason).toBe("原负责人需要优先处理阻塞任务。");
      expect(options.signal).toBeInstanceOf(AbortSignal);
      return "团队任务 task-3 | pending | 负责人 reviewer";
    });
    const result = await runSubAgent({
      args: JSON.stringify({
        action: "reassign-task",
        runId: " team-run-1 ",
        taskId: " task-3 ",
        ownerMemberId: " reviewer ",
        reason: " 原负责人需要优先处理阻塞任务。 ",
      }),
      context: makeContext({ manageBackgroundSubAgent, signal: new AbortController().signal }),
    });

    expect(result.status).toBe("completed");
    expect(result.outputText).toContain("task-3 | pending");
    expect(manageBackgroundSubAgent).toHaveBeenCalledOnce();
  });

  it("reassign-task 缺少必要字段时拒绝且不透传", async () => {
    const manageBackgroundSubAgent = vi.fn();
    const result = await runSubAgent({
      args: JSON.stringify({ action: "reassign-task", runId: "team-run-1", taskId: "task-3" }),
      context: makeContext({ manageBackgroundSubAgent }),
    });

    expect(result.status).toBe("rejected");
    expect(result.outputText).toContain("reassign-task 需要 runId、taskId 和新负责人 ownerMemberId");
    expect(manageBackgroundSubAgent).not.toHaveBeenCalled();
  });

  it("reassign-task 上层校验失败时降级为失败结果", async () => {
    const manageBackgroundSubAgent = vi.fn(async () => {
      throw new Error("重派负责人不属于当前团队：reviewer");
    });
    const result = await runSubAgent({
      args: JSON.stringify({
        action: "reassign-task",
        runId: "team-run-1",
        taskId: "task-3",
        ownerMemberId: "reviewer",
        reason: "负责人不可用",
      }),
      context: makeContext({ manageBackgroundSubAgent }),
    });

    expect(result.status).toBe("failed");
    expect(result.outputText).toContain("重派团队任务失败：重派负责人不属于当前团队");
  });

  it("后台团队派遣把动态任务说明注入对应成员任务", async () => {
    const team = {
      id: "team-task-context",
      name: "任务上下文团",
      description: "",
      createdAt: 1,
      updatedAt: 1,
      members: [
        { id: "researcher", expertId: "research-expert", name: "调研成员", role: "负责研究" },
        { id: "reviewer", expertId: "review-expert", name: "复核成员", role: "负责复核" },
      ],
    };
    expertTeamRegistry.save(team as Parameters<typeof expertTeamRegistry.save>[0]);
    const startedRun = expertTeamRegistry.startRun({
      id: "team-run-ctx-1",
      teamId: team.id,
      sessionId: "chat-task-context",
      status: "provisioning",
      events: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    expertTeamRegistry.setRunStatus(startedRun.id, "running");
    expertTeamRegistry.createTask(startedRun.id, {
      title: "补充安全复核",
      description: "检查新增依赖的供应链风险。",
      ownerMemberId: "reviewer",
    });
    const dispatchedTasks: string[] = [];
    const startBackgroundSubAgent = vi.fn(async (
      options: Parameters<NonNullable<SubAgentRunContext["startBackgroundSubAgent"]>>[0],
    ) => {
      dispatchedTasks.push(options.task);
    });
    const result = await runSubAgent({
      args: JSON.stringify({
        teamId: "team-task-context",
        memberIds: ["reviewer"],
        task: "检查发布",
        background: true,
      }),
      context: makeContext({
        parentSessionId: "chat-task-context",
        selectedExpertTeam: team,
        selectedExpertTeamId: team.id,
        selectedExpertTeamName: team.name,
        resolveExpert: (id) => (id === "review-expert" ? {
          id: "review-expert",
          name: "复核专家",
          description: "擅长复核风险",
          version: "1.0.0",
          kind: "expert",
          templatePrompt: "你是复核专家。",
          defaultToolIds: ["read_file"],
          defaultSkillIds: [],
        } as PluginManifest : null),
        startBackgroundSubAgent,
      }),
    });

    if (result.status !== "completed") throw new Error(`派遣失败：${result.outputText}`);
    if (!dispatchedTasks[0]?.includes("后台任务板待办")) {
      throw new Error(`动态任务未注入：${dispatchedTasks[0] ?? "<未派遣>"}`);
    }
    expect(dispatchedTasks[0]).toContain("补充安全复核");
    expect(dispatchedTasks[0]).toContain(`runId：${startedRun.id}`);
    expect(dispatchedTasks[0]).toMatch(/任务 ID：team-run-ctx-1-dynamic-/);
    expect(dispatchedTasks[0]).toContain("负责人 reviewer");
    expect(dispatchedTasks[0]).toContain("检查新增依赖");
    expect(dispatchedTasks[0]).toContain("复核成员");
    expect(startBackgroundSubAgent).toHaveBeenCalledOnce();
  });

  it("background 专家派遣按同步模式解析提示词、工具和凭据", async () => {
    const startBackgroundSubAgent = vi.fn(async (
      options: Parameters<NonNullable<SubAgentRunContext["startBackgroundSubAgent"]>>[0],
    ) => {
      expect(options.expertId).toBe("writer-expert");
      expect(options.expertName).toBe("写作专家");
      expect(options.systemPrompt).toContain("你是写作专家");
      expect(options.systemPrompt).toContain("子 Agent 运行规则");
      expect(options.tools.map((tool) => tool.name)).toContain("write_file");
    });
    const onToolStep = vi.fn();
    const result = await runSubAgent({
      args: JSON.stringify({ task: "专家任务", expertId: "writer-expert", background: true }),
      context: makeExpertContext(expertManifest, { startBackgroundSubAgent, onToolStep }),
    });

    expect(result.status).toBe("completed");
    expect(startBackgroundSubAgent).toHaveBeenCalledOnce();
    expect(onToolStep.mock.calls.some(([step]) => (step as { title?: string }).title === "写作专家")).toBe(true);
  });

  it("background 专家派遣仍受项目绑定约束", async () => {
    const startBackgroundSubAgent = vi.fn(async () => undefined);
    const result = await runSubAgent({
      args: JSON.stringify({ task: "专家任务", expertId: "writer-expert", background: true }),
      context: makeExpertContext(expertManifest, {
        startBackgroundSubAgent,
        project: { id: "project-2", boundExpertIds: ["dev-expert"] } as unknown as Project,
      }),
    });

    expect(result.status).toBe("rejected");
    expect(result.outputText).toContain("未绑定到当前项目");
    expect(startBackgroundSubAgent).not.toHaveBeenCalled();
  });

  it("强弱路由：通用调研走 fast 档、专家委派走 capable 档（未配置则回落主模型）", async () => {
    mockedExecuteChatTurn.mockResolvedValue({ content: "报告", toolRounds: 1, usage: { promptTokens: 6, completionTokens: 3, totalTokens: 9 }, estimated: false } as never);

    // 通用调研：上下文带 fastModel → 引擎应使用 fast-model
    const fastContext = makeContext({ model: "main-model", capableModel: "cap-model", fastModel: "fast-model" });
    await runSubAgent({ args: JSON.stringify({ task: "快查资料" }), context: fastContext });
    expect(mockedExecuteChatTurn.mock.calls[0][0].model).toBe("fast-model");

    // 专家委派：上下文带 capableModel → 引擎应使用 cap-model（不走 fast）
    await runSubAgent({ args: JSON.stringify({ task: "写周报", expertId: "writer-expert" }), context: makeExpertContext(expertManifest, { model: "main-model", capableModel: "cap-model", fastModel: "fast-model" }) });
    expect(mockedExecuteChatTurn.mock.calls[1][0].model).toBe("cap-model");

    // 两档均未配置：回落主模型
    const fallthrough = makeContext({ model: "only-model" });
    await runSubAgent({ args: JSON.stringify({ task: "兜底任务" }), context: fallthrough });
    expect(mockedExecuteChatTurn.mock.calls[2][0].model).toBe("only-model");
  });

  it("推送开始/完成动作步骤到父运行时间线", async () => {
    mockedExecuteChatTurn.mockResolvedValue({ content: "报告", toolRounds: 1, usage: { promptTokens: 6, completionTokens: 3, totalTokens: 9 }, estimated: false } as never);
    const onToolStep = vi.fn();
    await runSubAgent({ args: "做点调研", context: makeContext({ onToolStep }) });
    const labels = onToolStep.mock.calls.map(([step]) => (step as { label: string }).label);
    expect(labels[0]).toBe("派出子Agent");
    expect(labels[labels.length - 1]).toBe("子Agent完成");
  });

  it("子 Agent 内部工具步骤收进派遣卡片的嵌套 subSteps，不再平铺到父时间线", async () => {
    mockedExecuteChatTurn.mockImplementation(async (options) => {
      options.onToolStep?.({ type: "tool_call", name: "read_file", arguments: "{}", result: "内容" });
      return { content: "报告", toolRounds: 1, usage: { promptTokens: 4, completionTokens: 2, totalTokens: 6 }, estimated: false } as never;
    });
    const onToolStep = vi.fn();
    await runSubAgent({ args: "做点调研", context: makeContext({ onToolStep }) });
    const steps = onToolStep.mock.calls.map(([step]) => step as Extract<ChatStep, { type: "action" }>);
    const dispatchSteps = steps.filter((step) => step.type === "action" && step.dispatchId);
    // running → 内部步骤实时并入 → 完成态升级：三次推送共用同一 dispatchId
    expect(dispatchSteps).toHaveLength(3);
    expect(dispatchSteps[0].status).toBe("running");
    expect(dispatchSteps[0].subSteps).toHaveLength(0);
    expect(dispatchSteps[1].subSteps?.map((step) => step.type === "tool_call" ? step.name : "")).toEqual(["read_file"]);
    expect(dispatchSteps[2].status).toBe("completed");
    expect(dispatchSteps[2].subSteps?.map((step) => step.type === "tool_call" ? step.name : "")).toEqual(["read_file"]);
    // 父时间线不再出现内部工具步骤
    expect(steps.some((step) => (step as { type: string }).type === "tool_call")).toBe(false);
  });

  it("嵌套调用被拒绝（深度守卫）", async () => {
    const context = makeContext({
      // 子 Agent 内部再次发起 agent 调用 → 走同一 runSubAgent 路径
      executeToolCall: async (toolCall) => {
        const inner = await runSubAgent({ args: toolCall.arguments, context });
        return inner.outputText;
      },
    });
    mockedExecuteChatTurn.mockImplementation(async (options) => {
      // 模拟子 Agent 的模型又发起了 agent 工具调用
      const result = await options.executeToolCall!({
        id: "call-nested",
        name: "agent",
        arguments: JSON.stringify({ task: "再嵌套一层" }),
      });
      return { content: result as string, toolRounds: 2, usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 }, estimated: false } as never;
    });

    const { outputText } = await runSubAgent({ args: "外层任务", context });
    expect(outputText).toContain("嵌套子 Agent 派遣已拒绝");
    expect(isSubAgentActive()).toBe(false);
  });

  it("引擎无内容返回时给出兜底提示", async () => {
    mockedExecuteChatTurn.mockResolvedValue({ content: "  ", toolRounds: 1, usage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 }, estimated: false } as never);
    const { outputText } = await runSubAgent({ args: "任务", context: makeContext() });
    expect(outputText).toContain("未返回有效报告");
  });

  it("成功时回传子 Agent 用量与工具轮数（并入主会话统计）", async () => {
    mockedExecuteChatTurn.mockResolvedValue({
      content: "调研报告",
      toolRounds: 3,
      usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
      estimated: false,
    } as never);
    const result = await runSubAgent({ args: JSON.stringify({ task: "调研" }), context: makeContext() });
    expect(result.usage).toEqual({ promptTokens: 100, completionTokens: 50, totalTokens: 150, estimated: false });
    expect(result.toolRounds).toBe(3);
  });

  it("引擎报告估算用量时透传 estimated 标记", async () => {
    mockedExecuteChatTurn.mockResolvedValue({
      content: "估算报告",
      toolRounds: 1,
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
      estimated: true,
    } as never);
    const result = await runSubAgent({ args: JSON.stringify({ task: "调研" }), context: makeContext() });
    expect(result.usage?.estimated).toBe(true);
  });

  it("失败/兜底路径不携带用量", async () => {
    mockedExecuteChatTurn.mockRejectedValue(new Error("模型不可用"));
    const failed = await runSubAgent({ args: "任务", context: makeContext() });
    expect(failed.usage).toBeUndefined();
    expect(failed.toolRounds).toBeUndefined();

    mockedExecuteChatTurn.mockResolvedValue({ content: "  ", toolRounds: 1, usage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 }, estimated: false } as never);
    const empty = await runSubAgent({ args: "任务", context: makeContext() });
    expect(empty.usage).toBeUndefined();
  });

  it("批量并行派发：每个子任务独立调引擎，报告分节 + 用量聚合", async () => {
    mockedExecuteChatTurn.mockImplementation(async (options) => {
      const prompt = options.messages[0].content;
      if (String(prompt).includes("调研 A")) {
        return { content: "A 报告", toolRounds: 2, usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 }, estimated: false } as never;
      }
      return { content: "B 报告", toolRounds: 3, usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }, estimated: true } as never;
    });

    const result = await runSubAgent({
      args: JSON.stringify({ tasks: [{ task: "调研 A" }, { task: "调研 B" }] }),
      context: makeContext(),
    });

    expect(mockedExecuteChatTurn).toHaveBeenCalledTimes(2);
    expect(result.outputText).toContain("## 子任务 1：调研 A");
    expect(result.outputText).toContain("A 报告");
    expect(result.outputText).toContain("## 子任务 2：调研 B");
    expect(result.outputText).toContain("B 报告");
    // 用量聚合：token 求和 + estimated 任一为真即为真
    expect(result.usage).toEqual({ promptTokens: 110, completionTokens: 55, totalTokens: 165, estimated: true });
    expect(result.toolRounds).toBe(5);
    expect(isSubAgentActive()).toBe(false);
  });

  it("批量中单个子任务失败不影响其余（失败节报错误文本、不贡献用量）", async () => {
    mockedExecuteChatTurn.mockImplementation(async (options) => {
      const prompt = String(options.messages[0].content);
      if (prompt.includes("会失败的任务")) {
        throw new Error("模型不可用");
      }
      return { content: "成功报告", toolRounds: 1, usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 }, estimated: false } as never;
    });

    const result = await runSubAgent({
      args: JSON.stringify({ tasks: ["会失败的任务", "正常任务"] }),
      context: makeContext(),
    });

    expect(result.outputText).toContain("子 Agent 执行失败");
    expect(result.outputText).toContain("成功报告");
    expect(result.usage).toEqual({ promptTokens: 20, completionTokens: 10, totalTokens: 30, estimated: false });
    expect(result.toolRounds).toBe(1);
  });

  it("批量超过上限时拒绝并引导拆分", async () => {
    const result = await runSubAgent({
      args: JSON.stringify({ tasks: Array.from({ length: MAX_SUB_AGENT_BATCH + 1 }, (_, i) => ({ task: `任务 ${i}` })) }),
      context: makeContext(),
    });
    expect(result.outputText).toContain("拆分");
    expect(mockedExecuteChatTurn).not.toHaveBeenCalled();
  });

  it("预算在父轮次的多次调用间共享，超额派遣不执行", async () => {
    mockedExecuteChatTurn.mockResolvedValue({ content: "完成", toolRounds: 0, usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, estimated: false } as never);
    const context = makeContext({ dispatchBudget: { used: 0, max: 2 } });
    const first = await runSubAgent({ args: "第一次", context });
    const second = await runSubAgent({ args: "第二次", context });
    const third = await runSubAgent({ args: "第三次", context });

    expect(first.status).toBe("completed");
    expect(second.status).toBe("completed");
    expect(third.status).toBe("rejected");
    expect(third.outputText).toContain("预算不足");
    expect(mockedExecuteChatTurn).toHaveBeenCalledTimes(2);
    expect(context.dispatchBudget.used).toBe(2);
  });

  it("专家团只运行模型选中的有效成员，并计入共享预算", async () => {
    const runExpertTeam = vi.fn(async (_teamId: string, memberIds: string[], task: string) => ({ status: "completed" as const, outputText: `${memberIds.join(",")}: ${task}` }));
    const team = {
      id: "team-1", name: "评审团", description: "", createdAt: 1, updatedAt: 1,
      members: [
        { id: "reviewer", expertId: "reviewer-expert", name: "评审", role: "检查风险" },
        { id: "writer", expertId: "writer-expert", name: "编辑", role: "核对文案" },
      ],
    };
    const context = makeContext({ selectedExpertTeam: team, runExpertTeam, dispatchBudget: { used: 0, max: 1 } });
    const result = await runSubAgent({
      args: JSON.stringify({ teamId: "team-1", memberIds: ["reviewer"], task: "检查发布风险" }),
      context,
    });

    expect(result.status).toBe("completed");
    expect(runExpertTeam).toHaveBeenCalledWith("team-1", ["reviewer"], "检查发布风险");
    expect(context.dispatchBudget.used).toBe(1);
    const overBudget = await runSubAgent({
      args: JSON.stringify({ teamId: "team-1", memberIds: ["writer"], task: "核对文案" }),
      context,
    });
    expect(overBudget.status).toBe("rejected");
    expect(runExpertTeam).toHaveBeenCalledOnce();
  });

  it("后台直接并行派遣团队成员，按专家凭据启动持久子会话", async () => {
    const team = {
      id: "team-bg", name: "后台评审团", description: "", createdAt: 1, updatedAt: 1,
      members: [
        { id: "reviewer", expertId: "writer-expert", name: "评审", role: "检查风险" },
        { id: "writer", expertId: "ghost-expert", name: "编辑", role: "核对文案" },
      ],
    };
    const startBackgroundSubAgent = vi.fn(async (
      options: Parameters<NonNullable<SubAgentRunContext["startBackgroundSubAgent"]>>[0],
    ) => {
      expect(options.expertId).toBe("writer-expert");
      expect(options.expertName).toBe("写作专家");
      expect(options.systemPrompt).toContain("你是写作专家");
      expect(options.task).toContain("团队共同目标：检查发布");
      expect(options.tools.map((tool) => tool.name)).toContain("write_file");
    });
    const onToolStep = vi.fn();
    const context = makeExpertContext(expertManifest, {
      selectedExpertTeam: team,
      selectedExpertTeamId: team.id,
      selectedExpertTeamName: team.name,
      startBackgroundSubAgent,
      onToolStep,
      dispatchBudget: { used: 0, max: 2 },
    });
    const result = await runSubAgent({
      args: JSON.stringify({ teamId: team.id, memberIds: ["reviewer"], task: "检查发布", background: true }),
      context,
    });

    expect(result.status).toBe("completed");
    expect(result.outputText).toContain("后台专家团成员");
    expect(startBackgroundSubAgent).toHaveBeenCalledOnce();
    expect(onToolStep.mock.calls.some(([step]) => (step as { title?: string }).title === "写作专家")).toBe(true);
    expect(context.dispatchBudget.used).toBe(1);
  });

  it("后台团队派遣建立持久任务台账并绑定成员运行", async () => {
    const team = {
      id: "team-ledger-bg", name: "后台台账团", description: "", createdAt: 1, updatedAt: 1,
      members: [
        { id: "reviewer", expertId: "writer-expert", name: "评审", role: "检查风险" },
        { id: "second", expertId: "ghost-expert", name: "未派遣成员", role: "空闲" },
      ],
    };
    expertTeamRegistry.save(team as Parameters<typeof expertTeamRegistry.save>[0]);
    const startedDispatches: Array<Parameters<NonNullable<SubAgentRunContext["startBackgroundSubAgent"]>>[0]> = [];
    const context = makeExpertContext(expertManifest, {
      selectedExpertTeam: team,
      selectedExpertTeamId: team.id,
      selectedExpertTeamName: team.name,
      startBackgroundSubAgent: vi.fn(async (task) => {
        startedDispatches.push(task);
      }),
      dispatchBudget: { used: 0, max: 1 },
    });
    const result = await runSubAgent({
      args: JSON.stringify({ teamId: team.id, memberIds: ["reviewer"], task: "检查发布", background: true }),
      context,
    });

    const run = expertTeamRegistry.listRuns(team.id)[0];
    expect(result.status).toBe("completed");
    expect(run).toMatchObject({ teamId: team.id, status: "running" });
    const tasks = projectTeamTasks(run.events);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      title: "评审",
      ownerMemberId: "reviewer",
      status: "pending",
      claimedBy: "reviewer",
    });
    expect(startedDispatches[0].teamRunId).toBe(run.id);
    expect(startedDispatches[0].teamMemberId).toBe("reviewer");
  });

  it("后台团队派遣遇到未启用专家时回滚预算且不启动", async () => {
    const team = {
      id: "team-bg", name: "后台评审团", description: "", createdAt: 1, updatedAt: 1,
      members: [{ id: "writer", expertId: "ghost-expert", name: "编辑", role: "核对文案" }],
    };
    const startBackgroundSubAgent = vi.fn(async () => undefined);
    const context = makeExpertContext(expertManifest, {
      selectedExpertTeam: team,
      startBackgroundSubAgent,
      dispatchBudget: { used: 0, max: 1 },
    });
    const result = await runSubAgent({
      args: JSON.stringify({ teamId: team.id, memberIds: ["writer"], task: "检查发布", background: true }),
      context,
    });

    expect(result.status).toBe("rejected");
    expect(result.outputText).toContain("不存在或未启用");
    expect(startBackgroundSubAgent).not.toHaveBeenCalled();
    expect(context.dispatchBudget.used).toBe(0);
  });

  it("后台模式拒绝带阶段依赖的协作场景，避免假装可恢复", async () => {
    const team = {
      id: "team-flow", name: "分阶段评审", description: "", createdAt: 1, updatedAt: 1,
      members: [{ id: "reviewer", expertId: "reviewer-expert", name: "评审", role: "检查" }],
      workflows: [{
        id: "release-flow", name: "发布评审", description: "", triggers: ["上线"],
        phases: [{ id: "review", name: "检查", description: "", dependsOn: [], assignments: [{ memberId: "reviewer", instruction: "检查变更" }] }],
      }],
    };
    const runExpertTeam = vi.fn(async () => ({ status: "completed" as const, outputText: "不应执行" }));
    const context = makeContext({ selectedExpertTeam: team, runExpertTeam });
    const result = await runSubAgent({
      args: JSON.stringify({ teamId: team.id, workflowId: "release-flow", task: "评估上线", background: true }),
      context,
    });

    expect(result.status).toBe("rejected");
    expect(result.outputText).toContain("阶段依赖仍需同步执行");
    expect(runExpertTeam).not.toHaveBeenCalled();
  });

  it("协作场景预算按全部阶段派遣数预留，超额时不启动运行器", async () => {
    const runExpertTeam = vi.fn(async () => ({ status: "completed" as const, outputText: "完成" }));
    const team = {
      id: "team-flow", name: "分阶段评审", description: "", createdAt: 1, updatedAt: 1,
      members: [
        { id: "reviewer", expertId: "reviewer-expert", name: "评审", role: "检查" },
        { id: "security", expertId: "security-expert", name: "安全", role: "复核" },
      ],
      workflows: [{
        id: "release-flow", name: "发布评审", description: "", triggers: ["上线"],
        phases: [
          { id: "review", name: "检查", description: "", dependsOn: [], assignments: [{ memberId: "reviewer", instruction: "检查变更" }] },
          { id: "security-review", name: "复核", description: "", dependsOn: ["review"], assignments: [{ memberId: "security", instruction: "复核风险" }] },
        ],
      }],
    };
    const context = makeContext({ selectedExpertTeam: team, runExpertTeam, dispatchBudget: { used: 0, max: 1 } });
    const result = await runSubAgent({
      args: JSON.stringify({ teamId: team.id, workflowId: "release-flow", task: "评估上线" }),
      context,
    });

    expect(result.status).toBe("rejected");
    expect(result.outputText).toContain("需要 2 次派遣");
    expect(runExpertTeam).not.toHaveBeenCalled();
    expect(context.dispatchBudget.used).toBe(0);
  });

  it("拒绝未选中的团队和不属于已选团队的成员", async () => {
    const team = { id: "team-1", name: "评审团", description: "", createdAt: 1, updatedAt: 1, members: [{ id: "reviewer", expertId: "reviewer-expert", name: "评审", role: "检查风险" }] };
    const runExpertTeam = vi.fn(async () => ({ status: "completed" as const, outputText: "不应执行" }));
    const context = makeContext({ selectedExpertTeam: team, runExpertTeam });

    const wrongTeam = await runSubAgent({ args: JSON.stringify({ teamId: "team-2", memberIds: ["reviewer"], task: "检查" }), context });
    const wrongMember = await runSubAgent({ args: JSON.stringify({ teamId: "team-1", memberIds: ["outsider"], task: "检查" }), context });
    expect(wrongTeam.status).toBe("rejected");
    expect(wrongMember.status).toBe("rejected");
    expect(runExpertTeam).not.toHaveBeenCalled();
  });

  it("引擎抛错时以错误文本返回（不向外抛出）", async () => {
    mockedExecuteChatTurn.mockRejectedValue(new Error("模型不可用"));
    const { outputText } = await runSubAgent({ args: "任务", context: makeContext() });
    expect(outputText).toContain("子 Agent 执行失败");
    expect(outputText).toContain("模型不可用");
  });

  it("缺工具场景：父运行没有任何白名单只读工具时拒绝委派", async () => {
    const { outputText } = await runSubAgent({
      args: "任务",
      context: makeContext({ tools: [{ name: "write_file", parameters: { type: "object", properties: {} } }] }),
    });
    expect(outputText).toContain("无可用工具");
    expect(mockedExecuteChatTurn).not.toHaveBeenCalled();
  });
});

describe("MAX_SUB_AGENT_DEPTH", () => {
  it("只允许一层嵌套深度", () => {
    expect(MAX_SUB_AGENT_DEPTH).toBe(1);
  });
});
