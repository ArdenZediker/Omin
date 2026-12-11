import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Message } from "../adapters/types";
import type { WorkspaceChangesSummary } from "../chat/fileDiff";
import ChatMessage from "./ChatMessage";

function summary(files: WorkspaceChangesSummary["files"] = []): WorkspaceChangesSummary {
  return { workspacePath: "D:/workspace", files, total: files.length, added: 1, deleted: 1, uncoveredPaths: [], truncated: false };
}

function tool(path: string, isError = false): NonNullable<Message["toolCallResults"]>[number] {
  return { id: `write-${path}`, name: "write_file", arguments: JSON.stringify({ path }), result: "saved", round: 1, path, isError };
}

describe("ChatMessage workspace changes", () => {
  it("shows shell changes and merges repeated file tools into one net change", () => {
    const onOpen = vi.fn();
    render(<ChatMessage index={0} onOpenChangesPanel={onOpen} message={{
      role: "project", content: "done",
      toolCallResults: [tool("D:\\workspace\\a.txt"), tool("d:/workspace/a.txt")],
      workspaceChanges: summary([
        { path: "a.txt", absolutePath: "D:/workspace/a.txt", status: "modified", additions: 1, deletions: 1, diffContent: "@@ -1 +1 @@\n-before\n+after\n" },
        { path: "shell.txt", absolutePath: "D:/workspace/shell.txt", status: "added", additions: 1, deletions: 0 },
      ]),
    }} />);
    fireEvent.click(screen.getByRole("button", { name: "查看所有变更 (2)" }));
    expect(onOpen.mock.calls[0][0]).toHaveLength(2);
    expect(onOpen.mock.calls[0][0][0]).toMatchObject({ path: "D:/workspace/a.txt", additions: 1, deletions: 1 });
  });

  it("hides intermediate tool edits when the file was restored before completion", () => {
    render(<ChatMessage index={0} message={{
      role: "project", content: "restored", toolCallResults: [tool("D:/workspace/a.txt")], workspaceChanges: summary(),
    }} />);
    expect(screen.queryByText(/查看所有变更/)).toBeNull();
  });

  it("keeps successful uncovered file tools and excludes failed tools", () => {
    const onOpen = vi.fn();
    render(<ChatMessage index={0} onOpenChangesPanel={onOpen} message={{
      role: "project", content: "done",
      toolCallResults: [tool("D:/outside/report.md"), tool("D:/outside/failed.md", true)],
      workspaceChanges: { ...summary(), uncoveredPaths: ["D:/outside/report.md", "D:/outside/failed.md"] },
    }} />);
    fireEvent.click(screen.getByRole("button", { name: "查看所有变更 (1)" }));
    expect(onOpen.mock.calls[0][0]).toHaveLength(1);
    expect(onOpen.mock.calls[0][0][0].path).toBe("D:/outside/report.md");
  });
});
