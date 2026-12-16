import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  AgentEvent,
  AgentImage,
  AgentMessage,
  AgentModelConfig,
  AgentRunIdentity,
  AgentSessionId,
  AgentToolSchema,
} from "../agent-core";
import type {
  HostCommand,
  HostNotification,
  HostResult,
} from "../agent-host/protocol";
import { modelRegistry } from "../adapters/registry";
import { resolveContextWindow, resolveMaxOutputTokens, resolveReasoningEffort, resolvePreferredReasoningEffort, resolveReasoningEfforts, resolveReasoningEffortMap } from "../adapters/chatOptions";
import type { ChatToolParam } from "../adapters/types";
import { scheduledTaskFingerprint } from "../chat/scheduledTaskFingerprint";
import { getUsagePreferencesForModel } from "../chat/storage";

export const AGENT_HOST_EVENT = "omni-agent-event";
export const AGENT_HOST_STATUS_EVENT = "omni-agent-host-status";
export const AGENT_HOST_CLIENT_TOOL_EVENT = "omni-agent-client-tool-call";
export const AGENT_HOST_SCHEDULE_DUE_EVENT = "omni-agent-schedule-due";

export interface AgentHostStatus {
  running: boolean;
  pid?: number | null;
  binaryPath?: string | null;
  dataDir?: string | null;
}

export interface AgentHostRequestInput {
  command: HostCommand;
  params?: Record<string, unknown>;
}

export interface AgentHostClientToolCall {
  kind: "native-tool-call";
  id: string;
  tool: string;
  arguments: string;
  sessionId: AgentSessionId;
  turn: number;
  step: number;
  modelCallId?: string | null;
}

export interface AgentHostClientToolCancel {
  kind: "native-tool-cancel";
  id: string;
  sessionId: AgentSessionId;
  reason: string;
}

export interface AgentHostClientToolResult {
  content: string;
  isError?: boolean;
  concludesTurn?: boolean;
  skillUsage?: import("../adapters/types").SkillUsageRecord;
  /** Already persisted artifact references; runtime strips content before the Host stores them. */
  artifacts?: import("../chat/artifacts").Artifact[];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function startAgentHost(): Promise<AgentHostStatus> {
  return invoke<AgentHostStatus>("agent_host_start");
}

export async function stopAgentHost(): Promise<void> {
  await invoke("agent_host_stop");
}

export async function agentHostStatus(): Promise<AgentHostStatus> {
  return invoke<AgentHostStatus>("agent_host_status");
}

export async function requestAgentHost<T extends HostResult>(
  command: HostCommand,
  params?: Record<string, unknown>,
): Promise<T> {
  return invoke<T>("agent_host_request", {
    request: {
      command,
      ...(params ? { params } : {}),
    } satisfies AgentHostRequestInput,
  });
}

export async function subscribeAgentHostEvents(
  listener: (notification: HostNotification) => void,
): Promise<UnlistenFn> {
  return listen<HostNotification>(AGENT_HOST_EVENT, (event) => {
    listener(event.payload);
  });
}

export type AgentHostScheduleWake = Extract<HostNotification, { kind: "schedule.due" }> & {
  claim: {
    version: 1;
    taskId: string;
    scheduledAt: number;
    slotKey: string;
    taskFingerprint: string;
    taskSnapshot: import("../chat/types").ScheduledTaskRecord;
    claimId: string;
    claimedAt: number;
    status: "claimed";
    hostReserved: true;
  };
};

export async function subscribeAgentHostScheduleDue(
  listener: (wake: AgentHostScheduleWake) => void,
): Promise<UnlistenFn> {
  return listen<AgentHostScheduleWake>(AGENT_HOST_SCHEDULE_DUE_EVENT, (event) => {
    const wake = event.payload;
    if (wake && typeof wake.taskId === "string"
      && Number.isFinite(wake.scheduledAt) && typeof wake.slotKey === "string"
      && typeof wake.taskFingerprint === "string"
      && wake.taskSnapshot?.id === wake.taskId
      && wake.taskSnapshot.enabled === true
      && scheduledTaskFingerprint(wake.taskSnapshot) === wake.taskFingerprint
      && wake.claim?.hostReserved === true
      && wake.claim.version === 1
      && wake.claim.status === "claimed"
      && wake.claim.taskId === wake.taskId
      && wake.claim.scheduledAt === wake.scheduledAt
      && wake.claim.slotKey === wake.slotKey
      && wake.claim.taskFingerprint === wake.taskFingerprint
      && wake.claim.taskSnapshot?.id === wake.taskSnapshot.id
      && scheduledTaskFingerprint(wake.claim.taskSnapshot) === wake.taskFingerprint
      && typeof wake.claim.claimId === "string"
      && Number.isFinite(wake.claim.claimedAt)) {
      listener(wake);
    }
  });
}

export async function syncAgentHostSchedules(tasks: import("../chat/types").ScheduledTaskRecord[]): Promise<void> {
  await requestAgentHost("schedule.sync", { tasks });
}

export async function subscribeAgentHostStatus(
  listener: (status: AgentHostStatus & { reason?: string }) => void,
): Promise<UnlistenFn> {
  return listen<AgentHostStatus & { reason?: string }>(AGENT_HOST_STATUS_EVENT, (event) => {
    listener(event.payload);
  });
}

export async function subscribeAgentHostClientToolCalls(
  listener: (call: AgentHostClientToolCall | AgentHostClientToolCancel) => void,
): Promise<UnlistenFn> {
  return listen<AgentHostClientToolCall | AgentHostClientToolCancel>(AGENT_HOST_CLIENT_TOOL_EVENT, (event) => {
    if (
      (event.payload?.kind === "native-tool-call" || event.payload?.kind === "native-tool-cancel")
      && typeof event.payload.id === "string"
    ) {
      listener(event.payload);
    }
  });
}

export async function respondAgentHostClientToolCall(
  id: string,
  claimToken: string,
  result: AgentHostClientToolResult,
): Promise<void> {
  await invoke("agent_host_client_tool_result", {
    input: {
      id,
      claimToken,
      ok: true,
      result,
    },
  });
}

/**
 * Atomically claims the delivery before the WebView executes a client tool.
 * A reconnect can inspect the durable row, but only one live WebView may own
 * the side effect.
 */
export async function acknowledgeAgentHostClientToolCall(id: string): Promise<string | null> {
  return invoke<string | null>("agent_host_client_tool_ack", { id });
}

export async function readAgentHostClientToolDeliveries(
  sessionId: string,
): Promise<AgentHostClientToolCall[]> {
  return invoke<AgentHostClientToolCall[]>("agent_host_client_tool_deliveries", {
    input: { sessionId },
  });
}

export async function failAgentHostClientToolCall(
  id: string,
  claimToken: string,
  message: string,
  receipt?: "not-dispatched" | "unknown-outcome",
): Promise<void> {
  await invoke("agent_host_client_tool_result", {
    input: {
      id,
      claimToken,
      ok: false,
      error: { message, code: "CLIENT_TOOL_ERROR" },
      ...(receipt ? { receipt } : {}),
    },
  });
}

/**
 * Rehydrates the Host process with the current provider registry.
 *
 * Provider credentials intentionally live only in the Host process. Call this
 * after a Host restart and before the first prompt.
 */
export async function configureAgentHostProviders(): Promise<void> {
  for (const { provider, config } of modelRegistry.getProviderConfigs()) {
    await requestAgentHost("provider.configure", {
      provider,
      apiKey: config.apiKey ?? "",
      ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
      ...(config.protocol ? { protocol: config.protocol } : {}),
      ...(config.customHeaders ? { customHeaders: config.customHeaders } : {}),
      ...(config.retryPolicy ? { retryPolicy: config.retryPolicy } : {}),
    });
  }
}

/**
 * Closes the restart credential gap: the Host intentionally loses provider
 * secrets on exit, so every successful start must rehydrate from the UI
 * registry before prompts can run. Safe to call repeatedly.
 */
export async function rehydrateAgentHostProviders(
  status: AgentHostStatus,
): Promise<AgentHostStatus> {
  await configureAgentHostProviders();
  return status;
}

export async function ensureAgentHost(): Promise<AgentHostStatus> {
  const status = await startAgentHost();
  await configureAgentHostProviders();
  return status;
}

export function createAgentModelConfig(
  modelId: string,
  overrides: Partial<AgentModelConfig> = {},
): AgentModelConfig {
  const model = modelRegistry.getModelConfig(modelId);
  if (!model) {
    throw new Error(`No model configuration found for: ${modelId}`);
  }
  const reasoningEffort = (overrides.reasoningEffort === undefined
    ? resolvePreferredReasoningEffort(model, getUsagePreferencesForModel(model.id).reasoningEffort)
    : resolveReasoningEffort(model, overrides.reasoningEffort)) as AgentModelConfig["reasoningEffort"];
  return {
    provider: overrides.provider ?? model.provider,
    model: overrides.model ?? model.requestModelId ?? model.id,
    maxContextWindow: resolveContextWindow({
      ...model,
      ...(overrides.maxContextWindow !== undefined ? { maxContextWindow: overrides.maxContextWindow } : {}),
    }),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(resolveReasoningEffortMap(model) ? { reasoningEffortMap: resolveReasoningEffortMap(model) } : {}),
    supportsVision: model.supportsVision,
    ...(model.toolCalling === undefined ? {} : { toolCalling: model.toolCalling }),
    ...(resolveReasoningEfforts(model).length
      ? { reasoningEfforts: [...resolveReasoningEfforts(model)] as AgentModelConfig["reasoningEfforts"] }
      : {}),
    ...((() => {
      const maxTokens = resolveMaxOutputTokens(model, overrides.maxTokens);
      return maxTokens === undefined ? {} : { maxTokens };
    })()),
    ...(overrides.temperature !== undefined ? { temperature: overrides.temperature } : {}),
    ...(overrides.unsupportedParams?.length
      ? { unsupportedParams: overrides.unsupportedParams }
      : model.unsupportedParams?.length
        ? { unsupportedParams: model.unsupportedParams }
        : {}),
  };
}

export async function createAgentSession(
  cwd: string,
  title?: string,
  history?: AgentMessage[],
  project?: { id: string; title?: string },
  contextRefresh = false,
): Promise<AgentSessionId> {
  const result = await requestAgentHost<{ sessionId: AgentSessionId }>(
    "session.create",
    {
      cwd,
      ...(title ? { title } : {}),
      ...(project?.id ? { project } : {}),
      ...(history?.length ? { history } : {}),
      ...(contextRefresh ? { contextRefresh: true } : {}),
    },
  );
  return result.sessionId;
}

export async function configureAgentSessionContextRefresh(sessionId: AgentSessionId, enabled: boolean, providerId?: string): Promise<void> {
  await requestAgentHost("session.context-refresh", { sessionId, enabled, ...(providerId ? { providerId } : {}) });
}

export async function provideAgentSessionContext(
  sessionId: AgentSessionId,
  turn: number,
  step: number,
  context: { requestId: string; system?: string; sections?: import("../agent-core").AgentContextSection[]; catalogSkills?: import("../adapters/types").SkillUsageRecord[]; error?: string },
): Promise<void> {
  await requestAgentHost("session.context", {
    sessionId,
    requestId: context.requestId,
    turn,
    step,
    ...(context.system ? { system: context.system } : {}),
    ...(context.sections ? { sections: context.sections } : {}),
    ...(context.catalogSkills?.length ? { catalogSkills: context.catalogSkills } : {}),
    ...(context.error ? { error: context.error } : {}),
  });
}

export async function forkAgentSession(
  sessionId: AgentSessionId,
  options: { throughSeq: number; cwd: string; title?: string },
): Promise<AgentSessionId> {
  const result = await requestAgentHost<{ forkedSessionId: AgentSessionId }>(
    "session.fork",
    {
      sessionId,
      throughSeq: options.throughSeq,
      cwd: options.cwd,
      ...(options.title ? { title: options.title } : {}),
    },
  );
  return result.forkedSessionId;
}

export async function configureAgentSessionTools(
  sessionId: AgentSessionId,
  tools: ChatToolParam[],
  catalogSkills?: import("../adapters/types").SkillUsageRecord[],
): Promise<AgentToolSchema[]> {
  const result = await requestAgentHost<{ tools: AgentToolSchema[] }>(
    "session.configure-tools",
    {
      sessionId,
      ...(catalogSkills?.length ? { catalogSkills } : {}),
      tools: tools.map((tool) => ({
        name: tool.name,
        description: tool.description ?? "",
        parameters: tool.parameters ?? {
          type: "object",
          properties: {},
        },
        ...(tool.parallelSafe === true ? { parallelSafe: true } : {}),
        ...(tool.timeoutMs && tool.timeoutMs > 0 ? { timeoutMs: tool.timeoutMs } : {}),
      })),
    },
  );
  return result.tools;
}

export async function resumeQueuedAgentRun(
  sessionId: AgentSessionId,
  promptId: string,
  runId: string,
  tools: ChatToolParam[],
  catalogSkills?: import("../adapters/types").SkillUsageRecord[],
): Promise<void> {
  await requestAgentHost("session.resume-queued-run", {
    sessionId,
    promptId,
    runId,
    ...(catalogSkills?.length ? { catalogSkills } : {}),
    tools: tools.map((tool) => ({
      name: tool.name,
      description: tool.description ?? "",
      parameters: tool.parameters ?? { type: "object", properties: {} },
      ...(tool.parallelSafe === true ? { parallelSafe: true } : {}),
      ...(tool.timeoutMs && tool.timeoutMs > 0 ? { timeoutMs: tool.timeoutMs } : {}),
    })),
  });
}

export async function compactAgentSession(
  sessionId: AgentSessionId,
  trace: import("../chat/compactionTrace").CompactionTrace,
  counts: { beforeMessageCount: number; afterMessageCount: number },
  messages?: AgentMessage[],
): Promise<void> {
  await requestAgentHost("session.compact", {
    sessionId,
    trace,
    ...counts,
    ...(messages ? { messages } : {}),
  });
}

export async function promptAgentSession(
  sessionId: AgentSessionId,
  content: string,
  model: AgentModelConfig,
  system?: string,
  images?: AgentImage[],
  run?: AgentRunIdentity,
  catalogSkills?: import("../adapters/types").SkillUsageRecord[],
  userContext?: import("../agent-core").AgentUserContext,
): Promise<string> {
  const result = await requestAgentHost<{ promptId: string }>("session.prompt", {
    sessionId,
    content,
    ...(catalogSkills?.length ? { catalogSkills } : {}),
    ...(images?.length ? { images } : {}),
    ...(userContext ? { userContext } : {}),
    model,
    ...(system ? { system } : {}),
    ...(run ? { run } : {}),
  });
  return result.promptId;
}

export async function followupAgentSession(
  sessionId: AgentSessionId,
  content: string,
  model: AgentModelConfig,
  system?: string,
  images?: AgentImage[],
  catalogSkills?: import("../adapters/types").SkillUsageRecord[],
): Promise<string> {
  const result = await requestAgentHost<{ promptId: string }>("session.followup", {
    sessionId,
    content,
    ...(images?.length ? { images } : {}),
    model,
    ...(system ? { system } : {}),
    ...(catalogSkills?.length ? { catalogSkills } : {}),
  });
  return result.promptId;
}

export async function steerAgentSession(
  sessionId: AgentSessionId,
  content: string,
  model: AgentModelConfig,
  system?: string,
  images?: AgentImage[],
  expectedTurn?: number,
  catalogSkills?: import("../adapters/types").SkillUsageRecord[],
): Promise<string> {
  const result = await requestAgentHost<{ promptId: string }>("session.steer", {
    sessionId,
    ...(expectedTurn === undefined ? {} : { expectedTurn }),
    content,
    ...(images?.length ? { images } : {}),
    model,
    ...(system ? { system } : {}),
    ...(catalogSkills?.length ? { catalogSkills } : {}),
  });
  return result.promptId;
}

export async function injectAgentSession(
  sessionId: AgentSessionId,
  content: string,
  model: AgentModelConfig,
  system?: string,
  images?: AgentImage[],
): Promise<string> {
  const result = await requestAgentHost<{ promptId: string }>("session.inject", {
    sessionId,
    content,
    ...(images?.length ? { images } : {}),
    model,
    ...(system ? { system } : {}),
  });
  return result.promptId;
}

export async function cancelAgentSession(
  sessionId: AgentSessionId,
  reason?: string,
): Promise<void> {
  await requestAgentHost("session.cancel", {
    sessionId,
    ...(reason ? { reason } : {}),
  });
}

export async function agentSessionStatus(
  sessionId: AgentSessionId,
): Promise<{ running: boolean }> {
  return requestAgentHost<{ running: boolean }>("session.status", { sessionId });
}

export async function waitAgentSessionIdle(
  sessionId: AgentSessionId,
): Promise<void> {
  await requestAgentHost("session.when-idle", { sessionId });
}

export async function removePendingAgentPrompt(
  sessionId: AgentSessionId,
  promptId: string,
): Promise<boolean> {
  const result = await requestAgentHost<{ removed: boolean }>(
    "session.remove-pending",
    { sessionId, promptId },
  );
  return result.removed;
}

export async function deleteAgentSession(
  sessionId: AgentSessionId,
): Promise<boolean> {
  const result = await requestAgentHost<{ removed: boolean }>(
    "session.delete",
    { sessionId },
  );
  return result.removed;
}

export async function readAgentEvents(
  sessionId: AgentSessionId,
  afterSeq?: number,
  limit?: number,
): Promise<AgentEvent[]> {
  const result = await requestAgentHost<{ events: AgentEvent[] }>("session.events", {
    sessionId,
    ...(afterSeq !== undefined ? { afterSeq } : {}),
    ...(limit !== undefined ? { limit } : {}),
  });
  return result.events;
}

export { errorMessage as agentHostErrorMessage };
