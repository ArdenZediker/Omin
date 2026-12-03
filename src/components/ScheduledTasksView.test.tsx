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
