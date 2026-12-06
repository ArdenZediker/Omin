import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  readAgentHostTurnOutlineWindow: vi.fn(),
  onForkFromOutline: vi.fn(),
}));

vi.mock("../app/agentHostRuntime", () => ({
  readAgentHostTurnOutlineWindow: mocks.readAgentHostTurnOutlineWindow,
}));

vi.mock("../app/sqliteStorage", () => ({
  readSqliteBackedValue: vi.fn(() => null),
  readSqliteBackedJson: vi.fn(() => []),
  saveSqliteBackedValue: vi.fn(),
}));

import { PromptDialogProvider } from "./PromptDialog";
import MainChatView from "./MainChatView";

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

describe("MainChatView 轮次大纲加载更多", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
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

    // Switch to the outline tab via the visible tab button.
    fireEvent.click(screen.getByText("轮次大纲"));

    await waitFor(() => expect(mocks.readAgentHostTurnOutlineWindow).toHaveBeenCalledOnce());
    await waitFor(() => {
      const labels = Array.from(document.querySelectorAll(".chat-topic-panel__item"))
        .map((node) => node.textContent ?? "");
      expect(labels.some((label) => label.includes("#1 第一轮"))).toBe(true);
      expect(labels.some((label) => label.includes("#2 第二轮"))).toBe(true);
    });

    const more = await screen.findByText("加载更多轮次");
    fireEvent.click(more.closest("button")!);

    await waitFor(() =>
      expect(mocks.readAgentHostTurnOutlineWindow).toHaveBeenNthCalledWith(
        2,
        "session-1",
        { afterTurnSeq: 4 },
      ),
    );
    await waitFor(() => {
      const labels = Array.from(document.querySelectorAll(".chat-topic-panel__item"))
        .map((node) => node.textContent ?? "");
      expect(labels.some((label) => label.includes("#1 第一轮"))).toBe(true);
      expect(labels.some((label) => label.includes("#2 第二轮"))).toBe(true);
      expect(labels.some((label) => label.includes("#3 第三轮"))).toBe(true);
    });
    expect(screen.queryByText("加载更多轮次")).toBeNull();
  });
});
