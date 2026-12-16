import { describe, expect, it } from "vitest";
import type { Message } from "../adapters/types";
import { mergeFinalProjectMessage } from "./useChatRuntime";

const userMessage: Message = { role: "user", content: "在吗" };
const oldReply: Message = { role: "project", content: "在的，有事直接说。" };

describe("重新生成消息合并", () => {
  it("替换目标回复，不保留旧回复", () => {
    const conversationMessages = [userMessage, oldReply];
    const finalMessage: Message = { role: "project", content: "在的，有什么需要帮你看？" };

    expect(mergeFinalProjectMessage(conversationMessages, finalMessage, 1)).toEqual([
      userMessage,
      finalMessage,
    ]);
  });

  it("普通发送仍追加到末尾", () => {
    const conversationMessages = [userMessage];
    const finalMessage: Message = { role: "project", content: "在的" };

    expect(mergeFinalProjectMessage(conversationMessages, finalMessage)).toEqual([
      userMessage,
      finalMessage,
    ]);
  });

  it("重新生成前保留更早的历史轮次", () => {
    const earlierUser: Message = { role: "user", content: "上一轮问题" };
    const earlierReply: Message = { role: "project", content: "上一轮回答" };
    const conversationMessages = [earlierUser, earlierReply, userMessage, oldReply];
    const finalMessage: Message = { role: "project", content: "重新生成的回答" };

    expect(mergeFinalProjectMessage(conversationMessages, finalMessage, 3)).toEqual([
      earlierUser,
      earlierReply,
      userMessage,
      finalMessage,
    ]);
  });
});
