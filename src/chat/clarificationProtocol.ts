export const CLARIFICATION_TOOL_NAME = "ask_user_question";

/** A model must see the answer before it can request work that depends on it. */
export function isMixedClarificationBatch(calls: readonly { name: string }[]): boolean {
  return calls.length > 1 && calls.some((call) => call.name === CLARIFICATION_TOOL_NAME);
}

export const MIXED_CLARIFICATION_RESULT =
  "本批工具均未执行。请单独调用 ask_user_question（多道题放在同一个 questions 数组），拿到用户回答后再调用其他工具。";
