import type { ChatStep } from "../adapters/types";

export type CompactionTraceState = "applied" | "fallback" | "failed" | "no-gain";

export type CompactionTrace = {
  id: string;
  at: number;
  /** 触发方式；`manual` 表示用户显式 `/compact`。 */
  trigger: "auto" | "manual" | "precheck";
  /** `stub/truncate` 是 model-free 工具结果压缩；`summarize` / `token-budget` 是历史改写。 */
  method: "stub" | "truncate" | "summarize" | "token-budget";
  state: CompactionTraceState;
  /** 实际移除/改写的消息条数。 */
  removedCount: number;
  /** 改写前上下文估算；缺省表示触发前未测算。 */
  beforeTokens?: number;
  /** 改写后上下文估算；失败时等于 before。 */
  afterTokens?: number;
  /** 前缀缓存断点纪元；旧数据缺省。 */
  cacheEpoch?: number;
  /** 被改写的请求消息序号区间（含首不含尾）；只能追到当前快照，不承诺原始历史地址。 */
  sourceRange?: { start: number; end: number };
  /** 摘要指纹；只用于版本核对，不保存正文。 */
  summaryFingerprint?: string;
};

/** 用于 UI 摘要的短标签；不展开正文。 */
export function formatCompactionTrace(trace: CompactionTrace): string {
  const methodLabels = {
    stub: "工具结果 stub",
    truncate: "工具结果截断",
    summarize: "历史摘要",
    "token-budget": "滑动窗口重置",
  } as const;
  const stateLabels = {
    applied: "已压缩",
    fallback: "兜底丢弃",
    failed: "压缩失败",
    "no-gain": "摘要无收益",
  } as const;
  const range = trace.sourceRange
    ? ` #${trace.sourceRange.start}-${trace.sourceRange.end}`
    : "";
  return `${methodLabels[trace.method]} · ${stateLabels[trace.state]} · ${trace.removedCount} 条${range}`;
}

/** 供结果层检查的最终态 trace；中间层改写通过 nextCompactionId 串联。 */
export function extractCompactionTraces(steps: readonly ChatStep[] | undefined): CompactionTrace[] {
  return (steps ?? []).flatMap((step) =>
    step.type === "action" && step.compactionTrace ? [step.compactionTrace] : [],
  );
}
