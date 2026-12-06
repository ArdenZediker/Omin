import { describe, expect, it } from "vitest";
import { resolveScheduledTaskResources } from "./scheduledTaskResources";

const defaults = { sessionExpertId: "previous-expert", project: { knowledgeCollectionId: "project-library" } };

describe("resolveScheduledTaskResources", () => {
  it("keeps existing knowledge inheritance and does not widen empty connector or skill scopes", () => {
    expect(resolveScheduledTaskResources({}, defaults)).toEqual({
      expertId: "previous-expert", knowledgeCollectionId: "project-library", skillIds: undefined, connectorIds: undefined,
    });
    expect(resolveScheduledTaskResources({ expertId: null, knowledgeCollectionId: null, skillIds: [], connectorIds: [] }, defaults))
      .toEqual({ expertId: "previous-expert", knowledgeCollectionId: "project-library", skillIds: [], connectorIds: [] });
    expect(resolveScheduledTaskResources({}, { ...defaults, scheduled: true }).skillIds).toEqual([]);
  });

  it("keeps the selected knowledge library and combines task and expert skills without duplicates", () => {
    expect(resolveScheduledTaskResources({
      expertId: "task-expert", knowledgeCollectionId: "task-library", skillIds: ["task-skill", "shared"], connectorIds: ["task-connector"],
    }, { ...defaults, expertSkillIds: ["shared", "expert-skill"] })).toEqual({
      expertId: "task-expert", knowledgeCollectionId: "task-library",
      skillIds: ["task-skill", "shared", "expert-skill"], connectorIds: ["task-connector"],
    });
  });
});
