import { describe, expect, it } from "vitest";
import { AgentPromptProviders, contextSectionChanges, type AgentPromptProviderContext } from "./prompt-providers";

const context: AgentPromptProviderContext = {
  sessionId: "session", cwd: "/workspace", turn: 1, step: 1,
  config: { provider: "test", model: "test" }, messages: [], tools: [], previousSections: [], signal: new AbortController().signal,
};

describe("AgentPromptProviders", () => {
  it("captures provider identity for the whole step and retires disposed sources", async () => {
    const registry = new AgentPromptProviders();
    const dispose = registry.register({ name: "instructions", order: 1, sectionIds: ["rules"], resolve: async () => [{ id: "rules", text: "old" }] });
    const step = registry.capture();
    dispose();
    registry.register({ name: "instructions", order: 1, sectionIds: ["rules"], resolve: async () => [{ id: "rules", text: "new" }] });
    dispose();
    const first = await step.assemble(context, [{ id: "rules", text: "stale client" }]);
    expect(first).toEqual([{ id: "rules", text: "old", source: "provider:instructions" }]);
    expect(await registry.capture().assemble(context, first)).toEqual([{ id: "rules", text: "new", source: "provider:instructions" }]);
    expect(await new AgentPromptProviders().capture().assemble(context, first)).toEqual([]);
  });

  it("rejects overlapping ownership and undeclared provider output", async () => {
    const registry = new AgentPromptProviders();
    registry.register({ name: "one", order: 1, sectionIds: ["rules"], resolve: async () => [{ id: "unexpected", text: "value" }] });
    expect(() => registry.register({ name: "two", order: 2, sectionIds: ["rules"], resolve: async () => [] })).toThrow("ownership conflicts");
    await expect(registry.capture().assemble(context, [])).rejects.toThrow("undeclared section");
  });

  it("records source replacements and removals independently of text equality", () => {
    expect(contextSectionChanges([{ id: "one", text: "same", source: "client" }, { id: "removed", text: "old" }], [
      { id: "one", text: "same", source: "provider:rules" }, { id: "added", text: "new" },
    ])).toEqual({ added: ["added"], updated: ["one"], removed: ["removed"] });
  });
});
