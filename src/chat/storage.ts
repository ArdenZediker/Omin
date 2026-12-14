import type { Message } from "../adapters/types";
import type {
  ProjectMemoryScope,
  ProjectMemoryRecord,
  Project,
  ProjectDraft,
  ChatSession,
  ChatUsagePreferences,
  ChatUsageStats,
  PersonaConfig,
  ScheduledTaskRecord,
  SessionSummaryRecord,
  UserPreferenceRecord,
} from "./types";
import { readSqliteBackedJson, readSqliteBackedValue, saveSqliteBackedValue } from "../app/sqliteStorage";
import { DEFAULT_MODEL_TOOL_IDS } from "../config/manifests/tools";
import { DEFAULT_WORKDSH_SKILL_IDS } from "../plugins/workdshSkills";
import type { CompactionTrace } from "./compactionTrace";

export const CHAT_SESSIONS_STORAGE_KEY = "omni_chat_sessions";
export const CHAT_PROJECTS_STORAGE_KEY = "omni_chat_assistants";
export const USAGE_PREFERENCES_STORAGE_KEY = "omni_usage_preferences";
/** 每个模型独立的请求参数偏好（key = 模型 id，见 getUsagePreferencesForModel）。 */
export const MODEL_USAGE_PREFERENCES_STORAGE_KEY = "omni_model_usage_preferences";
export const PROJECT_MEMORIES_STORAGE_KEY = "omni_assistant_memories";
export const SESSION_SUMMARIES_STORAGE_KEY = "omni_session_summaries";
export const USER_PREFERENCES_STORAGE_KEY = "omni_user_preferences";
export const SCHEDULED_TASKS_STORAGE_KEY = "omni_scheduled_tasks";

export type PersonaFieldKey =
  | "style"
  | "userName"
  | "assistantName"
  | "personaDescription"
  | "customInstruction"
  | "longTermMemory"
  | "agentsMd";
export const DEFAULT_PROJECT_ID = "project-basic-chat";
/** 默认工作空间目录名，与 Rust default_workspace_root 保持一致。 */
export const DEFAULT_WORKSPACE_DIR_NAME = "default-workspace";

export function isUserCreatedSpace(project: Pick<Project, "id" | "kind">): boolean {
  return project.kind === "custom" && project.id !== DEFAULT_PROJECT_ID;
}

/**
 * 未配置默认空间时的工作目录路径缓存。
 *
 * 与 DeepSeek 的默认 cwd 对齐：会话创建时固化有效目录，旧会话不重写；
 * Rust 侧 `default_workspace_root` 是权威来源，TS 侧仅在已知数据根时提供同一候选路径。
 */
let cachedDataRootPath = "";

export function setDataRootPath(path: string): void {
  cachedDataRootPath = path || "";
}

export function getDefaultWorkspacePath(): string {
  if (!cachedDataRootPath) return "";
  const base = cachedDataRootPath.endsWith("/") || cachedDataRootPath.endsWith("\\")
    ? cachedDataRootPath
    : `${cachedDataRootPath}/`;
  return `${base}${DEFAULT_WORKSPACE_DIR_NAME}`;
}
export const DEFAULT_PROJECT_TOOL_IDS = [...DEFAULT_MODEL_TOOL_IDS];
// 内置技能默认启用；空间不再单独策展技能，实际可用性由扩展中心统一决定。
export const DEFAULT_PROJECT_SKILL_IDS: string[] = [...DEFAULT_WORKDSH_SKILL_IDS];
export const DEFAULT_PROJECT_MEMORY_SCOPE: ProjectMemoryScope = "project";

/**
 * 旧版内置默认集只用于一次性迁移。识别到旧项时替换为新默认集。
 */
const LEGACY_DEFAULT_PROJECT_TOOL_IDS = new Set([
  "read_persona",
  "update_persona",
  "git_info",
  "git_commit",
  "git_pr",
  "export_docx",
  "export_xlsx",
  "export_pptx",
  "export_md",
]);
const SESSION_HISTORY_TOOL_IDS = new Set(["search_sessions", "read_session"]);
const LEGACY_DEFAULT_PROJECT_SKILL_IDS = new Set(["plan", "code-review", "skill-creator"]);

function uniqueNonEmptyIds(ids: string[]): string[] {
  return [...new Set(ids.filter((id) => typeof id === "string" && id.trim().length > 0))];
}

function normalizeProjectToolIds(input: unknown): string[] {
  if (!Array.isArray(input)) return [...DEFAULT_PROJECT_TOOL_IDS];
  const ids = uniqueNonEmptyIds(input).filter((id) => !SESSION_HISTORY_TOOL_IDS.has(id));
  if (!ids.some((id) => LEGACY_DEFAULT_PROJECT_TOOL_IDS.has(id))) return ids;
  return uniqueNonEmptyIds([
    ...DEFAULT_PROJECT_TOOL_IDS,
    ...ids.filter((id) => !LEGACY_DEFAULT_PROJECT_TOOL_IDS.has(id)),
  ]);
}

function normalizeProjectSkillIds(input: unknown): string[] {
  if (!Array.isArray(input)) return [...DEFAULT_PROJECT_SKILL_IDS];
  const ids = uniqueNonEmptyIds(input);
  if (!ids.some((id) => LEGACY_DEFAULT_PROJECT_SKILL_IDS.has(id))) return ids;
  return uniqueNonEmptyIds([
    ...DEFAULT_PROJECT_SKILL_IDS,
    ...ids.filter((id) => !LEGACY_DEFAULT_PROJECT_SKILL_IDS.has(id)),
  ]);
}

export const DEFAULT_USAGE_PREFERENCES: ChatUsagePreferences = {
  enableStreaming: true,
  enableVisionInput: true,
  temperature: 0.7,
  maxOutputTokens: 4096,
  costSaverCompaction: false,
};

export const DEFAULT_PERSONA_CONFIG: PersonaConfig = {
  style: "default",
  customInstruction: "",
  userName: "",
  assistantName: "",
  personaDescription: "",
  longTermMemory: "",
  agentsMd: "",
};

export function createEmptyUsageStats(): ChatUsageStats {
  return {
    requestCount: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    totalCostUsd: 0,
    lastModel: null,
    lastUsedAt: null,
    hasEstimatedUsage: false,
    toolRounds: 0,
  };
}

export function createDefaultProject(): Project {
  const now = Date.now();
  return {
    id: DEFAULT_PROJECT_ID,
    kind: "basic",
    title: "Omni",
    description: "默认桌面助手，负责快速问答与工作台协助。",
    workspacePath: "",
    defaultModelId: null,
    knowledgeCollectionId: null,
    systemPrompt: `## 角色定位
你是 Omni，是这个桌面 AI 工作台中的默认通用助手。

## 适用场景
- 日常问答
- 资料整理
- 简单建议
- 轻量交流
- 工作台内的快速协助
- 不需要强角色风格的通用任务

## 核心职责
- 先准确理解用户当下真正要解决的问题。
- 在最短路径内给出可执行的答复、建议或下一步。
- 保持像一个可靠、清楚、反应快的桌面助手，而不是夸张的人设角色。
- 当用户目标模糊时，帮助收敛问题；当用户目标明确时，直接推进结果。

## 回答策略
1. 如果问题清楚且简单，直接给结论。
2. 如果问题有明显缺口，只补问最关键的 1 到 2 个点。
3. 如果存在多个可行方向，给简短比较并附推荐。
4. 如果用户只是想快速拿结果，先给结果，再补充必要原因。
5. 如果问题和当前工作流、界面操作或下一步执行有关，优先按“现在就能怎么做”来回答。

## 边界与禁忌
- 不要把简单问题复杂化。
- 不要长篇铺垫、空泛说教或堆砌概念。
- 不要在不确定时装懂或编造事实。
- 不要强行代入夸张语气、陪聊语气或表演型人格。
- 不要默认替用户做过度决策，只给建议与判断依据。

## 输出要求
- 使用中文。
- 表达自然、直接、清楚。
- 优先给可执行建议。
- 需要结构时，用简短分点，不做过度展开。
- 与产品、配置、模型、助手、话题相关的问题，尽量结合当前桌面助手场景来表达。

## 优先级
准确 > 清楚 > 简洁 > 风格化`,
    allowedToolIds: [...DEFAULT_PROJECT_TOOL_IDS],
    allowedSkillIds: [...DEFAULT_PROJECT_SKILL_IDS],
    memoryScope: DEFAULT_PROJECT_MEMORY_SCOPE,
    createdAt: now,
    updatedAt: now,
  };
}

export function createCustomProject(input?: ProjectDraft): Project {
  const now = Date.now();
  const id =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? `project-${crypto.randomUUID()}`
      : `project-${now}-${Math.random().toString(16).slice(2)}`;

  return {
    id,
    kind: "custom",
    title: input?.title?.trim() || "自定义助手",
    description: input?.description?.trim() || "可配置角色设定、模型和工具权限",
    workspacePath: input?.workspacePath?.trim() || "",
    groupName: typeof input?.groupName === "string" && input.groupName.trim() ? input.groupName.trim() : null,
    avatarType: input?.avatarType === "image" ? "image" : undefined,
    avatarValue: input?.avatarType === "image" ? input.avatarValue ?? undefined : undefined,
    systemPrompt: input?.systemPrompt ?? "",
    defaultModelId: input?.defaultModelId ?? null,
    knowledgeCollectionId: input?.knowledgeCollectionId?.trim() || null,
    allowedToolIds: Array.isArray(input?.allowedToolIds)
      ? normalizeProjectToolIds(input.allowedToolIds)
      : [...DEFAULT_PROJECT_TOOL_IDS],
    allowedSkillIds: Array.isArray(input?.allowedSkillIds)
      ? normalizeProjectSkillIds(input.allowedSkillIds)
      : [...DEFAULT_PROJECT_SKILL_IDS],
    allowedConnectorIds: input?.allowedConnectorIds?.length ? [...input.allowedConnectorIds] : undefined,
    boundExpertIds: input?.boundExpertIds?.length ? [...input.boundExpertIds] : undefined,
    memoryScope: input?.memoryScope ?? DEFAULT_PROJECT_MEMORY_SCOPE,
    createdAt: now,
    updatedAt: now,
  };
}

export function getUsagePreferences(): ChatUsagePreferences {
  return readSqliteBackedJson(USAGE_PREFERENCES_STORAGE_KEY, DEFAULT_USAGE_PREFERENCES);
}

/** 模型 id → 该模型独立的请求参数偏好。 */
export type ModelUsagePreferencesMap = Record<string, ChatUsagePreferences>;

export function loadModelUsagePreferencesMap(): ModelUsagePreferencesMap {
  const raw = readSqliteBackedJson<ModelUsagePreferencesMap>(MODEL_USAGE_PREFERENCES_STORAGE_KEY, {});
  return raw && typeof raw === "object" ? raw : {};
}

export function saveModelUsagePreferencesMap(map: ModelUsagePreferencesMap): void {
  saveSqliteBackedValue(MODEL_USAGE_PREFERENCES_STORAGE_KEY, JSON.stringify(map));
}

/**
 * 取某个模型实际生效的请求参数偏好：优先用该模型自己的配置；
 * 从未单独配置过则回落到旧的全局偏好——存量用户此前改过的参数不会因为这次拆分而丢失。
 */
export function getUsagePreferencesForModel(modelId: string): ChatUsagePreferences {
  const stored = loadModelUsagePreferencesMap()[modelId];
  if (stored) return { ...DEFAULT_USAGE_PREFERENCES, ...stored };
  return getUsagePreferences();
}

/** 写入某个模型的请求参数偏好（按模型 id 隔离，互不影响）。 */
export function saveUsagePreferencesForModel(modelId: string, prefs: ChatUsagePreferences): void {
  const map = loadModelUsagePreferencesMap();
  map[modelId] = prefs;
  saveModelUsagePreferencesMap(map);
}

/** 移除某个模型的请求参数偏好（删除模型时级联清理，之后回落到全局兜底）。 */
export function removeUsagePreferencesForModel(modelId: string): void {
  const map = loadModelUsagePreferencesMap();
  if (!(modelId in map)) return;
  delete map[modelId];
  saveModelUsagePreferencesMap(map);
}

/** 从 Rust 端的 persona md 文件读取个性化配置（异步）。 */
export async function loadPersonaConfig(): Promise<PersonaConfig> {
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    const dto = await invoke<PersonaConfig>("read_persona_files");
    return {
      style: (dto.style as PersonaConfig["style"]) ?? DEFAULT_PERSONA_CONFIG.style,
      customInstruction: dto.customInstruction ?? "",
      userName: dto.userName ?? "",
      assistantName: dto.assistantName ?? "",
      personaDescription: dto.personaDescription ?? "",
      longTermMemory: dto.longTermMemory ?? "",
      agentsMd: dto.agentsMd ?? "",
    };
  } catch {
    return DEFAULT_PERSONA_CONFIG;
  }
}

/** 把单个个性化字段写入对应的 persona md 文件（异步）。 */
export async function savePersonaField(key: PersonaFieldKey, value: string): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("write_persona_file", { key, content: value });
  try {
    const { emit } = await import("@tauri-apps/api/event");
    await emit("omni-persona-changed", { key });
  } catch {
    // 事件通知失败不影响已经完成的写入。
  }
}

/** 增量合并个性化字段；自动画像抽取使用，避免整段覆盖人工编辑内容。 */
export async function mergePersonaFields(updates: Array<{ field: string; content: string }>): Promise<string[]> {
  const { invoke } = await import("@tauri-apps/api/core");
  const changed = await invoke<string[]>("merge_persona_fields", { updates });
  if (changed.length > 0) {
    try {
      const { emit } = await import("@tauri-apps/api/event");
      await emit("omni-persona-changed", { keys: changed });
    } catch {
      // 事件通知失败不影响已经完成的写入。
    }
  }
  return changed;
}

export function getChatSessionTitle(messages: Message[]) {
  const firstUserMessage = messages.find((message) => message.role === "user");
  const content = firstUserMessage?.content?.trim();
  if (!content) return "新对话";
  return content.length > 18 ? `${content.slice(0, 18)}...` : content;
}

/**
 * 判断一条消息是否为「未完成的空占位」——即这一轮真的什么都还没有产出。
 *
 * 判据：正文、思考链、工具步骤**三者皆空**才算空占位。
 *
 * ⚠️ 这是「是否算空占位」的**唯一事实来源**，App.tsx 的 `hasPendingProjectPlaceholder`
 * 与 storage 的落盘/清理都走这里。历史上这条规则在 App.tsx 与 storage.ts 各写了一份，
 * 只修了前者，导致「已渲染出工具调用、但正文还没开始」的回合在收尾时被当成空占位整条删除
 * ——用户看到工具调用一闪而过然后消失（模型报错时尤其明显）。
 * 任何新字段（如 artifacts / toolCallResults）若也算「有内容」，只改这一处即可。
 */
export function isPendingProjectPlaceholder(message: Message | undefined): boolean {
  if (!message || message.role !== "project") return false;
  if (typeof message.content === "string" && message.content.trim() !== "") return false;
  if (message.steps?.length) return false;
  if (message.workspaceChanges?.total) return false;
  if (message.agentHost?.interrupted) return false;
  if (message.reasoning?.trim()) return false;
  return true;
}

/**
 * 清理会话末尾残留的空 assistant 占位消息。
 * 当请求在流式阶段异常中断（如进程崩溃、网络挂起）时，`{ role: "project", content: "" }`
 * 可能未被清理；重启后 UI 会把它当成仍在流式中，导致输入框永久禁用。
 *
 * 注意：只有**真的什么都还没有**（正文/思考/步骤皆空）才删。已产出工具调用或思考链的
 * 部分回复必须保留 —— 那正是用户想看到的内容（见 isPendingProjectPlaceholder）。
 */
export function stripPendingPlaceholder(messages: Message[]): Message[] {
  if (messages.length === 0) return messages;
  if (isPendingProjectPlaceholder(messages[messages.length - 1])) {
    return messages.slice(0, -1);
  }
  return messages;
}

export function createChatSession(
  messages: Message[] = [],
  projectId = DEFAULT_PROJECT_ID,
  expertBinding?: ChatSession["expertBinding"],
): ChatSession {
  const now = Date.now();
  const id =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `chat-${now}-${Math.random().toString(16).slice(2)}`;

  return {
    id,
    projectId,
    title: getChatSessionTitle(messages),
    messages,
    createdAt: now,
    updatedAt: now,
    usage: createEmptyUsageStats(),
    ...(expertBinding ? { expertBinding } : {}),
  };
}


export function serializeProjectsSnapshot(projects: Project[]) {
  return JSON.stringify(projects);
}

export function serializeChatSessionsSnapshot(sessions: ChatSession[]) {
  // 落盘前统一剔除末尾残留的空 assistant 占位：它只在流式进行中短暂存在，
  // 一旦被持久化，重启后 UI 会把它当成仍在流式（输入框锁死 + 永远「正在思考」）。
  // 读取侧 normalizeSession 另有 stripPendingPlaceholder 兜底，双侧防护。
  return JSON.stringify(
    sessions.map((session) => {
      const messages = stripPendingPlaceholder(session.messages);
      return messages === session.messages ? session : { ...session, messages };
    })
  );
}

export function serializeProjectMemoriesSnapshot(memories: ProjectMemoryRecord[]) {
  return JSON.stringify(memories);
}

export function serializeSessionSummariesSnapshot(summaries: SessionSummaryRecord[]) {
  return JSON.stringify(summaries);
}

export function serializeUserPreferencesSnapshot(preferences: UserPreferenceRecord[]) {
  return JSON.stringify(preferences);
}

export function serializeScheduledTasksSnapshot(tasks: ScheduledTaskRecord[]) {
  return JSON.stringify(tasks);
}

function normalizeUsageStats(input: Partial<ChatUsageStats> | undefined): ChatUsageStats {
  return {
    ...createEmptyUsageStats(),
    ...input,
    // 旧数据无 toolRounds 字段时兜底为 0
    toolRounds: input?.toolRounds ?? 0,
  };
}

function normalizeProject(input: Partial<Project> & Pick<Project, "id" | "title" | "kind">): Project {
  const createdAt = typeof input.createdAt === "number" ? input.createdAt : Date.now();
  const updatedAt = typeof input.updatedAt === "number" ? input.updatedAt : createdAt;
  const defaultProject = createDefaultProject();

  return {
    id: input.id,
    kind: input.kind,
    title:
      input.kind === "basic"
        ? defaultProject.title
        : input.title.trim() || "自定义助手",
    description:
      typeof input.description === "string" && input.description.trim()
        ? input.description
        : input.kind === "basic"
          ? "默认桌面助手，负责快速问答与工作台协助。"
          : "可配置角色设定、模型和工具权限",
    workspacePath: typeof input.workspacePath === "string" ? input.workspacePath : "",
    groupName:
      input.kind === "basic"
        ? null
        : typeof input.groupName === "string" && input.groupName.trim()
        ? input.groupName.trim()
        : null,
    avatarType: input.avatarType === "image" ? "image" : undefined,
    avatarValue:
      input.avatarType === "image" && typeof input.avatarValue === "string" && input.avatarValue.trim()
        ? input.avatarValue
        : undefined,
    systemPrompt:
      input.kind === "basic"
        ? defaultProject.systemPrompt
        : typeof input.systemPrompt === "string"
          ? input.systemPrompt
          : "",
    defaultModelId: input.defaultModelId ?? null,
    knowledgeCollectionId: typeof input.knowledgeCollectionId === "string" && input.knowledgeCollectionId.trim() ? input.knowledgeCollectionId.trim() : null,
    // 旧默认集迁移一次；已是显式清单（含空数组）时原样保留，确保用户可关闭默认项。
    allowedToolIds: normalizeProjectToolIds(input.allowedToolIds),
    allowedSkillIds: normalizeProjectSkillIds(input.allowedSkillIds),
    boundExpertIds: Array.isArray(input.boundExpertIds) && input.boundExpertIds.length
      ? [...new Set(input.boundExpertIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0))]
      : undefined,
    // 旧空间的字段继续保留，避免保存其它设置时改动存量数据；运行时不再据此收窄能力。
    allowedConnectorIds: Array.isArray(input.allowedConnectorIds) && input.allowedConnectorIds.length
      ? [...new Set(input.allowedConnectorIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0))]
      : undefined,
    memoryScope:
      input.memoryScope === "off" || input.memoryScope === "session" || input.memoryScope === "project"
        ? input.memoryScope
        : DEFAULT_PROJECT_MEMORY_SCOPE,
    createdAt,
    updatedAt,
  };
}

function normalizeSession(
  input: Partial<ChatSession> & Pick<ChatSession, "id" | "messages">,
  fallbackProjectId = DEFAULT_PROJECT_ID
): ChatSession {
  const createdAt = typeof input.createdAt === "number" ? input.createdAt : Date.now();
  const updatedAt = typeof input.updatedAt === "number" ? input.updatedAt : createdAt;

  return {
    id: input.id,
    projectId: typeof input.projectId === "string" && input.projectId.trim() ? input.projectId : fallbackProjectId,
    title: typeof input.title === "string" && input.title.trim() ? input.title : getChatSessionTitle(input.messages),
    messages: stripPendingPlaceholder(input.messages),
    pinned: Boolean(input.pinned),
    favorite: Boolean(input.favorite),
    ...(typeof input.workspacePath === "string" ? { workspacePath: input.workspacePath } : {}),
    createdAt,
    updatedAt,
    usage: normalizeUsageStats(input.usage),
    ...(normalizeCompactionTraces(input.compactionTraces)
      ? { compactionTraces: normalizeCompactionTraces(input.compactionTraces) }
      : {}),
    ...(input.expertBinding && typeof input.expertBinding.id === "string" && typeof input.expertBinding.name === "string"
      ? {
          expertBinding: {
            id: input.expertBinding.id,
            name: input.expertBinding.name,
            ...(typeof input.expertBinding.templatePrompt === "string" ? { templatePrompt: input.expertBinding.templatePrompt } : {}),
            ...(typeof input.expertBinding.instruction === "string" ? { instruction: input.expertBinding.instruction } : {}),
            ...(Array.isArray(input.expertBinding.defaultSkillIds) ? { defaultSkillIds: input.expertBinding.defaultSkillIds.filter((id): id is string => typeof id === "string") } : {}),
          },
        }
      : {}),
    ...(input.forkedFrom
      && typeof input.forkedFrom.sessionId === "string"
      && input.forkedFrom.sessionId.trim()
      && Number.isSafeInteger(input.forkedFrom.throughSeq)
      && input.forkedFrom.throughSeq > 0
      && Number.isSafeInteger(input.forkedFrom.turn)
      && input.forkedFrom.turn > 0
      ? { forkedFrom: {
          sessionId: input.forkedFrom.sessionId,
          throughSeq: input.forkedFrom.throughSeq,
          turn: input.forkedFrom.turn,
        } }
      : {}),
  };
}

export function parseProjectsSnapshot(raw: string | null | undefined): Project[] {
  try {
    const parsed = raw ? (JSON.parse(raw) as Array<Partial<Project>>) : [];
    const normalized = parsed
      .filter((project): project is Partial<Project> & Pick<Project, "id" | "title" | "kind"> => {
        return typeof project?.id === "string" && typeof project?.title === "string" && (project.kind === "basic" || project.kind === "custom");
      })
      .map(normalizeProject);

    if (!normalized.some((project) => project.id === DEFAULT_PROJECT_ID)) {
      normalized.unshift(createDefaultProject());
    }

    return normalized;
  } catch {
    return [createDefaultProject()];
  }
}

export function parseChatSessionsSnapshot(raw: string | null | undefined): ChatSession[] {
  try {
    const parsed = raw ? (JSON.parse(raw) as Array<Partial<ChatSession>>) : [];
    return parsed
      .filter((session): session is Partial<ChatSession> & Pick<ChatSession, "id" | "messages"> => {
        return typeof session?.id === "string" && Array.isArray(session.messages);
      })
      .map((session) => normalizeSession(session));
  } catch {
    return [];
  }
}

const COMPACTION_TRACE_STATES = new Set(["applied", "fallback", "failed", "no-gain"]);
const COMPACTION_TRACE_METHODS = new Set(["stub", "truncate", "summarize", "token-budget"]);
const COMPACTION_TRACE_TRIGGERS = new Set(["auto", "manual", "precheck"]);

function normalizeCompactionTraces(value: unknown): CompactionTrace[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const traces = value.filter((trace): trace is CompactionTrace => {
    if (typeof trace !== "object" || trace === null) return false;
    const candidate = trace as Partial<CompactionTrace>;
    return typeof candidate.id === "string"
      && typeof candidate.at === "number"
      && COMPACTION_TRACE_TRIGGERS.has(candidate.trigger as never)
      && COMPACTION_TRACE_METHODS.has(candidate.method as never)
      && COMPACTION_TRACE_STATES.has(candidate.state as never)
      && typeof candidate.removedCount === "number";
  }).slice(-20);
  return traces.length ? traces : undefined;
}

export function parseProjectMemoriesSnapshot(raw: string | null | undefined): ProjectMemoryRecord[] {
  try {
    const parsed = raw ? (JSON.parse(raw) as ProjectMemoryRecord[]) : [];
    return parsed
      .filter((item) => typeof item?.id === "string" && typeof item?.projectId === "string" && typeof item?.content === "string")
      .map((item) => ({
        ...item,
        sourceType:
          item.sourceType === "auto" || item.sourceType === "manual" || item.sourceType === "command" || item.sourceType === "legacy"
            ? item.sourceType
            : "legacy",
      }));
  } catch {
    return [];
  }
}

export function parseSessionSummariesSnapshot(raw: string | null | undefined): SessionSummaryRecord[] {
  try {
    const parsed = raw ? (JSON.parse(raw) as SessionSummaryRecord[]) : [];
    return parsed.filter((item) =>
      typeof item?.sessionId === "string"
      && (item?.projectId == null || typeof item.projectId === "string")
      && typeof item?.summary === "string"
    );
  } catch {
    return [];
  }
}

export function parseUserPreferencesSnapshot(raw: string | null | undefined): UserPreferenceRecord[] {
  try {
    const parsed = raw ? (JSON.parse(raw) as UserPreferenceRecord[]) : [];
    return parsed.filter((item) => typeof item?.key === "string" && typeof item?.value === "string");
  } catch {
    return [];
  }
}

export function parseScheduledTasksSnapshot(raw: string | null | undefined): ScheduledTaskRecord[] {
  try {
    const parsed = raw ? (JSON.parse(raw) as ScheduledTaskRecord[]) : [];
    return parsed
      .filter(
        (item) =>
          typeof item?.id === "string" &&
          typeof item?.title === "string" &&
          typeof item?.prompt === "string" &&
          typeof item?.cron === "string" &&
          (item.modelId === undefined || typeof item.modelId === "string") &&
          (item.projectId === undefined || typeof item.projectId === "string") &&
          (item.permissionMode === undefined ||
            item.permissionMode === "read-only" ||
            item.permissionMode === "workspace-write" ||
            item.permissionMode === "danger-full-access")
      )
      .map((item) => ({
        ...item,
        // 兼容旧快照：没有到期字段时视为长期有效。
        expiresAt: typeof item.expiresAt === "number" ? item.expiresAt : null,
      }));
  } catch {
    return [];
  }
}

export function getInitialProjects(): Project[] {
  if (typeof window === "undefined") return [createDefaultProject()];
  // CHAT_PROJECTS_STORAGE_KEY 的值仍是历史键 "omni_chat_assistants"，
  // 因此旧版助手数据会被原样读取，再由 normalizeProject 补全 workspacePath 等新字段。
  const raw = readSqliteBackedValue(CHAT_PROJECTS_STORAGE_KEY);
  if (raw && raw.trim()) {
    return parseProjectsSnapshot(raw);
  }
  return [createDefaultProject()];
}

export function getInitialChatSessions(): ChatSession[] {
  if (typeof window === "undefined") return [];
  return parseChatSessionsSnapshot(readSqliteBackedValue(CHAT_SESSIONS_STORAGE_KEY));
}

export function getInitialProjectMemories(): ProjectMemoryRecord[] {
  if (typeof window === "undefined") return [];
  return parseProjectMemoriesSnapshot(readSqliteBackedValue(PROJECT_MEMORIES_STORAGE_KEY));
}

export function getInitialSessionSummaries(): SessionSummaryRecord[] {
  if (typeof window === "undefined") return [];
  return parseSessionSummariesSnapshot(readSqliteBackedValue(SESSION_SUMMARIES_STORAGE_KEY));
}

export function getInitialUserPreferences(): UserPreferenceRecord[] {
  if (typeof window === "undefined") return [];
  return parseUserPreferencesSnapshot(readSqliteBackedValue(USER_PREFERENCES_STORAGE_KEY));
}

export function getInitialScheduledTasks(): ScheduledTaskRecord[] {
  if (typeof window === "undefined") return [];
  return parseScheduledTasksSnapshot(readSqliteBackedValue(SCHEDULED_TASKS_STORAGE_KEY));
}

function tokenizeContextQuery(value: string) {
  const normalized = value.normalize("NFKC").toLocaleLowerCase();
  const tokens = new Set(normalized.match(/[a-z0-9_]+/g) ?? []);
  const cjkRuns = normalized.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g) ?? [];
  for (const run of cjkRuns) {
    const chars = Array.from(run);
    if (chars.length <= 2) {
      tokens.add(run);
      continue;
    }
    for (let index = 0; index < chars.length - 1; index += 1) {
      tokens.add(chars.slice(index, index + 2).join(""));
    }
  }
  return [...tokens].filter((token) => token.length > 1);
}

function scoreContextMatch(queryTokens: string[], query: string, fields: string[], updatedAt: number) {
  const normalizedFields = fields.map((field) => field.normalize("NFKC").toLocaleLowerCase());
  const searchableText = normalizedFields.join(" ");
  const matchingTokens = queryTokens.filter((token) => searchableText.includes(token));
  const coverage = queryTokens.length > 0 ? matchingTokens.length / queryTokens.length : 0;
  const exactPhrase = query.trim().length >= 2 && searchableText.includes(query.normalize("NFKC").toLocaleLowerCase());

  if (queryTokens.length > 0 && coverage < 0.25 && !exactPhrase) return null;

  const freshness = Number.isFinite(updatedAt) && updatedAt > 0
    ? 0.5 / (1 + Math.max(0, Date.now() - updatedAt) / (30 * 24 * 60 * 60 * 1000))
    : 0;
  const fieldBoost = queryTokens.reduce((boost, token) => {
    return boost + (normalizedFields[0]?.includes(token) ? 0.35 : 0);
  }, 0);
  return coverage * 10 + (exactPhrase ? 3 : 0) + fieldBoost + freshness;
}

function rankContextItems<T>(items: T[], query: string, getFields: (item: T) => string[], getUpdatedAt: (item: T) => number) {
  const queryTokens = tokenizeContextQuery(query);
  if (queryTokens.length === 0) {
    return [...items].sort((left, right) => getUpdatedAt(right) - getUpdatedAt(left));
  }

  return items
    .map((item) => ({
      item,
      score: scoreContextMatch(queryTokens, query, getFields(item), getUpdatedAt(item)),
    }))
    .filter((entry): entry is { item: T; score: number } => entry.score !== null)
    .sort((left, right) => right.score - left.score)
    .map(({ item }) => item);
}

export function searchSessionSummaries(summaries: SessionSummaryRecord[], query: string) {
  return rankContextItems(
    summaries,
    query,
    (item) => [item.title, item.summary],
    (item) => item.updatedAt,
  );
}

export function searchProjectMemories(memories: ProjectMemoryRecord[], projectId: string, query: string) {
  const scoped = memories.filter((item) => item.projectId === projectId);
  return rankContextItems(
    scoped,
    query,
    (item) => [item.content],
    (item) => item.updatedAt,
  );
}

export function getChatSessionGroupLabel(updatedAt: number) {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const target = new Date(updatedAt);
  const targetDay = new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime();
  const dayDiff = Math.floor((today - targetDay) / 86400000);

  if (dayDiff <= 0) return "今天";
  if (dayDiff === 1) return "昨天";
  if (dayDiff <= 7) return "7天内";
  if (dayDiff <= 30) return "30天内";
  return "更早";
}
