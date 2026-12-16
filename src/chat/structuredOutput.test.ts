import { describe, expect, it } from "vitest";
import { normalizeChatExecutionResult } from "./structuredOutput";

const baseResult = {
  model: "test",
  usage: { requestCount: 1, promptTokens: 0, completionTokens: 0, totalCostUsd: 0, lastModel: "test" },
  estimated: false,
  costUsd: 0,
};

describe("用户画像结构块", () => {
  it("解析高置信度画像更新并剥离隐藏块", () => {
    const result = normalizeChatExecutionResult({
      ...baseResult,
      content: [
        "回答正文",
        '<omni_profile_update>[{"field":"longTermMemory","content":"偏好中文回复","reason":"用户明确说明","confidence":0.9}]</omni_profile_update>',
      ].join("\n"),
    } as never);

    expect(result.content).toBe("回答正文");
    expect(result.suggestedPersonaUpdates).toEqual([
      { field: "longTermMemory", content: "偏好中文回复", reason: "用户明确说明", confidence: 0.9 },
    ]);
  });

  it("丢弃低置信度、不支持字段和过短内容", () => {
    const result = normalizeChatExecutionResult({
      ...baseResult,
      content: '<omni_profile_update>[{"field":"agentsMd","content":"不要这样","confidence":1},{"field":"userName","content":"彭","confidence":0.4}]</omni_profile_update>',
    } as never);

    expect(result.suggestedPersonaUpdates).toEqual([]);
  });

  it("关闭自动补充时不采纳正文里的画像结构块", () => {
    const result = normalizeChatExecutionResult({
      ...baseResult,
      content: '<omni_profile_update>[{"field":"longTermMemory","content":"偏好中文回复","confidence":0.9}]</omni_profile_update>',
      personaExtractionEnabled: false,
    } as never);

    expect(result.suggestedPersonaUpdates).toEqual([]);
  });
});

describe("内部协议过滤", () => {
  it("从思考链和 steps 中剥离内部协议提示", () => {
    const result = normalizeChatExecutionResult({
      ...baseResult,
      content: "回答正文",
      reasoning: [
        "先分析问题",
        "用户图像协议和阶段摘要要求的 JSON。",
        "根据开发者要求，回复末尾要输出记忆协议。",
        "<omni_memory>[]</omni_memory>",
        "再给出结论",
      ].join("\n"),
      steps: [
        { type: "reasoning", text: "正常推理" },
        { type: "reasoning", text: "记忆协议：\n- 回复末尾输出 JSON 数组" },
        { type: "tool_call", name: "read_file", arguments: "{}", result: "ok" },
      ],
    } as never);

    expect(result.reasoning).toBe("先分析问题\n再给出结论");
    expect(result.reasoning).not.toContain("记忆协议");
    expect(result.reasoning).not.toContain("用户图像协议");
    expect(result.reasoning).not.toContain("阶段摘要");
    expect(result.reasoning).not.toContain("根据开发者要求");
    expect(result.steps).toEqual([
      { type: "reasoning", text: "正常推理" },
      { type: "tool_call", name: "read_file", arguments: "{}", result: "ok" },
    ]);
  });
});
