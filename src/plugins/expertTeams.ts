import { readSqliteBackedJson, saveSqliteBackedValue } from "../app/sqliteStorage";

export const EXPERT_TEAMS_STORAGE_KEY = "omni_expert_teams_v1";
export const MAX_EXPERT_TEAM_WORKFLOW_DISPATCHES = 5;

export type ExpertTeamMember = {
  id: string;
  expertId: string;
  name: string;
  role: string;
};

export type ExpertTeamWorkflowAssignment = {
  memberId: string;
  instruction: string;
};

export type ExpertTeamWorkflowPhase = {
  id: string;
  name: string;
  description: string;
  dependsOn: string[];
  assignments: ExpertTeamWorkflowAssignment[];
};

export type ExpertTeamWorkflow = {
  id: string;
  name: string;
  description: string;
  triggers: string[];
  phases: ExpertTeamWorkflowPhase[];
};

export type ExpertTeam = {
  id: string;
  name: string;
  description: string;
  leadInstruction?: string;
  members: ExpertTeamMember[];
  workflows?: ExpertTeamWorkflow[];
  createdAt: number;
  updatedAt: number;
};

export type ExpertTeamTaskStatus = "pending" | "in_progress" | "completed" | "blocked";

export type ExpertTeamTask = {
  id: string;
  title: string;
  description: string;
  ownerMemberId: string | null;
  blockedBy: string[];
  status: ExpertTeamTaskStatus;
  revision: number;
  claimedBy?: string;
  updatedAt: number;
};

export type ExpertTeamMessage = {
  id: string;
  fromMemberId: string;
  toMemberId: string | "lead";
  content: string;
  createdAt: number;
};

export type ExpertTeamEvent =
  | { type: "task_created"; task: ExpertTeamTask }
  | { type: "task_updated"; task: ExpertTeamTask; expectedRevision: number }
  | { type: "message_sent"; message: ExpertTeamMessage };

export type ExpertTeamRun = {
  id: string;
  teamId: string;
  sessionId: string;
  status: "provisioning" | "running" | "completed" | "failed" | "interrupted";
  stopRequested?: boolean;
  events: ExpertTeamEvent[];
  createdAt: number;
  updatedAt: number;
};

type ExpertTeamStore = {
  teams: ExpertTeam[];
  runs: ExpertTeamRun[];
};

const listeners = new Set<() => void>();
let version = 0;
let teamSnapshotSignature = "";
let teamSnapshot: readonly ExpertTeam[] = [];

function readStore(): ExpertTeamStore {
  const value = readSqliteBackedJson<Partial<ExpertTeamStore>>(EXPERT_TEAMS_STORAGE_KEY, {});
  return {
    teams: Array.isArray(value.teams) ? value.teams : [],
    runs: Array.isArray(value.runs) ? value.runs : [],
  };
}

function writeStore(store: ExpertTeamStore): void {
  saveSqliteBackedValue(EXPERT_TEAMS_STORAGE_KEY, JSON.stringify(store));
  teamSnapshotSignature = "";
  version += 1;
  listeners.forEach((listener) => listener());
}

export const expertTeamRegistry = {
  getVersion(): number {
    return version;
  },

  getSnapshot(): readonly ExpertTeam[] {
    const teams = readStore().teams;
    const signature = JSON.stringify(teams);
    if (signature !== teamSnapshotSignature) {
      teamSnapshotSignature = signature;
      teamSnapshot = teams;
    }
    return teamSnapshot;
  },

  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },

  list(): ExpertTeam[] {
    return readStore().teams;
  },

  get(id: string): ExpertTeam | null {
    return readStore().teams.find((team) => team.id === id) ?? null;
  },

  save(team: ExpertTeam): ExpertTeam {
    const store = readStore();
    const index = store.teams.findIndex((entry) => entry.id === team.id);
    const isLegacySingleMember = index >= 0 && store.teams[index].members.length === 1 && team.members.length === 1;
    validateTeam(team, { allowLegacySingleMember: isLegacySingleMember });
    const saved = { ...team, updatedAt: Date.now() };
    if (index < 0) store.teams.push(saved);
    else store.teams[index] = saved;
    writeStore(store);
    return saved;
  },

  remove(id: string): boolean {
    const store = readStore();
    if (store.runs.some((run) => run.teamId === id && (run.status === "provisioning" || run.status === "running"))) {
      throw new Error("团队仍有运行中的协作，完成或中断后才能删除");
    }
    const next = store.teams.filter((team) => team.id !== id);
    if (next.length === store.teams.length) return false;
    store.teams = next;
    writeStore(store);
    return true;
  },

  listRuns(teamId?: string): ExpertTeamRun[] {
    const runs = readStore().runs;
    return teamId ? runs.filter((run) => run.teamId === teamId) : runs;
  },

  listRunsForParentSession(sessionId: string): ExpertTeamRun[] {
    return readStore().runs.filter((run) => run.sessionId === sessionId);
  },

  /** Set stop-requested so phase boundaries can check before the next dispatch. */
  requestStopRun(runId: string): ExpertTeamRun {
    const store = readStore();
    const run = store.runs.find((entry) => entry.id === runId);
    if (!run) throw new Error(`团队运行不存在：${runId}`);
    if (run.status !== "provisioning" && run.status !== "running") throw new Error("团队运行已经结束");
    run.stopRequested = true;
    run.updatedAt = Date.now();
    writeStore(store);
    return run;
  },

  isStopRequested(runId: string): boolean {
    const run = readStore().runs.find((entry) => entry.id === runId);
    return run?.stopRequested === true;
  },

  startRun(run: ExpertTeamRun): ExpertTeamRun {
    const store = readStore();
    if (!store.teams.some((team) => team.id === run.teamId)) throw new Error("找不到对应的专家团");
    if (store.runs.some((entry) => entry.id === run.id)) throw new Error(`团队运行 id 已存在：${run.id}`);
    store.runs.push(run);
    writeStore(store);
    return run;
  },

  setRunStatus(runId: string, status: "running" | "failed" | "interrupted"): ExpertTeamRun {
    const store = readStore();
    const run = store.runs.find((entry) => entry.id === runId);
    if (!run) throw new Error(`团队运行不存在：${runId}`);
    if (run.status !== "provisioning" && run.status !== "running") throw new Error("团队运行已经结束");
    run.status = status;
    run.updatedAt = Date.now();
    writeStore(store);
    return run;
  },

  appendEvent(runId: string, event: ExpertTeamEvent): ExpertTeamRun {
    const store = readStore();
    const run = store.runs.find((entry) => entry.id === runId);
    if (!run) throw new Error(`团队运行不存在：${runId}`);
    if (run.status !== "running" && run.status !== "provisioning") throw new Error("团队运行已结束，不能追加协作事件");
    if (event.type === "task_updated") {
      const current = [...run.events].reverse().find((entry) =>
        (entry.type === "task_created" || entry.type === "task_updated") && entry.task.id === event.task.id,
      );
      if (!current || (current.type !== "task_created" && current.type !== "task_updated")) {
        throw new Error(`团队任务不存在：${event.task.id}`);
      }
      if (current.task.revision !== event.expectedRevision) throw new Error("团队任务版本冲突，请刷新后重试");
      if (event.task.revision !== event.expectedRevision + 1) throw new Error("团队任务版本必须递增 1");
    }
    run.events.push(event);
    run.updatedAt = Date.now();
    writeStore(store);
    return run;
  },

  finishRun(runId: string, status: ExpertTeamRun["status"]): ExpertTeamRun {
    if (!["completed", "failed", "interrupted"].includes(status)) throw new Error("结束状态无效");
    const store = readStore();
    const run = store.runs.find((entry) => entry.id === runId);
    if (!run) throw new Error(`团队运行不存在：${runId}`);
    if (run.status !== "provisioning" && run.status !== "running") throw new Error("团队运行已经结束");
    run.status = status;
    run.updatedAt = Date.now();
    writeStore(store);
    return run;
  },

  recoverInterruptedRuns(): number {
    const store = readStore();
    let recovered = 0;
    for (const run of store.runs) {
      if (run.status !== "provisioning" && run.status !== "running") continue;
      run.status = "interrupted";
      run.updatedAt = Date.now();
      recovered += 1;
    }
    if (recovered > 0) writeStore(store);
    return recovered;
  },
};

export function validateTeam(team: ExpertTeam, options: { allowLegacySingleMember?: boolean } = {}): void {
  if (!team.id.trim() || !team.name.trim()) throw new Error("专家团需要唯一 id 和名称");
  if (team.members.length < 2 && !options.allowLegacySingleMember) throw new Error("专家团至少需要两位不同专家");
  if (team.members.length > 5) throw new Error("每个专家团最多 5 名成员");
  const memberIds = new Set<string>();
  const expertIds = new Set<string>();
  for (const member of team.members) {
    if (!member.id.trim() || !member.expertId.trim() || !member.role.trim()) throw new Error("每位成员都需要专家档案和明确分工");
    if (memberIds.has(member.id)) throw new Error(`专家团成员 id 重复：${member.id}`);
    if (expertIds.has(member.expertId)) throw new Error(`专家档案不能重复加入团队：${member.expertId}`);
    memberIds.add(member.id);
    expertIds.add(member.expertId);
  }
  const knownMemberIds = new Set(team.members.map((member) => member.id));
  const workflowIds = new Set<string>();
  for (const workflow of team.workflows ?? []) {
    if (!workflow.id.trim() || !workflow.name.trim()) throw new Error("协作场景需要唯一 id 和名称");
    if (workflowIds.has(workflow.id)) throw new Error(`协作场景 id 重复：${workflow.id}`);
    workflowIds.add(workflow.id);
    if (workflow.triggers.length === 0) throw new Error(`协作场景「${workflow.name}」至少需要一个触发条件`);
    if (workflow.phases.length === 0) throw new Error(`协作场景「${workflow.name}」至少需要一个阶段`);
    const dispatchCount = workflow.phases.reduce((count, phase) => count + phase.assignments.length, 0);
    if (dispatchCount > MAX_EXPERT_TEAM_WORKFLOW_DISPATCHES) throw new Error(`协作场景「${workflow.name}」最多安排 ${MAX_EXPERT_TEAM_WORKFLOW_DISPATCHES} 次成员派遣`);
    const phaseIds = new Set<string>();
    for (const phase of workflow.phases) {
      if (!phase.id.trim() || !phase.name.trim()) throw new Error("协作阶段需要唯一 id 和名称");
      if (phaseIds.has(phase.id)) throw new Error(`协作阶段 id 重复：${phase.id}`);
      phaseIds.add(phase.id);
      if (phase.assignments.length === 0) throw new Error(`阶段「${phase.name}」至少需要一位成员`);
      const phaseMemberIds = new Set<string>();
      for (const assignment of phase.assignments) {
        if (!knownMemberIds.has(assignment.memberId)) throw new Error(`阶段「${phase.name}」引用了不存在的成员：${assignment.memberId}`);
        if (!assignment.instruction.trim()) throw new Error(`阶段「${phase.name}」中每项分工都需要明确指令`);
        if (phaseMemberIds.has(assignment.memberId)) throw new Error(`阶段「${phase.name}」不能重复派遣同一成员`);
        phaseMemberIds.add(assignment.memberId);
      }
    }
    for (const phase of workflow.phases) {
      if (phase.dependsOn.includes(phase.id)) throw new Error(`阶段「${phase.name}」不能依赖自身`);
      for (const dependency of phase.dependsOn) {
        if (!phaseIds.has(dependency)) throw new Error(`阶段「${phase.name}」依赖了不存在的阶段：${dependency}`);
      }
    }
    const resolved = new Set<string>();
    while (resolved.size < workflow.phases.length) {
      const ready = workflow.phases.filter((phase) => !resolved.has(phase.id) && phase.dependsOn.every((id) => resolved.has(id)));
      if (ready.length === 0) throw new Error(`协作场景「${workflow.name}」的阶段依赖存在循环`);
      ready.forEach((phase) => resolved.add(phase.id));
    }
  }
}

export function getTeamWorkflowDispatchCount(team: ExpertTeam, workflowId: string): number {
  const workflow = team.workflows?.find((entry) => entry.id === workflowId);
  if (!workflow) throw new Error(`找不到协作场景：${workflowId}`);
  return workflow.phases.reduce((count, phase) => count + phase.assignments.length, 0);
}

export function projectTeamTasks(events: readonly ExpertTeamEvent[]): ExpertTeamTask[] {
  const tasks = new Map<string, ExpertTeamTask>();
  for (const event of events) {
    if (event.type === "task_created" || event.type === "task_updated") tasks.set(event.task.id, event.task);
  }
  return [...tasks.values()].sort((left, right) => left.updatedAt - right.updatedAt);
}

export function projectTeamMessages(events: readonly ExpertTeamEvent[]): ExpertTeamMessage[] {
  return events.filter((event): event is Extract<ExpertTeamEvent, { type: "message_sent" }> => event.type === "message_sent")
    .map((event) => event.message)
    .sort((left, right) => left.createdAt - right.createdAt);
}
