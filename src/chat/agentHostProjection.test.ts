import { describe, expect, it } from "vitest";
import type { AgentEvent } from "../agent-core";
import type { Message } from "../adapters/types";
import {
  projectAgentHostTurnOutline,
  projectAgentHostTurnPrefix,
  projectAgentHostTurns,
  reconcileAgentHostTurns,
} from "./agentHostProjection";

function event<T extends AgentEvent>(
  value: Omit<T, "seq" | "sessionId" | "at">,
  seq: number,
): AgentEvent {
  return {
    ...value,
    seq,
    sessionId: "host-1",
    at: seq,
  } as AgentEvent;
}

function completedEvents(): AgentEvent[] {
  return [
    event({ type: "turn/started", payload: { turn: 1 } }, 2),
    event({
      type: "request/header",
      payload: {
        turn: 1,
        config: { provider: "mock", model: "mock-model" },
        tools: ["read_file"],
      },
    }, 3),
    event({
      type: "tool/call",
      payload: {
        turn: 1,
        step: 1,
        call: { id: "call-1", name: "read_file", arguments: "{\"path\":\"a\"}" },
      },
    }, 4),
    event({
      type: "tool/result",
      payload: {
        turn: 1,
        step: 1,
        callId: "call-1",
        name: "read_file",
        isError: false,
        message: {
          id: "tool-1",
          role: "tool",
          createdAt: 4,
          content: [{ type: "text", text: "file body" }],
        },
      },
    }, 5),
    event({
      type: "assistant/message",
      payload: {
        turn: 1,
        step: 2,
        message: {
          id: "assistant-1",
          role: "assistant",
          createdAt: 6,
          content: [
            { type: "reasoning", text: "checked" },
            { type: "text", text: "finished" },
          ],
        },
        usage: {
          promptTokens: 10,
          completionTokens: 2,
          totalTokens: 12,
        },
      },
    }, 6),
    event({
      type: "turn/completed",
      payload: { turn: 1, reason: { kind: "completed" } },
    }, 7),
  ];
}

describe("Agent Host transcript projection", () => {
  it("projects final text, reasoning, tools and usage", () => {
    const [turn] = projectAgentHostTurns(completedEvents(), "host-1");

    expect(turn.agentHost).toEqual({
      sessionId: "host-1",
      turn: 1,
      completedSeq: 7,
    });
    expect(turn.message).toMatchObject({
      role: "project",
      content: "finished",
      reasoning: "checked",
      toolCallResults: [{
        id: "call-1",
        name: "read_file",
        result: "file body",
      }],
      turnUsage: {
        inputTokens: 10,
        outputTokens: 2,
        totalTokens: 12,
        model: "mock-model",
        toolRounds: 1,
      },
    });
  });

  it("recovers precheck compaction evidence before its first turn", () => {
    const trace = {
      id: "compact-precheck-1",
      at: 1,
      trigger: "precheck",
      method: "summarize",
      state: "applied",
      removedCount: 4,
      beforeTokens: 1200,
      afterTokens: 420,
    } as const;
    const [turn] = projectAgentHostTurns([
      event({
        type: "session/compacted",
        payload: { trace, beforeMessageCount: 24, afterMessageCount: 20 },
      }, 1),
      ...completedEvents(),
    ], "host-1");

    expect(turn.message.compactionTraces).toEqual([{ ...trace }]);
    expect(turn.message.agentHost).toEqual({
      sessionId: "host-1",
      turn: 1,
      completedSeq: 7,
    });
  });

  it("preserves cancellation recovery receipts in the durable chat timeline", () => {
    const turns = projectAgentHostTurns([
      event({ type: "turn/started", payload: { turn: 1 } }, 1),
      event({ type: "tool/call", payload: {
        turn: 1, step: 1,
        call: { id: "uncertain", name: "write_file", arguments: "{}" },
      } }, 2),
      event({ type: "tool/result", payload: {
        turn: 1, step: 1, callId: "uncertain", name: "write_file", isError: true,
        recovery: "unknown-outcome",
        message: { id: "result-1", role: "tool", createdAt: 3, content: [{ type: "text", text: "结果未知" }] },
      } }, 3),
      event({ type: "tool/call", payload: {
        turn: 1, step: 1,
        call: { id: "not-sent", name: "write_file", arguments: "{}" },
      } }, 4),
      event({ type: "tool/result", payload: {
        turn: 1, step: 1, callId: "not-sent", name: "write_file", isError: true,
        recovery: "not-dispatched",
        message: { id: "result-2", role: "tool", createdAt: 5, content: [{ type: "text", text: "尚未派发" }] },
      } }, 5),
      event({ type: "turn/completed", payload: {
        turn: 1, reason: { kind: "aborted", message: "stopped" },
      } }, 6),
    ], "host-1");

    expect(turns[0].message.toolCallResults?.map((result) => result.recovery)).toEqual([
      "unknown-outcome",
      "not-dispatched",
    ]);
    expect(turns[0].message.steps?.filter((step) => step.type === "tool_call")
      .map((step) => step.recovery)).toEqual(["unknown-outcome", "not-dispatched"]);
  });

  it("collapses policy-stopped tool batches into one explanatory action", () => {
    const turns = projectAgentHostTurns([
      event({ type: "turn/started", payload: { turn: 1 } }, 1),
      ...["call-1", "call-2"].flatMap((callId, index) => [
        event({ type: "tool/call", payload: {
          turn: 1, step: index + 1,
          call: { id: callId, name: "web_search", arguments: '{"query":"same query"}' },
        } }, 2 + index * 2),
        event({ type: "tool/result", payload: {
          turn: 1, step: index + 1, callId, name: "web_search", isError: true,
          recovery: "policy-stopped",
          message: { id: `result-${index}`, role: "tool", createdAt: 3 + index * 2, content: [{ type: "text", text: "重复调用已停止，沿用已有结果。" }] },
        } }, 3 + index * 2),
      ]),
      event({ type: "assistant/message", payload: {
        turn: 1, step: 3,
        message: { id: "final", role: "assistant", createdAt: 7, content: [{ type: "text", text: "最终答复" }] },
      } }, 6),
      event({ type: "turn/completed", payload: { turn: 1, reason: { kind: "completed" } } }, 7),
    ], "host-1");

    expect(turns[0].message.toolCallResults).toBeUndefined();
    expect(turns[0].message.steps?.filter((step) => step.type === "tool_call")).toHaveLength(0);
    expect(turns[0].message.steps?.filter((step) => step.type === "action")).toMatchObject([
      { title: "已有信息", label: "整理" },
    ]);
  });

  it("recovers durable skill evidence into messages and tool results", () => {
    const turns = projectAgentHostTurns([
      event({ type: "turn/started", payload: { turn: 1 } }, 1),
      event({ type: "tool/call", payload: {
        turn: 1, step: 1,
        call: { id: "skill-1", name: "use_skill", arguments: "{\"skill\":\"report\"}" },
      } }, 2),
      event({ type: "tool/result", payload: {
        turn: 1, step: 1, callId: "skill-1", name: "use_skill", isError: false,
        skillUsage: {
          skillId: "report",
          state: "loaded-by-model",
          version: "v2",
          contentHash: "hash-2",
        },
        message: { id: "skill-result", role: "tool", createdAt: 3, content: [{ type: "text", text: "技能正文" }] },
      } }, 3),
      event({ type: "turn/completed", payload: {
        turn: 1, reason: { kind: "completed" },
      } }, 4),
    ], "host-1");

    expect(turns[0].message.skillUsage).toEqual([{
      skillId: "report",
      state: "loaded-by-model",
      version: "v2",
      contentHash: "hash-2",
    }]);
    expect(turns[0].message.toolCallResults?.[0].skillUsage).toMatchObject({
      skillId: "report",
      state: "loaded-by-model",
    });
    expect(turns[0].message.steps?.[0]).toMatchObject({
      type: "tool_call",
      skillUsage: { skillId: "report", state: "loaded-by-model" },
    });
  });

  it("recovers catalog-visible header evidence without copying skill bodies", () => {
    const turns = projectAgentHostTurns([
      event({ type: "turn/started", payload: { turn: 1 } }, 1),
      event({
        type: "request/header",
        payload: {
          turn: 1,
          config: { provider: "mock", model: "mock-model" },
          catalogSkills: [{
            skillId: "catalog-skill",
            state: "catalog-visible",
            version: "v1",
            contentHash: "catalog-hash",
          }],
          tools: [],
        },
      }, 2),
      event({
        type: "tool/result",
        payload: {
          turn: 1,
          step: 1,
          callId: "skill-1",
          name: "use_skill",
          isError: false,
          skillUsage: {
            skillId: "catalog-skill",
            state: "loaded-by-model",
            version: "v1",
            contentHash: "catalog-hash",
          },
          message: {
            id: "skill-result",
            role: "tool",
            createdAt: 3,
            content: [{ type: "text", text: "技能正文" }],
          },
        },
      }, 3),
      event({
        type: "turn/completed",
        payload: { turn: 1, reason: { kind: "completed" } },
      }, 4),
    ], "host-1");

    expect(turns[0].message.skillUsage).toEqual([
      {
        skillId: "catalog-skill",
        state: "catalog-visible",
        version: "v1",
        contentHash: "catalog-hash",
      },
      {
        skillId: "catalog-skill",
        state: "loaded-by-model",
        version: "v1",
        contentHash: "catalog-hash",
      },
    ]);
    expect(turns[0].message.skillUsage?.every((record) => !("content" in record))).toBe(true);
  });

  it("recovers content-free artifact metadata directly from tool results", () => {
    const turns = projectAgentHostTurns([
      event({ type: "turn/started", payload: { turn: 1 } }, 1),
      event({ type: "tool/call", payload: {
        turn: 1, step: 1,
        call: { id: "artifact-1", name: "export_md", arguments: "{}" },
      } }, 2),
      event({ type: "tool/result", payload: {
        turn: 1, step: 1, callId: "artifact-1", name: "export_md", isError: false,
        artifacts: [{
          id: "artifact-1", projectId: "project", sessionId: "omni-1", type: "file",
          title: "report.md", path: "D:/workspace/report.md", url: null,
          content: null, size: 12, createdAt: 3,
        }],
        message: { id: "artifact-result", role: "tool", createdAt: 3,
          content: [{ type: "text", text: "saved" }] },
      } }, 3),
      event({ type: "turn/completed", payload: { turn: 1, reason: { kind: "completed" } } }, 4),
    ], "host-1");

    const expected: import("../chat/artifacts").Artifact = {
      id: "artifact-1", projectId: "project", sessionId: "omni-1", type: "file",
      title: "report.md", path: "D:/workspace/report.md", url: null,
      content: null, size: 12, createdAt: 3,
    };
    expect(turns[0].message.toolCallResults?.[0].artifacts).toEqual([expected]);
    expect(turns[0].message.steps?.find((step) => step.type === "tool_call"))
      .toMatchObject({ artifacts: [expected] });
  });

  it("collapses retry lifecycle events into one stable timeline row per model request attempt", () => {
    const turns = projectAgentHostTurns([
      event({ type: "turn/started", payload: { turn: 2 } }, 1),
      event({ type: "model/retry", payload: {
        turn: 2, step: 3, attempt: 1, delayMs: 750, reason: "rate-limited", phase: "scheduled",
      } }, 2),
      event({ type: "model/retry", payload: {
        turn: 2, step: 3, attempt: 1, delayMs: 750, reason: "rate-limited", phase: "started",
      } }, 3),
      event({ type: "model/retry", payload: {
        turn: 2, step: 3, attempt: 1, delayMs: 750, reason: "rate-limited", phase: "completed",
      } }, 4),
      event({ type: "assistant/message", payload: {
        turn: 2, step: 3,
        message: { id: "assistant-2", role: "assistant", createdAt: 5, content: [{ type: "text", text: "ok" }] },
      } }, 5),
      event({ type: "turn/completed", payload: { turn: 2, reason: { kind: "completed" } } }, 6),
    ], "host-1");

    const retries = turns[0].message.steps?.filter((step) => step.type === "model_retry") ?? [];
    expect(retries).toEqual([{
      type: "model_retry",
      id: "host-1:2:3:1",
      attempt: 1,
      delayMs: 750,
      reason: "rate-limited",
      phase: "completed",
    }]);
  });

  it("updates retry rows on an existing Host message without overwriting its content", () => {
    const events = [
      event({ type: "turn/started", payload: { turn: 1 } }, 1),
      event({ type: "model/retry", payload: {
        turn: 1, step: 1, attempt: 1, delayMs: 500, reason: "network-error", phase: "completed",
      } }, 2),
      event({ type: "assistant/message", payload: {
        turn: 1, step: 1,
        message: { id: "assistant-1", role: "assistant", createdAt: 3, content: [{ type: "text", text: "answer" }] },
      } }, 3),
      event({ type: "turn/completed", payload: { turn: 1, reason: { kind: "completed" } } }, 4),
    ];
    const projected = projectAgentHostTurns(events, "host-1");
    const existing: Message = {
      role: "project", content: "locally preserved answer",
      agentHost: { sessionId: "host-1", turn: 1, completedSeq: 1 },
    };

    const reconciled = reconcileAgentHostTurns([existing], projected, "host-1");
    expect(reconciled.messages[0].content).toBe("locally preserved answer");
    expect(reconciled.messages[0].steps).toEqual(projected[0].message.steps);
    expect(reconcileAgentHostTurns(reconciled.messages, projected, "host-1").messages)
      .toEqual(reconciled.messages);
  });

  it("adopts an existing unmarked response before appending", () => {
    const turns = projectAgentHostTurns(completedEvents(), "host-1");
    const existing: Message[] = [
      { role: "user", content: "read a" },
      {
        role: "project",
        content: "finished",
        toolCallResults: [{
          id: "call-1",
          name: "read_file",
          arguments: "{\"path\":\"a\"}",
          result: "file body",
        }],
      },
    ];

    const result = reconcileAgentHostTurns(existing, turns, "host-1");

    expect(result.recoveredTurns).toBe(1);
    expect(result.messages).toHaveLength(2);
    expect(result.messages[1].agentHost).toEqual(turns[0].agentHost);
  });

  it("is idempotent after recovery metadata is persisted", () => {
    const turns = projectAgentHostTurns(completedEvents(), "host-1");
    const first = reconcileAgentHostTurns([{ role: "user", content: "read a" }], turns, "host-1");
    const second = reconcileAgentHostTurns(first.messages, turns, "host-1");

    expect(first.messages).toHaveLength(2);
    expect(second.messages).toEqual(first.messages);
    expect(second.recoveredTurns).toBe(0);
  });

  it("refreshes a live Host turn with its final cancellation receipts after restart", () => {
    const projected = projectAgentHostTurns([
      event({ type: "turn/started", payload: { turn: 1 } }, 1),
      event({ type: "tool/call", payload: {
        turn: 1, step: 1,
        call: { id: "call-1", name: "write_file", arguments: "{}" },
      } }, 2),
      event({ type: "tool/result", payload: {
        turn: 1, step: 1, callId: "call-1", name: "write_file", isError: true,
        recovery: "unknown-outcome",
        message: { id: "r1", role: "tool", createdAt: 3, content: [{ type: "text", text: "待核对" }] },
      } }, 3),
      event({ type: "turn/completed", payload: { turn: 1, reason: { kind: "aborted" } } }, 4),
    ], "host-1");
    const partial: Message = {
      role: "project", content: "",
      agentHost: { sessionId: "host-1", turn: 1, completedSeq: 1 },
      steps: [{ type: "tool_call", id: "call-1", name: "write_file", arguments: "{}", result: "", status: "running" }],
    };

    const reconciled = reconcileAgentHostTurns([partial], projected, "host-1");

    expect(reconciled.recoveredTurns).toBe(1);
    expect(reconciled.messages[0]).toMatchObject({
      agentHost: { completedSeq: 4, interrupted: true },
      steps: [{ type: "tool_call", recovery: "unknown-outcome", result: "待核对" }],
    });
  });

  it("turns an interrupted orphan event stream into a visible message", () => {
    const turns = projectAgentHostTurns([
      event({ type: "turn/started", payload: { turn: 3 } }, 20),
    ], "host-1");

    expect(turns).toHaveLength(1);
    expect(turns[0].message).toMatchObject({
      role: "project",
      content: "上一轮回复在应用退出前中断，未生成可恢复内容。",
      agentHost: {
        sessionId: "host-1",
        turn: 3,
        completedSeq: 20,
      },
    });
  });

  it("shows cancelled partial output while keeping it outside completed model messages", () => {
    const turns = projectAgentHostTurns([
      event({ type: "turn/started", payload: { turn: 4 } }, 1),
      event({ type: "user/message", payload: { turn: 4, step: 1, message: {
        id: "user-4", role: "user", createdAt: 1, content: [{ type: "text", text: "question" }],
      } } }, 2),
      event({ type: "assistant/attempt", payload: {
        turn: 4, step: 1, attemptId: "attempt-4", interrupted: true,
        stream: [
          { type: "reasoning-delta", text: "checking" },
          { type: "text-delta", text: "partial answer" },
        ],
      } }, 3),
      event({ type: "turn/completed", payload: { turn: 4, reason: { kind: "aborted", message: "stopped" } } }, 4),
    ], "host-1");

    expect(turns[0].message).toMatchObject({
      role: "project",
      content: "partial answer",
      reasoning: "checking",
      agentHost: { interrupted: true, completedSeq: 4 },
    });
  });
});

describe("Agent Host turn outline", () => {
  it("summarizes started turns with load-through seq and settled response only", () => {
    const outline = projectAgentHostTurnOutline([
      event({ type: "turn/started", payload: { turn: 2 } }, 1),
      event({ type: "user/message", payload: {
        turn: 2, step: 1,
        message: { id: "u1", role: "user", createdAt: 1, content: [
          { type: "text", text: "第一段很长的提问  ".repeat(10) },
        ] },
      } }, 2),
      event({ type: "assistant/message", payload: {
        turn: 2, step: 1,
        message: { id: "a1", role: "assistant", createdAt: 2, content: [
          { type: "reasoning", text: "secret reasoning" },
          { type: "text", text: "完成第二轮" },
        ] },
      } }, 3),
      event({ type: "turn/completed", payload: { turn: 2, reason: { kind: "completed" } } }, 4),
      event({ type: "turn/started", payload: { turn: 3 } }, 5),
      event({ type: "user/message", payload: {
        turn: 3, step: 1,
        message: { id: "u2", role: "user", createdAt: 5, content: [{ type: "text", text: "未完成提问" }] },
      } }, 6),
    ]);

    expect(outline).toEqual([
      {
        turn: 2,
        seq: 1,
        prompt: "第一段很长的提问 第一段很长的提问 第一段很长的提问 第一段很长的提问 第一段很长的提问 第一段很长的提问 第一段很长的提问 第一段很长的提问 第一段很长的提问…",
        response: "完成第二轮",
      },
      { turn: 3, seq: 5, prompt: "未完成提问", response: "" },
    ]);
    expect(JSON.stringify(outline)).not.toContain("secret reasoning");
  });

  it("uses the latest assistant text in the same turn and excludes tool results", () => {
    const outline = projectAgentHostTurnOutline([
      event({ type: "turn/started", payload: { turn: 1 } }, 1),
      event({ type: "tool/result", payload: {
        turn: 1, step: 1, callId: "c1", name: "read_file", isError: false,
        message: { id: "t1", role: "tool", createdAt: 1, content: [{ type: "text", text: "secret tool body" }] },
      } }, 2),
      event({ type: "assistant/message", payload: {
        turn: 1, step: 1,
        message: { id: "a1", role: "assistant", createdAt: 2, content: [{ type: "text", text: "中间草稿" }] },
      } }, 3),
      event({ type: "assistant/message", payload: {
        turn: 1, step: 2,
        message: { id: "a2", role: "assistant", createdAt: 3, content: [{ type: "text", text: "最终回答" }] },
      } }, 4),
      event({ type: "turn/completed", payload: { turn: 1, reason: { kind: "completed" } } }, 5),
    ]);

    expect(outline).toEqual([{ turn: 1, seq: 1, prompt: "", response: "最终回答" }]);
    expect(JSON.stringify(outline)).not.toContain("secret tool body");
  });
});

describe("projectAgentHostTurnPrefix", () => {
  it("rebuilds completed turn prompts and replies without tool body text", () => {
    const events = [
      event({ type: "turn/started", payload: { turn: 1 } }, 1),
      event({ type: "tool/result", payload: {
        turn: 1, step: 1, callId: "c1", name: "read_file", isError: false,
        message: { id: "t1", role: "tool", createdAt: 2, content: [{ type: "text", text: "secret tool body" }] },
      } }, 2),
      event({ type: "assistant/message", payload: {
        turn: 1, step: 1,
        message: { id: "a1", role: "assistant", createdAt: 3, content: [{ type: "text", text: "第一轮回答" }] },
      } }, 3),
      event({ type: "turn/completed", payload: { turn: 1, reason: { kind: "completed" } } }, 4),
      event({ type: "user/message", payload: {
        turn: 1, step: 1,
        message: { id: "u1", role: "user", createdAt: 1, content: [{ type: "text", text: "第一轮提问" }] },
      } }, 5),
      event({ type: "turn/started", payload: { turn: 2 } }, 6),
      event({ type: "user/message", payload: {
        turn: 2, step: 1,
        message: { id: "u2", role: "user", createdAt: 6, content: [{ type: "text", text: "第二轮提问" }] },
      } }, 7),
    ];

    const prefix = projectAgentHostTurnPrefix(events, 1);
    expect(prefix.map((message) => ({ role: message.role, content: message.content }))).toEqual([
      { role: "user", content: "第一轮提问" },
      { role: "project", content: "第一轮回答" },
    ]);
    expect(prefix[1]?.agentHost).toEqual({ sessionId: "host-prefix", turn: 1, completedSeq: 4 });
    expect(() => projectAgentHostTurnPrefix(events, 2)).toThrow("尚未结束");
    expect(JSON.stringify(projectAgentHostTurnOutline(events))).not.toContain("secret tool body");
  });
});
