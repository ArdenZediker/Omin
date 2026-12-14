import type {
  AgentToolCall,
  AgentToolSchema,
} from "./types";

export type ToolExecutionMode = "parallel" | "exclusive";

export interface ToolExecutionContext {
  sessionId: string;
  /** Workspace pinned by the durable session/created event, not by tool arguments. */
  cwd?: string;
  turn: number;
  step: number;
  call: AgentToolCall;
  signal: AbortSignal;
  /** Marks a call accepted without a live interactive UI client. */
  unattended?: boolean;
}

export interface ToolExecutionResult {
  content: string;
  isError?: boolean;
  concludesTurn?: boolean;
  /** Durable skill evidence supplied by client-side skill tools. */
  skillUsage?: import("../adapters/types").SkillUsageRecord;
  /** Trusted, already-persisted delivery references supplied by client tools. */
  artifacts?: import("../chat/artifacts").Artifact[];
}

/** Use only at an execution boundary that can prove the tool did not run. */
export class ToolNotDispatchedError extends Error {
  constructor() {
    super("Tool was cancelled before dispatch");
    this.name = "ToolNotDispatchedError";
  }
}

export class ToolOutcomeUnknownError extends Error {
  constructor(message = "Tool execution outcome could not be confirmed") {
    super(message);
    this.name = "ToolOutcomeUnknownError";
  }
}

export function checkToolDispatch(signal?: AbortSignal): void {
  if (signal?.aborted) throw new ToolNotDispatchedError();
}

/** Abort only while queued; once admitted the executor owns the outcome. */
export async function waitForToolDispatch(previous: Promise<unknown>, signal?: AbortSignal): Promise<void> {
  checkToolDispatch(signal);
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal?.removeEventListener("abort", onAbort);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new ToolNotDispatchedError());
    };
    const onSettled = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    // The ordering barrier releases on failure as well as success.
    void previous.then(onSettled, onSettled);
  });
  checkToolDispatch(signal);
}

export interface AgentToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /** Optional per-tool wall clock limit, matching DSH timeout-policy semantics. */
  timeoutMs?: number;
  executionMode?: ToolExecutionMode;
  parallelSafe?: boolean;
  /**
   * Runtime classification based on parsed arguments. Returning exactly true
   * permits overlap with other parallel-safe calls; everything else is an
   * exclusive barrier.
   */
  isConcurrencySafe?: (argumentsText: string) => boolean | Promise<boolean>;
  execute(context: ToolExecutionContext): Promise<ToolExecutionResult>;
}

export class AgentToolRegistry {
  private readonly tools = new Map<string, AgentToolDefinition>();
  private capturedFrom?: AgentToolRegistry;
  private capturedSchemas?: AgentToolSchema[];

  capture(): AgentToolRegistry {
    const snapshot = new AgentToolRegistry();
    for (const tool of this.tools.values()) snapshot.tools.set(tool.name, tool);
    snapshot.capturedFrom = this;
    snapshot.capturedSchemas = structuredClone(this.schemas());
    return snapshot;
  }

  register(tool: AgentToolDefinition): () => void {
    if (this.tools.has(tool.name)) {
      throw new Error(`Duplicate agent tool: ${tool.name}`);
    }
    this.tools.set(tool.name, tool);
    return () => {
      if (this.tools.get(tool.name) === tool) {
        this.tools.delete(tool.name);
      }
    };
  }

  get(name: string): AgentToolDefinition | undefined {
    const tool = this.tools.get(name);
    return this.capturedFrom && this.capturedFrom.get(name) !== tool ? undefined : tool;
  }

  async executionMode(name: string, argumentsText: string): Promise<ToolExecutionMode> {
    const tool = this.get(name);
    if (!tool) return "exclusive";
    if (tool.isConcurrencySafe) {
      try {
        return await tool.isConcurrencySafe(argumentsText) === true
          ? "parallel"
          : "exclusive";
      } catch {
        return "exclusive";
      }
    }
    return tool.executionMode === "parallel" ? "parallel" : "exclusive";
  }

  schemas(): AgentToolSchema[] {
    if (this.capturedSchemas) return structuredClone(this.capturedSchemas);
    return [...this.tools.values()].map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      ...(tool.timeoutMs && tool.timeoutMs > 0 ? { timeoutMs: tool.timeoutMs } : {}),
      ...(tool.parallelSafe === true || tool.executionMode === "parallel" ? { parallelSafe: true } : {}),
    }));
  }

  all(): AgentToolDefinition[] {
    return [...this.tools.values()];
  }
}
