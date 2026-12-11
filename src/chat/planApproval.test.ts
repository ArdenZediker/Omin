import { afterEach, describe, expect, it } from "vitest";
import { ToolNotDispatchedError } from "../agent-core/tools";
import {
  getPendingConfirmation,
  resolveConfirmation,
  subscribeConfirmation,
  type ConfirmationScope,
} from "./confirmationGate";
import { createPlanApprovalRun, SUBMIT_PLAN_FOR_APPROVAL } from "./planApproval";
import { setPermissionMode } from "./permissionMode";

const planText = "## Steps\n1. Update implementation.\n2. Add regression tests.\n## Acceptance\nRun typecheck and focused tests.";

function createRun(overrides: Partial<ConfirmationScope> = {}) {
  const scope: ConfirmationScope = {
    sessionId: "plan-session",
    workspacePath: "C:/workspace",
    ...overrides,
  };
  return createPlanApprovalRun(true, () => scope, "run-1");
}

describe("plan approval execution gate", () => {
  afterEach(() => {
    resolveConfirmation(getPendingConfirmation()?.id ?? "", false);
    setPermissionMode("workspace-write", "plan-session");
  });

  it("allows only the explicit read-only set before approval", () => {
    const run = createRun();
    expect(() => run.assertToolAllowed("read_file")).not.toThrow();
    expect(() => run.assertToolAllowed("write_file")).toThrow("计划尚未批准");
    expect(() => run.assertToolAllowed("mcp__server__write")).toThrow("计划尚未批准");
    expect(() => run.assertToolAllowed("agent")).toThrow("计划尚未批准");
  });

  it("requires explicit review even in full-access mode", async () => {
    setPermissionMode("danger-full-access", "plan-session");
    let requestId = "";
    const unsubscribe = subscribeConfirmation((request) => {
      if (request?.source === "plan_review") requestId = request.id;
    });

    const run = createRun();
    const approval = run.submit(JSON.stringify({ plan: planText }));
    expect(requestId).not.toBe("");
    expect(() => run.assertToolAllowed("write_file")).toThrow("计划尚未批准");
    resolveConfirmation(requestId, true);
    await expect(approval).resolves.toContain("已获批准");
    expect(() => run.assertToolAllowed("write_file")).not.toThrow();
    unsubscribe();
  });

  it("a revised plan invalidates the previous approval until reviewed again", async () => {
    let requestId = "";
    const unsubscribe = subscribeConfirmation((request) => {
      if (request?.source === "plan_review") requestId = request.id;
    });
    const run = createRun();
    const first = run.submit(JSON.stringify({ plan: planText }));
    resolveConfirmation(requestId, true);
    await first;
    expect(() => run.assertToolAllowed("run_tests")).not.toThrow();

    const revised = run.submit(JSON.stringify({ plan: `${planText}\n3. Review the resulting diff.` }));
    expect(() => run.assertToolAllowed("run_tests")).toThrow("计划尚未批准");
    resolveConfirmation(requestId, false);
    await expect(revised).resolves.toContain("未获批准");
    expect(() => run.assertToolAllowed("run_tests")).toThrow("计划尚未批准");
    unsubscribe();
  });

  it("withdraws the review when only the delegated call is stopped", async () => {
    const unsubscribe = subscribeConfirmation(() => undefined);
    try {
      const run = createRun();
      const callController = new AbortController();
      const approval = run.submit(JSON.stringify({ plan: planText }), callController.signal);
      const requestId = getPendingConfirmation()?.id;
      expect(requestId).toBeTruthy();
      callController.abort();
      await expect(approval).rejects.toBeInstanceOf(ToolNotDispatchedError);
      expect(getPendingConfirmation()).toBeNull();
      resolveConfirmation(requestId!, true);
      expect(() => run.assertToolAllowed("write_file")).toThrow("计划尚未批准");
    } finally {
      unsubscribe();
    }
  });

  it("a newer revision replaces the pending review and rejects a stale click", async () => {
    const unsubscribe = subscribeConfirmation(() => undefined);
    try {
      const run = createRun();
      const first = run.submit(JSON.stringify({ plan: planText }));
      const firstId = getPendingConfirmation()!.id;
      const revised = run.submit(JSON.stringify({ plan: `${planText}\n3. Verify the output.` }));
      const next = getPendingConfirmation()!;
      expect(next.title).toBe("审阅执行计划 · 第 2 版");
      expect(next.id).not.toBe(firstId);
      resolveConfirmation(firstId, true);
      expect(() => run.assertToolAllowed("write_file")).toThrow("计划尚未批准");
      await expect(first).resolves.toContain("版本已失效");
      resolveConfirmation(next.id, true);
      await expect(revised).resolves.toContain("已获批准");
      expect(() => run.assertToolAllowed("write_file")).not.toThrow();
    } finally {
      unsubscribe();
    }
  });

  it.each(["sessionId", "workspacePath"] as const)("invalidates the approval when %s changes", async (field) => {
    const scope = { sessionId: "plan-session", workspacePath: "C:/workspace" };
    const unsubscribe = subscribeConfirmation(() => undefined);
    try {
      const run = createPlanApprovalRun(true, () => scope, "run-1");
      const first = run.submit(JSON.stringify({ plan: planText }));
      const original = scope[field];
      scope[field] = "changed";
      resolveConfirmation(getPendingConfirmation()!.id, true);
      await expect(first).resolves.toContain("版本已失效");
      expect(() => run.assertToolAllowed("write_file")).toThrow("计划尚未批准");

      scope[field] = original;
      const second = run.submit(JSON.stringify({ plan: planText }));
      resolveConfirmation(getPendingConfirmation()!.id, true);
      await expect(second).resolves.toContain("已获批准");
      scope[field] = "changed";
      expect(() => run.assertToolAllowed("mcp__server__write")).toThrow("计划尚未批准");
      scope[field] = original;
      expect(() => run.assertToolAllowed("agent")).toThrow("计划尚未批准");
    } finally {
      unsubscribe();
    }
  });

  it("a run abort clears a review even when the delegated call is still live", async () => {
    const unsubscribe = subscribeConfirmation(() => undefined);
    try {
      const controller = new AbortController();
      const callController = new AbortController();
      const run = createRun({ signal: controller.signal });
      const approval = run.submit(JSON.stringify({ plan: planText }), callController.signal);
      controller.abort();
      expect(callController.signal.aborted).toBe(false);
      expect(getPendingConfirmation()).toBeNull();
      await expect(approval).rejects.toBeInstanceOf(ToolNotDispatchedError);
    } finally {
      unsubscribe();
    }
  });

  it("ending a run withdraws its pending review immediately", async () => {
    const unsubscribe = subscribeConfirmation(() => undefined);
    try {
      const run = createRun();
      const approval = run.submit(JSON.stringify({ plan: planText }));
      const id = getPendingConfirmation()!.id;
      run.close();
      expect(getPendingConfirmation()).toBeNull();
      resolveConfirmation(id, true);
      await expect(approval).resolves.toContain("版本已失效");
      expect(() => run.assertToolAllowed("write_file")).toThrow("当前运行已结束");
    } finally {
      unsubscribe();
    }
  });

  it("closes the gate when the run ends and rejects unattended approval", async () => {
    const unattended = createRun({ unattended: true });
    await expect(unattended.submit(JSON.stringify({ plan: planText }))).rejects.toThrow("不能提交计划审阅");

    const run = createRun();
    run.close();
    expect(() => run.assertToolAllowed("read_file")).toThrow("当前运行已结束");
    expect(() => run.assertToolAllowed(SUBMIT_PLAN_FOR_APPROVAL)).toThrow("当前运行已结束");
  });
});
