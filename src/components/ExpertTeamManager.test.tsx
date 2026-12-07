import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const storage = vi.hoisted(() => new Map<string, string>());

vi.mock("../app/sqliteStorage", () => ({
  readSqliteBackedValue: (key: string) => storage.get(key) ?? null,
  readSqliteBackedJson: <T,>(key: string, fallback: T): T => {
    const raw = storage.get(key);
    if (!raw) return fallback;
    try { return JSON.parse(raw) as T; } catch { return fallback; }
  },
  saveSqliteBackedValue: (key: string, value: string) => { storage.set(key, value); },
}));

import ExpertTeamManager from "./ExpertTeamManager";
import { expertTeamRegistry } from "../plugins/expertTeams";
import { pluginRegistry } from "../plugins/registry";
import type { PluginManifest } from "../plugins/types";

const expert: PluginManifest = {
  id: "review-expert",
  name: "复核专家",
  description: "擅长复核风险",
  version: "1.0.0",
  kind: "expert",
  templatePrompt: "你是复核专家。",
  defaultSkillIds: [],
};

const writerExpert: PluginManifest = {
  ...expert,
  id: "writer-expert",
  name: "写作专家",
  description: "擅长补充说明",
  templatePrompt: "你是写作专家。",
};

function makeTeam() {
  return {
    id: "team-task-ui",
    name: "任务板团队",
    description: "验证手动任务板",
    createdAt: 1,
    updatedAt: 1,
    members: [
      { id: "reviewer", expertId: expert.id, name: "复核成员", role: "检查风险" },
      { id: "writer", expertId: writerExpert.id, name: "写作成员", role: "补充说明" },
    ],
  };
}

describe("ExpertTeamManager task board", () => {
  beforeEach(() => {
    storage.clear();
    pluginRegistry.uninstall(expert.id);
    pluginRegistry.uninstall(writerExpert.id);
    expertTeamRegistry.save(makeTeam() as Parameters<typeof expertTeamRegistry.save>[0]);
    pluginRegistry.install(expert, { type: "local", path: "user" });
    pluginRegistry.install(writerExpert, { type: "local", path: "user" });
  });

  it("为运行中的协作追加负责人任务", async () => {
    const team = makeTeam();
    const run = expertTeamRegistry.startRun({
      id: "team-run-ui",
      teamId: team.id,
      sessionId: "chat-task-ui",
      status: "provisioning",
      events: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    expertTeamRegistry.setRunStatus(run.id, "running");
    render(<ExpertTeamManager initialTeam={team} onClose={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "追加任务" }));
    fireEvent.change(screen.getByLabelText("动态任务标题"), { target: { value: "补充风险复核" } });
    fireEvent.change(screen.getByLabelText("动态任务说明"), { target: { value: "核对新增依赖和权限变更。" } });
    fireEvent.change(screen.getByLabelText("动态任务负责人"), { target: { value: "reviewer" } });
    fireEvent.click(screen.getByRole("button", { name: "追加" }));

    const savedRun = expertTeamRegistry.listRuns(team.id).find((entry) => entry.id === run.id);
    expect(savedRun?.events.some((event) => event.type === "task_created" && event.task.title === "补充风险复核")).toBe(true);
    expect(await screen.findByText(/已追加团队任务/)).toBeTruthy();
  });

  it("创建失败时显示 registry 校验原因", () => {
    const team = makeTeam();
    const run = expertTeamRegistry.startRun({
      id: "team-run-full",
      teamId: team.id,
      sessionId: "chat-task-ui",
      status: "provisioning",
      events: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    expertTeamRegistry.setRunStatus(run.id, "running");
    for (let index = 0; index < 20; index += 1) {
      expertTeamRegistry.createTask(run.id, {
        title: `任务 ${index}`,
        description: "填满任务上限。",
        ownerMemberId: "reviewer",
      });
    }
    render(<ExpertTeamManager initialTeam={team} onClose={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "追加任务" }));
    fireEvent.change(screen.getByLabelText("动态任务标题"), { target: { value: "超限任务" } });
    fireEvent.change(screen.getByLabelText("动态任务说明"), { target: { value: "不应创建成功。" } });
    fireEvent.click(screen.getByRole("button", { name: "追加" }));

    expect(screen.getByRole("alert").textContent).toContain("团队任务已达上限");
  });

  it("把进行中的任务重派给其他成员", async () => {
    const team = makeTeam();
    const run = expertTeamRegistry.startRun({
      id: "team-run-reassign",
      teamId: team.id,
      sessionId: "chat-task-ui",
      status: "provisioning",
      events: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    expertTeamRegistry.setRunStatus(run.id, "running");
    const task = expertTeamRegistry.createTask(run.id, {
      title: "补充安全复核",
      description: "核对新增依赖和权限变更。",
      ownerMemberId: "reviewer",
    });
    expertTeamRegistry.updateTaskStatus(run.id, task.id, {
      status: "in_progress",
      claimedBy: "reviewer",
    });
    render(<ExpertTeamManager initialTeam={team} onClose={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "重派" }));
    fireEvent.change(screen.getByLabelText("重派负责人"), { target: { value: "writer" } });
    fireEvent.change(screen.getByLabelText("重派原因"), { target: { value: "复核上下文不足" } });
    fireEvent.click(screen.getByRole("button", { name: "重派" }));

    const current = expertTeamRegistry.listRuns(team.id).find((entry) => entry.id === run.id);
    const taskUpdates = current?.events.filter((event) => event.type === "task_updated") ?? [];
    const projected = taskUpdates[taskUpdates.length - 1];
    expect(projected && projected.type === "task_updated" ? projected.task.ownerMemberId : null).toBe("writer");
    expect(await screen.findByText(/任务已重派给 writer/)).toBeTruthy();
  });

  it("已完成任务不提供重派入口", () => {
    const team = makeTeam();
    const run = expertTeamRegistry.startRun({
      id: "team-run-completed",
      teamId: team.id,
      sessionId: "chat-task-ui",
      status: "provisioning",
      events: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    expertTeamRegistry.setRunStatus(run.id, "running");
    const task = expertTeamRegistry.createTask(run.id, {
      title: "补充安全复核",
      description: "核对新增依赖和权限变更。",
      ownerMemberId: "reviewer",
    });
    expertTeamRegistry.updateTaskStatus(run.id, task.id, {
      status: "completed",
      claimedBy: "reviewer",
      report: "复核完成。",
    });
    render(<ExpertTeamManager initialTeam={team} onClose={vi.fn()} />);

    expect(screen.queryByRole("button", { name: "重派" })).toBeNull();
  });

  it("已结束运行不提供追加入口", () => {
    const team = makeTeam();
    const run = expertTeamRegistry.startRun({
      id: "team-run-done",
      teamId: team.id,
      sessionId: "chat-task-ui",
      status: "provisioning",
      events: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    expertTeamRegistry.setRunStatus(run.id, "running");
    expertTeamRegistry.finishRun(run.id, "completed");
    render(<ExpertTeamManager initialTeam={team} onClose={vi.fn()} />);

    expect(screen.queryByRole("button", { name: "追加任务" })).toBeNull();
  });
});
