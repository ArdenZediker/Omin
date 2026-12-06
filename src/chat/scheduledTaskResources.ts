import type { Project, ScheduledTaskRecord } from "./types";

/** Local validation rejected the task before any model or tool dispatch. */
export class ScheduledTaskSetupError extends Error {}

/** Missing legacy choices inherit defaults; empty skill/connector lists stay explicit. */
export function resolveScheduledTaskResources(
  selection: Pick<ScheduledTaskRecord, "expertId" | "knowledgeCollectionId" | "skillIds" | "connectorIds">,
  defaults: {
    sessionExpertId?: string | null;
    project?: Pick<Project, "knowledgeCollectionId"> | null;
    expertSkillIds?: readonly string[];
    scheduled?: boolean;
  },
) {
  return {
    expertId: selection.expertId?.trim() || defaults.sessionExpertId || null,
    knowledgeCollectionId: selection.knowledgeCollectionId?.trim() || defaults.project?.knowledgeCollectionId || null,
    skillIds: !defaults.scheduled && selection.skillIds === undefined && defaults.expertSkillIds === undefined
      ? undefined
      : [...new Set([...(selection.skillIds ?? []), ...(defaults.expertSkillIds ?? [])])],
    connectorIds: selection.connectorIds,
  };
}
