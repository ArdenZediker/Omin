import type { ChatExecutionResult, SuggestedPersonaUpdate, SuggestedProjectMemory, SuggestedSessionSummary } from "./types";
import { OMNI_STRUCTURED_MEMORY_TAG, OMNI_STRUCTURED_PROFILE_TAG, OMNI_STRUCTURED_SUMMARY_TAG } from "./promptModules";

type ParsedStructuredOutput = {
  content: string;
  suggestedMemories: SuggestedProjectMemory[];
  suggestedSummary: SuggestedSessionSummary | null;
  suggestedPersonaUpdates: SuggestedPersonaUpdate[];
};

function readTagBlock(content: string, tag: string) {
  const pattern = new RegExp(`<${tag}>\\s*([\\s\\S]*?)\\s*<\\/${tag}>`, "i");
  const match = content.match(pattern);
  return match?.[1]?.trim() ?? null;
}

function stripTagBlocks(content: string) {
  return content
    .replace(new RegExp(`\\n?\\s*<${OMNI_STRUCTURED_MEMORY_TAG}>[\\s\\S]*?<\\/${OMNI_STRUCTURED_MEMORY_TAG}>\\s*`, "gi"), "\n")
    .replace(new RegExp(`\\n?\\s*<${OMNI_STRUCTURED_PROFILE_TAG}>[\\s\\S]*?<\\/${OMNI_STRUCTURED_PROFILE_TAG}>\\s*`, "gi"), "\n")
    .replace(new RegExp(`\\n?\\s*<${OMNI_STRUCTURED_SUMMARY_TAG}>[\\s\\S]*?<\\/${OMNI_STRUCTURED_SUMMARY_TAG}>\\s*`, "gi"), "\n")
    .trim();
}

const INTERNAL_REASONING_LINE_PATTERNS = [
  /记忆协议[：:]/,
  /用户画像协议[：:]/,
  /用户图像协议[：:]/,
  /图像协议[：:]/,
  /阶段摘要[：:]/,
  /根据开发者要求/i,
  /仅记录[^。！？\n]*[。！？]?/,
  /回复末尾(?:要)?输出/i,
  /JSON\s*(?:数组|结构块|字段|要求的)/i,
  /要求的\s*JSON/i,
  /这是内部元数据协议/i,
  /需要(?:记录|更新|摘要)时只输出结构块/i,
  /这是内部(?:逻辑|模型|提示)/i,
  /内部(?:元数据|协议|提示)(?:块|内容|信息)?/i,
];

export function stripInternalReasoningProtocol(text?: string): string | undefined {
  if (!text) return text;

  const strippedTags = text
    .replace(new RegExp(`<${OMNI_STRUCTURED_MEMORY_TAG}>[\\s\\S]*?<\\/${OMNI_STRUCTURED_MEMORY_TAG}>`, "gi"), "")
    .replace(new RegExp(`<${OMNI_STRUCTURED_PROFILE_TAG}>[\\s\\S]*?<\\/${OMNI_STRUCTURED_PROFILE_TAG}>`, "gi"), "")
    .replace(new RegExp(`<${OMNI_STRUCTURED_SUMMARY_TAG}>[\\s\\S]*?<\\/${OMNI_STRUCTURED_SUMMARY_TAG}>`, "gi"), "")
    .replace(/<\/?omni_(?:memory|profile_update|summary|structured_output)>/gi, "");

  const filtered = strippedTags
    .split(/\r?\n/)
    .filter((line) => {
      const normalized = line.trim();
      return normalized && !INTERNAL_REASONING_LINE_PATTERNS.some((pattern) => pattern.test(normalized));
    })
    .join("\n")
    .trim();

  return filtered || undefined;
}

function clip(value: string, maxLength: number) {
  const normalized = value.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(0, maxLength - 3))}...`;
}

function parseJsonBlock<T>(raw: string | null): T | null {
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function parseSuggestedMemories(raw: string | null) {
  const parsed = parseJsonBlock<Array<{ content?: unknown; reason?: unknown }>>(raw);
  if (!Array.isArray(parsed)) {
    return [];
  }

  const seen = new Set<string>();
  return parsed
    .map((item) => ({
      content: typeof item.content === "string" ? clip(item.content, 120) : "",
      reason: typeof item.reason === "string" ? clip(item.reason, 120) : null,
    }))
    .filter((item) => item.content.length >= 4)
    .filter((item) => {
      const key = item.content.toLowerCase();
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    })
    .slice(0, 3);
}

function parseSuggestedSummary(raw: string | null): SuggestedSessionSummary | null {
  const parsed = parseJsonBlock<{ title?: unknown; summary?: unknown }>(raw);
  if (!parsed || typeof parsed.summary !== "string") {
    return null;
  }
  const summary = clip(parsed.summary, 220);
  if (!summary) {
    return null;
  }
  return {
    title: typeof parsed.title === "string" ? clip(parsed.title, 18) : null,
    summary,
  };
}

function parseSuggestedPersonaUpdates(raw: string | null): SuggestedPersonaUpdate[] {
  const parsed = parseJsonBlock<Array<Record<string, unknown>>>(raw);
  if (!Array.isArray(parsed)) {
    return [];
  }

  const allowed = new Set(["userName", "assistantName", "personaDescription", "longTermMemory"]);
  const seen = new Set<string>();
  const candidates: SuggestedPersonaUpdate[] = [];
  for (const item of parsed) {
    const field = typeof item.field === "string" && allowed.has(item.field)
      ? item.field as SuggestedPersonaUpdate["field"]
      : null;
    if (!field) continue;
    candidates.push({
      field,
      content: typeof item.content === "string" ? clip(item.content, 120) : "",
      reason: typeof item.reason === "string" ? clip(item.reason, 120) : null,
      confidence: typeof item.confidence === "number" && Number.isFinite(item.confidence) ? item.confidence : 0,
    });
  }
  return candidates
    .filter((item) => item.content.length >= 2 && (item.confidence ?? 0) >= 0.75)
    .filter((item) => {
      const key = `${item.field}:${item.content.toLowerCase()}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 4);
}

/**
 * 旧会话或部分模型会省略 <omni_summary> 标签，只把 {"title":...,"summary":...}
 * 追加到正文末尾。这里只识别末尾的完整 JSON，避免误删正文中的普通花括号。
 */
function readBareSummaryBlock(content: string): { block: string; raw: string } | null {
  const match = content.match(/(?:^|\n)\s*(\{[\s\S]*\})\s*$/i);
  if (!match) return null;
  const raw = match[1];
  const parsed = parseJsonBlock<{ title?: unknown; summary?: unknown }>(raw);
  if (!parsed || typeof parsed.summary !== "string" || !parsed.summary.trim()) return null;
  const title = typeof parsed.title === "string" ? parsed.title : "";
  if (Object.keys(parsed).some((key) => key !== "title" && key !== "summary")) return null;
  if (!title && parsed.summary.trim().length < 8) return null;
  return { block: match[0], raw };
}

function stripBareSummaryBlock(content: string) {
  const bare = readBareSummaryBlock(content);
  return bare
    ? { content: content.slice(0, content.length - bare.block.length).trimEnd(), bare }
    : { content, bare: null };
}

export function parseOmniStructuredOutput(content: string): ParsedStructuredOutput {
  const memoryBlock = readTagBlock(content, OMNI_STRUCTURED_MEMORY_TAG);
  const profileBlock = readTagBlock(content, OMNI_STRUCTURED_PROFILE_TAG);
  const summaryBlock = readTagBlock(content, OMNI_STRUCTURED_SUMMARY_TAG);
  const stripped = stripBareSummaryBlock(stripTagBlocks(content));
  return {
    content: stripped.content,
    suggestedMemories: parseSuggestedMemories(memoryBlock),
    suggestedSummary: parseSuggestedSummary(summaryBlock) ?? parseSuggestedSummary(stripped.bare?.raw ?? null),
    suggestedPersonaUpdates: parseSuggestedPersonaUpdates(profileBlock),
  };
}

export function normalizeChatExecutionResult(result: ChatExecutionResult): ChatExecutionResult {
  const parsed = parseOmniStructuredOutput(result.content);
  const profileUpdates = result.personaExtractionEnabled === false
    ? []
    : result.suggestedPersonaUpdates ?? [];
  const steps = result.steps?.flatMap((step) => {
    if (step.type !== "reasoning" || typeof step.text !== "string") return [step];
    const text = stripInternalReasoningProtocol(step.text);
    return text ? [{ ...step, text }] : [];
  });
  return {
    ...result,
    content: parsed.content,
    reasoning: stripInternalReasoningProtocol(result.reasoning),
    steps,
    suggestedMemories: parsed.suggestedMemories.length > 0
      ? parsed.suggestedMemories
      : result.suggestedMemories ?? [],
    suggestedSummary: parsed.suggestedSummary ?? result.suggestedSummary ?? null,
    suggestedPersonaUpdates: result.personaExtractionEnabled === false
      ? []
      : parsed.suggestedPersonaUpdates.length > 0
        ? parsed.suggestedPersonaUpdates
        : profileUpdates,
  };
}
