import { fireEvent, render, screen } from "@testing-library/react";
import { FileCode2 } from "lucide-react";
import { describe, expect, it } from "vitest";
import type { ChangeEntry } from "../chat/toolActionMap";
import ChangesPanel from "./ChangesPanel";

function entry(overrides: Partial<ChangeEntry>): ChangeEntry {
  return { name: "workspace_snapshot", verb: "变更", title: "file.txt", Icon: FileCode2, path: "D:/file.txt", badge: "修改", argsSummary: "", resultPreview: "", ...overrides };
}

describe("ChangesPanel", () => {
  it("keeps lines that start with diff header characters inside a hunk", () => {
    render(<ChangesPanel changes={[entry({ additions: 1, deletions: 1, workspaceStatus: "modified", diff: {
      filename: "file.txt", insertions: 1, deletions: 1,
      diffContent: "diff --git a/file.txt b/file.txt\n--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n---old content\n+++new content\n",
    } })]} />);
    fireEvent.click(screen.getByRole("button", { name: /file.txt/ }));
    expect(screen.getByText("--old content")).toBeInTheDocument();
    expect(screen.getByText("++new content")).toBeInTheDocument();
  });

  it("explains binary files without displaying negative line counts", () => {
    render(<ChangesPanel changes={[entry({ path: "D:/image.png", additions: -1, deletions: -1, unavailableReason: "binary", resultPreview: "二进制文件，无法显示行级 diff" })]} />);
    fireEvent.click(screen.getByRole("button", { name: "image.png" }));
    expect(screen.getByText("二进制文件，无法显示行级 diff")).toBeInTheDocument();
    expect(screen.queryByText("+-1")).toBeNull();
  });
});
