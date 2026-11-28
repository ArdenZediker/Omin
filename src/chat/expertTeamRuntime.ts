import type { ExpertTeam, ExpertTeamRun } from "../plugins/expertTeams";
import { expertTeamRegistry, projectTeamTasks } from "../plugins/expertTeams";

export type TeamMemberResult = {
  memberId: string;
  memberName: string;
  expertId: string;
  outputText: string;
  status?: "completed" | "failed";
};

export async function runExpertTeamRound(options: {
  team: ExpertTeam;
  sessionId: string;
  task: string;
  memberIds?: string[];
  signal?: AbortSignal;
  runMembers: (task: string, memberIds: string[]) => Promise<TeamMemberResult[]>;
}): Promise<{ run: ExpertTeamRun; reports: TeamMemberResult[] }> {
  const { team, sessionId, task, signal, runMembers } = options;
  const memberIds = options.memberIds ?? team.members.map((member) => member.id);
  const selectedMembers = team.members.filter((member) => memberIds.includes(member.id));
  if (selectedMembers.length === 0 || selectedMembers.length !== new Set(memberIds).size) {
    throw new Error("专家团派遣包含无效成员，未启动运行");
  }
  const now = Date.now();
  const run: ExpertTeamRun = {
    id: `team-run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    teamId: team.id,
    sessionId,
    status: "provisioning",
    events: [],
    createdAt: now,
    updatedAt: now,
  };
  expertTeamRegistry.startRun(run);
  const tasks = selectedMembers.map((member, index) => ({
    id: `${run.id}-task-${index + 1}`,
    title: member.role,
    description: task,
    ownerMemberId: member.id,
    blockedBy: [],
    status: "pending" as const,
    revision: 1,
    updatedAt: Date.now(),
  }));

  try {
    expertTeamRegistry.setRunStatus(run.id, "running");
    for (const taskRecord of tasks) {
      expertTeamRegistry.appendEvent(run.id, { type: "task_created", task: taskRecord });
      expertTeamRegistry.appendEvent(run.id, {
        type: "task_updated",
        expectedRevision: taskRecord.revision,
        task: { ...taskRecord, status: "in_progress", revision: taskRecord.revision + 1, updatedAt: Date.now() },
      });
    }
    if (signal?.aborted) throw new DOMException("Request aborted", "AbortError");
    const reports = await runMembers(task, memberIds);
    const expectedMemberIds = new Set(memberIds);
    const receivedMemberIds = new Set(reports.map((report) => report.memberId));
    if (receivedMemberIds.size !== reports.length || reports.some((report) => !expectedMemberIds.has(report.memberId))) {
      throw new Error("专家团运行器返回了重复或未派遣成员的结果");
    }
    for (const report of reports) {
      const taskRecord = tasks.find((candidate) => candidate.ownerMemberId === report.memberId);
      if (!report || !taskRecord) continue;
      expertTeamRegistry.appendEvent(run.id, {
        type: "message_sent",
        message: {
          id: `${run.id}-message-${report.memberId}`,
          fromMemberId: report.memberId,
          toMemberId: "lead",
          content: report.outputText,
          createdAt: Date.now(),
        },
      });
      expertTeamRegistry.appendEvent(run.id, {
        type: "task_updated",
        expectedRevision: taskRecord.revision + 1,
        task: { ...taskRecord, status: report.status === "failed" ? "blocked" : "completed", revision: taskRecord.revision + 2, updatedAt: Date.now() },
      });
    }
    for (const taskRecord of tasks) {
      if (receivedMemberIds.has(taskRecord.ownerMemberId ?? "")) continue;
      expertTeamRegistry.appendEvent(run.id, {
        type: "task_updated",
        expectedRevision: taskRecord.revision + 1,
        task: { ...taskRecord, status: "blocked", revision: taskRecord.revision + 2, updatedAt: Date.now() },
      });
    }
    const status = receivedMemberIds.size === selectedMembers.length && reports.every((report) => report.status !== "failed")
      ? "completed"
      : "failed";
    return { run: expertTeamRegistry.finishRun(run.id, status), reports };
  } catch (error) {
    const aborted = signal?.aborted || (error instanceof DOMException && error.name === "AbortError");
    const latestRun = expertTeamRegistry.listRuns(team.id).find((entry) => entry.id === run.id);
    for (const currentTask of projectTeamTasks(latestRun?.events ?? [])) {
      if (currentTask.status !== "pending" && currentTask.status !== "in_progress") continue;
      try {
        expertTeamRegistry.appendEvent(run.id, {
          type: "task_updated",
          expectedRevision: currentTask.revision,
          task: { ...currentTask, status: "blocked", revision: currentTask.revision + 1, updatedAt: Date.now() },
        });
      } catch {
        // Preserve the run's terminal state even if a concurrent task update won the revision race.
      }
    }
    expertTeamRegistry.finishRun(run.id, aborted ? "interrupted" : "failed");
    throw error;
  }
}

export function formatExpertTeamReports(team: ExpertTeam, reports: readonly TeamMemberResult[]): string {
  const members = new Map(team.members.map((member) => [member.id, member]));
  return [
    `## 专家团：${team.name}`,
    team.description ? `共同目标：${team.description}` : "",
    ...reports.map((report) => {
      const member = members.get(report.memberId);
      const status = report.status === "failed" ? "执行失败" : "已完成";
      return `### ${report.memberName} · ${member?.role ?? "专家意见"}（${status}）\n\n${report.outputText}`;
    }),
    "请综合成员结论，处理意见冲突并给出统一答复。",
  ].filter(Boolean).join("\n\n");
}
