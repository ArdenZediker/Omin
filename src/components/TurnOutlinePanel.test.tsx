import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  readAgentHostTurnOutlineWindow: vi.fn(),
  readAgentHostTurnPrefix: vi.fn(),
  onForkFromOutline: vi.fn(),
}));

vi.mock("../app/agentHostRuntime", () => ({
  readAgentHostTurnOutlineWindow: mocks.readAgentHostTurnOutlineWindow,
  readAgentHostTurnPrefix: mocks.readAgentHostTurnPrefix,
}));

vi.mock("../app/sqliteStorage", () => ({
  readSqliteBackedValue: vi.fn(() => null),
  readSqliteBackedJson: vi.fn(() => []),
  saveSqliteBackedValue: vi.fn(),
}));

import { PromptDialogProvider } from "./PromptDialog";
import MainChatView from "./MainChatView";
import { DEFAULT_PROJECT_ID } from "../chat/storage";
import type { ChatSession } from "../chat/types";

globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

function baseProps(): Parameters<typeof MainChatView>[0] {
  return {
    activeProject: null,
    activeProjectId: "",
    activeChatId: "session-1",
    activeSession: null,
    projects: [],
    availableModels: [],
    currentModel: "model-1",
    editingMessageIndex: null,
    emptyChatStarters: [],
    error: null,
    groupedChatSessions: [],
    chatSessions: [],
    hasModels: true,
    inputDraft: "",
    inputDraftImages: [],
    inputDraftAttachments: [],
    inputDraftKey: 0,
    inputFocusKey: 0,
    inputDraftScopeKey: "session-1",
    executionModel: "model-1",
    isLoading: false,
    isStreaming: false,
    relatedContext: { summaries: [], memories: [] },
    projectMemories: [],
    messages: [],
    messagesScrollRef: { current: null },
    omniIconSrc: "",
    openChatMenu: null,
    onCancelEditUserMessage: vi.fn(),
    onClearChat: vi.fn(),
    onCopyMessage: vi.fn(),
    onCreateCustomProject: vi.fn(),
    onAddProjectMemory: vi.fn(),
    onClearProjectMemories: vi.fn(),
    onDeleteProjectMemory: vi.fn(),
    onUpdateProjectMemory: vi.fn(),
    onDeleteChat: vi.fn(),
    onDraftChange: vi.fn(),
    onEditUserMessage: vi.fn(),
    onModelChange: vi.fn(),
    onNewChat: vi.fn(),
    onNewChatInProject: vi.fn(),
    onRegenerateMessage: vi.fn(),
    onReplaceSessionMessages: vi.fn(),
    onRenameChat: vi.fn(),
    onSelectProject: vi.fn(),
    onSelectChat: vi.fn(),
    onUpdateProject: vi.fn(),
    onSend: vi.fn(),
    onSetOpenChatMenu: vi.fn(),
    onSettingsOpen: vi.fn(),
    onShareChat: vi.fn(),
    onStop: vi.fn(),
    onSubmitEditedUserMessage: vi.fn(),
    onToggleFavoriteChat: vi.fn(),
    onTogglePinChat: vi.fn(),
    onForkFromOutline: mocks.onForkFromOutline,
    onUsePromptDraft: vi.fn(),
    onOpenKnowledge: vi.fn(),
    onOpenScheduledTasks: vi.fn(),
    loadingSessionIds: [],
    taskHistory: [],
  } as unknown as Parameters<typeof MainChatView>[0];
}

describe("MainChatView 会话操作菜单", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.readAgentHostTurnOutlineWindow.mockResolvedValue({ turns: [], hasMore: false });
  });

  it.each([DEFAULT_PROJECT_ID, "space-1"])("renames a session in %s without selecting or deleting it", async (projectId) => {
    const props = baseProps();
    const session = { id: "session-1", projectId, title: "待改名会话", messages: [], createdAt: 1, updatedAt: 1 } as unknown as ChatSession;
    props.chatSessions = [session];
    props.projects = [{
      id: "space-1", kind: "custom", title: "研究空间", description: "", workspacePath: "D:/workspace",
      allowedToolIds: [], allowedSkillIds: [], memoryScope: "project", createdAt: 1, updatedAt: 1,
    }];
    render(<PromptDialogProvider><MainChatView {...props} /></PromptDialogProvider>);
    if (projectId === "space-1") fireEvent.click(document.querySelector(".chat-history-panel__space-head")!);
    const trigger = screen.getByRole("button", { name: "更多操作：待改名会话" });
    fireEvent.click(trigger);
    expect(screen.queryByRole("menuitem", { name: "立即运行" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "重命名" }));
    expect(props.onRenameChat).toHaveBeenCalledWith(session);
    expect(props.onSelectChat).not.toHaveBeenCalled();
    expect(props.onDeleteChat).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: "置顶" }));
    expect(props.onTogglePinChat).toHaveBeenCalledWith(session);
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: "删除会话" }));
    expect(props.onDeleteChat).toHaveBeenCalledWith(session);
    await waitFor(() => expect(mocks.readAgentHostTurnOutlineWindow).toHaveBeenCalled());
  });
});

describe("MainChatView 定时任务菜单", () => {
  it("routes scheduled session actions to the task without renaming or deleting its chat", async () => {
    mocks.readAgentHostTurnOutlineWindow.mockResolvedValue({ turns: [], hasMore: false });
    const props = baseProps();
    const session = { id: "session-1", projectId: DEFAULT_PROJECT_ID, title: "每日日报", messages: [], createdAt: 1, updatedAt: 1 } as unknown as ChatSession;
    props.chatSessions = [session];
    props.scheduledTasks = [{ id: "daily", title: "每日日报", sessionId: session.id, prompt: "汇总日报", cron: "0 9 * * *", target: "session", enabled: true, createdAt: 1, updatedAt: 1 }];
    props.onScheduledTaskAction = vi.fn();
    render(<PromptDialogProvider><MainChatView {...props} /></PromptDialogProvider>);
    const trigger = screen.getByRole("button", { name: "更多操作：每日日报" });
    fireEvent.click(trigger);
    expect(screen.queryByRole("menuitem", { name: "重命名" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "编辑" }));
    expect(props.onScheduledTaskAction).toHaveBeenCalledWith("daily", "edit");
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: "删除" }));
    expect(props.onScheduledTaskAction).toHaveBeenCalledWith("daily", "delete");
    expect(props.onDeleteChat).not.toHaveBeenCalled();
    expect(props.onRenameChat).not.toHaveBeenCalled();
    await waitFor(() => expect(mocks.readAgentHostTurnOutlineWindow).toHaveBeenCalled());
  });
});

describe("MainChatView 消息引用", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    HTMLElement.prototype.scrollIntoView = vi.fn();
    mocks.readAgentHostTurnOutlineWindow.mockResolvedValue({ turns: [], hasMore: false });
  });

  it("shows the actual reply, marks its source and lets the card reveal or remove it", async () => {
    const props = baseProps();
    props.messages = [{ role: "user", content: "你好" }, { role: "project", content: "你好！有什么需要我帮你处理的？" }];
    render(<PromptDialogProvider><MainChatView {...props} /></PromptDialogProvider>);
    fireEvent.click(screen.getAllByRole("button", { name: "引用该消息" })[1]);
    expect(screen.getByRole("button", { name: "取消引用该消息", pressed: true })).toBeInTheDocument();
    const card = screen.getByRole("button", { name: "定位原消息：你好！有什么需要我帮你处理的？" });
    expect(card).toHaveTextContent("引用助手回复当前对话");
    expect(card).toHaveTextContent("你好！有什么需要我帮你处理的？");
    fireEvent.click(card);
    expect(document.querySelector('[data-message-index="1"]')).toHaveClass("chat-message--pulse-highlight");
    expect(HTMLElement.prototype.scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "center" });
    fireEvent.click(screen.getByRole("button", { name: "移除历史消息引用" }));
    expect(screen.queryByRole("button", { name: /定位原消息/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "取消引用该消息" })).not.toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: "引用该消息" })[1]);
    fireEvent.click(screen.getByRole("button", { name: "取消引用该消息" }));
    expect(screen.queryByRole("button", { name: /定位原消息/ })).not.toBeInTheDocument();
    await waitFor(() => expect(mocks.readAgentHostTurnOutlineWindow).toHaveBeenCalled());
  });

  it("waits for the referenced session before highlighting a message with the same index", async () => {
    const props = baseProps();
    props.messages = [
      { role: "user", content: "当前会话的第一条消息" },
      { role: "user", content: "继续这个方案", sessionMessageReferences: [{
        sessionId: "other-session", sessionTitle: "架构讨论", messageIndex: 0, role: "project", excerpt: "先按模块拆分 API",
      }] },
    ];
    const view = render(<PromptDialogProvider><MainChatView {...props} /></PromptDialogProvider>);
    fireEvent.click(screen.getByRole("button", { name: "定位原消息：先按模块拆分 API" }));
    expect(props.onSelectChat).toHaveBeenCalledWith("other-session");
    expect(document.querySelector('[data-message-index="0"]')).not.toHaveClass("chat-message--pulse-highlight");
    view.rerender(<PromptDialogProvider><MainChatView {...props} activeChatId="other-session" messages={[{ role: "project", content: "先按模块拆分 API" }]} /></PromptDialogProvider>);
    await waitFor(() => expect(document.querySelector('[data-message-index="0"]')).toHaveClass("chat-message--pulse-highlight"));
  });
});

describe("MainChatView 对话轮次导航", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    HTMLElement.prototype.scrollIntoView = vi.fn();
    mocks.readAgentHostTurnOutlineWindow.mockReset();
    Object.defineProperty(globalThis.window, "innerWidth", {
      configurable: true,
      value: 1440,
    });
    mocks.readAgentHostTurnOutlineWindow
      .mockResolvedValueOnce({
        hostSessionId: "host-1",
        turns: [
          { turn: 1, seq: 1, prompt: "第一轮", response: "回复一" },
          { turn: 2, seq: 4, prompt: "第二轮", response: "回复二" },
        ],
        hasMore: true,
        lastTurnSeq: 4,
      })
      .mockResolvedValueOnce({
        hostSessionId: "host-1",
        turns: [{ turn: 3, seq: 7, prompt: "第三轮", response: "回复三" }],
        hasMore: false,
        lastTurnSeq: 7,
      });
  });

  it("loads the next paged window without resetting loaded turns", async () => {
    render(
      <PromptDialogProvider>
        <MainChatView {...baseProps()} />
      </PromptDialogProvider>,
    );

    await waitFor(() => expect(mocks.readAgentHostTurnOutlineWindow).toHaveBeenCalledOnce());
    await waitFor(() => {
      const labels = Array.from(document.querySelectorAll(".main-chat-turn-rail__item"))
        .map((node) => node.textContent ?? "");
      expect(labels).toEqual(["第 1 轮", "第 2 轮"]);
    });

    const more = await screen.findByText("更多");
    fireEvent.click(more);

    await waitFor(() =>
      expect(mocks.readAgentHostTurnOutlineWindow).toHaveBeenNthCalledWith(
        2,
        "session-1",
        { afterTurnSeq: 4 },
      ),
    );
    await waitFor(() => {
      const labels = Array.from(document.querySelectorAll(".main-chat-turn-rail__item"))
        .map((node) => node.textContent ?? "");
      expect(labels).toEqual(["第 1 轮", "第 2 轮", "第 3 轮"]);
    });
    expect(screen.queryByText("加载更多轮次")).toBeNull();
    expect(document.querySelector(".main-chat-turn-rail__fork")).toBeNull();
    expect(screen.queryByRole("button", { name: "向上滚动" })).toBeNull();
    expect(screen.queryByRole("button", { name: "向下滚动" })).toBeNull();
  });

  it("adds a new question immediately and updates its response without polling the outline", async () => {
    const props = baseProps();
    const view = render(<PromptDialogProvider><MainChatView {...props} /></PromptDialogProvider>);
    await screen.findByRole("button", { name: "第 2 轮" });
    fireEvent.click(screen.getByText("更多"));
    await screen.findByRole("button", { name: "第 3 轮" });
    const messages = [{ role: "user" as const, content: "新的第四轮提问" }];
    view.rerender(
      <PromptDialogProvider><MainChatView {...props} messages={messages} isLoading /></PromptDialogProvider>,
    );
    const marker = screen.getByRole("button", { name: "第 4 轮" });
    expect(screen.getByRole("button", { name: "第 1 轮" })).toBeTruthy();
    fireEvent.mouseEnter(marker.parentElement!);
    expect(screen.getByRole("tooltip").textContent).toContain("新的第四轮提问");
    expect(screen.getByRole("tooltip").textContent).not.toContain("回复生成中");
    view.rerender(
      <PromptDialogProvider>
        <MainChatView {...props} messages={[...messages, { role: "project", content: "正在输出的回复" }]} isStreaming />
      </PromptDialogProvider>,
    );
    expect(screen.getByRole("tooltip").textContent).toContain("正在输出的回复");
    view.rerender(
      <PromptDialogProvider>
        <MainChatView {...props} messages={[...messages, {
          role: "project", content: "第四轮最终回复",
          agentHost: { sessionId: "host-1", turn: 4, completedSeq: 15 },
        }]} />
      </PromptDialogProvider>,
    );
    expect(screen.getAllByRole("button", { name: "第 4 轮" })).toHaveLength(1);
    expect(screen.getByRole("tooltip").textContent).toContain("第四轮最终回复");
    expect(mocks.readAgentHostTurnOutlineWindow).toHaveBeenCalledTimes(2);
    const question = document.querySelector<HTMLElement>('[data-message-index="0"]')!;
    fireEvent.click(screen.getByRole("button", { name: "第 4 轮" }));
    expect(question.scrollIntoView).toHaveBeenCalled();
    expect(mocks.readAgentHostTurnPrefix).not.toHaveBeenCalled();
  });

  it("keeps a live question visible when the initial historical outline arrives later", async () => {
    const props = baseProps();
    let resolvePending!: (page: unknown) => void;
    mocks.readAgentHostTurnOutlineWindow.mockReset()
      .mockImplementationOnce(() => new Promise((resolve) => { resolvePending = resolve; }));
    render(
      <PromptDialogProvider>
        <MainChatView {...props} messages={[
          { role: "user", content: "第一轮实时提问" },
          { role: "project", content: "实时回复" },
        ]} isStreaming />
      </PromptDialogProvider>,
    );
    const marker = screen.getByRole("button", { name: "第 1 轮" });
    fireEvent.mouseEnter(marker.parentElement!);
    expect(screen.getByRole("tooltip").textContent).toContain("实时回复");
    await act(async () => {
      resolvePending({ hostSessionId: "host-1", turns: [], hasMore: false, lastTurnSeq: null });
    });
    expect(screen.getByRole("button", { name: "第 1 轮" })).toBeTruthy();
    expect(mocks.readAgentHostTurnOutlineWindow).toHaveBeenCalledOnce();
  });

  it("ignores an old session's outline when switching chats during a request", async () => {
    const props = baseProps();
    let resolvePending!: (page: unknown) => void;
    mocks.readAgentHostTurnOutlineWindow.mockReset()
      .mockImplementationOnce(() => new Promise((resolve) => { resolvePending = resolve; }))
      .mockResolvedValue({
        hostSessionId: "host-2", turns: [{ turn: 8, seq: 20, prompt: "新会话", response: "新回复" }],
        hasMore: false, lastTurnSeq: 20,
      });
    const view = render(<PromptDialogProvider><MainChatView {...props} /></PromptDialogProvider>);
    view.rerender(
      <PromptDialogProvider><MainChatView {...props} activeChatId="session-2" /></PromptDialogProvider>,
    );
    await screen.findByRole("button", { name: "第 8 轮" });
    await act(async () => {
      resolvePending({
        hostSessionId: "host-1", turns: [{ turn: 1, seq: 1, prompt: "旧会话", response: "旧回复" }],
        hasMore: false, lastTurnSeq: 1,
      });
    });
    expect(screen.getByRole("button", { name: "第 8 轮" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "第 1 轮" })).toBeNull();
  });

  it("uses the loaded Host reply when its outline response is still empty", async () => {
    const props = baseProps();
    mocks.readAgentHostTurnOutlineWindow.mockReset().mockResolvedValue({
      hostSessionId: "host-1", turns: [{ turn: 1, seq: 1, prompt: "第一轮", response: "" }],
      hasMore: false, lastTurnSeq: 1,
    });
    const view = render(<PromptDialogProvider><MainChatView {...props} /></PromptDialogProvider>);
    const marker = await screen.findByRole("button", { name: "第 1 轮" });
    fireEvent.mouseEnter(marker.parentElement!);
    view.rerender(
      <PromptDialogProvider>
        <MainChatView {...props} messages={[
          { role: "user", content: "第一轮" },
          { role: "project", content: "当前已加载回复", agentHost: { sessionId: "host-1", turn: 1, completedSeq: 4 } },
        ]} />
      </PromptDialogProvider>,
    );
    expect(screen.getByRole("tooltip").textContent).toContain("当前已加载回复");
    expect(screen.getByRole("tooltip").textContent).not.toContain("回复生成中");
  });

  it("anchors the preview to its marker outside transformed containers and closes it on scrolling", async () => {
    render(
      <PromptDialogProvider>
        <MainChatView {...baseProps()} />
      </PromptDialogProvider>,
    );

    const marker = await screen.findByRole("button", { name: "第 1 轮" });
    const originalGetBounds = HTMLElement.prototype.getBoundingClientRect;
    const getBounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === marker || this === marker.parentElement) {
        return { top: 400, bottom: 414, left: 20, right: 36, width: 16, height: 14 } as DOMRect;
      }
      if (this.classList.contains("main-chat-turn-rail__preview")) {
        return { top: 0, bottom: 120, left: 0, right: 320, width: 320, height: 120 } as DOMRect;
      }
      return originalGetBounds.call(this);
    });

    try {
      fireEvent.mouseEnter(marker.parentElement!);
      const preview = screen.getByRole("tooltip");
      expect(preview.parentElement).toBe(document.body);
      expect(preview.style.left).toBe("48px");
      expect(preview.style.top).toBe("347px");
      expect(preview.textContent).toContain("第一轮");
      expect(preview.textContent).toContain("回复一");

      fireEvent.scroll(document.querySelector(".main-chat-turn-rail__markers")!);
      expect(screen.queryByRole("tooltip")).toBeNull();
      fireEvent.focus(marker);
      expect(screen.getByRole("tooltip").style.top).toBe("347px");
      fireEvent.keyDown(marker, { key: "Escape" });
      expect(screen.queryByRole("tooltip")).toBeNull();
    } finally {
      getBounds.mockRestore();
    }
  });

  it("restores an unloaded turn without dropping later replies", async () => {
    const onReplaceSessionMessages = vi.fn();
    render(
      <PromptDialogProvider>
        <MainChatView
          {...baseProps()}
          onReplaceSessionMessages={onReplaceSessionMessages}
          messages={[
            {
              role: "project",
              content: "第 2 轮回复",
              agentHost: { sessionId: "host-1", turn: 2, completedSeq: 4 },
            },
          ]}
        />
      </PromptDialogProvider>,
    );

    await waitFor(() => expect(mocks.readAgentHostTurnOutlineWindow).toHaveBeenCalledOnce());
    mocks.readAgentHostTurnPrefix.mockResolvedValue([
      { role: "user", content: "第一轮" },
      {
        role: "project",
        content: "第 1 轮回复",
        agentHost: { sessionId: "host-1", turn: 1, completedSeq: 1 },
      },
    ]);
    fireEvent.click(document.querySelector<HTMLButtonElement>(".main-chat-turn-rail__jump")!);

    await waitFor(() => expect(onReplaceSessionMessages).toHaveBeenCalledWith([
      { role: "user", content: "第一轮" },
      {
        role: "project",
        content: "第 1 轮回复",
        agentHost: { sessionId: "host-1", turn: 1, completedSeq: 1 },
      },
      {
        role: "project",
        content: "第 2 轮回复",
        agentHost: { sessionId: "host-1", turn: 2, completedSeq: 4 },
      },
    ]));
  });

  it("creates a branch from the assistant message footer", async () => {
    render(
      <PromptDialogProvider>
        <MainChatView
          {...baseProps()}
          messages={[
            { role: "user", content: "第一轮" },
            {
              role: "project",
              content: "第 1 轮回复",
              agentHost: { sessionId: "host-1", turn: 1, completedSeq: 1 },
            },
          ]}
        />
      </PromptDialogProvider>,
    );

    await waitFor(() => expect(mocks.readAgentHostTurnOutlineWindow).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: "从此处分支" }));
    await waitFor(() => expect(mocks.onForkFromOutline).toHaveBeenCalledWith(
      "session-1",
      1,
      expect.arrayContaining([
        expect.objectContaining({ role: "user", content: "第一轮" }),
        expect.objectContaining({ role: "project", content: "第 1 轮回复" }),
      ]),
    ));
  });
});
