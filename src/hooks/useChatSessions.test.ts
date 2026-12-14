import { renderHook, act } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { mergePersonaFields } from "../chat/storage";
import { useChatSessions } from "./useChatSessions";
import { requestConfirmation } from "../chat/confirmationGate";

vi.mock("../chat/storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../chat/storage")>();
  return {
    ...actual,
    mergePersonaFields: vi.fn(async () => ["longTermMemory"]),
  };
});

// 删除会话要过破坏性确认门；测试里直接放行，否则会走「无监听器默认拒绝」分支。
vi.mock("../chat/confirmationGate", () => ({
  requestConfirmation: vi.fn(async () => true),
}));

describe("useChatSessions", () => {
  it("discards an unsent draft when selecting another conversation without confirmation", () => {
    const { result } = renderHook(() => useChatSessions({ persist: false }));
    let savedId = "";
    let draftId = "";
    act(() => { savedId = result.current.createSessionFromMessages([{ role: "user", content: "已发送" }]).id; });
    act(() => { draftId = result.current.createSessionFromMessages([], undefined, undefined, { draft: true }).id; });

    expect(result.current.activeChatId).toBe(draftId);
    expect(result.current.getChatSessionById(draftId)).not.toBeNull();
    vi.mocked(requestConfirmation).mockClear();
    act(() => { result.current.selectChatSession(savedId); });

    expect(result.current.getChatSessionById(draftId)).toBeNull();
    expect(result.current.chatSessions.map((session) => session.id)).toEqual([savedId]);
    expect(result.current.messages).toEqual([{ role: "user", content: "已发送" }]);
    expect(requestConfirmation).not.toHaveBeenCalled();
  });

  it("discards unsent drafts when changing spaces or starting another new conversation", () => {
    const { result } = renderHook(() => useChatSessions({ persist: false }));
    let firstId = "";
    let secondId = "";
    let projectId = "";
    act(() => { projectId = result.current.createCustomProjectProfile("另一个空间", { activate: false }).id; });
    act(() => { firstId = result.current.createSessionFromMessages([], undefined, undefined, { draft: true }).id; });
    act(() => { secondId = result.current.createSessionFromMessages([], undefined, undefined, { draft: true }).id; });

    expect(result.current.getChatSessionById(firstId)).toBeNull();
    expect(result.current.getChatSessionById(secondId)).not.toBeNull();
    act(() => { result.current.selectProject(projectId); });
    expect(result.current.getChatSessionById(secondId)).toBeNull();
    expect(result.current.activeProjectId).toBe(projectId);
    expect(result.current.activeChatId).toBeNull();
  });

  it("discards the empty draft when leaving the chat page", () => {
    const { result, rerender } = renderHook(({ visible }) =>
      useChatSessions({ persist: false, isChatVisible: visible }), { initialProps: { visible: true } });
    let draftId = "";
    act(() => { draftId = result.current.createSessionFromMessages([], undefined, undefined, { draft: true }).id; });
    rerender({ visible: false });

    expect(result.current.getChatSessionById(draftId)).toBeNull();
    expect(result.current.activeChatId).toBeNull();
    expect(result.current.messages).toEqual([]);
  });

  it("retains a draft after a message is sent even if its messages are later cleared", () => {
    const { result } = renderHook(() => useChatSessions({ persist: false }));
    let draftId = "";
    act(() => { draftId = result.current.createSessionFromMessages([], undefined, undefined, { draft: true }).id; });
    act(() => { result.current.updateChatSessionMessages(draftId, [{ role: "user", content: "开始对话" }]); });
    act(() => { result.current.updateChatSessionMessages(draftId, []); });
    act(() => { result.current.resetActiveChat(); });

    expect(result.current.getChatSessionById(draftId)).not.toBeNull();
  });

  it("retains empty background and scheduled sessions when leaving the chat page", () => {
    const { result, rerender } = renderHook(({ visible }) =>
      useChatSessions({ persist: false, isChatVisible: visible }), { initialProps: { visible: true } });
    let backgroundId = "";
    let scheduledId = "";
    act(() => {
      backgroundId = result.current.createDetachedSession(result.current.activeProjectId, "后台运行").id;
      scheduledId = result.current.createSessionFromMessages([]).id;
    });
    rerender({ visible: false });

    expect(result.current.getChatSessionById(backgroundId)).not.toBeNull();
    expect(result.current.getChatSessionById(scheduledId)).not.toBeNull();
  });

  it("creates a session that is immediately available to imperative lookups", () => {
    const { result } = renderHook(() => useChatSessions({ persist: false }));
    let sessionId = "";

    act(() => {
      sessionId = result.current.createSessionFromMessages([]).id;
      expect(result.current.getChatSessionById(sessionId)).toMatchObject({ id: sessionId, messages: [] });
    });

    expect(result.current.getChatSessionById(sessionId)).toMatchObject({ id: sessionId, messages: [] });
  });

  it("创建会话时固化项目工作目录，避免历史会话目录随活动项目漂移", () => {
    const { result } = renderHook(() => useChatSessions({ persist: false }));
    let sessionId = "";
    let projectId = "";

    act(() => {
      const project = result.current.projects[0];
      projectId = project.id;
      result.current.setProjects([
        ...result.current.projects.filter((entry) => entry.id !== project.id),
        { ...project, workspacePath: "D:/session-project" },
      ]);
    });

    act(() => {
      sessionId = result.current.createSessionFromMessages([{ role: "user", content: "固化目录" }], projectId).id;
    });

    expect(result.current.getChatSessionById(sessionId)?.workspacePath).toBe("D:/session-project");
  });

  it("会话没有项目目录时回退到全局默认工作目录", () => {
    const basicSettingsKey = "omni_basic_settings";
    const previousRaw = window.localStorage.getItem(basicSettingsKey);
    window.localStorage.setItem(basicSettingsKey, JSON.stringify({ defaultWorkspacePath: "D:/global-workspace" }));

    try {
      const { result } = renderHook(() => useChatSessions({ persist: false }));
      let sessionId = "";
      act(() => {
        result.current.setProjects([]);
        sessionId = result.current.createDetachedSession("detached-project", "后台任务").id;
      });
      expect(result.current.getChatSessionById(sessionId)?.workspacePath).toBe("D:/global-workspace");
    } finally {
      if (previousRaw === null) {
        window.localStorage.removeItem(basicSettingsKey);
      } else {
        window.localStorage.setItem(basicSettingsKey, previousRaw);
      }
    }
  });

  it("同一事件内连续调用 updateChatSessionMessages 应基于最新状态链式叠加，而不是相互覆盖", () => {
    const { result } = renderHook(() => useChatSessions({ persist: false }));

    act(() => {
      result.current.createSessionFromMessages([{ role: "user", content: "hi" }]);
    });

    const sessionId = result.current.activeChatId;
    expect(sessionId).not.toBeNull();
    if (!sessionId) {
      throw new Error("会话创建失败：activeChatId 为空");
    }

    // 模拟流式期间工具调用：同一事件内先追加 running 步骤，再追加完成步骤
    act(() => {
      result.current.updateChatSessionMessages(sessionId, (messages) => {
        const last = messages[messages.length - 1];
        if (last.role !== "project") {
          return [...messages, { role: "project", content: "", steps: [] }];
        }
        return messages;
      });

      result.current.updateChatSessionMessages(sessionId, (messages) => {
        const last = messages[messages.length - 1];
        if (last.role !== "project") return messages;
        return [
          ...messages.slice(0, -1),
          {
            ...last,
            steps: [{ type: "tool_call" as const, name: "read_file", arguments: '{"path":"a.md"}', result: "", status: "running" as const }],
          },
        ];
      });

      result.current.updateChatSessionMessages(sessionId, (messages) => {
        const last = messages[messages.length - 1];
        if (last.role !== "project" || !last.steps) return messages;
        return [
          ...messages.slice(0, -1),
          {
            ...last,
            steps: last.steps.map((step) =>
              step.type === "tool_call" && step.name === "read_file"
                ? { type: "tool_call" as const, name: "read_file", arguments: step.arguments, result: "文件内容" }
                : step
            ),
          },
        ];
      });
    });

    const session = result.current.chatSessions.find((s) => s.id === sessionId);
    expect(session).toBeDefined();
    const lastMessage = session!.messages[session!.messages.length - 1];
    expect(lastMessage.role).toBe("project");
    expect(lastMessage.steps).toHaveLength(1);
    expect(lastMessage.steps?.[0]).toMatchObject({
      type: "tool_call",
      name: "read_file",
      result: "文件内容",
    });
    // 关键断言：status 不是 running/interrupted，说明链式更新成功，没有因旧 ref 覆盖导致 running 残留
    expect((lastMessage.steps?.[0] as { status?: string }).status).toBeUndefined();
  });

  it("会话不存在时 updateChatSessionMessages 不得凭空重建会话（复活路径之一）", () => {
    const { result } = renderHook(() => useChatSessions({ persist: false }));

    act(() => {
      result.current.createSessionFromMessages([{ role: "user", content: "hi" }]);
    });
    const sessionId = result.current.activeChatId;
    expect(sessionId).not.toBeNull();
    if (!sessionId) throw new Error("会话创建失败：activeChatId 为空");

    // 模拟「删除后仍有在飞的流式回调」：先删掉会话，再让回调写入。
    act(() => {
      result.current.setChatSessions([]);
    });
    act(() => {
      result.current.updateChatSessionMessages(sessionId, (messages) => [
        ...messages,
        { role: "project", content: "迟到的流式内容" },
      ]);
    });

    expect(result.current.chatSessions.find((session) => session.id === sessionId)).toBeUndefined();
    expect(result.current.chatSessions).toHaveLength(0);
  });

  it("没有项目时仍保存会话摘要，并且不创建项目记忆", () => {
    const { result } = renderHook(() => useChatSessions({ persist: false }));
    let sessionId = "";

    act(() => {
      sessionId = result.current.createSessionFromMessages([{ role: "user", content: "继续这个话题" }]).id;
      result.current.setProjects([]);
    });
    act(() => {
      result.current.commitConversationContext(sessionId, [
        { role: "user", content: "继续这个话题" },
        { role: "project", content: "这是回答" },
      ], {
        content: "这是回答",
        suggestedSummary: { title: "话题进展", summary: "已讨论到回答内容" },
        suggestedMemories: [{ content: "用户偏好中文", reason: "稳定偏好" }],
      } as never);
    });

    expect(result.current.getRelatedContextForProject("已讨论到回答内容").summaries).toContainEqual(expect.objectContaining({
      sessionId,
      projectId: null,
      title: "话题进展",
      summary: "已讨论到回答内容",
    }));
  });

  it("项目记忆范围关闭时仍更新会话摘要，但不写入自动记忆", () => {
    const { result } = renderHook(() => useChatSessions({ persist: false }));
    let sessionId = "";
    act(() => {
      sessionId = result.current.createSessionFromMessages([{ role: "user", content: "继续项目工作" }]).id;
    });
    const project = result.current.projects[0];

    act(() => {
      result.current.setProjects([{ ...project, memoryScope: "off" }]);
    });
    act(() => {
      result.current.commitConversationContext(sessionId, [
        { role: "user", content: "继续项目工作" },
        { role: "project", content: "回答" },
      ], {
        content: "回答",
        suggestedSummary: { summary: "项目会话摘要" },
        suggestedMemories: [{ content: "项目内部约定", reason: null }],
      } as never);
    });

    act(() => {
      result.current.setProjects([{ ...project, memoryScope: "session" }]);
    });
    const context = result.current.getRelatedContextForProject("项目会话摘要");
    expect(context.summaries).toContainEqual(expect.objectContaining({ summary: "项目会话摘要" }));
    expect(result.current.getProjectMemories(project.id)).toHaveLength(0);
  });

  it("owner 提交会话时增量合并高置信度长期偏好", () => {
    vi.mocked(mergePersonaFields).mockClear();
    const { result } = renderHook(() => useChatSessions({ persist: false, role: "owner" }));
    let sessionId = "";
    act(() => {
      sessionId = result.current.createSessionFromMessages([{ role: "user", content: "记住我偏好" }]).id;
    });

    act(() => {
      result.current.commitConversationContext(sessionId, [
        { role: "user", content: "记住我偏好" },
        { role: "project", content: "好的" },
      ], {
        content: "好的",
        suggestedPersonaUpdates: [{
          field: "longTermMemory",
          content: "偏好中文回复",
          confidence: 0.9,
        }],
      } as never);
    });

    expect(mergePersonaFields).toHaveBeenCalledWith([{
      field: "longTermMemory",
      content: "偏好中文回复",
    }]);
  });
});
