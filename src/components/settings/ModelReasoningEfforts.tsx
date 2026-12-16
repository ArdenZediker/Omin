import { CircleHelp, Plus, Trash2 } from "lucide-react";
import {
  normalizeReasoningEfforts,
  ReasoningEffort,
  reasoningLevelsForProtocol,
  validateReasoningEfforts,
  type ReasoningEfforts,
} from "../../adapters/reasoningEfforts";
import type { ModelProtocol } from "../../adapters/types";

interface Props {
  value?: ReasoningEfforts;
  protocol: ModelProtocol;
  position: number;
  provider?: string;
  onChange: (value: ReasoningEfforts | undefined) => void;
}

export default function ModelReasoningEfforts({ value, protocol, position, provider, onChange }: Props) {
  const map = normalizeReasoningEfforts(value);
  const entries = Object.entries(map ?? {});
  const levels = reasoningLevelsForProtocol(protocol, provider);
  const used = entries.map(([level]) => level);
  const error = validateReasoningEfforts(value, protocol, provider);
  const write = (next: [string, string | null][]) => onChange(Object.fromEntries(next));
  const defaultValue = (level: string) => level === ReasoningEffort.Off ? null : level;

  return (
    <div className="omni-model-reasoning" role="group" aria-label={`推理等级 ${position}`}>
      <div className="omni-model-reasoning__heading">
        <span title="自定义可选档位与 API 参数值；关闭后使用模型目录的默认配置。">推理等级 <CircleHelp size={13} aria-hidden="true" /></span>
        <input type="checkbox" role="switch" aria-label={`自定义推理等级 ${position}`} checked={map !== undefined}
          onChange={(event) => onChange(event.target.checked
            ? Object.fromEntries((provider === "deepseek" ? [ReasoningEffort.Low, ReasoningEffort.High, ReasoningEffort.Max] : [ReasoningEffort.Low, ReasoningEffort.Medium, ReasoningEffort.High]).map((level) => [level, level]))
            : undefined)} />
      </div>
      {map !== undefined && <>
        {entries.length > 0 && <div className="omni-model-reasoning__row omni-model-reasoning__labels" aria-hidden="true"><span>档位</span><span>{provider === "deepseek" ? "DeepSeek 参数值" : "API 参数值"}</span></div>}
        {entries.map(([level, wire], index) => (
          <div className="omni-model-reasoning__row" key={index}>
            <select className="omni-knowledge-model-input" aria-label={`模型 ${position} 档位 ${index + 1}`} value={level}
              onChange={(event) => {
                const next = event.target.value;
                const carry = protocol === "openai" && wire && wire !== level && level !== "off" && next !== "off";
                write(entries.map((entry, at) => at === index ? [next, carry ? wire : defaultValue(next)] : entry));
              }}>
              {!levels.includes(level as ReasoningEffort) && <option value={level}>{level}</option>}
              {levels.filter((choice) => choice === level || !used.includes(choice)).map((choice) => <option key={choice} value={choice}>{choice}</option>)}
            </select>
            <input className="omni-knowledge-model-input" aria-label={`模型 ${position} ${level} API 参数值`} value={wire ?? ""}
              placeholder={level === "off" ? "协议默认关闭指令" : level} disabled={level === "off" || protocol !== "openai" || provider === "deepseek"}
              onChange={(event) => write(entries.map((entry, at) => at === index ? [level, event.target.value] : entry))}
              onBlur={() => { if (wire !== null && !wire.trim()) write(entries.map((entry, at) => at === index ? [level, defaultValue(level)] : entry)); }} />
            <button type="button" className="omni-model-editor__icon-action" aria-label={`模型 ${position} 删除档位 ${level}`}
              onClick={() => write(entries.filter((_, at) => at !== index))}><Trash2 size={14} /></button>
          </div>
        ))}
        {error && <p className="omni-model-danger-text" role="alert">{error}</p>}
        <button type="button" className="omni-model-editor__add-model" disabled={levels.every((level) => used.includes(level))}
          onClick={() => {
            const highest = Math.max(-1, ...used.map((level) => levels.indexOf(level as ReasoningEffort)));
            const level = levels.find((candidate, index) => index > highest && !used.includes(candidate)) ?? levels.find((candidate) => !used.includes(candidate));
            if (level) write([...entries, [level, defaultValue(level)]]);
          }}><Plus size={14} />添加档位</button>
      </>}
    </div>
  );
}
