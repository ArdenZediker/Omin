import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import { modelRegistry } from "../adapters/registry";
import type { ModelConfig } from "../adapters/types";
import type { ScheduledTaskRecord } from "../chat/types";
import ScheduledTasksView from "./ScheduledTasksView";

function renderScheduledTasks(props: Partial<ComponentProps<typeof ScheduledTasksView>> = {}) {
  return render(
    <ScheduledTasksView
      tasks={[]}
      deliveries={{}}
      runningTaskIds={[]}
      history={[]}
      issues={{}}
      onRetry={vi.fn()}
      onRunNow={vi.fn()}
      onDeleteTaskRecords={vi.fn()}
      onTasksChange={vi.fn()}
      onBackToChat={vi.fn()}
      onOpenKnowledge={vi.fn()}
      onOpenMarketplace={vi.fn()}
      onSettingsOpen={vi.fn()}
      {...props}
    />,
  );
}

describe("ScheduledTasksView model binding", () => {
  const task: ScheduledTaskRecord = {
    id: "model-task", title: "模型任务", prompt: "汇总日报", cron: "0 9 * * *",
    target: "session", modelId: "task-model", projectId: "task-project", enabled: true, createdAt: 1, updatedAt: 1,
  };

  function mockModels() {
    const models: ModelConfig[] = [["global-model", "主聊天模型"], ["task-model", "任务模型"]].map(([id, name]) => ({
      id, name, provider: "openai", maxTokens: 65536, supportsVision: false, supportsStreaming: true,
    }));
    vi.spyOn(modelRegistry, "getAvailableModels").mockReturnValue(models);
    vi.spyOn(modelRegistry, "getModelConfig").mockImplementation((id) => models.find((model) => model.id === id));
  }

  afterEach(() => vi.restoreAllMocks());

  it("saves the editor selection and leaves the next draft's default unchanged", () => {
    mockModels();
    const onTasksChange = vi.fn<(update: (tasks: ScheduledTaskRecord[]) => ScheduledTaskRecord[]) => void>();
    renderScheduledTasks({ currentModel: "global-model", currentProjectId: "task-project", onTasksChange });
    fireEvent.click(screen.getByRole("button", { name: "新建任务" }));
    fireEvent.change(screen.getByPlaceholderText("输入任务名称"), { target: { value: "汇总" } });
    fireEvent.change(screen.getByPlaceholderText("添加提示词"), { target: { value: "汇总日报" } });
    expect(document.querySelector(".model-selector__trigger")?.textContent).toContain("主聊天模型");
    fireEvent.click(document.querySelector(".model-selector__trigger")!);
    fireEvent.click(Array.from(document.querySelectorAll(".model-selector__option")).find((option) => option.textContent?.includes("任务模型"))!);
    fireEvent.click(screen.getByRole("button", { name: "确定" }));
    expect(onTasksChange).toHaveBeenCalledTimes(1);
    expect(onTasksChange.mock.calls[0][0]([])[0]).toMatchObject({ title: "汇总", modelId: "task-model", projectId: "task-project" });

    fireEvent.click(screen.getByRole("button", { name: "新建任务" }));
    expect(document.querySelector(".model-selector__trigger")?.textContent).toContain("主聊天模型");
  });

  it("opens a saved task with its own model instead of the current chat model", () => {
    mockModels();
    const onTasksChange = vi.fn<(update: (tasks: ScheduledTaskRecord[]) => ScheduledTaskRecord[]) => void>();
    renderScheduledTasks({ tasks: [task], currentModel: "global-model", onTasksChange });
    fireEvent.click(screen.getByRole("button", { name: "更多操作：模型任务" }));
    fireEvent.click(screen.getByRole("button", { name: "编辑" }));
    expect(document.querySelector(".model-selector__trigger")?.textContent).toContain("任务模型");
    fireEvent.click(screen.getByRole("button", { name: "确定" }));
    expect(onTasksChange.mock.calls[0][0]([task])[0]).toMatchObject({ id: task.id, modelId: "task-model", projectId: "task-project" });
  });
});

describe("ScheduledTasksView project binding", () => {
  const projects = [
    { id: "project-a", title: "研究项目" },
    { id: "project-b", title: "默认项目" },
  ];
  const savedTask: ScheduledTaskRecord = {
    id: "project-task", title: "项目任务", prompt: "汇总日报", cron: "0 9 * * *",
    target: "session", projectId: "project-a", enabled: true, createdAt: 1, updatedAt: 1,
  };
  const fixedSessionTask: ScheduledTaskRecord = {
    ...savedTask,
    id: "fixed-task", sessionId: "session-fixed", projectId: "project-b",
  };

  it("saves the selected project for a new task", () => {
    const onTasksChange = vi.fn<(update: (tasks: ScheduledTaskRecord[]) => ScheduledTaskRecord[]) => void>();
    renderScheduledTasks({ projects, currentModel: "global-model", currentProjectId: "project-a", onTasksChange });
    fireEvent.click(screen.getByRole("button", { name: "新建任务" }));
    fireEvent.click(screen.getByRole("button", { name: "任务项目" }));
    fireEvent.click(screen.getByRole("option", { name: /研究项目/ }));
    fireEvent.change(screen.getByPlaceholderText("输入任务名称"), { target: { value: "项目任务" } });
    fireEvent.change(screen.getByPlaceholderText("添加提示词"), { target: { value: "汇总日报" } });
    fireEvent.click(screen.getByRole("button", { name: "确定" }));

    expect(onTasksChange.mock.calls[0][0]([])[0]).toMatchObject({ title: "项目任务", projectId: "project-a" });
  });

  it("allows editing the project for a task without a fixed run session", () => {
    const onTasksChange = vi.fn<(update: (tasks: ScheduledTaskRecord[]) => ScheduledTaskRecord[]) => void>();
    renderScheduledTasks({ tasks: [savedTask], projects, onTasksChange });
    fireEvent.click(screen.getByRole("button", { name: "更多操作：项目任务" }));
    fireEvent.click(screen.getByRole("button", { name: "编辑" }));

    const trigger = screen.getByRole("button", { name: "任务项目" });
    expect(trigger).toBeEnabled();
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("option", { name: /默认项目/ }));
    fireEvent.click(screen.getByRole("button", { name: "确定" }));

    expect(onTasksChange.mock.calls[0][0]([savedTask])[0]).toMatchObject({ id: savedTask.id, projectId: "project-b" });
  });

  it("locks the project for a task bound to a run session", () => {
    renderScheduledTasks({
      tasks: [fixedSessionTask],
      projects,
      getSessionProjectId: (sessionId) => sessionId === "session-fixed" ? "project-b" : null,
    });
    fireEvent.click(screen.getByRole("button", { name: "更多操作：项目任务" }));
    fireEvent.click(screen.getByRole("button", { name: "编辑" }));

    expect(screen.getByRole("button", { name: "任务项目" })).toBeDisabled();
  });
});

describe("ScheduledTasksView yearly plan menu", () => {
  it("shows a complete 1-31 day column beside months", () => {
    renderScheduledTasks();

    fireEvent.click(screen.getByRole("button", { name: "新建任务" }));
    fireEvent.click(screen.getByRole("button", { name: "重复：" }));
    fireEvent.click(screen.getByRole("button", { name: "每年" }));

    const dayColumn = document.querySelector(".scheduled-task-plan-day-column:nth-child(2)");
    const dayCells = Array.from(dayColumn?.querySelectorAll("button") ?? []).map((cell) => cell.textContent);

    expect(dayCells).toHaveLength(31);
    expect(dayCells[0]).toBe("1 日");
    expect(dayCells[30]).toBe("31 日");
  });
});
describe("ScheduledTasksView time picker", () => {
  it("opens the custom hour and minute menu from the whole field", () => {
    renderScheduledTasks();

    fireEvent.click(screen.getByRole("button", { name: "新建任务" }));
    fireEvent.pointerDown(screen.getByText("时间："));

    expect(document.querySelectorAll(".scheduled-task-time-menu__item")).toHaveLength(84);
  });
});

describe("ScheduledTasksView resource picker", () => {
  it("opens resource selection with skills, knowledge, experts, and connectors", () => {
    renderScheduledTasks();

    fireEvent.click(screen.getByRole("button", { name: "新建任务" }));
    fireEvent.click(screen.getByRole("button", { name: "选择资源" }));

    expect(screen.getByRole("dialog", { name: "选择任务资源" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "技能" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "知识库" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "专家" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "连接器" })).toBeInTheDocument();
  });
});

describe("ScheduledTasksView recovery audit", () => {
  it("explains the credential and attempt behind a recovered run", () => {
    render(
      <ScheduledTasksView
        tasks={[{
          id: "task-1", title: "恢复任务", prompt: "执行", cron: "0 9 * * *",
          target: "session" as const, enabled: true, createdAt: 1, updatedAt: 1,
        }]}
        deliveries={{}}
        runningTaskIds={[]}
        history={[{
          version: 1 as const,
          id: "claim-1",
          taskId: "task-1",
          scheduledAt: 1,
          occurredAt: 1,
          status: "delivered" as const,
          source: "scheduled" as const,
          summary: "恢复后的回答",
          recovery: {
            attempt: 2,
            acceptanceSeq: 12,
            provider: "openai",
            model: "gpt-test",
            toolSchemaFingerprint: "tools",
            systemContextFingerprint: "context",
            authorization: "current-executor-policy" as const,
          },
        }]}
        issues={{}}
        onRetry={vi.fn()}
        onRunNow={vi.fn()}
        onDeleteTaskRecords={vi.fn(async () => undefined)}
        onTasksChange={vi.fn()}
        onBackToChat={vi.fn()}
        onOpenKnowledge={vi.fn()}
        onOpenMarketplace={vi.fn()}
        onSettingsOpen={vi.fn()}
      />,
    );

    const [historyNav] = screen.getAllByRole("button", { name: "运行历史" });
    fireEvent.click(historyNav);

    expect(screen.getByText(/执行凭据 openai · gpt-test，第 2 次恢复/)).toBeInTheDocument();
    expect(screen.queryByText(/从已持久化的排队输入恢复；恢复前未派发外部工具操作。$/)).not.toBeInTheDocument();
  });
});
