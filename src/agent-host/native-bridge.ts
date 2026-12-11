import {
  AgentToolRegistry,
  type AgentToolSchema,
  type ToolExecutionResult,
} from "../agent-core";
import { ToolNotDispatchedError, ToolOutcomeUnknownError, checkToolDispatch } from "../agent-core/tools";

export interface NativeToolDescriptor extends AgentToolSchema {
  parallelSafe?: boolean;
  timeoutMs?: number;
}

export interface NativeToolExecutionContext {
  sessionId: string;
  cwd?: string;
  turn: number;
  step: number;
  modelCallId?: string;
  signal: AbortSignal;
  timeoutMs?: number;
  /** Marks calls that cannot wait for a disconnected interactive client. */
  unattended?: boolean;
}

export interface NativeToolBridge {
  call(
    tool: string,
    argumentsText: string,
    context: NativeToolExecutionContext,
  ): Promise<ToolExecutionResult>;
  receive?(message: unknown): boolean;
  close?(reason?: string): void;
}

export type NativeBridgeRequest =
  | {
      kind: "native-tool-call";
      id: string;
      tool: string;
      arguments: string;
      sessionId: string;
      cwd?: string;
      turn: number;
      step: number;
      modelCallId?: string;
      unattended?: boolean;
    }
  | {
      kind: "native-tool-cancel";
      id: string;
      reason: string;
      /** No further results can be delivered to this caller. */
      abandon?: true;
    };

export type NativeBridgeResult =
  | {
      kind: "native-tool-result";
      id: string;
      ok: true;
      result: ToolExecutionResult;
    }
  | {
      kind: "native-tool-result";
      id: string;
      ok: false;
      error: { message: string; code?: string };
      receipt?: "not-dispatched" | "unknown-outcome";
    };

interface PendingCall {
  resolve: (result: ToolExecutionResult) => void;
  reject: (error: unknown) => void;
  cleanup: () => void;
}

const NATIVE_WORKSPACE_TOOLS = new Set(["list_files", "read_file", "search_files"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Correlated native tool calls over an ordered line transport.
 *
 * The caller owns the write side. Incoming result frames are fed back through
 * `receive` by the process transport.
 */
export class NativeStdioBridge implements NativeToolBridge {
  private readonly pending = new Map<string, PendingCall>();

  constructor(
    private readonly write: (
      message: NativeBridgeRequest,
    ) => void | Promise<void>,
    private readonly timeoutMs = 5 * 60_000,
    private readonly cancelReceiptTimeoutMs = 2_000,
  ) {}

  async call(
    tool: string,
    argumentsText: string,
    context: NativeToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    checkToolDispatch(context.signal);
    const id = crypto.randomUUID();
    const failWrite = (cause: unknown) => {
      const message = cause instanceof Error ? cause.message : String(cause);
      this.takePending(id)?.reject(new ToolOutcomeUnknownError(`Native tool request write failed: ${message}`));
    };
    const sendCancel = (reason: string, abandon?: true) => {
      // The line writer orders these after the original call, including when
      // its write callback has not returned yet.
      try {
        void Promise.resolve(this.write({ kind: "native-tool-cancel", id, reason, ...(abandon ? { abandon } : {}) }))
          .catch(() => undefined);
      } catch {
        // A transport failure cannot confirm cancellation.
      }
    };
    const promise = new Promise<ToolExecutionResult>((resolve, reject) => {
      const timeoutMs = context.timeoutMs && context.timeoutMs > 0 ? context.timeoutMs : this.timeoutMs;
      let timer = setTimeout(() => {
        this.takePending(id);
        sendCancel("tool response timed out", true);
        reject(new ToolOutcomeUnknownError(`工具「${tool}」等待执行端响应超时；执行结果未知，需要人工核对。`));
      }, timeoutMs);
      const onAbort = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          this.takePending(id);
          sendCancel("cancel receipt timed out", true);
          reject(new ToolOutcomeUnknownError("Native tool stop was not confirmed"));
        }, this.cancelReceiptTimeoutMs);
        sendCancel(context.signal.reason instanceof Error ? context.signal.reason.message : "cancelled by caller");
      };
      context.signal.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve,
        reject,
        cleanup: () => {
          clearTimeout(timer);
          context.signal.removeEventListener("abort", onAbort);
        },
      });
    });

    try {
      void Promise.resolve(this.write({
        kind: "native-tool-call",
        id,
        tool,
        arguments: argumentsText,
        sessionId: context.sessionId,
        ...(NATIVE_WORKSPACE_TOOLS.has(tool) && context.cwd !== undefined ? { cwd: context.cwd } : {}),
        turn: context.turn,
        step: context.step,
        ...(context.modelCallId ? { modelCallId: context.modelCallId } : {}),
      })).catch(failWrite);
    } catch (error: unknown) {
      failWrite(error);
    }
    return promise;
  }

  private takePending(id: string): PendingCall | undefined {
    const pending = this.pending.get(id);
    if (pending) {
      this.pending.delete(id);
      pending.cleanup();
    }
    return pending;
  }

  receive(message: unknown): boolean {
    if (!isRecord(message) || message.kind !== "native-tool-result") {
      return false;
    }
    if (typeof message.id !== "string") return false;
    const pending = this.takePending(message.id);
    if (!pending) return true;

    if (message.ok === true) {
      if (!isRecord(message.result) || typeof message.result.content !== "string") {
        pending.reject(new Error("native tool returned a malformed result"));
        return true;
      }
      pending.resolve({
        content: message.result.content,
        ...(message.result.isError === true ? { isError: true } : {}),
        ...(message.result.concludesTurn === true ? { concludesTurn: true } : {}),
        ...(Array.isArray(message.result.artifacts)
          ? {
              artifacts: message.result.artifacts.flatMap((artifact: unknown) => {
                if (!isRecord(artifact)
                  || typeof artifact.id !== "string" || artifact.id.trim().length === 0
                  || typeof artifact.title !== "string" || artifact.title.trim().length === 0
                  || typeof artifact.type !== "string") {
                  return [];
                }
                return [{
                  id: artifact.id,
                  projectId: typeof artifact.projectId === "string" ? artifact.projectId : "",
                  sessionId: typeof artifact.sessionId === "string" ? artifact.sessionId : null,
                  type: artifact.type as import("../chat/artifacts").ArtifactType,
                  title: artifact.title,
                  path: typeof artifact.path === "string" ? artifact.path : null,
                  url: typeof artifact.url === "string" ? artifact.url : null,
                  content: null,
                  size: typeof artifact.size === "number" && Number.isFinite(artifact.size)
                    ? artifact.size
                    : null,
                  createdAt: typeof artifact.createdAt === "number" && Number.isFinite(artifact.createdAt)
                    ? artifact.createdAt
                    : 0,
                } satisfies import("../chat/artifacts").Artifact,
                ];
              }),
            }
          : {}),
        ...(isRecord(message.result.skillUsage)
          && typeof message.result.skillUsage.skillId === "string"
          && typeof message.result.skillUsage.state === "string"
          && typeof message.result.skillUsage.contentHash === "string"
          ? {
              skillUsage: {
                skillId: message.result.skillUsage.skillId,
                state: message.result.skillUsage.state as import("../adapters/types").SkillUsageState,
                ...(typeof message.result.skillUsage.version === "string"
                  ? { version: message.result.skillUsage.version }
                  : {}),
                contentHash: message.result.skillUsage.contentHash,
                ...(typeof message.result.skillUsage.failureReason === "string"
                  ? { failureReason: message.result.skillUsage.failureReason }
                  : {}),
              },
            }
          : {}),
      });
      return true;
    }
    if (message.ok === false && isRecord(message.error)) {
      if (message.receipt === "not-dispatched") {
        pending.reject(new ToolNotDispatchedError());
        return true;
      }
      const errorMessage = typeof message.error.message === "string"
        ? message.error.message
        : "native tool failed";
      if (message.receipt === "unknown-outcome") {
        pending.reject(new ToolOutcomeUnknownError(errorMessage));
        return true;
      }
      const code = typeof message.error.code === "string"
        ? message.error.code
        : "NATIVE_TOOL_ERROR";
      const error = new Error(errorMessage);
      error.name = code;
      pending.reject(error);
      return true;
    }
    pending.reject(new Error("native tool returned a malformed result"));
    return true;
  }

  close(reason = "native bridge closed"): void {
    for (const pending of this.pending.values()) {
      pending.cleanup();
      pending.reject(new ToolOutcomeUnknownError(reason));
    }
    this.pending.clear();
  }
}

/**
 * Binds transport-provided tool schemas to the Agent runtime registry.
 *
 * Configuration can arrive before the native transport is attached. Calls
 * remain unavailable until a bridge exists.
 */
export class NativeToolController {
  private bridge?: NativeToolBridge;
  private disposers: Array<() => void> = [];

  constructor(private readonly registry: AgentToolRegistry) {}

  attachBridge(bridge: NativeToolBridge): void {
    this.bridge = bridge;
  }

  configureTools(tools: NativeToolDescriptor[]): AgentToolSchema[] {
    const next = this.createTools(tools);
    for (const dispose of this.disposers.splice(0).reverse()) dispose();
    for (const tool of next.all()) {
      this.disposers.push(this.registry.register(tool));
    }
    return this.registry.schemas();
  }

  /**
   * Creates an isolated registry for one Host session. All descriptors still
   * route through the same correlated transport; the Rust side decides whether
   * a call executes natively or is delegated to the Omni UI.
   */
  createTools(tools: NativeToolDescriptor[]): AgentToolRegistry {
    const names = new Set<string>();
    for (const tool of tools) {
      if (!tool.name || names.has(tool.name)) {
        throw new Error(`invalid or duplicate native tool name: "${tool.name}"`);
      }
      names.add(tool.name);
    }

    const registry = new AgentToolRegistry();
    for (const tool of tools) {
      registry.register({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        ...(tool.timeoutMs && tool.timeoutMs > 0 ? { timeoutMs: tool.timeoutMs } : {}),
        executionMode: tool.parallelSafe === true ? "parallel" : "exclusive",
        parallelSafe: tool.parallelSafe === true,
        execute: (context) => this.requireBridge().call(
          tool.name,
          context.call.arguments,
          {
            sessionId: context.sessionId,
            cwd: context.cwd,
            turn: context.turn,
            step: context.step,
            modelCallId: context.call.id,
            signal: context.signal,
            ...(tool.timeoutMs && tool.timeoutMs > 0 ? { timeoutMs: tool.timeoutMs } : {}),
            ...(context.unattended ? { unattended: true } : {}),
          },
        ),
      });
    }
    return registry;
  }

  receive(message: unknown): boolean {
    return this.bridge?.receive?.(message) === true;
  }

  close(reason?: string): void {
    this.bridge?.close?.(reason);
  }

  private requireBridge(): NativeToolBridge {
    if (!this.bridge) throw new Error("native bridge is not connected");
    return this.bridge;
  }
}
