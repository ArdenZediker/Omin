import type { ChatToolParam } from "../adapters/types";
import { checkToolDispatch } from "../agent-core/tools";
import { requestPlanReview, type ConfirmationScope } from "./confirmationGate";

export const SUBMIT_PLAN_FOR_APPROVAL = "submit_plan_for_approval";

export const PLAN_APPROVAL_TOOL: ChatToolParam = {
  name: SUBMIT_PLAN_FOR_APPROVAL,
  description: "Submit the complete implementation plan for explicit user review. Do not execute changes before approval.",
  parameters: {
    type: "object",
    properties: {
      plan: { type: "string", description: "The full Markdown plan, including steps, risks, and acceptance criteria." },
    },
    required: ["plan"],
  },
};

const READ_ONLY_TOOL_IDS = new Set([
  "search_sessions",
  "read_session",
  "list_files",
  "read_file",
  "search_files",
  "code_outline",
  "read_persona",
  "web_search",
  "web_fetch",
  "git_info",
  "ask_user_question",
]);

export function isPlanReadOnlyTool(name: string): boolean {
  if (!name || name.startsWith("mcp__") || name === "agent" || name === SUBMIT_PLAN_FOR_APPROVAL) return false;
  return READ_ONLY_TOOL_IDS.has(name.replace(/^\//, ""));
}

export function parsePlanForApproval(argumentsText: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsText);
  } catch {
    throw new Error("计划审批参数格式错误");
  }
  const plan = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>).plan
    : undefined;
  if (typeof plan !== "string" || plan.trim().length < 20) {
    throw new Error("请提交包含具体步骤和验收方式的完整计划");
  }
  if (plan.length > 40_000) throw new Error("计划过长，请压缩到 40000 个字符以内");
  return plan.trim();
}

/** One instance belongs to one run. An approval is never loaded from storage. */
export function createPlanApprovalRun(active: boolean, getScope: () => ConfirmationScope, runId: string) {
  let version = 0;
  let approval: { version: number; sessionId: string; workspacePath: string } | null = null;
  let review: AbortController | null = null;
  let closed = false;

  return {
    assertToolAllowed(name: string) {
      const scope = getScope();
      checkToolDispatch(scope.signal);
      if (closed) throw new Error("当前运行已结束");
      if (approval && (approval.sessionId !== scope.sessionId || approval.workspacePath !== scope.workspacePath || scope.unattended)) {
        approval = null;
      }
      if (active && name !== SUBMIT_PLAN_FOR_APPROVAL && approval?.version !== version && !isPlanReadOnlyTool(name)) {
        throw new Error("计划尚未批准；请仅使用只读工具并提交计划审阅。未执行此工具。");
      }
    },
    async submit(argumentsText: string, callSignal?: AbortSignal): Promise<string> {
      const scope = { ...getScope() };
      checkToolDispatch(scope.signal);
      checkToolDispatch(callSignal);
      if (!active || closed || !scope.sessionId || scope.unattended) throw new Error("当前运行不能提交计划审阅");
      const plan = parsePlanForApproval(argumentsText);
      const submittedVersion = ++version;
      approval = null;
      review?.abort();
      const controller = new AbortController();
      review = controller;
      const signals = new Set([scope.signal, callSignal]);
      const cancelReview = () => controller.abort();
      for (const signal of signals) signal?.addEventListener("abort", cancelReview, { once: true });
      let approved: boolean;
      try {
        approved = await requestPlanReview({
          source: "plan_review",
          title: `审阅执行计划 · 第 ${submittedVersion} 版`,
          summary: "批准后，Omni 将在当前对话继续执行这版计划。",
          details: [],
          targets: [],
          warning: "批准只适用于本次运行。需要单独确认的操作仍会询问。",
          plan,
        }, { ...scope, signal: controller.signal });
      } finally {
        for (const signal of signals) signal?.removeEventListener("abort", cancelReview);
        if (review === controller) review = null;
      }
      checkToolDispatch(scope.signal);
      checkToolDispatch(callSignal);
      const effectiveScope = getScope();
      checkToolDispatch(effectiveScope.signal);
      if (closed || version !== submittedVersion || scope.sessionId !== effectiveScope.sessionId
        || scope.workspacePath !== effectiveScope.workspacePath || effectiveScope.unattended) {
        return "此版本已失效；不得执行。";
      }
      if (!approved) return "此版计划未获批准；不得执行。请询问调整意见或修订后重新提交。";
      approval = { version: submittedVersion, sessionId: scope.sessionId, workspacePath: scope.workspacePath };
      return `第 ${submittedVersion} 版计划已获批准，仅限运行 ${runId}。请执行已审阅的计划；改动计划时必须重新提交。`;
    },
    close() {
      closed = true;
      approval = null;
      review?.abort();
      review = null;
    },
  };
}
