// 中断步骤定案（settlement）：流式期间 engine 只实时推送 status="running" 的过渡态步骤
// （不进持久化 steps），若运行被中断（用户停止 / 看门狗超时 / 出错）且最终未用完整步骤替换，
// 消息里会遗留 running 步骤。运行时在收尾时调用 settleInterruptedSteps 把它们定案为
// status="interrupted"，随消息持久化；渲染层据此显示「已中断」而非无限转圈。
//
// 兜底：若一条 running 步骤已带回「成功结果」（result 非空且 ！isError），说明工具其实已完成，
// 只是因 onToolStep 比 finishTaskResult 慢一拍、或 arguments 序列化差异未匹配上等原因留在了
// running 状态。这种情况不该被打成「已中断」，应保持作为完成态继续渲染——渲染层
// ExecutionTimeline 进一步识别。
import type { ChatStep, Message } from "../adapters/types";

/** 工具步骤是否实际已经成功完成（result 非空 + ！isError）。无论 status 字段为何。 */
export function isResolvedAsSuccess(step: ChatStep): boolean {
  return (
    step.type === "tool_call" &&
    !step.recovery &&
    typeof step.result === "string" &&
    step.result.trim().length > 0 &&
    step.isError !== true
  );
}

/** 单层步骤流：把工具与子智能体派遣卡片的 running 过渡态定案为 interrupted。 */
function settleStepList(steps: ChatStep[] | undefined): ChatStep[] | undefined {
  if (!steps || steps.length === 0) return steps;
  let changed = false;
  const next = steps.map((step) => {
    if (step.type === "tool_call" && !step.recovery && step.status === "running" && !isResolvedAsSuccess(step)) {
      changed = true;
      return { ...step, status: "interrupted" as const };
    }
    // Detached runs settle independently from the parent turn.
    if (step.type === "action" && step.backgroundRunId) return step;
    if (step.type === "action" && step.status === "running") {
      changed = true;
      return { ...step, status: "interrupted" as const };
    }
    if (step.type === "action" && step.subSteps?.length) {
      const settledChildren = settleStepList(step.subSteps);
      if (settledChildren !== step.subSteps) {
        changed = true;
        return { ...step, subSteps: settledChildren };
      }
    }
    return step;
  });
  return changed ? next : steps;
}

/** 单条消息：running 过渡态递归定案（含子智能体嵌套步骤）。 */
export function settleMessageSteps(steps: ChatStep[] | undefined): ChatStep[] | undefined {
  return settleStepList(steps);
}

/** 消息数组：把所有 running 过渡态步骤定案为 interrupted（幂等；无变化返回原引用） */
export function settleInterruptedSteps(messages: Message[]): Message[] {
  let changed = false;
  const next = messages.map((message) => {
    const settled = settleMessageSteps(message.steps);
    if (settled === message.steps) return message;
    changed = true;
    return { ...message, steps: settled };
  });
  return changed ? next : messages;
}

/** 未完成（running / interrupted）工具与派遣步骤的数量（成功完成的 running 不计，递归嵌套步骤） */
export function countIncompleteToolSteps(steps: ChatStep[] | undefined): number {
  if (!steps) return 0;
  return steps.reduce(
    (total, s) =>
      total +
      (s.type === "tool_call" &&
      s.recovery !== "policy-stopped" &&
      (s.status === "running" || s.status === "interrupted") &&
      !isResolvedAsSuccess(s)
        ? 1
        : 0) +
      (s.type === "action" && !s.backgroundRunId
        ? Number(s.status === "running" || s.status === "interrupted") + countIncompleteToolSteps(s.subSteps)
        : 0),
    0
  );
}
