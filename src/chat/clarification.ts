import type { ChatToolCall, ChatToolParam } from "../adapters/types";
import { CLARIFICATION_TOOL_NAME } from "./clarificationProtocol";

const MAX_QUESTIONS = 3;
const MAX_OPTIONS = 5;
export const MAX_CUSTOM_ANSWER = 1200;
const MAX_BATCHES_PER_TURN = 2;

export type ClarificationQuestion = {
  id: string;
  question: string;
  options: { label: string; description?: string }[];
  multiSelect: boolean;
};

export type ClarificationAnswer = { id: string; selected: string[]; custom?: string; skipped?: true };
type ClarificationResult =
  | { answers: ClarificationAnswer[] }
  | { status: "cancelled" | "aborted" | "unavailable" | "limit_reached"; instruction: string };

const NOT_ANSWERS = "没有收到用户答案；不要视为同意、不要代选，也不要执行依赖该答案的操作。";

export const CLARIFICATION_TOOL: ChatToolParam = {
  name: CLARIFICATION_TOOL_NAME,
  description: "仅当检查上下文和可查资料后，仍缺少会实质改变对象、范围或交付的用户决策时使用。" +
    "必须单独调用，不与其他工具并发；表单会等待用户回答或运行取消，答案回到本轮。不要重复在正文列出问题。" +
    "建议给少量真实可行的选项，也支持用户自行输入。selected 为空且没有 custom 表示用户跳过：不再追问该题，依据其余答案和已知信息继续；跳过不代表许可。取消或运行中止不是答案。",
  parameters: {
    type: "object",
    properties: {
      questions: {
        type: "array", minItems: 1, maxItems: MAX_QUESTIONS,
        items: {
          type: "object",
          properties: {
            id: { type: "string", description: "该题唯一的短标识，如 scope。" },
            question: { type: "string", description: "用户可独立理解的简短题干。" },
            multiSelect: { type: "boolean", description: "仅在可以选择多个选项时设为 true。" },
            options: {
              type: "array", maxItems: MAX_OPTIONS,
              description: "可省略，省略时只显示自由输入。不要额外造一个自定义选项。",
              items: {
                type: "object",
                properties: {
                  label: { type: "string", description: "简短、唯一的选项名称。" },
                  description: { type: "string", description: "可选的一句区别说明。" },
                },
                required: ["label"],
              },
            },
          },
          required: ["id", "question"],
        },
      },
    },
    required: ["questions"],
  },
};

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("需要 JSON 对象");
  return value as Record<string, unknown>;
}

function text(value: unknown, limit: number, field: string): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > limit) {
    throw new Error(`${field} 必须是 1–${limit} 字的文本`);
  }
  return value.trim();
}

export function parseClarificationQuestions(raw: string): ClarificationQuestion[] {
  if (raw.length > 24_000) throw new Error("追问参数过长");
  const { questions } = record(JSON.parse(raw));
  if (!Array.isArray(questions) || !questions.length || questions.length > MAX_QUESTIONS) {
    throw new Error("questions 必须包含 1–3 道题");
  }
  const ids = new Set<string>();
  return questions.map((item) => {
    const question = record(item);
    const id = text(question.id, 48, "id");
    if (ids.has(id)) throw new Error("题目 id 不可重复");
    ids.add(id);
    const options = question.options === undefined ? [] : question.options;
    if (!Array.isArray(options) || options.length > MAX_OPTIONS) throw new Error("每题最多 5 个选项");
    const labels = new Set<string>();
    if (question.multiSelect !== undefined && typeof question.multiSelect !== "boolean") {
      throw new Error("multiSelect 必须是布尔值");
    }
    return {
      id,
      question: text(question.question, 320, "题干"),
      multiSelect: question.multiSelect === true,
      options: options.map((entry) => {
        const option = record(entry);
        const label = text(option.label, 100, "选项名称");
        if (labels.has(label)) throw new Error("同一题的选项名称不可重复");
        labels.add(label);
        const description = option.description === undefined || option.description === ""
          ? undefined : text(option.description, 220, "选项说明");
        return { label, description };
      }),
    };
  });
}

function normalizeAnswers(questions: ClarificationQuestion[], answers: ClarificationAnswer[]) {
  if (answers.length !== questions.length) return null;
  const byId = new Map(answers.map((answer) => [answer.id, answer]));
  const normalized: ClarificationAnswer[] = [];
  for (const { id, options, multiSelect } of questions) {
    const answer = byId.get(id);
    if (!answer) return null;
    const { selected, skipped } = answer;
    const custom = answer.custom?.trim();
    if (new Set(selected).size !== selected.length || (!multiSelect && selected.length > 1)
      || selected.some((label) => !options.some((option) => option.label === label))
      || (custom?.length ?? 0) > MAX_CUSTOM_ANSWER
      || (!multiSelect && custom && selected.length > 0)
      || (Boolean(skipped) && Boolean(selected.length || custom))
      || (!skipped && !selected.length && !custom)) return null;
    normalized.push({ id, selected: skipped ? [] : [...selected], ...(custom ? { custom } : {}) });
  }
  return normalized;
}

export type PendingClarification = {
  sessionId: string;
  runId: number;
  callId: string;
  questions: ClarificationQuestion[];
};

export function createClarificationStore() {
  const entries = new Map<string, { request: PendingClarification; settle: (result: ClarificationResult) => void }>();
  const listeners = new Set<() => void>();
  const publish = () => listeners.forEach((listener) => listener());

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    get(sessionId: string | null | undefined) {
      return sessionId ? entries.get(sessionId)?.request ?? null : null;
    },
    request(request: PendingClarification, signal: AbortSignal): Promise<ClarificationResult> {
      const { sessionId } = request;
      if (signal.aborted) return Promise.resolve({ status: "aborted", instruction: NOT_ANSWERS });
      if (entries.has(sessionId)) return Promise.resolve({ status: "unavailable", instruction: NOT_ANSWERS });
      return new Promise((resolve) => {
        const settle = (result: ClarificationResult) => {
          if (entries.get(sessionId)?.request !== request) return;
          signal.removeEventListener("abort", abort);
          entries.delete(sessionId);
          resolve(result);
          publish();
        };
        const abort = () => settle({ status: "aborted", instruction: NOT_ANSWERS });
        signal.addEventListener("abort", abort, { once: true });
        entries.set(sessionId, { request, settle });
        publish();
      });
    },
    answer(request: PendingClarification, answers: ClarificationAnswer[]) {
      const entry = entries.get(request.sessionId);
      if (entry?.request !== request) return false;
      const normalized = normalizeAnswers(request.questions, answers);
      if (!normalized) return false;
      entry.settle({ answers: normalized });
      return true;
    },
    cancel(request: PendingClarification) {
      const entry = entries.get(request.sessionId);
      if (entry?.request !== request) return false;
      entry.settle({ status: "cancelled", instruction: NOT_ANSWERS });
      return true;
    },
    abortRun(sessionId: string | null | undefined, runId: number) {
      const entry = sessionId ? entries.get(sessionId) : undefined;
      if (entry?.request.runId === runId) entry.settle({ status: "aborted", instruction: NOT_ANSWERS });
    },
  };
}

export const clarificationStore = createClarificationStore();

export function createClarificationHandler(
  getRun: () => { sessionId: string; runId: number; signal: AbortSignal } | null,
  store = clarificationStore,
) {
  let batches = 0;
  let declined = false;
  return async (call: ChatToolCall, callSignal?: AbortSignal): Promise<string> => {
    const run = getRun();
    if (!run) return JSON.stringify({ status: "unavailable", instruction: NOT_ANSWERS });
    if (declined || batches >= MAX_BATCHES_PER_TURN) {
      return JSON.stringify({ status: "limit_reached", instruction: `${NOT_ANSWERS} 本轮不要再调用追问工具。` });
    }
    let questions: ClarificationQuestion[];
    try {
      questions = parseClarificationQuestions(call.arguments);
    } catch (error) {
      return JSON.stringify({ status: "invalid", instruction: `追问参数无效：${error instanceof Error ? error.message : String(error)}` });
    }
    batches++;
    const { signal, ...identity } = run;
    const result = await store.request({ ...identity, callId: call.id, questions }, callSignal ?? signal);
    if (!("answers" in result)) declined = true;
    return JSON.stringify(result);
  };
}
