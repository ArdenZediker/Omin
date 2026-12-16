import type { KnowledgeContextResult } from "../chat/knowledgeTypes";
import type { Artifact } from "../chat/artifacts";
import type { FileDiff, WorkspaceChangesSummary } from "../chat/fileDiff";
import type { ChatOptions, ReasoningEffort } from "./chatOptions";

// Omni - 多模型适配层
// 为所有 AI 模型提供统一接口

/**
 * 用户在输入框附带的本地文件（非图片类）。
 *
 * 图片走的是另一条通道：`Message.images`（base64 DataURL）直接内联进请求体交给
 * vision 模型。任意文件不能这么做——几十 MB 的 docx 塞进请求体既不现实也没必要，
 * 所以这里只记绝对路径，由模型按需调用 /read_file 读取。
 */
/**
 * 用户随消息附带的内联图片（base64 DataURL）。
 *
 * 与 ChatAttachment（非图片文件，只记绝对路径）不同，图片直接内联进请求体交给
 * vision 模型。任意文件不能这么做——几十 MB 的 docx 塞进请求体既不现实也没必要。
 *
 * offset 语义与 ChatAttachment.offset 完全一致：上传/粘贴瞬间按光标位置记录，
 * 渲染时把图片插到正文对应位置。缺省（undefined）视为 0，即排在正文最前面（兼容旧数据）。
 */
export interface ChatImage {
  /** base64 DataURL */
  src: string;
  /** 展示用文件名（可选，缺省时 UI 合成 image_N.png） */
  name?: string;
  /** 插入位置：该图片在消息正文（content）中的字符偏移量 */
  offset?: number;
}

export interface ChatAttachment {
  /** 本地绝对路径 */
  path: string;
  /** 展示用文件名 */
  name: string;
  /** 字节数；未知为 null */
  size: number | null;
  /**
   * 插入位置：该附件在消息正文（content）中的字符偏移量。
   *
   * 由输入框在上传/粘贴的瞬间按光标位置记录；渲染时按 offset 把正文切片，
   * 把附件 chip 插到对应位置（光标在文字前→chip 在前，光标在文字后→chip 在后）。
   * 缺省（undefined）视为 0，即排在正文最前面——兼容旧数据。
   */
  offset?: number;
}

/**
 * 从 base64 Data URL 中解析真实的 MIME 类型（如 `data:image/jpeg;base64,...` → `image/jpeg`）。
 * 图片附件在转 base64 前会被缩放/重压缩（可能变成 JPEG），适配器发送 vision 内容时必须用真实类型，
 * 不能写死 image/png，否则模型会按错误格式解码。非 data URL（裸 base64）回退 image/png。
 */
export function mimeTypeFromDataUrl(dataUrl: string): string {
  const match = /^data:([^;]+);base64,/.exec(dataUrl);
  return match ? match[1] : "image/png";
}

export interface Message {
  role: "system" | "user" | "project" | "assistant" | "tool";
  content: string;
  images?: ChatImage[]; // base64 编码图片（带插入位置 offset）
  knowledgeContext?: KnowledgeContextResult | null;
  /** 用户本轮显式选择的知识库，用于在历史消息中显示所选上下文 */
  selectedKnowledgeCollection?: { id: string; name: string };
  /** 用户本轮显式选择的专家角色，用于在历史消息中显示所选上下文 */
  selectedExpert?: { id: string; name: string };
  /** 用户显式选择的专家团，供历史消息展示和运行恢复。 */
  selectedExpertTeam?: { id: string; name: string };
  /** 用户本轮使用的技能/工具模式，用于将命令上下文与普通正文区分 */
  selectedMode?: { kind: "skill" | "tool"; command: string; name: string };
  /** role === "tool" 时：对应当前轮次 assistant.toolCalls 里某次调用的 id */
  toolCallId?: string;
  /** role === "tool" 时：对应工具名（Gemini functionResponse 必须回传 name） */
  toolCallName?: string;
  /** role === "assistant" 时：模型发起的工具调用（function calling 循环用） */
  toolCalls?: ChatToolCall[];
  /** role === "assistant" 时：本轮所有工具调用的执行记录（参数 + 结果），UI 在思考块里按时间顺序渲染 */
  toolCallResults?: ChatToolCallResult[];
  /** role === "assistant" 时：按轮交错的思考+工具步骤流（用于 WorkBuddy 式深度思考渲染）；存在时优先于 toolCallResults */
  steps?: ChatStep[];
  /** 推理模型思考链全文（如 R1 reasoning_content / Gemini thought），用于 UI 折叠展示 */
  reasoning?: string;
  /** 本轮 token 用量；estimated=true 表示模型未返回精确 usage，由本地规则估算。 */
  turnUsage?: ChatTurnUsage;
  /** Agent Host 按本轮起止工作区快照计算出的净变更。 */
  workspaceChanges?: WorkspaceChangesSummary;
  /** 该消息关联的产物（AI 生成的文件/网页/技能等），UI 渲染产物卡片 */
  artifacts?: Artifact[];
  /** 随本轮回复附带的上下文压缩轨迹；只记元数据，不保存被压缩正文。 */
  compactionTraces?: import("../chat/compactionTrace").CompactionTrace[];
  /** 本轮技能证据：目录可见与实际加载/显式调用/失败分开，供上下文计量和 UI 追溯。 */
  skillUsage?: SkillUsageRecord[];
  /** 用户随消息附带的本地文件（仅 user 消息有）；内容不内联，只记路径 */
  attachments?: ChatAttachment[];
  hasAttachments?: boolean;
  /** 本轮显式 @ 的工作区文件路径；只记录引用，不读取内容。 */
  workspaceFileMentions?: import("../chat/workspaceFileMention").WorkspaceFileMention[];
  /** 用户显式引用的历史会话消息；只记录会话锚点和摘录，不注入完整原文。 */
  sessionMessageReferences?: import("../chat/sessionMessageReference").SessionMessageReference[];
  /** Host 事件投影标记，用于应用重启后幂等恢复，避免重复补回同一轮。 */
  agentHost?: AgentHostTurnMetadata;
}

export interface AgentHostTurnMetadata {
  sessionId: string;
  turn: number;
  /** 该轮终止事件（或 orphan 轮最后事件）的持久化序号。 */
  completedSeq: number;
  /** 轮次已取消，不代表所有外部工具都已停止。 */
  interrupted?: true;
}

/** Provider 返回的单次模型调用用量。 */
export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** Prompt-side tokens served from an upstream cache; absent when the provider does not report it. */
  cachedPromptTokens?: number;
}

/**
 * 最近一次成功请求的上下文锚点。
 *
 * promptTokens 是 provider 返回的真实 prompt 侧用量；
 * estimatedTokens 是同一请求在本地固定启发式下的完整价格。两者一起保留，
 * 才能在后续内容变化时用「真实锚点 + 启发式增量」计算下一次请求压力。
 */
export interface ContextUsageAnchor {
  promptTokens: number;
  /** 该请求中可持久化会话内容的启发式价格，用于计算后续对话增量。 */
  conversationTokens: number;
  /** 该请求完整消息与 tools schema 的启发式价格，用于判断 provider usage 是否可信。 */
  estimatedTokens: number;
  model: string;
}

/** 一条已完成 assistant 回答对应的 token 用量。 */
export interface ChatTurnUsage {
  /** 输入 token（provider 返回值；缺失时为本轮 prompt 的本地估算值） */
  inputTokens: number;
  /** 输出 token（provider 返回值；缺失时为本轮回复的本地估算值） */
  outputTokens: number;
  /** provider 返回或由 input + output 推导/估算出的本轮总用量 */
  totalTokens: number;
  /** 完成本轮最终答复的模型 */
  model: string;
  /** 本轮工具循环内实际执行的工具轮数 */
  toolRounds: number;
  /** Prompt-side tokens served from provider cache; absent when the provider did not report it. */
  cachedPromptTokens?: number;
  /** Time spent receiving the model response(s); excludes tool execution between rounds. */
  generationDurationMs?: number;
  /** End-to-end model request wall time, including TTFT and decode. */
  modelDurationMs?: number;
  /** End-to-end Turn wall time, including model generation and tool execution gaps. */
  turnDurationMs?: number;
  /** Summed time from request start to the first streamed token. */
  ttftDurationMs?: number;
  /** Number of model requests that produced a measurable TTFT sample. */
  ttftSamples?: number;
  /** 是否为本地估算值；缺省表示 provider 返回了精确 usage */
  estimated?: boolean;
  /** 供上下文计量复用的最近一次 provider prompt 锚点。 */
  contextSample?: ContextUsageAnchor;
}

/**
 * 把应用内部消息角色映射为 OpenAI 兼容接口的线上(wire)角色。
 * "project" 是 Omni 内部角色（项目/桌宠的发言，语义等同 assistant），
 * OpenAI 系接口只接受 system/assistant/user/tool/function，透传会被 400 拒绝
 * （"project is not one of ['system', 'assistant', 'user', 'tool', 'function']"）。
 */
export function toWireRole(role: Message["role"]): "system" | "user" | "assistant" | "tool" {
  if (role === "project") return "assistant";
  return role;
}

/** 模型发起的一次工具调用。arguments 是 JSON 字符串。 */
export interface ChatToolCall {
  id: string;
  name: string;
  arguments: string;
}

/** 一次工具调用的完整执行记录（用于 UI 在「思考过程」块里展示工具步骤和结果）。 */
export interface ChatToolCallResult {
  /** 对应 ChatToolCall.id */
  id: string;
  name: string;
  /** 原始参数 JSON 字符串 */
  arguments: string;
  /** 执行返回文本（输出文本或错误信息） */
  result: string;
  /** 是否异常（默认 false；engine 检测到执行失败置 true） */
  isError?: boolean;
  /** Host 恢复凭据：取消/崩溃用 unknown-outcome/not-dispatched；主动策略拦截用 policy-stopped。 */
  recovery?: "unknown-outcome" | "not-dispatched" | "policy-stopped";
  /** 所属工具循环轮次（0 起始）；用于 UI 显示「第 N 步」 */
  round?: number;
  /** 该工具调用最终产出/修改的文件绝对路径（写文件类工具回填，供变更面板显示真实文件名） */
  path?: string;
  /** 该工具调用产生的文件差异（写前读基线、内存算出的 unified-diff；仅文件写入类工具填充） */
  fileDiff?: FileDiff;
  /** use_skill 调用的技能证据；只有该工具在完成/失败时填充。 */
  skillUsage?: SkillUsageRecord;
  /** 客户端工具已落库的交付物引用；只含元数据，不复制内容。 */
  artifacts?: Array<import("../chat/artifacts").Artifact>;
}

/**
 * 思考/工具事件的按时间顺序步骤流（WorkBuddy 式「推理…调用工具…推理…」交错视图）。
 * engine 在工具循环中按轮累积：每轮先把该轮思考链增量压入，再把该轮工具调用压入。
 */
export type ChatStep =
  | { type: "reasoning"; text: string }
  | ({ type: "model_retry"; id: string } & import("../agent-core/model").ModelRetry)
  /**
   * 工具调用步骤。status="running" 为执行中的过渡态（engine 仅实时推送、不进持久化 steps，
   * 完成后由运行时原地升级为带结果的最终步骤）；status="interrupted" 为中断定案态（运行被
   * 用户停止/超时/出错时，运行时把遗留的 running 步骤标记为已中断并随消息持久化）；
   * 缺省 status 即正常完成的最终态。
   */
  | {
      type: "tool_call";
      /** Host 事件记录的模型工具调用 ID。 */
      id?: string;
      name: string;
      arguments: string;
      result: string;
      isError?: boolean;
      /** Host 恢复凭据：取消/崩溃用 unknown-outcome/not-dispatched；主动策略拦截用 policy-stopped。 */
      recovery?: "unknown-outcome" | "not-dispatched" | "policy-stopped";
      status?: "running" | "interrupted";
      /** 该步骤最终产出/修改的文件绝对路径（写文件类工具回填） */
      path?: string;
      /** 该步骤产生的文件差异（仅文件写入类工具填充） */
      fileDiff?: FileDiff;
      /** use_skill 调用的技能证据；运行时投影时填充。 */
      skillUsage?: SkillUsageRecord;
      /** 客户端工具已落库的交付物引用；只含元数据，不复制内容。 */
      artifacts?: Array<import("../chat/artifacts").Artifact>;
    }
  /** WorkBuddy 式异构时间线条目：由渲染层直接映射为「动作行」（人类可读标签 + 图标 + 迷你文件卡片）。engine 当前不产出，仅作为向前兼容的扩展点。 */
  | {
      type: "action";
      /** 中文动作动词，如「导出」「写入」 */
      label: string;
      /** 英文工具/动作标题，如「Export Word」 */
      title: string;
      /** 参数/详情摘要（可选） */
      detail?: string;
      /** 上下文压缩轨迹；由压缩执行器/运行层填充。 */
      compactionTrace?: import("../chat/compactionTrace").CompactionTrace;
      /** lucide 图标名（可选，缺省回退 Terminal） */
      icon?: string;
      /** 若动作产出文件，附路径与状态标签（如「已导出」） */
      file?: { path: string; badge: string };
      /** 子智能体派遣卡片携带的内部执行步骤（实时嵌套展示，避免平铺到父时间线） */
      subSteps?: ChatStep[];
  /** 子智能体派遣/专家团阶段卡片的稳定标识，用于运行态卡片原地升级 */
  dispatchId?: string;
      /** 持久后台子 Agent 的任务身份，可用于恢复和控制 */
      backgroundRunId?: string;
  /** 后台专家派遣的只读显示名；详情和状态卡用它标明角色。 */
  backgroundExpertName?: string;
  /** 后台专家团派遣的只读身份；父时间线用它把同团成员聚合为一张团队卡片。 */
  expertTeamId?: string;
  expertTeamName?: string;
  /** 动作卡片状态：派遣运行中 / 已完成 / 已中断（缺省为普通最终态动作） */
  status?: "running" | "completed" | "interrupted";
  /** 专家团协作卡片：按阶段分组的成员执行状态（替代纯 Markdown 报告展示） */
  teamReport?: {
    teamName: string;
    phases: Array<{
      name: string;
      members: Array<{
        name: string;
        role: string;
        status: "completed" | "failed";
        summary?: string;
      }>;
    }>;
  };
    }
  /** WorkBuddy 式异构时间线条目：动作产出的可交付物引用（打开右侧产物面板）。 */
  | { type: "artifact"; artifactId: string; title: string };

/**
 * 一次技能相关证据。目录可见表示模型这轮能看到该技能，但不代表已加载正文；
 * 模型加载、用户显式调用、加载失败必须按事件分开记录，不能合并成单一状态。
 */
export type SkillUsageState =
  | "catalog-visible"
  | "loaded-by-model"
  | "explicit-user-invoked"
  | "load-failed";

export type SkillUsageRecord = {
  skillId: string;
  state: SkillUsageState;
  /** 装配目录里的技能版本；未声明时缺省。 */
  version?: string;
  /** 正文规范化哈希；目录可见也记录，用于判断目录与实际加载是否一致。 */
  contentHash: string;
  /** 加载失败时的简短原因。 */
  failureReason?: string;
};

/** 声明式工具定义（OpenAI function calling 风格的跨适配器统一形态）。 */
export interface ChatToolParam {
  name: string;
  description?: string;
  /** Host execution policy; omitted values use the conservative exclusive default. */
  parallelSafe?: boolean;
  timeoutMs?: number;
  /** JSON Schema（OpenAI 兼容接口直接透传；Claude/Gemini 内部转换） */
  parameters?: Record<string, unknown>;
}

/**
 * 可被跳过的中立请求参数槽位（对应 `ChatOptions` 的旋钮，而非供应商 wire 字段名）。
 *
 * 有些模型/端点不接受某些参数（例如 kimi-k3 拒绝 `temperature`），下发即 400。
 * 用中立名而非 wire 名，才能让「声明的能力缺口」与「运行期从报错中学到的缺口」
 * 合并进同一集合，也才能让同一份声明同时作用于 OpenAI（`max_tokens`）与
 * Ollama（`num_predict`）。解析与降级逻辑见 `paramCompat.ts`。
 */
export type UnsupportedParam =
  | "temperature"
  | "maxTokens"
  | "toolChoice"
  | "reasoningEffort"
  | "streamOptions";

/** 模型接口使用的线上协议。provider 是配置命名空间，protocol 决定实际适配器。 */
export type ModelProtocol = "openai" | "claude" | "gemini" | "ollama";

export interface ModelConfig {
  id: string;
  name: string;
  provider: string;
  /** 上下文窗口大小（token） */
  maxTokens: number;
  /**
   * 模型硬上限（token），即该模型支持的最大上下文窗口。可选。
   * 与 maxTokens（实际用于预算的窗口）区分：maxContextWindow 是「天花板」，
   * maxTokens 是「实际取值」。当 maxTokens 缺失/为 0 时回落到本字段；
   * 当两者都存在时，maxTokens 不得超过本字段（对齐 Codex resolved_context_window）。
   * 来自 provider 元数据时填此字段，可防止配置越界（参考 atomcode/codex-main）。
   */
  maxContextWindow?: number;
  /** 单次输出上限（token）；缺省时按窗口的一半估算 */
  maxOutput?: number;
  supportsVision: boolean;
  supportsStreaming: boolean;
  /** 支持 function calling / 工具调用 */
  toolCalling?: boolean;
  /** 推理模型（思考链，如 o 系列 / R1 / Gemini 2.5） */
  thinking?: boolean;
  /** 思考模型的默认推理力度；缺省时 thinking 模型使用 medium。 */
  defaultReasoningEffort?: ReasoningEffort;
  /** 该模型实际支持的推理力度。 */
  reasoningEfforts?: import("./reasoningEfforts").ReasoningEfforts;
  /**
   * 该模型/端点**不接受**的请求参数（能力缺口声明）。
   * 适配器下发请求体前会跳过这些槽位；运行期从 400 报文里学到的缺口也会并入同一集合。
   */
  unsupportedParams?: UnsupportedParam[];
  requestModelId?: string;
}

export interface ChatRequest {
  messages: Message[];
  model: string;
  temperature?: number;
  maxTokens?: number;
  stream?: boolean;
  /** function calling 工具声明；提供后模型可主动发起工具调用 */
  tools?: ChatToolParam[];
  /** 取消信号：透传到底层 fetch（立即中断在途请求） */
  signal?: AbortSignal;
  /** Shared transient retry allowance; used in memory only, never sent to the provider. */
  retryBudget?: import("./http").ModelRetryBudget;
  /** 本次请求首包超时（毫秒）：覆盖 fetchWithTimeout 默认 60s，主要用于思考模型/非流式请求。
   *  响应头到达后由 iterateStream 的 idle/total 超时接管，不受本字段约束。 */
  timeoutMs?: number;
  /** 中性 per-call 请求旋钮（推理力度 / 工具选择 / 上限 / 温度）。优先于上面的 flat 字段；缺省时回落。 */
  options?: ChatOptions;
}

export interface ChatResponse {
  content: string;
  model: string;
  usage?: TokenUsage;
  /** 模型请求调用的工具（非流式 function calling 时返回） */
  toolCalls?: ChatToolCall[];
  /** 非流式响应里的完整推理文本（如 R1 / GPT-5.6 / Qwen3-thinking 等），与 StreamChunk.reasoning 字段语义对应 */
  reasoning?: string;
}

export interface EmbeddingResponse {
  embedding: number[];
  model: string;
}

/** 模型发现结果。能力字段仅在该协议/端点真实返回时填写。 */
export interface DiscoveredModel {
  id: string;
  name: string;
  maxContextWindow?: number;
  maxOutput?: number;
  supportsVision?: boolean;
  toolCalling?: boolean;
  thinking?: boolean;
  reasoningEfforts?: import("./reasoningEfforts").ReasoningEfforts;
}

export interface StreamChunk {
  content: string;
  done: boolean;
  model: string;
  /** 推理模型的思考链增量（如 DeepSeek R1 的 reasoning_content） */
  reasoning?: string;
}

// 适配器抽象接口
export interface ModelAdapter {
  readonly provider: string;
  readonly models: ModelConfig[];
  chat(request: ChatRequest): Promise<ChatResponse>;
  chatStream(
    request: ChatRequest,
    onChunk: (chunk: StreamChunk) => void
  ): Promise<ChatResponse>;
  embed?(input: string, model?: string): Promise<EmbeddingResponse>;
  validate(): Promise<boolean>;
  /** 发现接口当前可用的模型；不支持发现的协议可以不实现。 */
  discoverModels?(): Promise<DiscoveredModel[]>;
}

// 提供方配置
export interface ProviderConfig {
  apiKey: string;
  baseUrl?: string;
  name?: string;
  /** 线上协议；缺省时按内置 provider 默认值解析，自定义 provider 默认 openai。 */
  protocol?: ModelProtocol;
  /** 是否启用该 provider；false 时保留配置但不暴露模型。 */
  enabled?: boolean;
  customHeaders?: Record<string, string>;
  customModels?: CustomModelConfig[];
  retryPolicy?: RetryPolicyConfig;
}

export interface RetryBackoffConfig {
  initialDelayMs?: number;
  maxDelayMs?: number;
  jitterRatio?: number;
}

export interface NormalRetryPolicyConfig {
  mode: "normal";
  maxRetries?: number;
  retryableCodes?: string[];
  backoff?: RetryBackoffConfig;
}

export interface AlwaysRetryPolicyConfig {
  mode: "always";
  backoff?: RetryBackoffConfig;
}

export type RetryPolicyConfig = NormalRetryPolicyConfig | AlwaysRetryPolicyConfig;

export interface ResolvedRetryBackoff {
  initialDelayMs: number;
  maxDelayMs: number;
  jitterRatio: number;
}

export interface ResolvedRetryPolicy extends ResolvedRetryBackoff {
  mode: "normal" | "always";
  maxRetries: number;
  retryableCodes?: readonly string[];
}

// 自定义模型配置（用于中转 / 代理类提供方）
export interface CustomModelConfig {
  id: string;
  name: string;
  /** 请求模型 ID；缺省时从 `id` 的 provider 前缀后推导。 */
  modelId?: string;
  /** 展示名称；缺省时回落到 `name`。 */
  displayName?: string;
  maxTokens?: number;
  /** 模型硬上限（token）；可选。缺失 maxTokens 时回落本字段；存在时 maxTokens 不得越界 */
  maxContextWindow?: number;
  maxOutput?: number;
  inputModalities?: string[];
  supportsVision?: boolean;
  supportsStreaming?: boolean;
  toolCalling?: boolean;
  thinking?: boolean;
  /** 思考模型的默认推理力度；缺省时使用 medium。 */
  defaultReasoningEffort?: ReasoningEffort;
  /** 该模型实际支持的推理力度；用于设置页候选和默认力度校验。 */
  reasoningEfforts?: import("./reasoningEfforts").ReasoningEfforts;
  /** 该模型不接受的请求参数（能力缺口声明）；适配器下发前会跳过，见 paramCompat.ts */
  unsupportedParams?: UnsupportedParam[];
  requestModelId?: string;
}

// 内置模型目录（含窗口/能力/价格元数据），见 modelCatalog.ts
export { BUILTIN_MODELS } from "./modelCatalog";

// 中性 per-call 请求选项（推理力度 / 工具选择 / 上限 / 温度）及其适配器映射助手
export {
  ReasoningEffort,
  ToolChoice,
  defaultChatOptions,
  resolveRequestOptions,
  resolveContextWindow,
  MIN_CONTEXT_WINDOW,
  reasoningEffortToOpenAI,
  claudeThinkingConfig,
  geminiThinkingConfig,
  openAIToolChoice,
  claudeToolChoice,
  geminiToolConfig,
  ollamaToolChoice,
} from "./chatOptions";
export type { ChatOptions } from "./chatOptions";
