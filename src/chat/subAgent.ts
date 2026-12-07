import type { ChatToolCall, ChatToolParam, Message } from "../adapters/types";
import { executeChatTurn, type ToolCallOutcome } from "./engine";
import type { ChatExecutionResult, ChatStep, Project } from "./types";
import type { PluginManifest } from "../plugins/types";
import type { ExpertTeam } from "../plugins/expertTeams";
import { expertTeamRegistry, getTeamWorkflowDispatchCount, projectTeamTasks, type ExpertTeamRun, type ExpertTeamTask } from "../plugins/expertTeams";
import { canDelegateExpert } from "./expertDelegation";
import { headTailClip } from "./textClip";

/**
 * 子 Agent 调度（对齐 Codex/Claude Code 的 Task 工具形态）：
 * 主模型通过 `agent` 工具把独立、自包含的调研子任务委派给子 Agent。
 * 子 Agent 拥有全新上下文（不带主对话历史），跑完一轮 executeChatTurn 后
 * 把最终报告作为工具结果回填给主循环。
 *
 * 两种入参形态：
 * - 单任务：{task, expertId?}（缺省只读调研员；带 expertId 委派给专家）；
 * - 并行批量：{tasks: [{task, expertId?}, ...]}（上限 MAX_SUB_AGENT_BATCH），
 *   全部子任务 Promise.all 并行执行，汇总为分节报告 + 聚合用量。
 *
 * 安全边界：
 * - 工具集 = 专家使用父运行已启用工具；通用只读 Agent 额外受只读白名单限制；
 * - 深度守卫：子 Agent 执行工具时拒绝继续调用 agent，保持单层委派；
 * - 本轮预算：所有普通子 Agent 与专家团成员共用 MAX_SUB_AGENT_DISPATCHES_PER_TURN；
 * - 回填报告超长时截断，保护主循环上下文预算。
 */

/** 子 Agent 可用的只读工具白名单（按工具名匹配，不含任何写操作）。 */
export const SUB_AGENT_TOOL_IDS = [
  "search_sessions",
  "read_session",
  "list_files",
  "read_file",
  "search_files",
  "web_search",
  "web_fetch",
  "git_info",
] as const;

/** 子 Agent 最大嵌套深度：只允许主循环派出一层。 */
export const MAX_SUB_AGENT_DEPTH = 1;

/** 单次 agent 调用最多并行派发的子任务数（超出引导模型拆分为多次调用）。 */
export const MAX_SUB_AGENT_BATCH = 5;

/** Total child-agent/team-member dispatches allowed during one parent turn. */
export const MAX_SUB_AGENT_DISPATCHES_PER_TURN = 5;

/** 子 Agent 报告回填主循环的最大字符数（超出截断，保护主上下文预算）。 */
export const MAX_SUB_AGENT_OUTPUT_CHARS = 12000;

/** 子 Agent 强弱档：fast=轻量低成本（通用只读调研），capable=能力强（专家委派/复杂任务）。 */
export type SubAgentTier = "fast" | "capable";

/** 单个子任务规格。 */
export type SubAgentTaskSpec = { task: string; expertId?: string; tier?: SubAgentTier };

/** runSubAgent 的返回：报告文本 + 可选的用量/轮数（ToolCallOutcome.usage/toolRounds 透传）。 */
export type SubAgentResult = {
  outputText: string;
  status: "completed" | "failed" | "rejected";
  /** 结构化 UI 步骤（专家团阶段卡片等），由工具执行链路透传到父时间线 */
  uiStep?: ChatStep;
  usage?: { promptTokens: number; completionTokens: number; totalTokens: number; estimated?: boolean };
  toolRounds?: number;
};

export type SubAgentDispatchBudget = { used: number; max: number };

const SUB_AGENT_RESEARCH_PROMPT = [
  "你是 Omni 的子 Agent（只读调研员），由主 Agent 通过 agent 工具派出，负责完成一个独立、自包含的调研任务。",
  "",
  "规则：",
  "- 你只能使用只读工具（搜索/读取文件、联网搜索/抓取、git 信息查看），没有任何写入或执行命令的能力。",
  "- 你看不到主对话的任何历史；任务的全部背景都在用户消息里。若任务描述信息不足，基于现有信息尽力完成，并在报告中注明所做假设。",
  "- 围绕任务目标直接行动：多用工具查证，不要反问、不要寒暄。",
  "- 最终输出一份紧凑的调查报告（Markdown，建议 2000 字以内）：结论先行，附关键证据（文件路径+行号、链接、命令输出摘录）。不要输出与任务无关的内容。",
].join("\n");

/** 专家子 Agent 的通用运行规则（叠加在专家 templatePrompt 之后）。 */
const SUB_AGENT_EXPERT_RULES = [
  "",
  "---",
  "",
  "子 Agent 运行规则（由 Omni 追加）：",
  "- 你由主 Agent 通过 agent 工具派出，看不到主对话历史；任务的全部背景都在用户消息里。若任务描述信息不足，基于现有信息尽力完成，并在报告中注明所做假设。",
  "- 你的能力以「可用工具/技能」为准：写入/导出类操作会由系统弹出用户确认，被拒绝时如实报告并继续其余工作。",
  "- 围绕任务目标直接行动：多用工具查证，不要反问、不要寒暄。",
  "- 最终输出一份紧凑的报告（Markdown，建议 2000 字以内）：结论先行，附关键证据；交付文件时报告文件路径。",
].join("\n");

/** 模块级深度计数：同一 JS 运行时内所有子 Agent 运行共享（防嵌套 + 便于测试）。 */
let activeSubAgentRuns = 0;

/** 当前是否有子 Agent 正在运行（测试与运行时诊断用）。 */
export function isSubAgentActive(): boolean {
  return activeSubAgentRuns > 0;
}

/**
 * 宽容解析 agent 工具入参（支持并行批量形态）：
 * 1. {"tasks":[{task, expertId?}, ...]} → 并行派发多个子任务（上限 MAX_SUB_AGENT_BATCH）；
 * 2. {"task":"...","expertId":"..."} / 纯 JSON 字符串 / 非 JSON 文本 → 包装为单任务。
 */
export function parseSubAgentBatchArgs(raw: string): { tasks: SubAgentTaskSpec[] } | { error: string } {
  const missing = "缺少 task 参数：请传入完整、自包含的子任务描述，或用 tasks 数组并行派发多个子任务";
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return { error: missing };

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // 非 JSON：整段文本当作任务描述（宽容解析）
    return { tasks: [{ task: trimmed }] };
  }

  if (typeof parsed === "string") {
    const text = parsed.trim();
    return text ? { tasks: [{ task: text }] } : { error: missing };
  }

  if (parsed && typeof parsed === "object") {
    const record = parsed as Record<string, unknown>;
    // 并行批量形态：{tasks: [...]}
    if (Array.isArray(record.tasks)) {
      const specs: SubAgentTaskSpec[] = [];
      for (const item of record.tasks) {
        if (typeof item === "string" && item.trim()) {
          specs.push({ task: item.trim() });
          continue;
        }
        if (item && typeof item === "object") {
          const entry = item as Record<string, unknown>;
          const task = entry.task;
          if (typeof task === "string" && task.trim()) {
            const expertId = typeof entry.expertId === "string" && entry.expertId.trim() ? entry.expertId.trim() : undefined;
            const tier = parseSubAgentTier(entry.tier);
            specs.push({ task: task.trim(), expertId, tier });
            continue;
          }
        }
        return { error: "tasks 数组中存在无效条目：每项需为任务描述字符串或 {task, expertId?} 对象" };
      }
      if (specs.length === 0) return { error: missing };
      if (specs.length > MAX_SUB_AGENT_BATCH) {
        return { error: `单次最多并行派发 ${MAX_SUB_AGENT_BATCH} 个子任务（当前 ${specs.length} 个），请拆分为多次调用。` };
      }
      return { tasks: specs };
    }
    // 单任务形态 {task, expertId?, tier?}
    const task = record.task;
    if (typeof task === "string" && task.trim()) {
      const expertId = typeof record.expertId === "string" && record.expertId.trim() ? record.expertId.trim() : undefined;
      const tier = parseSubAgentTier(record.tier);
      return { tasks: [{ task: task.trim(), expertId, tier }] };
    }
  }
  return { error: missing };
}

export type ParsedSubAgentArgs =
  | { tasks: SubAgentTaskSpec[] }
  | { teamId: string; memberIds: string[]; task: string; background: boolean; workflowId?: string }
  | { error: string };

/** Parse a single explicit team dispatch; team/member authorization is rechecked at execution. */
export function parseSubAgentArgs(raw: string): ParsedSubAgentArgs {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return parseSubAgentBatchArgs(raw);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return parseSubAgentBatchArgs(raw);
  const record = parsed as Record<string, unknown>;
  if (record.teamId === undefined) return parseSubAgentBatchArgs(raw);
  const teamId = typeof record.teamId === "string" ? record.teamId.trim() : "";
  const task = typeof record.task === "string" ? record.task.trim() : "";
  const memberIds = Array.isArray(record.memberIds)
    ? [...new Set(record.memberIds.filter((value): value is string => typeof value === "string").map((value) => value.trim()).filter(Boolean))]
    : [];
  const workflowId = typeof record.workflowId === "string" ? record.workflowId.trim() || undefined : undefined;
  if (!teamId || !task || (memberIds.length === 0 && !workflowId)) {
    return { error: "专家团派遣需要提供 teamId、task，以及 memberIds 或 workflowId。" };
  }
  if (record.tasks !== undefined || record.expertId !== undefined) {
    return { error: "专家团派遣不能与 tasks 批量或 expertId 单专家参数同时使用。" };
  }
  if (workflowId && memberIds.length > 0) return { error: "使用 workflowId 时不要同时传 memberIds，场景会定义成员与阶段。" };
  return { teamId, memberIds, task, background: record.background === true, ...(workflowId ? { workflowId } : {}) };
}

/** 过滤出子 Agent 可用工具：只读白名单 ∩ 父运行已启用工具（MCP 与写类工具一律排除）。 */
export function filterSubAgentTools(parentTools: ChatToolParam[]): ChatToolParam[] {
  const whitelist = new Set<string>(SUB_AGENT_TOOL_IDS);
  return parentTools.filter((tool) => whitelist.has(tool.name));
}

/**
 * 报告超长截断（保护主循环上下文预算）。
 *
 * 采用 head + tail 而不是只留开头：子 Agent 的报告结构是「过程在前、**结论与建议在后**」，
 * 只留 head 恰好把主 Agent 最需要的结论砍掉，回填的是一份没有答案的调研过程。
 */
export function truncateSubAgentOutput(text: string): string {
  const { text: clipped, clipped: didClip, omitted } = headTailClip(text, MAX_SUB_AGENT_OUTPUT_CHARS);
  if (!didClip) return text;
  return `${clipped}\n\n（报告过长，已省略中间 ${omitted} 字符，保留开头与结尾；如需完整内容请让子 Agent 分节输出）`;
}

/**
 * 解析 agent 工具入参里的 tier 字段（宽容）：仅接受 "fast" / "capable"，
 * 其余（缺失、大小写/空白异常、未知值）一律视为 undefined（走自动路由）。
 */
export function parseSubAgentTier(value: unknown): SubAgentTier | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "fast") return "fast";
  if (normalized === "capable") return "capable";
  return undefined;
}

/**
 * 按强弱路由解析子 Agent 实际使用的模型 id（对齐 atomcode SubagentProvider 的 fast/capable 分层）：
 * - 自动路由（tier 未指定）：专家委派（expertId 存在）→ capable 档；通用只读调研 → fast 档；
 * - capable 档：优先用 context.capableModel，未配置则回落本轮主运行模型；
 * - fast 档：优先用 context.fastModel，未配置则回落 capableModel，再回落主运行模型。
 * 任何档位最终都保证返回一个可用模型（主运行模型是兜底层）。
 */
export function resolveSubAgentModel(
  context: Pick<SubAgentRunContext, "model"> & Partial<Pick<SubAgentRunContext, "capableModel" | "fastModel">>,
  spec: SubAgentTaskSpec
): string {
  const tier: SubAgentTier = spec.tier ?? (spec.expertId ? "capable" : "fast");
  if (tier === "capable") {
    return context.capableModel?.trim() || context.model;
  }
  return context.fastModel?.trim() || context.capableModel?.trim() || context.model;
}

/** 子 Agent 运行所需的父运行上下文（由运行时在每轮任务开始时注入）。 */
export type SubAgentRunContext = {
  /** 本轮主运行模型：tier 未单独配置时的最终兜底。 */
  model: string;
  /** 能力强档模型（专家委派 / tier=capable）。留空回落 model。 */
  capableModel?: string;
  /** 轻量档模型（通用只读调研 / tier=fast）。留空回落 capableModel → model。 */
  fastModel?: string;
  /** Shared mutable budget created once for the parent turn. */
  dispatchBudget: SubAgentDispatchBudget;
  /** Durable parent conversation id, when the turn belongs to a saved session. */
  parentSessionId?: string;
  /** Only the team explicitly selected for this parent turn may be dispatched. */
  selectedExpertTeam?: ExpertTeam | null;
  /** Selected team identity, inherited by durable child runs for audit markers. */
  selectedExpertTeamId?: string;
  selectedExpertTeamName?: string;
  /** Exact active team-run identity, injected only while executing that team round. */
  teamRunId?: string;
  teamMemberId?: string;
  runExpertTeam?: (teamId: string, memberIds: string[], task: string, workflowId?: string) => Promise<{
    outputText: string;
    status: "completed" | "failed";
    /** 专家团结构化报告步骤：UI 渲染为阶段分组卡片 */
    teamReportStep?: ChatStep;
  }>;
  project?: Project | null;
  /** 父运行的完整工具声明集（专家继承；通用调研 Agent 另按只读白名单过滤） */
  tools: ChatToolParam[];
  /** 父运行的工具执行器（子 Agent 复用同一执行器，写类操作仍走 HITL 确认门） */
  executeToolCall: (toolCall: ChatToolCall, signal?: AbortSignal) => Promise<string | ToolCallOutcome>;
  /** 按 id 解析专家 manifest（非专家 kind 返回 null）；由运行时注入以隔离 pluginRegistry */
  resolveExpert?: (id: string) => PluginManifest | null;
  /** Optional durable per-expert session runner, used by explicitly selected teams. */
  runPersistentExpert?: (options: {
    expert: PluginManifest;
    task: string;
    model: string;
    systemPrompt: string;
    tools: ChatToolParam[];
    project?: Project | null;
    signal?: AbortSignal;
    onToolStep?: (step: ChatStep) => void;
  }) => Promise<Pick<ChatExecutionResult, "content" | "usage" | "estimated" | "toolRounds">>;
  /** Starts a durable child session and returns immediately with its stable run id. */
  startBackgroundSubAgent?: (options: {
    runId: string;
    task: string;
    model: string;
    systemPrompt: string;
    tools: ChatToolParam[];
    expertId?: string;
    /** Expert display name for durable records and timeline cards. */
    expertName?: string;
    projectId?: string;
    expertTeamId?: string;
    expertTeamName?: string;
    /** Exact expert-team run bound to this durable member dispatch. */
    teamRunId?: string;
    teamMemberId?: string;
    onToolStep: (step: ChatStep) => void;
    onComplete: (result: { status: "completed" | "failed" | "interrupted"; report?: string; error?: string }) => void;
  }) => Promise<void>;
  manageBackgroundSubAgent?: (options: {
    action: "list" | "status" | "wait" | "message" | "interrupt" | "create-task" | "update-task" | "reassign-task";
    runId?: string;
    taskId?: string;
    taskStatus?: "in_progress" | "completed" | "blocked";
    taskReport?: string;
    title?: string;
    description?: string;
    ownerMemberId?: string;
    reason?: string;
    blockedBy?: string[];
    message?: string;
    timeoutMs?: number;
    /** Wait cancellation; supplied by the interactive parent context when available. */
    signal?: AbortSignal;
  }) => Promise<string>;
  /**
   * 全局放宽开关（设置 → 子 Agent 模型 → 允许模型指派任意专家）。
   * 缺省 false = 只允许委派**当前项目绑定**的专家 —— 专家是项目级工作角色，
   * 与技能/MCP 的「安装 + 开启即可用」口径刻意不同（见 chat/expertDelegation.ts）。
   */
  allowAnyExpertDelegation?: boolean;
  signal?: AbortSignal;
  onToolStep?: (step: ChatStep) => void;
};

function summarizeTask(task: string): string {
  return task.length > 80 ? `${task.slice(0, 77)}...` : task;
}

/** 专家子 Agent 的派发动作标签 */
function expertActionDetail(expert: PluginManifest, task: string): string {
  return `${expert.name} ← ${summarizeTask(task)}`;
}

/**
 * 运行单个子 Agent（不含深度计数——由 runSubAgent 统一预留）：
 * 独立上下文 + 工具集执行委派任务，返回回填给主循环的报告文本与用量。
 * 永不抛异常（除中止信号透传外），失败以错误文本返回。
 */
async function runSingleSubAgent(spec: SubAgentTaskSpec, context: SubAgentRunContext): Promise<SubAgentResult> {
  const { task, expertId } = spec;

  // 专家模式：expertId 指向已安装的专家（用户自建）时，用专家的提示词/工具/技能驱动子 Agent。
  let expert: PluginManifest | null = null;
  if (expertId && context.resolveExpert) {
    const resolved = context.resolveExpert(expertId);
    if (!resolved || resolved.kind !== "expert") {
      return { status: "rejected", outputText: `专家「${expertId}」不存在或不是有效的专家定义，请改用通用只读调研（省略 expertId）。` };
    }
    // 委派准入：默认只放行**当前项目绑定**的专家（手动 @专家 不走这条路径）。
    // 拒绝时把原因说清楚，避免模型换个 id 反复重试。
    if (
      !canDelegateExpert({
        expertId: resolved.id,
        project: context.project,
        allowAnyExpert: context.allowAnyExpertDelegation === true,
      })
    ) {
      return {
        status: "rejected",
        outputText:
          `专家「${expertId}」未绑定到当前项目，无法委派。` +
          "请改用通用只读调研（省略 expertId），或让用户在项目设置里绑定该专家。",
      };
    }
    expert = resolved;
  }

  let tools: ChatToolParam[];
  let systemPrompt: string;
  let skillIds: string[] | undefined;
  if (expert) {
    // 专家只绑定技能；工具/MCP 继承父会话已开放能力，执行器中的权限门保持生效。
    tools = context.tools;
    systemPrompt = [
      expert.templatePrompt?.trim() || `你是「${expert.name}」专家。`,
      expert.instruction?.trim() ? `当前项目指令：\n${expert.instruction.trim()}` : "",
      SUB_AGENT_EXPERT_RULES,
    ].filter(Boolean).join("\n\n");
    skillIds = expert.defaultSkillIds;
  } else {
    tools = filterSubAgentTools(context.tools);
    if (tools.length === 0) {
      return {
        status: "rejected",
        outputText:
          "子 Agent 无可用工具：当前会话未启用任何只读工具（list_files/read_file/search_files/web_search 等），无法委派任务。",
      };
    }
    systemPrompt = SUB_AGENT_RESEARCH_PROMPT;
  }

  const { project, executeToolCall, signal, onToolStep } = context;
  const model = resolveSubAgentModel(context, spec);
  /** 子智能体内部步骤收集到派遣卡片内，父时间线只保留一张专属卡片。 */
  const dispatchId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const subSteps: ChatStep[] = [];
  const dispatchStep: ChatStep = {
    type: "action",
    label: expert ? "委派专家" : "派出子Agent",
    title: expert?.name ?? "Sub Agent",
    icon: "UserCog",
    detail: expert ? expertActionDetail(expert, task) : `${summarizeTask(task)} · ${model}`,
    subSteps,
    status: "running",
    dispatchId,
  };
  // 推送独立快照：避免后续 push 污染历史推送对象（React/持久化批处理需要不可变步骤）。
  onToolStep?.({ ...dispatchStep, subSteps: [] });
  const handleSubAgentToolStep = (step: ChatStep) => {
    subSteps.push(step);
    dispatchStep.subSteps = [...subSteps];
    onToolStep?.({ ...dispatchStep, subSteps: [...subSteps] });
  };

  try {
    const result = expert && context.runPersistentExpert
      ? await context.runPersistentExpert({ expert, task, model, systemPrompt, tools, project, signal, onToolStep: handleSubAgentToolStep })
      : await executeChatTurn({
          model,
          messages: [{ role: "user", content: task } satisfies Message],
          signal,
          systemPrompt,
          project: project ?? null,
          tools,
          executeToolCall: (toolCall) => toolCall.name === "agent"
            ? Promise.resolve("嵌套子 Agent 派遣已拒绝：请在当前任务内完成并汇报。")
            : executeToolCall(toolCall),
          onToolStep: handleSubAgentToolStep,
          // 子 Agent 保持精简：无知识检索、无记忆/摘要抽取、无结构化输出协议
          enableKnowledgeContext: false,
          enableMemoryExtraction: false,
          enableSummaryExtraction: false,
          enableToolProtocol: false,
          // 专家模式按专家绑定过滤技能提示；通用调研子 Agent 不注入任何技能
          enabledSkillIds: skillIds ?? [],
        });

    const report = result.content?.trim() || "";
    if (!report) {
      onToolStep?.({
        type: "action",
        label: "子Agent失败",
        title: expert?.name ?? "Sub Agent",
        icon: "UserCog",
        detail: "未返回有效报告",
        subSteps: [...subSteps],
        status: "interrupted",
        dispatchId,
      });
      return { status: "failed", outputText: "子 Agent 未返回有效报告，请直接自行完成该子任务。" };
    }
    const rounds = typeof result.toolRounds === "number" ? result.toolRounds : 0;
    onToolStep?.({
      type: "action",
      label: "子Agent完成",
      title: expert?.name ?? "Sub Agent",
      icon: "UserCog",
      detail: `${rounds} 轮工具调用，报告 ${truncateSubAgentOutput(report).length} 字符`,
      subSteps: [...subSteps],
      status: "completed",
      dispatchId,
    });
    return {
      status: "completed",
      outputText: `子 Agent 报告（${rounds} 轮工具调用）：\n\n${truncateSubAgentOutput(report)}`,
      // 子 Agent 用量并入主会话统计：token 累加 + estimated 徽标透传
      usage: {
        promptTokens: result.usage.promptTokens,
        completionTokens: result.usage.completionTokens,
        totalTokens: result.usage.totalTokens,
        estimated: Boolean(result.estimated),
      },
      toolRounds: rounds,
    };
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    onToolStep?.({
      type: "action",
      label: "子Agent失败",
      title: expert?.name ?? "Sub Agent",
      icon: "UserCog",
      detail: error instanceof Error ? error.message : String(error),
      subSteps: [...subSteps],
      status: "interrupted",
      dispatchId,
    });
    return {
      status: "failed",
      outputText: `子 Agent 执行失败：${error instanceof Error ? error.message : String(error)}。请直接自行完成该子任务。`,
    };
  }
}

/**
 * 运行一次子 Agent 调度：单任务（{task, expertId?}）串行返回；批量（{tasks: [...]}）
 * 并行派发全部子任务（上限 MAX_SUB_AGENT_BATCH），汇总为分节报告 + 聚合用量回填主循环。
 * 永不抛异常（除中止信号透传外），失败以错误文本返回，保证主工具循环收敛。
 */
export async function runSubAgent(options: {
  args: string;
  context: SubAgentRunContext;
}): Promise<SubAgentResult> {
  const { args, context } = options;
  try {
    const value = JSON.parse(args) as Record<string, unknown>;
    if (value && typeof value === "object" && typeof value.action === "string") {
      const action = value.action;
      const runId = typeof value.runId === "string" ? value.runId.trim() : undefined;
      if (action === "create-task") {
        if (!context.manageBackgroundSubAgent) {
          return { status: "rejected", outputText: "后台子 Agent 控制服务尚未就绪。" };
        }
        const title = typeof value.title === "string" ? value.title.trim() : "";
        const description = typeof value.description === "string" ? value.description.trim() : "";
        const ownerMemberId = typeof value.ownerMemberId === "string" ? value.ownerMemberId.trim() : "";
        const blockedBy = Array.isArray(value.blockedBy)
          ? [...new Set(value.blockedBy.filter((entry): entry is string => typeof entry === "string").map((entry) => entry.trim()).filter(Boolean))]
          : [];
        if (!runId || !title || !description || !ownerMemberId) {
          return { status: "rejected", outputText: "create-task 需要 runId、title、description 和 ownerMemberId。" };
        }
        try {
          return { status: "completed", outputText: await context.manageBackgroundSubAgent({
            action: "create-task",
            runId,
            title,
            description,
            ownerMemberId,
            ...(blockedBy.length ? { blockedBy } : {}),
            ...(context.signal ? { signal: context.signal } : {}),
          }) };
        } catch (error) {
          return { status: "failed", outputText: `追加团队任务失败：${error instanceof Error ? error.message : String(error)}` };
        }
      }
      if (action === "update-task") {
        if (!context.manageBackgroundSubAgent) {
          return { status: "rejected", outputText: "后台子 Agent 控制服务尚未就绪。" };
        }
        const taskId = typeof value.taskId === "string" ? value.taskId.trim() : "";
        const claimedBy = typeof value.ownerMemberId === "string" ? value.ownerMemberId.trim() : "";
        const report = typeof value.taskReport === "string" ? value.taskReport.trim() : "";
        const taskStatus = value.taskStatus === "in_progress" || value.taskStatus === "completed" || value.taskStatus === "blocked"
          ? value.taskStatus
          : undefined;
        if (!runId || !taskId || !taskStatus || !claimedBy || (taskStatus !== "in_progress" && !report)) {
          return { status: "rejected", outputText: "update-task 需要 runId、taskId、taskStatus 和 ownerMemberId；结束时还需 taskReport。" };
        }
        try {
          return { status: "completed", outputText: await context.manageBackgroundSubAgent({
            action: "update-task",
            runId,
            taskId,
            taskStatus,
            ownerMemberId: claimedBy,
            taskReport: report,
            ...(context.signal ? { signal: context.signal } : {}),
          }) };
        } catch (error) {
          return { status: "failed", outputText: `更新团队任务失败：${error instanceof Error ? error.message : String(error)}` };
        }
      }
      if (action === "reassign-task") {
        if (!context.manageBackgroundSubAgent) {
          return { status: "rejected", outputText: "后台子 Agent 控制服务尚未就绪。" };
        }
        const taskId = typeof value.taskId === "string" ? value.taskId.trim() : "";
        const ownerMemberId = typeof value.ownerMemberId === "string" ? value.ownerMemberId.trim() : "";
        const reason = typeof value.reason === "string" ? value.reason.trim() : "";
        if (!runId || !taskId || !ownerMemberId) {
          return { status: "rejected", outputText: "reassign-task 需要 runId、taskId 和新负责人 ownerMemberId。" };
        }
        try {
          return { status: "completed", outputText: await context.manageBackgroundSubAgent({
            action: "reassign-task",
            runId,
            taskId,
            ownerMemberId,
            ...(reason ? { reason } : {}),
            ...(context.signal ? { signal: context.signal } : {}),
          }) };
        } catch (error) {
          return { status: "failed", outputText: `重派团队任务失败：${error instanceof Error ? error.message : String(error)}` };
        }
      }
      if (!["list", "status", "wait", "message", "interrupt"].includes(action)) {
        return { status: "rejected", outputText: "后台任务操作仅支持 list、status、wait、message、interrupt、create-task、update-task、reassign-task。" };
      }
      if (!context.manageBackgroundSubAgent) {
        return { status: "rejected", outputText: "后台子 Agent 控制服务尚未就绪。" };
      }
      const message = typeof value.message === "string" ? value.message.trim() : undefined;
      if (action !== "list" && !runId) {
        return { status: "rejected", outputText: `${action} 操作需要 runId。` };
      }
      if (action === "message" && !message) {
        return { status: "rejected", outputText: "message 操作需要非空 message。" };
      }
      const timeoutMs = typeof value.timeoutMs === "number"
        && Number.isFinite(value.timeoutMs)
        && value.timeoutMs > 0
        ? Math.min(Math.floor(value.timeoutMs), 120_000)
        : undefined;
      return { status: "completed", outputText: await context.manageBackgroundSubAgent({
        action: action as "list" | "status" | "wait" | "message" | "interrupt",
        ...(runId ? { runId } : {}),
        ...(message ? { message } : {}),
        ...(timeoutMs ? { timeoutMs } : {}),
        ...(context.signal ? { signal: context.signal } : {}),
      }) };
    }
  } catch {
    // Existing free-form task arguments remain valid.
  }
  const parsed = parseSubAgentArgs(args);
  if ("error" in parsed) {
    return { status: "rejected", outputText: parsed.error };
  }

  if ("teamId" in parsed) {
    const team = context.selectedExpertTeam;
    if (!team || team.id !== parsed.teamId) {
      return { status: "rejected", outputText: "专家团派遣被拒绝：只能调用本轮用户已选择的专家团。" };
    }
    const validMemberIds = new Set(team.members.map((member) => member.id));
    const selectedMemberIds = parsed.workflowId
      ? [...new Set(team.workflows?.find((workflow) => workflow.id === parsed.workflowId)?.phases.flatMap((phase) => phase.assignments.map((assignment) => assignment.memberId)) ?? [])]
      : parsed.memberIds;
    if (parsed.workflowId && !team.workflows?.some((workflow) => workflow.id === parsed.workflowId)) {
      return { status: "rejected", outputText: `专家团派遣被拒绝：协作场景 ${parsed.workflowId} 不存在。` };
    }
    const invalidMember = selectedMemberIds.find((memberId) => !validMemberIds.has(memberId));
    if (invalidMember) {
      return { status: "rejected", outputText: `专家团派遣被拒绝：成员 ${invalidMember} 不属于当前团队。` };
    }
    const selectedMembers = selectedMemberIds.map((memberId) => team.members.find((member) => member.id === memberId)!);
    if (!parsed.background && !context.runExpertTeam) {
      return { status: "rejected", outputText: "专家团运行器尚未就绪，本次未派遣成员。" };
    }
    const available = context.dispatchBudget.max - context.dispatchBudget.used;
    const dispatchCount = parsed.workflowId ? getTeamWorkflowDispatchCount(team, parsed.workflowId) : selectedMemberIds.length;
    if (parsed.background && !parsed.workflowId && !context.startBackgroundSubAgent) {
      return { status: "rejected", outputText: "后台专家团服务尚未就绪，本次未派遣。" };
    }
    if (parsed.background && parsed.workflowId) {
      return { status: "rejected", outputText: "协作场景的阶段依赖仍需同步执行；请使用同步派遣，或改用 memberIds 直接并行派遣。" };
    }
    if (dispatchCount > available) {
      return { status: "rejected", outputText: `派遣预算不足：本轮还可派遣 ${Math.max(0, available)} 个 Agent/团队成员，本次协作场景需要 ${dispatchCount} 次派遣。` };
    }
    context.dispatchBudget.used += dispatchCount;
    if (parsed.background && !parsed.workflowId) {
      const startBackgroundSubAgent = context.startBackgroundSubAgent!;
      const teamContext: SubAgentRunContext = {
        ...context,
        allowAnyExpertDelegation: true,
        project: context.project
          ? { ...context.project, boundExpertIds: [...new Set([...(context.project.boundExpertIds ?? []), ...selectedMembers.map((member) => member.expertId)])] }
          : context.project,
      };
      const queued: string[] = [];
      const teamRunStartedAt = Date.now();
      const teamRunId = `team-run-${teamRunStartedAt.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const teamRun: ExpertTeamRun = {
        id: teamRunId,
        teamId: team.id,
        sessionId: context.parentSessionId ?? team.id,
        status: "running",
        events: [],
        createdAt: teamRunStartedAt,
        updatedAt: teamRunStartedAt,
      };
      let teamRunStarted = false;
      const finishBackgroundTeamRun = (status: ExpertTeamRun["status"]) => {
        if (!teamRunStarted) return;
        try {
          expertTeamRegistry.finishRun(teamRunId, status);
        } catch {
          // A concurrent stop/recovery may already have ended the run.
        }
      };
      const settledMemberIds = new Set<string>();
      const pendingMemberCount = selectedMembers.length;
      const latestMemberTask = (_memberId: string, fallback: ExpertTeamTask): ExpertTeamTask | null => {
        const current = teamRunStarted
          ? projectTeamTasks(expertTeamRegistry.listRuns(team.id).find((run) => run.id === teamRunId)?.events ?? [])
              .find((task) => task.id === fallback.id)
          : null;
        return current ?? null;
      };
      const settleMemberTask = (memberId: string, fallback: ExpertTeamTask, completed: boolean, detail: string) => {
        if (!teamRunStarted) return;
        const current = latestMemberTask(memberId, fallback);
        if (!current || current.status === "completed" || current.status === "blocked") return;
        try {
          expertTeamRegistry.appendEvent(teamRunId, {
            type: "task_updated",
            expectedRevision: current.revision,
            task: {
              ...current,
              status: completed ? "completed" : "blocked",
              revision: current.revision + 1,
              updatedAt: Date.now(),
            },
          });
          expertTeamRegistry.appendEvent(teamRunId, {
            type: "message_sent",
            message: {
              id: `${teamRunId}-${memberId}-report-${Date.now()}`,
              fromMemberId: memberId,
              toMemberId: "lead",
              content: detail,
              createdAt: Date.now(),
            },
          });
        } catch {
          // Preserve the member outcome even if the UI ledger races recovery.
        }
      };
      try {
        expertTeamRegistry.startRun(teamRun);
        teamRunStarted = true;
        expertTeamRegistry.setRunStatus(teamRunId, "running");
      } catch {
        // Keep durable dispatches usable when the UI-side ledger is stale.
      }
      for (const member of selectedMembers) {
        const expert = teamContext.resolveExpert ? teamContext.resolveExpert(member.expertId) : null;
        if (!expert || expert.kind !== "expert") {
          context.dispatchBudget.used -= dispatchCount;
          return { status: "rejected", outputText: `专家「${member.expertId}」不存在或未启用，后台团队未派遣。` };
        }
        const runId = crypto.randomUUID();
        const activeTeamRuns = teamRunStarted
          ? expertTeamRegistry.listRuns(team.id).filter((run) => run.status === "running" || run.status === "provisioning")
          : [];
        const dynamicTasks = activeTeamRuns.flatMap((run) =>
          projectTeamTasks(run.events)
            .filter((task) => task.ownerMemberId === member.id && (task.status === "pending" || task.status === "in_progress"))
            .map((task) => ({ task, runId: run.id })),
        ).slice(0, 5);
        const dynamicTaskContext = dynamicTasks.length > 0 ? [
          "### 后台任务板待办",
          ...dynamicTasks.map(({ task, runId: taskRunId }) => [
            `#### ${task.title}`,
            `runId：${taskRunId}`,
            `任务 ID：${task.id}`,
            `状态：${task.status}；负责人 ${task.ownerMemberId}（${member.name}）。`,
            task.description,
            task.blockedBy.length > 0 ? `依赖任务：${task.blockedBy.join("、")}` : "",
          ].filter(Boolean).join("\n")),
          "完成分配的动态任务时，先用 agent 工具的 update-task 更新状态：runId 和 taskId 使用对应任务板条目，ownerMemberId 填自己的成员 ID。先改为 in_progress；完成或受阻后再更新为 completed 或 blocked，并附简短结果报告。",
        ].join("\n\n") : "";
        const memberTask = [
          `团队成员：${member.name}`,
          `本轮分工：${member.role}`,
          `团队共同目标：${parsed.task}`,
          dynamicTaskContext,
          "请独立完成自己的分工，返回结论、依据和需要其他成员协助的事项。",
        ].filter(Boolean).join("\n\n");
        const backgroundTask: ExpertTeamTask = {
          id: `${teamRunId}-${member.id}-1`,
          title: member.name,
          description: memberTask,
          ownerMemberId: member.id,
          blockedBy: [],
          status: "pending",
          revision: 1,
          claimedBy: member.id,
          updatedAt: teamRunStartedAt,
        };
        try {
          if (teamRunStarted) expertTeamRegistry.appendEvent(teamRunId, { type: "task_created", task: backgroundTask });
        } catch {
          // The member can still run even if a ledger update races recovery.
        }
        const model = resolveSubAgentModel(teamContext, { task: memberTask, expertId: expert.id, tier: "capable" });
        const subSteps: ChatStep[] = [];
        const publish = (status: "running" | "completed" | "interrupted", detail: string) => {
          context.onToolStep?.({
            type: "action",
            label: status === "completed" ? "后台专家团成员完成" : status === "interrupted" ? "后台专家团成员失败" : "后台专家团成员运行中",
            title: expert.name,
            icon: "UserCog",
            detail,
          ...(context.selectedExpertTeamId ? { expertTeamId: context.selectedExpertTeamId } : {}),
          ...(context.selectedExpertTeamName ? { expertTeamName: context.selectedExpertTeamName } : {}),
          ...(context.teamRunId ? { teamRunId: context.teamRunId } : {}),
            dispatchId: runId,
            backgroundRunId: runId,
            status,
            subSteps: [...subSteps],
          });
        };
        publish("running", `${summarizeTask(memberTask)} · ${model} · 正在启动`);
        try {
          await startBackgroundSubAgent({
            runId,
            task: memberTask,
            systemPrompt: [
              expert.templatePrompt?.trim() || `你是「${expert.name}」专家。`,
              expert.instruction?.trim() ? `当前项目指令：\n${expert.instruction.trim()}` : "",
              SUB_AGENT_EXPERT_RULES,
            ].filter(Boolean).join("\n\n"),
            tools: teamContext.tools,
            expertId: expert.id,
            expertName: expert.name,
            teamMemberId: member.id,
            model,
            ...(context.selectedExpertTeamId ? { expertTeamId: context.selectedExpertTeamId } : {}),
            ...(context.selectedExpertTeamName ? { expertTeamName: context.selectedExpertTeamName } : {}),
            ...(teamRunStarted ? { teamRunId } : {}),
            ...(context.project?.id ? { projectId: context.project.id } : {}),
            onToolStep: (step) => {
              subSteps.push(step);
              publish("running", `${summarizeTask(memberTask)} · ${model}`);
            },
            onComplete: (result) => {
              if (settledMemberIds.has(runId)) return;
              settledMemberIds.add(runId);
              publish(
                result.status === "completed" ? "completed" : "interrupted",
                result.status === "completed"
                  ? `${summarizeTask(memberTask)} · ${result.report?.length ?? 0} 字符 · 已完成`
                  : `${summarizeTask(memberTask)} · ${result.error ?? "任务未完成"}`,
              );
              try {
                settleMemberTask(
                  member.id,
                  backgroundTask,
                  result.status === "completed",
                  result.status === "completed"
                    ? (result.report ?? "").trim() || "成员已完成，但没有返回报告内容。"
                    : `成员未完成：${result.error ?? "任务未完成"}`,
                );
              } catch {
                // Preserve the member outcome even if the UI ledger races recovery.
              }
              if (settledMemberIds.size === pendingMemberCount) {
                finishBackgroundTeamRun(result.status === "completed" ? "completed" : "failed");
              }
            },
          });
          queued.push(runId);
        } catch (error) {
          publish("interrupted", error instanceof Error ? error.message : String(error));
          if (settledMemberIds.has(runId)) continue;
          settledMemberIds.add(runId);
          try {
            if (teamRunStarted) settleMemberTask(member.id, backgroundTask, false, `成员启动失败：${error instanceof Error ? error.message : String(error)}`);
          } catch {
            // Preserve dispatch outcome handling if a ledger update races recovery.
          }
          if (settledMemberIds.size === pendingMemberCount) {
            finishBackgroundTeamRun("failed");
          }
        }
      }
      if (queued.length === 0) {
        context.dispatchBudget.used -= dispatchCount;
        finishBackgroundTeamRun("failed");
        return { status: "failed", outputText: "后台专家团派遣启动失败，请使用同步模式或稍后重试。" };
      }
      return {
        status: "completed",
        outputText: `已派遣 ${queued.length} 个后台专家团成员，任务仍会独立运行。runId：${queued.join("、")}。稍后可查看会话中的后台任务状态。`,
      };
    }
    try {
      const result = parsed.workflowId
        ? await context.runExpertTeam!(parsed.teamId, selectedMemberIds, parsed.task, parsed.workflowId)
        : await context.runExpertTeam!(parsed.teamId, selectedMemberIds, parsed.task);
      context.onToolStep?.(result.teamReportStep ?? {
        type: "action",
        label: "专家团协作",
        title: team.name,
        icon: "Users",
        status: result.status === "completed" ? "completed" : "interrupted",
      });
      return { ...result, uiStep: result.teamReportStep };
    } catch (error) {
      return { status: "failed", outputText: `专家团运行失败：${error instanceof Error ? error.message : String(error)}。本轮结果不完整，请检查团队运行记录。` };
    }
  }

  const specs = parsed.tasks;
  const backgroundRequest = (() => {
    try {
      const value = JSON.parse(args) as Record<string, unknown>;
      return value && typeof value === "object" && value.background === true;
    } catch {
      return false;
    }
  })();
  const available = context.dispatchBudget.max - context.dispatchBudget.used;
  if (specs.length > available) {
    return { status: "rejected", outputText: `派遣预算不足：本轮还可派遣 ${Math.max(0, available)} 个 Agent/团队成员，本次需要 ${specs.length} 个。请基于已有结果继续，或明确告知用户预算已用尽。` };
  }
  context.dispatchBudget.used += specs.length;

  if (backgroundRequest) {
    if (!context.startBackgroundSubAgent) {
      context.dispatchBudget.used -= specs.length;
      return { status: "rejected", outputText: "后台子 Agent 服务尚未就绪，本次未派遣。" };
    }
    const queued: string[] = [];
    for (const spec of specs) {
      let expert: PluginManifest | null = null;
      if (spec.expertId) {
        const resolved = context.resolveExpert?.(spec.expertId) ?? null;
        if (!resolved || resolved.kind !== "expert") {
          context.dispatchBudget.used -= specs.length;
          return { status: "rejected", outputText: `专家「${spec.expertId}」不存在或不是有效的专家定义，后台未派遣。` };
        }
        if (!canDelegateExpert({
          expertId: resolved.id,
          project: context.project,
          allowAnyExpert: context.allowAnyExpertDelegation === true,
        })) {
          context.dispatchBudget.used -= specs.length;
          return { status: "rejected", outputText: `专家「${resolved.name}」未绑定到当前项目，无法后台派遣。请改用通用只读子 Agent，或在项目设置里绑定该专家。` };
        }
        expert = resolved;
      }
      const taskTools = expert ? context.tools : filterSubAgentTools(context.tools);
      if (taskTools.length === 0) {
        context.dispatchBudget.used -= specs.length;
        return { status: "rejected", outputText: expert
          ? `后台专家「${expert.name}」没有可用的父会话工具，本次未派遣。`
          : "后台子 Agent 无可用只读工具，本次未派遣。" };
      }
      const runId = crypto.randomUUID();
      const model = resolveSubAgentModel(context, spec);
      const subSteps: ChatStep[] = [];
      const publish = (status: "running" | "completed" | "interrupted", detail: string) => {
        context.onToolStep?.({
          type: "action",
          label: status === "completed" ? "后台子 Agent 完成" : status === "interrupted" ? "后台子 Agent 失败" : "后台子 Agent 运行中",
          title: "Sub Agent",
          ...(expert ? { title: expert.name } : {}),
          icon: "UserCog",
          detail,
          ...(expert ? { backgroundExpertName: expert.name } : {}),
          ...(context.selectedExpertTeamId ? { expertTeamId: context.selectedExpertTeamId } : {}),
          ...(context.selectedExpertTeamName ? { expertTeamName: context.selectedExpertTeamName } : {}),
          dispatchId: runId,
          backgroundRunId: runId,
          status,
          subSteps: [...subSteps],
        });
      };
      publish("running", `${summarizeTask(spec.task)} · ${model} · 正在启动`);
      try {
        await context.startBackgroundSubAgent({
          runId,
          task: spec.task,
          ...(expert ? {
            systemPrompt: [
              expert.templatePrompt?.trim() || `你是「${expert.name}」专家。`,
              expert.instruction?.trim() ? `当前项目指令：\n${expert.instruction.trim()}` : "",
              SUB_AGENT_EXPERT_RULES,
            ].filter(Boolean).join("\n\n"),
          } : { systemPrompt: SUB_AGENT_RESEARCH_PROMPT }),
          tools: taskTools,
          ...(expert ? { expertId: expert.id, expertName: expert.name } : {}),
          model,
          ...(context.selectedExpertTeamId ? { expertTeamId: context.selectedExpertTeamId } : {}),
          ...(context.selectedExpertTeamName ? { expertTeamName: context.selectedExpertTeamName } : {}),
          ...(context.project?.id ? { projectId: context.project.id } : {}),
          onToolStep: (step) => {
            subSteps.push(step);
            publish("running", `${summarizeTask(spec.task)} · ${model}`);
          },
          onComplete: (result) => {
            publish(
              result.status === "completed" ? "completed" : "interrupted",
              result.status === "completed"
                ? `${summarizeTask(spec.task)} · ${result.report?.length ?? 0} 字符 · 已完成`
                : `${summarizeTask(spec.task)} · ${result.error ?? "任务未完成"}`,
            );
          },
        });
        queued.push(runId);
      } catch (error) {
        publish("interrupted", error instanceof Error ? error.message : String(error));
      }
    }
    if (queued.length === 0) {
      context.dispatchBudget.used -= specs.length;
      return { status: "failed", outputText: "后台子 Agent 启动失败，请直接完成任务或稍后重试。" };
    }
    return {
      status: "completed",
      outputText: `已派遣 ${queued.length} 个后台子 Agent，任务仍会独立运行。runId：${queued.join("、")}。稍后可查看会话中的后台任务状态。`,
    };
  }

  // 深度计数按批量整体预留：嵌套的 agent 调用（内层 runSubAgent）会被拒绝
  activeSubAgentRuns += specs.length;
  try {
    if (specs.length === 1) {
      return await runSingleSubAgent(specs[0], context);
    }

    // 并行派发：Promise.all 同时跑全部子任务，单个失败不影响其余
    const results = await Promise.all(specs.map((spec) => runSingleSubAgent(spec, context)));

    let promptTokens = 0;
    let completionTokens = 0;
    let totalTokens = 0;
    let estimated = false;
    let toolRounds = 0;
    const sections = results.map((result, index) => {
      if (result.usage) {
        promptTokens += result.usage.promptTokens;
        completionTokens += result.usage.completionTokens;
        totalTokens += result.usage.totalTokens;
        if (result.usage.estimated) estimated = true;
      }
      if (typeof result.toolRounds === "number") {
        toolRounds += result.toolRounds;
      }
      const status = result.status === "completed" ? "成功" : result.status === "rejected" ? "已拒绝" : "失败";
      return `## 子任务 ${index + 1}：${summarizeTask(specs[index].task)}（${status}）\n\n${result.outputText}`;
    });

    const failedCount = results.filter((result) => result.status !== "completed").length;
    context.onToolStep?.({
      type: "action",
      label: failedCount === 0 ? "子Agent完成" : "子Agent部分失败",
      title: "Sub Agent",
      icon: "UserCog",
      detail: `${specs.length - failedCount}/${specs.length} 个并行子任务成功（共 ${toolRounds} 轮工具调用）`,
    });

    return {
      status: results.every((result) => result.status === "completed") ? "completed" : "failed",
      outputText: sections.join("\n\n---\n\n"),
      usage: { promptTokens, completionTokens, totalTokens, estimated },
      toolRounds,
    };
  } finally {
    activeSubAgentRuns -= specs.length;
  }
}

/** Run one explicit team round while retaining a separate result per expert member. */
export async function runExpertTeamMembers(options: {
  tasks: Array<SubAgentTaskSpec & { memberId: string; memberName: string; role: string }>;
  context: SubAgentRunContext;
}): Promise<Array<{ memberId: string; memberName: string; expertId: string; outputText: string; status: "completed" | "failed" }>> {
  const { tasks, context } = options;
  if (tasks.length === 0 || tasks.length > MAX_SUB_AGENT_BATCH) {
    throw new Error(`专家团成员数量必须在 1 到 ${MAX_SUB_AGENT_BATCH} 之间`);
  }
  if (tasks.some((task) => !task.expertId)) {
    throw new Error("专家团成员必须绑定有效专家档案");
  }

  activeSubAgentRuns += tasks.length;
  try {
    const results = await Promise.all(tasks.map(async (task) => {
      const result = await runSingleSubAgent({
        task: [
          `团队成员：${task.memberName}`,
          `本轮分工：${task.role}`,
          `团队共同目标：${task.task}`,
          "请先独立完成自己的分工，给 Lead 返回结论、依据和需要其他成员协助的事项。",
        ].join("\n\n"),
        expertId: task.expertId,
        tier: task.tier,
      }, context);
      return {
        memberId: task.memberId,
        memberName: task.memberName,
        expertId: task.expertId!,
        outputText: result.outputText,
        status: result.status === "completed" ? "completed" as const : "failed" as const,
      };
    }));
    return results;
  } finally {
    activeSubAgentRuns -= tasks.length;
  }
}
