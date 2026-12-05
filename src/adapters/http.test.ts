import { afterEach, describe, it, expect, vi } from "vitest";
import { createModelRetryBudget, iterateStream, postJsonStream, postJsonWithRetry, FirstByteTimeoutError, isFirstByteTimeoutError } from "./http";

type ReaderChunk = { done: boolean; value?: Uint8Array };

/** 正常结束的 reader：chunk 发完后返回 done=true */
function createEndingReader(chunks: Uint8Array[]): ReadableStreamDefaultReader<Uint8Array> {
  let index = 0;
  return {
    read: vi.fn(async (): Promise<ReaderChunk> =>
      index < chunks.length
        ? { done: false, value: chunks[index++] }
        : { done: true, value: undefined }
    ),
    cancel: vi.fn(async () => {}),
  } as unknown as ReadableStreamDefaultReader<Uint8Array>;
}

/** 挂起的 reader：发完部分 chunk 后永久 pending，模拟「服务端连上后不再发数据」 */
function createHangingReader(chunks: Uint8Array[]): {
  reader: ReadableStreamDefaultReader<Uint8Array>;
  cancelSpy: ReturnType<typeof vi.fn>;
} {
  let index = 0;
  let cancelled = false;
  let pendingResolve: ((r: ReaderChunk) => void) | null = null;
  const cancelSpy = vi.fn(async () => {
    cancelled = true;
    pendingResolve?.({ done: true, value: undefined });
  });
  const reader = {
    read: vi.fn(
      (): Promise<ReaderChunk> => {
        if (cancelled) return Promise.resolve({ done: true, value: undefined });
        if (index < chunks.length) {
          return Promise.resolve({ done: false, value: chunks[index++] });
        }
        // 之后永久挂起
        return new Promise<ReaderChunk>((resolve) => {
          pendingResolve = resolve;
        });
      }
    ),
    cancel: cancelSpy,
  } as unknown as ReadableStreamDefaultReader<Uint8Array>;
  return { reader, cancelSpy };
}

const enc = (text: string) => new TextEncoder().encode(text);

describe("iterateStream 超时与取消兜底", () => {
  it("正常流：逐块 yield 全部数据，并在 done 后结束", async () => {
    const reader = createEndingReader([enc("a"), enc("b"), enc("c")]);
    const collected: Uint8Array[] = [];
    for await (const value of iterateStream(reader, { idleTimeoutMs: 10_000, totalTimeoutMs: 10_000 })) {
      collected.push(value);
    }
    expect(collected).toHaveLength(3);
    expect(new TextDecoder().decode(collected[1])).toBe("b");
  });

  it("空闲超时：服务端连上后不再发数据 → 抛「响应中断」错误而非永久挂起", async () => {
    const { reader, cancelSpy } = createHangingReader([enc("first")]);
    const collected: Uint8Array[] = [];
    await expect(
      (async () => {
        for await (const value of iterateStream(reader, { idleTimeoutMs: 40, totalTimeoutMs: 10_000 })) {
          collected.push(value);
        }
      })()
    ).rejects.toThrow(/响应中断/);
    expect(collected).toHaveLength(1);
    // 超时时主动 cancel，避免挂起的 read 永久 pending
    expect(cancelSpy).toHaveBeenCalled();
  });

  it("总时长超时：从未返回任何数据 → 抛「响应超时」错误", async () => {
    const { reader, cancelSpy } = createHangingReader([]);
    await expect(
      (async () => {
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        for await (const _value of iterateStream(reader, { idleTimeoutMs: 10_000, totalTimeoutMs: 40 })) {
          /* noop */
        }
      })()
    ).rejects.toThrow(/响应超时/);
    expect(cancelSpy).toHaveBeenCalled();
  });

  it("外部 signal 中止：立即抛 AbortError", async () => {
    const { reader } = createHangingReader([enc("x")]);
    const controller = new AbortController();
    const promise = (async () => {
      for await (const _value of iterateStream(reader, {
        signal: controller.signal,
        idleTimeoutMs: 10_000,
        totalTimeoutMs: 10_000,
      })) {
        /* noop */
      }
    })();
    controller.abort();
    await expect(promise).rejects.toBeInstanceOf(DOMException);
  });

  it("signal 在开始前已中止：直接抛 AbortError，不读取任何数据", async () => {
    const reader = createEndingReader([enc("never")]);
    const controller = new AbortController();
    controller.abort();
    await expect(
      (async () => {
        for await (const _value of iterateStream(reader, {
          signal: controller.signal,
          idleTimeoutMs: 10_000,
          totalTimeoutMs: 10_000,
        })) {
          /* noop */
        }
      })()
    ).rejects.toBeInstanceOf(DOMException);
  });
});

describe("postJsonStream HTTP 状态检查", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("非 2xx 时抛出带状态码与响应体的错误（不再把错误体当 SSE 静默吞掉）", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: false,
      status: 401,
      text: async () => '{"error":{"message":"Incorrect API key provided"}}',
    } as unknown as Response);

    await expect(
      postJsonStream("https://example.com/v1/chat/completions", { model: "m" }, {}, undefined)
    ).rejects.toThrow(/HTTP 401.*Incorrect API key/s);

    fetchSpy.mockRestore();
  });

  it("2xx 时原样返回响应，交给适配器按流解析", async () => {
    const fakeResponse = { ok: true, status: 200 } as unknown as Response;
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(fakeResponse);

    await expect(
      postJsonStream("https://example.com/v1/chat/completions", { model: "m" }, {}, undefined)
    ).resolves.toBe(fakeResponse);

    fetchSpy.mockRestore();
  });

  it("limits stalled error body reads and keeps Retry-After metadata", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(new ReadableStream({ cancel }), {
      status: 429,
      headers: { "Retry-After": "5" },
    }));
    const result = expect(postJsonStream("https://example.com/api", {}, {}, undefined))
      .rejects.toMatchObject({ name: "HttpResponseError", status: 429, retryAfterMs: 5_000 });
    await vi.advanceTimersByTimeAsync(2_250);
    await result;
    expect(cancel).toHaveBeenCalledOnce();
  });
});

describe("postJsonWithRetry 取消与 Retry-After", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("用户在网络退避阶段停止后立即退出，不再发起下一次请求", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("network unavailable"));

    const request = postJsonWithRetry("https://example.com/api", {}, {}, controller.signal);
    const result = expect(request).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    controller.abort();
    await result;
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it.each(["3", "Sun, 06 Dec 2026 00:00:03 GMT"])("尊重 Retry-After: %s", async (retryAfter) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-06T00:00:00.000Z"));
    vi.spyOn(Math, "random").mockReturnValue(0);
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        headers: new Headers({ "retry-after": retryAfter }),
        body: { cancel: vi.fn(async () => {}) },
        text: async () => "rate limited",
      } as unknown as Response)
      .mockResolvedValueOnce({ ok: true, status: 200 } as Response);

    let settled = false;
    const request = postJsonWithRetry("https://example.com/api", {}, {}, undefined)
      .finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(request).resolves.toMatchObject({ status: 200 });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("取消限流等待时不阻塞在旧响应体的清理上", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const cancelBody = vi.fn(() => new Promise<void>(() => {}));
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: false, status: 429, headers: new Headers({ "retry-after": "30" }), body: { cancel: cancelBody },
    } as unknown as Response);

    const result = expect(postJsonWithRetry("https://example.com/api", {}, {}, controller.signal))
      .rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(0);
    expect(cancelBody).toHaveBeenCalledOnce();
    controller.abort();
    await result;
    expect(vi.getTimerCount()).toBe(0);
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it("服务端需要等待超过预算时保留 HTTP 错误，不提前重试", async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: false, status: 503, headers: new Headers({ "retry-after": "120" }), text: async () => "busy",
    } as unknown as Response);

    await expect(postJsonWithRetry("https://example.com/api", {}, {}, undefined)).rejects.toThrow("HTTP 503 - busy");
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("多个 HTTP 请求共用一次运行的重试预算", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("limited", { status: 429 }))
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockResolvedValueOnce({ ok: true, status: 200 } as Response)
      .mockResolvedValueOnce({ ok: false, status: 429, headers: new Headers(), text: async () => "limited" } as unknown as Response);
    const retryBudget = createModelRetryBudget();
    const first = postJsonWithRetry("https://example.com/api", {}, {}, undefined, { retryBudget });
    await vi.runAllTimersAsync();
    await expect(first).resolves.toMatchObject({ status: 200 });
    await expect(postJsonWithRetry("https://example.com/api", {}, {}, undefined, { retryBudget }))
      .rejects.toThrow("HTTP 429 - limited");
    expect(fetchSpy).toHaveBeenCalledTimes(4);
  });
});

describe("FirstByteTimeoutError（首包超时类型，对齐 atomcode open_timeout）", () => {
  it("类型可识别，且保留「请求超时」文案供前端直接展示", () => {
    const err = new FirstByteTimeoutError(60_000);
    expect(err).toBeInstanceOf(Error);
    expect(isFirstByteTimeoutError(err)).toBe(true);
    expect(err.message).toMatch(/请求超时/);
  });

  it("非首包错误不被识别为首包超时", () => {
    expect(isFirstByteTimeoutError(new Error("响应中断"))).toBe(false);
    expect(isFirstByteTimeoutError(null)).toBe(false);
    expect(isFirstByteTimeoutError(new DOMException("x", "AbortError"))).toBe(false);
  });

  it("首包超时（fetch 永久挂起）经 postJsonStream 抛出 FirstByteTimeoutError", async () => {
    // 模拟「连上后永远不返回响应头」：监听内部 signal 的 abort（超时触发）并 reject，
    // 才能退出 await fetch（否则 mock 永不 settle 会让测试永久挂起）。
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Request aborted", "AbortError")),
            { once: true }
          );
        })
    );
    await expect(
      postJsonStream("https://example.com/v1/chat/completions", { model: "m" }, {}, undefined, 20)
    ).rejects.toBeInstanceOf(FirstByteTimeoutError);
    fetchSpy.mockRestore();
  });
});
