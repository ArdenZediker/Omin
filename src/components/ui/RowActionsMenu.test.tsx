import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import RowActionsMenu from "./RowActionsMenu";

describe("RowActionsMenu", () => {
  it("keeps row selection separate and closes after selecting an action", () => {
    const onSelectRow = vi.fn();
    const onRename = vi.fn();
    render(<div onClick={onSelectRow}>
      <RowActionsMenu label="更多操作" groups={[[{ id: "rename", label: "重命名", icon: null, onSelect: onRename }]]} />
    </div>);
    const trigger = screen.getByRole("button", { name: "更多操作" });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
    expect(onRename).toHaveBeenCalledOnce();
    expect(onSelectRow).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it("supports arrow navigation, skips disabled items and restores focus with Escape", () => {
    render(<RowActionsMenu label="更多操作" groups={[
      [{ id: "run", label: "立即运行", icon: null, onSelect: vi.fn(), disabled: true }],
      [{ id: "edit", label: "编辑", icon: null, onSelect: vi.fn() }, { id: "delete", label: "删除", icon: null, onSelect: vi.fn() }],
    ]} />);
    const trigger = screen.getByRole("button", { name: "更多操作" });
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(screen.getByRole("menuitem", { name: "编辑" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(screen.getByRole("menuitem", { name: "删除" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(screen.getByRole("menuitem", { name: "编辑" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it("dismisses on an outside pointer or the containing list scrolling", () => {
    render(<RowActionsMenu label="更多操作" groups={[[{ id: "edit", label: "编辑", icon: null, onSelect: vi.fn() }]]} />);
    const trigger = screen.getByRole("button", { name: "更多操作" });
    fireEvent.click(trigger);
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    fireEvent.click(trigger);
    fireEvent.scroll(document);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });
});
