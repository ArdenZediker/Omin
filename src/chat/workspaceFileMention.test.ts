import { describe, expect, it } from "vitest";
import {
  applyFileMention,
  buildWorkspaceFileMentions,
  getFileMentionTrigger,
} from "./workspaceFileMention";

describe("workspace file mentions", () => {
  it("extracts trigger when the query looks like a path", () => {
    const trigger = getFileMentionTrigger("请看 @src/ma", 10);
    expect(trigger).toEqual({ start: 3, end: 10, query: "src/ma" });
    expect(getFileMentionTrigger("请看 @知识库", 8)).toBeNull();
  });

  it("completes relative paths and keeps absolute paths", () => {
    const first = buildWorkspaceFileMentions("分析 @src/a.ts", "D:/repo");
    expect(first.context).toContain("D:/repo/src/a.ts");
    expect(first.mentions).toHaveLength(1);
    const second = buildWorkspaceFileMentions("分析 @C:/tmp/b.ts", "D:/repo");
    expect(second.context).toContain("C:/tmp/b.ts");
  });

  it("applies replacement and inserts a path token", () => {
    const applied = applyFileMention("看 @src/m", { start: 2, end: 8 }, "D:/repo/src/main.ts");
    expect(applied.text).toBe("看 D:/repo/src/main.ts");
    expect(applied.caretIndex).toBe(applied.text.length);
  });
});
