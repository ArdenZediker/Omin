import { emit, emitTo } from "@tauri-apps/api/event";
import { DEFAULT_MODEL_TOOL_IDS, getToolManifestById } from "../config/manifests/tools";
import type { ChatToolParam, Message } from "../adapters/types";
import type { Project } from "../chat/types";
import { buildShellEnvHint } from "../chat/shellEnv";
import { resolveDelegatableExperts } from "../chat/expertDelegation";
import { BASIC_SETTINGS_STORAGE_KEY, DEFAULT_BASIC_SETTINGS } from "../app/constants";
import { loadBasicSettings } from "../app/settings";
import { pluginRegistry } from "../plugins/registry";
import { isModelInvocable } from "../plugins/invocation";
import type { PetThoughtState } from "../app/types";

export type SessionLite = {
  id: string;
  projectId?: string;
  title: string;
  messages: Message[];
  /** 会话固化的工作目录（effective workspace）；空字符串表示未绑定，落盘时由 Rust 补全兜底目录。 */
  workspacePath?: string;
  /** 会话创建时间（ms）。设了「固定归档目录」时产出按它分日期桶；缺省则退化为当前时刻。 */
  createdAt?: number;
  expertBinding?: {
    id: string;
    name: string;
    templatePrompt?: string;
    instruction?: string;
    defaultSkillIds?: string[];
  };
};

/** 专家名册上限：避免专家装太多时把 agent 工具描述撑爆（超出部分提示用户去扩展中心看）。 */
const EXPERT_ROSTER_LIMIT = 12;

/**
 * Agent Host is the default chat runtime. Keep an explicit opt-out for
 * diagnostics and emergency rollback instead of requiring every normal user
 * and packaged build to opt in.
 */
export function resolveAgentHostTurnsEnabled(value: string | undefined): boolean {
  return value !== "0";
}

/** 读取全局「允许模型指派任意专家」开关；读取失败按默认（关闭 = 只允许项目绑定）处理。 */
function resolveAllowAnyExpertDelegation(): boolean {
  try {
    return loadBasicSettings(BASIC_SETTINGS_STORAGE_KEY, DEFAULT_BASIC_SETTINGS).allowAnyExpertDelegation === true;
  } catch {
    return false;
  }
}

/**
 * agent 工具的动态专家名册（仿 bash 的 buildShellEnvHint 动态描述模式）：
 * 列出可委派的专家（id + 名称 + 一句话描述），主模型据此决定是否带 expertId 派发。
 *
 * 口径**刻意区别于技能/MCP**：技能与 MCP「安装 + 开启」即对模型直接可用，而专家代表
 * 「本项目可指派的工作角色」，默认只暴露**当前项目绑定**的那批（`boundExpertIds`）；
 * 未绑定 ⇒ 名册为空 ⇒ 模型无从委派。设置里打开「允许模型指派任意专家」后放宽为全部已启用专家。
 * 用户在输入框手动 `@专家` 不受此约束（见 `chat/expertDelegation.ts`）。
 */
export function buildExpertAgentHint(project: Project | null): string {
  const allExperts = pluginRegistry
    .listExperts()
    .filter((manifest) => manifest.templatePrompt?.trim());
  const allowAnyExpert = resolveAllowAnyExpertDelegation();
  const experts = resolveDelegatableExperts(allExperts, project, allowAnyExpert);
  if (experts.length === 0) {
    const reason = allowAnyExpert
      ? " (No enabled expert is installed.)"
      : " (Experts are project-scoped: only experts bound in the project settings can be delegated.)";
    return "\nEXPERTS: none available right now — delegate generic read-only research (omit expertId)." + reason;
  }
  const lines = experts.slice(0, EXPERT_ROSTER_LIMIT).map((m) => {
    const desc = (m.description ?? "").trim();
    const skills = (m.defaultSkillIds ?? []).length;
    return `- ${m.id}: ${m.name}${desc ? ` — ${desc}` : ""}${skills ? `（绑定 ${skills} 个技能）` : ""}`;
  });
  const more = experts.length > EXPERT_ROSTER_LIMIT ? `\n（另有 ${experts.length - EXPERT_ROSTER_LIMIT} 位专家未列出）` : "";
  return [
    "\nAVAILABLE EXPERTS (pass expertId to delegate to one; the expert's own prompt/tools/skills apply):",
    ...lines,
    more,
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Single source of truth for the model-visible tool assembly.
 *
 * The system-prompt tool list and function-calling schemas are two projections
 * of this one result, so a tool can never be described to the model while its
 * executable schema is absent (or vice versa).
 */
export function resolveChatToolAssembly(project: Project | null) {
  const sourceToolIds = new Set<string>([
    ...DEFAULT_MODEL_TOOL_IDS,
    ...(project?.allowedToolIds ?? []),
  ]);
  const toolNames: string[] = [];
  const toolDescriptions: Record<string, string> = {};
  const tools: ChatToolParam[] = [];
  for (const toolId of new Set(sourceToolIds)) {
    const manifest = getToolManifestById(toolId);
    if (!manifest?.title || !isModelInvocable(manifest.invocation)) continue;
    toolNames.push(manifest.title);
    // 仿 deepseek「插件自带指令」：优先使用 manifest 的声明式提示贡献。
    // /bash 额外追加当前 Shell 环境的动态提示（方案B：用户自定义 Shell 时引导模型用对应语法）。
    // /agent 额外追加专家名册（主模型据此选择委派对象）。
    const base = manifest.promptContribution ?? manifest.description;
    let contribution = base;
    if (toolId === "bash") contribution += buildShellEnvHint();
    if (toolId === "agent") contribution += buildExpertAgentHint(project);
    if (contribution) {
      toolDescriptions[manifest.title] = contribution;
    }
    tools.push({
      name: manifest.id,
      description: contribution || manifest.description,
      parameters: manifest.parameters ?? { type: "object", properties: {} },
    });
  }
  return { toolNames, toolDescriptions, tools };
}

// 默认模型工具对齐 WorkDSH；项目 allowedToolIds 只作为额外扩展集。
export function resolveEnabledToolNames(project: Project | null) {
  const { toolNames, toolDescriptions } = resolveChatToolAssembly(project);
  return { toolNames, toolDescriptions };
}

/**
 * function calling 用的工具声明：把模型可调用的工具转为工具定义。
 *
 * 模型默认工具对齐 WorkDSH；项目额外启用的工具与默认集取并集。
 * 有副作用的写操作（git 提交/PR、改档案、装插件等）仍受运行时确认门（HITL）保护，
 * 不会因工具可见就自动执行。
 * 参数 schema 以 config/manifests/tools.ts 的 manifest.parameters 为数据源。
 */
export function buildChatTools(project: Project | null): ChatToolParam[] {
  return resolveChatToolAssembly(project).tools;
}

/**
 * 把模型发起的工具调用 arguments（JSON 字符串）宽容解析为本地命令的 args 文本。
 *
 * 解析规则（按序）：
 * 1. 纯字符串直接返回；
 * 2. {manifest:{...}} → 返回 manifest 的 JSON（/save_expert_draft 自行解析）；
 * 3. 多字段或含对象/数组等复杂值 → 保留原始 JSON（多参数工具 execute 自行解析）；
 * 4. 单字段 → 该字段的值就是实参本身，直接返回（非字符串值则保留原始 JSON）。
 *
 * ⚠️ 单字段**绝不能**拼成 `key=value`：bash 的 `{command:"ls -la ..."}` 会变成
 * `command=ls -la ...`，shell 把 `command=ls` 读成变量赋值、`-la` 成了命令名，
 * 表现为「命令首个词被吞掉」——报 `-la: command not found`（退出码 127）；
 * `cd "/path" && find ...` 被截成 `"/path" && find ...` → `Is a directory`（126）。
 */
export function extractToolCallArgs(raw: string): string {
  if (!raw || raw === "{}") return "";
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "string") return parsed;
    if (parsed && typeof parsed === "object") {
      const record = parsed as Record<string, unknown>;
      // 专家草稿：模型传 { manifest: {...} } 时保留完整 JSON，供 /save_expert_draft 自行解析。
      if (record.manifest && typeof record.manifest === "object") {
        return JSON.stringify(record.manifest);
      }
      const hasComplexValue = Object.values(record).some(
        (v) => v !== null && typeof v === "object",
      );
      // 多参数工具（web_fetch / export_* / git_* / install_skill 等）：
      // 保留原始 JSON，execute 侧按 manifest.parameters 自行解析。
      if (Object.keys(record).length > 1 || hasComplexValue) {
        return raw.trim();
      }
      // 单字段记录：唯一的值就是实参（bash 的 command、web_fetch 的 url、search 的 query 等）。
      const only = Object.values(record)[0];
      return typeof only === "string" ? only : raw.trim();
    }
    return String(parsed);
  } catch {
    return raw;
  }
}

/**
 * `extractToolCallArgs` 的详细版：除变换后的实参文本外，额外回传**未经变换**的原始对象。
 *
 * 参数校验必须走原始对象——因为 `args` 是被有意变换过的：单字段会被拆成裸值
 * （字段名丢失）、`{manifest:{...}}` 会被拆包，拿变换后的文本比对 schema 必然误判。
 * 两条链路各取所需：执行用 `args`（保持既有行为），校验用 `rawObject`（准确）。
 *
 * `rawObject` 为 null 表示「原始入参不是 JSON 对象」——模型直接给了一个字符串，
 * 或用户手敲斜杠命令（args 为空）。这类形态没有字段名可比对，校验层一律放行。
 */
export function extractToolCallArgsDetailed(raw: string): {
  args: string;
  rawObject: Record<string, unknown> | null;
} {
  let rawObject: Record<string, unknown> | null = null;
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        rawObject = parsed as Record<string, unknown>;
      }
    } catch {
      rawObject = null;
    }
  }
  return { args: extractToolCallArgs(raw), rawObject };
}

/** 工具调用名（如 search_files）还原为本地 slash 命令（/search_files）。 */
export function toolCallNameToCommand(name: string): string {
  return name.startsWith("/") ? name : `/${name}`;
}

/** 执行结果统一转成回填给模型的文本。 */
export function formatToolCallResult(
  result: { ok: boolean; error?: string; outputText?: string; data?: unknown; artifact?: import("../chat/artifacts").ArtifactSpec } | void
): string {
  if (!result) return "工具执行完成（无输出）";
  if (result.ok === false) return result.error || "工具执行失败";
  if (result.outputText) return result.outputText;
  if (result.data !== undefined) {
    try {
      return typeof result.data === "string" ? result.data : JSON.stringify(result.data, null, 2);
    } catch {
      return String(result.data);
    }
  }
  return "工具执行完成（无输出）";
}

export const PET_THOUGHT_QUEUE_LIMIT = 12;
export const PET_THOUGHT_DISMISS_DELAY_MS = 900;

export type PetThoughtSyncRequestPayload = {
  requesterLabel?: string;
  requestId?: string;
};

export type PetThoughtSyncResponsePayload = {
  requestId?: string;
  queue: PetThoughtState[];
  currentThought: PetThoughtState | null;
};

export function createPreviewThrottler(intervalMs: number, update: () => void) {
  let lastUpdateAt = 0;
  return (force = false) => {
    const now = performance.now();
    if (!force && now - lastUpdateAt < intervalMs) {
      return;
    }
    lastUpdateAt = now;
    update();
  };
}

/**
 * 流式正文过滤器：实时剥离模型可能输出的 <omni_memory> / <omni_summary> 结构化标签块。
 * 这些标签是系统提示要求模型追加的内部结构，不应展示给用户。
 * 实现策略：检测到 `<omni_` 起始即停止向可见文本追加（标签通常位于回复末尾），
 * 保证即使标签跨多个 chunk 到达，也不会把标签内容闪现在界面上。
 */
export function createStructuredOutputFilter() {
  let visibleText = "";
  let pendingText = "";
  let hasEnteredStructuredBlock = false;
  return {
    append(chunk: string): string {
      if (hasEnteredStructuredBlock) {
        return visibleText;
      }
      const combined = pendingText + chunk;
      const structuredStart = combined.search(/<omni_(memory|summary)>/i);
      if (structuredStart >= 0) {
        visibleText = `${visibleText}${combined.slice(0, structuredStart)}`.trimEnd();
        pendingText = "";
        hasEnteredStructuredBlock = true;
      } else {
        const candidates = ["<omni_memory>", "<omni_summary>"];
        const lowerCombined = combined.toLowerCase();
        const heldLength = Math.max(0, ...candidates.flatMap((candidate) => {
          const maxLength = Math.min(candidate.length - 1, combined.length);
          for (let length = maxLength; length > 0; length -= 1) {
            if (lowerCombined.endsWith(candidate.slice(0, length))) return [length];
          }
          return [0];
        }));
        visibleText += combined.slice(0, combined.length - heldLength);
        pendingText = combined.slice(combined.length - heldLength);
      }
      return visibleText;
    },
    getVisibleText(): string {
      return visibleText;
    },
  };
}

/** Remove internal structured blocks from a complete model response, including malformed blocks. */
export function stripStructuredOutputBlocks(text: string): string {
  const structuredStart = text.search(/<omni_(?:memory|summary)\b[^>]*(?:>|$)/i);
  return structuredStart < 0 ? text : text.slice(0, structuredStart).trimEnd();
}

/**
 * A run with durable tool steps or artifacts is not empty even when the model
 * returned no prose. Keep the tool output visible instead of reporting an empty
 * model response, and never clear artifacts that were already persisted.
 */
export function resolveRunReply(
  taskResult: {
    finalResult?: {
      content?: string;
      reasoning?: string;
      steps?: Array<{ type: string }>;
      toolCallResults?: unknown[];
    };
    toolOutput?: string;
  },
  streamedReply: string,
): { reply: string; hasStructuredOutput: boolean } {
  const finalResult = taskResult.finalResult;
  const reply = [finalResult?.content, streamedReply, taskResult.toolOutput]
    .map((value) => stripStructuredOutputBlocks(value ?? "").trim())
    .find(Boolean) ?? "";
  const hasStructuredOutput = Boolean(
    finalResult?.steps?.some((step) => step.type !== "model_retry") || finalResult?.toolCallResults?.length,
  );
  if (!reply && !hasStructuredOutput) {
    const reasoning = finalResult?.reasoning?.trim();
    return {
      reply: reasoning
        ? `模型已完成思考，但未生成最终答复。可展开上方「深度思考」查看完整思考过程。\n\n---\n\n${reasoning}`
        : "",
      hasStructuredOutput,
    };
  }
  return { reply, hasStructuredOutput };
}

/**
 * Projects a terminal background sub-agent state for an interrupt response.
 *
 * An interrupt can race a normal settlement. If the durable record already has
 * a final report/error, keep that truth instead of overwriting it with a
 * generic "interrupt requested" projection.
 */
export function resolveBackgroundInterruptOutcome(
  record: {
    status: "queued" | "running" | "completed" | "failed" | "interrupted" | "outcome_unknown";
    report?: string;
    error?: string;
  },
): { settled: boolean; status: string; report?: string; error?: string } {
  const terminal = new Set(["completed", "failed", "interrupted", "outcome_unknown"]);
  return {
    settled: terminal.has(record.status),
    status: record.status,
    ...(record.report ? { report: record.report } : {}),
    ...(record.error ? { error: record.error } : {}),
  };
}

/**
 * Maps a Host run projection onto the persisted background record's status.
 * Queued/running observations never rewrite a potentially active run to a
 * terminal value; the caller leaves those states for its next sweep.
 */
export function backgroundRunRecordStatus(
  status: "queued" | "running" | "completed" | "failed" | "interrupted" | "outcome_unknown",
): "queued" | "running" | "completed" | "failed" | "interrupted" | "outcome_unknown" {
  return status === "queued" ? "queued" : status === "running" ? "running" : status;
}

/**
 * Shared projection for a settled background sub-agent card.
 *
 * Action cards only support running/completed/interrupted; failed and
 * outcome_unknown states both surface as interrupted but keep distinct labels.
 */
export function backgroundSubAgentCardProjection(record: {
  runId: string;
  status: string;
  task: string;
  report?: string;
  error?: string;
  expertTeamId?: string;
  expertTeamName?: string;
}): {
  label: string;
  title: string;
  detail: string;
  status: "running" | "completed" | "interrupted";
  expertTeamId?: string;
  expertTeamName?: string;
  dispatchId: string;
  backgroundRunId: string;
} {
  const label = record.status === "queued" || record.status === "running"
    ? "后台子 Agent 运行中"
    : record.status === "completed"
      ? "后台子 Agent 完成"
      : record.status === "failed"
        ? "后台子 Agent 失败"
        : record.status === "outcome_unknown"
          ? "后台子 Agent 需要核对"
          : "后台子 Agent 已中断";
  return {
    label,
    title: "Sub Agent",
    detail: record.report
      ? `${record.task.slice(0, 64)} · ${record.report.length} 字符`
      : `${record.task.slice(0, 80)} · ${record.error ?? record.status}`,
    status: record.status === "queued" || record.status === "running"
      ? "running"
      : record.status === "completed"
        ? "completed"
        : "interrupted",
    ...(record.expertTeamId ? { expertTeamId: record.expertTeamId } : {}),
    ...(record.expertTeamName ? { expertTeamName: record.expertTeamName } : {}),
    dispatchId: record.runId,
    backgroundRunId: record.runId,
  };
}

export function canUseTauriEvents() {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function safelyEmitPetThoughtEvent(event: string, payload: unknown) {
  if (!canUseTauriEvents()) {
    return;
  }

  try {
    void emit(event, payload).catch(() => undefined);
  } catch {
    // Pet bubble sync must never interrupt the model response stream.
  }
}

export function safelyEmitPetThoughtEventTo(windowLabel: string, event: string, payload: unknown) {
  if (!canUseTauriEvents()) {
    return;
  }

  try {
    void emitTo(windowLabel, event, payload).catch(() => undefined);
  } catch {
    // A missing/closing auxiliary window should not affect chat execution.
  }
}
