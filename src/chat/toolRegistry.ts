import type { Message } from "../adapters/types";
import type { SkillUsageRecord } from "../adapters/types";
import type { ResolvedLocalSlashCommand } from "./skills";
import type { ArtifactSpec } from "./artifacts";
import type { FileDiff } from "./fileDiff";
import { requestConfirmation, type ConfirmationRequest, type ConfirmationScope } from "./confirmationGate";
import { checkToolDispatch, ToolNotDispatchedError, ToolOutcomeUnknownError } from "../agent-core/tools";

export type ToolExecutionCommand = Pick<ResolvedLocalSlashCommand, "command" | "args">;

export type ToolExecutionContext = {
  activeChatId: string | null;
  confirmationScope?: ConfirmationScope;
  chatSessions: Array<{
    id: string;
    title: string;
    messages: Message[];
  }>;
};

export type ToolExecutionResult = {
  ok: boolean;
  error?: string;
  outputText?: string;
  data?: unknown;
  /** 本次执行产出的可交付内容（文件/网页/技能等），UI 渲染产物卡片并入聚合面板 */
  artifact?: ArtifactSpec;
  /** 本次执行产生的文件差异（仅文件写入类工具填充），供变更面板做 before/after 对比 */
  fileDiff?: FileDiff;
  /** 本次执行最终产出/修改的文件绝对路径（写文件类工具回填，供变更面板显示真实文件名） */
  path?: string;
  /** use_skill 等工具产生的技能证据；其它工具不填充。 */
  skillUsage?: SkillUsageRecord;
  /** 已落库的完整产物引用；仅运行层在执行后附加，工具自身不填。 */
  artifacts?: import("./artifacts").Artifact[];
};

export type ToolDefinition = {
  id: string;
  command: string;
  title: string;
  /**
   * 危险操作前置确认：执行前调用，返回确认请求描述则由用户拍板。
   * 返回 null 表示本次参数无需确认（如缺少必填参数、操作落在安全范围）。
   *
   * 声明在这里而非各工具 execute 内部，是为了让「模型 function calling」与
   * 「用户手敲斜杠命令」两条执行路径共用同一道门，不会有绕过口子。
   */
  confirm?: (command: ToolExecutionCommand) => Omit<ConfirmationRequest, "source"> | null;
  execute: (command: ToolExecutionCommand, context: ToolExecutionContext) => Promise<ToolExecutionResult | void>;
};

export class ToolRegistry {
  private tools = new Map<string, ToolDefinition>();

  register(tool: ToolDefinition) {
    this.tools.set(tool.command, tool);
  }

  get(command: string) {
    return this.tools.get(command) ?? null;
  }

  list() {
    return Array.from(this.tools.values());
  }

  async execute(command: ToolExecutionCommand, context: ToolExecutionContext): Promise<ToolExecutionResult | void> {
    const tool = this.get(command.command);
    if (!tool) {
      return { ok: false, error: `暂不支持命令：${command.command}` };
    }
    // 危险操作拦截：先确认再执行，被拒绝则原样返回失败（不抛异常，工具循环照常收敛）。
    if (tool.confirm) {
      const request = tool.confirm(command);
      if (request) {
        const approved = await requestConfirmation({ ...request, source: tool.id }, context.confirmationScope);
        if (!approved) {
          checkToolDispatch(context.confirmationScope?.signal);
          return { ok: false, error: `用户取消了本次「${tool.title}」操作，未执行任何改动。` };
        }
      }
    }
    checkToolDispatch(context.confirmationScope?.signal);
    try {
      const result = await tool.execute(command, context);
      if (context.confirmationScope?.signal?.aborted && result?.ok !== true) {
        throw new ToolOutcomeUnknownError(`工具「${tool.title}」在停止请求期间结束，但没有可确认的完整结果。`);
      }
      return result;
    } catch (error: unknown) {
      if (error instanceof ToolNotDispatchedError) throw error;
      if (context.confirmationScope?.signal?.aborted) {
        throw new ToolOutcomeUnknownError(`工具「${tool.title}」已派发，但停止后没有收到可信结果。`);
      }
      throw error;
    }
  }
}
