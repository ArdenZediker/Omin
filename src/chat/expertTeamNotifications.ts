import { isBackgroundSubAgentActive, listBackgroundSubAgents } from "./backgroundSubAgent";

/**
 * Reassignment mutates the durable task board first. If the new owner already
 * has an active background child session, steer that session at the next model
 * boundary; otherwise the task will be consumed by its next member dispatch.
 */
export async function notifyExpertTeamTaskReassignment(options: {
  parentSessionId: string;
  taskId: string;
  taskTitle: string;
  ownerMemberId: string;
}): Promise<"notified" | "no-active-session"> {
  const memberRecord = listBackgroundSubAgents(options.parentSessionId).find((record) =>
    record.parentSessionId === options.parentSessionId
    && record.teamMemberId === options.ownerMemberId
    && isBackgroundSubAgentActive(record.status)
  );
  if (!memberRecord) return "no-active-session";

  const { steerAgentHostTurn } = await import("../app/agentHostRuntime");
  await steerAgentHostTurn({
    omniSessionId: memberRecord.childSessionId,
    content:
      `任务板有重派更新：请检查任务 ${options.taskId}「${options.taskTitle}」，你是新负责人 ${options.ownerMemberId}。`
      + "先检查任务板上下文，再使用 agent 工具 update-task 将该任务改为 in_progress。",
    modelId: memberRecord.model,
    startupTimeoutMs: 2_000,
  });
  return "notified";
}
