import type { ExpertTeam, ExpertTeamRun, ExpertTeamWorkflowPhase } from "../plugins/expertTeams";
import { expertTeamRegistry, EXPERT_TEAM_TASK_VERSION_CONFLICT, getTeamWorkflowDispatchCount, projectTeamTasks } from "../plugins/expertTeams";

export type TeamMemberResult = {
  memberId: string;
  memberName: string;
  expertId: string;
  outputText: string;
  status?: "completed" | "failed";
  phaseId?: string;
  phaseName?: string;
};

export type TeamMemberTask = {
  memberId: string;
  task: string;
  phaseId: string;
  phaseName: string;
};

export async function runExpertTeamRound(options: {
  team: ExpertTeam;
  sessionId: string;
  task: string;
  memberIds?: string[];
  workflowId?: string;
  signal?: AbortSignal;
  runMembers: (tasks: TeamMemberTask[]) => Promise<TeamMemberResult[]>;
}): Promise<{ run: ExpertTeamRun; reports: TeamMemberResult[] }> {
  const { team, sessionId, task, signal, runMembers } = options;
  const workflow = options.workflowId ? team.workflows?.find((entry) => entry.id === options.workflowId) : undefined;
  if (options.workflowId && !workflow) throw new Error(`找不到协作场景：${options.workflowId}`);
  const phaseSpecs: ExpertTeamWorkflowPhase[] = workflow?.phases ?? [{
    id: "direct",
    name: "专家团协作",
    description: "按本轮分工并行完成",
    dependsOn: [],
    assignments: (options.memberIds ?? team.members.map((member) => member.id)).map((memberId) => ({ memberId, instruction: "根据本轮职责完成分析，提交结论、依据与未确定事项。" })),
  }];
  const dispatchCount = options.workflowId
    ? getTeamWorkflowDispatchCount(team, options.workflowId)
    : phaseSpecs.reduce((count, phase) => count + phase.assignments.length, 0);
  if (dispatchCount < 1 || dispatchCount > 5) throw new Error("本次专家团计划的成员派遣数必须在 1 到 5 之间");
  const teamMemberIds = new Set(team.members.map((member) => member.id));
  if (phaseSpecs.some((phase) => phase.assignments.some((assignment) => !teamMemberIds.has(assignment.memberId)))) {
    throw new Error("专家团协作场景包含无效成员，未启动运行");
  }
  const resolvedPhases: ExpertTeamWorkflowPhase[][] = [];
  const resolved = new Set<string>();
  while (resolved.size < phaseSpecs.length) {
    const ready = phaseSpecs.filter((phase) => !resolved.has(phase.id) && phase.dependsOn.every((id) => resolved.has(id)));
    if (!ready.length) throw new Error("专家团阶段依赖存在循环，未启动运行");
    resolvedPhases.push(ready);
    ready.forEach((phase) => resolved.add(phase.id));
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
  const membersById = new Map(team.members.map((member) => [member.id, member]));
  const taskRecords = phaseSpecs.flatMap((phase) => phase.assignments.map((assignment, index) => ({
    id: `${run.id}-${phase.id}-${index + 1}`,
    title: `${phase.name} · ${membersById.get(assignment.memberId)?.name ?? assignment.memberId}`,
    description: `${phase.description}\n\n${assignment.instruction}`,
    ownerMemberId: assignment.memberId,
    blockedBy: phase.dependsOn.flatMap((dependencyId) => {
      const dependency = phaseSpecs.find((candidate) => candidate.id === dependencyId);
      return dependency ? dependency.assignments.map((_, dependencyIndex) => `${run.id}-${dependency.id}-${dependencyIndex + 1}`) : [];
    }),
    status: "pending" as const,
    revision: 1,
    updatedAt: Date.now(),
    phaseId: phase.id,
  })));
  const recordByPhase = new Map<string, typeof taskRecords>();
  for (const record of taskRecords) {
    const phaseRecords = recordByPhase.get(record.phaseId) ?? [];
    phaseRecords.push(record);
    recordByPhase.set(record.phaseId, phaseRecords);
  }
  const phaseStatus = new Map<string, "completed" | "failed" | "blocked">();
  const reports: TeamMemberResult[] = [];

  try {
    expertTeamRegistry.setRunStatus(run.id, "running");
    for (const taskRecord of taskRecords) {
      const { phaseId: _phaseId, ...storedTask } = taskRecord;
      expertTeamRegistry.appendEvent(run.id, { type: "task_created", task: storedTask });
    }
    for (const phaseLayer of resolvedPhases) {
      if (expertTeamRegistry.isStopRequested(run.id)) throw new DOMException("团队运行已请求停止", "AbortError");
      await Promise.allSettled(phaseLayer.map(async (phase) => {
        const phaseTasks = recordByPhase.get(phase.id) ?? [];
        if (phase.dependsOn.some((id) => phaseStatus.get(id) !== "completed")) {
          phaseStatus.set(phase.id, "blocked");
          for (const record of phaseTasks) updateTask(run.id, record, "blocked");
          return;
        }
        try {
          if (signal?.aborted || expertTeamRegistry.isStopRequested(run.id)) throw new DOMException("Request aborted", "AbortError");
          for (const record of phaseTasks) updateTask(run.id, record, "in_progress");
          for (const record of phaseTasks) {
            if (record.ownerMemberId) claimTask(run.id, record.id, record.ownerMemberId);
          }
          const ancestorIds = getWorkflowAncestors(phase.id, phaseSpecs);
          const priorReports = reports
            .filter((report) => report.phaseId && ancestorIds.has(report.phaseId))
            .map((report) => `### ${report.phaseName} · ${report.memberName}\n${report.outputText}`)
            .join("\n\n");
          const phaseReports = await runMembers(phase.assignments.map((assignment) => {
            const member = membersById.get(assignment.memberId)!;
            return {
              memberId: member.id,
              phaseId: phase.id,
              phaseName: phase.name,
              task: [
                `团队共同目标：${task}`,
                `协作场景：${workflow?.name ?? "本轮临时协作"}`,
                `当前阶段：${phase.name}。${phase.description}`,
                `本成员分工：${assignment.instruction}`,
                priorReports ? `前序阶段真实汇报：\n${priorReports}` : "这是首阶段，没有上游成员结果。",
                "仅基于当前任务和已提供的前序报告工作；指出证据、结论与不确定项，不要代替其他成员发言。",
              ].join("\n\n"),
            };
          }));
          const expectedIds = new Set(phase.assignments.map((assignment) => assignment.memberId));
          const receivedIds = new Set(phaseReports.map((report) => report.memberId));
          if (receivedIds.size !== phaseReports.length || phaseReports.some((report) => !expectedIds.has(report.memberId))) {
            throw new Error(`阶段「${phase.name}」返回了重复或未派遣成员的结果`);
          }
          for (const report of phaseReports) {
            const storedReport = { ...report, phaseId: phase.id, phaseName: phase.name };
            reports.push(storedReport);
            expertTeamRegistry.appendEvent(run.id, {
              type: "message_sent",
              message: {
                id: `${run.id}-message-${phase.id}-${report.memberId}`,
                fromMemberId: report.memberId,
                toMemberId: "lead",
                content: `【${phase.name}】\n${report.outputText}`,
                createdAt: Date.now(),
              },
            });
          }
          const completed = phaseReports.length === phase.assignments.length && phaseReports.every((report) => report.status !== "failed");
          phaseStatus.set(phase.id, completed ? "completed" : "failed");
          const reportsByMember = new Map(phaseReports.map((report) => [report.memberId, report]));
          for (const phaseTask of phaseTasks) {
            const report = phaseTask.ownerMemberId ? reportsByMember.get(phaseTask.ownerMemberId) : undefined;
            updateTask(run.id, phaseTask, report?.status === "failed" || !report ? "blocked" : "completed");
          }
        } catch (error) {
          if (signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) throw error;
          if (error instanceof Error && error.message === EXPERT_TEAM_TASK_VERSION_CONFLICT) throw error;
          phaseStatus.set(phase.id, "failed");
          for (const record of phaseTasks) updateTask(run.id, record, "blocked");
        }
      }));
      if (signal?.aborted || expertTeamRegistry.isStopRequested(run.id)) throw new DOMException("Request aborted", "AbortError");
    }
    const status = phaseStatus.size === phaseSpecs.length && [...phaseStatus.values()].every((value) => value === "completed")
      ? "completed"
      : "failed";
    const phaseOrder = new Map(phaseSpecs.map((phase, index) => [phase.id, index]));
    const assignmentOrder = new Map(phaseSpecs.flatMap((phase) => phase.assignments.map((assignment, index) => [`${phase.id}:${assignment.memberId}`, index] as const)));
    reports.sort((left, right) => (phaseOrder.get(left.phaseId ?? "") ?? 0) - (phaseOrder.get(right.phaseId ?? "") ?? 0)
      || (assignmentOrder.get(`${left.phaseId}:${left.memberId}`) ?? 0) - (assignmentOrder.get(`${right.phaseId}:${right.memberId}`) ?? 0));
    return { run: expertTeamRegistry.finishRun(run.id, status), reports };
  } catch (error) {
    const aborted = signal?.aborted
      || expertTeamRegistry.isStopRequested(run.id)
      || (error instanceof DOMException && error.name === "AbortError");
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

function getWorkflowAncestors(phaseId: string, phases: readonly ExpertTeamWorkflowPhase[]): Set<string> {
  const byId = new Map(phases.map((phase) => [phase.id, phase]));
  const ancestors = new Set<string>();
  const pending = [...(byId.get(phaseId)?.dependsOn ?? [])];
  while (pending.length) {
    const dependencyId = pending.pop()!;
    if (ancestors.has(dependencyId)) continue;
    ancestors.add(dependencyId);
    pending.push(...(byId.get(dependencyId)?.dependsOn ?? []));
  }
  return ancestors;
}

function updateTask(runId: string, task: { id: string }, status: "in_progress" | "completed" | "blocked") {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const current = projectTeamTasks(expertTeamRegistry.listRuns().find((entry) => entry.id === runId)?.events ?? []).find((entry) => entry.id === task.id);
    if (!current || current.status === status) return;
    try {
      expertTeamRegistry.appendEvent(runId, {
        type: "task_updated",
        expectedRevision: current.revision,
        task: { ...current, status, revision: current.revision + 1, updatedAt: Date.now() },
      });
      return;
    } catch (error) {
      if (!(error instanceof Error) || error.message !== EXPERT_TEAM_TASK_VERSION_CONFLICT || attempt === 2) throw error;
    }
  }
}

function claimTask(runId: string, taskId: string, claimedBy: string) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const current = projectTeamTasks(expertTeamRegistry.listRuns().find((entry) => entry.id === runId)?.events ?? [])
      .find((entry) => entry.id === taskId);
    if (!current || current.claimedBy === claimedBy) return;
    try {
      expertTeamRegistry.appendEvent(runId, {
        type: "task_updated",
        expectedRevision: current.revision,
        task: { ...current, claimedBy, revision: current.revision + 1, updatedAt: Date.now() },
      });
      return;
    } catch (error) {
      if (!(error instanceof Error) || error.message !== EXPERT_TEAM_TASK_VERSION_CONFLICT || attempt === 2) throw error;
    }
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
      return `### ${report.phaseName ? `${report.phaseName} · ` : ""}${report.memberName} · ${member?.role ?? "专家意见"}（${status}）\n\n${report.outputText}`;
    }),
    "请综合成员结论，处理意见冲突并给出统一答复。",
  ].filter(Boolean).join("\n\n");
}
