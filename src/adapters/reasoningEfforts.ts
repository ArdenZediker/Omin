import type { ModelProtocol } from "./types";

export enum ReasoningEffort {
  Off = "off",
  Minimal = "minimal",
  Low = "low",
  Medium = "medium",
  High = "high",
  XHigh = "xhigh",
  Max = "max",
}

export type ReasoningEffortMap = Partial<Record<ReasoningEffort, string | null>>;
export type ReasoningEfforts = ReasoningEffortMap | ReasoningEffort[] | false;

export function normalizeReasoningEfforts(value?: ReasoningEfforts): ReasoningEffortMap | undefined {
  if (value === undefined || value === false) return undefined;
  if ((value as unknown) === null) return {};
  if (Array.isArray(value)) {
    if (value.length === 0) return undefined;
    return Object.fromEntries(value.map((level) => [level, level === ReasoningEffort.Off ? null : level]));
  }
  return value;
}

export function reasoningLevelsForProtocol(protocol: ModelProtocol, provider?: string): ReasoningEffort[] {
  if (provider === "deepseek") return [ReasoningEffort.Off, ReasoningEffort.Low, ReasoningEffort.High, ReasoningEffort.Max];
  if (protocol === "gemini") return [ReasoningEffort.Minimal, ReasoningEffort.Low, ReasoningEffort.Medium, ReasoningEffort.High, ReasoningEffort.XHigh];
  return protocol === "ollama"
    ? [ReasoningEffort.Off, ReasoningEffort.Low, ReasoningEffort.Medium, ReasoningEffort.High]
    : Object.values(ReasoningEffort);
}

export function validateReasoningEfforts(value?: ReasoningEfforts, protocol: ModelProtocol = "openai", provider?: string): string | undefined {
  const entries = normalizeReasoningEfforts(value);
  if (!entries) return undefined;
  const allowed = reasoningLevelsForProtocol(protocol, provider);
  for (const [level, wire] of Object.entries(entries)) {
    if (!allowed.includes(level as ReasoningEffort)) return `当前协议不支持推理档位 ${level}。`;
    if (wire !== null && (typeof wire !== "string" || !wire.trim())) return `${level} 的 API 参数值不能为空。`;
    if (wire === null && level !== ReasoningEffort.Off) return `${level} 的 API 参数值不能为空。`;
    if ((protocol !== "openai" || provider === "deepseek") && wire !== (level === ReasoningEffort.Off ? null : level)) {
      return "当前协议的 API 参数值须与档位名称一致。";
    }
  }
  if (!Object.keys(entries).some((level) => level !== ReasoningEffort.Off)) return "请至少添加一个思考档位。";
  return undefined;
}

export function reasoningWireValue(effort?: ReasoningEffort, map?: ReasoningEffortMap): string | undefined {
  if (effort === undefined) return undefined;
  if (!Object.values(ReasoningEffort).includes(effort)) throw new Error(`未知推理档位 ${effort}。`);
  if (map === undefined) return effort === ReasoningEffort.Off ? undefined : effort;
  if (!Object.prototype.hasOwnProperty.call(map, effort)) throw new Error(`模型不支持推理档位 ${effort}。`);
  const value = map[effort];
  if (value === null && effort === ReasoningEffort.Off) return undefined;
  if (typeof value !== "string" || !value.trim()) throw new Error(`${effort} 的 API 参数值不能为空。`);
  return value;
}
