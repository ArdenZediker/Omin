import { fetchLoopbackHttp, shouldProxyLoopbackHttp } from "./localHttp";
import type { ModelRetryReason } from "../agent-core/model";
import { resolveRetryPolicy, retryDelayMs } from "./chatOptions";
import type { ResolvedRetryPolicy, RetryPolicyConfig } from "./types";
/**
 * 适配器共享 HTTP 助手：请求超时 + 指数退避重试。
 * 所有 fetch 必须透传 signal（取消 = 立即中断在途请求），并带超时防永久挂起。
 */

/** 默认请求超时（毫秒） */
export const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * 首包超时（请求发出后到响应头完整到达前）：此时服务端尚未返回任何内容，
 * 重新发起一次是安全的——不会重复消费已产出的 token。
 * 抽成独立类型，便于上层把「首包超时」与「流式中空闲/总超时」「用户取消」区分开，
 * 单独归类为可重试（对齐 atomcode 的 open_timeout 首字节看门狗，超时即 retryable）。
 * 文案保留「请求超时（Ns）」供前端直接展示，不要改动子串。
 */
export class FirstByteTimeoutError extends Error {
  constructor(public readonly ms: number) {
    super(`请求超时（${Math.round(ms / 1000)}s）`);
    this.name = "FirstByteTimeoutError";
  }
}

/** 判断是否为首包超时（区别于流式中空闲/总超时、用户取消、HTTP 错误） */
export function isFirstByteTimeoutError(err: unknown): err is FirstByteTimeoutError {
  return err instanceof FirstByteTimeoutError;
}

export const MODEL_RETRY_LIMIT = 2;
/** 自动重试最多愿意等待多久；服务端要求更久时保留原始错误，不提前重试。 */
export const MAX_RETRY_DELAY_MS = 60_000;

/** One transient-failure budget for the request, even if several layers handle it. */
export interface ModelRetryBudget {
  claim(): number | undefined;
}

export function createModelRetryBudget(limit = MODEL_RETRY_LIMIT): ModelRetryBudget {
  let used = 0;
  return { claim: () => (used < Math.max(0, Math.floor(limit)) ? ++used : undefined) };
}

/** DeepSeek 错误码语义对应的可重试判定；重复请求只能发生在未产出内容的步骤边界。 */
export function isRetryableFailure(reason: ModelRetryReason | null, policy: ResolvedRetryPolicy): boolean {
  if (reason === null) return policy.mode === "always";
  if (policy.mode === "always") return true;
  const code = MODEL_RETRY_CODE[reason];
  return (policy.retryableCodes ?? []).includes(code);
}

export function retryErrorCode(error: unknown): string {
  if (error instanceof HttpResponseError) {
    if (error.status === 429) return "RATE_LIMIT";
    if (error.status === 408 || error.status === 504) return "TIMEOUT";
    if (error.status >= 500) return "SERVER";
    if (error.status >= 400 && error.status < 500) return `HTTP_${error.status}`;
  }
  const reason = classifyModelRetry(error);
  return reason ? MODEL_RETRY_CODE[reason] : "UNKNOWN";
}

const MODEL_RETRY_CODE: Record<ModelRetryReason, string> = {
  "first-byte-timeout": "TIMEOUT",
  "rate-limited": "RATE_LIMIT",
  "server-error": "SERVER",
  "request-timeout": "TIMEOUT",
  conflict: "HTTP_409",
  "network-error": "TRANSPORT",
  "empty-response": "EMPTY_RESPONSE",
  "invalid-tool-arguments": "INVALID_TOOL_ARGUMENTS",
  "transport-error": "TRANSPORT",
};

export class HttpResponseError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly retryAfterMs = 0,
  ) {
    super(message);
    this.name = "HttpResponseError";
  }
}

export function classifyModelRetry(error: unknown): ModelRetryReason | null {
  if (error instanceof HttpResponseError) {
    if (error.status === 429) return "rate-limited";
    if (error.status === 408 || error.status === 504) return "request-timeout";
    if (error.status === 409) return "conflict";
    if (error.status >= 500) return "server-error";
    return null;
  }
  if (isFirstByteTimeoutError(error)) return "first-byte-timeout";
  if (error instanceof Error && /^(fetch failed|failed to fetch|networkerror when attempting to fetch resource|network (error|failed|unavailable)|connection reset|connection refused|socket hang up|terminated)\b/i.test(error.message)) {
    return "network-error";
  }
  if (error instanceof Error && /empty response|no response|without a finish event/i.test(error.message)) {
    return "empty-response";
  }
  if (error instanceof Error && /invalid tool arguments|invalid function arguments|tool arguments.*invalid/i.test(error.message)) {
    return "invalid-tool-arguments";
  }
  return null;
}

export function modelRetryDelayMs(attempt: number, retryAfterMs = 0, random = Math.random()): number {
  const backoff = Math.min(1000 * 2 ** Math.max(0, attempt - 1) + random * 500, 8_000);
  return Math.min(Math.max(retryAfterMs, backoff), MAX_RETRY_DELAY_MS);
}

export function waitForRetry(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Request aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Request aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function parseRetryAfterMs(value: string | null, now = Date.now()): number {
  const raw = value?.trim() ?? "";
  if (/^\d+$/.test(raw)) return Number(raw) * 1000;
  if (!/^[A-Za-z]{3}/.test(raw)) return 0;
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(0, date - now) : 0;
}

/** Preserve useful provider diagnostics without letting an error body stall retries or cancellation. */
async function readHttpErrorDetail(response: Response, signal?: AbortSignal): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return (await response.text().catch(() => "")).trim().slice(0, 500);
  const decoder = new TextDecoder();
  let detail = "";
  try {
    for await (const chunk of iterateStream(reader, { signal, idleTimeoutMs: 2_000, totalTimeoutMs: 2_000 })) {
      detail += decoder.decode(chunk.subarray(0, 2_000), { stream: true });
      if (detail.length >= 500) break;
    }
    detail += decoder.decode();
  } catch {
    signal?.throwIfAborted();
    // Keep the HTTP status even when a proxy never finishes the body.
  } finally {
    void reader.cancel().catch(() => {});
  }
  return detail.trim().slice(0, 500);
}

/**
 * 发起带超时与取消的 fetch。
 * - 外部 signal 中止 → 立即中断在途请求
 * - 超时 → 抛「请求超时」错误
 * - 监听与定时器在请求结束后清理
 */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  signal: AbortSignal | undefined,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      throw new DOMException("Request aborted", "AbortError");
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const request = { ...init, signal: controller.signal };
    const response = shouldProxyLoopbackHttp(url)
      ? await fetchLoopbackHttp(url, request, controller.signal, timeoutMs)
      : await fetch(url, request);
    return response;
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      if (signal?.aborted) {
        throw error; // 用户取消
      }
      throw new FirstByteTimeoutError(timeoutMs);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

export interface RetryOptions {
  /** 超时（毫秒） */
  timeoutMs?: number;
  /** 是否允许重试（流式请求不重试，避免重复消费） */
  retryable?: boolean;
  retryBudget?: ModelRetryBudget;
  retryPolicy?: RetryPolicyConfig;
}

/** Provider 策略缺省时沿用旧调用方的首包超时退避，避免改变未配置 provider 的历史行为。 */
export function legacyRetryDelayMs(attempt: number, retryAfterMs = 0, random: () => number = Math.random): number {
  const backoff = Math.min(1000 * 2 ** Math.max(0, attempt - 1) + random() * 500, 8_000);
  return Math.min(Math.max(retryAfterMs, backoff), MAX_RETRY_DELAY_MS);
}

/**
 * POST JSON 并带指数退避重试。
 * 重试条件：429 / 408 / 409 / 5xx / 网络错误；用户取消与超时不重试。
 */
export async function postJsonWithRetry(
  url: string,
  body: Record<string, unknown>,
  headers: Record<string, string>,
  signal: AbortSignal | undefined,
  opts: RetryOptions = {}
): Promise<Response> {
  const {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    retryable = true,
    retryBudget = createModelRetryBudget(),
    retryPolicy,
  } = opts;
  const policy = resolveRetryPolicy(retryPolicy);
  for (;;) {
    let response: Response;
    try {
      response = await fetchWithTimeout(
        url,
        { method: "POST", headers, body: JSON.stringify(body) },
        signal,
        timeoutMs
      );
    } catch (error) {
      signal?.throwIfAborted();
      const networkFailure = classifyModelRetry(error) === "network-error";
      const shouldRetry = retryPolicy
        ? networkFailure && isRetryableFailure("network-error", policy)
        : networkFailure;
      const attempt = retryable && shouldRetry ? retryBudget.claim() : undefined;
      if (attempt !== undefined) {
        await waitForRetry(retryPolicy ? retryDelayMs(policy, attempt) : legacyRetryDelayMs(attempt), signal);
        continue;
      }
      throw error;
    }

    if (!response.ok) {
      const status = response.status;
      const retryAfter = parseRetryAfterMs(response.headers?.get("retry-after") ?? null);
      const httpError = new HttpResponseError(status, `HTTP ${status}`, retryAfter);
      const reason = classifyModelRetry(httpError);
      const overProviderDelay = retryPolicy !== undefined
        && !Number.isFinite(retryDelayMs(policy, 1, retryAfter, () => 0.5));
      const overLegacyDelay = retryPolicy === undefined && retryAfter > MAX_RETRY_DELAY_MS;
      const attempt = retryable && isRetryableFailure(reason, policy) && !overProviderDelay && !overLegacyDelay
        ? retryBudget.claim() : undefined;
      if (attempt !== undefined) {
        // Releasing the old response must not block cancellation or backoff.
        void response.body?.cancel().catch(() => {});
        await waitForRetry(
          retryPolicy ? retryDelayMs(policy, attempt, retryAfter) : legacyRetryDelayMs(attempt, retryAfter),
          signal,
        );
        continue;
      }
      const detail = await readHttpErrorDetail(response, signal);
      throw new HttpResponseError(status, `HTTP ${status}${detail ? ` - ${detail}` : ""}`, retryAfter);
    }
    return response;
  }
}

/** 流式请求统一入口：带超时与取消，不做重试。 */
export async function postJsonStream(
  url: string,
  body: Record<string, unknown>,
  headers: Record<string, string>,
  signal: AbortSignal | undefined,
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<Response> {
  const response = await fetchWithTimeout(
    url,
    { method: "POST", headers, body: JSON.stringify(body) },
    signal,
    timeoutMs
  );

  // 流式请求同样必须检查 HTTP 状态：否则 4xx/5xx 的错误响应体会被适配器当成 SSE 解析，
  // 而错误体通常是普通 JSON（`{"error":{"message":"..."}}`），不以 `data: ` 开头，
  // 会被「跳过非 data: 行」的逻辑静默丢弃 —— 最终表现为：模型"回复"为空、
  // UI 停在「正在思考」、没有任何报错（实际是鉴权失败/参数错误/限流）。
  if (!response.ok) {
    const detail = await readHttpErrorDetail(response, signal);
    throw new HttpResponseError(
      response.status,
      `HTTP ${response.status}${detail ? ` - ${detail}` : ""}`,
      parseRetryAfterMs(response.headers?.get("retry-after") ?? null),
    );
  }

  return response;
}

/**
 * 流式读取的空闲超时（毫秒）：两个 chunk 之间的最长间隔。
 * 推理模型可能长时间「只思考不吐字」，给足 3 分钟避免误杀。
 */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 180_000;

/** 流式读取的总时长上限（毫秒）：防止无限流长期占用会话。 */
export const DEFAULT_STREAM_TOTAL_TIMEOUT_MS = 15 * 60_000;

export interface StreamIterateOptions {
  signal?: AbortSignal;
  /** 空闲超时（毫秒） */
  idleTimeoutMs?: number;
  /** 总时长上限（毫秒） */
  totalTimeoutMs?: number;
}

const WAKE = "__wake__";

/**
 * 带超时与取消的流式 body 读取迭代器。
 *
 * 关键背景：`fetch` 在**响应头到达**时就 resolve，此时 `fetchWithTimeout` 的定时器
 * 已在 finally 中被清理，后续 body 读取完全没有超时保护。一旦服务端连上后不再发数据
 * （代理挂起、推理模型卡住、连接半开），`reader.read()` 会永久 pending，
 * 表现为 UI 永远停在「正在思考」且只能手动停止。这里补上空闲超时 + 总超时兜底。
 *
 * 超时/取消时主动 `reader.cancel()`，让挂起的 read 立刻落定，避免 Promise 永远悬挂。
 */
export async function* iterateStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  opts: StreamIterateOptions = {}
): AsyncGenerator<Uint8Array, void, void> {
  const {
    signal,
    idleTimeoutMs = DEFAULT_STREAM_IDLE_TIMEOUT_MS,
    totalTimeoutMs = DEFAULT_STREAM_TOTAL_TIMEOUT_MS,
  } = opts;

  let stopReason: "idle" | "total" | "aborted" | null = null;
  let lastReadError: unknown = null;
  let wake: (() => void) | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let totalTimer: ReturnType<typeof setTimeout> | undefined;

  const clearTimers = () => {
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    if (totalTimer !== undefined) clearTimeout(totalTimer);
    idleTimer = undefined;
    totalTimer = undefined;
  };

  const stop = (reason: "idle" | "total" | "aborted") => {
    if (stopReason) return;
    stopReason = reason;
    void reader.cancel().catch(() => {});
    wake?.();
  };

  const onAbort = () => stop("aborted");

  if (signal) {
    if (signal.aborted) throw new DOMException("Request aborted", "AbortError");
    signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    totalTimer = setTimeout(() => stop("total"), totalTimeoutMs);

    for (;;) {
      if (stopReason) break;

      if (idleTimer !== undefined) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => stop("idle"), idleTimeoutMs);

      // 竞态下 pending 可能在唤醒之后才 reject（流已被 cancel），吞掉避免 unhandled rejection
      const settled = reader.read().catch((error: unknown) => {
        lastReadError = error;
        return undefined;
      });

      let wakeFn: () => void = () => {};
      const wakePromise = new Promise<typeof WAKE>((resolve) => {
        wakeFn = () => resolve(WAKE);
      });
      wake = wakeFn;

      const result = await Promise.race([settled, wakePromise]);

      if (result === WAKE || result === undefined) {
        // 被超时/取消唤醒：等真正的 read 落定后退出，由下面的 stopReason 统一抛出语义化错误。
        // 关键：部分 WebView2 / fetch 实现下 reader.cancel() 无法真正解除挂起的 read，
        // 直接 await settled 会永久挂起（表现为 UI「一直没回复」且只能手动停止）。
        // 因此用短超时 race，绝不无限等待底层 read；挂起的 read 自带 .catch，不会成为 unhandled rejection。
        await Promise.race([
          settled,
          new Promise<void>((resolve) => setTimeout(resolve, 250)),
        ]);
        break;
      }

      const { done, value } = result;
      if (done) break;
      if (value && value.byteLength > 0) yield value;
    }
  } finally {
    clearTimers();
    signal?.removeEventListener("abort", onAbort);
    wake = null;
  }

  if (stopReason === "aborted") {
    throw new DOMException("Request aborted", "AbortError");
  }
  if (stopReason === "idle") {
    throw new Error(`响应中断：超过 ${Math.round(idleTimeoutMs / 1000)} 秒没有收到新数据，已停止等待`);
  }
  if (stopReason === "total") {
    throw new Error(`响应超时：单次生成超过 ${Math.round(totalTimeoutMs / 60000)} 分钟，已停止等待`);
  }
  // 无超时、无取消：读取本身出错，原样抛出（网络错误等）
  if (lastReadError) {
    throw lastReadError;
  }
}
