import type {
  AgentHostTurnMetadata,
  ChatAttachment,
  ChatStep,
  ChatToolCallResult,
  ContextUsageAnchor,
  Message,
  SkillUsageRecord,
  TokenUsage,
} from "../adapters/types";
import type { KnowledgeContextResult } from "./knowledgeTypes";
import type { CompactionTrace } from "./compactionTrace";
import type { WorkspaceChangesSummary } from "./fileDiff";
import type { PermissionMode } from "./permissionMode";

export type { ChatAttachment, ChatStep, ChatToolCallResult, SkillUsageRecord };

export type ChatUsagePreferences = {
  enableStreaming: boolean;
  temperature: number;
  maxOutputTokens: number;
  reasoningEffort?: import("../adapters/reasoningEfforts").ReasoningEffort;
  /**
   * 省算力压缩：开启后上下文溢出时跳过 LLM 摘要、直接丢弃最旧历史（TokenBudget 滑动窗口），
   * 用上下文损失换算力。缺省 false（保真摘要）。
   */
  costSaverCompaction?: boolean;
};

export type PersonaStyle =
  | "default"
  | "professional"
  | "friendly"
  | "direct"
  | "creative"
  | "efficient"
  | "snarky"
  | "socratic";

export type PersonaConfig = {
  style: PersonaStyle;
  customInstruction: string;
  userName: string;
  assistantName: string;
  personaDescription: string;
  longTermMemory: string;
  /** 来自 AGENTS.md / AGENTS.override.md 的自由格式指令内容（仿 codex / deepseek 的指令文件约定）。 */
  agentsMd: string;
};

export type ChatUsageStats = {
  requestCount: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  totalCostUsd: number;
  lastModel: string | null;
  lastUsedAt: number | null;
  hasEstimatedUsage: boolean;
  /** 累计工具调用轮数（无工具对话为 0） */
  toolRounds: number;
};

export type ProjectKind = "basic" | "custom";

export type ProjectMemoryScope = "off" | "session" | "project";

export type ProjectDraft = {
  title?: string;
  description?: string;
  workspacePath?: string;
  groupName?: string | null;
  avatarType?: "emoji" | "image";
  avatarValue?: string;
  systemPrompt?: string;
  defaultModelId?: string | null;
  knowledgeCollectionId?: string | null;
  allowedToolIds?: string[];
  /** Legacy fields are still read for stored spaces but no longer narrow enabled capabilities. */
  allowedSkillIds?: string[];
  allowedConnectorIds?: string[];
  boundExpertIds?: string[];
  memoryScope?: ProjectMemoryScope;
};

export type Project = {
  id: string;
  kind: ProjectKind;
  title: string;
  description: string;
  workspacePath: string;
  groupName?: string | null;
  avatarType?: "emoji" | "image";
  avatarValue?: string;
  systemPrompt?: string;
  defaultModelId?: string | null;
  knowledgeCollectionId?: string | null;
  allowedToolIds: string[];
  allowedSkillIds: string[];
  /** Legacy per-space capability fields; enabled capabilities now come from the extension registry. */
  allowedConnectorIds?: string[];
  boundExpertIds?: string[];
  memoryScope: ProjectMemoryScope;
  createdAt: number;
  updatedAt: number;
};

export type SessionSummaryRecord = {
  sessionId: string;
  projectId?: string | null;
  title: string;
  summary: string;
  updatedAt: number;
};

export type ProjectMemorySourceType = "auto" | "manual" | "command" | "legacy";

export type ProjectMemoryRecord = {
  id: string;
  projectId: string;
  content: string;
  sourceSessionId?: string | null;
  sourceType?: ProjectMemorySourceType;
  createdAt: number;
  updatedAt: number;
};

export type SuggestedProjectMemory = {
  content: string;
  reason?: string | null;
};

export type SuggestedPersonaUpdate = {
  field: "userName" | "assistantName" | "personaDescription" | "longTermMemory";
  content: string;
  reason?: string | null;
  confidence?: number;
};

export type SuggestedSessionSummary = {
  title?: string | null;
  summary: string;
};

export type UserPreferenceRecord = {
  key: string;
  value: string;
  updatedAt: number;
};

export type ScheduledTaskRecord = {
  id: string;
  title: string;
  prompt: string;
  /** Frozen model selected when the task is saved; absent only on legacy tasks. */
  modelId?: string;
  /** Project identity used by future run sessions; absent on legacy tasks. */
  projectId?: string;
  /** Permission mode frozen when the task is saved; absent only on legacy tasks. */
  permissionMode?: PermissionMode;
  cron: string;
  target: "desktop" | "notification" | "session";
  sessionId?: string | null;
  /** 定时会话固定使用的能力资源；未设置的类别沿用项目默认配置。 */
  skillIds?: string[];
  knowledgeCollectionId?: string | null;
  knowledgeCollectionName?: string | null;
  expertId?: string | null;
  expertName?: string | null;
  /** 已选 MCP 连接器 ID；空数组表示本任务不允许使用 MCP 连接器。 */
  connectorIds?: string[];
  enabled: boolean;
  /** 到期时间戳（ms）。单次任务触发或到达该时间后不再运行；长期任务为空。 */
  expiresAt?: number | null;
  lastRunAt?: number | null;
  createdAt: number;
  updatedAt: number;
};

export type ChatSession = {
  id: string;
  projectId: string;
  title: string;
  messages: Message[];
  /** 会话压缩轨迹（最多保留最近 20 条）；只记元数据，不保存被压缩正文。 */
  compactionTraces?: CompactionTrace[];
  pinned?: boolean;
  favorite?: boolean;
  createdAt: number;
  updatedAt: number;
  usage: ChatUsageStats;
  /** 会话固化的工作目录（effective workspace）。与 codex 一致：即使未显式绑定工作空间，
   *  也会落盘为一个兜底目录，保证「永远有 cwd」。空字符串表示尚未固化（落盘时由 Rust 补全）。 */
  workspacePath?: string;
  /** 首次召唤的专家快照；绑定后该会话后续消息持续使用同一专家配置。 */
  expertBinding?: {
    id: string;
    name: string;
    templatePrompt?: string;
    instruction?: string;
    defaultSkillIds?: string[];
  };
  /** 从已完成 Host 轮次复制的分支来源；不承诺回滚共享工作区或重放旧工具。 */
  forkedFrom?: {
    sessionId: string;
    throughSeq: number;
    turn: number;
  };
};

export type ChatExecutionResult = {
  content: string;
  model: string;
  usage: TokenUsage;
  estimated: boolean;
  costUsd: number;
  /** 本轮是否启用了用户画像自动补充协议；未显式设置时按兼容旧结果处理。 */
  personaExtractionEnabled?: boolean;
  /** 最近一次成功模型请求的上下文锚点；工具轮询等无法映射到持久化会话时为空。 */
  contextSample?: ContextUsageAnchor;
  knowledgeContext?: KnowledgeContextResult | null;
  /** 技能证据四态：目录可见与实际加载/显式调用/失败分开记录。 */
  skillUsage?: SkillUsageRecord[];
  /** 本轮压缩轨迹；供结果层和 UI 审计。 */
  compactionTraces?: CompactionTrace[];
  suggestedMemories?: SuggestedProjectMemory[];
  suggestedSummary?: SuggestedSessionSummary | null;
  suggestedPersonaUpdates?: SuggestedPersonaUpdate[];
  /** 推理模型的思考链全文（如 R1 / Gemini 2.5 thinking） */
  reasoning?: string;
  /** 工具循环实际执行轮数（无工具时为 0） */
  toolRounds?: number;
  /** 工具循环内全部步骤的结果汇总（按轮次/调用顺序），挂到 assistant 消息用于 UI 思考块 */
  toolCallResults?: ChatToolCallResult[];
  /** 工具循环内按轮交错的 steps 流（reasoning 段 + 工具步骤）；存在时 UI 优先按 steps 渲染 */
  steps?: ChatStep[];
  /** Agent Host 按本轮起止工作区快照计算出的净变更。 */
  workspaceChanges?: WorkspaceChangesSummary;
  /** Time spent receiving model output across all model rounds; excludes tool execution gaps. */
  generationDurationMs?: number;
  /** End-to-end model request wall time across all rounds, including TTFT. */
  modelDurationMs?: number;
  /** End-to-end Turn wall time, including model requests and tool execution gaps. */
  turnDurationMs?: number;
  /** Summed request-start-to-first-token latency across streamed rounds. */
  ttftDurationMs?: number;
  /** Number of streamed rounds that supplied a measurable TTFT sample. */
  ttftSamples?: number;
  /** Durable Host turn identity when this result came from the Agent Host. */
  agentHost?: AgentHostTurnMetadata;
  /** Persisted Host responses when a UI task admits extra inputs or spans multiple turns. */
  agentHostTurnReplies?: Array<{
    turn: number;
    promptIds: string[];
    message: Message;
  }>;
};

export type ComposerFollowUp = {
  id: string;
  mode: "steer" | "followup";
  deliveryMode?: "steer" | "followup";
  message: Message;
  admitted?: boolean;
  ready?: boolean;
};

export type ComposerQueueAction = { kind: "edit"; content: string } | { kind: "steer" };

export type ChatSendOptions = {
  /** How to route a message submitted while an Agent Host turn is active. */
  generationInputMode?: "steer" | "followup";
  hiddenContext?: string;
  permissionDraftScope?: string;
  planMode?: boolean;
  knowledgeCollectionId?: string | null;
  knowledgeCollectionName?: string | null;
  /** 本次对话指定专家（@专家角色切换）：用专家提示词/工具/技能集驱动本轮 */
  expertId?: string | null;
  expertName?: string | null;
  /** 本轮显式选择的专家团。 */
  expertTeamId?: string | null;
  expertTeamName?: string | null;
  /** 本次输入使用的技能/工具模式 */
  selectedMode?: { kind: "skill" | "tool"; command: string; name: string } | null;
  /** 本次发送附带的本地文件（绝对路径引用，不内联内容） */
  attachments?: ChatAttachment[];
  /** 本次显式引用的历史会话消息；由发送层转成只读上下文与消息元数据。 */
  sessionMessageReferences?: import("./sessionMessageReference").SessionMessageReference[];
};
