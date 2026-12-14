import { invoke } from "@tauri-apps/api/core";
import type { ChatToolParam, Message } from "../adapters/types";
import type { KnowledgeContextResult } from "./knowledgeTypes";
import { buildKnowledgeContextBlock } from "./knowledgeContext";
import { buildOmniSystemPromptSections } from "./promptModules";
import { assembleSkillCatalog, buildEnabledSkillPrompts } from "./skillCatalog";
import { loadPersonaConfig } from "./storage";
import type {
  SkillUsageRecord,
  ChatStep,
  Project,
  ProjectMemoryRecord,
  SessionSummaryRecord,
} from "./types";

export interface AgentHostContextOptions {
  model: string;
  messages: Message[];
  baseSystemPrompt?: string;
  project?: Project | null;
  workspacePath?: string;
  relatedContext?: {
    memories?: ProjectMemoryRecord[];
    summaries?: SessionSummaryRecord[];
  };
  enabledToolNames?: string[];
  enabledToolDescriptions?: Record<string, string>;
  enabledSkillIds?: string[];
  enableProfileExtraction?: boolean;
  knowledgeCollectionId?: string | null;
  tools?: ChatToolParam[];
  signal?: AbortSignal;
  hostProjectInstructions?: boolean;
}

export interface AgentHostContext {
  system?: string;
  sections: import("../agent-core").AgentContextSection[];
  knowledgeContext: KnowledgeContextResult | null;
  steps: ChatStep[];
  personaExtractionEnabled?: boolean;
  skillUsage: SkillUsageRecord[];
}

type KnowledgeContextPromise = Promise<KnowledgeContextResult | null>;

function knowledgeContextKey(options: AgentHostContextOptions): string {
  const latestUser = [...options.messages].reverse().find((message) => message.role === "user");
  const explicitCollectionId = latestUser?.selectedKnowledgeCollection?.id.trim() || null;
  const hasAttachments = Boolean(latestUser?.hasAttachments || latestUser?.attachments?.length || latestUser?.images?.length);
  const collectionId = explicitCollectionId
    ?? (hasAttachments ? null : options.knowledgeCollectionId?.trim() || null);
  const query = (latestUser?.content ?? "").trim().replace(/\s+/g, " ");
  return JSON.stringify([options.model, query, collectionId]);
}

function isPureToolStep(messages: Message[]): boolean {
  let latestUserIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "user") {
      latestUserIndex = index;
      break;
    }
  }
  if (latestUserIndex < 0) return false;
  const followup = messages.slice(latestUserIndex + 1);
  return followup.length > 0
    && followup.some((message) => message.role === "tool")
    && followup.every((message) => message.role === "tool"
      || (message.role === "assistant" && Boolean(message.toolCalls?.length)));
}

/**
 * Builds the same durable context that the legacy engine sends before a turn.
 * The Host owns the ReAct loop, while Omni remains the source of project
 * instructions, persona, memory, skills, and local RAG.
 */
export async function buildAgentHostContext(
  options: AgentHostContextOptions,
): Promise<AgentHostContext> {
  options.signal?.throwIfAborted();
  return buildAgentHostContextWithKnowledge(options, buildKnowledgeContextBlock({
    model: options.model,
    messages: options.messages,
    knowledgeCollectionId: options.knowledgeCollectionId,
    signal: options.signal,
  }));
}

/**
 * Creates a context builder scoped to one Agent Host execution. Knowledge
 * retrieval is reused only across pure tool steps with the same model, latest
 * user query, and effective collection; all other context is rebuilt per call.
 */
export function createAgentHostContextBuilder(
  initialOptions: AgentHostContextOptions,
): (options?: AgentHostContextOptions) => Promise<AgentHostContext> {
  let cachedKnowledge: { key: string; result: KnowledgeContextResult | null } | undefined;

  return async (options = initialOptions) => {
    options.signal?.throwIfAborted();
    const key = knowledgeContextKey(options);
    const cached = cachedKnowledge;
    if (cached && cached.key === key && isPureToolStep(options.messages)) {
      return buildAgentHostContextWithKnowledge(options, Promise.resolve(cached.result));
    }

    const result = buildKnowledgeContextBlock({
      model: options.model,
      messages: options.messages,
      knowledgeCollectionId: options.knowledgeCollectionId,
      signal: options.signal,
    });
    const context = await buildAgentHostContextWithKnowledge(options, result);
    options.signal?.throwIfAborted();
    cachedKnowledge = { key, result: context.knowledgeContext };
    return context;
  };
}

async function buildAgentHostContextWithKnowledge(
  options: AgentHostContextOptions,
  knowledgeContextPromise: KnowledgeContextPromise,
): Promise<AgentHostContext> {
  const signal = options.signal;
  const knowledgeContext = await knowledgeContextPromise;
  signal?.throwIfAborted();

  const steps: ChatStep[] = [];
  if (
    knowledgeContext
    && (knowledgeContext.sources.length > 0 || knowledgeContext.documentInventory)
  ) {
    steps.push({
      type: "action",
      label: "检索",
      title: "Knowledge Search",
      icon: "Search",
      detail: knowledgeContext.documentInventory
        ? `「${knowledgeContext.query}」读取了「${knowledgeContext.documentInventory.collectionName}」文件目录，共 ${knowledgeContext.documentInventory.documents.length} 个文件`
        : `「${knowledgeContext.query}」命中 ${knowledgeContext.sources.length} 条知识片段`,
    });
  }

  const projectWorkspacePath = options.workspacePath?.trim() || options.project?.workspacePath;
  const projectAgentsMd = !options.hostProjectInstructions && projectWorkspacePath
    ? await invoke<string>("read_project_agents_md", {
        projectPath: projectWorkspacePath,
      }).catch(() => "")
    : "";
  signal?.throwIfAborted();
  const persona = await loadPersonaConfig();
  signal?.throwIfAborted();
  const skillCatalog = assembleSkillCatalog({
    project: options.project,
    expertSkillIds: options.enabledSkillIds,
  });
  const promptSections = buildOmniSystemPromptSections({
    project: options.project,
    baseSystemPrompt: options.baseSystemPrompt,
    messages: options.messages,
    relatedContext: options.relatedContext,
    knowledgeContext,
    enabledToolNames: options.enabledToolNames,
    enabledToolDescriptions: options.enabledToolDescriptions,
    includeMemoryExtraction: Boolean(options.project && options.project.memoryScope !== "off"),
    includeProfileExtraction: options.enableProfileExtraction ?? true,
    includeSummaryExtraction: true,
    includeToolProtocol: false,
    persona,
    projectAgentsMd,
    // The Host now exposes the full Omni tool catalog, including use_skill.
    // Keep only the progressive-disclosure catalog prompt instead of inlining
    // every skill body before the model has selected one.
    enabledSkillPrompts: buildEnabledSkillPrompts(skillCatalog, true),
  });
  const sections = [
    ...promptSections,
    ...(knowledgeContext?.block?.trim() ? [{ id: "knowledgeContext", text: knowledgeContext.block }] : []),
  ];
  const system = sections.map((section) => section.text).join("\n\n---\n\n");
  const personaExtractionEnabled = options.enableProfileExtraction ?? true;

  return {
    ...(system ? { system } : {}),
    sections,
    knowledgeContext,
    steps,
    personaExtractionEnabled,
    skillUsage: skillCatalog.catalogEvidence,
  };
}
