import { modelRegistry } from "../adapters/registry";
import { ToolNotDispatchedError, ToolOutcomeUnknownError } from "../agent-core/tools";
import { REPEAT_CALL_LIMIT, REPEAT_TOOL_WARNING, ToolRepeatGuard } from "../agent-core/tool-repeat-guard";
import { getToolManifestById } from "../config/manifests/tools";
import { isMixedClarificationBatch, MIXED_CLARIFICATION_RESULT } from "./clarificationProtocol";
import type {
  ChatStep,
  ChatToolCall,
  ChatToolCallResult,
  ChatToolParam,
  ContextUsageAnchor,
  Message,
  ModelConfig,
  SkillUsageRecord,
  ChatOptions,
  TokenUsage,
} from "../adapters/types";
import { defaultChatOptions, resolveContextWindow, resolvePreferredReasoningEffort } from "../adapters/chatOptions";
import type { CompactionStrategy } from "../adapters/chatOptions";
import type { CompactionTrace } from "./compactionTrace";
import type { FileDiff } from "./fileDiff";
import { invoke } from "@tauri-apps/api/core";
import { getUsagePreferencesForModel, loadPersonaConfig } from "./storage";
import type { ChatExecutionResult } from "./types";
import { buildKnowledgeContextBlock } from "./knowledgeContext";
import { buildOmniSystemPrompt } from "./promptModules";
import { assembleSkillCatalog, buildEnabledSkillPrompts } from "./skillCatalog";
import { skillContentFingerprint } from "./skillEvidence";
import { normalizeChatExecutionResult } from "./structuredOutput";
import { getModelPricing } from "../adapters/modelCatalog";
import type { ProjectMemoryRecord, Project, SessionSummaryRecord } from "./types";
import {
  estimatePromptTokens,
  estimateRequestTokens,
  estimateTokens,
  findLatestContextSample,
  measureContextTokens,
} from "./tokenEstimator";
import { createModelRetryBudget, isFirstByteTimeoutError, modelRetryDelayMs, waitForRetry, type ModelRetryBudget } from "../adapters/http";
import { headTailClip } from "./textClip";

const DEFAULT_SYSTEM_PROMPT =
  "You are Omni, a helpful, knowledgeable AI project. Be concise and clear. Use markdown when useful.";

/** 工具轮次预算的「一段」轮数：跑满一段后若模型仍在调用工具，自动追加下一段（软上限续跑）。 */
export const TOOL_ROUND_SEGMENT = 12;

/** 单轮对话中模型可发起的工具调用轮数硬上限：软上限自动续跑到此处为止，防止无限循环。
 *  参考 atomcode（主循环 0=不限、子任务 200）与 Codex/Claude Code（无主循环硬顶）：
 *  6 轮对「探索目录 / 多文件调研」这类任务远远不够，改为高硬顶 + 分段续跑。 */
export const MAX_TOOL_ROUNDS = 60;

/** 同一工具 + 完全相同的参数在连续轮次中重复出现的次数上限：达到即判定「无进展」并中断循环。 */
export { REPEAT_CALL_LIMIT };

/** 普通请求首包超时（毫秒）：从请求发出到响应头完整到达。 */
const DEFAULT_FIRST_BYTE_TIMEOUT_MS = 60_000;
/** 非流式请求首包超时：服务端通常要等整段生成完才返回响应头，给 5 分钟。 */
const NON_STREAM_FIRST_BYTE_TIMEOUT_MS = 300_000;
/** 推理模型首包超时：thinking 期间可能不吐任何 chunk，给 5 分钟避免 60s 误杀。 */
const THINKING_FIRST_BYTE_TIMEOUT_MS = 300_000;

/**
 * 首包超时自动续跑：首包超时（请求发出后到响应头到达前）说明服务端/网络此刻无响应，
 * 但服务端尚未返回任何内容，重新发起一次是安全的——不会重复消费已产出的 token。
 * 对齐 atomcode 把 open_timeout（首字节看门狗）归类为 retryable，超时即自动重连一轮。
 *
 * 注意：仅首包超时重试。流式中「空闲/总超时」（`iterateStream` 抛的「响应中断/响应超时」）
 * 发生在已产出部分内容之后，重试会重复输出，故不重试；用户取消（AbortError）也不重试。
 */
async function withFirstByteRetry<T>(
  signal: AbortSignal | undefined,
  attemptFn: (retryBudget: ModelRetryBudget) => Promise<T>,
  hasOutput?: () => boolean,
): Promise<T> {
  const retryBudget = createModelRetryBudget();
  for (;;) {
    signal?.throwIfAborted();
    try {
      return await attemptFn(retryBudget);
    } catch (err) {
      // 重试前若用户已取消（首次超时期间点了停止），以 AbortError 退出，不再续跑。
      if (signal?.aborted) throw new DOMException("Request aborted", "AbortError");
      if (!isFirstByteTimeoutError(err) || hasOutput?.()) throw err;
      const attempt = retryBudget.claim();
      if (attempt === undefined) throw err;
      // 退避后重试：首包超时多为瞬时（推理模型刚被调度 / 代理缓冲），给一点间隔再试。
      await waitForRetry(modelRetryDelayMs(attempt), signal);
    }
  }
}

/** 根据是否流式 / 是否 thinking 模型，返回合适的 fetchWithTimeout 首包超时。 */
function resolveFirstByteTimeoutMs(stream: boolean, modelConfig?: ModelConfig): number {
  if (!stream) return NON_STREAM_FIRST_BYTE_TIMEOUT_MS;
  if (modelConfig?.thinking) return THINKING_FIRST_BYTE_TIMEOUT_MS;
  return DEFAULT_FIRST_BYTE_TIMEOUT_MS;
}

/**
 * 工具调用的增强执行结果：除回填给模型的文本外，还可携带本次执行落库产物的引用。
 * 引擎收到 artifact 时会在对应 tool_call step 之后追加 `artifact` step（实时推送 + 持久化），
 * 时间线即可渲染可点击跳转产物面板的迷你卡片。
 */
export interface ToolCallOutcome {
  outputText: string;
  artifact?: { artifactId: string; title: string };
  /** 本次执行最终产出/修改的文件绝对路径（写文件类工具回填，供变更面板显示真实文件名） */
  path?: string;
  /** 文件写入类工具产生的差异（随结果透传，供变更面板 before/after 对比） */
  fileDiff?: FileDiff;
  /** 工具内部产生的额外模型用量（子 Agent 委派回填，并入父循环用量统计） */
  usage?: TokenUsage & { estimated?: boolean };
  /** 工具内部消耗的额外工具轮数（子 Agent 委派回填，并入会话「N 轮工具」统计） */
  toolRounds?: number;
  /** use_skill 工具回传的技能证据；目录可见不算加载成功。 */
  skillUsage?: SkillUsageRecord;
}

type SettledChatToolOutcome = Omit<ToolCallOutcome, "outputText"> & {
  text: string;
  recovery?: ChatToolCallResult["recovery"];
};

/** 上下文窗口占用超过该比例触发历史压缩 */
const CONTEXT_BUDGET_RATIO = 0.75;

const COMPACTION_PROMPT =
  "你是对话压缩器。把下面的较早历史压缩成可继续工作的中文状态摘要，优先保留：当前目标、用户明确确认的事实与约束、已作出的决策、已完成事项、未解决问题和下一步。工具输出只保留影响结论或后续操作的结果；区分已验证事实与推测，不要把旧方案写成仍有效的指令，不要补造信息。控制在 300 字以内，直接输出摘要正文，不要前缀。";

/** 工具结果超过该字符数则就地截断（model-free 剪枝），保留开头 + 结尾 + 截断注记。
 * 吸收 DSH 的 toolResultPruner：在 LLM 摘要前先压工具输出——即使摘要失败，
 * 上下文里的工具结果也已缩短，等于直接减小本请求的 token 占用。
 *
 * 阈值对齐 DSH 默认（thresholdChars 8192 / head 4096 / tail 1024）。此前的 2400 太小：
 * 一次 `read_file`（上限 80000）、一条 `execute_command`（截断上限 32768）常态就超，
 * 于是「压缩」步骤在离窗口还很远时反复上屏，还把模型后续可能仍需引用的内容
 * 无谓地砍掉中间（本函数**不豁免** read_file，而 stub 那一档豁免）。
 * 注意：决定「要不要剪」的不是本阈值，而是 {@link shouldPruneToolResults} 的会话级预算门。 */
const TOOL_RESULT_PRUNE_LIMIT = 8192;

/** 压缩「无收益」判定阈值（吸收 atomcode 的 committed/refused 守卫）：摘要相对被压缩原文的
 * token 比例超过该值时，说明付了一次完整 LLM 调用却只换来几乎等长的摘要，不如直接丢最旧一轮。 */
const COMPACTION_NO_GAIN_RATIO = 0.85;

/** 三级压缩阶梯第 1 档 stub：历史超长工具结果改写成单行 stub 的字符下限（低于此不 stub）。 */
const STUB_KEEP_LIMIT = 320;
/** stub 单行里保留的「首行」前导字符数（供模型回忆该工具大致产出）。 */
const STUB_FIRST_LINE_KEEP = 80;
/** stub 豁免的工具：其长输出可能后续仍需引用（如 read_file 返回的文件内容），不压缩。 */
const STUB_EXEMPT_TOOLS = new Set(["read_file"]);
/** 工具结果剪枝标记：已带此标记的视为已压缩，prune 保持幂等，避免循环内二次截断死循环。 */
const TOOL_RESULT_PRUNED_MARKER = "[工具结果已截断";

/**
 * model-free 截断过长的工具结果消息（role:"tool"），保留**开头 + 结尾**并附截断注记。
 * 不动 toolCallId/toolCallName；非工具消息或不足上限的原文原样返回。
 *
 * 为什么两头留：工具输出里最有诊断价值的是尾部——报错栈末行、`N failed`、退出提示；
 * 只留头部会让模型拿着一份「中途截胡」的输出推因。顺带把 read_file 的 `[file-meta]` /
 * `[clipped-note]` 尾注也保住（它们本就在末行，原先一并被砍掉）。
 */
export function pruneToolResultMessages(messages: Message[]): Message[] {
  let changed = false;
  const pruned = messages.map((message) => {
    if (message.role !== "tool" || !message.content) return message;
    // 已带截断标记 → 视为已压缩，保持幂等（否则每次循环都二次截断、永不收敛）
    if (message.content.includes(TOOL_RESULT_PRUNED_MARKER)) return message;
    if (message.content.length <= TOOL_RESULT_PRUNE_LIMIT) return message;
    changed = true;
    const { text, omitted } = headTailClip(message.content, TOOL_RESULT_PRUNE_LIMIT);
    return {
      ...message,
      content: `${text}\n${TOOL_RESULT_PRUNED_MARKER}：原 ${message.content.length} 字符，已省略中间 ${omitted} 字符，保留开头与结尾]`,
    };
  });
  return changed ? pruned : messages;
}

/**
 * 工具结果剪枝的会话级门槛：只有估算占用**真的**接近窗口预算时才值得剪。
 *
 * 对齐 DSH 的触发语义——`compaction-basic` 的 pressure 路径先比 `measurement.totalTokens`
 * 与窗口压力阈值，未到阈值直接 `return null`，根本不调用 pruner。
 * 此前 Omni 把 pruner 提到了工具循环里**每轮无条件调用**，于是那条「压缩 / Context Prune」
 * 步骤的文案写着「上下文再次超出预算」，代码里却没有任何预算判断——只要本轮新产出一个
 * 超过阈值的工具结果就会剪一次并上屏：既刷屏，又在上下文宽裕时白白损失工具输出
 * （模型随后可能还要引用它，只能重读一次）。
 */
export function shouldPruneToolResults(
  messages: Message[],
  modelConfig?: ModelConfig,
  model = modelConfig?.id,
  tools?: ChatToolParam[],
): boolean {
  const budget = Math.floor(resolveContextWindow(modelConfig) * CONTEXT_BUDGET_RATIO);
  const currentTokens = estimateRequestTokens(messages, tools);
  const measured = measureContextTokens(
    currentTokens,
    findLatestContextSample(messages, model),
  );
  return measured.tokens > budget;
}

/**
 * 工具结果 stub 压缩（吸收 atomcode StubCompaction，三级压缩阶梯第 1 档）：
 * 把「历史中」的超长工具结果就地改写成单行 stub——零 LLM 调用、保留消息位置（单调）、
 * 不破坏前缀缓存断点，且豁免 read_file 等可能后续仍需引用的长内容。
 * 仅压缩最近一条 user 之前的历史工具结果，保留 active turn（最近一轮）的原样输出。
 */
export function stubToolResultMessages(messages: Message[]): { messages: Message[]; changed: boolean; stubbedCount: number } {
  const latestUserReverseIdx = [...messages].reverse().findIndex((m) => m.role === "user");
  const cut = latestUserReverseIdx < 0 ? messages.length : messages.length - 1 - latestUserReverseIdx;
  let changed = false;
  let stubbedCount = 0;
  const out = messages.map((message, idx) => {
    if (message.role !== "tool" || !message.content) return message;
    // 仅压缩历史工具结果，保留 active turn（最近一条 user 之后的工具输出）
    if (idx >= cut) return message;
    // 豁免 read_file：其返回可能是后续步骤要引用的文件内容
    if (message.toolCallName && STUB_EXEMPT_TOOLS.has(message.toolCallName)) return message;
    if (message.content.length <= STUB_KEEP_LIMIT) return message;
    changed = true;
    stubbedCount++;
    const firstLine = message.content.split("\n")[0].slice(0, STUB_FIRST_LINE_KEEP).replace(/\s+/g, " ");
    const failed = /工具执行失败/.test(message.content) ? "FAILED" : "ok";
    return {
      ...message,
      content: `[${message.toolCallName ?? "tool"} ${failed}: ${message.content.length} 字符, first: ${firstLine}…]`,
    };
  });
  return { messages: changed ? out : messages, changed, stubbedCount };
}

/** 压缩是否「无收益」：摘要 token 接近被压缩原文 token（超过比例阈值）即视为无收益。 */
export function isCompactionNoGain(summary: string, originalSliceTokens: number): boolean {
  if (originalSliceTokens <= 0) return false;
  return estimateTokens(summary) >= originalSliceTokens * COMPACTION_NO_GAIN_RATIO;
}

/** 成本估算：价格目录（USD/1M tokens）→ 本次调用成本；未收录返回 0（未知）。 */
function estimateCost(model: string, promptTokens: number, completionTokens: number) {
  const pricing = getModelPricing(model);
  if (!pricing) return 0;
  const input = pricing.input ?? 0;
  const output = pricing.output ?? 0;
  return (promptTokens / 1_000_000) * input + (completionTokens / 1_000_000) * output;
}

interface UsageAccumulator {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedPromptTokens: number;
  cacheObserved: boolean;
  /** 是否全部为真实 usage（任一估算即为 false） */
  allReal: boolean;
  /** 最近一次可映射回持久化会话的成功请求锚点。 */
  contextSample?: ContextUsageAnchor;
}

function emptyUsage(): UsageAccumulator {
  return {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cachedPromptTokens: 0,
    cacheObserved: false,
    allReal: true,
  };
}

function accumulateUsage(acc: UsageAccumulator, usage: TokenUsage | undefined, estimatedFor: { promptTokens: number; completionTokens: number }) {
  if (usage) {
    acc.promptTokens += usage.promptTokens;
    acc.completionTokens += usage.completionTokens;
    acc.totalTokens += usage.totalTokens;
    if (usage.cachedPromptTokens !== undefined) {
      acc.cachedPromptTokens += usage.cachedPromptTokens;
      acc.cacheObserved = true;
    }
  } else {
    acc.promptTokens += estimatedFor.promptTokens;
    acc.completionTokens += estimatedFor.completionTokens;
    acc.totalTokens += estimatedFor.promptTokens + estimatedFor.completionTokens;
    acc.allReal = false;
  }
}

function createContextSample(
  model: string,
  estimatedTokens: number,
  conversationTokens: number,
  usage: TokenUsage | undefined,
): ContextUsageAnchor | undefined {
  if (!usage || !model) return undefined;
  const promptTokens = Math.max(0, Math.round(usage.promptTokens));
  const heuristicTokens = Math.max(0, Math.round(estimatedTokens));
  const persistedConversationTokens = Math.max(0, Math.round(conversationTokens));
  return {
    promptTokens,
    conversationTokens: persistedConversationTokens,
    estimatedTokens: heuristicTokens,
    model,
  };
}

/**
 * 单次压缩：当请求超窗口预算时，把最旧的对话压缩成一条摘要（或摘要失败/无收益时丢最旧一轮）。
 * 纯函数式，不改传入数组。多次压缩与「压一次仍超预算」的溢出重试由 `compactHistoryIfNeeded` 循环驱动。
 */
async function compactOnce(options: {
  model: string;
  requestMessages: Message[];
  modelConfig?: ModelConfig;
  signal?: AbortSignal;
  tools?: ChatToolParam[];
  force?: boolean;
  trigger?: "auto" | "manual" | "precheck";
}): Promise<{ messages: Message[]; compaction?: { removedCount: number; fallback: boolean; cacheEpoch?: number; trace?: CompactionTrace } }> {
  const { model, requestMessages, modelConfig, signal, tools, force = false, trigger } = options;
  const contextWindow = resolveContextWindow(modelConfig);
  const budget = Math.floor(contextWindow * CONTEXT_BUDGET_RATIO);
  const estimated = measureContextTokens(
    estimateRequestTokens(requestMessages, tools),
    findLatestContextSample(requestMessages, model),
  ).tokens;

  if (!force && estimated <= budget) {
    return { messages: requestMessages };
  }

  // 找出可压缩区间：有足够历史时保护最近两轮；短对话至少保当前轮，避免超窗时无内容可压缩。
  const compactableStart = requestMessages.findIndex((m) => m.role !== "system");
  if (compactableStart < 0) return { messages: requestMessages };
  const userIndexes = requestMessages
    .map((message, index) => message.role === "user" ? index : -1)
    .filter((index) => index >= 0);
  if (userIndexes.length === 0) return { messages: requestMessages };
  const protectedTurns = userIndexes.length >= 3 ? 2 : 1;
  const compactableEnd = userIndexes[Math.max(0, userIndexes.length - protectedTurns)];

  const slice = requestMessages.slice(compactableStart, compactableEnd);
  if (slice.length < 2) {
    // 没有更早的历史可压缩，保留保护区原文（由模型侧尽力而为）
    return { messages: requestMessages };
  }

  // 只压缩最旧的 60%，保留近端细节（sacred floor：system/知识库与保护区内的近期往返）
  const sliceBudget = Math.floor(slice.length * 0.6);
  const compactSlice = slice.slice(0, Math.max(2, sliceBudget));
  const leading = requestMessages.slice(0, compactableStart);
  // 摘要前先 model-free 剪枝工具结果（吸 DSH toolResultPruner）：减小摘要请求体量，
  // 且即使摘要失败，retained 里的工具输出也已缩短，直接降低本请求上下文占用。
  const prunedSlice = pruneToolResultMessages(compactSlice);
  const prunedRetained = pruneToolResultMessages(requestMessages.slice(compactableStart + compactSlice.length));
  const droppedOldest = pruneToolResultMessages(requestMessages.slice(compactableStart + 2));

  try {
    const response = await withFirstByteRetry(signal, (retryBudget) =>
      modelRegistry.chat({
        model,
        messages: [{ role: "system", content: COMPACTION_PROMPT }, ...prunedSlice],
        stream: false,
        signal,
        retryBudget,
        timeoutMs: resolveFirstByteTimeoutMs(false, modelConfig),
        options: { maxTokens: 600, temperature: 0.2 },
      })
    );
    const summary = response.content.trim();
    if (summary && summary.length > 20) {
      // 无收益守卫（吸 atomcode committed/refused）：摘要几乎与原文等长则放弃摘要压缩，
      // 回退丢最旧一轮而非插入一条等长摘要反而徒增一次 LLM 调用。
      if (isCompactionNoGain(summary, estimatePromptTokens(compactSlice))) {
        return {
          messages: [...leading, ...droppedOldest],
          compaction: {
            removedCount: 2,
            fallback: true,
            trace: {
              id: `compact_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
              at: Date.now(),
              trigger: trigger ?? "auto",
              method: "summarize",
              state: "no-gain",
              removedCount: 2,
              beforeTokens: estimatePromptTokens(compactSlice),
              afterTokens: estimatePromptTokens([...leading, ...droppedOldest]),
            },
          },
        };
      }
      // 保留前部 system/knowledge 消息 + 摘要 + 近端保留消息（工具结果已剪枝）
      return {
        messages: [...leading, { role: "assistant" as const, content: `【历史对话摘要】${summary}` }, ...prunedRetained],
        compaction: {
          removedCount: compactSlice.length,
          fallback: false,
          trace: {
            id: `compact_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
            at: Date.now(),
            trigger: trigger ?? "auto",
            method: "summarize",
            state: "applied",
            removedCount: compactSlice.length,
            beforeTokens: estimatePromptTokens(compactSlice),
            afterTokens: estimatePromptTokens([...leading, ...prunedRetained]),
            sourceRange: { start: compactableStart, end: compactableStart + compactSlice.length },
            summaryFingerprint: skillContentFingerprint(summary),
          },
        },
      };
    }
  } catch {
    // 摘要失败：走丢弃兜底
  }

  // 兜底：丢掉最旧一轮对话（保留 system/knowledge 与近端；工具结果已剪枝）
  return {
    messages: [...leading, ...droppedOldest],
    compaction: {
      removedCount: 2,
      fallback: true,
      trace: {
        id: `compact_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
        at: Date.now(),
        trigger: trigger ?? "auto",
        method: "summarize",
        state: "failed",
        removedCount: 2,
        beforeTokens: estimated,
        afterTokens: estimatePromptTokens([...leading, ...droppedOldest]),
      },
    },
  };
}

/**
 * 用户主动执行 `/compact`：不依赖当前是否已经超出上下文预算，直接压缩可压缩的旧历史。
 * 仍然保留 system/knowledge、近期保护区和当前轮内容，行为与自动压缩一致。
 */
export async function compactHistoryNow(options: {
  model: string;
  requestMessages: Message[];
  modelConfig?: ModelConfig;
  signal?: AbortSignal;
  tools?: ChatToolParam[];
  /** Pre-send Host pressure check; compacted history is not persisted. */
  trigger?: "manual" | "precheck";
}): Promise<{ messages: Message[]; compaction?: { removedCount: number; fallback: boolean; cacheEpoch?: number; trace?: CompactionTrace } }> {
  return compactOnce({ ...options, force: options.trigger === "precheck" ? false : true, trigger: options.trigger ?? "manual" });
}

/**
 * TokenBudget 压缩：直接丢弃最旧历史、只保留「系统前缀 + 近端滑动窗口」，**零 LLM 调用**。
 * 对齐 codex-main 的 TokenBudget「开新上下文窗口」思路——成本敏感时跳过摘要，用上下文损失换算力。
 * 滑动窗口从末尾向前累加消息，直到逼近预算上限；始终保留至少最后一条消息（避免清空），
 * 因此当「仅剩 system + 一条仍超预算」时已无可砍空间，调用方据此停止循环。
 */
function applyTokenBudgetReset(messages: Message[], budget: number): { messages: Message[]; removedCount: number } {
  const leadingEnd = messages.findIndex((m) => m.role !== "system");
  const leading = leadingEnd < 0 ? [] : messages.slice(0, leadingEnd);
  const rest = leadingEnd < 0 ? messages : messages.slice(leadingEnd);
  const kept: Message[] = [];
  let used = 0;
  for (let j = rest.length - 1; j >= 0; j--) {
    const tokens = estimatePromptTokens([rest[j]]);
    // 至少保留最后一条；其余需能在预算内才纳入窗口
    if (kept.length === 0 || used + tokens <= budget) {
      kept.unshift(rest[j]);
      used += tokens;
    } else {
      break;
    }
  }
  return { messages: [...leading, ...kept], removedCount: rest.length - kept.length };
}

/**
 * 上下文预算压缩（带溢出重试）：超窗时循环压缩最旧部分，直到进入预算或无可压缩区间。
 * 单次压缩见 `compactOnce`；本函数在「压一次仍超预算」的极端长对话下继续升级压缩，
 * 而非压一次就放行（避免溢出窗口导致模型侧截断/报错）。guard 防极端死循环。
 */
export async function compactHistoryIfNeeded(options: {
  model: string;
  requestMessages: Message[];
  modelConfig?: ModelConfig;
  signal?: AbortSignal;
  tools?: ChatToolParam[];
  /** 压缩策略；缺省 summarize（LLM 摘要）。token_budget 走零 LLM 滑动窗口重置。 */
  compactionStrategy?: CompactionStrategy;
  trigger?: "auto" | "manual" | "precheck";
}): Promise<{ messages: Message[]; compaction?: { removedCount: number; fallback: boolean; cacheEpoch?: number; trace?: CompactionTrace } }> {
  let current = options.requestMessages;
  let lastCompaction: { removedCount: number; fallback: boolean; cacheEpoch?: number; trace?: CompactionTrace } | undefined;
  // cache_epoch：历史前缀被改写（stub/truncate/summarize）的次数，标记前缀缓存断点。
  // 提供方支持前缀缓存时，可据此在断点插入 cache breakpoint，避免每次压缩都打断前缀缓存。
  let cacheEpoch = 0;
  const trigger = options.trigger ?? "auto";
  for (let guard = 0; guard < 16; guard++) {
    const contextWindow = resolveContextWindow(options.modelConfig);
    const budget = Math.floor(contextWindow * CONTEXT_BUDGET_RATIO);
    const measured = (messages: Message[]) => measureContextTokens(
      estimateRequestTokens(messages, options.tools),
      findLatestContextSample(messages, options.model),
    ).tokens;
    if (measured(current) <= budget) {
      return { messages: current, compaction: lastCompaction };
    }
    // 第 1 档 stub：历史超长工具结果改单行（零 LLM、保前缀缓存、保留 active turn）
    const stubbed = stubToolResultMessages(current);
    if (stubbed.changed) {
      cacheEpoch++;
      const trace: CompactionTrace = {
        ...baseCompactionTrace(trigger),
        method: "stub",
        state: "applied",
        removedCount: stubbed.stubbedCount,
        beforeTokens: measured(current),
        cacheEpoch,
      };
      if (measured(stubbed.messages) <= budget) {
        return { messages: stubbed.messages, compaction: { ...trace, removedCount: 0, fallback: false } };
      }
      current = stubbed.messages;
      lastCompaction = { ...trace, removedCount: stubbed.stubbedCount, fallback: false, cacheEpoch };
      continue;
    }
    // 第 2 档 truncate：对（仍超长的）工具结果做 model-free 硬截断（吸 DSH toolResultPruner）
    const truncated = pruneToolResultMessages(current);
    if (truncated !== current) {
      cacheEpoch++;
      const trace: CompactionTrace = {
        ...baseCompactionTrace(trigger),
        method: "truncate",
        state: "applied",
        removedCount: 0,
        beforeTokens: measured(current),
        cacheEpoch,
      };
      if (measured(truncated) <= budget) {
        return { messages: truncated, compaction: { ...trace, removedCount: 0, fallback: false } };
      }
      current = truncated;
      lastCompaction = { ...trace, removedCount: 0, fallback: false, cacheEpoch };
      continue;
    }
    // 第 3 档：据策略压缩最旧区间。
    // token_budget：零 LLM 滑动窗口重置（直接丢最旧历史，保近端）。
    if (options.compactionStrategy === "token_budget") {
      const reset = applyTokenBudgetReset(current, budget);
      // 无可砍空间（仅剩 system + 一条仍超预算）→ 停止避免死循环
      if (reset.removedCount === 0) {
        return { messages: current, compaction: lastCompaction };
      }
      cacheEpoch++;
      current = reset.messages;
      lastCompaction = {
        removedCount: reset.removedCount,
        fallback: true,
        cacheEpoch,
        trace: {
          ...baseCompactionTrace(trigger),
          method: "token-budget",
          state: "fallback",
          removedCount: reset.removedCount,
          beforeTokens: measured(current),
          cacheEpoch,
        },
      };
      continue;
    }
    // summarize（默认）：LLM 摘要最旧可压缩区间（含无收益守卫 + 兜底丢最旧一轮）
    const result = await compactOnce({ ...options, requestMessages: current, trigger });
    // 无进展（消息数未减）说明已无可压缩区间，停止避免死循环
    if (result.messages.length >= current.length) {
      return { messages: result.messages, compaction: result.compaction ?? lastCompaction };
    }
    if (result.compaction && !result.compaction.fallback) cacheEpoch++;
    current = result.messages;
    lastCompaction = result.compaction;
  }
  return { messages: current, compaction: lastCompaction };
}

function baseCompactionTrace(trigger: "auto" | "manual" | "precheck"): Omit<CompactionTrace, "method" | "state" | "removedCount"> {
  return {
    id: `compact_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
    at: Date.now(),
    trigger,
  };
}

/** 工具是否声明了并行安全（concurrencySafe 契约）：MCP 与未声明工具一律视为不安全（保守默认）。 */
function isConcurrencySafeTool(name: string): boolean {
  return getToolManifestById(name)?.concurrencySafe === true;
}

/**
 * 依据 concurrencySafe 声明把同轮工具调用切分为执行块（对齐 harness 的 isConcurrencySafe 契约）：
 * 连续的安全只读调用合入同一块并行执行；任何未声明安全的调用（写入/shell/安装/子 Agent/MCP）
 * 独占一块，块间严格串行，块内 Promise.all。返回块序列，块内元素顺序与原数组一致。
 */
export function partitionToolCallsForExecution(
  toolCalls: ChatToolCall[],
  isSafe: (name: string) => boolean
): ChatToolCall[][] {
  const chunks: ChatToolCall[][] = [];
  for (const call of toolCalls) {
    const previous = chunks[chunks.length - 1]?.[0];
    if (isSafe(call.name) && previous && isSafe(previous.name)) {
      chunks[chunks.length - 1].push(call);
    } else {
      chunks.push([call]);
    }
  }
  return chunks;
}

/**
 * 工具调用循环：流式发起（文本实时回显），模型发起 tool_calls → 并行执行 →
 * 结果回填 → 再次流式请求，直到给出最终回复、轮数耗尽或检测到无进展。
 *
 * 终止条件有三：① 模型不再发起工具调用（正常收尾）；② 轮数达到硬顶 MAX_TOOL_ROUNDS
 * （中途每跑满 TOOL_ROUND_SEGMENT 轮自动续跑并上屏一次延长动作）；③ 同一工具 + 同参数
 * 连续重复 REPEAT_CALL_LIMIT 次（无进展守卫，该轮工具不执行）。
 * ②③ 均不报错：追加一条说明当前进度的最终请求降级收尾，并提示用户可回复「继续」推进。
 */
async function runToolLoop(options: {
  model: string;
  requestMessages: Message[];
  /** 中性 per-call 请求旋钮（温度/上限/推理力度/工具选择），由引擎统一构造 */
  chatOptions?: ChatOptions;
  tools: ChatToolParam[];
  signal?: AbortSignal;
  modelConfig?: ModelConfig;
  /** 原始持久化会话消息；只用于给普通无工具调用回合记录上下文锚点。 */
  contextSurfaceMessages?: Message[];
  /** 首包超时（毫秒），覆盖默认 60s；thinking/非流式请求通常更长 */
  timeoutMs?: number;
  onChunk?: (chunk: string) => void;
  onReasoning?: (reasoning: string) => void;
  /** 每个工具调用执行完成时回调（实时上屏 UI 的「思考过程」步骤） */
  onToolStep?: (step: ChatStep) => void;
  executeToolCall: (toolCall: ChatToolCall) => Promise<string | ToolCallOutcome>;
  /** 本轮提示词可见的技能目录；实际 use_skill 事件会在此基础上追加。 */
  skillUsage?: SkillUsageRecord[];
}): Promise<{
  content: string;
  model: string;
  usage: UsageAccumulator;
  toolRounds: number;
  reasoning: string;
  toolCallResults: ChatToolCallResult[];
  steps: ChatStep[];
  generationDurationMs: number;
  modelDurationMs: number;
  ttftDurationMs: number;
  ttftSamples: number;
  skillUsage: SkillUsageRecord[];
}> {
  const {
    model,
    requestMessages,
    chatOptions,
    tools,
    signal,
    modelConfig,
    contextSurfaceMessages,
    timeoutMs,
    onChunk,
    onReasoning,
    onToolStep,
    executeToolCall,
    skillUsage: initialSkillUsage,
  } = options;
  let workingMessages = [...requestMessages];
  const usage = emptyUsage();
  let reasoning = "";
  let roundReasoning = "";
  const allToolCallResults: ChatToolCallResult[] = [];
  const steps: ChatStep[] = [];
  const skillUsageMap = new Map<string, SkillUsageRecord>();
  for (const record of initialSkillUsage ?? []) {
    skillUsageMap.set(`${record.state}:${record.skillId}:${record.contentHash}`, record);
  }
  // 工具内部消耗的额外工具轮数（子 Agent 委派回填，跨轮累计）
  let extraToolRounds = 0;
  let generationDurationMs = 0;
  let modelDurationMs = 0;
  let ttftDurationMs = 0;
  let ttftSamples = 0;
  const canStream = modelConfig?.supportsStreaming !== false;
  /** 实际跑满的工具轮数（正常收尾取当轮序号；预算耗尽/无进展中断取已完成的轮数） */
  let executedRounds = 0;
  let stopReason: "budget" | "repeat" = "budget";
  let repeatDetail = "";
  const repeatGuard = new ToolRepeatGuard();

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    if (signal?.aborted) {
      throw new DOMException("Request aborted", "AbortError");
    }

    const requestStartedAt = performance.now();
    let firstChunkAt: number | null = null;
    let lastChunkAt: number | null = null;
    let response;
    /** 本轮模型 content 缓冲区。当本轮存在 tool_calls 时，先把 content 攒下来，
     * 等本批工具全部执行完成后再一次性输出，避免用户看到「工具还在转，正文已经出来」的错乱顺序。 */
    let roundContentBuffer = "";
    if (canStream) {
      response = await withFirstByteRetry(signal, (retryBudget) =>
        modelRegistry.chatStream(
          {
            messages: workingMessages,
            model,
            stream: true,
            tools,
            signal,
            retryBudget,
            timeoutMs,
            options: chatOptions,
          },
          (chunk) => {
            if (signal?.aborted) return;
            if (chunk.reasoning || chunk.content) {
              const receivedAt = performance.now();
              firstChunkAt ??= receivedAt;
              lastChunkAt = receivedAt;
            }
            if (chunk.reasoning) {
              reasoning += chunk.reasoning;
              roundReasoning += chunk.reasoning;
              onReasoning?.(chunk.reasoning);
            }
            if (chunk.content) {
              roundContentBuffer += chunk.content;
            }
          }
        ),
        () => firstChunkAt !== null,
      );
    } else {
      response = await withFirstByteRetry(signal, (retryBudget) =>
        modelRegistry.chat({
          messages: workingMessages,
          model,
          stream: false,
          tools,
          signal,
          retryBudget,
          timeoutMs,
          options: chatOptions,
        })
      );
      // 非流式响应：把模型一次性返回的 reasoning 文本累加到本轮 reasoning（与流式分支语义对齐）
      if (response.reasoning) {
        reasoning += response.reasoning;
        roundReasoning += response.reasoning;
        onReasoning?.(response.reasoning);
      }
      if (response.content) {
        roundContentBuffer += response.content;
      }
    }
    const requestFinishedAt = performance.now();
    const requestDurationMs = requestFinishedAt - requestStartedAt;
    modelDurationMs += requestDurationMs;
    if (firstChunkAt !== null) {
      ttftDurationMs += Math.max(0, firstChunkAt - requestStartedAt);
      ttftSamples += 1;
    }
    const observedDecodeMs = firstChunkAt !== null && lastChunkAt !== null
      ? lastChunkAt - firstChunkAt
      : 0;
    generationDurationMs += observedDecodeMs > 0
      ? observedDecodeMs
      : requestFinishedAt - requestStartedAt;

    const requestEstimatedTokens = estimateRequestTokens(workingMessages, tools);
    accumulateUsage(usage, response.usage, {
      promptTokens: requestEstimatedTokens,
      completionTokens: estimateTokens(response.content ?? ""),
    });

    if (!response.toolCalls || response.toolCalls.length === 0) {
      if (round === 0) {
        usage.contextSample = createContextSample(
          model,
          requestEstimatedTokens,
          estimatePromptTokens(contextSurfaceMessages ?? workingMessages),
          response.usage,
        );
      }
      if (roundReasoning.trim()) {
        steps.push({ type: "reasoning", text: roundReasoning });
        roundReasoning = "";
      }
      if (roundContentBuffer) {
        onChunk?.(roundContentBuffer);
      }
      return {
        content: roundContentBuffer || response.content || "",
        model: response.model,
        usage,
        toolRounds: round + 1 + extraToolRounds,
        reasoning,
        toolCallResults: allToolCallResults,
        steps,
        skillUsage: [...skillUsageMap.values()],
        generationDurationMs,
        modelDurationMs,
        ttftDurationMs,
        ttftSamples,
      };
    }

    // 本轮 reasoning 增量 → step（本轮 reasoning 在工具调用之前发生）
    if (roundReasoning.trim()) {
      steps.push({ type: "reasoning", text: roundReasoning });
      roundReasoning = "";
    }

    const repeatCalls = response.toolCalls.map((call) => ({ name: call.name, arguments: call.arguments ?? "" }));
    if (repeatGuard.shouldStop(repeatCalls)) {
      repeatDetail = response.toolCalls[0]?.name ?? "tool batch";
      stopReason = "repeat";
      const repeatStep: ChatStep = {
        type: "action",
        label: "整理",
        title: "已有信息",
        icon: "ListChecks",
        detail: `相同工具批次没有带来新信息，已整理已有结果，避免重复执行「${repeatDetail}」`,
      };
      steps.push(repeatStep);
      onToolStep?.(repeatStep);
      break;
    }

    const assistantMsg: Message = {
      role: "assistant",
      content: response.content ?? "",
      toolCalls: response.toolCalls,
    };
    // 实时上屏：本轮全部工具调用并行开始，先推送 running 过渡态（不进 steps 数组，
    // 避免瞬时状态被持久化；完成后由运行时把同工具同参数的 running 步骤原地升级为结果行）。
    for (const toolCall of response.toolCalls) {
      onToolStep?.({ type: "tool_call", name: toolCall.name, arguments: toolCall.arguments, result: "", status: "running" });
    }

    // 并行执行本轮工具调用（concurrencySafe 契约：连续只读调用同块并行，
    // 写类/shell/子 Agent 独占执行、与其余调用串行），结果顺序与 tool_calls 一致。
    const executionChunks = partitionToolCallsForExecution(response.toolCalls, isConcurrencySafeTool);
    const mixedClarification = isMixedClarificationBatch(response.toolCalls);
    const outcomes = new Array<SettledChatToolOutcome>(response.toolCalls.length);
    let chunkCursor = 0;
    let stopDispatch = false;
    for (const chunk of executionChunks) {
      if (stopDispatch || signal?.aborted) {
        chunk.forEach((toolCall, index) => {
          outcomes[chunkCursor + index] = {
            text: `执行中断，「${toolCall.name}」尚未派发；没有自动补跑。`,
            recovery: "not-dispatched",
          };
        });
        chunkCursor += chunk.length;
        stopDispatch = true;
        continue;
      }
      const settled = await Promise.all(
        chunk.map(async (toolCall): Promise<SettledChatToolOutcome> => {
          try {
            if (signal?.aborted) throw new ToolNotDispatchedError();
            if (mixedClarification) return { text: MIXED_CLARIFICATION_RESULT };
            const raw = await executeToolCall(toolCall);
            if (typeof raw === "string") {
              return { text: raw };
            }
          return {
            text: raw.outputText,
            artifact: raw.artifact,
            path: raw.path,
            fileDiff: raw.fileDiff,
            usage: raw.usage,
            toolRounds: raw.toolRounds,
            skillUsage: raw.skillUsage,
          };
          } catch (error) {
            if (error instanceof ToolNotDispatchedError) {
              return { text: `执行中断，「${toolCall.name}」尚未派发；没有自动补跑。`, recovery: "not-dispatched" };
            }
            if (error instanceof ToolOutcomeUnknownError || signal?.aborted) {
              return { text: `「${toolCall.name}」的执行结果未知，需要人工核对；没有自动重试。`, recovery: "unknown-outcome" };
            }
            return { text: `工具执行失败：${error instanceof Error ? error.message : String(error)}` };
          }
        })
      );
      settled.forEach((outcome, index) => {
        outcomes[chunkCursor + index] = outcome;
        if (outcome.recovery) stopDispatch = true;
      });
      chunkCursor += chunk.length;
    }
    // 工具内部产生的额外模型用量（子 Agent 委派）并入父循环统计：
    // token 直接累加；estimated 标记污染 allReal（会话统计的「估算」徽标随之点亮）。
    for (const outcome of outcomes) {
      if (outcome.usage) {
        usage.promptTokens += outcome.usage.promptTokens;
        usage.completionTokens += outcome.usage.completionTokens;
        usage.totalTokens += outcome.usage.totalTokens;
        if (outcome.usage.estimated) usage.allReal = false;
      }
      if (typeof outcome.toolRounds === "number") {
        extraToolRounds += outcome.toolRounds;
      }
    }
    // 记录本轮全部 tool_call 结果（按时间/调用顺序追加），供 UI 思考块渲染步骤
    response.toolCalls.forEach((toolCall, index) => {
      const outcome = outcomes[index];
      const result = outcome.text;
      const isError = Boolean(outcome.recovery) || result.startsWith("工具执行失败");
      const stepRecord: ChatToolCallResult = {
        id: toolCall.id,
        name: toolCall.name,
        arguments: toolCall.arguments,
        result,
        isError,
        round,
        path: outcome.path,
        fileDiff: outcome.fileDiff,
        ...(outcome.skillUsage ? { skillUsage: outcome.skillUsage } : {}),
        ...(outcome.recovery ? { recovery: outcome.recovery } : {}),
      };
      allToolCallResults.push(stepRecord);
      // steps 流：本轮工具调用按执行顺序追加
      const step: ChatStep = {
        type: "tool_call",
        ...(outcome.recovery ? { id: toolCall.id } : {}),
        name: toolCall.name,
        arguments: toolCall.arguments,
        result,
        isError,
        path: outcome.path,
        fileDiff: outcome.fileDiff,
        ...(outcome.skillUsage ? { skillUsage: outcome.skillUsage } : {}),
        ...(outcome.recovery ? { recovery: outcome.recovery } : {}),
      };
      steps.push(step);
      // 实时上屏：每完成一个工具调用立刻通知 UI（WorkBuddy 式「边执行边看到步骤」体验）
      onToolStep?.(step);
      // 工具执行落库了交付产物 → 紧跟 tool_call 追加 artifact step（时间线渲染可点击的产物迷你卡片）
      if (outcome.artifact) {
        const artifactStep: ChatStep = {
          type: "artifact",
          artifactId: outcome.artifact.artifactId,
          title: outcome.artifact.title,
        };
        steps.push(artifactStep);
        onToolStep?.(artifactStep);
      }
      if (outcome.skillUsage) {
        const record = outcome.skillUsage;
        skillUsageMap.set(`${record.state}:${record.skillId}:${record.contentHash}:${record.failureReason ?? ""}`, record);
      }
    });
    const shouldWarnRepeat = repeatGuard.record(repeatCalls, outcomes.map((outcome) => ({
      content: outcome.text,
      ...(outcome.recovery ? { isError: true } : {}),
      effect: {
        path: outcome.path,
        fileDiff: outcome.fileDiff,
        artifact: outcome.artifact,
        skillUsage: outcome.skillUsage,
      },
    })));
    // 本批工具全部执行完成，再把本轮正文一次性输出，保证正文出现在工具步骤之后。
    if (roundContentBuffer) {
      onChunk?.(roundContentBuffer);
    }
    const toolMessages: Message[] = response.toolCalls.map((toolCall, index) => ({
      role: "tool",
      content: outcomes[index].text,
      toolCallId: toolCall.id,
      toolCallName: toolCall.name,
    }));
    workingMessages = [...workingMessages, assistantMsg, ...toolMessages];
    if (shouldWarnRepeat) workingMessages.push({ role: "user", content: REPEAT_TOOL_WARNING });
    signal?.throwIfAborted();
    if (stopDispatch) {
      if (outcomes.some((outcome) => outcome.recovery === "unknown-outcome")) {
        throw new ToolOutcomeUnknownError("工具执行结果未知，已停止本轮后续派发；请核对副作用后再继续。");
      }
      throw new DOMException("工具在派发前已取消。", "AbortError");
    }

    // 步间压力预检（改造4 触发双保险·二）：工具结果回填后上下文可能再次超预算。
    // 1) **先过会话级预算门**（shouldPruneToolResults）：没接近超窗就不剪——既避免「压缩」步骤
    //    无谓刷屏，也避免在上下文宽裕时把模型后续仍需引用的工具输出砍掉中间。
    //    真超窗时才 model-free 剪枝本轮（及历史）工具结果，零 LLM 调用即降占用
    //    （当前轮工具结果位于「最近 user」之后，受 sacred_floor 保护无法被摘要压缩，只能走剪枝）；
    // 2) 仍存在可压缩历史（最近 user 之前 ≥2 条）时才交给 compactHistoryIfNeeded 循环再压，
    //    避免仅当前轮溢出时白白发起一次摘要 LLM 调用（溢出重试由其内部循环保障）。
    // 仅在确有剪枝/压缩时才上屏动作步骤。
    const pruned = shouldPruneToolResults(workingMessages, modelConfig, model, tools)
      ? pruneToolResultMessages(workingMessages)
      : workingMessages;
    const hasCompletableHistory = (() => {
      const cs = pruned.findIndex((m) => m.role !== "system");
      if (cs < 0) return false;
      const lu = [...pruned].reverse().findIndex((m) => m.role === "user");
      if (lu < 0) return false;
      return pruned.slice(cs, pruned.length - 1 - lu).length >= 2;
    })();
    const precheck = hasCompletableHistory
      ? await compactHistoryIfNeeded({
          model,
          requestMessages: pruned,
          modelConfig,
          signal,
          tools,
          compactionStrategy: chatOptions?.compactionStrategy,
          trigger: "precheck",
        })
      : { messages: pruned };
    if (precheck.messages.length < workingMessages.length) {
      workingMessages = precheck.messages;
      const compactionStep: ChatStep = {
        type: "action",
        label: "压缩",
        title: "Context Compaction",
        icon: "Archive",
      ...(precheck.compaction?.trace ? { compactionTrace: precheck.compaction.trace } : {}),
        detail: precheck.compaction?.fallback
          ? "工具轮次间上下文再次超出预算，已丢弃最旧历史消息"
          : `工具轮次间上下文再次超出预算，已压缩 ${precheck.compaction?.removedCount ?? 0} 条最旧消息`,
      };
      steps.push(compactionStep);
      onToolStep?.(compactionStep);
    } else if (pruned !== workingMessages) {
      // 仅工具结果被剪枝（未触发摘要压缩），也上屏一条轻量动作
      workingMessages = pruned;
      const pruneStep: ChatStep = {
        type: "action",
        label: "压缩",
        title: "Context Prune",
        icon: "Archive",
        detail: "工具轮次间上下文再次超出预算，已剪枝超长工具结果",
      };
      steps.push(pruneStep);
      onToolStep?.(pruneStep);
    }

    executedRounds = round + 1;
    // 软上限续跑：跑满一段预算且仍有后续轮次可走时，上屏一次「延长预算」动作。
    // 对齐 atomcode goal_cap_stop_note 的语义——预算是可继续推进的额度，不是失败信号；
    // 长任务里让用户看得见「仍在推进」，而不是突然被告知停下。
    if (executedRounds % TOOL_ROUND_SEGMENT === 0 && executedRounds < MAX_TOOL_ROUNDS) {
      const extendStep: ChatStep = {
        type: "action",
        label: "延长",
        title: "Extended Tool Budget",
        icon: "RefreshCw",
        detail: `已完成 ${executedRounds} 轮工具调用，任务尚未结束，自动延长 ${TOOL_ROUND_SEGMENT} 轮预算`,
      };
      steps.push(extendStep);
      onToolStep?.(extendStep);
    }
  }

  // 循环退出收尾（不再给工具，避免继续循环）：追加一条系统侧说明，让模型交代真实进度，
  // 而不是宣告失败。文案对齐 atomcode goal_cap_stop_note：预算用尽只是「额度用完」，不是任务失败。
  const stopNote =
    stopReason === "repeat"
      ? `相同工具批次没有带来新信息。请基于已有结果整理当前进展；如果仍需继续，请调整问题或补充信息。`
      : `本轮工具调用预算已用尽（已执行 ${executedRounds} 轮）。请基于目前已完成的步骤，直接给出当前进度与结论；若有未完成的部分，请明确列出还差什么，用户可以回复「继续」来推进，不要说无法继续或任务失败。`;
  const degradeMessages: Message[] = [
    ...workingMessages,
    { role: "user", content: stopNote },
  ];
  const degradeStartedAt = performance.now();
  const response = await withFirstByteRetry(signal, (retryBudget) =>
    modelRegistry.chat({
      messages: degradeMessages,
      model,
      stream: false,
      signal,
      retryBudget,
      timeoutMs: resolveFirstByteTimeoutMs(false, modelConfig),
      options: chatOptions,
    })
  );
  const degradeFinishedAt = performance.now();
  generationDurationMs += degradeFinishedAt - degradeStartedAt;
  modelDurationMs += degradeFinishedAt - degradeStartedAt;
  accumulateUsage(usage, response.usage, {
    promptTokens: estimatePromptTokens(degradeMessages),
    completionTokens: estimateTokens(response.content ?? ""),
  });
  return {
    content: response.content ?? "",
    model: response.model,
    usage,
    toolRounds: executedRounds + extraToolRounds,
    reasoning,
    toolCallResults: allToolCallResults,
    steps,
    generationDurationMs,
    modelDurationMs,
    ttftDurationMs,
    ttftSamples,
    skillUsage: [...skillUsageMap.values()],
  };
}

/** Low-level model turn; taskExecutor normalizes its structured metadata with every other runtime. */
export async function executeChatTurnRaw(options: {
  model: string;
  messages: Message[];
  signal?: AbortSignal;
  systemPrompt?: string;
  project?: Project | null;
  /** Effective session workspace, pinned when the session was created. */
  workspacePath?: string;
  relatedContext?: {
    memories?: ProjectMemoryRecord[];
    summaries?: SessionSummaryRecord[];
  };
  enabledToolNames?: string[];
  enabledToolDescriptions?: Record<string, string>;
  onChunk?: (chunk: string) => void;
  onReasoning?: (reasoning: string) => void;
  /** 每个工具调用执行完成时回调（实时上屏 UI 的「思考过程」步骤） */
  onToolStep?: (step: ChatStep) => void;
  knowledgeQuery?: string | null;
  knowledgeCollectionId?: string | null;
  enableKnowledgeContext?: boolean;
  enableMemoryExtraction?: boolean;
  enableProfileExtraction?: boolean;
  enableSummaryExtraction?: boolean;
  enableToolProtocol?: boolean;
  /** 只注入这些 id 的技能提示（专家模式/子 Agent 按专家绑定过滤）；缺省 = 全部已启用技能 */
  enabledSkillIds?: string[];
  /** function calling：工具声明；与 executeToolCall 同时提供时启用工具循环 */
  tools?: ChatToolParam[];
  /** 执行一次模型发起的工具调用，返回结果文本（或携带落库产物引用的增强结果） */
  executeToolCall?: (toolCall: ChatToolCall) => Promise<string | ToolCallOutcome>;
}): Promise<ChatExecutionResult> {
  const {
    model,
    messages,
    signal,
    systemPrompt = DEFAULT_SYSTEM_PROMPT,
    project,
    workspacePath,
    relatedContext,
    enabledToolNames,
    enabledToolDescriptions,
    onChunk,
    onReasoning,
    onToolStep,
    knowledgeQuery,
    knowledgeCollectionId,
    enableKnowledgeContext = true,
    enableMemoryExtraction = Boolean(project && project.memoryScope !== "off"),
    enableProfileExtraction = true,
    enableSummaryExtraction = true,
    enableToolProtocol = false,
    enabledSkillIds,
    tools,
    executeToolCall,
  } = options;

  if (signal?.aborted) {
    throw new DOMException("Request aborted", "AbortError");
  }

  const registeredProviders = modelRegistry.getRegisteredProviders();
  if (registeredProviders.length === 0) {
    throw new Error("请先配置至少一个提供方");
  }

  const adapter = modelRegistry.getAdapterForModel(model);
  if (!adapter) {
    throw new Error(`模型 "${model}" 对应的提供方尚未配置`);
  }

  const modelConfig = modelRegistry.getModelConfig(model);
  // 请求参数偏好按模型隔离（每个模型可在「模型配置」里单独设定）
  const preferences = getUsagePreferencesForModel(model);
  // 中性 per-call 选项：用户选择的档位只在模型声明支持时下发。
  const chatOptions = defaultChatOptions(modelConfig, {
    temperature: preferences.temperature,
    maxOutputTokens: preferences.maxOutputTokens,
  }, {
    reasoningEffort: resolvePreferredReasoningEffort(modelConfig, preferences.reasoningEffort),
    compactionStrategy: preferences.costSaverCompaction ? "token_budget" : "summarize",
  });
  const personaConfig = await loadPersonaConfig();
  const hasImages = messages.some((message) => (message.images?.length ?? 0) > 0);
  if (hasImages && !modelConfig?.supportsVision) {
    throw new Error("当前模型不支持图片输入");
  }

  // 引擎级动作（知识检索 / 历史压缩等）：实时推送时间线 + 记入最终 steps
  const engineActions: ChatStep[] = [];
  const compactionTracesRef: { current: CompactionTrace[] } = { current: [] };
  const emitEngineAction = (step: ChatStep) => {
    engineActions.push(step);
    onToolStep?.(step);
  };

  const knowledgeContext =
    enableKnowledgeContext &&
    !signal?.aborted
      ? await buildKnowledgeContextBlock({
          model,
          messages,
          knowledgeQuery,
          knowledgeCollectionId,
          signal,
        })
      : null;
  if (knowledgeContext && (knowledgeContext.sources.length > 0 || knowledgeContext.documentInventory)) {
    emitEngineAction({
      type: "action",
      label: "检索",
      title: "Knowledge Search",
      icon: "Search",
      detail: knowledgeContext.documentInventory
        ? `「${knowledgeContext.query}」读取了「${knowledgeContext.documentInventory.collectionName}」文件目录，共 ${knowledgeContext.documentInventory.documents.length} 个文件`
        : `「${knowledgeContext.query}」命中 ${knowledgeContext.sources.length} 条知识片段`,
    });
  }

  const projectWorkspacePath = workspacePath?.trim() || project?.workspacePath;
  const projectAgentsMd = projectWorkspacePath
    ? await invoke<string>("read_project_agents_md", { projectPath: projectWorkspacePath }).catch(() => "")
    : "";

  // 本轮是否具备工具能力：决定技能走「目录 + 按需载入正文」还是退回内联正文。
  // （提前到提示装配之前 —— 原先在工具循环前才计算，装配时取不到。）
  const hasTools = Boolean(tools?.length && executeToolCall && modelConfig?.toolCalling !== false);
  const skillCatalog = assembleSkillCatalog({
    project,
    expertSkillIds: enabledSkillIds,
  });

  const composedSystemPrompt = buildOmniSystemPrompt({
    project,
    baseSystemPrompt: systemPrompt,
    messages,
    relatedContext,
    knowledgeContext,
    enabledToolNames,
    enabledToolDescriptions,
    includeMemoryExtraction: enableMemoryExtraction,
    includeProfileExtraction: enableProfileExtraction,
    includeSummaryExtraction: enableSummaryExtraction,
    includeToolProtocol: enableToolProtocol,
    persona: personaConfig,
    projectAgentsMd,
    // DSH-style progressive disclosure: with tools, the prompt gets one
    // invocation-neutral catalog and bodies stay behind /use_skill. Compact
    // window runs without tools still need inline bodies.
    enabledSkillPrompts: buildEnabledSkillPrompts(skillCatalog, hasTools),
  });
  const skillUsage = [...skillCatalog.catalogEvidence];
  const systemMessage: Message = { role: "system", content: composedSystemPrompt };
  const knowledgeMessages: Message[] = knowledgeContext
    ? [{ role: "system", content: knowledgeContext.block }]
    : [];
  let requestMessages: Message[] = [systemMessage, ...knowledgeMessages, ...messages];

  // 预算判断按 token 而不是消息条数；少量超长消息也必须在首轮请求前处理。
  const compacted = await compactHistoryIfNeeded({
    model,
    requestMessages,
    modelConfig,
    signal,
    tools,
    compactionStrategy: chatOptions?.compactionStrategy,
    trigger: "auto",
  });
  requestMessages = compacted.messages;
  if (compacted.compaction) {
    const compactionTraces = compacted.compaction.trace ? [compacted.compaction.trace] : [];
    emitEngineAction({
      type: "action",
      label: "压缩",
      title: "Context Compaction",
      icon: "Archive",
      ...(compacted.compaction.trace ? { compactionTrace: compacted.compaction.trace } : {}),
      detail: compacted.compaction.fallback
        ? "上下文超出预算且摘要压缩失败，已丢弃最旧的历史消息"
        : `上下文超出预算，已把 ${compacted.compaction.removedCount} 条最旧消息压缩为摘要`,
    });
    compactionTracesRef.current = compactionTraces;
  }

  // 工具循环（function calling）：流式发起，模型可多轮调用工具。
  if (hasTools) {
    const toolResult = await runToolLoop({
      model,
      requestMessages,
      chatOptions,
      tools: tools!,
      signal,
      modelConfig,
      contextSurfaceMessages: messages,
      timeoutMs: resolveFirstByteTimeoutMs(true, modelConfig),
      onChunk,
      onReasoning,
      onToolStep,
      executeToolCall: executeToolCall!,
      skillUsage,
    });

    if (signal?.aborted) {
      throw new DOMException("Request aborted", "AbortError");
    }
    const finalSteps: ChatStep[] = [...engineActions, ...toolResult.steps];
    return {
      content: toolResult.content,
      model: toolResult.model,
      usage: {
        promptTokens: toolResult.usage.promptTokens,
        completionTokens: toolResult.usage.completionTokens,
        totalTokens: toolResult.usage.totalTokens,
        ...(toolResult.usage.cacheObserved
          ? { cachedPromptTokens: toolResult.usage.cachedPromptTokens }
          : {}),
      },
      estimated: !toolResult.usage.allReal,
      costUsd: estimateCost(model, toolResult.usage.promptTokens, toolResult.usage.completionTokens),
      contextSample: toolResult.usage.contextSample,
      knowledgeContext: knowledgeContext ?? null,
      reasoning: toolResult.reasoning || undefined,
      toolRounds: toolResult.toolRounds,
      toolCallResults: toolResult.toolCallResults.length ? toolResult.toolCallResults : undefined,
      steps: finalSteps.length ? finalSteps : undefined,
      ...(compactionTracesRef.current.length ? { compactionTraces: compactionTracesRef.current } : {}),
      generationDurationMs: toolResult.generationDurationMs,
      modelDurationMs: toolResult.modelDurationMs,
      ttftDurationMs: toolResult.ttftDurationMs,
      ttftSamples: toolResult.ttftSamples,
    };
  }

  const shouldStream = Boolean(modelConfig?.supportsStreaming && preferences.enableStreaming && onChunk);

  if (shouldStream) {
    let streamedContent = "";
    let reasoning = "";
    const generationStartedAt = performance.now();
    let firstChunkAt: number | null = null;
    let lastChunkAt: number | null = null;
    const response = await withFirstByteRetry(signal, (retryBudget) =>
      modelRegistry.chatStream(
        {
          messages: requestMessages,
          model,
          stream: true,
          signal,
          retryBudget,
          timeoutMs: resolveFirstByteTimeoutMs(true, modelConfig),
          options: chatOptions,
        },
        (chunk) => {
          if (signal?.aborted) {
            return;
          }
          if (chunk.done) return;
          if (chunk.reasoning || chunk.content) {
            const receivedAt = performance.now();
            firstChunkAt ??= receivedAt;
            lastChunkAt = receivedAt;
          }
          if (chunk.reasoning) {
            reasoning += chunk.reasoning;
            onReasoning?.(chunk.reasoning);
          }
          if (chunk.content) {
            streamedContent += chunk.content;
            onChunk?.(chunk.content);
          }
        }
      ),
      () => firstChunkAt !== null,
    );
    const generationFinishedAt = performance.now();

    if (signal?.aborted) {
      throw new DOMException("Request aborted", "AbortError");
    }
    const observedDecodeMs = firstChunkAt !== null && lastChunkAt !== null
      ? lastChunkAt - firstChunkAt
      : 0;
    const generationDurationMs = observedDecodeMs > 0
      ? observedDecodeMs
      : generationFinishedAt - generationStartedAt;
    const modelDurationMs = generationFinishedAt - generationStartedAt;
    const ttftDurationMs = firstChunkAt === null
      ? 0
      : Math.max(0, firstChunkAt - generationStartedAt);
    const ttftSamples = firstChunkAt === null ? 0 : 1;

    const content = streamedContent || response.content;
    const inlineSkillUsage: SkillUsageRecord[] = skillCatalog.catalogEvidence.map((record) => ({
      ...record,
      state: "loaded-by-model",
    }));
    const estimated = {
      promptTokens: estimateRequestTokens(requestMessages),
      completionTokens: estimateTokens(content),
    };
    return {
      content,
      model: response.model,
      usage: {
        promptTokens: response.usage?.promptTokens ?? estimated.promptTokens,
        completionTokens: response.usage?.completionTokens ?? estimated.completionTokens,
        totalTokens: response.usage?.totalTokens ?? estimated.promptTokens + estimated.completionTokens,
        ...(response.usage?.cachedPromptTokens === undefined
          ? {}
          : { cachedPromptTokens: response.usage.cachedPromptTokens }),
      },
      estimated: !response.usage,
      costUsd: estimateCost(model, response.usage?.promptTokens ?? estimated.promptTokens, response.usage?.completionTokens ?? estimated.completionTokens),
      contextSample: createContextSample(
        model,
        estimated.promptTokens,
        estimatePromptTokens(messages),
        response.usage,
      ),
      knowledgeContext: knowledgeContext ?? null,
      skillUsage: inlineSkillUsage,
      reasoning: reasoning || undefined,
      steps: engineActions.length ? engineActions : undefined,
      generationDurationMs,
      modelDurationMs,
      ttftDurationMs,
      ttftSamples,
    };
  }

  const generationStartedAt = performance.now();
  const response = await withFirstByteRetry(signal, (retryBudget) =>
    modelRegistry.chat({
      messages: requestMessages,
      model,
      stream: false,
      signal,
      retryBudget,
      timeoutMs: resolveFirstByteTimeoutMs(false, modelConfig),
      options: chatOptions,
    })
  );
  const generationDurationMs = performance.now() - generationStartedAt;

  if (signal?.aborted) {
    throw new DOMException("Request aborted", "AbortError");
  }

  const estimatedPromptTokens = estimateRequestTokens(requestMessages);
  const promptTokens = response.usage?.promptTokens ?? estimatedPromptTokens;
  const completionTokens = response.usage?.completionTokens ?? estimateTokens(response.content);
  const inlineSkillUsage: SkillUsageRecord[] = skillCatalog.catalogEvidence.map((record) => ({
    ...record,
    state: "loaded-by-model",
  }));
  return {
    content: response.content,
    model: response.model,
    usage: {
      promptTokens,
      completionTokens,
      totalTokens: response.usage?.totalTokens ?? promptTokens + completionTokens,
      ...(response.usage?.cachedPromptTokens === undefined
        ? {}
        : { cachedPromptTokens: response.usage.cachedPromptTokens }),
    },
    estimated: !response.usage,
    costUsd: estimateCost(model, promptTokens, completionTokens),
    contextSample: createContextSample(
      model,
      estimatedPromptTokens,
      estimatePromptTokens(messages),
      response.usage,
    ),
    knowledgeContext: knowledgeContext ?? null,
    skillUsage: inlineSkillUsage,
    reasoning: response.reasoning || undefined,
    steps: engineActions.length ? engineActions : undefined,
    generationDurationMs,
    modelDurationMs: generationDurationMs,
    ttftDurationMs: 0,
    ttftSamples: 0,
  };
}

export async function executeChatTurn(options: Parameters<typeof executeChatTurnRaw>[0]): Promise<ChatExecutionResult> {
  const raw = await executeChatTurnRaw(options);
  return normalizeChatExecutionResult({
    ...raw,
    personaExtractionEnabled: options.enableProfileExtraction ?? true,
  });
}
