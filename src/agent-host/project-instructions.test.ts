import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentPromptProviders, AgentRuntime, AgentToolRegistry, InMemorySessionEventStore, type ModelProvider, type ModelRequest } from "../agent-core";
import { createProjectInstructionsProvider } from "./project-instructions";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    const target = resolve(directory);
    if (!target.startsWith(resolve(tmpdir()) + "\\") && !target.startsWith(resolve(tmpdir()) + "/")) throw new Error("Unexpected temporary directory");
    await rm(target, { recursive: true, force: true });
  }
});

async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "omni-instructions-"));
  temporaryDirectories.push(directory);
  return directory;
}

describe("Host project instructions", () => {
  it("loads the repository ancestor chain, collapses same-directory duplicates, and refreshes removals after restart", async () => {
    const root = await workspace();
    const cwd = join(root, "nested");
    await mkdir(join(root, ".git"));
    await mkdir(cwd);
    await writeFile(join(root, "AGENTS.md"), "root instructions");
    await writeFile(join(root, "CLAUDE.md"), "root instructions\n");
    await writeFile(join(cwd, "AGENTS.local.md"), "nested instructions");
    const requests: ModelRequest[] = [];
    const model: ModelProvider = { async *stream(request) {
      requests.push(request);
      yield { type: "finish", reason: { kind: "stop" } };
    } };
    const store = new InMemorySessionEventStore();
    const providers = new AgentPromptProviders();
    providers.register(createProjectInstructionsProvider());
    const first = new AgentRuntime({ store, model, tools: new AgentToolRegistry(), promptProviders: providers });
    const sessionId = await first.createSession({ cwd });
    const options = { model: { provider: "test", model: "test" } };
    await first.prompt(sessionId, "start", { ...options, system: "base system" });
    await first.whenIdle(sessionId);
    expect(requests[0].system).toBe("base system");
    const firstRuntimeIndex = requests[0].messages.findIndex((message) => message.source?.kind === "runtime-context");
    const firstPromptIndex = requests[0].messages.findIndex((message) => message.id !== "runtime-context"
      && message.role === "user" && message.content.some((block) => block.type === "text" && block.text === "start"));
    expect(firstRuntimeIndex).toBeGreaterThanOrEqual(0);
    expect(firstPromptIndex).toBeGreaterThanOrEqual(0);
    expect(firstPromptIndex).toBeLessThan(firstRuntimeIndex);
    expect(requests[0].messages[firstRuntimeIndex]?.content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("root instructions"),
    });
    expect(requests[0].messages[firstRuntimeIndex]?.content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("nested instructions"),
    });
    const contexts = (await store.read(sessionId)).filter((event) => event.type === "session/context");
    expect(contexts[0].payload.sections).toContainEqual(expect.objectContaining({ id: "projectAgentsMd", source: "provider:host:project-instructions" }));
    await writeFile(join(cwd, "AGENTS.local.md"), "updated instructions");
    const resumed = new AgentRuntime({ store, model, tools: new AgentToolRegistry(), promptProviders: providers });
    await resumed.prompt(sessionId, "next", options);
    await resumed.whenIdle(sessionId);
    expect(requests[1].system).toContain("base system");
    const updatedRuntimeContext = [...requests[1].messages].reverse().find((message) => message.source?.kind === "runtime-context");
    expect(updatedRuntimeContext?.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("updated instructions") });
    expect(updatedRuntimeContext?.content[0]).not.toMatchObject({ type: "text", text: expect.stringContaining("nested instructions") });
    await rm(join(root, "AGENTS.md"));
    await rm(join(root, "CLAUDE.md"));
    await rm(join(cwd, "AGENTS.local.md"));
    await resumed.prompt(sessionId, "after removal", options);
    await resumed.whenIdle(sessionId);
    expect(requests[2].system).toBe("base system");
    expect([...requests[2].messages].reverse().find((message) => message.source?.kind === "runtime-context")?.content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("Current runtime context: none"),
    });
    const updatedContexts = (await store.read(sessionId)).filter((event) => event.type === "session/context");
    expect(updatedContexts[1].payload).toMatchObject({ replacesSeq: contexts[0].seq, changes: { updated: ["projectAgentsMd"] } });
    expect(updatedContexts[2].payload.changes?.removed).toEqual(["projectAgentsMd"]);
  });

  it("does not load instructions above a non-repository workspace", async () => {
    const root = await workspace();
    const cwd = join(root, "nested");
    await mkdir(cwd);
    await writeFile(join(root, "AGENTS.md"), "outside workspace");
    const result = await createProjectInstructionsProvider().resolve({ sessionId: "s", cwd, turn: 1, step: 1,
      config: { provider: "test", model: "test" }, messages: [], tools: [], previousSections: [], signal: new AbortController().signal });
    expect(result).toEqual([]);
  });

  it("keeps deeper instructions whole and truncates an oversized ancestor within the shared byte budget", async () => {
    const root = await workspace();
    const cwd = join(root, "nested");
    await mkdir(join(root, ".git"));
    await mkdir(cwd);
    await writeFile(join(root, "AGENTS.md"), `ancestor-start\n${"a".repeat(80_000)}\nancestor-end`);
    await writeFile(join(cwd, "AGENTS.md"), "most-specific instructions");
    const result = await createProjectInstructionsProvider().resolve({ sessionId: "budget-session", cwd, turn: 1, step: 1,
      config: { provider: "test", model: "test" }, messages: [], tools: [], previousSections: [], signal: new AbortController().signal });
    const text = result[0]?.text ?? "";
    expect(text).toContain("most-specific instructions");
    expect(text).toContain("ancestor-start");
    expect(text).toContain("instruction content truncated to fit the context budget");
    expect(text).not.toContain("ancestor-end");
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(65_536);
  });

  it("retains the previously assembled scope when filesystem access becomes unavailable", async () => {
    const root = await workspace();
    const cwd = join(root, "nested");
    await mkdir(join(root, ".git"));
    await mkdir(cwd);
    await writeFile(join(root, "AGENTS.md"), "durable instructions");
    const provider = createProjectInstructionsProvider();
    const base = { sessionId: "unavailable-session", cwd, turn: 1, step: 1,
      config: { provider: "test", model: "test" }, messages: [], tools: [], previousSections: [],
      signal: new AbortController().signal } as const;
    const previous = await provider.resolve(base);
    const inaccessibleProvider = createProjectInstructionsProvider({
      stat: async () => { throw new Error("EACCES"); },
      open: async () => { throw new Error("EACCES"); },
    });
    await expect(inaccessibleProvider.resolve({ ...base, previousSections: previous })).resolves.toEqual(previous);
  });
});
