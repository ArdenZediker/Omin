import { runAgentHostTurn } from "../app/agentHostRuntime";
import { createAgentModelConfig } from "../app/agentHostClient";
import { getUsagePreferencesForModel } from "./storage";
import { resolveMaxOutputTokens } from "../adapters/chatOptions";
import { modelRegistry } from "../adapters/registry";
import type { SubAgentRunContext } from "./subAgent";

function generateTaskId(): string {
  return `task_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 持久子 Agent 运行器：在独立 Agent Host 会话中执行委派任务。
 * 子 Agent 内部再次发起 agent 调用时直接拒绝，保持单层委派。
 */
export function createPersistentSubAgentRunner(
  context: SubAgentRunContext,
): NonNullable<SubAgentRunContext["runPersistentSubAgent"]> {
  return async ({ task, model, systemPrompt, tools, signal, onToolStep }) => {
    const runId = generateTaskId();
    const preferences = getUsagePreferencesForModel(model);
    const result = await runAgentHostTurn({
      omniSessionId: `subagent:${context.parentSessionId ?? "draft"}:${runId}`,
      cwd: context.workspacePath ?? context.project?.workspacePath ?? "",
      title: "Sub Agent",
      project: context.project?.id ? { id: context.project.id, title: context.project.title } : undefined,
      history: [],
      prompt: task,
      modelId: model,
      modelConfig: createAgentModelConfig(model, {
        temperature: preferences.temperature,
        maxTokens: resolveMaxOutputTokens(modelRegistry.getModelConfig(model), preferences.maxOutputTokens),
      }),
      system: systemPrompt,
      tools,
      executeClientToolCall: (call, toolContext) => call.name === "agent"
        ? Promise.resolve("嵌套子 Agent 派遣已拒绝：请在当前任务内完成并汇报。")
        : context.executeToolCall(call, toolContext.signal),
      signal,
      runIdentity: {
        runId,
        source: "subagent",
        ...(context.parentRunId ? { parentRunId: context.parentRunId } : {}),
      },
      onToolStep,
    });
    return {
      content: result.content,
      usage: result.usage,
      estimated: result.estimated,
      toolRounds: result.toolRounds,
    };
  };
}
