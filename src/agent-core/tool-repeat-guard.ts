import { CLARIFICATION_TOOL_NAME } from "../chat/clarificationProtocol";

type Call = { name: string; arguments: string };
type Outcome = { content: string; isError?: boolean; effect?: unknown };

export const REPEAT_CALL_LIMIT = 3;
export const REPEAT_TOOL_WARNING = "连续两批相同的工具调用返回相同结果。请利用已有结果、换一种能获得新信息的做法，或直接回答。";
export const REPEAT_TOOL_STOP_NOTE = "重复工具调用已停止，最后一批未执行。请根据已获得的结果总结当前进展，明确完成和未完成的部分。";

function normalizeJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), (_key, value: unknown) => {
      if (typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value)) {
        throw new Error("Number must preserve its original precision");
      }
      if (!value || typeof value !== "object" || Array.isArray(value)) return value;
      const record = value as Record<string, unknown>;
      return Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]]));
    });
  } catch {
    return text;
  }
}

function isWaitCall(call: Call): boolean {
  if ([CLARIFICATION_TOOL_NAME, "wait_agent", "job_output"].includes(call.name)) return true;
  if (call.name !== "agent") return false;
  try {
    const action = JSON.parse(call.arguments)?.action;
    return action === "status" || action === "list";
  } catch {
    return false;
  }
}

function signature(call: Call): string | undefined {
  if (isWaitCall(call)) return undefined;
  return JSON.stringify([call.name, normalizeJson(call.arguments)]);
}

export class ToolRepeatGuard {
  private readonly previous = new Map<string, { outcome: string; count: number }>();

  reset(): void {
    this.previous.clear();
  }

  shouldStop(calls: readonly Call[]): boolean {
    return calls.some((call) => {
      const key = signature(call);
      return key !== undefined && this.previous.get(key)?.count === REPEAT_CALL_LIMIT - 1;
    });
  }

  /** Record only actual, settled results. Returns true when the model needs a warning. */
  record(calls: readonly Call[], outcomes: readonly Outcome[]): boolean {
    if (calls.length !== outcomes.length) {
      this.reset();
      return false;
    }
    const outcomesBySignature = new Map<string, string[]>();
    calls.forEach((call, index) => {
      const key = signature(call);
      if (key === undefined) return;
      const outcome = outcomes[index];
      const result = JSON.stringify([
        outcome.isError === true,
        normalizeJson(outcome.content),
        outcome.effect === undefined ? undefined : normalizeJson(JSON.stringify(outcome.effect)),
      ]);
      const batch = outcomesBySignature.get(key) ?? [];
      batch.push(result);
      outcomesBySignature.set(key, batch);
    });
    const present = new Set(outcomesBySignature.keys());
    for (const key of this.previous.keys()) {
      if (!present.has(key)) this.previous.delete(key);
    }
    let shouldWarn = false;
    for (const [key, batch] of outcomesBySignature) {
      const result = JSON.stringify(batch);
      const previous = this.previous.get(key);
      const count = previous?.outcome === result ? previous.count + 1 : 1;
      this.previous.set(key, { outcome: result, count });
      shouldWarn ||= count === REPEAT_CALL_LIMIT - 1;
    }
    return shouldWarn;
  }
}
