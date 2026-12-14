import { open as nodeOpen, stat as nodeStat } from "node:fs/promises";
import type { Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { AgentContextSection, AgentPromptProvider } from "../agent-core";

const CANDIDATES = ["AGENTS.md", "CLAUDE.md", "AGENTS.local.md", "CLAUDE.local.md"];
const MAX_SOURCE_BYTES = 1_048_576;
const MAX_CHAIN_BYTES = 65_536;

export interface ProjectInstructionFileSystem {
  stat(path: string): Promise<Stats>;
  open(path: string): Promise<FileHandle>;
}

const nodeFileSystem: ProjectInstructionFileSystem = { stat: nodeStat, open: nodeOpen };

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error
    && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

async function projectDirectories(cwd: string, signal: AbortSignal, fileSystem: ProjectInstructionFileSystem): Promise<string[]> {
  const leaf = resolve(cwd);
  for (let directory = leaf; ; directory = dirname(directory)) {
    signal.throwIfAborted();
    try {
      await fileSystem.stat(join(directory, ".git"));
      const directories = [leaf];
      while (directories[directories.length - 1] !== directory) {
        directories.push(dirname(directories[directories.length - 1]));
      }
      return directories.reverse();
    } catch (error: unknown) {
      if (!isMissing(error)) throw error;
    }
    if (dirname(directory) === directory) return [leaf];
  }
}

async function readInstruction(path: string, signal: AbortSignal, fileSystem: ProjectInstructionFileSystem): Promise<string | undefined> {
  signal.throwIfAborted();
  let handle;
  try {
    handle = await fileSystem.open(path);
  } catch (error: unknown) {
    if (isMissing(error)) return undefined;
    throw error;
  }
  try {
    signal.throwIfAborted();
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_SOURCE_BYTES) return undefined;
    const bytes = Buffer.alloc(Math.min(info.size + 1, MAX_SOURCE_BYTES + 1));
    let offset = 0;
    while (offset < bytes.length) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    signal.throwIfAborted();
    if (offset > MAX_SOURCE_BYTES || offset > info.size) throw new Error(`Instruction file changed while reading: ${path}`);
    return bytes.subarray(0, offset).toString("utf8").trim();
  } finally {
    await handle.close();
  }
}

function truncateUtf8(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  let end = Math.max(0, Math.min(bytes.length, maxBytes));
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString("utf8").trimEnd();
}

function renderInstruction(
  path: string,
  directory: string,
  content: string,
  remaining: number,
): { text: string; truncated: boolean } | undefined {
  const prefix = [
    `Instructions from: ${path}`,
    `These instructions apply to work under ${JSON.stringify(directory)}. More specific instructions take precedence. They do not override system, developer, or direct user instructions.`,
  ];
  const full = [...prefix, content].join("\n\n");
  const fullCost = Buffer.byteLength(full, "utf8") + 2;
  if (fullCost <= remaining) return { text: full, truncated: false };
  const marker = "[instruction content truncated to fit the context budget]";
  const fixed = Buffer.byteLength([...prefix, marker].join("\n\n"), "utf8") + 2;
  if (fixed >= remaining) return undefined;
  const contentBudget = remaining - fixed;
  const clipped = truncateUtf8(content, contentBudget);
  if (!clipped) return undefined;
  return { text: [...prefix, `${clipped}\n\n${marker}`].join("\n\n"), truncated: true };
}

export function createProjectInstructionsProvider(fileSystem: ProjectInstructionFileSystem = nodeFileSystem): AgentPromptProvider {
  const successful = new Map<string, AgentContextSection>();
  return {
    name: "host:project-instructions",
    order: 100,
    sectionIds: ["projectAgentsMd"],
    async resolve(context) {
      if (!context.cwd.trim()) return [];
      const previous = context.previousSections?.find((section) => section.id === "projectAgentsMd")
        ?? successful.get(context.sessionId);
      try {
        const directories = await projectDirectories(context.cwd, context.signal, fileSystem);
        const sections: string[] = [];
        let remaining = MAX_CHAIN_BYTES;
        for (const directory of [...directories].reverse()) {
          const seen = new Set<string>();
          const local: string[] = [];
          for (const candidate of CANDIDATES) {
            const path = join(directory, candidate);
            const content = await readInstruction(path, context.signal, fileSystem);
            if (!content || seen.has(content)) continue;
            seen.add(content);
            const rendered = renderInstruction(path, directory, content, remaining);
            if (!rendered) continue;
            remaining -= Buffer.byteLength(rendered.text, "utf8") + 2;
            local.push(rendered.text);
          }
          sections.unshift(...local);
        }
        if (sections.length === 0) {
          successful.delete(context.sessionId);
          return [];
        }
        const result = { id: "projectAgentsMd", text: sections.join("\n\n"), placement: "runtime" as const };
        successful.set(context.sessionId, result);
        return [result];
      } catch (error: unknown) {
        context.signal.throwIfAborted();
        if (previous) return [previous];
        throw error;
      }
    },
  };
}
