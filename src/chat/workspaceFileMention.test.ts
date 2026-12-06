import { describe, expect, it } from "vitest";
import {
  applyFileMention,
  buildWorkspaceFileMentions,
  getFileMentionTrigger,
  getWorkspaceFileSearch,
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
    expect(applied.text).toBe('看 @"D:/repo/src/main.ts" ');
    expect(applied.caretIndex).toBe(applied.text.length);
  });

  it("keeps whitespace paths quoted and extracts them without trailing prose", () => {
    const input = '请看 @"src/my notes/plan draft.md"，并总结 @知识库';
    const caret = '请看 @"src/my notes/plan draft.md'.length;
    expect(getFileMentionTrigger(input, caret)).toEqual({
      start: 3,
      end: caret + 1,
      query: "src/my notes/plan draft.md",
    });
    const result = buildWorkspaceFileMentions(input, "D:/repo");
    expect(result.mentions.map(({ path }) => path)).toEqual(["D:/repo/src/my notes/plan draft.md"]);
    expect(result.context).not.toContain("并总结");
  });

  it("completes quoted nested paths with spaces without removing surrounding text", () => {
    const prefix = '请看 @"src/my notes/pl';
    const original = `${prefix}an.md"，并总结 @专家`;
    const trigger = getFileMentionTrigger(original, prefix.length)!;
    expect(trigger.query).toBe("src/my notes/pl");
    const updated = applyFileMention(original, trigger, "src/my notes/plan draft.md").text;
    expect(updated).toBe('请看 @"src/my notes/plan draft.md"，并总结 @专家');
    const result = buildWorkspaceFileMentions(updated, "D:/repo");
    expect(result.mentions.map(({ path }) => path)).toEqual(["D:/repo/src/my notes/plan draft.md"]);
    expect(result.context).toContain('"D:/repo/src/my notes/plan draft.md"');
    expect(result.context).not.toContain("并总结");
  });

  it("scopes autocomplete to the relative directory prefix", () => {
    expect(getWorkspaceFileSearch('src\\my notes\\pl')).toMatchObject({ glob: "src/my notes/pl*" });
    expect(getWorkspaceFileSearch("src/")).toMatchObject({ glob: "src/*" });
    expect(getWorkspaceFileSearch("../outside")).toBeNull();
    expect(getWorkspaceFileSearch("C:/outside")).toBeNull();
    expect(buildWorkspaceFileMentions("@专家 @知识库", "D:/repo").mentions).toEqual([]);
  });
});
