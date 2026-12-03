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
  it("keeps the selected day attached to every month row while scrolling", () => {
    renderScheduledTasks();

    fireEvent.click(screen.getByRole("button", { name: "新建任务" }));
    fireEvent.click(screen.getByRole("button", { name: "重复：" }));
    fireEvent.click(screen.getByRole("button", { name: "每年" }));

    const dayCells = Array.from(document.querySelectorAll(".scheduled-task-plan-menu__day"))
      .map((cell) => cell.textContent);

    expect(dayCells).toHaveLength(12);
    expect(new Set(dayCells).size).toBe(1);
  });
});
