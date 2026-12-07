import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const storage = vi.hoisted(() => ({ value: "{}" }));
vi.mock("../app/sqliteStorage", () => ({
  readSqliteBackedJson: (_key: string, fallback: unknown) => {
    try { return JSON.parse(storage.value); } catch { return fallback; }
  },
  saveSqliteBackedValue: (_key: string, value: string) => { storage.value = value; },
}));

import { expertTeamRegistry, getTeamWorkflowDispatchCount, MAX_EXPERT_TEAM_RUN_TASKS, projectTeamMessages, projectTeamTasks, type ExpertTeam, type ExpertTeamRun } from "./expertTeams";

const team: ExpertTeam = {
  id: "team-review",
  name: "评审团",
  description: "多角色评审",
  members: [
    { id: "reviewer", expertId: "expert-code", name: "代码评审", role: "检查正确性与回归风险" },
    { id: "security", expertId: "expert-security", name: "安全专家", role: "检查安全边界" },
  ],
  createdAt: 1,
  updatedAt: 1,
};

const run: ExpertTeamRun = {
  id: "run-1",
  teamId: team.id,
  sessionId: "session-1",
  status: "running",
  events: [],
  createdAt: 2,
  updatedAt: 2,
};

describe("expertTeamRegistry", () => {
  beforeEach(() => { storage.value = JSON.stringify({ teams: [], runs: [] }); });

  afterEach(() => { vi.restoreAllMocks(); });

  it("persists named teams and notifies subscribers", () => {
    const listener = vi.fn();
    const unsubscribe = expertTeamRegistry.subscribe(listener);
    expertTeamRegistry.save(team);
    expect(expertTeamRegistry.get(team.id)?.members).toHaveLength(2);
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("requires unique, explicitly assigned members and caps team size", () => {
    expect(() => expertTeamRegistry.save({ ...team, members: [team.members[0]] })).toThrow("至少需要两位不同专家");
    expect(() => expertTeamRegistry.save({ ...team, members: [team.members[0], { ...team.members[1], id: "reviewer" }] }))
      .toThrow("成员 id 重复");
    expect(() => expertTeamRegistry.save({ ...team, members: [team.members[0], { ...team.members[1], expertId: team.members[0].expertId }] }))
      .toThrow("专家档案不能重复加入团队");
    expect(() => expertTeamRegistry.save({ ...team, members: Array.from({ length: 6 }, (_, index) => ({
      id: `m${index}`, expertId: `e${index}`, name: `n${index}`, role: "review",
    })) })).toThrow("最多 5 名成员");
  });

  it("keeps existing one-member teams editable while requiring two members for new teams", () => {
    const legacy = { ...team, members: [team.members[0]] };
    storage.value = JSON.stringify({ teams: [legacy], runs: [] });

    expect(expertTeamRegistry.save({ ...legacy, description: "保留旧配置" }).description).toBe("保留旧配置");
    expect(() => expertTeamRegistry.save({ ...team, id: "new-single-team", members: [team.members[0]] }))
      .toThrow("至少需要两位不同专家");
  });

  it("validates workflow member references and dependency graphs", () => {
    const workflowTeam: ExpertTeam = {
      ...team,
      workflows: [{
        id: "review-flow",
        name: "评审流程",
        description: "分阶段审查",
        triggers: ["发布"],
        phases: [
          { id: "inspect", name: "检查", description: "初检", dependsOn: [], assignments: [{ memberId: "reviewer", instruction: "检查代码" }] },
          { id: "verify", name: "复核", description: "复核", dependsOn: ["inspect"], assignments: [{ memberId: "security", instruction: "核对安全风险" }] },
        ],
      }],
    };
    expertTeamRegistry.save(workflowTeam);
    expect(getTeamWorkflowDispatchCount(workflowTeam, "review-flow")).toBe(2);
    expect(() => expertTeamRegistry.save({
      ...workflowTeam,
      workflows: [{ ...workflowTeam.workflows![0], phases: workflowTeam.workflows![0].phases.map((phase) => ({ ...phase, dependsOn: phase.id === "inspect" ? ["verify"] : ["inspect"] })) }],
    })).toThrow("依赖存在循环");
    expect(() => expertTeamRegistry.save({
      ...workflowTeam,
      workflows: [{ ...workflowTeam.workflows![0], phases: [{ ...workflowTeam.workflows![0].phases[0], assignments: [{ memberId: "missing", instruction: "检查" }] }] }],
    })).toThrow("引用了不存在的成员");
  });

  it("replays the task board and message log from durable events", () => {
    const events = [
      { type: "task_created" as const, task: { id: "task-1", title: "Review", description: "Check diff", ownerMemberId: "reviewer", blockedBy: [], status: "pending" as const, revision: 1, updatedAt: 3 } },
      { type: "task_updated" as const, expectedRevision: 1, task: { id: "task-1", title: "Review", description: "Check diff", ownerMemberId: "reviewer", blockedBy: [], status: "completed" as const, revision: 2, updatedAt: 4 } },
      { type: "message_sent" as const, message: { id: "message-1", fromMemberId: "reviewer", toMemberId: "lead", content: "No regressions found", createdAt: 5 } },
    ];
    expect(projectTeamTasks(events)[0].status).toBe("completed");
    expect(projectTeamMessages(events)[0].content).toBe("No regressions found");
  });

  it("rejects stale task writes and preserves run history after completion", () => {
    expertTeamRegistry.save(team);
    expertTeamRegistry.startRun(run);
    expertTeamRegistry.appendEvent(run.id, {
      type: "task_created",
      task: { id: "task-1", title: "Review", description: "Check", ownerMemberId: "reviewer", blockedBy: [], status: "pending", revision: 1, updatedAt: 3 },
    });
    expect(() => expertTeamRegistry.appendEvent(run.id, {
      type: "task_updated", expectedRevision: 0,
      task: { id: "task-1", title: "Review", description: "Check", ownerMemberId: "reviewer", blockedBy: [], status: "completed", revision: 1, updatedAt: 4 },
    })).toThrow("版本冲突");
    expertTeamRegistry.finishRun(run.id, "completed");
    expect(expertTeamRegistry.listRuns(team.id)[0].events).toHaveLength(1);
    expect(() => expertTeamRegistry.remove(team.id)).not.toThrow();
  });

  it("prevents removing a team with active work", () => {
    expertTeamRegistry.save(team);
    expertTeamRegistry.startRun(run);
    expect(() => expertTeamRegistry.remove(team.id)).toThrow("仍有运行中的协作");
  });

  it("marks unfinished runs interrupted during application recovery", () => {
    expertTeamRegistry.save(team);
    expertTeamRegistry.startRun(run);
    expect(expertTeamRegistry.recoverInterruptedRuns()).toBe(1);
    expect(expertTeamRegistry.listRuns(team.id)[0].status).toBe("interrupted");
  });

  it("records stop requests only for active runs", () => {
    expertTeamRegistry.save(team);
    expertTeamRegistry.startRun(run);
    const stopped = expertTeamRegistry.requestStopRun(run.id);
    expect(stopped.stopRequested).toBe(true);
    expect(expertTeamRegistry.isStopRequested(run.id)).toBe(true);
    expect(() => expertTeamRegistry.requestStopRun(run.id)).not.toThrow();
    expertTeamRegistry.finishRun(run.id, "interrupted");
    expect(expertTeamRegistry.isStopRequested(run.id)).toBe(true);
    expect(() => expertTeamRegistry.requestStopRun("missing")).toThrow("不存在");
  });

  it("rejects stop requests for finished runs", () => {
    expertTeamRegistry.save(team);
    expertTeamRegistry.startRun({ ...run, status: "completed" });
    expect(() => expertTeamRegistry.requestStopRun(run.id)).toThrow("已经结束");
  });

  it("allows bounded runtime task creation for active team members only", () => {
    expertTeamRegistry.save(team);
    expertTeamRegistry.startRun(run);
    const task = expertTeamRegistry.createTask(run.id, {
      title: "补充安全复核",
      description: "追加检查新增依赖的供应链风险。",
      ownerMemberId: team.members[1].id,
    });
    expect(projectTeamTasks(expertTeamRegistry.listRuns(team.id)[0].events)).toContainEqual(task);
    expect(task.status).toBe("pending");
    expect(task.claimedBy).toBeUndefined();

    expect(() => expertTeamRegistry.createTask(run.id, { title: "", description: "x", ownerMemberId: team.members[0].id }))
      .toThrow("标题和明确任务说明");
    expect(() => expertTeamRegistry.createTask(run.id, { title: "x", description: "", ownerMemberId: team.members[0].id }))
      .toThrow("标题和明确任务说明");
    expect(() => expertTeamRegistry.createTask(run.id, { title: "x", description: "y", ownerMemberId: "missing" }))
      .toThrow("不属于当前团队");
    expect(() => expertTeamRegistry.createTask(run.id, { title: "x", description: "y", ownerMemberId: team.members[0].id, blockedBy: ["missing-task"] }))
      .toThrow("依赖了不存在的任务");

    expertTeamRegistry.finishRun(run.id, "completed");
    expect(() => expertTeamRegistry.createTask(run.id, { title: "x", description: "y", ownerMemberId: team.members[0].id }))
      .toThrow("不能追加任务");
  });

  it("rejects dynamic task dependency cycles across existing tasks", () => {
    expertTeamRegistry.save(team);
    expertTeamRegistry.startRun(run);
    const first = expertTeamRegistry.createTask(run.id, { title: "first", description: "one", ownerMemberId: team.members[0].id });
    const second = expertTeamRegistry.createTask(run.id, {
      title: "second", description: "two", ownerMemberId: team.members[1].id, blockedBy: [first.id],
    });
    expect(() => expertTeamRegistry.appendEvent(run.id, {
      type: "task_updated",
      expectedRevision: first.revision,
      task: { ...first, blockedBy: [second.id], revision: first.revision + 1, updatedAt: Date.now() },
    })).toThrow("依赖存在循环");
    expect(() => expertTeamRegistry.createTask(run.id, {
      title: "third", description: "three", ownerMemberId: team.members[0].id,
      blockedBy: [first.id, second.id],
    })).not.toThrow();
  });

  it("caps the number of tasks in one team run", () => {
    expertTeamRegistry.save(team);
    expertTeamRegistry.startRun(run);
    for (let index = 0; index < MAX_EXPERT_TEAM_RUN_TASKS; index += 1) {
      expertTeamRegistry.createTask(run.id, {
        title: `task-${index}`, description: "bounded", ownerMemberId: team.members[index % 2].id,
      });
    }
    expect(() => expertTeamRegistry.createTask(run.id, {
      title: "overflow", description: "too many", ownerMemberId: team.members[0].id,
    })).toThrow(`团队任务已达上限：${MAX_EXPERT_TEAM_RUN_TASKS}`);
  });

  it("supports safe owner transitions for dynamic tasks", () => {
    expertTeamRegistry.save(team);
    expertTeamRegistry.startRun(run);
    const task = expertTeamRegistry.createTask(run.id, {
      title: "补充供应链复核",
      description: "检查新增依赖许可证与已知漏洞。",
      ownerMemberId: team.members[1].id,
    });
    const started = expertTeamRegistry.updateTaskStatus(run.id, task.id, {
      status: "in_progress",
      claimedBy: team.members[1].id,
    });
    expect(started.status).toBe("in_progress");
    expect(started.claimedBy).toBe("security");
    expect(started.revision).toBe(task.revision + 1);

    expect(() => expertTeamRegistry.updateTaskStatus(run.id, task.id, {
      status: "completed",
      claimedBy: team.members[0].id,
      report: "不是负责人",
    })).toThrow("只能更新分配给自己的任务");
    expect(() => expertTeamRegistry.updateTaskStatus(run.id, task.id, {
      status: "completed",
      claimedBy: team.members[1].id,
    })).toThrow("明确结果或失败说明");

    const completed = expertTeamRegistry.updateTaskStatus(run.id, task.id, {
      status: "completed",
      claimedBy: team.members[1].id,
      report: "依赖许可证合规，未发现已知高危漏洞。",
    });
    expect(completed.status).toBe("completed");
    expect(projectTeamMessages(expertTeamRegistry.listRuns(team.id)[0].events))
      .toContainEqual(expect.objectContaining({
        fromMemberId: "security",
        content: "依赖许可证合规，未发现已知高危漏洞。",
      }));
    expect(() => expertTeamRegistry.updateTaskStatus(run.id, task.id, {
      status: "in_progress",
      claimedBy: team.members[1].id,
    })).toThrow("不能再次更新");

    expertTeamRegistry.finishRun(run.id, "completed");
    expect(() => expertTeamRegistry.updateTaskStatus(run.id, task.id, {
      status: "in_progress",
      claimedBy: team.members[0].id,
    })).toThrow("不能更新任务");
  });

  it("reassigns unfinished tasks to a new active member and records the reason", () => {
    expertTeamRegistry.save(team);
    expertTeamRegistry.startRun(run);
    const task = expertTeamRegistry.createTask(run.id, {
      title: "补充供应链复核",
      description: "检查新增依赖许可证与已知漏洞。",
      ownerMemberId: team.members[0].id,
    });
    const started = expertTeamRegistry.updateTaskStatus(run.id, task.id, {
      status: "in_progress",
      claimedBy: team.members[0].id,
    });

    const reassigned = expertTeamRegistry.reassignTask(run.id, started.id, {
      ownerMemberId: team.members[1].id,
      reason: "原成员上下文不足",
    });
    expect(reassigned.ownerMemberId).toBe("security");
    expect(reassigned.status).toBe("pending");
    expect(reassigned.claimedBy).toBeUndefined();
    expect(reassigned.revision).toBe(started.revision + 1);
    expect(projectTeamMessages(expertTeamRegistry.listRuns(team.id)[0].events))
      .toContainEqual(expect.objectContaining({
        fromMemberId: "lead",
        toMemberId: "security",
        content: expect.stringContaining("任务「补充供应链复核」已重派"),
      }));

    expect(() => expertTeamRegistry.reassignTask(run.id, started.id, { ownerMemberId: team.members[1].id }))
      .toThrow("任务已分配给该负责人");
    expect(() => expertTeamRegistry.reassignTask(run.id, started.id, { ownerMemberId: "missing" }))
      .toThrow("不属于当前团队");

    expertTeamRegistry.updateTaskStatus(run.id, started.id, {
      status: "completed",
      claimedBy: team.members[1].id,
      report: "复核完成。",
    });
    expect(() => expertTeamRegistry.reassignTask(run.id, started.id, { ownerMemberId: team.members[0].id }))
      .toThrow("已完成任务不能重派");
  });

  it("retries high-level task writes after a concurrent revision race", () => {
    expertTeamRegistry.save(team);
    expertTeamRegistry.startRun(run);
    const task = expertTeamRegistry.createTask(run.id, {
      title: "并发评审补充",
      description: "模拟另一个窗口先完成写入，随后本调用重读最新投影。",
      ownerMemberId: team.members[0].id,
    });

    const originalAppend = expertTeamRegistry.appendEvent.bind(expertTeamRegistry);
    const appendEvent = vi.spyOn(expertTeamRegistry, "appendEvent").mockImplementation((runId, event) => {
      if (event.type === "task_updated" && event.expectedRevision === task.revision) {
        expertTeamRegistry.appendEvent = originalAppend;
        originalAppend(runId, {
          type: "task_updated",
          expectedRevision: task.revision,
          task: { ...task, status: "completed", revision: task.revision + 1, updatedAt: task.updatedAt + 1 },
        });
        expertTeamRegistry.appendEvent = appendEvent.getMockImplementation()!;
        throw new Error("团队任务版本冲突，请刷新后重试");
      }
      return originalAppend(runId, event);
    });

    expect(() => expertTeamRegistry.updateTaskStatus(run.id, task.id, {
      status: "in_progress",
      claimedBy: team.members[0].id,
    })).toThrow("任务已经结束");
    appendEvent.mockRestore();
  });

  it("propagates a persistent revision conflict after bounded retries", () => {
    expertTeamRegistry.save(team);
    expertTeamRegistry.startRun(run);
    const task = expertTeamRegistry.createTask(run.id, {
      title: "持续冲突",
      description: "模拟持续竞争写入，验证最终错误可被上层感知。",
      ownerMemberId: team.members[0].id,
    });

    const originalAppend = expertTeamRegistry.appendEvent.bind(expertTeamRegistry);
    const appendEvent = vi.spyOn(expertTeamRegistry, "appendEvent").mockImplementation((runId, event) => {
      if (event.type === "task_updated") throw new Error("团队任务版本冲突，请刷新后重试");
      return originalAppend(runId, event);
    });

    expect(() => expertTeamRegistry.updateTaskStatus(run.id, task.id, {
      status: "in_progress",
      claimedBy: team.members[0].id,
    })).toThrow("团队任务版本冲突");

    expect(projectTeamTasks(expertTeamRegistry.listRuns(team.id)[0].events)[0].status).toBe("pending");
    appendEvent.mockRestore();
  });

  it("rejects task reassignment after the run finishes", () => {
    expertTeamRegistry.save(team);
    expertTeamRegistry.startRun(run);
    const task = expertTeamRegistry.createTask(run.id, {
      title: "补充供应链复核",
      description: "检查新增依赖许可证与已知漏洞。",
      ownerMemberId: team.members[0].id,
    });
    expertTeamRegistry.finishRun(run.id, "failed");
    expect(() => expertTeamRegistry.reassignTask(run.id, task.id, { ownerMemberId: team.members[1].id }))
      .toThrow("不能重派任务");
  });
});
