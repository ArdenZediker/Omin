import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScheduledTaskRecord } from "../chat/types";
import { useScheduledTasks, type ScheduledReminderActions, type UseScheduledTasksArgs } from "./useScheduledTasks";
import { createScheduleStateStore, SCHEDULE_HISTORY_STORAGE_KEY, SCHEDULE_STATE_PREFIX, type ScheduleKvStorage } from "./scheduledTaskState";
import { scheduledTaskFingerprint } from "../chat/scheduledTaskFingerprint";
import { StrictMode, createElement } from "react";

const native = vi.hoisted(() => ({ label: "main" }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: native.label }) }));
const host = vi.hoisted(() => ({
  start: vi.fn(async () => ({ running: true })),
  rehydrate: vi.fn(async (status: { running: boolean }) => status),
  sync: vi.fn(async (_tasks: unknown[]) => undefined),
  listenDue: vi.fn(async (_listener: (wake: {
    taskId: string; scheduledAt: number; slotKey: string; taskFingerprint: string;
    taskSnapshot: ScheduledTaskRecord;
    claim: { version: 1; taskId: string; scheduledAt: number; slotKey: string; taskFingerprint: string;
      taskSnapshot: ScheduledTaskRecord; claimId: string; claimedAt: number; status: "claimed"; hostReserved: true };
  }) => void) => () => {}),
  listenStatus: vi.fn(async (_listener: (status: { running: boolean; reason?: string }) => void) => () => {}),
}));
vi.mock("../app/agentHostClient", () => ({
  startAgentHost: host.start,
  rehydrateAgentHostProviders: host.rehydrate,
  syncAgentHostSchedules: host.sync,
  subscribeAgentHostScheduleDue: host.listenDue,
  subscribeAgentHostStatus: host.listenStatus,
}));
vi.mock("../app/sqliteStorage", async (importOriginal) => ({
  ...await importOriginal<typeof import("../app/sqliteStorage")>(),
  loadAppKvEntries: async (keys: string[]) => Object.fromEntries(keys.map((key) => [key, localStorage.getItem(key)])),
  compareAndSwapScheduleStorage: async (key: string, expected: string | null, value: string | null) => {
    if (localStorage.getItem(key) !== expected) return false;
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    return true;
  },
}));

const now = new Date(2026, 9, 25, 12, 0).getTime();
const task: ScheduledTaskRecord = {
  id: "reminder", title: "提醒", prompt: "查看日报", cron: "0 9 * * *",
  target: "desktop", enabled: true, createdAt: now - 60_000, updatedAt: now,
};

describe("useScheduledTasks cron regression", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); localStorage.clear(); });
  afterEach(() => { cleanup(); vi.useRealTimers(); });

  it("does not immediately deliver a new task whose cron has not occurred", async () => {
    const setDraft = vi.fn(async () => undefined);
    renderHook(() => useScheduledTasks({
      scheduledTasks: [task], setScheduledTasks: vi.fn(), isOwner: true,
      desktopActions: { setDraft, openChat: vi.fn(async () => undefined), notify: vi.fn() },
    }));
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(setDraft).not.toHaveBeenCalled();
  });
});

function fixture(overrides: Partial<UseScheduledTasksArgs> = {}) {
  const data = new Map<string, string>();
  const storage: ScheduleKvStorage = {
    read: vi.fn(async (key) => data.get(key) ?? null),
    write: vi.fn(async (key, value) => { data.set(key, value); }),
  };
  const actions = {
    setDraft: vi.fn(async (_draft: string) => undefined),
    openChat: vi.fn(async () => undefined),
    notify: vi.fn(async () => undefined),
    sendSystemNotification: vi.fn(async (_title: string, _body: string) => undefined),
    openSessionReminder: vi.fn(async (_sessionId: string, _draft: string) => undefined),
  };
  const args: UseScheduledTasksArgs = {
    scheduledTasks: [{ ...task, createdAt: now - 86_400_000, cron: "0 12 * * *" }],
    setScheduledTasks: vi.fn(), desktopActions: actions, isOwner: true,
    stateStore: createScheduleStateStore(storage), onIssue: vi.fn(), ...overrides,
  };
  return { args, storage, data, actions };
}
async function flush() { await act(async () => { await vi.advanceTimersByTimeAsync(0); }); }

describe("scheduled reminder lifecycle", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); localStorage.clear(); native.label = "main"; });
  afterEach(() => { cleanup(); vi.useRealTimers(); Reflect.deleteProperty(window, "__TAURI_INTERNALS__"); });

  it("persists claim before delivery and lastRunAt is the scheduled instant", async () => {
    vi.setSystemTime(now + 25_000);
    const { args, actions } = fixture();
    actions.setDraft.mockImplementation(async () => {
      expect((await args.stateStore!.load(task.id))?.status).toBe("claimed");
    });
    const { result } = renderHook(() => useScheduledTasks(args));
    await flush();
    expect(actions.setDraft).toHaveBeenCalledExactlyOnceWith(task.prompt);
    expect(result.current.deliveries[task.id]).toMatchObject({ status: "delivered", scheduledAt: now });
    const calls = vi.mocked(args.setScheduledTasks).mock.calls;
    const update = calls[calls.length - 1]?.[0];
    expect(typeof update === "function" && update(args.scheduledTasks)[0].lastRunAt).toBe(now);
    expect(actions.openChat).not.toHaveBeenCalled();
  });

  it("only one owner delivers, repeated effects/remounts do not repeat", async () => {
    const { args, actions } = fixture();
    const first = renderHook(() => useScheduledTasks(args), { wrapper: ({ children }) => createElement(StrictMode, null, children) });
    renderHook(() => useScheduledTasks(args));
    await flush();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    first.unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(actions.setDraft).toHaveBeenCalledTimes(1);
  });

  it("blocks both due and manual runs while the task's chat history is being removed", async () => {
    const { args, actions } = fixture({ scheduledTasks: [task] });
    let finishCleanup!: () => void;
    const cleanupChats = new Promise<void>((resolve) => { finishCleanup = resolve; });
    const finish = vi.fn(() => cleanupChats);
    const { result, rerender } = renderHook((props) => useScheduledTasks(props), { initialProps: args });
    await flush();
    const deleting = result.current.deleteTaskRecords(task.id, finish);
    await flush();
    expect(finish).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date(2026, 9, 26, 9, 0).getTime());
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await result.current.runNow(task.id);
      await result.current.retryReminder(task.id);
    });
    expect(actions.setDraft).not.toHaveBeenCalled();

    await act(async () => {
      rerender({ ...args, scheduledTasks: [] });
      finishCleanup();
      await deleting;
    });
  });

  it("restores an unknown crash claim without automatic replay", async () => {
    const { args, actions } = fixture();
    await args.stateStore!.claim(task.id, { scheduledAt: now, slotKey: "2026-10-25T12:00" }, now);
    const { result } = renderHook(() => useScheduledTasks(args));
    await flush();
    expect(actions.setDraft).not.toHaveBeenCalled();
    expect(result.current.issues[task.id].code).toBe("unknown");
  });

  it("rechecks an initially missing outcome and clears the warning when completion arrives", async () => {
    const { args, actions } = fixture();
    args.desktopActions.readScheduledRunOutcome = vi.fn().mockResolvedValueOnce(null)
      .mockResolvedValue({ status: "completed", report: "迟到的完成结果" });
    const claim = (await args.stateStore!.claim(task.id, { scheduledAt: now, slotKey: "2026-10-25T12:00" }, now)).record!;
    await args.stateStore!.attachSession(claim, "late-session");
    const { result } = renderHook(() => useScheduledTasks(args));
    await flush();
    expect(result.current.deliveries[task.id].status).toBe("unknown");
    expect(result.current.issues[task.id].message).not.toContain("退出");
    expect(result.current.runningTaskIds).not.toContain(task.id);

    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await flush();
    expect(await args.stateStore!.load(task.id)).toMatchObject({ status: "delivered", summary: "迟到的完成结果" });
    expect(result.current.history[claim.claimId]).toMatchObject({ status: "delivered", message: undefined });
    expect(result.current.issues[task.id]).toBeUndefined();
    expect(actions.setDraft).not.toHaveBeenCalled();
  });

  it("recovers an interrupted claim as a jumpable, manually retryable run", async () => {
    const { args, actions } = fixture();
    args.scheduledTasks[0] = { ...args.scheduledTasks[0], target: "session" };
    const runScheduledSessionTurn = vi.fn(async () => "重试结果");
    args.desktopActions = {
      ...actions,
      createScheduledRunSession: () => "run-session-retry",
      runScheduledSessionTurn,
    };
    const claim = (await args.stateStore!.claim(task.id, { scheduledAt: now, slotKey: "2026-10-25T12:00" }, now)).record!;
    await args.stateStore!.attachSession(claim, "run-session-crash");
    const { result } = renderHook(() => useScheduledTasks(args));
    await flush();

    expect(result.current.issues[task.id].code).toBe("unknown");
    const entries = Object.values(result.current.history);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ status: "unknown", scheduledAt: now, sessionId: "run-session-crash" });
    expect(runScheduledSessionTurn).not.toHaveBeenCalled();

    await act(async () => { await result.current.retryReminder(task.id); });
    expect(actions.setDraft).not.toHaveBeenCalled();
    expect((await args.stateStore!.load(task.id))?.status).toBe("delivered");
    expect(Object.values(result.current.history)).toHaveLength(2);
    expect(result.current.history[claim.claimId]).toMatchObject({ status: "unknown", sessionId: "run-session-crash" });
    expect(Object.values(result.current.history)).toContainEqual(expect.objectContaining({
      status: "delivered", sessionId: "run-session-retry", summary: "重试结果",
    }));
    expect(runScheduledSessionTurn).toHaveBeenCalledTimes(1);
  });

  it("resumes a matching scheduled run that is still queued in Agent Host", async () => {
    const { args, actions } = fixture();
    args.scheduledTasks[0] = { ...args.scheduledTasks[0], target: "session", modelId: "deepseek-chat", projectId: "stable-project", skillIds: ["skill-a"] };
    const runScheduledSessionTurn = vi.fn(async () => "恢复后的回答");
    const readScheduledRunOutcome = vi.fn()
      .mockResolvedValueOnce({ status: "queued", promptId: "prompt-1", source: "scheduled" })
      .mockResolvedValueOnce({ status: "completed", report: "恢复后的回答", recovery: {
        attempt: 1, acceptanceSeq: 1, provider: "mock", model: "mock-model",
        taskFingerprint: "scheduled-fingerprint", toolSchemaFingerprint: "tools-hash",
        systemContextFingerprint: "system-hash", authorization: "current-executor-policy",
      } });
    args.desktopActions = {
      ...actions,
      runScheduledSessionTurn,
      readScheduledRunOutcome,
    };
    const claim = (await args.stateStore!.claim(
      task.id,
      { scheduledAt: now, slotKey: "2026-10-25T12:00" },
      now,
      undefined,
      scheduledTaskFingerprint(args.scheduledTasks[0]),
    )).record!;
    await args.stateStore!.attachSession(claim, "run-session-recover");
    const { result } = renderHook(() => useScheduledTasks(args));
    await flush();

    expect(runScheduledSessionTurn).toHaveBeenCalledExactlyOnceWith("run-session-recover", args.scheduledTasks[0].prompt, {
      background: true,
      scheduledTaskRun: true,
      runId: claim.claimId,
      modelId: "deepseek-chat",
      projectId: "stable-project",
      resumePromptId: "prompt-1",
      taskFingerprint: claim.taskFingerprint,
      skillIds: ["skill-a"],
    });
    expect((await args.stateStore!.load(task.id))).toMatchObject({
      status: "delivered",
      summary: "恢复后的回答",
      recovery: expect.objectContaining({ attempt: 1, authorization: "current-executor-policy" }),
    });
    expect(result.current.history[claim.claimId]).toMatchObject({
      status: "delivered", summary: "恢复后的回答",
      recovery: expect.objectContaining({ attempt: 1, authorization: "current-executor-policy" }),
    });
    expect(readScheduledRunOutcome).toHaveBeenCalledTimes(2);
  });

  it("resumes a previously unknown run only after matching queued input becomes visible", async () => {
    const { args } = fixture();
    args.scheduledTasks[0] = { ...args.scheduledTasks[0], target: "session" };
    const runScheduledSessionTurn = vi.fn(async () => "恢复结果");
    args.desktopActions.runScheduledSessionTurn = runScheduledSessionTurn;
    args.desktopActions.readScheduledRunOutcome = vi.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ status: "queued", promptId: "late-prompt", source: "scheduled" })
      .mockResolvedValueOnce({ status: "queued", promptId: "late-prompt", source: "scheduled" })
      .mockResolvedValue({ status: "completed", report: "恢复结果" });
    const claim = (await args.stateStore!.claim(task.id,
      { scheduledAt: now, slotKey: "2026-10-25T12:00" }, now, undefined,
      scheduledTaskFingerprint(args.scheduledTasks[0]))).record!;
    await args.stateStore!.attachSession(claim, "late-queued-session");
    const { result } = renderHook(() => useScheduledTasks(args));
    await flush();
    expect(result.current.deliveries[task.id].status).toBe("unknown");
    expect(runScheduledSessionTurn).not.toHaveBeenCalled();
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await flush();
    expect(runScheduledSessionTurn).toHaveBeenCalledExactlyOnceWith("late-queued-session", task.prompt,
      expect.objectContaining({ runId: claim.claimId, resumePromptId: "late-prompt" }));
    expect(await args.stateStore!.load(task.id)).toMatchObject({ status: "delivered", claimId: claim.claimId });
    expect(result.current.history[claim.claimId]).toMatchObject({ status: "delivered", summary: "恢复结果" });
  });

  it("does not replay a queued run after its bound model changes", async () => {
    const { args, actions } = fixture();
    args.scheduledTasks[0] = { ...args.scheduledTasks[0], target: "session", modelId: "previous-model" };
    const runScheduledSessionTurn = vi.fn(async () => "should not run");
    args.desktopActions = {
      ...actions,
      runScheduledSessionTurn,
      readScheduledRunOutcome: vi.fn(async () => ({ status: "queued" as const, promptId: "prompt-1", source: "scheduled" as const })),
    };
    const original = { ...args.scheduledTasks[0] };
    const claim = (await args.stateStore!.claim(
      task.id,
      { scheduledAt: now, slotKey: "2026-10-25T12:00" },
      now,
      undefined,
      scheduledTaskFingerprint(original),
    )).record!;
    await args.stateStore!.attachSession(claim, "run-session-stale");
    args.scheduledTasks[0] = { ...original, modelId: "replacement-model" };
    const { result } = renderHook(() => useScheduledTasks(args));
    await flush();

    expect(runScheduledSessionTurn).not.toHaveBeenCalled();
    expect((await args.stateStore!.load(task.id))).toMatchObject({
      status: "unknown",
      message: expect.stringContaining("配置不一致"),
    });
    expect(result.current.history[claim.claimId]).toMatchObject({ status: "unknown" });
  });

  it("retires a failed queued-run recovery as unknown instead of retrying every poll", async () => {
    const { args, actions } = fixture();
    args.scheduledTasks[0] = { ...args.scheduledTasks[0], target: "session" };
    const runScheduledSessionTurn = vi.fn(async () => { throw new Error("tool catalog changed"); });
    args.desktopActions = {
      ...actions,
      runScheduledSessionTurn,
      readScheduledRunOutcome: vi.fn()
        .mockResolvedValueOnce({ status: "queued" as const, promptId: "prompt-1", source: "scheduled" as const })
        .mockResolvedValue({ status: "queued" as const, promptId: "prompt-1", source: "scheduled" as const }),
    };
    const claim = (await args.stateStore!.claim(
      task.id,
      { scheduledAt: now, slotKey: "2026-10-25T12:00" },
      now,
      undefined,
      scheduledTaskFingerprint(args.scheduledTasks[0]),
    )).record!;
    await args.stateStore!.attachSession(claim, "run-session-failed-recovery");
    const { result } = renderHook(() => useScheduledTasks(args));
    await flush();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });

    expect(runScheduledSessionTurn).toHaveBeenCalledTimes(1);
    expect((await args.stateStore!.load(task.id))).toMatchObject({ status: "unknown" });
    expect(result.current.history[claim.claimId]).toMatchObject({ status: "unknown" });
  });

  it("repairs a committed one-off run whose terminal history update was interrupted", async () => {
    const { args, actions } = fixture();
    args.scheduledTasks[0] = { ...args.scheduledTasks[0], expiresAt: now };
    const claim = (await args.stateStore!.claim(task.id, { scheduledAt: now, slotKey: "2026-10-25T12:00" }, now)).record!;
    await args.stateStore!.attachSession(claim, "saved-session");
    await args.stateStore!.settle(claim, "delivered", undefined, "已落盘的摘要");
    localStorage.setItem(SCHEDULE_HISTORY_STORAGE_KEY, JSON.stringify([{
      version: 1, id: claim.claimId, taskId: task.id, scheduledAt: now, occurredAt: now,
      status: "claimed", source: "scheduled",
    }]));

    const { result } = renderHook(() => useScheduledTasks(args));
    await flush();

    expect(actions.setDraft).not.toHaveBeenCalled();
    expect(result.current.history[claim.claimId]).toMatchObject({
      status: "delivered", sessionId: "saved-session", summary: "已落盘的摘要", occurredAt: now,
    });
    expect(result.current.runSessionTasks["saved-session"]).toMatchObject({ taskId: task.id });
    const update = vi.mocked(args.setScheduledTasks).mock.lastCall?.[0];
    expect(typeof update === "function" && update(args.scheduledTasks)[0].enabled).toBe(false);
  });

  it("keeps a crashed session attachment in history for reopening", async () => {
    const { args } = fixture();
    args.scheduledTasks[0] = { ...args.scheduledTasks[0], target: "session", sessionId: "unused" };
    const claim = (await args.stateStore!.claim(task.id, { scheduledAt: now, slotKey: "2026-10-25T12:00" }, now)).record!;
    await args.stateStore!.attachSession(claim, "run-session-attached");
    const previous = JSON.stringify([{
      version: 1, id: claim.claimId, taskId: task.id, scheduledAt: now, occurredAt: now,
      status: "unknown", source: "scheduled",
    }]);
    localStorage.setItem(SCHEDULE_HISTORY_STORAGE_KEY, previous);

    const { result } = renderHook(() => useScheduledTasks(args));
    await flush();

    expect(Object.values(result.current.history)).toHaveLength(1);
    expect(Object.values(result.current.history)[0]).toMatchObject({
      id: claim.claimId,
      status: "unknown",
      sessionId: "run-session-attached",
    });
  });

  it("failed claims do not deliver and retry on the next tick", async () => {
    const { args, storage, actions } = fixture();
    vi.mocked(storage.write).mockRejectedValueOnce(new Error("disk full"));
    const { result } = renderHook(() => useScheduledTasks(args));
    await flush();
    expect(actions.setDraft).not.toHaveBeenCalled();
    expect(result.current.issues[task.id].code).toBe("storage");
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(actions.setDraft).toHaveBeenCalledTimes(1);
    expect(result.current.issues[task.id]).toBeUndefined();
  });

  it("delivery errors remain visible, do not auto-retry, but allow explicit retry", async () => {
    const { args, actions } = fixture();
    actions.setDraft.mockRejectedValueOnce(new Error("window unavailable"));
    const { result } = renderHook(() => useScheduledTasks(args));
    await flush();
    expect(result.current.issues[task.id].code).toBe("unknown");
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(actions.setDraft).toHaveBeenCalledTimes(1);
    await act(async () => { await Promise.all([result.current.retryReminder(task.id), result.current.retryReminder(task.id)]); });
    expect(actions.setDraft).toHaveBeenCalledTimes(2);
    expect(result.current.deliveries[task.id].status).toBe("delivered");
  });

  it("successful delivery plus failed completion save is not redelivered after remount", async () => {
    const { args, storage, actions } = fixture();
    actions.setDraft.mockImplementation(async () => { vi.mocked(storage.write).mockRejectedValueOnce(new Error("disk full")); });
    const first = renderHook(() => useScheduledTasks(args));
    await flush();
    expect(first.result.current.issues[task.id].code).toBe("unknown");
    first.unmount();
    renderHook(() => useScheduledTasks(args));
    await flush();
    expect(actions.setDraft).toHaveBeenCalledTimes(1);
  });

  it("reports invalid cron while still processing other enabled tasks", async () => {
    const { args, actions } = fixture();
    args.scheduledTasks = [{ ...task, cron: "invalid" }, { ...args.scheduledTasks[0], id: "valid" }, { ...task, id: "off", enabled: false }];
    const { result } = renderHook(() => useScheduledTasks(args));
    await flush();
    expect(result.current.issues[task.id].code).toBe("invalid");
    expect(actions.setDraft).toHaveBeenCalledTimes(1);
  });

  it("a wake after several days delivers only the newest minute", async () => {
    const { args, actions } = fixture();
    args.scheduledTasks[0].cron = "* * * * *";
    renderHook(() => useScheduledTasks(args));
    await flush();
    vi.setSystemTime(now + 3 * 86_400_000 + 5_000);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await flush();
    expect(actions.setDraft).toHaveBeenCalledTimes(2);
    expect((await args.stateStore!.load(task.id))?.scheduledAt).toBe(now + 3 * 86_400_000);
  });

  it("passes sessionId to a dedicated session action and never uses current-session fallback", async () => {
    const { args, actions } = fixture();
    args.scheduledTasks[0] = { ...args.scheduledTasks[0], target: "session", sessionId: "original-session" };
    renderHook(() => useScheduledTasks(args));
    await flush();
    expect(actions.openSessionReminder).toHaveBeenCalledExactlyOnceWith("original-session", task.prompt);
    expect(actions.setDraft).not.toHaveBeenCalled();
    expect(actions.openChat).not.toHaveBeenCalled();
  });

  it("a deleted session rejection stays visible without writing into another session", async () => {
    const { args, actions } = fixture();
    args.scheduledTasks[0] = { ...args.scheduledTasks[0], target: "session", sessionId: "deleted" };
    actions.openSessionReminder.mockRejectedValue(new Error("会话已删除"));
    const { result } = renderHook(() => useScheduledTasks(args));
    await flush();
    expect(result.current.issues[task.id].message).toContain("会话已删除");
    expect(actions.setDraft).not.toHaveBeenCalled();
  });

  it("does not treat a console-only notify adapter as successful delivery", async () => {
    const { args, actions } = fixture();
    args.scheduledTasks[0].target = "notification";
    args.desktopActions = { setDraft: actions.setDraft, notify: actions.notify };
    const { result } = renderHook(() => useScheduledTasks(args));
    await flush();
    expect(result.current.issues[task.id].code).toBe("unavailable");
    expect(actions.notify).not.toHaveBeenCalled();
    expect(await args.stateStore!.load(task.id)).toBeNull();
  });

  it("notification target invokes only the real notification interface", async () => {
    const { args, actions } = fixture();
    args.scheduledTasks[0].target = "notification";
    renderHook(() => useScheduledTasks(args));
    await flush();
    expect(actions.sendSystemNotification).toHaveBeenCalledExactlyOnceWith(task.title, task.prompt);
    expect(actions.setDraft).not.toHaveBeenCalled();
  });

  it("missing sessionId does not claim or deliver", async () => {
    const { args, actions } = fixture();
    args.scheduledTasks[0].target = "session";
    const { result } = renderHook(() => useScheduledTasks(args));
    await flush();
    expect(result.current.issues[task.id].code).toBe("unavailable");
    expect(await args.stateStore!.load(task.id)).toBeNull();
    expect(actions.openSessionReminder).not.toHaveBeenCalled();
  });

  it("creates an isolated session for each scheduled and manual run", async () => {
    const { args, actions } = fixture();
    args.scheduledTasks[0] = { ...args.scheduledTasks[0], target: "session", modelId: "deepseek-chat", projectId: "stable-project", permissionMode: "danger-full-access", connectorIds: ["drive"] };
    let runNumber = 0;
    const createdSessionIds: string[] = [];
    const sessionActions = actions as ScheduledReminderActions;
    sessionActions.createScheduledRunSession = vi.fn((input) => {
      runNumber += 1;
      expect(input.taskId).toBe(task.id);
      expect(input.projectId).toBe("stable-project");
      expect(input.source).toBe(input.scheduledAt === now ? "scheduled" : "manual");
      const sessionId = `run-session-${runNumber}`;
      createdSessionIds.push(sessionId);
      return sessionId;
    });
    sessionActions.runScheduledSessionTurn = vi.fn(async (sessionId, prompt) => {
      expect(prompt).toBe(task.prompt);
      expect(createdSessionIds).toContain(sessionId);
    });
    const { result } = renderHook(() => useScheduledTasks(args));
    await flush();

    expect(sessionActions.createScheduledRunSession).toHaveBeenCalledTimes(1);
    expect(sessionActions.runScheduledSessionTurn).toHaveBeenCalledExactlyOnceWith("run-session-1", task.prompt, {
      background: true,
      scheduledTaskRun: true,
      modelId: "deepseek-chat",
      projectId: "stable-project",
      permissionMode: "danger-full-access",
      runId: expect.any(String),
      taskFingerprint: expect.any(String),
      connectorIds: ["drive"],
    });
    expect(Object.values(result.current.history).find((entry) => entry.sessionId === "run-session-1")?.id)
      .toBe((sessionActions.runScheduledSessionTurn as ReturnType<typeof vi.fn>).mock.calls[0][2]?.runId);
    expect(Object.values(result.current.history).filter((entry) => entry.sessionId).map((entry) => entry.sessionId))
      .toEqual(["run-session-1"]);

    vi.setSystemTime(now + 1_000);
    await act(async () => { await result.current.runNow(task.id); });
    expect(sessionActions.createScheduledRunSession).toHaveBeenCalledTimes(2);
    expect(sessionActions.runScheduledSessionTurn).toHaveBeenNthCalledWith(2, "run-session-2", task.prompt, {
      scheduledTaskRun: true,
      modelId: "deepseek-chat",
      projectId: "stable-project",
      permissionMode: "danger-full-access",
      runId: expect.any(String),
      connectorIds: ["drive"],
    });
    expect(Object.values(result.current.history).find((entry) => entry.sessionId === "run-session-2")?.id)
      .toBe((sessionActions.runScheduledSessionTurn as ReturnType<typeof vi.fn>).mock.calls[1][2]?.runId);
    expect(Object.values(result.current.history).filter((entry) => entry.sessionId).map((entry) => entry.sessionId))
      .toEqual(["run-session-1", "run-session-2"]);
  });

  it("reconciles a claimed run from Host runId settlement after window restart", async () => {
    const { args, actions } = fixture({ scheduledTasks: [{ ...task, enabled: false }] });
    args.desktopActions.readScheduledRunOutcome = vi.fn(async () => ({ status: "completed" as const, report: "固定任务回答" }));
    const runId = "stable-schedule-run";
    localStorage.setItem(SCHEDULE_HISTORY_STORAGE_KEY, JSON.stringify([{
      version: 1, id: runId, taskId: task.id, scheduledAt: now, occurredAt: now,
      status: "claimed", source: "scheduled", sessionId: "run-session-1",
    }]));

    const { result } = renderHook(() => useScheduledTasks(args));
    await flush();
    await flush();

    expect(args.desktopActions.readScheduledRunOutcome).toHaveBeenCalledExactlyOnceWith("run-session-1", runId);
    expect(result.current.history[runId]).toMatchObject({ status: "delivered", summary: "固定任务回答" });
    expect(actions.setDraft).not.toHaveBeenCalled();
  });

  it("keeps a due claim when Host confirms the run is active", async () => {
    const { args, actions } = fixture();
    args.desktopActions.readScheduledRunOutcome = vi.fn(async () => ({ status: "running" as const }));
    const record = (await args.stateStore!.claim(task.id, { scheduledAt: now, slotKey: "2026-10-25T12:00" }, now)).record!;
    await args.stateStore!.attachSession(record, "run-session-active");
    const { result } = renderHook(() => useScheduledTasks(args));
    await flush();
    await flush();

    expect(args.desktopActions.readScheduledRunOutcome).toHaveBeenCalledWith("run-session-active", record.claimId);
    expect(await args.stateStore!.load(task.id)).toMatchObject({ claimId: record.claimId, status: "claimed" });
    expect(actions.setDraft).not.toHaveBeenCalled();
    expect(result.current.issues[task.id]).toBeUndefined();
    expect(result.current.runningTaskIds).toContain(task.id);
    await act(async () => { await result.current.runNow(task.id); });
    expect(actions.setDraft).not.toHaveBeenCalled();
  });

  it("retries observation after a Host read failure without retiring or rerunning the claim", async () => {
    const { args, actions } = fixture();
    args.desktopActions.readScheduledRunOutcome = vi.fn()
      .mockRejectedValueOnce(new Error("Host disconnected"))
      .mockResolvedValue({ status: "completed", report: "original result" });
    const record = (await args.stateStore!.claim(task.id, { scheduledAt: now, slotKey: "2026-10-25T12:00" }, now)).record!;
    await args.stateStore!.attachSession(record, "run-session-retry-read");
    const { result } = renderHook(() => useScheduledTasks(args));
    await flush();
    await flush();

    expect(result.current.issues[task.id]).toMatchObject({ code: "unavailable" });
    expect(await args.stateStore!.load(task.id)).toMatchObject({ claimId: record.claimId, status: "claimed" });
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await flush();
    expect(result.current.history[record.claimId]).toMatchObject({ status: "delivered", summary: "original result" });
    expect(args.desktopActions.readScheduledRunOutcome).toHaveBeenCalledTimes(2);
    expect(actions.setDraft).not.toHaveBeenCalled();
  });

  it("blocks repeated manual runs while the task is already running", async () => {
    const { args, actions } = fixture();
    args.scheduledTasks[0] = { ...args.scheduledTasks[0], cron: "0 13 * * *" };
    let finishDelivery!: () => void;
    actions.setDraft.mockImplementation(() => new Promise<undefined>((resolve) => { finishDelivery = () => resolve(undefined); }));
    const { result } = renderHook(() => useScheduledTasks(args));
    await flush();

    let firstRun!: Promise<void>;
    await act(async () => {
      firstRun = result.current.runNow(task.id);
      await Promise.resolve();
    });
    expect(result.current.runningTaskIds).toContain(task.id);

    await act(async () => { await result.current.runNow(task.id); });
    expect(actions.setDraft).toHaveBeenCalledTimes(1);

    await act(async () => {
      finishDelivery();
      await firstRun;
    });
    expect(result.current.runningTaskIds).not.toContain(task.id);
  });

  it("native compact windows cannot acquire ownership even with an explicit flag", async () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
    native.label = "compact";
    const { args, actions, storage } = fixture();
    renderHook(() => useScheduledTasks(args));
    await flush();
    expect(actions.setDraft).not.toHaveBeenCalled();
    expect(storage.read).not.toHaveBeenCalled();
  });

  it("handles Host wakes as fresh schedule claims, not manual retries of older failures", async () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
    host.listenDue.mockClear();
    host.sync.mockClear();
    host.listenStatus.mockClear();
    const dueAt = now + 60_000;
    const previousAt = dueAt - 24 * 60 * 60_000;
    const scheduled = { ...task, createdAt: previousAt - 60_000, lastRunAt: previousAt, cron: "1 12 * * *" };
    const { args, actions, data } = fixture({ scheduledTasks: [scheduled] });
    const previous = (await args.stateStore!.claim(task.id, { scheduledAt: previousAt, slotKey: "2026-10-24T12:01" }, previousAt)).record!;
    await args.stateStore!.settle(previous, "unknown");
    const { result } = renderHook(() => useScheduledTasks(args));
    await flush();
    expect(host.sync).toHaveBeenLastCalledWith([scheduled]);
    expect(host.listenDue).toHaveBeenCalledTimes(1);
    expect(actions.setDraft).not.toHaveBeenCalled();

    const [notifyDue] = host.listenDue.mock.calls[0];
    const [notifyStatus] = host.listenStatus.mock.calls[0];
    vi.setSystemTime(dueAt);
    await act(async () => {
      notifyStatus({ running: true });
      const taskFingerprint = scheduledTaskFingerprint(scheduled);
      const notice = {
        taskId: task.id, scheduledAt: dueAt, slotKey: "2026-10-25T12:01", taskFingerprint,
        taskSnapshot: scheduled,
        claim: {
          version: 1 as const, taskId: task.id, scheduledAt: dueAt, slotKey: "2026-10-25T12:01",
          taskFingerprint, taskSnapshot: scheduled, claimId: "host-claim", claimedAt: dueAt,
          status: "claimed" as const, hostReserved: true as const,
        },
      };
      data.set(`${SCHEDULE_STATE_PREFIX}${encodeURIComponent(task.id)}`, JSON.stringify({
        version: 1, taskId: task.id, scheduledAt: dueAt, slotKey: notice.slotKey,
        taskFingerprint, claimId: "host-claim", claimedAt: dueAt, status: "claimed",
        hostReserved: true, taskSnapshot: scheduled,
      }));
      notifyDue(notice);
      notifyDue(notice);
    });
    await flush();
    expect(host.sync).toHaveBeenCalledTimes(2);
    expect(actions.setDraft).toHaveBeenCalledTimes(1);
    expect(Object.values(result.current.history)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: previous.claimId, status: "unknown", scheduledAt: previousAt }),
      expect.objectContaining({ status: "delivered", scheduledAt: dueAt, source: "scheduled" }),
    ]));
  });

  it("consumes a durable Host reservation on startup without depending on a live wake event", async () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
    host.listenDue.mockClear();
    const scheduled = {
      ...task,
      target: "session" as const,
      modelId: "persisted-model",
      projectId: "recovered-project",
      createdAt: now - 60_000,
      cron: "1 12 * * *",
    };
    const { args, actions, data } = fixture({ scheduledTasks: [scheduled] });
    const fingerprint = scheduledTaskFingerprint(scheduled);
    const record = {
      version: 1 as const,
      taskId: scheduled.id,
      scheduledAt: now,
      slotKey: "2026-10-25T12:00",
      claimId: "persisted-host-claim",
      claimedAt: now,
      status: "claimed" as const,
      hostReserved: true as const,
      taskFingerprint: fingerprint,
      taskSnapshot: scheduled,
    };
    data.set(`${SCHEDULE_STATE_PREFIX}${encodeURIComponent(scheduled.id)}`, JSON.stringify(record));
    const runScheduledSessionTurn = vi.fn(async () => "离线期间已恢复执行");
    args.desktopActions = {
      ...actions,
      createScheduledRunSession: () => "offline-recovered-session",
      runScheduledSessionTurn,
    };

    const { result } = renderHook(() => useScheduledTasks(args));
    await flush();
    await flush();

    expect(host.listenDue).toHaveBeenCalledTimes(1);
    expect(runScheduledSessionTurn).toHaveBeenCalledExactlyOnceWith(
      "offline-recovered-session",
      scheduled.prompt,
      expect.objectContaining({ runId: record.claimId, taskFingerprint: fingerprint, modelId: "persisted-model", projectId: "recovered-project" }),
    );
    expect(result.current.history[record.claimId]).toMatchObject({
      status: "delivered",
      sessionId: "offline-recovered-session",
      summary: "离线期间已恢复执行",
    });
    expect(await args.stateStore!.load(scheduled.id)).toMatchObject({
      status: "delivered",
      sessionId: "offline-recovered-session",
      taskFingerprint: fingerprint,
    });
  });

  it("does not advance lastRunAt while a Host reservation still awaits a usable executor", async () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
    const scheduled = { ...task, target: "session" as const, sessionId: "unused" };
    const { args, data } = fixture({ scheduledTasks: [scheduled] });
    args.desktopActions = { ...args.desktopActions, openSessionReminder: undefined };
    const fingerprint = scheduledTaskFingerprint(scheduled);
    const record = {
      version: 1 as const, taskId: scheduled.id, scheduledAt: now,
      slotKey: "2026-10-25T12:00", claimId: "pending-host-claim", claimedAt: now,
      status: "claimed" as const, hostReserved: true as const,
      taskFingerprint: fingerprint, taskSnapshot: scheduled,
    };
    data.set(`${SCHEDULE_STATE_PREFIX}${encodeURIComponent(scheduled.id)}`, JSON.stringify(record));

    const { result } = renderHook(() => useScheduledTasks(args));
    await flush();

    const persistedTasks = vi.mocked(args.setScheduledTasks).mock.calls.reduce(
      (tasks, [update]) => typeof update === "function" ? update(tasks) : update,
      [scheduled] as ScheduledTaskRecord[],
    );
    expect(persistedTasks[0]?.lastRunAt).toBeUndefined();
    expect(result.current.issues[scheduled.id]).toMatchObject({ code: "unavailable" });
    expect(await args.stateStore!.load(scheduled.id)).toMatchObject({
      status: "claimed",
      hostReserved: true,
      claimId: record.claimId,
    });
  });

  it("starts and rehydrates a new Host after an external exit", async () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
    const { args } = fixture();
    renderHook(() => useScheduledTasks(args));
    await flush();
    const [notifyStatus] = host.listenStatus.mock.calls[0];
    host.rehydrate.mockClear();
    host.start.mockClear();

    await act(async () => { notifyStatus({ running: false, reason: "external kill" }); });
    await flush();

    expect(host.start).toHaveBeenCalledTimes(1);
    expect(host.rehydrate).toHaveBeenCalledTimes(1);
    await flush();
    expect(host.rehydrate).toHaveBeenCalledWith({ running: true });
  });

  it("waits for hydration readiness", async () => {
    const { args, actions } = fixture({ ready: false });
    const rendered = renderHook((props) => useScheduledTasks(props), { initialProps: args });
    await flush();
    expect(actions.setDraft).not.toHaveBeenCalled();
    rendered.rerender({ ...args, ready: true });
    await flush();
    expect(actions.setDraft).toHaveBeenCalledTimes(1);
  });
});

describe("scheduled task model binding", () => {
  it("includes the selected model in the Host wake fingerprint", () => {
    expect(scheduledTaskFingerprint({ ...task, modelId: "deepseek-chat" }))
      .not.toBe(scheduledTaskFingerprint({ ...task, modelId: "gpt-4o-mini" }));
    expect(scheduledTaskFingerprint(task))
      .not.toBe(scheduledTaskFingerprint({ ...task, modelId: "deepseek-chat" }));
    expect(scheduledTaskFingerprint({ ...task, projectId: "project-a" }))
      .not.toBe(scheduledTaskFingerprint({ ...task, projectId: "project-b" }));
  });
});
