import type { AgentContextSection, AgentMessage, AgentModelConfig, AgentToolSchema } from "./types";

export interface AgentPromptProviderContext {
  sessionId: string;
  cwd: string;
  turn: number;
  step: number;
  config: AgentModelConfig;
  messages: readonly AgentMessage[];
  tools: readonly AgentToolSchema[];
  previousSections?: readonly AgentContextSection[];
  signal: AbortSignal;
}

export interface AgentPromptProvider {
  name: string;
  order: number;
  sectionIds: readonly string[];
  resolve(context: AgentPromptProviderContext): Promise<readonly AgentContextSection[]>;
}

export function snapshotContextSections(sections: readonly AgentContextSection[]): AgentContextSection[] {
  if (!Array.isArray(sections)) throw new Error("Context sections must be an array");
  const ids = new Set<string>();
  return sections.map((section) => {
    if (!section || typeof section !== "object"
      || typeof section.id !== "string" || !section.id.trim()
      || typeof section.text !== "string" || ids.has(section.id)
      || (section.placement !== undefined && section.placement !== "system" && section.placement !== "runtime")
      || (section.source !== undefined && (typeof section.source !== "string" || !section.source.trim()))) {
      throw new Error("Context sections require unique nonempty identities and text");
    }
    ids.add(section.id);
    return { id: section.id, text: section.text, ...(section.source !== undefined ? { source: section.source } : {}),
      ...(section.placement !== undefined ? { placement: section.placement } : {}) };
  });
}

export function renderContextSections(sections: readonly AgentContextSection[]): string {
  return sections.filter((section) => section.placement !== "runtime").map((section) => section.text).join("\n\n---\n\n");
}

export function contextSectionChanges(previous: readonly AgentContextSection[], current: readonly AgentContextSection[]): {
  added: string[];
  updated: string[];
  removed: string[];
} {
  const before = new Map(previous.map((section) => [section.id, section]));
  const after = new Map(current.map((section) => [section.id, section]));
  return {
    added: current.filter((section) => !before.has(section.id)).map((section) => section.id),
    updated: current.filter((section) => {
      const old = before.get(section.id);
      return old && (old.text !== section.text || old.source !== section.source || old.placement !== section.placement);
    }).map((section) => section.id),
    removed: previous.filter((section) => !after.has(section.id)).map((section) => section.id),
  };
}

export class AgentPromptProviders {
  private readonly providers = new Map<string, AgentPromptProvider>();

  register(provider: AgentPromptProvider): () => void {
    if (!provider.name.trim() || !Number.isFinite(provider.order)) throw new Error("Invalid prompt provider identity or order");
    if (this.providers.has(provider.name)) throw new Error(`Prompt provider "${provider.name}" is already registered`);
    const sectionIds = [...provider.sectionIds];
    if (sectionIds.length === 0 || new Set(sectionIds).size !== sectionIds.length
      || sectionIds.some((id) => !id.trim())) throw new Error("Prompt provider requires unique section identities");
    for (const current of this.providers.values()) {
      if (current.sectionIds.some((id) => sectionIds.includes(id))) throw new Error("Prompt provider section ownership conflicts");
    }
    const registration = Object.freeze({ ...provider, sectionIds: Object.freeze(sectionIds) });
    this.providers.set(provider.name, registration);
    return () => {
      if (this.providers.get(provider.name) === registration) this.providers.delete(provider.name);
    };
  }

  capture(): {
    readonly active: boolean;
    assemble(
      context: AgentPromptProviderContext,
      sections: readonly AgentContextSection[],
      previousSections?: readonly AgentContextSection[],
    ): Promise<AgentContextSection[]>;
  } {
    const captured = [...this.providers.values()].sort((left, right) =>
      left.order - right.order || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    const owned = new Set(captured.flatMap((provider) => provider.sectionIds));
    return {
      active: captured.length > 0,
      async assemble(context, sections, previousSections = sections) {
        context.signal.throwIfAborted();
        const result = snapshotContextSections(sections).filter((section) =>
          !owned.has(section.id) && !section.source?.startsWith("provider:"));
        const previous = snapshotContextSections(previousSections);
        for (const provider of captured) {
          const providerPreviousSections = previous.filter((section) =>
            provider.sectionIds.includes(section.id));
          const resolved = snapshotContextSections(await provider.resolve({ ...context, previousSections: providerPreviousSections }));
          context.signal.throwIfAborted();
          for (const section of resolved) {
            if (!provider.sectionIds.includes(section.id)) throw new Error(`Prompt provider "${provider.name}" returned undeclared section "${section.id}"`);
            result.push({ ...section, source: `provider:${provider.name}` });
          }
        }
        return snapshotContextSections(result);
      },
    };
  }
}
