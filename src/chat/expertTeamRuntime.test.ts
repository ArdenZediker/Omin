import { beforeEach, describe, expect, it, vi } from "vitest";

const storage = vi.hoisted(() => ({ value: "{}" }));
vi.mock("../app/sqliteStorage", () => ({
  readSqliteBackedJson: (_key: string, fallback: unknown) => {
    try { return JSON.parse(storage.value); } catch { return fallback; }
  },
  saveSqliteBackedValue: (_key: string, value: string) => { storage.value = value; },
}));

import { expertTeamRegistry, projectTeamMessages, projectTeamTasks, type ExpertTeam } from "../plugins/expertTeams";
import { formatExpertTeamReports, runExpertTeamRound } from "./expertTeamRuntime";

const team: ExpertTeam = {
  id: "release-review",
  name: "发布评审团",
  description: "检查上线风险",
  members: [
    { id: "code", expertId: "code-review", name: "代码评审", role: "检查回归与正确性" },
    { id: "security", expertId: "security-review", name: "安全评审", role: "检查权限与数据风险" },
  ],
  createdAt: 1,
  updatedAt: 1,
};

describe("expertTeamRuntime", () => {
  beforeEach(() => {
    storage.value = JSON.stringify({ teams: [team], runs: [] });
  });

  it("records member reports and completes assigned tasks in the durable team run", async () => {
    const result = await runExpertTeamRound({
      team,
      sessionId: "chat-1",
      task: "检查本次发布",
      runMembers: async (tasks) => tasks.map(({ memberId }) => ({
        memberId,
        memberName: memberId === "code" ? "代码评审" : "安全评审",
        expertId: memberId === "code" ? "code-review" : "security-review",
        outputText: memberId === "code" ? "没有回归问题" : "需要确认访问令牌轮换",
      })),
    });

    expect(result.run.status).toBe("completed");
    expect(projectTeamTasks(result.run.events).map((task) => task.status)).toEqual(["completed", "completed"]);
    expect(projectTeamTasks(result.run.events).map((task) => task.claimedBy)).toEqual(["code", "security"]);
    expect(projectTeamMessages(result.run.events).map((message) => message.fromMemberId)).toEqual(["code", "security"]);
    expect(formatExpertTeamReports(team, result.reports)).toContain("需要确认访问令牌轮换");
  });

  it("runs and records only the members selected for this dispatch", async () => {
    const runMembers = vi.fn(async (tasks: Array<{ memberId: string }>) => tasks.map(({ memberId }) => ({
      memberId,
      memberName: "安全评审",
      expertId: "security-review",
      outputText: "令牌需要轮换",
    })));
    const result = await runExpertTeamRound({
      team,
      sessionId: "chat-selected",
      task: "检查访问令牌",
      memberIds: ["security"],
      runMembers,
    });

    expect(runMembers).toHaveBeenCalledWith([expect.objectContaining({ memberId: "security", task: expect.stringContaining("检查访问令牌") })]);
    expect(projectTeamTasks(result.run.events)).toHaveLength(1);
    expect(projectTeamTasks(result.run.events)[0]).toMatchObject({ ownerMemberId: "security", status: "completed" });
  });

  it("runs dependent workflow phases sequentially and passes real upstream reports forward", async () => {
    const workflowTeam: ExpertTeam = {
      ...team,
      workflows: [{
        id: "release-gate",
        name: "发布门禁",
        description: "先审代码，再复核安全风险",
        triggers: ["上线评估"],
        phases: [
          { id: "code-check", name: "代码检查", description: "检查变更正确性", dependsOn: [], assignments: [{ memberId: "code", instruction: "核对回归和边界条件" }] },
          { id: "security-check", name: "安全复核", description: "结合代码结论判断风险", dependsOn: ["code-check"], assignments: [{ memberId: "security", instruction: "根据上游结论核实权限风险" }] },
        ],
      }],
    };
    expertTeamRegistry.save(workflowTeam);
    const calls: string[][] = [];
    let secondPhaseTask = "";
    const result = await runExpertTeamRound({
      team: workflowTeam,
      sessionId: "workflow-chat",
      task: "评估上线风险",
      workflowId: "release-gate",
      runMembers: async (tasks) => {
        calls.push(tasks.map((entry) => entry.memberId));
        if (tasks[0]?.phaseId === "security-check") secondPhaseTask = tasks[0].task;
        return tasks.map((entry) => ({
          memberId: entry.memberId,
          memberName: entry.memberId,
          expertId: `${entry.memberId}-expert`,
          outputText: entry.phaseId === "code-check" ? "发现一处输入校验缺口" : "需修复输入校验后上线",
        }));
      },
    });

    expect(calls).toEqual([["code"], ["security"]]);
    expect(result.run.status).toBe("completed");
    expect(secondPhaseTask).toContain("发现一处输入校验缺口");
    const tasks = projectTeamTasks(result.run.events);
    expect(tasks[1].blockedBy).toEqual([tasks[0].id]);
    expect(tasks.map((entry) => entry.status)).toEqual(["completed", "completed"]);
  });

  it("blocks dependent phases when an upstream phase fails", async () => {
    const workflowTeam: ExpertTeam = {
      ...team,
      workflows: [{
        id: "release-gate",
        name: "发布门禁",
        description: "先审代码，再复核安全风险",
        triggers: ["上线评估"],
        phases: [
          { id: "code-check", name: "代码检查", description: "检查变更", dependsOn: [], assignments: [{ memberId: "code", instruction: "检查代码" }] },
          { id: "security-check", name: "安全复核", description: "复核风险", dependsOn: ["code-check"], assignments: [{ memberId: "security", instruction: "复核风险" }] },
        ],
      }],
    };
    expertTeamRegistry.save(workflowTeam);
    const runMembers = vi.fn(async (tasks: Array<{ memberId: string; phaseId: string }>) => tasks.map((entry) => ({
      memberId: entry.memberId,
      memberName: entry.memberId,
      expertId: `${entry.memberId}-expert`,
      outputText: "failed",
      status: "failed" as const,
    })));
    const result = await runExpertTeamRound({ team: workflowTeam, sessionId: "failed-workflow", task: "检查", workflowId: "release-gate", runMembers });

    expect(result.run.status).toBe("failed");
    expect(runMembers).toHaveBeenCalledTimes(1);
    expect(projectTeamTasks(result.run.events).map((entry) => entry.status)).toEqual(["blocked", "blocked"]);
  });

  it("executes independent phases concurrently and passes only declared ancestors downstream", async () => {
    const workflowTeam: ExpertTeam = {
      ...team,
      workflows: [{
        id: "parallel-review",
        name: "并行评审",
        description: "代码与产品并行评审，安全复核只依赖代码结果",
        triggers: ["版本评审"],
        phases: [
          { id: "code-check", name: "代码检查", description: "查实现风险", dependsOn: [], assignments: [{ memberId: "code", instruction: "检查实现" }] },
          { id: "product-check", name: "产品检查", description: "查需求覆盖", dependsOn: [], assignments: [{ memberId: "security", instruction: "检查需求覆盖" }] },
          { id: "security-review", name: "安全复核", description: "按代码结论复核", dependsOn: ["code-check"], assignments: [{ memberId: "security", instruction: "基于代码检查复核安全" }] },
        ],
      }],
    };
    expertTeamRegistry.save(workflowTeam);
    let active = 0;
    let maxActive = 0;
    let releaseFirstLayer!: () => void;
    const firstLayerBarrier = new Promise<void>((resolve) => { releaseFirstLayer = resolve; });
    let firstLayerArrivals = 0;
    let downstreamTask = "";
    const result = await runExpertTeamRound({
      team: workflowTeam,
      sessionId: "parallel-workflow",
      task: "评估版本",
      workflowId: "parallel-review",
      runMembers: async (tasks) => {
        const entry = tasks[0];
        if (entry.phaseId === "security-review") downstreamTask = entry.task;
        active += 1;
        maxActive = Math.max(maxActive, active);
        if (entry.phaseId !== "security-review") {
          firstLayerArrivals += 1;
          if (firstLayerArrivals === 2) releaseFirstLayer();
          await firstLayerBarrier;
        }
        active -= 1;
        return [{ memberId: entry.memberId, memberName: entry.memberId, expertId: `${entry.memberId}-expert`, outputText: `${entry.phaseId}-report` }];
      },
    });

    expect(maxActive).toBe(2);
    expect(downstreamTask).toContain("code-check-report");
    expect(downstreamTask).not.toContain("product-check-report");
    expect(result.run.status).toBe("completed");
  });

  it("marks member failures and missing reports as blocked instead of completed", async () => {
    const result = await runExpertTeamRound({
      team,
      sessionId: "chat-partial",
      task: "检查发布",
      runMembers: async () => [
        { memberId: "code", memberName: "代码评审", expertId: "code-review", outputText: "模型不可用", status: "failed" },
      ],
    });

    expect(result.run.status).toBe("failed");
    expect(projectTeamTasks(result.run.events).map((task) => task.status)).toEqual(["blocked", "blocked"]);
  });

  it("persists failed and interrupted run states", async () => {
    const failedResult = await runExpertTeamRound({
      team,
      sessionId: "chat-2",
      task: "failed task",
      runMembers: async () => { throw new Error("upstream unavailable"); },
    });
    expect(failedResult.run.status).toBe("failed");
    expect(projectTeamTasks(failedResult.run.events).map((task) => task.status)).toEqual(["blocked", "blocked"]);
    const runsAfterFailure = expertTeamRegistry.listRuns(team.id);
    expect(runsAfterFailure[runsAfterFailure.length - 1]?.status).toBe("failed");

    const controller = new AbortController();
    controller.abort();
    await expect(runExpertTeamRound({
      team,
      sessionId: "chat-3",
      task: "cancelled task",
      signal: controller.signal,
      runMembers: async () => [],
    })).rejects.toThrow();
    const runsAfterInterrupt = expertTeamRegistry.listRuns(team.id);
    expect(runsAfterInterrupt[runsAfterInterrupt.length - 1]?.status).toBe("interrupted");
  });

  it("stops before the next phase after a stop request", async () => {
    const workflowTeam: ExpertTeam = {
      ...team,
      workflows: [{
        id: "stoppable-flow",
        name: "可停止流程",
        description: "先审代码，再复核",
        triggers: ["停止测试"],
        phases: [
          { id: "first", name: "首阶段", description: "先完成", dependsOn: [], assignments: [{ memberId: "code", instruction: "检查代码" }] },
          { id: "second", name: "后续阶段", description: "复核", dependsOn: ["first"], assignments: [{ memberId: "security", instruction: "复核风险" }] },
        ],
      }],
    };
    expertTeamRegistry.save(workflowTeam);
    const runMembers = vi.fn(async (tasks: Array<{ memberId: string }>) => {
      if (tasks[0]?.memberId === "code") expertTeamRegistry.requestStopRun(expertTeamRegistry.listRuns(workflowTeam.id)[0].id);
      return tasks.map((entry) => ({ memberId: entry.memberId, memberName: entry.memberId, expertId: `${entry.memberId}-expert`, outputText: "report" }));
    });
    const result = await runExpertTeamRound({
      team: workflowTeam,
      sessionId: "chat-stop",
      task: "测试停止",
      workflowId: "stoppable-flow",
      runMembers,
    }).catch((error) => ({ error }));

    expect(runMembers).toHaveBeenCalledTimes(1);
    const stopRuns = expertTeamRegistry.listRuns(workflowTeam.id);
    expect(stopRuns[stopRuns.length - 1]?.status).toBe("interrupted");
    expect("error" in result ? result.error : undefined).toBeInstanceOf(DOMException);
  });
});
