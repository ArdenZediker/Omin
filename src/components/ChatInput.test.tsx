import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import ChatInput from "./ChatInput";
import type { KnowledgeCollection } from "../chat/knowledgeTypes";
import { BUILTIN_SESSION_STATE_KEY } from "../chat/builtinCommandState";
import { modelRegistry } from "../adapters/registry";
import type { ExpertTeam } from "../plugins/expertTeams";
import { BASIC_SETTINGS_STORAGE_KEY } from "../app/constants";
import { clarificationStore } from "../chat/clarification";
import { invoke } from "@tauri-apps/api/core";
import { type SessionMessageReference } from "../chat/sessionMessageReference";

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tauri-apps/api/core")>(),
  invoke: vi.fn(),
}));

const knowledgeCollections: KnowledgeCollection[] = [
  {
    id: "collection-product",
    name: "产品知识库",
    description: "产品说明与使用规范",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  },
  {
    id: "collection-contract",
    name: "合同知识库",
    description: "合同模板与审阅规则",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  },
];

let draftScopeSeed = 0;

function renderChatInput(
  onSend = vi.fn(),
  experts: Parameters<typeof ChatInput>[0]["experts"] = [],
  currentModel?: string,
) {
  render(
    <ChatInput
      knowledgeCollections={knowledgeCollections}
      experts={experts}
      draftScopeKey={`permission-test-${++draftScopeSeed}`}
      currentModel={currentModel}
      onSend={onSend}
      isLoading={false}
      onStop={vi.fn()}
    />
  );
  return onSend;
}

describe("ChatInput", () => {
  beforeEach(() => {
    localStorage.removeItem(BUILTIN_SESSION_STATE_KEY);
    localStorage.removeItem(BASIC_SETTINGS_STORAGE_KEY);
  });

  it("routes path queries to workspace autocomplete and lets the keyboard select or dismiss results", async () => {
    const invokeMock = vi.mocked(invoke);
    invokeMock.mockResolvedValue([
      { path: "docs/my notes/plan a.md", isDir: false },
      { path: "docs/my notes/plan b.md", isDir: false },
      { path: "other/my notes/plan b.md", isDir: false },
    ]);
    const onSend = vi.fn();
    render(<ChatInput workspacePath="D:/repo" knowledgeCollections={knowledgeCollections} onSend={onSend} isLoading={false} onStop={vi.fn()} />);
    const textarea = screen.getByPlaceholderText("输入聊天内容...");
    const query = '看 @"docs/my notes/pl';
    fireEvent.change(textarea, { target: { value: query, selectionStart: query.length } });

    await screen.findByRole("listbox", { name: "引用工作区文件" });
    expect(invokeMock).toHaveBeenCalledWith("list_workspace_files", {
      projectPath: "D:/repo", glob: "docs/my notes/pl*", limit: 120,
    });
    expect(screen.getAllByRole("option")).toHaveLength(2);
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    expect(screen.getByRole("option", { name: /plan b\.md/, selected: true })).toBeInTheDocument();
    fireEvent.keyDown(textarea, { key: "Tab" });
    expect(textarea).toHaveValue('看 @"docs/my notes/plan b.md" ');
    expect(onSend).not.toHaveBeenCalled();

    const bareQuery = "看 @docs/";
    fireEvent.change(textarea, { target: { value: bareQuery, selectionStart: bareQuery.length } });
    await screen.findByRole("listbox", { name: "引用工作区文件" });
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(screen.queryByRole("listbox", { name: "引用工作区文件" })).not.toBeInTheDocument();
    expect(textarea).toHaveValue(bareQuery);
  });

  it("uses the composer seat for the current session’s question and restores the draft after submission", async () => {
    const onSend = vi.fn();
    const controller = new AbortController();
    const props = { onSend, onStop: vi.fn(), isLoading: true };
    const { rerender } = render(<ChatInput {...props} sessionId="chat-a" />);
    fireEvent.change(screen.getByPlaceholderText("输入聊天内容..."), { target: { value: "我的草稿" } });
    let pending!: ReturnType<typeof clarificationStore.request>;
    try {
      act(() => {
        pending = clarificationStore.request({
          sessionId: "chat-a", runId: 1, callId: "call-a",
          questions: [
            { id: "scope", question: "选哪个范围？", multiSelect: false, options: [{ label: "当前项目" }] },
            { id: "audience", question: "汇报给谁？", multiSelect: false, options: [] },
          ],
        }, controller.signal);
      });
      expect(screen.queryByPlaceholderText("输入聊天内容...")).not.toBeInTheDocument();
      rerender(<ChatInput {...props} sessionId="chat-b" />);
      expect(screen.queryByRole("form", { name: "选哪个范围？" })).not.toBeInTheDocument();
      rerender(<ChatInput {...props} sessionId="chat-a" />);
      expect(screen.getByRole("button", { name: "下一题" })).toBeDisabled();
      fireEvent.click(screen.getByRole("button", { name: "当前项目" }));
      fireEvent.click(screen.getByRole("button", { name: "下一题" }));
      fireEvent.change(screen.getByRole("textbox", { name: "输入你的回答" }), { target: { value: "管理层" } });
      fireEvent.click(screen.getByRole("button", { name: "提交回答" }));
      await expect(pending).resolves.toEqual({ answers: [
        { id: "scope", selected: ["当前项目"] },
        { id: "audience", selected: [], custom: "管理层" },
      ] });
      expect(screen.getByPlaceholderText("输入聊天内容...")).toHaveValue("我的草稿");
      expect(onSend).not.toHaveBeenCalled();
    } finally {
      act(() => controller.abort());
    }
  });

  it("点击编辑区右侧空白时仍然聚焦输入框", () => {
    renderChatInput();
    const textarea = screen.getByPlaceholderText("输入聊天内容...");
    const editor = textarea.closest(".chat-composer__editor-wrap");

    expect(editor).not.toBeNull();
    expect(textarea).not.toHaveFocus();
    fireEvent.pointerDown(editor!);
    expect(textarea).toHaveFocus();
  });

  it("首次显示输入区时权限和模型卡片保持关闭", () => {
    renderChatInput(vi.fn(), [], "gpt-4o");

    expect(screen.queryByText("操作确认")).not.toBeInTheDocument();
    expect(document.querySelector(".model-selector__dropdown")).not.toBeInTheDocument();
  });

  it("输入 / 时先显示 DSH 式添加与指令，再显示工具与技能", () => {
    renderChatInput();
    const textarea = screen.getByPlaceholderText("输入聊天内容...");

    fireEvent.change(textarea, {
      target: {
        value: "/",
        selectionStart: 1,
      },
    });

    expect(screen.getByRole("listbox", { name: "斜杠命令" })).toBeInTheDocument();
    expect(screen.getByText("添加")).toBeInTheDocument();
    expect(screen.getByText("指令")).toBeInTheDocument();
    expect(screen.getByText("工具")).toBeInTheDocument();
    expect(screen.getByText("技能")).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /\/目标/ })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /\/压缩/ })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /\/feedback/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /\/export(?!_)/ })).not.toBeInTheDocument();
    expect(screen.getByRole("option", { name: /\/read_file/ })).toBeInTheDocument();
    const options = screen.getAllByRole("option");
    expect(options.every((option) => option.querySelector(".chat-composer__suggestion-command-icon"))).toBe(true);

    const duplicateToolName = screen.getByRole("option", { name: /\/search_sessions/ });
    expect(duplicateToolName.querySelector(".chat-composer__suggestion-title")).not.toBeInTheDocument();

    const distinctSkillTitle = screen.getByRole("option", { name: /\/code-review/ });
    expect(distinctSkillTitle.querySelector(".chat-composer__suggestion-title")).toHaveTextContent("代码审查");
  });

  it("六个内置命令在斜杠菜单中显示中文命令名", () => {
    renderChatInput();
    const textarea = screen.getByPlaceholderText("输入聊天内容...");

    fireEvent.change(textarea, {
      target: { value: "/", selectionStart: 1 },
    });

    const builtins = [
      ["文件", "/file"],
      ["目标", "/goal"],
      ["计划", "/plan"],
      ["压缩", "/compact"],
      ["权限", "/permission"],
      ["模型", "/model"],
    ];

    for (const [title, command] of builtins) {
      const option = screen.getByRole("option", { name: new RegExp(`/${title}`) });
      expect(option).not.toHaveTextContent(command);
    }
  });

  it("选择中文指令后输入框使用同一中文命令", () => {
    renderChatInput();
    const textarea = screen.getByPlaceholderText("输入聊天内容...");

    fireEvent.change(textarea, {
      target: { value: "/", selectionStart: 1 },
    });
    fireEvent.click(screen.getByRole("option", { name: /\/目标/ }));

    expect(textarea).toHaveValue("/目标 ");
  });

  it("输入命令参数和输入法组词时保持命令颜色装饰", () => {
    renderChatInput();
    const textarea = screen.getByPlaceholderText("输入聊天内容...");

    fireEvent.change(textarea, {
      target: { value: "/goal ni'hao", selectionStart: 12 },
    });
    fireEvent.compositionStart(textarea);

    expect(textarea).toHaveClass("chat-composer__textarea--command-active");
    expect(document.querySelector(".chat-composer__command-highlight")).toHaveTextContent("/goal");

    fireEvent.compositionEnd(textarea);

    expect(textarea).toHaveClass("chat-composer__textarea--command-active");
    expect(document.querySelector(".chat-composer__command-highlight")).toHaveTextContent("/goal");
  });

  it("计划指令立即切换会话级计划模式，并在后续请求注入计划约束", async () => {
    const onSend = renderChatInput();
    const textarea = screen.getByPlaceholderText("输入聊天内容...");

    fireEvent.change(textarea, { target: { value: "/pl", selectionStart: 3 } });
    fireEvent.click(screen.getByRole("option", { name: /\/计划/ }));

    expect(screen.getByTitle("退出计划模式")).toHaveTextContent("计划模式");
    expect(textarea).toHaveValue("");

    fireEvent.change(textarea, { target: { value: "先给实施方案", selectionStart: 6 } });
    fireEvent.keyDown(textarea, { key: "Enter" });

    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    expect(onSend).toHaveBeenCalledWith(
      "先给实施方案",
      undefined,
      expect.objectContaining({
        hiddenContext: expect.stringContaining("【计划模式】"),
      }),
    );
  });

  it("直接输入 DSH 式中文命令别名也能执行", () => {
    renderChatInput();
    const textarea = screen.getByPlaceholderText("输入聊天内容...");

    fireEvent.change(textarea, { target: { value: "/计划", selectionStart: 3 } });
    expect(document.querySelector(".chat-composer__command-highlight")).toHaveTextContent("/计划");

    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(screen.getByTitle("退出计划模式")).toHaveTextContent("计划模式");
    expect(textarea).toHaveValue("");
  });

  it("权限指令直接打开现有权限面板", () => {
    renderChatInput();
    const textarea = screen.getByPlaceholderText("输入聊天内容...");

    fireEvent.change(textarea, { target: { value: "/per", selectionStart: 4 } });
    fireEvent.click(screen.getByRole("option", { name: /\/权限/ }));

    expect(screen.getByRole("menu", { name: "会话权限模式" })).toBeInTheDocument();
    expect(screen.getByRole("menuitemradio", { name: /仅可查看/ })).toBeInTheDocument();
    expect(screen.getByRole("menuitemradio", { name: /工作区内修改/ })).toBeInTheDocument();
    expect(screen.getByRole("menuitemradio", { name: /完全权限/ })).toBeInTheDocument();
    expect(textarea).toHaveValue("");
  });

  it("权限菜单展示三档模式，并同步新会话默认权限变化", () => {
    localStorage.setItem(BASIC_SETTINGS_STORAGE_KEY, JSON.stringify({ sandboxMode: "read-only" }));
    renderChatInput();

    fireEvent.click(screen.getByRole("button", { name: /仅可查看/ }));
    expect(screen.getByRole("menuitemradio", { name: /仅可查看/ })).toHaveAttribute("aria-checked", "true");

    const nextSettings = JSON.stringify({ sandboxMode: "workspace-write" });
    localStorage.setItem(BASIC_SETTINGS_STORAGE_KEY, nextSettings);
    fireEvent(window, new StorageEvent("storage", {
      key: BASIC_SETTINGS_STORAGE_KEY,
      newValue: nextSettings,
    }));

    expect(screen.getByRole("button", { name: /工作区内修改/ })).toBeInTheDocument();
  });

  it("压缩指令会调用真实压缩流程并替换当前会话消息", async () => {
    vi.spyOn(modelRegistry, "chat").mockResolvedValue({
      content: "较早的讨论已经完成，当前只保留最近问题继续推进。",
      model: "test-model",
    } as Awaited<ReturnType<typeof modelRegistry.chat>>);
    const onReplaceSessionMessages = vi.fn();
    render(
      <ChatInput
        sessionId="session-compact"
        currentModel="test-model"
        messages={[
          { role: "system", content: "system" },
          { role: "user", content: "较早需求" },
          { role: "assistant", content: "较早答复" },
          { role: "user", content: "最近问题" },
        ]}
        onReplaceSessionMessages={onReplaceSessionMessages}
        onSend={vi.fn()}
        isLoading={false}
        onStop={vi.fn()}
      />
    );
    const textarea = screen.getByPlaceholderText("输入聊天内容...");

    fireEvent.change(textarea, { target: { value: "/comp", selectionStart: 5 } });
    fireEvent.click(screen.getByRole("option", { name: /\/压缩/ }));

    await waitFor(() => expect(onReplaceSessionMessages).toHaveBeenCalledOnce());
    expect(onReplaceSessionMessages.mock.calls[0][0]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: "assistant", content: expect.stringContaining("【历史对话摘要】") }),
        expect.objectContaining({ role: "user", content: "最近问题" }),
      ]),
    );
  });

  it("目标指令持久化目标，并且不把命令本身发给模型", async () => {
    const onSend = renderChatInput();
    const textarea = screen.getByPlaceholderText("输入聊天内容...");

    fireEvent.change(textarea, {
      target: { value: "/goal 完成企业版发布", selectionStart: 19 },
    });
    fireEvent.keyDown(textarea, { key: "Enter" });

    expect(onSend).not.toHaveBeenCalled();
    await waitFor(() => expect(textarea).toHaveValue(""));
    expect(screen.getByText(/目标: 完成企业版发布/)).toBeInTheDocument();

    fireEvent.change(textarea, { target: { value: "下一步做什么", selectionStart: 6 } });
    fireEvent.keyDown(textarea, { key: "Enter" });

    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    expect(onSend).toHaveBeenCalledWith(
      "下一步做什么",
      undefined,
      expect.objectContaining({
        hiddenContext: expect.stringContaining("完成企业版发布"),
      }),
    );
  });

  it("斜杠查询只保留匹配项，并可用方向键与回车选择", () => {
    renderChatInput();
    const textarea = screen.getByPlaceholderText("输入聊天内容...");

    fireEvent.change(textarea, {
      target: {
        value: "/rea",
        selectionStart: 4,
      },
    });
    const options = screen.getAllByRole("option");
    expect(screen.queryByRole("option", { name: /\/export_docx/ })).not.toBeInTheDocument();
    expect(options[0]).toHaveAttribute("aria-selected", "true");

    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    const activeIndex = options.findIndex((option) => option.getAttribute("aria-selected") === "true");
    expect(activeIndex).toBeGreaterThanOrEqual(0);
    const activeOption = options[activeIndex];
    const command = activeOption.querySelector(".chat-composer__suggestion-command")?.textContent;
    fireEvent.keyDown(textarea, { key: "Enter" });

    expect(command).toBeTruthy();
    expect(textarea).toHaveValue(`${command} `);
  });

  it("输入框里的斜杠命令有独立视觉标记，普通输入不会误标", () => {
    renderChatInput();
    const textarea = screen.getByPlaceholderText("输入聊天内容...");

    fireEvent.change(textarea, {
      target: { value: "/rea", selectionStart: 4 },
    });
    expect(document.querySelector(".chat-composer__command-highlight")).toHaveTextContent("/rea");

    fireEvent.change(textarea, {
      target: { value: "/zzzz", selectionStart: 5 },
    });
    expect(document.querySelector(".chat-composer__command-highlight")).not.toBeInTheDocument();

    fireEvent.change(textarea, {
      target: { value: "普通文本", selectionStart: 4 },
    });
    expect(document.querySelector(".chat-composer__command-highlight")).not.toBeInTheDocument();
  });

  it("一条输入中的多个有效命令都独立高亮", () => {
    render(
      <ChatInput
        allowedSkillIds={["workdsh-word-design"]}
        onSend={vi.fn()}
        isLoading={false}
        onStop={vi.fn()}
      />,
    );
    const textarea = screen.getByPlaceholderText("输入聊天内容...");
    const value = "/目标 /workdsh-word-design 你好";

    fireEvent.change(textarea, {
      target: { value, selectionStart: value.length },
    });

    const highlightedCommands = document.querySelectorAll(".chat-composer__command-highlight");
    expect(highlightedCommands).toHaveLength(2);
    expect(highlightedCommands[0]).toHaveTextContent("/目标");
    expect(highlightedCommands[1]).toHaveTextContent("/workdsh-word-design");
    expect(document.querySelector(".chat-composer__command-mirror")).toHaveTextContent(value);
  });

  it("按 Escape 关闭斜杠命令菜单", () => {
    renderChatInput();
    const textarea = screen.getByPlaceholderText("输入聊天内容...");

    fireEvent.change(textarea, {
      target: {
        value: "/",
        selectionStart: 1,
      },
    });
    expect(screen.getByRole("listbox", { name: "斜杠命令" })).toBeInTheDocument();

    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(screen.queryByRole("listbox", { name: "斜杠命令" })).not.toBeInTheDocument();
  });

  it("选择行内斜杠命令时只替换当前 token，并保留前后文", () => {
    renderChatInput();
    const textarea = screen.getByPlaceholderText("输入聊天内容...");
    const value = "请分析 /rea 这个文件";

    fireEvent.change(textarea, {
      target: {
        value,
        selectionStart: value.indexOf("/rea") + 4,
      },
    });
    fireEvent.click(screen.getByRole("option", { name: /\/read_file/ }));

    expect(textarea).toHaveValue("请分析 /read_file 这个文件");
  });

  it("URL 和普通单词里的斜杠不会打开命令菜单", () => {
    renderChatInput();
    const textarea = screen.getByPlaceholderText("输入聊天内容...");

    fireEvent.change(textarea, {
      target: {
        value: "https://example.com",
        selectionStart: 19,
      },
    });
    expect(screen.queryByRole("listbox", { name: "斜杠命令" })).not.toBeInTheDocument();

    fireEvent.change(textarea, {
      target: {
        value: "word/rea",
        selectionStart: 8,
      },
    });
    expect(screen.queryByRole("listbox", { name: "斜杠命令" })).not.toBeInTheDocument();
  });

  it("以可执行工具命令发送时继续沿用 selectedMode 协议", () => {
    const onSend = renderChatInput();
    const textarea = screen.getByPlaceholderText("输入聊天内容...");

    fireEvent.change(textarea, {
      target: {
        value: "/read_file src/App.tsx",
        selectionStart: 23,
      },
    });
    fireEvent.keyDown(textarea, { key: "Enter" });

    expect(onSend).toHaveBeenCalledWith(
      "/read_file src/App.tsx",
      undefined,
      expect.objectContaining({
        selectedMode: expect.objectContaining({
          kind: "tool",
          command: "/read_file",
        }),
      }),
    );
  });

  it("设置为排队时，生成中回车排队且已入队消息可移除", async () => {
    const onSend = vi.fn().mockResolvedValue("host-prompt-1");
    const onCancelPendingInput = vi.fn().mockResolvedValue(true);
    const props = { onSend, onCancelPendingInput, sessionId: "chat-a", supportsGenerationInput: true, isLoading: true, onStop: vi.fn() };
    const { rerender } = render(<ChatInput {...props} busyEnterBehavior="followup" />);
    const textarea = screen.getByPlaceholderText("输入聊天内容...");

    expect(textarea).toBeEnabled();
    fireEvent.change(textarea, { target: { value: "补充一点背景" } });
    fireEvent.keyDown(textarea, { key: "Enter" });

    await waitFor(() => {
      expect(onSend).toHaveBeenCalledWith(
        "补充一点背景",
        undefined,
        expect.objectContaining({ generationInputMode: "followup" }),
      );
    });
    expect(textarea).toHaveValue("");
    rerender(<ChatInput {...props} queuedInputs={[
      { id: "host-prompt-1", ready: true, mode: "followup", message: { role: "user", content: "补充一点背景" } },
    ]} />);
    expect(screen.getByRole("list", { name: "排队消息" })).toHaveTextContent("补充一点背景");
    expect(screen.getByTitle("停止生成")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "移除排队消息" }));
    expect(onCancelPendingInput).toHaveBeenCalledWith("chat-a", "host-prompt-1");
    rerender(<ChatInput {...props} />);
    expect(screen.queryByRole("list", { name: "排队消息" })).not.toBeInTheDocument();
  });

  it("生成中回车默认插话发送", async () => {
    const onSend = vi.fn().mockResolvedValue("host-steer-1");
    render(<ChatInput onSend={onSend} isLoading onStop={vi.fn()} supportsGenerationInput sessionId="chat-a" />);
    const textarea = screen.getByPlaceholderText("输入聊天内容...");
    fireEvent.change(textarea, { target: { value: "请先回答这个追问" } });
    fireEvent.keyDown(textarea, { key: "Enter" });

    await waitFor(() => expect(onSend).toHaveBeenCalledWith(
      "请先回答这个追问",
      undefined,
      expect.objectContaining({ generationInputMode: "steer" }),
    ));
  });

  it("追加失败时保留草稿且不显示已追加状态", async () => {
    const onSend = vi.fn(async () => {
      throw new Error("追加失败");
    });
    render(
      <ChatInput
        onSend={onSend}
        sessionId="chat-a"
        supportsGenerationInput
        isLoading
        onStop={vi.fn()}
      />
    );
    const textarea = screen.getByPlaceholderText("输入聊天内容...");
    fireEvent.change(textarea, { target: { value: "这条不能丢" } });
    fireEvent.keyDown(textarea, { key: "Enter" });

    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    expect(textarea).toHaveValue("这条不能丢");
    expect(await screen.findByText("追加失败")).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "排队消息" })).not.toBeInTheDocument();
  });

  it.each([{ ctrlKey: true }, { metaKey: true }])("按 Ctrl/Cmd+Enter 排队，不在输入区留下状态标签 (%j)", async (modifier) => {
    const onSend = vi.fn().mockResolvedValue("host-steer-1");
    render(<ChatInput onSend={onSend} isLoading onStop={vi.fn()} supportsGenerationInput sessionId="chat-a" />);
    const textarea = screen.getByPlaceholderText("输入聊天内容...");
    fireEvent.change(textarea, { target: { value: "限制输出范围" } });
    expect(screen.queryByRole("button", { name: "停止生成" })).not.toBeInTheDocument();
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.keyDown(textarea, { key: "Enter", ...modifier });
    expect(onSend).toHaveBeenCalledWith("限制输出范围", undefined, expect.objectContaining({ generationInputMode: "followup" }));
    await waitFor(() => expect(textarea).toHaveValue(""));
    expect(screen.queryByRole("list", { name: "排队消息" })).not.toBeInTheDocument();
  });

  it("允许将发送按钮设为插话，组合键则排队", async () => {
    const onSend = vi.fn().mockResolvedValue("prompt-id");
    render(<ChatInput onSend={onSend} isLoading onStop={vi.fn()} supportsGenerationInput sessionId="chat-a" busyEnterBehavior="steer" />);
    const textarea = screen.getByPlaceholderText("输入聊天内容...");
    fireEvent.change(textarea, { target: { value: "第一条" } });
    fireEvent.click(screen.getByRole("button", { name: "插话发送" }));
    await waitFor(() => expect(textarea).toHaveValue(""));
    fireEvent.change(textarea, { target: { value: "第二条" } });
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(textarea).toHaveValue(""));
    expect(onSend.mock.calls.map((call) => call[2].generationInputMode)).toEqual(["steer", "followup"]);
  });

  it("队列编辑或插话未被 Host 接受时显示提示并保留原消息", async () => {
    const onUpdateComposerQueue = vi.fn().mockResolvedValue(false);
    render(<ChatInput onSend={vi.fn()} onUpdateComposerQueue={onUpdateComposerQueue} isLoading onStop={vi.fn()} supportsGenerationInput sessionId="chat-a"
      queuedInputs={[{ id: "queued-id", ready: true, mode: "followup", message: { role: "user", content: "原消息" } }]}
    />);
    fireEvent.click(screen.getByRole("button", { name: "编辑排队消息" }));
    fireEvent.change(screen.getByRole("textbox", { name: "编辑排队消息" }), { target: { value: "编辑后" } });
    fireEvent.click(screen.getByRole("button", { name: "保存编辑" }));
    expect(onUpdateComposerQueue).toHaveBeenCalledWith("chat-a", "queued-id", { kind: "edit", content: "编辑后" });
    expect(await screen.findByText("编辑失败，请重试。")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "编辑排队消息" })).toHaveValue("编辑后");
    fireEvent.click(screen.getByRole("button", { name: "取消编辑" }));
    const steerButton = await screen.findByRole("button", { name: "插话发送" });
    await waitFor(() => expect(steerButton).toBeEnabled());
    fireEvent.click(steerButton);
    expect(onUpdateComposerQueue).toHaveBeenCalledWith("chat-a", "queued-id", { kind: "steer" });
    await waitFor(() => expect(steerButton).toBeEnabled());
    expect(screen.getByRole("list", { name: "排队消息" })).toHaveTextContent("原消息");
    expect(await screen.findByText("当前无法插话，消息可能已发送或仍在队列中。")).toBeInTheDocument();
  });

  it("批量插话遇到未接受的消息时停止并提示", async () => {
    const onUpdateComposerQueue = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    render(<ChatInput onSend={vi.fn()} onUpdateComposerQueue={onUpdateComposerQueue} isLoading onStop={vi.fn()} supportsGenerationInput sessionId="chat-a"
      queuedInputs={["first", "second", "third"].map((id) => ({ id, ready: true, mode: "followup" as const, message: { role: "user" as const, content: id } }))}
    />);
    fireEvent.keyDown(screen.getByPlaceholderText("Ctrl/Cmd+Enter 插话发送全部排队消息"), { key: "Enter", ctrlKey: true });
    expect(await screen.findByText("当前无法插话，消息可能已发送或仍在队列中。")).toBeInTheDocument();
    expect(onUpdateComposerQueue.mock.calls.map((call) => call[1])).toEqual(["first", "second"]);
  });

  it("selects a knowledge collection with @ and sends the collection id without the mention text", () => {
    const onSend = renderChatInput();
    const textarea = screen.getByPlaceholderText("输入聊天内容...");

    fireEvent.change(textarea, {
      target: {
        value: "帮我查一下 @产品",
        selectionStart: 10,
      },
    });

    fireEvent.click(screen.getByRole("button", { name: /@ 产品知识库/ }));
    expect(screen.getByTitle("取消本次知识库选择").parentElement).toHaveClass("chat-composer__status");
    const status = screen.getByTitle("取消本次知识库选择").parentElement!;
    const editor = screen.getByPlaceholderText("输入聊天内容...").parentElement!.parentElement!;
    expect(status.parentElement).toBe(editor);
    expect(editor.querySelector("textarea")).toBe(screen.getByPlaceholderText("输入聊天内容..."));
    fireEvent.change(textarea, {
      target: {
        value: "帮我查一下 定价策略",
        selectionStart: 10,
      },
    });
    fireEvent.keyDown(textarea, { key: "Enter" });

    expect(onSend).toHaveBeenCalledWith("帮我查一下 定价策略", undefined, {
      hiddenContext: undefined,
      knowledgeCollectionId: "collection-product",
      knowledgeCollectionName: "产品知识库",
      expertId: null,
      expertName: null,
      selectedMode: null,
      attachments: undefined,
      permissionDraftScope: expect.stringMatching(/^draft:permission-test-/),
    });
  });

  it("allows choosing the knowledge collection directly from the composer toolbar", () => {
    renderChatInput();

    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    fireEvent.click(screen.getByRole("button", { name: "选择知识库" }));
    fireEvent.click(screen.getByRole("button", { name: /产品知识库/ }));

    expect(screen.getByTitle("取消本次知识库选择")).toHaveTextContent("@ 产品知识库");
  });

  it("把附件、专家、专家团和知识库入口集中在加号菜单中，Escape 分层关闭", () => {
    renderChatInput();

    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    expect(screen.getByRole("button", { name: "上传图片或文件" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "召唤专家" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "选择专家团" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "选择知识库" })).toBeInTheDocument();

    fireEvent.mouseEnter(screen.getByRole("button", { name: "选择知识库" }));
    expect(screen.getByRole("group", { name: "选择知识库" })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("group", { name: "选择知识库" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "添加" })).toHaveAttribute("aria-expanded", "true");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByRole("button", { name: "添加" })).toHaveAttribute("aria-expanded", "false");
  });

  it("从输入框召唤专家时交给宿主新建绑定会话", () => {
    const onSummonExpert = vi.fn();
    const expert = {
      id: "review-expert",
      name: "评审专家",
      description: "评审交付物",
      version: "1.0.0",
      kind: "expert" as const,
      templatePrompt: "你是评审专家",
    };
    render(
      <ChatInput
        experts={[expert]}
        onSummonExpert={onSummonExpert}
        onSend={vi.fn()}
        isLoading={false}
        onStop={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    fireEvent.click(screen.getByRole("button", { name: "召唤专家" }));
    expect(screen.queryByText("默认助手")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /评审专家/ }));

    expect(onSummonExpert).toHaveBeenCalledWith(expert);
  });

  it("在绑定专家的会话输入栏显示当前专家", () => {
    const { rerender } = render(
      <ChatInput
        boundExpert={{ id: "review-expert", name: "高级开发工程师" }}
        onSend={vi.fn()}
        isLoading={false}
        onStop={vi.fn()}
      />,
    );

    expect(screen.getByLabelText("当前专家：高级开发工程师")).toHaveTextContent("高级开发工程师");

    rerender(
      <ChatInput onSend={vi.fn()} isLoading={false} onStop={vi.fn()} />,
    );
    expect(screen.queryByLabelText(/当前专家：/)).not.toBeInTheDocument();
  });

  it("hover 绑定专家胶囊时可取消当前会话绑定", () => {
    const onUnbindExpert = vi.fn();
    render(
      <ChatInput
        boundExpert={{ id: "review-expert", name: "高级开发工程师" }}
        onUnbindExpert={onUnbindExpert}
        onSend={vi.fn()}
        isLoading={false}
        onStop={vi.fn()}
      />,
    );

    fireEvent.mouseEnter(screen.getByLabelText("当前专家：高级开发工程师"));
    fireEvent.click(screen.getByRole("button", { name: "取消当前专家：高级开发工程师" }));

    expect(onUnbindExpert).toHaveBeenCalledTimes(1);
  });

  it("selects an expert team for the current turn and includes it in send options", () => {
    const onSend = vi.fn();
    const team: ExpertTeam = {
      id: "release-review",
      name: "发布评审团",
      description: "审查上线风险",
      members: [{ id: "reviewer", expertId: "code-review", name: "代码评审", role: "检查回归" }],
      createdAt: 1,
      updatedAt: 1,
    };
    render(<ChatInput expertTeams={[team]} onSend={onSend} isLoading={false} onStop={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    fireEvent.click(screen.getByRole("button", { name: "选择专家团" }));
    fireEvent.click(screen.getByRole("button", { name: /发布评审团/ }));
    expect(screen.getByTitle("取消本次专家团")).toHaveTextContent("专家团: 发布评审团");

    const textarea = screen.getByPlaceholderText("输入聊天内容...");
    fireEvent.change(textarea, { target: { value: "检查这个版本" } });
    fireEvent.keyDown(textarea, { key: "Enter" });

    expect(onSend).toHaveBeenCalledWith("检查这个版本", undefined, expect.objectContaining({
      expertTeamId: team.id,
      expertTeamName: team.name,
    }));
  });

  it("selects an expert with @ and sends the expert id for role switch", () => {
    const onSend = renderChatInput(vi.fn(), [
      {
        id: "writer-expert",
        name: "写作专家",
        description: "擅长产出文稿",
        version: "1.0.0",
        kind: "expert",
        templatePrompt: "你是写作专家",
      },
    ]);
    const textarea = screen.getByPlaceholderText("输入聊天内容...");

    fireEvent.change(textarea, {
      target: {
        value: "帮我 @写",
        selectionStart: 6,
      },
    });

    fireEvent.click(screen.getByRole("button", { name: /@ 写作专家/ }));
    fireEvent.change(textarea, {
      target: {
        value: "帮我润色这段话",
        selectionStart: 7,
      },
    });
    fireEvent.keyDown(textarea, { key: "Enter" });

    expect(onSend).toHaveBeenCalledWith("帮我润色这段话", undefined, {
      hiddenContext: undefined,
      knowledgeCollectionId: null,
      knowledgeCollectionName: null,
      expertId: "writer-expert",
      expertName: "写作专家",
      selectedMode: null,
      attachments: undefined,
      permissionDraftScope: expect.stringMatching(/^draft:permission-test-/),
    });
  });

  it("shows explicit session message references and sends their stable anchors", () => {
    const onSend = vi.fn();
    const onRemoveSessionMessageReference = vi.fn();
    const onJumpToMessageAnchor = vi.fn();
    const onSessionMessageReferencesConsumed = vi.fn();
    const reference: SessionMessageReference = {
      sessionId: "source-session",
      sessionTitle: "架构讨论",
      messageIndex: 1,
      role: "user",
      excerpt: "先按模块拆分 API",
    };
    render(
      <ChatInput
        onSend={onSend}
        isLoading={false}
        onStop={vi.fn()}
        sessionMessageReferences={[reference]}
        onRemoveSessionMessageReference={onRemoveSessionMessageReference}
        onJumpToMessageAnchor={onJumpToMessageAnchor}
        onSessionMessageReferencesConsumed={onSessionMessageReferencesConsumed}
      />,
    );

    const card = screen.getByRole("button", { name: "定位原消息：先按模块拆分 API" });
    expect(card).toHaveTextContent("引用我的提问");
    expect(card).toHaveTextContent("架构讨论");
    expect(card).toHaveTextContent("先按模块拆分 API");
    fireEvent.click(card);
    expect(onJumpToMessageAnchor).toHaveBeenCalledWith("source-session:message:1");

    fireEvent.click(screen.getByRole("button", { name: "移除历史消息引用" }));
    expect(onRemoveSessionMessageReference).toHaveBeenCalledWith("source-session:message:1");

    const textarea = screen.getByPlaceholderText("输入聊天内容...");
    fireEvent.change(textarea, { target: { value: "继续处理这个结论" } });
    fireEvent.keyDown(textarea, { key: "Enter" });

    expect(onSend).toHaveBeenCalledWith("继续处理这个结论", undefined, {
      hiddenContext: undefined,
      knowledgeCollectionId: null,
      knowledgeCollectionName: null,
      expertId: null,
      expertName: null,
      selectedMode: null,
      attachments: undefined,
      permissionDraftScope: "draft:default",
      sessionMessageReferences: [reference],
    });
    expect(onSessionMessageReferencesConsumed).toHaveBeenCalledTimes(1);
    expect(screen.getByTitle("先按模块拆分 API")).toBeInTheDocument();
  });
});
