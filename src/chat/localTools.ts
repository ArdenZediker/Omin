import { Channel, invoke } from "@tauri-apps/api/core";
import type { Message } from "../adapters/types";
import {
  ALWAYS_ALLOWED_LOCAL_TOOL_IDS,
  getToolManifestById,
} from "../config/manifests/tools";
import type { PluginManifest } from "../plugins/types";
import type { ExpertTeam } from "../plugins/expertTeams";
import { expertTeamRegistry, MAX_EXPERT_TEAM_WORKFLOW_DISPATCHES, validateTeam } from "../plugins/expertTeams";
import { expertDraftRegistry } from "../plugins/expertDrafts";
import { compileExpertTemplatePrompt, getExpertCapabilityLabel, legacyExpertProfile } from "../plugins/expertProfiles";
import { pluginRegistry, parseSkillMarkdown } from "../plugins/registry";
import { isModelInvocable } from "../plugins/invocation";
import type { Project, PersonaConfig } from "./types";
import { ToolRegistry, type ToolExecutionResult } from "./toolRegistry";
import { validateToolArgs } from "./toolArgsValidation";
import type { FileDiff } from "./fileDiff";
import {
  TODO_FALLBACK_SESSION_KEY,
  parseTodos,
  renderTodoList,
  setSessionTodos,
} from "./todoWrite";
import { DEFAULT_MAX_DEPTH, buildOutline, renderOutline } from "./codeOutline";
import { requestConfirmation as requestToolConfirmation, type ConfirmationScope, type ConfirmationRequest } from "./confirmationGate";
import { getPermissionMode } from "./permissionMode";
import { checkToolDispatch, ToolNotDispatchedError, ToolOutcomeUnknownError } from "../agent-core/tools";
import { scanBashWriteSemantics, findNoGoZoneTarget } from "./bashWriteScan";
import { assembleSkillCatalog, renderSkillContent } from "./skillCatalog";
import { skillContentFingerprint } from "./skillEvidence";
import { resolveSessionOutputDir } from "../app/outputStorage";
import { loadBasicSettings } from "../app/settings";
import { SHELL_JOBS_CHANGED_EVENT } from "./artifacts";
import type { SandboxMode } from "../app/types";
import { parseCron } from "./scheduledTaskCron";
import {
  BASIC_SETTINGS_STORAGE_KEY,
  DEFAULT_BASIC_SETTINGS,
} from "../app/constants";

const SANDBOX_MODE_RANK: Record<SandboxMode, number> = {
  "read-only": 0,
  "workspace-write": 1,
  "danger-full-access": 2,
};

function parseSandboxMode(value: unknown): SandboxMode | null {
  return value === "read-only" ||
    value === "workspace-write" ||
    value === "danger-full-access"
    ? value
    : null;
}

function getStandingSandboxMode(scopeKey?: string | null): SandboxMode {
  if (scopeKey) return getPermissionMode(scopeKey);
  try {
    const settings = loadBasicSettings(
      BASIC_SETTINGS_STORAGE_KEY,
      DEFAULT_BASIC_SETTINGS,
    );
    return (
      parseSandboxMode(settings.defaultPermissionMode) ??
      parseSandboxMode(settings.sandboxMode) ??
      (settings.sandboxEnabled === true
        ? "workspace-write"
        : "danger-full-access")
    );
  } catch {
    return DEFAULT_BASIC_SETTINGS.sandboxMode;
  }
}

function readOnlyWriteError(action: string): string {
  return `当前文件权限为 read-only，已拒绝${action}。请先在设置中切换为 workspace-write 或 danger-full-access。`;
}

function sandboxDeniedToolError(action: string, mode: SandboxMode): string {
  return (
    `[sandbox: file access denied under ${mode} mode]\n` +
    `已拒绝${action}。若该操作确实需要更宽访问，请保持操作内容完全不变，重试一次并传入 ` +
    "`sandbox_permissions`（能放行的最窄更宽模式）和一句话 `justification`；用户批准只对本次调用生效。"
  );
}

type SandboxResolution =
  | { ok: true; mode: SandboxMode; escalated: boolean }
  | { ok: false; error: string };

type ShellJobStartResult = {
  jobId: string;
  status: string;
};

type ShellJobOutputResult = {
  jobId: string;
  status: string;
  output: string;
  offset: number;
  truncatedPrefix: boolean;
};

type ShellJobStopResult = {
  jobId: string;
  stopped: boolean;
  status: string;
};

type ShellJobSummary = {
  jobId: string;
  status: string;
  command: string;
  exitCode: number | null;
  startedAtMs: number;
  finishedAtMs: number | null;
};

/**
 * Resolve a per-call sandbox policy using WorkDSH's escalation contract:
 * arguments travel together, targets must be strictly wider, and a wider mode
 * requires an explicit one-call approval. The effective mode is then passed to
 * every backend so the policy boundary cannot be bypassed by a generic
 * out-of-workspace confirmation.
 */
async function resolveSandboxForTool(options: {
  confirmationScope?: ConfirmationScope;
  json: Record<string, unknown> | null;
  standingMode: SandboxMode;
  action: string;
  details?: Array<{ label: string; value: string }>;
}): Promise<SandboxResolution> {
  const { json, standingMode, action, details = [] } = options;
  const requestedRaw = strArg(
    json,
    "sandbox_permissions",
    "sandboxPermissions",
  );
  const justification = strArg(json, "justification")?.trim();

  if (!requestedRaw) {
    if (justification) {
      return {
        ok: false,
        error: "justification 只能与 sandbox_permissions 一起使用",
      };
    }
    return { ok: true, mode: standingMode, escalated: false };
  }

  const requestedMode = parseSandboxMode(requestedRaw);
  if (!requestedMode) {
    return {
      ok: false,
      error:
        "sandbox_permissions 只能是 workspace-write 或 danger-full-access",
    };
  }
  if (!justification) {
    return {
      ok: false,
      error:
        "sandbox_permissions 必须与 justification 一起使用，用一句话说明为什么本次操作需要更宽访问",
    };
  }
  if (SANDBOX_MODE_RANK[requestedMode] < SANDBOX_MODE_RANK[standingMode]) {
    return {
      ok: false,
      error: `sandbox_permissions 只能升权，不能从 ${standingMode} 降到 ${requestedMode}`,
    };
  }
  if (requestedMode === standingMode) {
    return { ok: true, mode: standingMode, escalated: false };
  }

  const approved = await requestToolConfirmation({
    source: "sandbox_escalation",
    forcePrompt: true,
    requiresApproval: true,
    title: "允许提升文件权限？",
    summary: `模型请求将本次操作从 ${standingMode} 提升到 ${requestedMode}。`,
    riskLevel:
      requestedMode === "danger-full-access" ? "destructive" : "write",
    details: [
      { label: "操作", value: action },
      { label: "当前模式", value: standingMode },
      { label: "申请模式", value: requestedMode },
      { label: "申请理由", value: justification },
      ...details,
    ],
    targets: details.map((detail) => detail.value).filter(Boolean).slice(0, 5),
    warning:
      "升权只对本次调用有效。批准后仍会检查危险命令黑名单、工作区边界和受保护目录。",
    confirmLabel: "允许本次提升",
  }, options.confirmationScope);
  if (!approved) {
    return { ok: false, error: "已拒绝本次文件权限提升" };
  }
  return { ok: true, mode: requestedMode, escalated: true };
}

export type LocalToolSession = {
  id: string;
  title: string;
  messages: Message[];
  projectId?: string;
  /** 会话创建时间（ms）。导出/附件归档按它分日期桶；缺省时退化为当前时刻。 */
  createdAt?: number;
};

export type LocalToolRuntime = {
  activeProject: Project | null;
  /** Model used by this turn; scheduled tasks freeze it for later runs. */
  currentModelId?: string;
  /**
   * 当前任务的专家技能边界。`undefined` = 不额外收窄；空数组 = 不允许技能。
   * 必须随运行上下文传入，不能从 UI 当前选择反查，否则后台任务会串范围。
   */
  allowedSkillIds?: readonly string[];
  activeChatId: string | null;
  confirmationScope?: ConfirmationScope;
  getChatSessionById: (sessionId: string) => LocalToolSession | null;
  searchChatSessions: (query: string) => LocalToolSession[];
  /** 会话的 effective workspace（会话固化 → 项目 → 默认工作空间 → 兜底目录）。 */
  getWorkspacePathForSession: (sessionId: string | null) => string;
  /**
   * 定时任务保存回调。工具层不持有 React 状态，由聊天运行时把任务状态更新
   * 接回 useChatSessions，避免复制一份落库状态造成 UI 与持久化不一致。
   */
  onScheduledTaskUpsert?: (task: import("./types").ScheduledTaskRecord) => void;
};

export const ALWAYS_ALLOWED_LOCAL_TOOL_ID_SET = new Set(
  ALWAYS_ALLOWED_LOCAL_TOOL_IDS,
);

function requireTool(id: string) {
  const manifest = getToolManifestById(id);
  if (!manifest?.command) {
    throw new Error(`缺少工具定义：${id}`);
  }
  return manifest as typeof manifest & { command: string };
}

function getMessageRoleLabel(role: Message["role"]) {
  if (role === "user") return "用户";
  if (role === "project") return "项目";
  return "系统";
}

function normalizeWorkspaceIdentity(workspacePath: string): string {
  const pathWithForwardSlashes = workspacePath.trim().replace(/\\/g, "/");
  const isUncPath = pathWithForwardSlashes.startsWith("//");
  const normalized = `${isUncPath ? "//" : ""}${pathWithForwardSlashes
    .slice(isUncPath ? 2 : 0)
    .replace(/\/+/g, "/")}`;
  const withoutTrailingSlash = normalized.replace(/\/$/, "");
  return /^[a-z]:\//i.test(withoutTrailingSlash) || withoutTrailingSlash.startsWith("//")
    ? withoutTrailingSlash.toLocaleLowerCase()
    : withoutTrailingSlash;
}

function isSessionInCurrentWorkspace(
  runtime: LocalToolRuntime,
  activeSessionId: string | null | undefined,
  targetSessionId: string,
): boolean {
  const currentWorkspace = normalizeWorkspaceIdentity(
    runtime.getWorkspacePathForSession(activeSessionId ?? runtime.activeChatId),
  );
  if (!currentWorkspace) return true;
  return currentWorkspace === normalizeWorkspaceIdentity(runtime.getWorkspacePathForSession(targetSessionId));
}

/**
 * 只读命令快通道（对齐 Codex is_known_safe_command）：明确只读的命令跳过 HITL 确认门直接执行。
 * 仅当命令是「单一、不含可疑 shell 元字符、可执行在只读白名单」时才判定为安全；
 * 任何复合命令（管道/重定向/后台/子shell/命令替换）或非白名单可执行都保守回落到确认门。
 * 注意：powershell/cmd/sh/bash 等外壳包装器、python/node/npm/pip 等可执码的运行时、
 * 以及 tee/sed(-i)/find(-delete) 等带写入变体的命令一律不在此列，需人工确认。
 */
const SAFE_READONLY_COMMANDS = new Set<string>([
  "ls",
  "dir",
  "cat",
  "type",
  "echo",
  "pwd",
  "cd",
  "wc",
  "head",
  "tail",
  "grep",
  "rg",
  "sort",
  "uniq",
  "cut",
  "tr",
  "nl",
  "which",
  "where",
  "file",
  "stat",
  "readlink",
  "realpath",
  "date",
  "whoami",
  "uname",
  "hostname",
  "id",
  "git",
  "tree",
  "less",
  "more",
  "basename",
  "dirname",
  "xxd",
  "od",
  "strings",
  "diff",
]);
const READONLY_GIT_SUBCOMMANDS = new Set<string>([
  "status",
  "log",
  "diff",
  "branch",
  "show",
  "remote",
  "tag",
  "stash",
  "ls-files",
  "ls-remote",
  "rev-parse",
  "rev-list",
  "blame",
  "shortlog",
  "reflog",
  "cat-file",
  "grep",
]);

/** 判定路径是否落在项目工作区之外（决定 write_file/edit_file 是否触发确认门；
 *  相对路径由 Rust 端拼接工作区解析，视为域内；未绑定工作区时绝对路径一律需确认）。 */
export function isOutsideWorkspace(
  path: string,
  workspacePath: string,
): boolean {
  const trimmed = path.trim();
  const isAbsolute =
    /^[A-Za-z]:[\\/]/.test(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\\\");
  if (!isAbsolute) return false;
  if (!workspacePath) return true;
  const norm = (p: string) =>
    p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const t = norm(trimmed);
  const w = norm(workspacePath);
  return t !== w && !t.startsWith(`${w}/`);
}
export function isKnownSafeCommand(command: string): boolean {
  const cmd = command.trim();
  if (!cmd) return false;
  // 含 shell 元字符（复合/管道/重定向/后台/子shell/命令替换）→ 保守回落确认门
  if (/[;&|<>()`$]/.test(cmd)) return false;
  const tokens = cmd.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  // 取可执行名：去掉前导 ./ 与路径，再去掉扩展名，小写化
  let exe = tokens[0].replace(/^[./\\]+/, "");
  exe =
    exe.includes("/") || exe.includes("\\") ? exe.split(/[\\/]/).pop()! : exe;
  exe = exe.replace(/\.(exe|cmd|bat|ps1|sh|bash)$/i, "").toLowerCase();

  if (exe === "git") {
    const sub = (tokens[1] || "").toLowerCase().replace(/^-+/, "");
    if (sub === "config") {
      // git config 仅 --get/--list 等只读查询放行，--global/--system 写值需确认
      return tokens
        .slice(2)
        .some((t) =>
          /^(--get|--get-all|--get-regexp|--list|-l|-h|--help)$/.test(t),
        );
    }
    return READONLY_GIT_SUBCOMMANDS.has(sub);
  }
  return SAFE_READONLY_COMMANDS.has(exe);
}

/** 「命令未找到」类报错模式：cmd（中/英）与 POSIX shell 两种形态，捕获缺失的命令名。 */
const NOT_FOUND_PATTERNS: RegExp[] = [
  /'([^']+)'\s*(?:不是内部或外部命令|is not recognized as an internal or external command)/i,
  /(?:^|\n)[^\n]*?(?:bash|sh|zsh)\s*:\s*([\w.\-/]+)\s*:\s*command not found/i,
];

/** 从命令输出里识别「命令未找到」并提取缺失的命令名（方案C：报错引导自修正）。 */
export function missingCommandFrom(output: string): string | null {
  for (const re of NOT_FOUND_PATTERNS) {
    const m = output.match(re);
    if (m?.[1]) return m[1];
  }
  return null;
}

/** 命令未找到时给模型的改用引导（单段文本同时覆盖 cmd 与 POSIX 两种环境）。 */
function buildMissingCommandHint(missing: string): string {
  return (
    `\n（提示：未找到命令「${missing}」。` +
    "请改用当前环境的等价命令——Windows cmd 用 dir/findstr/type，" +
    "或跨平台 CLI（rg/node/python/bun）；若确属 POSIX 工具，请确认已安装（如 Git Bash/WSL）并加入 PATH。）"
  );
}

/**
 * 宽容解析 /install_expert 的参数为专家 manifest。
 * 支持：裸 JSON、```json 代码围栏包裹、字符串二次编码、{ manifest: {...} } 包装。
 */
export function parseExpertManifestFromArgs(raw: string): PluginManifest {
  let text = (raw ?? "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  const firstBrace = text.indexOf("{");
  const lastBrace = text.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    text = text.slice(firstBrace, lastBrace + 1);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("无法解析专家定义：请传入完整的专家 manifest JSON（对象）");
  }
  if (typeof parsed === "string") {
    parsed = JSON.parse(parsed);
  }
  if (parsed && typeof parsed === "object") {
    const record = parsed as Record<string, unknown>;
    if (record.manifest && typeof record.manifest === "object") {
      return record.manifest as PluginManifest;
    }
    return parsed as PluginManifest;
  }
  throw new Error("专家定义必须是 JSON 对象");
}

/** 校验并补全专家 manifest 的必填字段与默认值。 */
export function normalizeExpertManifest(input: PluginManifest): PluginManifest {
  if (!input || typeof input !== "object") {
    throw new Error("专家定义格式错误：应为 JSON 对象");
  }
  if (input.kind && input.kind !== "expert") {
    throw new Error(
      `install_expert 只接受 kind 为 expert 的专家定义，收到「${input.kind}」`,
    );
  }
  const id = String(input.id ?? "").trim();
  const name = String(input.name ?? "").trim();
  const description = String(input.description ?? "").trim();
  const templatePrompt = String(input.templatePrompt ?? "").trim();
  if (!id)
    throw new Error("缺少必填字段 id（kebab-case 唯一标识，如 dev-expert）");
  if (!/^[a-z][a-z0-9-]*$/.test(id)) {
    throw new Error(
      `id「${id}」不是合法 kebab-case：只能小写字母开头，包含小写字母、数字、连字符`,
    );
  }
  if (pluginRegistry.isBuiltin(id)) {
    throw new Error(`id「${id}」与内置插件冲突，请换一个 id`);
  }
  if (!name) throw new Error("缺少必填字段 name（专家展示名）");
  if (!description) throw new Error("缺少必填字段 description（一句话描述）");
  if (!templatePrompt && !input.expertProfile)
    throw new Error(
      "缺少必填字段 expertProfile 或 templatePrompt（专家定义必须可直接执行）",
    );
  const expertProfile = input.expertProfile ?? legacyExpertProfile({ templatePrompt });
  return {
    ...input,
    id,
    name,
    description,
    // ExpertProfile 是唯一事实来源，避免模型同时传入互相矛盾的两份定义。
    templatePrompt: compileExpertTemplatePrompt(name, expertProfile),
    expertProfile,
    kind: "expert",
    version: String(input.version ?? "1.0.0"),
    author: input.author ?? "Omni",
    category: input.category ?? "AI Agent",
    tags: Array.isArray(input.tags)
      ? input.tags.filter((tag): tag is string => typeof tag === "string")
      : [],
  };
}

export function parseExpertTeamFromArgs(raw: string): ExpertTeam {
  const parsed = parseToolJsonArgs(raw);
  if (!parsed) throw new Error("无法解析专家团定义：请传入完整的 team JSON 对象");
  const value = parsed.team && typeof parsed.team === "object" && !Array.isArray(parsed.team)
    ? parsed.team as Record<string, unknown>
    : parsed;
  const id = typeof value.id === "string" ? value.id.trim() : "";
  const name = typeof value.name === "string" ? value.name.trim() : "";
  const description = typeof value.description === "string" ? value.description.trim() : "";
  if (!/^[a-z][a-z0-9-]*$/.test(id)) throw new Error("专家团 id 必须是稳定的 kebab-case 标识");
  if (!name) throw new Error("专家团缺少名称");
  if (!Array.isArray(value.members)) throw new Error("专家团必须包含 members 数组");
  const members = value.members.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`第 ${index + 1} 位成员定义无效`);
    const member = item as Record<string, unknown>;
    const expertId = typeof member.expertId === "string" ? member.expertId.trim() : "";
    const role = typeof member.role === "string" ? member.role.trim() : "";
    const expert = pluginRegistry.listExperts().find((entry) => entry.id === expertId);
    if (!expert) throw new Error(`成员引用的专家「${expertId || "(empty)"}」不存在或未启用`);
    return {
      id: typeof member.id === "string" ? member.id.trim() : `member-${index + 1}`,
      expertId,
      name: expert.name,
      role,
    };
  });
  const workflows = Array.isArray(value.workflows) ? value.workflows.map((item, workflowIndex) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`第 ${workflowIndex + 1} 个协作场景定义无效`);
    const workflow = item as Record<string, unknown>;
    const phases = Array.isArray(workflow.phases) ? workflow.phases.map((phaseItem, phaseIndex) => {
      if (!phaseItem || typeof phaseItem !== "object" || Array.isArray(phaseItem)) throw new Error("协作阶段定义无效");
      const phase = phaseItem as Record<string, unknown>;
      const assignments = Array.isArray(phase.assignments) ? phase.assignments.map((assignmentItem) => {
        if (!assignmentItem || typeof assignmentItem !== "object" || Array.isArray(assignmentItem)) throw new Error("成员分工定义无效");
        const assignment = assignmentItem as Record<string, unknown>;
        return {
          memberId: typeof assignment.memberId === "string" ? assignment.memberId.trim() : "",
          instruction: typeof assignment.instruction === "string" ? assignment.instruction.trim() : "",
        };
      }) : [];
      return {
        id: typeof phase.id === "string" ? phase.id.trim() : `phase-${phaseIndex + 1}`,
        name: typeof phase.name === "string" ? phase.name.trim() : "",
        description: typeof phase.description === "string" ? phase.description.trim() : "",
        dependsOn: Array.isArray(phase.dependsOn) ? phase.dependsOn.filter((entry): entry is string => typeof entry === "string").map((entry) => entry.trim()).filter(Boolean) : [],
        assignments,
      };
    }) : [];
    return {
      id: typeof workflow.id === "string" ? workflow.id.trim() : `workflow-${workflowIndex + 1}`,
      name: typeof workflow.name === "string" ? workflow.name.trim() : "",
      description: typeof workflow.description === "string" ? workflow.description.trim() : "",
      triggers: Array.isArray(workflow.triggers) ? workflow.triggers.filter((entry): entry is string => typeof entry === "string").map((entry) => entry.trim()).filter(Boolean) : [],
      phases,
    };
  }) : [];
  const existing = expertTeamRegistry.get(id);
  const team: ExpertTeam = {
    id,
    name,
    description,
    leadInstruction: typeof value.leadInstruction === "string" ? value.leadInstruction.trim() : "",
    members,
    workflows,
    createdAt: existing?.createdAt ?? Date.now(),
    updatedAt: Date.now(),
  };
  validateTeam(team, { allowLegacySingleMember: false });
  const workflowDispatches = workflows.map((workflow) => workflow.phases.reduce((count, phase) => count + phase.assignments.length, 0));
  if (workflowDispatches.some((count) => count > MAX_EXPERT_TEAM_WORKFLOW_DISPATCHES)) throw new Error(`单个协作场景最多安排 ${MAX_EXPERT_TEAM_WORKFLOW_DISPATCHES} 次成员派遣，以符合 Omni 每轮共享预算`);
  return team;
}

/** 工具调用参数宽容解析为 JSON 对象（仅当整段 args 是 JSON 对象时成功）。 */
function parseToolJsonArgs(raw: string): Record<string, unknown> | null {
  const text = raw.trim();
  if (!text.startsWith("{")) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function strArg(
  record: Record<string, unknown> | null,
  ...keys: string[]
): string | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function numArg(
  record: Record<string, unknown> | null,
  ...keys: string[]
): number | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (
      typeof value === "string" &&
      value.trim() &&
      Number.isFinite(Number(value))
    ) {
      return Number(value);
    }
  }
  return undefined;
}

function boolArg(
  record: Record<string, unknown> | null,
  key: string,
): boolean | undefined {
  const value = record?.[key];
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  return undefined;
}

/** 把列表/搜索的裸字符串参数转成 glob：含通配符则原样，否则当作「包含」子串（*x*）。 */
function toGlobArg(raw: string | undefined): string | undefined {
  const text = raw?.trim();
  if (!text) return undefined;
  const hasGlobMeta =
    text.includes("*") || text.includes("?") || text.includes("[");
  return hasGlobMeta ? text : `*${text}*`;
}

/** Tauri read_workspace_file 返回值（与 src-tauri/src/workspace_files.rs::ReadFileResult 对齐）。 */
interface ReadFileResult {
  content: string;
  total_chars: number;
  returned_chars: number;
  offset_chars: number;
  truncated: boolean;
  /** 窗口首/末行号（1-based），与 /search_files 的 line_number 同一坐标系。 */
  start_line?: number;
  end_line?: number;
}

/** 把 [file-meta ...] 块定长渲染出来，便于模型识别 + 视觉扫读。 */
function formatFileMetaLine(result: ReadFileResult): string {
  const lines =
    typeof result.start_line === "number" && typeof result.end_line === "number"
      ? ` lines=${result.start_line}-${result.end_line}`
      : "";
  return `[file-meta total=${result.total_chars} offset=${result.offset_chars} returned=${result.returned_chars}${lines} truncated=${result.truncated}]`;
}

/**
 * 截断提示语（对齐 harness 的 <response clipped><NOTE> 风格）：
 * 输出没给全时必须显式告诉模型「缺了多少 + 下一步怎么拿到缺的部分」，
 * 避免模型对着残缺输出作答或盲目原样重试。
 */
function buildClippedNote(detail: string, action: string): string {
  return `[clipped-note] ${detail}。下一步：${action}`;
}

/** 给读文件内容加「行号 | 内容」前缀（cat -n 风格），与 /search_files 的行号对齐。 */
function numberLines(content: string, startLine?: number): string {
  if (typeof startLine !== "number" || !content) return content;
  const lines = content.split("\n");
  const width = String(startLine + lines.length - 1).length;
  return lines
    .map(
      (line, index) =>
        `${String(startLine + index).padStart(width, " ")} | ${line.replace(/\r$/, "")}`,
    )
    .join("\n");
}

export function createLocalToolRegistry(runtime: LocalToolRuntime) {
  const sessionWorkspace = () => runtime.getWorkspacePathForSession(runtime.activeChatId) || null;
  const requestConfirmation = async (request: ConfirmationRequest) => {
    checkToolDispatch(runtime.confirmationScope?.signal);
    const approved = await requestToolConfirmation(request, runtime.confirmationScope);
    checkToolDispatch(runtime.confirmationScope?.signal);
    return approved;
  };
  const registry = new ToolRegistry();

  const searchSessionsTool = requireTool("search_sessions");
  const readSessionTool = requireTool("read_session");
  const listFilesTool = requireTool("list_files");
  const readFileTool = requireTool("read_file");
  const searchFilesTool = requireTool("search_files");
  const readPersonaTool = requireTool("read_persona");
  const updatePersonaTool = requireTool("update_persona");
  const saveScheduledTaskTool = requireTool("save_scheduled_task");
  const installExpertTool = requireTool("install_expert");
  const installExpertTeamTool = requireTool("install_expert_team");
  const saveExpertDraftTool = requireTool("save_expert_draft");
  const saveExpertTeamDraftTool = requireTool("save_expert_team_draft");
  const listExpertDraftsTool = requireTool("list_expert_drafts");
  const listExpertSkillsTool = requireTool("list_expert_skills");

  const listExpertSkillOptions = (expertId: string) => {
    const draft = expertDraftRegistry.getExpert(expertId);
    const callableIds = new Set(
      assembleSkillCatalog({ project: runtime.activeProject }).modelEntries.map((skill) => skill.id),
    );
    return pluginRegistry.list({ kind: "skill" }).map((skill) => ({
      id: skill.id,
      name: skill.name,
      description: skill.description,
      selectable: callableIds.has(skill.id),
      state: !pluginRegistry.isEnabled(skill.id)
        ? "disabled"
        : !isModelInvocable(skill.invocation)
          ? "not-model-invocable"
          : callableIds.has(skill.id)
            ? "enabled"
            : "project-disabled",
      selected: draft?.manifest.defaultSkillIds?.includes(skill.id) ?? false,
    }));
  };

  const validateExpertSkillBindings = (manifest: PluginManifest): void => {
    const requested = manifest.defaultSkillIds ?? [];
    if (!Array.isArray(requested) || requested.some((id) => typeof id !== "string")) {
      throw new Error("defaultSkillIds 必须是技能 ID 数组");
    }
    const available = new Map(listExpertSkillOptions(manifest.id).map((skill) => [skill.id, skill]));
    const unavailable = [...new Set(requested)].filter((id) => !available.get(id)?.selectable);
    if (unavailable.length > 0) {
      throw new Error(`专家绑定了当前不可调用的技能：${unavailable.join("、")}。请先启用技能并确保当前项目允许使用，再重新保存。`);
    }
  };

  registry.register({
    id: listExpertSkillsTool.id,
    command: listExpertSkillsTool.command,
    title: listExpertSkillsTool.title,
    execute: async (resolvedCommand) => {
      const args = parseToolJsonArgs(resolvedCommand.args);
      const expertId = strArg(args, "expertId", "expert_id") ?? (args ? "" : resolvedCommand.args.trim());
      if (!expertId) return { ok: false, error: "用法：/list_expert_skills {expertId}" };
      const draft = expertDraftRegistry.getExpert(expertId);
      if (!draft) return { ok: false, error: `未找到专家草稿「${expertId}」，请先调用 /save_expert_draft 或 /list_expert_drafts。` };
      const skills = listExpertSkillOptions(expertId);
      return {
        ok: true,
        outputText: [
          `专家「${draft.manifest.name}」的技能目录（${skills.filter((skill) => skill.selectable).length} 项可配备）：`,
          ...skills.map((skill) => `- ${skill.id} | ${skill.name} | ${skill.selectable ? "可配备" : "当前不可调用"} | ${skill.description}`),
          "仅把与专家职责直接相关且标记为「可配备」的技能 ID 写入 defaultSkillIds；无匹配项时保存空数组。",
        ].join("\n"),
        data: { expertId, skills },
      };
    },
  });

  registry.register({
    id: saveScheduledTaskTool.id,
    command: saveScheduledTaskTool.command,
    title: saveScheduledTaskTool.title,
    execute: async (resolvedCommand) => {
      const args = parseToolJsonArgs(resolvedCommand.args);
      const editingTaskId = strArg(args, "id", "taskId") ?? "";
      const title = strArg(args, "title", "name") ?? "";
      const prompt = strArg(args, "prompt", "content") ?? "";
      const cron = strArg(args, "cron", "schedule") ?? "";
      const target = (strArg(args, "target") ?? "notification") as
        | "desktop"
        | "notification"
        | "session";
      const sessionId = strArg(args, "sessionId", "session_id") ?? "";
      const enabled = args?.enabled === undefined ? true : args.enabled === true;
      const expiresAtArg = args?.expiresAt;
      const expiresAt = typeof expiresAtArg === "number" && Number.isFinite(expiresAtArg) && expiresAtArg > 0
        ? expiresAtArg
        : null;
      if (!title || !prompt || !cron) {
        return { ok: false, error: "用法：/save_scheduled_task {title, prompt, cron}；可传 id 编辑已有任务。" };
      }
      try {
        parseCron(cron);
      } catch (cause) {
        return {
          ok: false,
          error: cause instanceof Error ? cause.message : "Cron 表达式无效。",
        };
      }
      if (!["desktop", "notification", "session"].includes(target)) {
        return { ok: false, error: "投递目标只支持 notification、desktop 或 session。" };
      }
      if (target === "session" && sessionId && !runtime.getChatSessionById(sessionId)) {
        return { ok: false, error: `未找到投递会话「${sessionId}」。` };
      }
      if (!runtime.onScheduledTaskUpsert) {
        return { ok: false, error: "当前运行环境不支持保存定时任务。" };
      }
      const approved = await requestConfirmation({
        source: "save_scheduled_task",
        title: editingTaskId ? "更新定时任务？" : "创建定时任务？",
        summary: "模型请求保存一个定时任务，将在到达计划时间时自动执行提醒内容。",
        riskLevel: "write",
        details: [
          { label: "任务", value: title },
          { label: "计划", value: cron },
          { label: "投递", value: target },
        ],
        targets: [title],
        warning: "保存后会按计划持续触发，可在定时任务页暂停或卸载。",
        confirmLabel: editingTaskId ? "确认更新" : "确认创建",
      });
      if (!approved) {
        return { ok: false, error: "已取消：未确认保存定时任务" };
      }
      const now = Date.now();
      const projectId = target === "session" && sessionId
        ? runtime.getChatSessionById(sessionId)?.projectId
        : runtime.activeProject?.id;
      runtime.onScheduledTaskUpsert({
        ...(editingTaskId ? { id: editingTaskId } : { id: crypto.randomUUID() }),
        title,
        prompt,
        ...(runtime.currentModelId ? { modelId: runtime.currentModelId } : {}),
        ...(projectId ? { projectId } : {}),
        cron,
        target,
        ...(target === "session" && sessionId ? { sessionId } : {}),
        enabled,
        expiresAt,
        createdAt: now,
        updatedAt: now,
      });
      return {
        ok: true,
        outputText: `已保存定时任务「${title}」，计划 ${cron}，投递到 ${target}。`,
      };
    },
  });

  registry.register({
    id: searchSessionsTool.id,
    command: searchSessionsTool.command,
    title: searchSessionsTool.title,
    execute: async (resolvedCommand, context) => {
      const json = parseToolJsonArgs(resolvedCommand.args);
      const query = strArg(json, "query") ?? resolvedCommand.args.trim();
      if (!query) return { ok: false, error: "用法：/search_sessions 关键词" };

      const matchedSessions = runtime.searchChatSessions(query).filter((session) =>
        isSessionInCurrentWorkspace(runtime, context.activeChatId, session.id));
      if (matchedSessions.length === 0) {
        return { ok: true, outputText: `当前工作区没有会话包含“${query}”。`, data: [] };
      }

      const sessionHits: Array<{
        sessionId: string;
        title: string;
        messageCount: number;
        matches: Array<{ anchor: string; role: string; excerpt: string }>;
      }> = [];
      for (const session of matchedSessions.slice(0, 8)) {
        const matches: Array<{ anchor: string; role: string; excerpt: string }> = [];
        if (session.title.toLowerCase().includes(query.toLowerCase())) {
          matches.push({
            anchor: `${session.id}:title`,
            role: "标题",
            excerpt: session.title,
          });
        }
        session.messages.forEach((message, messageIndex) => {
          const content = message.content.toLowerCase();
          if (!content.includes(query.toLowerCase())) return;
          const at = message.content.toLowerCase().indexOf(query.toLowerCase());
          const start = Math.max(0, at - 40);
          const before = start > 0 ? "…" : "";
          const excerpt = `${before}${message.content.slice(start, at + query.length + 80).trim()}${message.content.length > at + query.length + 80 ? "…" : ""}`;
          matches.push({
            anchor: `${session.id}:message:${messageIndex}`,
            role: getMessageRoleLabel(message.role),
            excerpt,
          });
        });
        sessionHits.push({
          sessionId: session.id,
          title: session.title,
          messageCount: session.messages.length,
          matches: matches.slice(0, 3),
        });
      }

      const markerFor = (sessionId: string) =>
        context.activeChatId === sessionId ? " [当前]" : "";
      const lines = sessionHits.map((session, index) => {
        const anchors = session.matches.map((match) => match.anchor).join(" ");
        return `${index + 1}. ${session.title}${markerFor(session.sessionId)} | ID=${session.sessionId} | ${session.messageCount} 条消息 | 锚点：${anchors}`;
      });

      return {
        ok: true,
        outputText: [
          `找到 ${matchedSessions.length} 个相关会话：`,
          ...lines,
        ].join("\n"),
        data: sessionHits,
      };
    },
  });

  registry.register({
    id: readSessionTool.id,
    command: readSessionTool.command,
    title: readSessionTool.title,
    execute: async (resolvedCommand, context) => {
      const json = parseToolJsonArgs(resolvedCommand.args);
      const sessionId = strArg(json, "sessionId") ?? resolvedCommand.args.trim();
      if (!sessionId)
        return { ok: false, error: "用法：/read_session 会话 ID" };
      const session = runtime.getChatSessionById(sessionId);
      if (!session) return { ok: false, error: `未找到会话：${sessionId}` };
      if (!isSessionInCurrentWorkspace(runtime, context.activeChatId, sessionId)) {
        return { ok: false, error: "只能读取当前工作区中的历史会话。" };
      }

      const query = strArg(json, "query");
      const normalizedQuery = query?.toLowerCase();
      const readBack = query
        ? session.messages.flatMap((message, messageIndex) => {
            const at = message.content.toLowerCase().indexOf(normalizedQuery ?? "");
            if (at < 0) return [];
            const start = Math.max(0, at - 40);
            const before = start > 0 ? "…" : "";
            const excerpt = `${before}${message.content.slice(start, at + (normalizedQuery?.length ?? 0) + 80).trim()}${message.content.length > at + (normalizedQuery?.length ?? 0) + 80 ? "…" : ""}`;
            return [{
              anchor: `${session.id}:message:${messageIndex}`,
              role: getMessageRoleLabel(message.role),
              excerpt,
            }];
          }).slice(0, 12)
        : session.messages.slice(-8).map((message, index) => ({
            anchor: `${session.id}:message:${Math.max(0, session.messages.length - 8) + index}`,
            role: getMessageRoleLabel(message.role),
            excerpt: message.content.trim() || "[空内容]",
          }));

      const preview = readBack
        .map((entry, index) => {
          const clipped = entry.excerpt.length > 200
            ? `${entry.excerpt.slice(0, 197)}...`
            : entry.excerpt;
          return `${index + 1}. [${entry.anchor}] ${entry.role}：${clipped}`;
        })
        .join("\n");
      if (query && readBack.length === 0) {
        return { ok: true, outputText: `会话 ${session.title} 中没有包含“${query}”的消息。`, data: [] };
      }

      return {
        ok: true,
        outputText: [
          `会话：${session.title}`,
          `ID：${session.id}`,
          `消息数：${session.messages.length}`,
          ...(query ? [`读取关键词：${query}`] : []),
          "",
          preview,
        ].join("\n"),
        data: {
          id: session.id,
          title: session.title,
          messageCount: session.messages.length,
          ...(query ? { query, matches: readBack } : {}),
        },
      };
    },
  });

  registry.register({
    id: listFilesTool.id,
    command: listFilesTool.command,
    title: listFilesTool.title,
    execute: async (resolvedCommand) => {
      const json = parseToolJsonArgs(resolvedCommand.args);
      // JSON 优先用 glob；裸字符串兼容旧用法（含通配符当 glob，否则当「包含」子串 *x*）。
      const glob =
        strArg(json, "glob") ?? toGlobArg(resolvedCommand.args.trim());
      const entries = await invoke<Array<{ path: string; is_dir: boolean }>>(
        "list_workspace_files",
        {
          projectPath: sessionWorkspace(),
          glob: glob ?? null,
          limit: 80,
        },
      );

      if (entries.length === 0) {
        return {
          ok: true,
          outputText: glob
            ? `没有匹配「${glob}」的文件。`
            : "当前工作区没有文件。",
          data: [],
        };
      }

      const rendered = entries.slice(0, 20);
      const omitted = entries.length - rendered.length;
      const lines = rendered.map(
        (entry, index) =>
          `${index + 1}. ${entry.is_dir ? "[目录]" : "[文件]"} ${entry.path}`,
      );
      // 列表被渲染截断时显式告知省略量并建议收窄 glob（模型不应把「前 20 条」当成全量）。
      const omittedNote =
        omitted > 0
          ? buildClippedNote(
              `共 ${entries.length} 个匹配，仅展示前 20 条（其余 ${omitted} 条省略）`,
              "用更精确的 glob 收窄范围后重查",
            )
          : "";
      return {
        ok: true,
        outputText: [
          `找到 ${entries.length} 个匹配项（glob=${glob ?? "*"}）：`,
          ...lines,
          ...(omittedNote ? ["", omittedNote] : []),
        ].join("\n"),
        data: entries,
      };
    },
  });

  registry.register({
    id: readFileTool.id,
    command: readFileTool.command,
    title: readFileTool.title,
    execute: async (resolvedCommand) => {
      // 支持 JSON 入参（推荐：{"path":"...","maxChars":20000,"offsetChars":0,"limitChars":16000}），
      // 也兼容旧的「仅路径」用法（如 /read_file C:/Users/...）。
      const json = parseToolJsonArgs(resolvedCommand.args);
      const rawTextPath = resolvedCommand.args.trim();
      const path =
        strArg(json, "path") ??
        (rawTextPath.startsWith("{") ? null : rawTextPath) ??
        "";
      if (!path) {
        return {
          ok: false,
          error:
            '用法：/read_file <path>，或 /read_file {"path":"...","maxChars":N,"offsetChars":N,"limitChars":N}',
        };
      }
      const maxChars = numArg(json, "maxChars");
      const offsetChars = numArg(json, "offsetChars");
      const limitChars = numArg(json, "limitChars");

      // 读取不限制范围：绝对路径直接读（用户本机文件，无需确认门）；
      // 相对路径落在工作区（无项目时全局 workspace_root）内解析。
      // 只有写入/导出才需要围栏与确认门。
      const result = await invoke<ReadFileResult>("read_workspace_file", {
        projectPath: sessionWorkspace(),
        path,
        maxChars: maxChars ?? null,
        offsetChars: offsetChars ?? null,
        limitChars: limitChars ?? null,
      });

      // 截断时给出续读/检索指引（harness NOTE 风格）：先用搜索定位行号，必要时再按 offset 续读。
      const clippedNote = result.truncated
        ? buildClippedNote(
            `本次仅返回 ${result.returned_chars}/${result.total_chars} 字符` +
              (typeof result.start_line === "number" &&
              typeof result.end_line === "number"
                ? `（第 ${result.start_line}-${result.end_line} 行）`
                : ""),
            "若目标内容在其他位置，先用 /search_files 在该文件内定位行号再按需读取；" +
              `否则带 offsetChars=${result.offset_chars + result.returned_chars} 续读剩余部分`,
          )
        : "";
      return {
        ok: true,
        outputText: [
          `文件：${path}`,
          "",
          numberLines(result.content, result.start_line),
          ...(clippedNote ? ["", clippedNote] : []),
          "",
          formatFileMetaLine(result),
        ].join("\n"),
        data: {
          path,
          totalChars: result.total_chars,
          returnedChars: result.returned_chars,
          offsetChars: result.offset_chars,
          truncated: result.truncated,
        },
      };
    },
  });

  // ---- 代码大纲（读全文之前先看结构；启发式，不是符号索引） ----

  const codeOutlineTool = requireTool("code_outline");

  registry.register({
    id: codeOutlineTool.id,
    command: codeOutlineTool.command,
    title: codeOutlineTool.title,
    execute: async (resolvedCommand) => {
      const json = parseToolJsonArgs(resolvedCommand.args);
      const rawTextPath = resolvedCommand.args.trim();
      const path =
        strArg(json, "path") ?? (rawTextPath.startsWith("{") ? null : rawTextPath) ?? "";
      if (!path) {
        return {
          ok: false,
          error: '用法：/code_outline <path>，或 /code_outline {"path":"...","maxDepth":4}',
        };
      }
      const maxDepth = numArg(json, "maxDepth") ?? DEFAULT_MAX_DEPTH;
      // 复用 /read_file 的读取管道：工作区解析、绝对路径直读、截断策略全部一致，
      // 大纲只是把读到的内容换一种更省上下文的呈现方式。
      const result = await invoke<ReadFileResult>("read_workspace_file", {
        projectPath: sessionWorkspace(),
        path,
        maxChars: null,
        offsetChars: null,
        limitChars: null,
      });
      const outline = buildOutline(result.content, {
        startLine: result.start_line ?? 1,
        maxDepth,
      });
      return {
        ok: true,
        outputText: renderOutline(path, outline),
        data: {
          path,
          totalLines: outline.totalLines,
          symbols: outline.symbols,
          folded: outline.folded,
        },
      };
    },
  });

  registry.register({
    id: searchFilesTool.id,
    command: searchFilesTool.command,
    title: searchFilesTool.title,
    execute: async (resolvedCommand) => {
      const json = parseToolJsonArgs(resolvedCommand.args);
      const pattern = strArg(json, "pattern") ?? resolvedCommand.args.trim();
      if (!pattern) {
        return {
          ok: false,
          error:
            '用法：/search_files <pattern> 或 /search_files {"pattern":"...","glob":"**/*.ts","literal":true,"ignoreCase":true,"context":2,"limit":50}',
        };
      }

      const matches = await invoke<
        Array<{
          path: string;
          line_number: number;
          line: string;
          before: string[];
          after: string[];
        }>
      >("search_workspace_files", {
        projectPath: sessionWorkspace(),
        pattern,
        path: strArg(json, "path") ?? null,
        glob: strArg(json, "glob") ?? null,
        literal: boolArg(json, "literal") ?? null,
        ignoreCase: boolArg(json, "ignoreCase") ?? null,
        context: numArg(json, "context") ?? null,
        limit: numArg(json, "limit") ?? 50,
      });

      if (matches.length === 0) {
        return {
          ok: true,
          outputText: `没有文件内容匹配「${pattern}」。`,
          data: [],
        };
      }

      const rendered = matches.slice(0, 20);
      const omitted = matches.length - rendered.length;
      const lines = rendered.map((m, index) => {
        const ctx = [
          ...m.before.map((l) => `  ${l}`),
          `${m.path}:${m.line_number} ${m.line}`,
          ...m.after.map((l) => `  ${l}`),
        ].join("\n");
        return `${index + 1}.\n${ctx}`;
      });
      // 匹配被渲染截断时显式告知省略量（模型可加大 limit 或收窄 pattern/glob 再查）。
      const omittedNote =
        omitted > 0
          ? buildClippedNote(
              `共 ${matches.length} 个匹配，仅展示前 20 个（其余 ${omitted} 个省略）`,
              "收窄 pattern/glob 或加大 limit 后重查",
            )
          : "";
      return {
        ok: true,
        outputText: [
          `找到 ${matches.length} 个相关匹配：`,
          ...lines,
          ...(omittedNote ? ["", omittedNote] : []),
        ].join("\n"),
        data: matches,
      };
    },
  });

  const PERSONA_FIELDS = [
    "style",
    "userName",
    "assistantName",
    "personaDescription",
    "customInstruction",
    "longTermMemory",
    "agentsMd",
  ];

  registry.register({
    id: readPersonaTool.id,
    command: readPersonaTool.command,
    title: readPersonaTool.title,
    execute: async (resolvedCommand) => {
      const key = resolvedCommand.args.trim();
      if (!key) return { ok: false, error: "用法：/read_persona <字段名>" };
      if (!PERSONA_FIELDS.includes(key)) {
        return {
          ok: false,
          error: `未知字段：${key}（可选：${PERSONA_FIELDS.join("、")}）`,
        };
      }
      const config = await invoke<PersonaConfig>("read_persona_files");
      const value = (config as unknown as Record<string, string>)[key] ?? "";
      return {
        ok: true,
        outputText: value ? `【${key}】\n${value}` : `【${key}】暂无内容`,
        data: { field: key, value },
      };
    },
  });

  registry.register({
    id: updatePersonaTool.id,
    command: updatePersonaTool.command,
    title: updatePersonaTool.title,
    execute: async (resolvedCommand) => {
      const raw = resolvedCommand.args.trim();
      // 两种入参形态都要接住，否则这个工具形同虚设：
      // - function calling：模型按 manifest.parameters 传 {field, content}，args 是**原始 JSON**
      //   （`extractToolCallArgs` 的多字段分支保留 JSON，单字段才拆成裸值）；
      // - 用户手敲斜杠命令：`<字段名> <内容>` 纯文本（校验层见 rawObject 为 null 一律放行）。
      // 曾经只认后一种，于是模型即使调用也必然撞上「用法」或「未知字段」。
      const json = parseToolJsonArgs(raw);
      let key = strArg(json, "field", "key") ?? "";
      let content = strArg(json, "content", "value", "text") ?? "";
      if (!json) {
        const spaceIndex = raw.indexOf(" ");
        if (spaceIndex < 0) {
          return { ok: false, error: "用法：/update_persona <字段名> <内容>" };
        }
        key = raw.slice(0, spaceIndex).trim();
        content = raw.slice(spaceIndex + 1).trim();
      }
      if (!PERSONA_FIELDS.includes(key)) {
        return {
          ok: false,
          error: `未知字段：${key || "(空)"}（可选：${PERSONA_FIELDS.join("、")}）`,
        };
      }
      if (!content) {
        return { ok: false, error: "内容不能为空" };
      }
      const approved = await requestConfirmation({
        source: "update_persona",
        title: "更新个性化配置？",
        summary: "模型请求修改你的个性化字段配置。",
        riskLevel: "write",
        details: [
          { label: "字段", value: key },
          { label: "内容", value: content },
        ],
        targets: [key],
        warning: "该字段将覆盖你已有的个性化配置，影响 Omni 的回答风格。",
        confirmLabel: "确认更新",
      });
      if (!approved) {
        return { ok: false, error: "已取消：未确认更新个性化配置" };
      }
      await invoke("write_persona_file", { key, content });
      return { ok: true, outputText: `已更新个性化字段【${key}】。` };
    },
  });

  registry.register({
    id: installExpertTool.id,
    command: installExpertTool.command,
    title: installExpertTool.title,
    execute: async (resolvedCommand) => {
      try {
        const args = parseToolJsonArgs(resolvedCommand.args);
        const draftId = strArg(args, "draftId", "id") ?? (args ? undefined : resolvedCommand.args.trim());
        if (!draftId) throw new Error("只能发布已保存的专家草稿；请先调用 /save_expert_draft，再用 {draftId} 发布。");
        const draft = expertDraftRegistry.getExpert(draftId);
        if (!draft) throw new Error(`未找到专家草稿「${draftId}」，请先调用 /list_expert_drafts 查看草稿。`);
        const manifest = normalizeExpertManifest(draft.manifest);
        validateExpertSkillBindings(manifest);
        const existed = pluginRegistry.isInstalled(manifest.id);
        const approved = await requestConfirmation({
          source: "install_expert",
          title: "发布并安装专家？",
          summary: "模型请求把已审阅的专家草稿发布为可用专家。",
          riskLevel: "write",
          details: [
            { label: "专家", value: `${manifest.name}（${manifest.id}）` },
            { label: "操作", value: existed ? "发布更新" : "首次发布" },
          ],
          targets: [manifest.id],
          warning:
            "发布后此专家将可用于对话和 Agent 委派。只有确认后才会加入可用专家列表。",
          confirmLabel: "发布并安装",
        });
        if (!approved) {
          return { ok: false, error: "已取消：未确认安装专家插件" };
        }
        pluginRegistry.install(manifest, {
          type: "local",
          path: "expert-created",
        });
        expertDraftRegistry.removeExpert(manifest.id);
        return {
          ok: true,
          outputText: existed
            ? `专家「${manifest.name}」（${manifest.id}）已更新，可在「专家分类 → 我的专家」查看。`
            : `专家「${manifest.name}」（${manifest.id}）已安装，可在「专家分类 → 我的专家」查看。`,
          data: { id: manifest.id, name: manifest.name, existed },
          artifact: {
            type: "expert",
            title: `专家：${manifest.name}（${manifest.id}）`,
            path: null,
          },
        };
      } catch (error) {
        if (error instanceof ToolNotDispatchedError) throw error;
        return {
          ok: false,
          error: error instanceof Error ? error.message : "专家定义校验失败",
        };
      }
    },
  });

  registry.register({
    id: installExpertTeamTool.id,
    command: installExpertTeamTool.command,
    title: installExpertTeamTool.title,
    execute: async (resolvedCommand) => {
      try {
        const args = parseToolJsonArgs(resolvedCommand.args);
        const draftId = strArg(args, "draftId", "id") ?? (args ? undefined : resolvedCommand.args.trim());
        if (!draftId) throw new Error("只能发布已保存的专家团草稿；请先调用 /save_expert_team_draft，再用 {draftId} 发布。");
        const draft = expertDraftRegistry.getTeam(draftId);
        if (!draft) throw new Error(`未找到专家团草稿「${draftId}」，请先调用 /list_expert_drafts 查看草稿。`);
        const team = parseExpertTeamFromArgs(JSON.stringify({ team: draft.team }));
        const existed = expertTeamRegistry.get(team.id);
        if (existed && expertTeamRegistry.listRuns(team.id).some((run) => run.status === "provisioning" || run.status === "running")) {
          throw new Error("该专家团当前有协作正在运行，请完成或中断后再更新");
        }
        const approved = await requestConfirmation({
          source: "install_expert_team",
          title: existed ? "发布专家团更新？" : "发布并安装专家团？",
          summary: "模型请求把已审阅的专家团草稿发布为可运行团队。",
          riskLevel: "write",
          details: [
            { label: "专家团", value: `${team.name}（${team.id}）` },
            { label: "成员", value: team.members.map((member) => {
              const capability = getExpertCapabilityLabel(pluginRegistry.getManifest(member.expertId), member.name);
              return member.name && member.name !== capability ? `${capability}（昵称：${member.name}）` : capability;
            }).join("、") },
            { label: "协作场景", value: `${team.workflows?.length ?? 0} 个` },
            { label: "操作", value: existed ? "更新已有团队" : "新建团队" },
          ],
          targets: [team.id],
          warning: "发布后该团队将可在新对话中被选择并运行；只有确认后才会加入可用团队列表。",
          confirmLabel: "发布并安装",
        });
        if (!approved) return { ok: false, error: "已取消：未确认保存专家团" };
        const saved = expertTeamRegistry.save(team);
        expertDraftRegistry.removeTeam(team.id);
        return {
          ok: true,
          outputText: existed
            ? `专家团「${saved.name}」已发布更新，可在“我的专家 → 专家团”查看并使用。`
            : `专家团「${saved.name}」已发布并安装，可在“我的专家 → 专家团”查看并使用。`,
          data: { id: saved.id, name: saved.name, existed, memberCount: saved.members.length, workflowCount: saved.workflows?.length ?? 0 },
          artifact: { type: "expert-team", title: `专家团：${saved.name}（${saved.id}）`, path: null },
        };
      } catch (error) {
        if (error instanceof ToolNotDispatchedError) throw error;
        return { ok: false, error: error instanceof Error ? error.message : "专家团定义校验失败" };
      }
    },
  });

  registry.register({
    id: saveExpertDraftTool.id,
    command: saveExpertDraftTool.command,
    title: saveExpertDraftTool.title,
    execute: async (resolvedCommand) => {
      try {
        const manifest = normalizeExpertManifest(parseExpertManifestFromArgs(resolvedCommand.args));
        validateExpertSkillBindings(manifest);
        const draft = expertDraftRegistry.saveExpert(manifest);
        return {
          ok: true,
          outputText: `专家「${draft.manifest.name}」已保存为草稿，尚未发布，当前不能被对话或 Agent 调用。请先让用户审阅；只有用户明确要求发布并安装时，才调用 /install_expert。`,
          data: draft,
          artifact: { type: "expert", title: `专家草稿：${draft.manifest.name}（${draft.manifest.id}）`, path: null },
        };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : "专家草稿校验失败" };
      }
    },
  });

  registry.register({
    id: saveExpertTeamDraftTool.id,
    command: saveExpertTeamDraftTool.command,
    title: saveExpertTeamDraftTool.title,
    execute: async (resolvedCommand) => {
      try {
        const team = parseExpertTeamFromArgs(resolvedCommand.args);
        const draft = expertDraftRegistry.saveTeam(team);
        return {
          ok: true,
          outputText: `专家团「${draft.team.name}」已保存为草稿，尚未发布，当前不能被选择或运行。请先让用户审阅；只有用户明确要求发布并安装时，才调用 /install_expert_team。`,
          data: draft,
          artifact: { type: "expert-team", title: `专家团草稿：${draft.team.name}（${draft.team.id}）`, path: null },
        };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : "专家团草稿校验失败" };
      }
    },
  });

  registry.register({
    id: listExpertDraftsTool.id,
    command: listExpertDraftsTool.command,
    title: listExpertDraftsTool.title,
    execute: async () => {
      const drafts = expertDraftRegistry.list();
      return {
        ok: true,
        outputText: JSON.stringify(drafts, null, 2),
        data: drafts,
      };
    },
  });

  // ---- 联网工具（Rust：webtools.rs） ----

  registry.register({
    id: "web_search",
    command: "/web_search",
    title: "Web Search",
    execute: async (resolvedCommand) => {
      const json = parseToolJsonArgs(resolvedCommand.args);
      const rawQueries = Array.isArray(json?.queries) && json.queries.length > 0
        ? json.queries
        : [strArg(json, "query", "keyword", "q") ?? resolvedCommand.args.trim()];
      const queries = [...new Set(rawQueries
        .filter((query): query is string => typeof query === "string")
        .map((query) => query.trim())
        .filter(Boolean))].slice(0, 10);
      if (queries.length === 0) return { ok: false, error: "用法：/web_search 关键词，或传入 queries 数组" };
      const totalResultLimit = 10;
      const requestedLimit = numArg(json, "limit") ?? 8;
      const perQueryLimit = Math.min(
        Math.max(1, Math.min(15, requestedLimit)),
        Math.max(1, Math.ceil(totalResultLimit / queries.length)),
      );
      try {
        const settledQueries = await Promise.allSettled(queries.map(async (query) => ({
          query,
          results: await invoke<Array<{ title: string; url: string; snippet: string }>>("web_search", {
            query,
            limit: perQueryLimit,
          }),
        })));
        const queryResults = settledQueries.flatMap((result) =>
          result.status === "fulfilled" ? [result.value] : [],
        );
        const queryErrors = settledQueries.flatMap((result, index) =>
          result.status === "rejected"
            ? [`${queries[index]}：${result.reason instanceof Error ? result.reason.message : String(result.reason)}`]
            : [],
        );
        if (queryResults.length === 0 && queryErrors.length > 0) {
          return { ok: false, error: `所有搜索请求均失败：${queryErrors.join("；")}` };
        }
        const seenUrls = new Set<string>();
        const results: Array<{ title: string; url: string; snippet: string; query: string }> = [];
        const maxRank = Math.max(0, ...queryResults.map(({ results: items }) => items.length));
        for (let rank = 0; rank < maxRank && results.length < totalResultLimit; rank += 1) {
          for (const { query, results: items } of queryResults) {
            const item = items[rank];
            if (!item?.url || seenUrls.has(item.url)) continue;
            seenUrls.add(item.url);
            results.push({ ...item, query });
            if (results.length === totalResultLimit) break;
          }
        }
        if (results.length === 0) {
          return {
            ok: true,
            outputText: `没有找到与「${queries.join("、")}」相关的结果。`,
            data: [],
          };
        }
        const lines = results.map((result) => {
          const snippet = result.snippet.trim().slice(0, 200);
          return `- [${result.title || new URL(result.url).hostname}](${result.url})${snippet ? ` — ${snippet}` : ""}`;
        });
        const outputText = [
          "Sources:",
          ...lines,
          ...(queryErrors.length ? [`部分查询失败：${queryErrors.join("；")}`] : []),
          "优先引用上方来源；摘要缺少关键细节时，最多用 /web_fetch 获取 3 个不同 URL。",
        ].join("\n");
        return {
          ok: true,
          outputText,
          data: results,
        };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });

  registry.register({
    id: "web_fetch",
    command: "/web_fetch",
    title: "Web Fetch",
    execute: async (resolvedCommand) => {
      const json = parseToolJsonArgs(resolvedCommand.args);
      const url = strArg(json, "url", "link") ?? resolvedCommand.args.trim();
      if (!url) return { ok: false, error: "用法：/web_fetch <url>" };
      try {
        const result = await invoke<{
          final_url: string;
          title: string;
          text: string;
          links: Array<{ url: string; text: string }>;
        }>("web_fetch", {
          url,
          maxChars:
            numArg(json, "max_chars") ?? numArg(json, "maxChars") ?? null,
        });
        const linkLines = result.links.length
          ? [
              "",
              "页面主要链接：",
              ...result.links
                .slice(0, 10)
                .map((l) => `- ${l.text || l.url}：${l.url}`),
            ]
          : [];
        const outputText = [
          `标题：${result.title || "（无）"}`,
          `地址：${result.final_url}`,
          "",
          result.text,
          ...linkLines,
        ].join("\n");
        return {
          ok: true,
          outputText,
          data: {
            title: result.title,
            url: result.final_url,
            links: result.links,
          },
        };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });

  // ---- Git 工作流（Rust：gittools.rs） ----

  const resolveGitPath = (json: Record<string, unknown> | null) =>
    strArg(json, "path", "repo") ??
    sessionWorkspace();

  const gitSandboxError = (
    json: Record<string, unknown> | null,
    action: string,
  ): string | null => {
    const mode = getStandingSandboxMode(runtime.confirmationScope?.sessionId ?? runtime.activeChatId);
    if (mode === "danger-full-access") return null;
    if (mode === "read-only") return readOnlyWriteError(action);
    const repoPath = resolveGitPath(json);
    const workspacePath = runtime.getWorkspacePathForSession(runtime.activeChatId);
    if (!repoPath) {
      return `当前文件权限为 workspace-write，但${action}没有可用工作区；已拒绝。请先绑定项目工作区。`;
    }
    if (isOutsideWorkspace(repoPath, workspacePath)) {
      return `当前文件权限为 workspace-write，仓库「${repoPath}」不在工作区「${workspacePath}」内；已拒绝${action}。`;
    }
    return null;
  };

  registry.register({
    id: "git_info",
    command: "/git_info",
    title: "Git Info",
    execute: async (resolvedCommand) => {
      const json = parseToolJsonArgs(resolvedCommand.args);
      const operation =
        strArg(json, "operation", "op") ??
        resolvedCommand.args.trim().split(/\s+/)[0];
      if (!operation)
        return {
          ok: false,
          error: "用法：/git_info status|log|diff|diff-staged|branch",
        };
      try {
        const output = await invoke<string>("git_info", {
          projectPath: resolveGitPath(json),
          operation,
          limit: numArg(json, "limit") ?? null,
        });
        return { ok: true, outputText: output, data: { operation, output } };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });

  registry.register({
    id: "git_commit",
    command: "/git_commit",
    title: "Git Commit",
    // 会改动仓库状态：addAll 时还会把未跟踪文件一并纳入暂存，需用户过目。
    confirm: (resolvedCommand) => {
      const json = parseToolJsonArgs(resolvedCommand.args);
      const message = strArg(json, "message", "msg");
      if (!message) return null;
      if (gitSandboxError(json, "提交 Git 改动")) return null;
      const addAll =
        typeof json?.add_all === "boolean"
          ? json.add_all
          : typeof json?.addAll === "boolean"
            ? json.addAll
            : null;
      const paths = Array.isArray(json?.paths)
        ? json.paths.filter((p): p is string => typeof p === "string")
        : null;
      return {
        title: "提交 Git 改动",
        summary:
          addAll === true
            ? "暂存全部改动后创建一次提交"
            : "按指定范围创建一次提交",
        riskLevel: "destructive",
        details: [
          { label: "提交信息", value: message },
          {
            label: "暂存范围",
            value: paths?.length
              ? paths.join("、")
              : addAll === true
                ? "全部改动（含未跟踪文件）"
                : "已暂存内容",
          },
        ],
        targets: [resolveGitPath(json) ?? "当前项目工作区"],
        warning:
          addAll === true
            ? "提交会改动本地仓库状态。addAll 会把未跟踪文件一并纳入，可能包含你不打算提交的临时文件。"
            : "提交会改动本地仓库状态。撤销需 reset/revert，请先确认提交信息与暂存范围。",
        confirmLabel: "确认提交",
      };
    },
    execute: async (resolvedCommand) => {
      const json = parseToolJsonArgs(resolvedCommand.args);
      const message = strArg(json, "message", "msg");
      if (!message)
        return {
          ok: false,
          error:
            "用法：/git_commit <message>（或传 JSON {message, addAll?, paths?}）",
        };
      const sandboxError = gitSandboxError(json, "提交 Git 改动");
      if (sandboxError) return { ok: false, error: sandboxError };
      try {
        const output = await invoke<string>("git_commit", {
          projectPath: resolveGitPath(json),
          message,
          addAll:
            typeof json?.add_all === "boolean"
              ? json.add_all
              : typeof json?.addAll === "boolean"
                ? json.addAll
                : null,
          paths: Array.isArray(json?.paths)
            ? json.paths.filter((p): p is string => typeof p === "string")
            : null,
        });
        return { ok: true, outputText: output };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });

  registry.register({
    id: "git_pr",
    command: "/git_pr",
    title: "Git PR",
    // 全项目唯一**不可逆**操作：会 git push 到远端，推上去就撤不回来了。
    confirm: (resolvedCommand) => {
      const json = parseToolJsonArgs(resolvedCommand.args);
      const title = strArg(json, "title");
      if (!title) return null;
      if (gitSandboxError(json, "推送 Git 变更")) return null;
      const base = strArg(json, "base") ?? "仓库默认分支";
      return {
        title: "推送分支并创建 PR",
        summary: "把当前分支推送到远端仓库，然后创建 Pull Request",
        riskLevel: "irreversible",
        details: [
          { label: "PR 标题", value: title },
          { label: "目标分支（base）", value: base },
          {
            label: "PR 描述",
            value: strArg(json, "body", "description")
              ? `${String(strArg(json, "body", "description")).slice(0, 120)}${String(strArg(json, "body", "description")).length > 120 ? "…" : ""}`
              : "（未填写）",
          },
        ],
        targets: [resolveGitPath(json) ?? "当前项目工作区"],
        warning:
          "这一步包含 git push，代码会离开本机到远端仓库——推送后无法从本地撤销。请确认分支、目标 base 与提交内容都已就绪。",
        confirmLabel: "确认推送并创建",
      };
    },
    execute: async (resolvedCommand) => {
      const json = parseToolJsonArgs(resolvedCommand.args);
      const title = strArg(json, "title");
      if (!title)
        return {
          ok: false,
          error: "用法：/git_pr <title>（或传 JSON {title, body?, base?}）",
        };
      const sandboxError = gitSandboxError(json, "推送 Git 变更");
      if (sandboxError) return { ok: false, error: sandboxError };
      try {
        const output = await invoke<string>("git_pr", {
          projectPath: resolveGitPath(json),
          title,
          body: strArg(json, "body", "description") ?? null,
          base: strArg(json, "base") ?? null,
        });
        return { ok: true, outputText: output };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });

  // ---- Office 导出（Rust：office_export.rs） ----

  const EXPORT_FALLBACK_NAMES: Record<string, string> = {
    docx: "导出文档",
    xlsx: "导出表格",
    pptx: "导出演示",
    md: "文档",
  };

  /** 判断字符串是否为绝对路径（Windows 盘符、/ 开头或 UNC）。 */
  const isAbsolutePath = (p: string) =>
    /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("/") || p.startsWith("\\\\");

  /** 拼接目录与文件名（统一 / 分隔符）。 */
  const joinPath = (dir: string, fileName: string) =>
    `${dir.replace(/[\\/]+$/, "")}/${fileName}`;

  /** child 是否落在 parent 之内（大小写不敏感；Windows 路径统一 / 分隔符）。 */
  const isWithin = (child: string, parent: string): boolean => {
    const norm = (s: string) =>
      s.replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "");
    const c = norm(child);
    const p = norm(parent);
    return c === p || c.startsWith(`${p}/`);
  };

  /** 确保文件名带正确扩展名（小写后缀判断，不破坏原大小写）。 */
  const ensureExtension = (fileName: string, ext: string) =>
    fileName.toLowerCase().endsWith(`.${ext}`)
      ? fileName
      : `${fileName}.${ext}`;

  /** 清洗文件名中的非法字符并截断，空则用兜底名，保证带扩展名。 */
  const sanitizeFileName = (raw: string, ext: string) =>
    ensureExtension(
      raw
        .replace(/[\\/:*?"<>|\r\n\t]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 80) ||
        (EXPORT_FALLBACK_NAMES[ext] ?? "导出"),
      ext,
    );

  /**
   * 解析导出目录：产物落在会话的工作目录下（`<cwd>/Omni-导出/<日期>/<项目>/<会话>/`）。
   *
   * 产物是「交付给用户的文件」——放在用户干活的工作目录里才能被看见、被 git 提交、
   * 被团队共享（对齐 codex / atomcode / deepseek-harness 的做法）。因此它不进应用备份，
   * 删会话也不删除它。若用户设了「固定归档目录」，由 resolveSessionOutputDir 覆盖为
   * `<override>/<日期>/<项目>/<会话>`。返回空串表示无法解析（非 Tauri 环境或无可用工作目录），
   * 调用方退化为裸文件名。
   */
  const resolveOutputDir = async (): Promise<string> => {
    const session = runtime.activeChatId
      ? runtime.getChatSessionById(runtime.activeChatId)
      : null;
    return resolveSessionOutputDir({
      sessionId: session?.id ?? runtime.activeChatId ?? "",
      workspacePath: runtime.getWorkspacePathForSession(runtime.activeChatId),
      projectTitle: runtime.activeProject?.title,
      sessionTitle: session?.title ?? "",
      createdAt: session?.createdAt,
    });
  };

  /**
   * 解析导出输出路径与围栏根。
   *
   * fenceRoot 交给 Rust check_path 的工作区边界围栏。workspace-write 必须传工作区；
   * read-only 在前端已经拒绝；danger-full-access 表示本次调用已经获得全访问授权，
   * 传 null 让后端继续执行 No-Go Zone 校验，但不再用工作区边界二次拦截。
   */
  const resolveExportPath = async (options: {
    pathArg?: string;
    ext: "docx" | "xlsx" | "pptx" | "md";
    specRaw: unknown;
    overwrite: boolean;
    workspacePath: string;
    sandboxMode: SandboxMode;
    escalationApproved: boolean;
  }): Promise<{
    path: string;
    fenceRoot: string | null;
  }> => {
    const {
      pathArg,
      ext,
      specRaw,
      overwrite,
      workspacePath,
      sandboxMode,
      escalationApproved,
    } = options;
    const fenceRoot =
      sandboxMode === "workspace-write" ? workspacePath || null : null;

    const requireDangerAccess = async (targetPath: string) => {
      if (!workspacePath || isWithin(targetPath, workspacePath)) return;
      if (sandboxMode !== "danger-full-access") {
        throw new Error(
          sandboxDeniedToolError("导出到项目工作区之外", sandboxMode),
        );
      }
      if (escalationApproved) return;
      const approved = await requestConfirmation({
        source: "export_out_of_workspace",
        title: "导出到工作区之外？",
        summary: "模型请求把文件写入项目工作区之外的位置。",
        riskLevel: "destructive",
        details: [
          { label: "目标路径", value: targetPath },
          { label: "项目工作区", value: workspacePath },
        ],
        targets: [targetPath],
        warning:
          "越界写入不受工作区围栏保护，文件将保存到项目目录之外。确认后 Omni 才会执行；取消则不会写出文件。",
        confirmLabel: "仍要导出到此处",
      });
      if (!approved) {
        throw new Error("已取消：输出路径位于项目工作区之外且未获确认");
      }
    };

    // ① 显式传了绝对路径：原样使用（仅补扩展名）
    if (pathArg && isAbsolutePath(pathArg)) {
      await requireDangerAccess(pathArg);
      return {
        path: ensureExtension(pathArg, ext),
        fenceRoot,
      };
    }

    const dir = await resolveOutputDir();

    // ② 传了相对路径/纯文件名：拼到默认目录
    if (pathArg) {
      const file = sanitizeFileName(pathArg, ext);
      const target = dir ? joinPath(dir, file) : file;
      await requireDangerAccess(target);
      return { path: target, fenceRoot };
    }

    // ③ 未传 path：从 spec 提取标题自动命名
    const spec = (
      specRaw && typeof specRaw === "object" ? specRaw : {}
    ) as Record<string, unknown>;
    let name = "";
    if (ext === "docx") {
      name = String(spec.title ?? "");
    } else if (ext === "xlsx") {
      const sheets = (spec as { sheets?: Array<{ name?: unknown }> }).sheets;
      name = String(sheets?.[0]?.name ?? spec.title ?? "");
    } else {
      const slides = (spec as { slides?: Array<{ title?: unknown }> }).slides;
      name = String(spec.title ?? slides?.[0]?.title ?? "");
    }
    let file = sanitizeFileName(name, ext);
    if (!dir) {
      return { path: file, fenceRoot };
    }

    // 冲突避免：overwrite=false 且目标已存在时追加 -1、-2……
    if (!overwrite) {
      let candidate = joinPath(dir, file);
      let n = 1;
      while (await invoke<boolean>("path_exists", { path: candidate })) {
        const dot = file.lastIndexOf(".");
        const stem = dot > 0 ? file.slice(0, dot) : file;
        const suffix = dot > 0 ? file.slice(dot) : "";
        file = `${stem}-${n}${suffix}`;
        candidate = joinPath(dir, file);
        n += 1;
      }
      await requireDangerAccess(candidate);
      return { path: candidate, fenceRoot };
    }
    const target = joinPath(dir, file);
    await requireDangerAccess(target);
    return { path: target, fenceRoot };
  };

  const registerExportTool = (
    id: string,
    title: string,
    command: string,
    tauriCommand: "export_docx" | "export_xlsx" | "export_pptx",
  ) => {
    registry.register({
      id,
      command,
      title,
      execute: async (resolvedCommand) => {
        const json = parseToolJsonArgs(resolvedCommand.args);
        const pathArg = strArg(json, "path", "output", "file");
        const specRaw = json?.spec ?? json?.document ?? json?.data;
        if (specRaw === undefined || specRaw === null) {
          return {
            ok: false,
            error: `缺少 spec：请按 schema 提供${title}的结构化内容对象`,
          };
        }
        const standingSandboxMode = getStandingSandboxMode(runtime.confirmationScope?.sessionId ?? runtime.activeChatId);
        const sandboxResolution = await resolveSandboxForTool({
          confirmationScope: runtime.confirmationScope,
          json,
          standingMode: standingSandboxMode,
          action: `生成${title}`,
          details: pathArg
            ? [{ label: "目标路径", value: pathArg }]
            : [{ label: "目标路径", value: "会话默认导出目录" }],
        });
        if (!sandboxResolution.ok) {
          return { ok: false, error: sandboxResolution.error };
        }
        const sandboxMode = sandboxResolution.mode;
        if (sandboxMode === "read-only") {
          return {
            ok: false,
            error: sandboxDeniedToolError(`生成${title}`, sandboxMode),
          };
        }
        const overwrite =
          typeof json?.overwrite === "boolean"
            ? json.overwrite
            : json?.overwrite === true || json?.overwrite === "true";
        try {
          const ext =
            tauriCommand === "export_docx"
              ? "docx"
              : tauriCommand === "export_xlsx"
                ? "xlsx"
                : "pptx";
          const ws = runtime.getWorkspacePathForSession(runtime.activeChatId);
          const { path, fenceRoot } = await resolveExportPath({
            pathArg,
            ext,
            specRaw,
            overwrite,
            workspacePath: ws,
            sandboxMode,
            escalationApproved: sandboxResolution.escalated,
          });
          const outcome = await invoke<{ path: string; size: number }>(
            tauriCommand,
            {
              path,
              specJson: JSON.stringify(specRaw),
              overwrite,
              workspacePath: fenceRoot,
              sandboxMode,
            },
          );
          return {
            ok: true,
            outputText: `${title}已生成：${outcome.path}（${(outcome.size / 1024).toFixed(1)} KB）`,
            data: outcome,
            path: outcome.path,
            artifact: {
              type:
                tauriCommand === "export_docx"
                  ? "docx"
                  : tauriCommand === "export_xlsx"
                    ? "xlsx"
                    : "pptx",
              title: outcome.path.split(/[\\/]/).pop() || title,
              path: outcome.path,
              size: outcome.size,
            },
          };
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    });
  };

  registerExportTool(
    "export_docx",
    "Export Word",
    "/export_docx",
    "export_docx",
  );
  registerExportTool(
    "export_xlsx",
    "Export Excel",
    "/export_xlsx",
    "export_xlsx",
  );
  registerExportTool(
    "export_pptx",
    "Export PPT",
    "/export_pptx",
    "export_pptx",
  );

  // ---- Markdown 导出：把正文直接落盘为 .md 文件（不渲染 OOXML） ----
  registry.register({
    id: "export_md",
    command: "/export_md",
    title: "Export Markdown",
    execute: async (resolvedCommand) => {
      const json = parseToolJsonArgs(resolvedCommand.args);
      const pathArg = strArg(json, "path", "output", "file");
      const content = strArg(json, "content", "markdown", "md", "text");
      if (!content || !content.trim()) {
        return {
          ok: false,
          error: "缺少 content：请提供要写入文件的 Markdown 正文",
        };
      }
      const standingSandboxMode = getStandingSandboxMode(runtime.confirmationScope?.sessionId ?? runtime.activeChatId);
      const sandboxResolution = await resolveSandboxForTool({
        confirmationScope: runtime.confirmationScope,
        json,
        standingMode: standingSandboxMode,
        action: "导出 Markdown",
        details: pathArg
          ? [{ label: "目标路径", value: pathArg }]
          : [{ label: "目标路径", value: "会话默认导出目录" }],
      });
      if (!sandboxResolution.ok) {
        return { ok: false, error: sandboxResolution.error };
      }
      const sandboxMode = sandboxResolution.mode;
      if (sandboxMode === "read-only") {
        return {
          ok: false,
          error: sandboxDeniedToolError("导出 Markdown", sandboxMode),
        };
      }
      const overwrite =
        typeof json?.overwrite === "boolean"
          ? json.overwrite
          : json?.overwrite === true || json?.overwrite === "true";
      try {
        const ws = runtime.getWorkspacePathForSession(runtime.activeChatId);
        // 未给 title 时，用正文首行（去掉 #/标记）作为缺省文件名
        const rawTitle = String(json?.title ?? "");
        let title = rawTitle.trim();
        if (!title) {
          const firstLine =
            content
              .split(/\r?\n/)
              .map((l) => l.trim())
              .find((l) => l.length > 0) ?? "";
          title = firstLine
            .replace(/^#+\s*/, "")
            .replace(/[*_`]/g, "")
            .trim();
        }
        const { path, fenceRoot } = await resolveExportPath({
          pathArg,
          ext: "md",
          specRaw: { title },
          overwrite,
          workspacePath: ws,
          sandboxMode,
          escalationApproved: sandboxResolution.escalated,
        });
        const outcome = await invoke<{
          path: string;
          size: number;
          diff: FileDiff | null;
        }>("write_text_file", {
          path,
          content,
          overwrite,
          workspacePath: fenceRoot,
          sandboxMode,
        });
        return {
          ok: true,
          outputText: `Markdown 已生成：${outcome.path}（${(outcome.size / 1024).toFixed(1)} KB）`,
          data: outcome,
          path: outcome.path,
          artifact: {
            type: "file",
            title: outcome.path.split(/[\\/]/).pop() || "文档.md",
            path: outcome.path,
            size: outcome.size,
            content,
          },
          // 写前读基线、内存算出的 unified-diff（Rust 返回；超大文件为 null）
          fileDiff: outcome.diff ?? undefined,
        };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });

  // ---- 文件修改工具（Rust：filemod.rs write_file_tool / edit_file_tool）----
  // Codex 风格代码工作台核心：原子粒度写入 + 定点搜索替换，全部 diff 追踪、可在变更面板撤销。
  // 安全策略：工作区内静默执行；工作区外（绝对路径越界或未绑定工作区）走 HITL 确认门；
  // No-Go Zone（.ssh/AppData/Windows/Program Files）由 Rust 端无条件拒绝。

  function formatBytes(size: number): string {
    return size >= 1024 ? `${(size / 1024).toFixed(1)} KB` : `${size} B`;
  }

  function truncateForDisplay(text: string, max = 160): string {
    const single = text.replace(/\r?\n/g, "\\n");
    return single.length > max ? `${single.slice(0, max)}…` : single;
  }

  registry.register({
    id: "write_file",
    command: "/write_file",
    title: "Write File",
    execute: async (resolvedCommand) => {
      const json = parseToolJsonArgs(resolvedCommand.args);
      const path = strArg(json, "path", "file");
      const content = strArg(json, "content", "text", "body");
      const overwrite = json?.overwrite === true || json?.overwrite === "true";
      if (!path)
        return {
          ok: false,
          error: "用法：/write_file JSON{path, content, overwrite?}",
        };
      if (!content)
        return { ok: false, error: "缺少 content：请提供要写入的完整文件内容" };

      const standingSandboxMode = getStandingSandboxMode(runtime.confirmationScope?.sessionId ?? runtime.activeChatId);
      const sandboxResolution = await resolveSandboxForTool({
        confirmationScope: runtime.confirmationScope,
        json,
        standingMode: standingSandboxMode,
        action: "写入文件",
        details: [{ label: "路径", value: path }],
      });
      if (!sandboxResolution.ok) {
        return { ok: false, error: sandboxResolution.error };
      }
      const sandboxMode = sandboxResolution.mode;
      if (sandboxMode === "read-only") {
        return { ok: false, error: sandboxDeniedToolError("写入文件", sandboxMode) };
      }
      const ws =
        runtime.getWorkspacePathForSession(runtime.activeChatId) || "";
      const outside = isOutsideWorkspace(path, ws);
      if (outside && sandboxMode !== "danger-full-access") {
        return {
          ok: false,
          error: sandboxDeniedToolError("写入工作区外的文件", sandboxMode),
        };
      }
      if (outside && !sandboxResolution.escalated) {
        const approved = await requestConfirmation({
          source: "write_file",
          title: "写入工作区外的文件？",
          summary: "模型请求在项目工作区之外创建/覆盖文件。",
          riskLevel: "write",
          details: [{ label: "路径", value: path }],
          targets: [path],
          warning:
            "该路径不在项目工作区内。请确认文件位置符合预期；系统/密钥目录（AppData、.ssh 等）会被无条件拒绝。",
          confirmLabel: "确认写入",
        });
        if (!approved) {
          return { ok: false, error: "已取消：未确认写入工作区外的文件" };
        }
      }

      try {
        const outcome = await invoke<{
          path: string;
          size: number;
          created: boolean;
          replacements: number;
          diff: FileDiff | null;
          snapshotAvailable: boolean;
        }>("write_file_tool", {
          path,
          content,
          overwrite,
          workspacePath: ws || null,
          confirmedOutside: outside,
          sandboxMode,
        });
        return {
          ok: true,
          outputText:
            `${outcome.created ? "已创建文件" : "已覆盖文件"}：${outcome.path}（${formatBytes(outcome.size)}）` +
            `。可在「变更」面板查看 diff 并撤销本次修改。`,
          data: outcome,
          path: outcome.path,
          artifact: {
            type: "file",
            title: outcome.path.split(/[\\/]/).pop() || "文件",
            path: outcome.path,
            size: outcome.size,
          },
          fileDiff: outcome.diff ?? undefined,
        };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });

  registry.register({
    id: "edit_file",
    command: "/edit_file",
    title: "Edit File",
    execute: async (resolvedCommand) => {
      const json = parseToolJsonArgs(resolvedCommand.args);
      const path = strArg(json, "path", "file");
      const find = strArg(json, "find", "old_string", "search");
      const replace = strArg(json, "replace", "new_string");
      const replaceAll =
        json?.replace_all === true ||
        json?.replace_all === "true" ||
        json?.replaceAll === true;
      if (!path || find == null) {
        return {
          ok: false,
          error:
            "用法：/edit_file JSON{path, find, replace, replace_all?}。find 必须是从文件中精确复制的原文",
        };
      }
      if (replace == null)
        return {
          ok: false,
          error: "缺少 replace：请提供替换后的文本（删除内容可传空字符串）",
        };

      const standingSandboxMode = getStandingSandboxMode(runtime.confirmationScope?.sessionId ?? runtime.activeChatId);
      const sandboxResolution = await resolveSandboxForTool({
        confirmationScope: runtime.confirmationScope,
        json,
        standingMode: standingSandboxMode,
        action: "修改文件",
        details: [{ label: "路径", value: path }],
      });
      if (!sandboxResolution.ok) {
        return { ok: false, error: sandboxResolution.error };
      }
      const sandboxMode = sandboxResolution.mode;
      if (sandboxMode === "read-only") {
        return { ok: false, error: sandboxDeniedToolError("修改文件", sandboxMode) };
      }
      const ws =
        runtime.getWorkspacePathForSession(runtime.activeChatId) || "";
      const outside = isOutsideWorkspace(path, ws);
      if (outside && sandboxMode !== "danger-full-access") {
        return {
          ok: false,
          error: sandboxDeniedToolError("修改工作区外的文件", sandboxMode),
        };
      }
      if (outside && !sandboxResolution.escalated) {
        const approved = await requestConfirmation({
          source: "edit_file",
          title: "修改工作区外的文件？",
          summary: "模型请求对项目工作区之外的文件做定点替换。",
          riskLevel: "write",
          details: [
            { label: "路径", value: path },
            {
              label: "替换",
              value: `${truncateForDisplay(find)} → ${truncateForDisplay(replace)}`,
            },
          ],
          targets: [path],
          warning:
            "该路径不在项目工作区内。请确认修改目标符合预期；系统/密钥目录会被无条件拒绝。",
          confirmLabel: "确认修改",
        });
        if (!approved) {
          return { ok: false, error: "已取消：未确认修改工作区外的文件" };
        }
      }

      try {
        const outcome = await invoke<{
          path: string;
          size: number;
          created: boolean;
          replacements: number;
          diff: FileDiff | null;
          snapshotAvailable: boolean;
        }>("edit_file_tool", {
          path,
          find,
          replace,
          replaceAll,
          workspacePath: ws || null,
          confirmedOutside: outside,
          sandboxMode,
        });
        return {
          ok: true,
          outputText:
            `已修改文件：${outcome.path}（替换 ${outcome.replacements} 处，${formatBytes(outcome.size)}）` +
            `。可在「变更」面板查看 diff 并撤销本次修改。`,
          data: outcome,
          path: outcome.path,
          artifact: {
            type: "file",
            title: outcome.path.split(/[\\/]/).pop() || "文件",
            path: outcome.path,
            size: outcome.size,
          },
          fileDiff: outcome.diff ?? undefined,
        };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });

  // ---- 技能正文按需加载（渐进式披露：系统提示只放目录，正文由模型主动取） ----

  const useSkillTool = requireTool("use_skill");

  registry.register({
    id: useSkillTool.id,
    command: useSkillTool.command,
    title: useSkillTool.title,
    execute: async (resolvedCommand) => {
      const json = parseToolJsonArgs(resolvedCommand.args);
      const raw = (strArg(json, "name", "id", "skill") ?? resolvedCommand.args.trim()).replace(/^\//, "").trim();
      if (!raw) {
        return {
          ok: false,
          error: "用法：/use_skill 技能 id 或 /命令（如 weather 或 /weather）",
          skillUsage: { skillId: "(empty)", state: "load-failed", contentHash: "", failureReason: "missing-skill-id" },
        };
      }

      const catalog = assembleSkillCatalog({
        project: runtime.activeProject,
        expertSkillIds: runtime.allowedSkillIds,
      });
      const match = catalog.getModelSkill(raw);
      if (!match) {
        const known = catalog.entries.find((skill) =>
          skill.id.toLowerCase() === raw.toLowerCase() ||
          skill.command.replace(/^\/+/, "").toLowerCase() === raw.toLowerCase() ||
          skill.name.toLowerCase() === raw.toLowerCase()
        );
        if (known && !known.body) {
          return {
            ok: false,
            error: `技能「${known.name}」没有正文内容。`,
            skillUsage: {
              skillId: known.id,
              state: "load-failed",
              ...(known.manifest.version?.trim() ? { version: known.manifest.version.trim() } : {}),
              contentHash: "",
              failureReason: "empty-skill-body",
            },
          };
        }
        const available = catalog.modelEntries.map((skill) => skill.id).join("、") || "（无已启用技能）";
        return {
          ok: false,
          error: `未找到已启用技能：${raw}。当前可用：${available}`,
          skillUsage: {
            skillId: raw,
            state: "load-failed",
            contentHash: "",
            failureReason: "skill-not-enabled",
          },
        };
      }

      return {
        ok: true,
        outputText: renderSkillContent(match),
        data: { id: match.id, name: match.name, resourceBase: match.resourceBase },
        skillUsage: {
          skillId: match.id,
          state: "loaded-by-model",
          ...(match.manifest.version?.trim() ? { version: match.manifest.version.trim() } : {}),
          contentHash: skillContentFingerprint(match.body),
        },
      };
    },
  });

  // ---- 会话级任务清单（只跟踪执行进度；计划拆解归 /plan 技能） ----

  const todoWriteTool = requireTool("todo_write");

  registry.register({
    id: todoWriteTool.id,
    command: todoWriteTool.command,
    title: todoWriteTool.title,
    execute: async (resolvedCommand, context) => {
      const json = parseToolJsonArgs(resolvedCommand.args);
      if (!json || !("todos" in json)) {
        return {
          ok: false,
          error:
            '用法：/todo_write JSON{"todos":[{"id":"1","content":"...","status":"pending"}]}（传空数组可清空）',
        };
      }
      const parsed = parseTodos(json.todos);
      if (!parsed.ok) return { ok: false, error: parsed.error };

      const sessionKey = context.activeChatId || TODO_FALLBACK_SESSION_KEY;
      setSessionTodos(sessionKey, parsed.todos);

      return {
        ok: true,
        outputText: [renderTodoList(parsed.todos), ...parsed.warnings].filter(Boolean).join("\n"),
        data: { todos: parsed.todos, warnings: parsed.warnings },
      };
    },
  });

  // ---- 自造技能安装（Rust：skillhub.rs install_local_skill） ----

  registry.register({
    id: "install_skill",
    command: "/install_skill",
    title: "Install Skill",
    execute: async (resolvedCommand) => {
      const json = parseToolJsonArgs(resolvedCommand.args);
      const id = strArg(json, "id", "slug");
      const content = strArg(json, "content", "body", "markdown");
      if (!id)
        return {
          ok: false,
          error: "用法：/install_skill JSON{id, name?, description?, content}",
        };
      if (!content)
        return { ok: false, error: "缺少 content：技能正文（Markdown）" };
      if (!/^[a-z][a-z0-9-_]*$/i.test(id)) {
        return {
          ok: false,
          error: `技能 id「${id}」不合法：仅允许字母、数字、连字符、下划线`,
        };
      }
      try {
        const approved = await requestConfirmation({
          source: "install_skill",
          title: "安装技能插件？",
          summary: "模型请求安装一个技能插件（含可执行指令）。",
          riskLevel: "write",
          details: [
            {
              label: "技能",
              value: `${strArg(json, "name", "title") ?? id}（${id}）`,
            },
          ],
          targets: [id],
          warning:
            "技能插件含指令，安装后会被注册并可能被执行。确认来源可信后再安装。",
          confirmLabel: "确认安装",
        });
        if (!approved) {
          return { ok: false, error: "已取消：未确认安装技能插件" };
        }
        const res = await invoke<{
          slug: string;
          path: string;
          skill_md: string;
        }>("install_local_skill", {
          slug: id,
          name: strArg(json, "name", "title") ?? null,
          description: strArg(json, "description", "desc") ?? null,
          content,
        });
        const parsed = parseSkillMarkdown(res.skill_md);
        if (!parsed)
          return {
            ok: false,
            error: "SKILL.md 解析失败，技能已写入但未注册，请检查 frontmatter",
          };
        parsed.id = res.slug;
        parsed.kind = "skill";
        parsed.resourceBase = res.path;
        parsed.command = parsed.command || `/${res.slug}`;
        if (!parsed.category) parsed.category = "AI Agent";
        const tags = Array.isArray(json?.tags)
          ? json.tags.filter((t): t is string => typeof t === "string")
          : [];
        if (tags.length) parsed.tags = tags;
        const existed = pluginRegistry.isInstalled(res.slug);
        pluginRegistry.install(parsed, { type: "local", path: res.path });
        return {
          ok: true,
          outputText: `技能「${parsed.name}」（${res.slug}）已${existed ? "更新" : "安装"}：${res.path}`,
          data: { id: res.slug, path: res.path, existed },
          artifact: {
            type: "skill",
            title: `技能：${parsed.name}（${res.slug}）`,
            path: res.path,
          },
        };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });

  registry.register({
    id: "bash",
    command: "/bash",
    title: "运行 Shell 命令",
    execute: async (resolvedCommand) => {
      const json = parseToolJsonArgs(resolvedCommand.args);
      const command = strArg(json, "command") ?? resolvedCommand.args.trim();
      if (!command)
        return { ok: false, error: '用法：/bash JSON{"command":"..."}' };

      // 危险命令黑名单：直接拦截，不弹确认（对齐「Warn + List + Confirm」铁律）。
      const DANGEROUS_PATTERNS = [
        /\brm\s+-rf?\b/i,
        /\brm\b.*-r.*-f/i,
        /\brd\b.*\/s/i,
        /\bdel\b.*\/[sq]/i,
        /\bformat\s+[a-z]:/i,
        /\bshutdown\b/i,
        /\bhalt\b/i,
        /\breboot\b/i,
        /\bmkfs\b/i,
        /:\s*\(\)\s*\{.*\}\s*;/, // fork bomb
        /\bdd\s+if=.*of=\/dev\//i,
        /\bchmod\s+-r\s+777\s+\//i,
        /\bcurl\b.*\|\s*(sudo\s+)?(ba)?sh\b/i,
        /\bwget\b.*\|\s*(sudo\s+)?(ba)?sh\b/i,
        // Windows / PowerShell 高危补充：账号/网络配置/注册表/持久化/系统状态破坏。
        /\bnet\s+(user|localgroup)\b/i, // 账号与用户组操作
        /\bnetsh\b/i, // 防火墙/代理/接口配置
        /\breg\s+(add|delete|import)\b/i, // 注册表写入/删除
        /\bschtasks\b/i, // 计划任务（持久化惯用）
        /\bdiskpart\b/i, // 磁盘分区
        /\bbcdedit\b/i, // 启动配置
        /\bvssadmin\b[\s\S]*\bdelete\b/i, // 删卷影副本（勒索软件惯用）
        /\bwevtutil\b\s+cl\b/i, // 清空事件日志
        /\bcipher\b\s+\/w\b/i, // 擦除空闲空间
        /\bwmic\b[\s\S]*\bdelete\b/i, // WMI 对象删除
        /\bremove-item\b(?=[\s\S]*-recurse)(?=[\s\S]*-force)/i, // PowerShell 版 rm -rf
        /\|\s*(iex|invoke-expression)\b/i, // 管道注入执行
        /\biex\b\s*\(|\binvoke-expression\b/i, // 直接执行表达式
        /(^|\s)-enc(odedcommand)?\b/i, // 编码命令混淆执行
        /\b(irm|invoke-restmethod|iwr|invoke-webrequest)\b[\s\S]*\|\s*(iex|invoke-expression)\b/i, // PS 下载即执行
      ];
      if (DANGEROUS_PATTERNS.some((re) => re.test(command))) {
        return {
          ok: false,
          error: "该命令被安全策略拦截（疑似破坏性/高危操作）：" + command,
        };
      }

      // 工作目录锁定到当前会话解析出的工作区（缺省回落由 Rust 端处理）。
      const cwd =
        runtime.getWorkspacePathForSession(runtime.activeChatId) || null;

      // 自定义 Shell 路径（设置 → 命令执行）：非空时覆盖 Rust 端的自动探测。
      let shellPath: string | null = null;
      try {
        const shellSettings = loadBasicSettings(
          BASIC_SETTINGS_STORAGE_KEY,
          DEFAULT_BASIC_SETTINGS,
        );
        shellPath = shellSettings.shellPath?.trim() || null;
        if (shellSettings.shellMode === "custom" && !shellPath) {
          return {
            ok: false,
            error: "命令执行已设为自定义 Shell，但还没有填写可执行文件路径。请到设置中补充路径，或切回自动检测。",
          };
        }
      } catch {
        shellPath = null;
      }

      // 只读命令快通道：对齐 Codex is_known_safe_command —— 明确只读的命令跳过确认门直接执行；
      // 其余（含可疑 shell 元字符、非白名单可执行）仍走 HITL 确认（保守默认）。
      // 写语义静态扫描：识别重定向/tee/sed -i/rm/del/安装等落盘动作并提取写目标——
      // bash 是写围栏的旁路（write_file 围栏管不到命令字符串），必须在执行前补上这层。
      const writeScan = scanBashWriteSemantics(command);
      const autoApproved =
        isKnownSafeCommand(command) && !writeScan.hasWriteSemantics;

      // 禁区硬拦截：写目标命中系统目录或密钥目录 → 不提供确认，直接拒绝。
      // 权威判定走 Rust no_go_zone_check（含 TEMP 豁免，与 write 工具围栏同源）；
      // TS 静态启发先兜底筛一轮，invoke 异常时仍能拦住最明显的禁区。
      let noGoTarget = findNoGoZoneTarget(writeScan.targets);
      if (!noGoTarget && writeScan.targets.length > 0) {
        try {
          noGoTarget = await invoke<string | null>("no_go_zone_check", {
            paths: writeScan.targets.slice(0, 10),
          });
        } catch {
          // Rust 判定不可用时维持 TS 兜底结果
        }
      }
      if (noGoTarget) {
        return {
          ok: false,
          error:
            `已拦截：命令试图写入受保护目录「${noGoTarget}」（系统目录或密钥目录）。` +
            "请在项目工作区内选择输出路径。",
        };
      }

      // Rust 端 cap_output 超限时以「…[输出超过 N 字符已截断]」收尾：检测到标记即附加提取指引。
      const withClipNote = (output: string) =>
        output.includes("字符已截断]")
          ? `${output}\n${buildClippedNote("命令输出超长被截断", "重跑命令并用 head/tail/grep（或 rg）精确提取所需片段")}`
          : output;

      const standingSandboxMode = getStandingSandboxMode(runtime.confirmationScope?.sessionId ?? runtime.activeChatId);
      const sandboxResolution = await resolveSandboxForTool({
        confirmationScope: runtime.confirmationScope,
        json,
        standingMode: standingSandboxMode,
        action: "执行本机命令",
        details: [{ label: "命令", value: command }],
      });
      if (!sandboxResolution.ok) {
        return { ok: false, error: sandboxResolution.error };
      }
      const effectiveSandboxMode = sandboxResolution.mode;
      const sandboxEnabled = effectiveSandboxMode !== "danger-full-access";
      const signal = runtime.confirmationScope?.signal;

      // 后台 shell 任务使用独立控制面：启动必须显式确认；output/list/stop 只读或
      // 停止既有任务，不重启命令，因此免确认。控制面按会话隔离。
      const background = boolArg(json, "background") === true;
      const jobOp = strArg(json, "job");
      if (jobOp && jobOp !== "output" && jobOp !== "list" && jobOp !== "stop") {
        return {
          ok: false,
          error: "job 参数只能是 output、list 或 stop；启动后台任务请改用 background=true",
        };
      }
      if (jobOp) {
        const jobId = strArg(json, "jobId", "job_id");
        if ((jobOp === "output" || jobOp === "stop") && !jobId) {
          return {
            ok: false,
            error: `job=${jobOp} 需要提供 jobId`,
          };
        }
        const sessionId = runtime.activeChatId ?? "default";
        const fromOffset = numArg(json, "fromOffset", "from_offset");
        const jobList = jobOp === "list"
          ? await invoke<ShellJobSummary[]>("shell_job_list", { sessionId })
          : null;
        const jobOutput = jobOp === "output"
          ? await invoke<ShellJobOutputResult>("shell_job_output", {
              jobId,
              sessionId,
              fromOffset,
            })
          : null;
        const jobStop = jobOp === "stop"
          ? await invoke<ShellJobStopResult>("shell_job_stop", {
              jobId,
              sessionId,
            })
          : null;
        if (jobOp === "list") {
          const lines = (jobList ?? []).map((job, index) => {
            const finishedAt = job.finishedAtMs ? `，结束 ${job.finishedAtMs}` : "";
            const exitCode = job.exitCode == null ? "" : `，exit=${job.exitCode}`;
            return `${index + 1}. [${job.status}] ${job.jobId} — ${job.command}（启动 ${job.startedAtMs}${exitCode}${finishedAt}）`;
          });
          return {
            ok: true,
            outputText: lines.length > 0
              ? `当前会话后台任务 ${lines.length} 个：\n${lines.join("\n")}`
              : "当前会话没有后台任务",
            data: { jobs: jobList ?? [] },
          };
        }
        if (jobOp === "output") {
          const offsetNote = jobOutput?.truncatedPrefix
            ? "（输出缓存已截断早期内容）"
            : "";
          return {
            ok: true,
            outputText:
              `[job ${jobOutput?.jobId}] status=${jobOutput?.status} offset=${jobOutput?.offset}${offsetNote}\n` +
              (jobOutput?.output || "（无新增输出）"),
            data: jobOutput,
          };
        }
        return {
          ok: true,
          outputText: jobStop?.stopped
            ? `[job ${jobStop?.jobId}] 已停止，status=${jobStop?.status}`
            : `[job ${jobStop?.jobId}] 未等待到进程退出，当前 status=${jobStop?.status}；请用 job=output 继续核对`,
          data: jobStop,
        };
      }

      if (background) {
        if (effectiveSandboxMode !== "danger-full-access") {
          return {
            ok: false,
            error:
              `当前沙箱模式 ${effectiveSandboxMode} 不支持后台任务增量输出；请使用前台执行，` +
              "或在用户明确批准后显式申请 sandbox_permissions=\"danger-full-access\"",
          };
        }
        const backgroundApproved = await requestConfirmation({
          source: "bash",
          title: "启动后台 shell 任务？",
          summary: "该命令会在本机作为后台 shell 任务运行，立即返回 job id，不等待完成。",
          riskLevel: writeScan.destructive ? "destructive" : "write",
          details: [
            { label: "命令", value: command },
            ...(writeScan.targets.length > 0
              ? [
                  {
                    label: "写目标（静态扫描）",
                    value: writeScan.targets.slice(0, 5).join("、"),
                  },
                ]
              : []),
            ...(cwd ? [{ label: "工作目录", value: cwd }] : []),
          ],
          targets:
            writeScan.targets.length > 0
              ? writeScan.targets.slice(0, 5)
              : [command],
          warning:
            (writeScan.hasWriteSemantics
              ? "静态扫描识别到写文件语义；写目标可能不完整，请核对命令本身。"
              : "后台任务仍会执行这条命令并可能产生本机副作用。") +
            " 任务只保存在当前 Omni 进程内，退出/重启后不可查询；停止只终止直接 shell 进程，派生进程和外部副作用仍需核对。",
          confirmLabel: "启动后台任务",
        });
        if (!backgroundApproved) {
          return { ok: false, error: "已取消：未确认启动后台 shell 任务" };
        }
        checkToolDispatch(signal);
        const started = await invoke<ShellJobStartResult>("shell_job_start", {
          command,
          sessionId: runtime.activeChatId ?? "default",
          cwd,
          shellPath,
          sandboxMode: effectiveSandboxMode,
        });
        window.dispatchEvent(new CustomEvent(SHELL_JOBS_CHANGED_EVENT, {
          detail: { sessionId: runtime.activeChatId ?? "default" },
        }));
        return {
          ok: true,
          outputText:
            `[job ${started.jobId}] 已启动，status=${started.status}\n` +
            "使用 /bash {\"command\":\"read job\",\"job\":\"output\",\"jobId\":\"" +
            started.jobId +
            "\"} 查询增量输出；停止时把 job 改为 stop。",
          data: started,
        };
      }

      try {
        let approved = autoApproved || sandboxResolution.escalated;
        if (!autoApproved) {
          if (!sandboxResolution.escalated) {
            approved = await requestConfirmation({
              source: "bash",
              title: writeScan.hasWriteSemantics
                ? "执行会修改文件的命令？"
                : "执行本地命令？",
              summary: writeScan.hasWriteSemantics
                ? "命令含写文件语义（重定向/复制/删除/原地修改/安装等），会改动本机文件。"
                : "模型请求在本机运行一条 shell 命令。",
              riskLevel: writeScan.destructive ? "destructive" : "write",
              details: [
                { label: "命令", value: command },
                ...(writeScan.targets.length > 0
                  ? [
                      {
                        label: "写目标（静态扫描）",
                        value: writeScan.targets.slice(0, 5).join("、"),
                      },
                    ]
                  : []),
                ...(cwd ? [{ label: "工作目录", value: cwd }] : []),
              ],
              targets:
                writeScan.targets.length > 0
                  ? writeScan.targets.slice(0, 5)
                  : [command],
              warning: writeScan.hasWriteSemantics
                ? "静态扫描识别到写文件语义；写目标可能不完整，请核对命令本身。文件写入建议改用 /write_file（可获得 diff 预览与撤销）；系统/密钥目录会被无条件拦截。"
                : "命令将在你的本机执行。请确认来源可信、命令符合预期后再允许；高危命令将被自动拦截。",
              confirmLabel: "确认执行",
            });
          }
        }
        if (!approved) {
          return { ok: false, error: "已取消：未确认执行本地命令" };
        }
        checkToolDispatch(signal);

        // 持久 shell 会话：按聊天会话隔离（同会话复用同一常驻 bash，cwd/env 跨调用保留）。
        // 只读/工作区写入模式跳过持久会话（PTY 无法注入受限 token），走一次性受限执行。
        const sessionId = runtime.activeChatId ?? "default";
        if (!sandboxEnabled && json?.reset === true) {
          try {
            await invoke("shell_session_reset", { input: { sessionId } });
          } catch {
            // 会话不存在时重置失败无妨，后续 exec 会新建
          }
          if (signal?.aborted) throw new ToolOutcomeUnknownError();
        }

        type ShellResult = {
          exitCode: number;
          output: string;
          timedOut: boolean;
          cancelled?: boolean;
          shellReset?: boolean;
          denied?: boolean;
          enforcement?: "full" | "partial" | "none";
        };
        const executeShell = async (
          method: "execute_command" | "shell_session_exec",
          options: Record<string, unknown>,
        ): Promise<ShellResult> => {
          checkToolDispatch(signal);
          const executionId = globalThis.crypto?.randomUUID?.() ??
            `shell-${Date.now()}-${Math.random().toString(36).slice(2)}`;
          let registered = false;
          let finished = false;
          const cancelOnAbort = () => {
            if (registered && !finished) {
              void invoke<boolean>("cancel_execute_command", { executionId }).catch(() => false);
            }
          };
          // Wait for native registration so a cancel cannot overtake the start IPC.
          const ready = new Channel<null>();
          ready.onmessage = () => {
            registered = true;
            if (signal?.aborted) cancelOnAbort();
          };
          signal?.addEventListener("abort", cancelOnAbort, { once: true });
          try {
            const response = await invoke<ShellResult>(method, {
              input: { command, cwd, shellPath, timeoutMs: 120_000, executionId, ...options },
              ready,
            });
            if (response.cancelled) {
              const status = method === "shell_session_exec"
                ? "持久 Shell 已收到中断请求，旧会话不再复用"
                : "当前 Shell 执行进程已终止";
              throw new ToolOutcomeUnknownError(`${status}；命令启动的后台子进程和已发生的副作用仍需核对。`);
            }
            return response;
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            if (detail === "OMNI_SHELL_NOT_DISPATCHED") throw new ToolNotDispatchedError();
            if (detail.startsWith("OMNI_SHELL_OUTCOME_UNKNOWN:") ||
                (signal?.aborted && !(error instanceof ToolOutcomeUnknownError))) {
              throw new ToolOutcomeUnknownError();
            }
            throw error;
          } finally {
            finished = true;
            signal?.removeEventListener("abort", cancelOnAbort);
          }
        };

        let result: ShellResult;
        if (sandboxEnabled) {
          result = await executeShell("execute_command", { sandboxMode: effectiveSandboxMode });
        } else {
          try {
            result = await executeShell("shell_session_exec", { sessionId });
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            // Only fall back when native confirmed the user command never reached the PTY.
            if (!detail.startsWith("OMNI_SHELL_SESSION_UNAVAILABLE:")) throw error;
            result = await executeShell("execute_command", { sandboxMode: "danger-full-access" });
          }
        }

        if (result.denied) {
          return {
            ok: true,
            outputText:
              `[sandbox: file access denied under ${effectiveSandboxMode} mode]\n` +
              `${withClipNote(result.output)}\n` +
              "这是文件权限拒绝。若命令确实需要更宽访问，请在重试时传入 sandbox_permissions 和一句 justification；不得绕过沙箱改用其他写入方式。",
            data: {
              exitCode: result.exitCode,
              timedOut: result.timedOut,
              shellReset: result.shellReset ?? false,
              denied: true,
              enforcement: result.enforcement ?? "partial",
            },
          };
        }

        const resetPrefix = result.shellReset
          ? "（持久 shell 已自动重置：旧会话已失效，本次在全新会话中执行，cwd/环境变量回到初始状态）\n"
          : "";
        if (result.timedOut) {
          if (signal?.aborted) throw new ToolOutcomeUnknownError();
          const note =
            typeof result.shellReset === "boolean"
              ? '（命令超时，持久会话仍存活；长命令可在末尾加 " &" 转后台，稍后用 echo $! / jobs 查询）'
              : "（命令超时，已被终止）";
          return {
            ok: true,
            outputText: `${resetPrefix}${note}\n${withClipNote(result.output)}`,
            data: {
              exitCode: result.exitCode,
              timedOut: true,
              shellReset: result.shellReset ?? false,
              enforcement: result.enforcement,
            },
          };
        }
        if (result.exitCode !== 0) {
          // 方案C：识别「命令未找到」类报错，附加改用引导，减少模型在 Windows 下无效重试。
          const missing = missingCommandFrom(result.output);
          const hint = missing ? buildMissingCommandHint(missing) : "";
          return {
            ok: true,
            outputText: `${resetPrefix}（退出码 ${result.exitCode}）\n${withClipNote(result.output)}${hint}`,
            data: {
              exitCode: result.exitCode,
              shellReset: result.shellReset ?? false,
              enforcement: result.enforcement,
            },
          };
        }
        return {
          ok: true,
          outputText: `${resetPrefix}${withClipNote(result.output) || "（命令执行成功，无输出）"}`,
          data: {
            exitCode: 0,
            shellReset: result.shellReset ?? false,
            enforcement: result.enforcement,
          },
        };
      } catch (error) {
        if (error instanceof ToolNotDispatchedError || error instanceof ToolOutcomeUnknownError) throw error;
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });

  return registry;
}

/**
 * 有哪些 `/命令` **真的有本地执行器**（用户手敲斜杠命令能直接执行的那些）。
 *
 * 判据不写死清单，而是拿一份「空 runtime」真把注册表建一遍再问它 —— 注册只把 runtime
 * 捕获进 execute / confirm 闭包，**构建期不读它**（已逐处核对）。万一将来有人在构建期读，
 * 下面的 Proxy 会当场抛错，而不是静默给出一份错的清单。
 *
 * 为什么需要这个判据：斜杠补全的数据源是「全部工具 manifest」（25 个），而其中 `agent`
 * 没有本地执行器 —— 它由模型 function calling 触发（`useChatRuntime` 对
 * `toolCall.name === "agent"` 特判走 `runSubAgent`）。把它放进补全，用户敲出来的是一句
 * 「暂不支持命令：/agent」；所以补全与解析都必须过这道判据。
 */
let localSlashCommandNames: Set<string> | null = null;

const INTROSPECTION_RUNTIME = new Proxy({} as LocalToolRuntime, {
  get(_target, property) {
    throw new Error(
      `构建本地命令清单时不应读取 runtime.${String(property)}：注册只允许把 runtime 捕获进 execute 闭包。`
    );
  },
});

export function isLocalSlashCommand(command: string): boolean {
  if (!localSlashCommandNames) {
    localSlashCommandNames = new Set(
      createLocalToolRegistry(INTROSPECTION_RUNTIME)
        .list()
        .map((tool) => tool.command)
    );
  }
  return localSlashCommandNames.has(command);
}

export async function executeLocalTool(
  runtime: LocalToolRuntime,
  command: {
    command: string;
    args: string;
    /** 未经变换的原始入参对象（仅模型 function calling 路径提供）；缺省表示不做 schema 校验。 */
    rawObject?: Record<string, unknown> | null;
  },
): Promise<ToolExecutionResult | void> {
  checkToolDispatch(runtime.confirmationScope?.signal);
  const registry = createLocalToolRegistry(runtime);
  const tool = registry.get(command.command);
  if (!tool) {
    return { ok: false, error: `暂不支持命令：${command.command}` };
  }

  if (
    runtime.activeProject &&
    !ALWAYS_ALLOWED_LOCAL_TOOL_ID_SET.has(tool.id) &&
    !runtime.activeProject.allowedToolIds.includes(tool.id)
  ) {
    return { ok: false, error: `当前项目未启用工具：${tool.title}` };
  }

  // 参数校验门：用下发给模型的**同一份** schema 校验入参，
  // 缺必填 / 类型严重不符时直接回填错误、不进工具（对齐 codex parse_arguments 的失败回填）。
  // 用的是**未经上游拆包**的 rawObject；斜杠命令路径不传该字段，因此不校验，保持原有友好提示。
  const manifest = getToolManifestById(tool.id);
  const argsError = validateToolArgs(manifest?.parameters, command.rawObject);
  if (argsError) {
    return { ok: false, error: `${tool.title}：${argsError}` };
  }

  checkToolDispatch(runtime.confirmationScope?.signal);
  return registry.execute(command, {
    activeChatId: runtime.activeChatId,
    confirmationScope: runtime.confirmationScope,
    chatSessions: runtime.searchChatSessions(""),
  });
}
