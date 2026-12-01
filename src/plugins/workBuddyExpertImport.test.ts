import { describe, expect, it } from "vitest";
import { analyzeWorkBuddyExpertPackage, type WorkBuddyPackage } from "./workBuddyExpertImport";

const fixture = (manifest: Record<string, unknown>, agents: Record<string, string> = {}): WorkBuddyPackage => ({
  packageId: "workbuddy-fixture",
  packagePath: "C:/temp/test.tar.gz",
  sha256: "f".repeat(64),
  compressedSize: 100,
  expandedSize: 200,
  files: [
    { path: ".codebuddy-plugin/plugin.json", size: 100, text: JSON.stringify(manifest) },
    ...Object.entries(agents).map(([id, text]) => ({ path: `agents/${id}.md`, size: text.length, text })),
  ],
});

describe("WorkBuddy expert package conversion", () => {
  it("converts an agent prompt and keeps unsupported skills unmapped", () => {
    const preview = analyzeWorkBuddyExpertPackage(fixture({
      name: "writer",
      displayName: { zh: "内容顾问" },
      agents: ["./agents/writer.md"],
      skills: ["./skills/nonexistent-workbuddy-skill"],
    }, { writer: "---\nname: writer\n---\n先确认读者和目标，再拟定内容结构。" }));
    expect(preview.source).toBe("agent");
    expect(preview.experts[0].name).toBe("内容顾问");
    expect(preview.experts[0].expertProfile?.methodology).toContain("确认读者");
    expect(preview.dependencies[0]).toMatchObject({ kind: "skill", state: "missing", selected: false });
  });

  it("creates separate member experts and validates a team workflow", () => {
    const ids = ["lead", "architect", "engineer", "qa"];
    const preview = analyzeWorkBuddyExpertPackage(fixture({
      name: "software-company",
      expertType: "team",
      agentName: "lead",
      teamInfo: { leadAgent: "lead", memberAgents: ids.slice(1) },
      agents: ids.map((id) => `./agents/${id}.md`),
      members: ids.slice(1).map((id) => ({ id, name: id, profession: { zh: `${id}专家` } })),
    }, Object.fromEntries(ids.map((id) => [id, `---\nname: ${id}\n---\n${id}职责。`]))));
    expect(preview.source).toBe("team");
    expect(preview.experts).toHaveLength(4);
    expect(preview.team?.members).toHaveLength(3);
    expect(preview.team?.workflows?.[0].phases[0].assignments).toHaveLength(3);
  });

  it("rejects a missing role file", () => {
    expect(() => analyzeWorkBuddyExpertPackage(fixture({ name: "bad", agents: ["./agents/missing.md"] })))
      .toThrow("专家包缺少角色提示词");
  });
});
