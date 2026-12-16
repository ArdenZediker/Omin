// Omni - 中性 per-call 请求选项（吸收 atomcode 的 ChatOptions 抽象）
//
// 设计原则（对齐 atomcode kernel）：
// - `ChatOptions` 是 SLOT（槽位），不是 POLICY（策略）。它只承载「引擎这一轮想对模型
//   说什么」的中性旋钮（推理力度 / 输出上限 / 温度 / 工具选择方式），不携带任何
//   供应商特定的字段。
// - 这些旋钮的「线上含义」由 L1 适配器负责：每个适配器把中性旋钮映射到自己的 wire 格式
//   （例如 reasoning_effort → OpenAI 的 `reasoning_effort` 字符串，Anthropic 的
//   thinking `budget_tokens`，Gemini 的 `thinkingConfig.thinkingBudget`），不支持的旋钮
//   适配器可直接忽略。
// - 引擎（kernel）只负责「设置」这些中性值，「解释」模型旋钮含义的是适配器。
// - `ChatOptions` 全 `None` 即「无意见」中性请求：温度/上限走模型/偏好默认，工具模型自决。
//

import type { ChatRequest, ModelConfig, RetryPolicyConfig, ResolvedRetryPolicy, UnsupportedParam } from "./types";
import { BUILTIN_MODELS } from "./modelCatalog";
import { normalizeReasoningEfforts, ReasoningEffort, reasoningWireValue, type ReasoningEffortMap } from "./reasoningEfforts";
export { ReasoningEffort } from "./reasoningEfforts";

/** 中性工具使用指令。适配器映射到后端 tool_choice：OpenAI/Claude/Ollama 的 tool_choice，Gemini 的 functionCallingConfig.mode。 */
export enum ToolChoice {
  /** 无意见，模型自行决定是否调用工具（中性默认） */
  Auto = "auto",
  /** 模型本轮必须调用至少一个工具 */
  Required = "required",
  /** 模型本轮不得调用任何工具 */
  None = "none",
  /** 模型本轮必须调用指定名称的工具 */
  Specific = "specific",
}

/** 中性 per-call 请求旋钮集合（SLOT，非 POLICY）。 */
export interface ChatOptions {
  /** 推理/思考力度；`undefined` = 无意见（适配器默认） */
  reasoningEffort?: ReasoningEffort;
  reasoningEffortMap?: ReasoningEffortMap;
  /** 单次输出上限（token）；`undefined` = 无意见（适配器/modelConfig 默认） */
  maxTokens?: number;
  /** 采样温度；`undefined` = 无意见（适配器默认，多为 0.7） */
  temperature?: number;
  /** 工具选择方式；缺省 Auto */
  toolChoice?: ToolChoice;
  /** 当 toolChoice 为 Specific 时，要求模型调用的工具名 */
  toolChoiceName?: string;
  /**
   * 上下文溢出时的压缩策略：
   * - `summarize`（默认）：对最旧区间召 LLM 摘要（保真、耗 token）。
   * - `token_budget`：直接丢弃最旧历史、只保留近端滑动窗口（零 LLM 调用、最省算力，
   *   代价是丢失远端上下文，对齐 codex-main 的 TokenBudget「开新上下文窗口」思路）。
   */
  compactionStrategy?: CompactionStrategy;
  /**
   * 该模型不接受的请求参数（能力缺口）。适配器下发请求体前跳过这些槽位；
   * 运行期从 400 报文学到的缺口由 paramCompat 的缓存另行并入，无需调用方操心。
   */
  unsupportedParams?: UnsupportedParam[];
}

/** 上下文压缩策略。 */
export type CompactionStrategy = "summarize" | "token_budget";

/**
 * 合并中性选项与遗留 flat 字段：options 优先，回退到 ChatRequest 上的 temperature/maxTokens。
 * 保证「只设了老 flat 字段」的调用方（含测试）行为不变。
 */
export function resolveRequestOptions(request: ChatRequest): {
  temperature?: number;
  maxTokens?: number;
  reasoningEffort?: ReasoningEffort;
  reasoningEffortMap?: ReasoningEffortMap;
  toolChoice: ToolChoice;
  toolChoiceName?: string;
  unsupportedParams?: UnsupportedParam[];
} {
  const o = request.options;
  return {
    temperature: o?.temperature ?? request.temperature,
    maxTokens: o?.maxTokens ?? request.maxTokens,
    reasoningEffort: o?.reasoningEffort,
    reasoningEffortMap: o?.reasoningEffortMap,
    toolChoice: o?.toolChoice ?? ToolChoice.Auto,
    toolChoiceName: o?.toolChoiceName,
    unsupportedParams: o?.unsupportedParams,
  };
}

/**
 * 上下文窗口下限（token）。
 * 当模型元数据完全缺失（maxTokens 与 maxContextWindow 都为空/0）时作为兜底默认值——
 * 注意：此下限只作用于「两者皆缺失」的未知模型；对显式声明的小窗口本地模型
 * （如 Ollama 4k/8k）不做强制抬高，避免静默错配（参考 codex-main 的 max_context_window 语义）。
 */
/**
 * 模型元数据完全缺失时的上下文窗口（token）。
 * 对齐 DeepSeek Harness 的默认 `defaultContextWindow = 1,000,000`：
 * 未知/第三方模型不再被臆测成 128K，避免上下文面板过早显示高占用。
 */
export const MIN_CONTEXT_WINDOW = 1_000_000;

export const DEFAULT_RETRYABLE_CODES: readonly string[] = Object.freeze([
  "EMPTY_RESPONSE",
  "INVALID_TOOL_ARGUMENTS",
  "RATE_LIMIT",
  "SERVER",
  "TIMEOUT",
  "TRANSPORT",
]);

export const RETRY_CODE_CHOICES: readonly string[] = Object.freeze([
  "EMPTY_RESPONSE",
  "INVALID_TOOL_ARGUMENTS",
  "MALFORMED_RESPONSE",
  "RATE_LIMIT",
  "SERVER",
  "STREAM_CLOSED",
  "TIMEOUT",
  "TRANSPORT",
  "QUOTA",
]);

const DEFAULT_RETRY_MAX_RETRIES = 5;
const DEFAULT_RETRY_INITIAL_DELAY_MS = 500;
const DEFAULT_RETRY_MAX_DELAY_MS = 10_000;
const DEFAULT_RETRY_JITTER_RATIO = 0.1;
const MAX_RETRY_TIMER_DELAY_MS = 2_147_483_647;

function resolveRetryBackoff(backoff: RetryPolicyConfig extends { backoff?: infer B } ? B | undefined : never): {
  initialDelayMs: number;
  maxDelayMs: number;
  jitterRatio: number;
} {
  const initialDelayMs = backoff?.initialDelayMs ?? DEFAULT_RETRY_INITIAL_DELAY_MS;
  const maxDelayMs = backoff?.maxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS;
  const jitterRatio = backoff?.jitterRatio ?? DEFAULT_RETRY_JITTER_RATIO;
  if (!Number.isFinite(initialDelayMs) || initialDelayMs <= 0 || initialDelayMs > MAX_RETRY_TIMER_DELAY_MS) {
    throw new Error("重试初始延迟必须是大于 0 且不超过 2147483647 的数字。");
  }
  if (!Number.isFinite(maxDelayMs) || maxDelayMs <= 0 || maxDelayMs > MAX_RETRY_TIMER_DELAY_MS) {
    throw new Error("重试最大延迟必须是大于 0 且不超过 2147483647 的数字。");
  }
  if (initialDelayMs > maxDelayMs) throw new Error("重试初始延迟不能大于最大延迟。");
  if (!Number.isFinite(jitterRatio) || jitterRatio < 0 || jitterRatio > 1) {
    throw new Error("重试抖动比例必须在 0 和 1 之间。");
  }
  return { initialDelayMs, maxDelayMs, jitterRatio };
}

/** 校验并解析 provider 自有重试策略；缺省即 DeepSeek 默认 normal 策略。 */
export function resolveRetryPolicy(config?: RetryPolicyConfig): ResolvedRetryPolicy {
  if (config === undefined) {
    return {
      mode: "normal",
      maxRetries: DEFAULT_RETRY_MAX_RETRIES,
      retryableCodes: DEFAULT_RETRYABLE_CODES,
      ...resolveRetryBackoff(undefined),
    };
  }
  const backoff = resolveRetryBackoff(config.backoff);
  if (config.mode === "always") return { mode: "always", maxRetries: 0, ...backoff };
  const maxRetries = config.maxRetries ?? DEFAULT_RETRY_MAX_RETRIES;
  const retryableCodes = config.retryableCodes ?? [...DEFAULT_RETRYABLE_CODES];
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 0) {
    throw new Error("最大重试次数必须是不小于 0 的整数。");
  }
  if (retryableCodes.length === 0 || retryableCodes.some((code) => !code.trim())) {
    throw new Error("重试错误码必须是非空文本，且至少保留一项。");
  }
  if (new Set(retryableCodes).size !== retryableCodes.length) {
    throw new Error("每个重试错误码只能出现一次。");
  }
  return {
    mode: "normal",
    maxRetries,
    retryableCodes: [...retryableCodes],
    ...backoff,
  };
}

/** 与 DeepSeek 一致的有限指数退避：500ms 起、10s 封顶、默认 10% 对称抖动。 */
export function retryDelayMs(policy: ResolvedRetryPolicy, attempt: number, retryAfterMs = 0, random = Math.random): number {
  const exponent = Math.min(Math.max(0, attempt - 1), 1024);
  const exponential = Math.min(policy.initialDelayMs * 2 ** exponent, policy.maxDelayMs);
  const jitter = 1 - policy.jitterRatio + 2 * policy.jitterRatio * random();
  const local = Math.min(exponential * jitter, policy.maxDelayMs);
  if (retryAfterMs <= 0) return local;
  if (retryAfterMs > policy.maxDelayMs) {
    return policy.mode === "normal" ? Number.POSITIVE_INFINITY : local;
  }
  return retryAfterMs;
}

type ReasoningModel = Pick<ModelConfig, "id" | "provider" | "requestModelId" | "reasoningEfforts" | "defaultReasoningEffort">;

export function resolveReasoningEffortMap(model: ReasoningModel | undefined): ReasoningEffortMap | undefined {
  if (!model || model.reasoningEfforts === false) return undefined;
  if (model.reasoningEfforts !== undefined) return normalizeReasoningEfforts(model.reasoningEfforts);
  const requestId = model.requestModelId ?? model.id.replace(`${model.provider}:`, "");
  const catalog = BUILTIN_MODELS.find((entry) => entry.id === requestId);
  if (catalog?.reasoningEfforts !== undefined) return normalizeReasoningEfforts(catalog.reasoningEfforts);
  return undefined;
}

export function resolveReasoningEfforts(model: ReasoningModel | undefined): readonly ReasoningEffort[] {
  return Object.keys(resolveReasoningEffortMap(model) ?? {}) as ReasoningEffort[];
}

export function supportsModelReasoning(model: ReasoningModel & { thinking?: boolean }): boolean {
  if (model.reasoningEfforts === false) return false;
  return resolveReasoningEfforts(model).some((level) => level !== ReasoningEffort.Off)
    || (model.reasoningEfforts === undefined && model.thinking === true);
}

export function resolveReasoningEffort(model: ReasoningModel | undefined, explicit?: string): string | undefined {
  const allowed = resolveReasoningEfforts(model);
  if (explicit !== undefined && !allowed.includes(explicit as ReasoningEffort)) {
    throw new Error(`模型不支持推理档位 ${explicit}。`);
  }
  if (allowed.length === 0) return undefined;
  if (explicit !== undefined) return explicit;
  if (model?.defaultReasoningEffort && allowed.includes(model.defaultReasoningEffort)) return model.defaultReasoningEffort;
  if (model && model.reasoningEfforts === undefined) {
    const requestId = model.requestModelId ?? model.id.replace(`${model.provider}:`, "");
    const inherited = BUILTIN_MODELS.find((entry) => entry.id === requestId)?.defaultReasoningEffort;
    if (inherited && allowed.includes(inherited)) return inherited;
  }
  return allowed.includes(ReasoningEffort.Off) ? ReasoningEffort.Off : undefined;
}

export function resolvePreferredReasoningEffort(model: ReasoningModel | undefined, preferred?: string): ReasoningEffort | undefined {
  const levels = resolveReasoningEfforts(model);
  return resolveReasoningEffort(model, preferred && levels.includes(preferred as ReasoningEffort) ? preferred : undefined) as ReasoningEffort | undefined;
}

/** 输出上限来自模型配置；偏好覆盖只有在模型未声明时才生效，避免固定 4096 覆盖大窗口模型。 */
export function resolveMaxOutputTokens(model: ModelConfig | undefined, preferred?: number): number | undefined {
  if (model?.maxOutput !== undefined && model.maxOutput > 0) return model.maxOutput;
  return preferred && preferred > 0 ? preferred : undefined;
}

/**
 * 解析模型上下文窗口（token），吸收 atomcode/codex-main 的「双字段 + 兜底」思路：
 * - `maxTokens` 为「实际用于预算的窗口」，优先采用；
 * - 缺失/为 0 时回落 `maxContextWindow`（模型硬上限）；
 * - 两者皆缺失/为 0 时兜底 {@link MIN_CONTEXT_WINDOW}；
 * - 当 `maxTokens` 与 `maxContextWindow` 同时存在，`maxTokens` 不得超过硬上限
 *   （对齐 Codex 的 `resolved_context_window` 裁剪到 max 的逻辑），防止配置越界。
 * 返回恒为正、可用于历史压缩预算的安全窗口值。
 */
export function resolveContextWindow(model?: {
  maxTokens?: number;
  maxContextWindow?: number;
}): number {
  const explicit =
    model?.maxTokens && model.maxTokens > 0 ? model.maxTokens : undefined;
  const hard =
    model?.maxContextWindow && model.maxContextWindow > 0
      ? model.maxContextWindow
      : undefined;

  // 显式窗口优先，但不得越过硬上限（配置越界裁剪）
  if (explicit !== undefined) {
    return hard !== undefined ? Math.min(explicit, hard) : explicit;
  }
  // 其次用真实硬上限（哪怕很小也如实返回，不强行抬高到默认窗口）
  if (hard !== undefined) return hard;
  // 两者皆缺 ⇒ 兜底下限
  return MIN_CONTEXT_WINDOW;
}

/**
 * 由模型能力 + 用户偏好构造默认中性选项。
 * - 推理档位由模型声明或内置目录提供；没有选择时保持服务端默认。
 * - 温度/上限来自偏好（与原行为一致）。
 * - 模型声明的参数缺口（`model.unsupportedParams`）随选项下发给适配器，由其跳过对应字段。
 */
export function defaultChatOptions(
  model: ModelConfig | undefined,
  prefs: { temperature: number; maxOutputTokens: number },
  explicit?: {
    reasoningEffort?: ReasoningEffort;
    toolChoice?: ToolChoice;
    toolChoiceName?: string;
    compactionStrategy?: CompactionStrategy;
    unsupportedParams?: UnsupportedParam[];
  }
): ChatOptions {
  const reasoningEffort = resolveReasoningEffort(model, explicit?.reasoningEffort) as ReasoningEffort | undefined;
  return {
    temperature: prefs.temperature,
    maxTokens: prefs.maxOutputTokens,
    reasoningEffort,
    reasoningEffortMap: resolveReasoningEffortMap(model),
    toolChoice: explicit?.toolChoice ?? ToolChoice.Auto,
    toolChoiceName: explicit?.toolChoiceName,
    compactionStrategy: explicit?.compactionStrategy,
    unsupportedParams: explicit?.unsupportedParams ?? model?.unsupportedParams,
  };
}

// ───────────────────────── 适配器 wire 映射助手 ─────────────────────────

/** 推理力度 → OpenAI 系 `reasoning_effort` 字符串。 */
export function reasoningEffortToOpenAI(effort?: ReasoningEffort, map?: ReasoningEffortMap): string | undefined {
  return reasoningWireValue(effort, map);
}

/** 推理力度 → Anthropic thinking `budget_tokens`（须 < max_tokens 且 >= 1024）。 */
export function claudeThinkingConfig(
  effort?: ReasoningEffort,
  maxTokens?: number
): { type: "enabled"; budget_tokens: number } | undefined {
  if (!effort || effort === ReasoningEffort.Off) return undefined;
  const max = maxTokens && maxTokens > 0 ? maxTokens : 0;
  // Claude 约束：budget 必须 >= 1024 且严格 < max_tokens。因此 max_tokens 必须 > 1024 才有空间容纳。
  if (max <= 1024) return undefined;
  const derived =
    effort === ReasoningEffort.Minimal
      ? 1024
      : effort === ReasoningEffort.Low
      ? 2000
      : effort === ReasoningEffort.Medium
      ? 8000
      : effort === ReasoningEffort.High
      ? 16000
      : effort === ReasoningEffort.XHigh
      ? 24000
      : 32000;
  const budget = Math.min(derived, max - 1);
  return { type: "enabled", budget_tokens: budget };
}

/** 推理力度 → Gemini `thinkingConfig`（thinkingBudget + 回传 thoughts）。 */
export function geminiThinkingConfig(
  effort?: ReasoningEffort
): { thinkingBudget: number; includeThoughts: boolean } | undefined {
  if (!effort) return undefined;
  const budget =
    effort === ReasoningEffort.Off
      ? 0
      : effort === ReasoningEffort.Minimal
      ? 512
      : effort === ReasoningEffort.Low
      ? 1024
      : effort === ReasoningEffort.Medium
      ? 4096
      : effort === ReasoningEffort.High
      ? 8192
      : effort === ReasoningEffort.XHigh
      ? 12288
      : 16384;
  return { thinkingBudget: budget, includeThoughts: true };
}

/** 中性 toolChoice → OpenAI `tool_choice` 值。None 映射为 "none"。 */
export function openAIToolChoice(tc: ToolChoice, name?: string): unknown {
  switch (tc) {
    case ToolChoice.Required:
      return "required";
    case ToolChoice.None:
      return "none";
    case ToolChoice.Specific:
      return name ? { type: "function", function: { name } } : "required";
    case ToolChoice.Auto:
    default:
      return "auto";
  }
}

/** 中性 toolChoice → Anthropic `tool_choice`。返回 undefined 表示随模型自决。None 在 Claude 无法直接表达，调用方应据此省略 tools。 */
export function claudeToolChoice(tc: ToolChoice, name?: string): Record<string, unknown> | undefined {
  switch (tc) {
    case ToolChoice.Required:
      return { type: "any" };
    case ToolChoice.Specific:
      return name ? { type: "tool", name } : { type: "any" };
    case ToolChoice.Auto:
    default:
      return { type: "auto" };
  }
}

/** 中性 toolChoice → Gemini `functionCallingConfig`。 */
export function geminiToolConfig(tc: ToolChoice, name?: string): Record<string, unknown> | undefined {
  switch (tc) {
    case ToolChoice.Required:
      return { functionCallingConfig: { mode: "ANY" } };
    case ToolChoice.None:
      return { functionCallingConfig: { mode: "NONE" } };
    case ToolChoice.Specific:
      return name
        ? { functionCallingConfig: { mode: "SPECIFIC", allowedFunctionNames: [name] } }
        : { functionCallingConfig: { mode: "ANY" } };
    case ToolChoice.Auto:
    default:
      return { functionCallingConfig: { mode: "AUTO" } };
  }
}

/** 中性 toolChoice → Ollama `tool_choice` 字符串（Ollama 仅支持 auto/required/none）。Specific 回落 required。 */
export function ollamaToolChoice(tc: ToolChoice): string | undefined {
  switch (tc) {
    case ToolChoice.Required:
    case ToolChoice.Specific:
      return "required";
    case ToolChoice.None:
      return "none";
    case ToolChoice.Auto:
    default:
      return undefined;
  }
}
