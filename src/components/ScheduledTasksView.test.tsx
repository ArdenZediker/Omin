import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import ScheduledTasksView from "./ScheduledTasksView";

function renderScheduledTasks() {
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
    />,
  );
}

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
