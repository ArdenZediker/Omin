import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import ChatMessage, { buildUserMessageSegments } from "./ChatMessage";
import type { Message } from "../adapters/types";
import { getMessageReferenceAnchor, type SessionMessageReference } from "../chat/sessionMessageReference";

describe("buildUserMessageSegments（统一前方：附件/图片一律排在正文之前，无视 offset）", () => {
  const att = (path: string, offset?: number) => ({ path, name: path, size: null, offset });

  it("无附件时只返回整段正文", () => {
    expect(buildUserMessageSegments("abc", [])).toEqual([{ kind: "text", text: "abc" }]);
  });

  it("有附件时附件排在正文之前（offset 不影响布局）", () => {
    const segments = buildUserMessageSegments("abc", [att("a.png", 0)]);
    expect(segments[0]).toMatchObject({ kind: "attachment" });
    expect(segments[1]).toEqual({ kind: "text", text: "abc" });
  });

  it("附件始终排在正文之前，正文保持完整不再被光标切开", () => {
    const segments = buildUserMessageSegments("abc", [att("a.png", 3)]);
    expect(segments[0]).toMatchObject({ kind: "attachment" });
    expect(segments[1]).toEqual({ kind: "text", text: "abc" });
  });

  it("光标在文字中间也不切分正文：附件整体排在正文之前", () => {
    const segments = buildUserMessageSegments("abcd", [att("a.png", 2)]);
    expect(segments).toHaveLength(2);
    expect(segments[0]).toMatchObject({ kind: "attachment" });
    expect(segments[1]).toEqual({ kind: "text", text: "abcd" });
  });

  it("多个附件按传入顺序排在正文之前，正文在最后", () => {
    const segments = buildUserMessageSegments("abcdef", [att("b.png", 4), att("a.png", 2), att("c.png", 2)]);
    expect(
      segments.map((s) =>
        s.kind === "attachment" ? s.attachment.name : s.kind === "image" ? (s.image.src ?? "") : s.text,
      ),
    ).toEqual(["b.png", "a.png", "c.png", "abcdef"]);
  });

  it("offset 缺省（旧数据）或超出正文长度均被忽略，附件仍排在正文之前", () => {
    expect(buildUserMessageSegments("abc", [att("legacy.png")])[0]).toMatchObject({ kind: "attachment" });
    const clamped = buildUserMessageSegments("abc", [att("far.png", 999)]);
    expect(clamped[0]).toMatchObject({ kind: "attachment" });
    expect(clamped[1]).toEqual({ kind: "text", text: "abc" });
  });

  it("图片排在正文之前（无视 offset）", () => {
    const segments = buildUserMessageSegments("abc", [], [{ src: "data:img1", offset: 3 }]);
    expect(segments[0]).toMatchObject({ kind: "image" });
    expect(segments[1]).toEqual({ kind: "text", text: "abc" });
  });

  it("合并顺序：先所有附件、再所有图片、最后正文（无视各自 offset）", () => {
    const segments = buildUserMessageSegments(
      "abcdef",
      [att("a.png", 2)],
      [{ src: "data:img1", offset: 2 }, { src: "data:img2", offset: 4 }],
    );
    expect(
      segments.map((s) =>
        s.kind === "attachment" ? `att:${s.attachment.name}` : s.kind === "image" ? `img:${s.image.src}` : `txt:${s.text}`,
      ),
    ).toEqual(["att:a.png", "img:data:img1", "img:data:img2", "txt:abcdef"]);
  });
});

describe("ChatMessage", () => {
  it("未入历史的插话使用普通用户气泡，只提供复制", () => {
    const message: Message = { role: "user", content: "再补个细节" };
    const onCopy = vi.fn();
    const { container } = render(<ChatMessage message={message} onCopy={onCopy} onEdit={vi.fn()} onReferenceMessage={vi.fn()} />);
    expect(screen.getByText("再补个细节").closest(".message-user-bubble")).not.toBeNull();
    expect(container.querySelector("[data-message-index]")).toBeNull();
    expect(screen.getAllByRole("button")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "复制" }));
    expect(onCopy).toHaveBeenCalledWith(message);
  });
  it("在回答下展示直接读取到的知识库文件目录", () => {
    render(
      <ChatMessage
        message={{
          role: "project",
          content: "新知识库里有 2 个文件。",
          knowledgeContext: {
            query: "有什么文件",
            block: "文件清单",
            sources: [],
            documentInventory: {
              collectionName: "新知识库",
              documents: [
                { id: "doc-1", name: "说明书.pdf", processingStatus: "searchable", chunkCount: 4 },
                { id: "doc-2", name: "项目计划.docx", processingStatus: "processing", chunkCount: 0 },
              ],
            },
          },
        }}
        index={0}
      />,
    );

    expect(screen.getByText("知识库文件 · 新知识库")).toBeInTheDocument();
    expect(screen.getByText("说明书.pdf")).toBeInTheDocument();
    expect(screen.getByText("项目计划.docx")).toBeInTheDocument();
    expect(screen.getByText("processing")).toBeInTheDocument();
  });

  it("知识来源默认收起，展开后按文档分组显示片段", () => {
    const { container } = render(
      <ChatMessage
        message={{
          role: "project",
          content: "根据资料整理如下。",
          knowledgeContext: {
            query: "申请流程",
            block: "知识检索结果",
            sources: [
              {
                chunkId: "chunk-1",
                documentId: "doc-1",
                sourceName: "申请流程.docx",
                sourcePath: "资料/申请流程.docx",
                collectionName: "制度库",
                chunkIndex: 0,
                score: 0.92,
                excerpt: "第一个命中片段内容",
                tags: [],
                favorite: false,
                accessCount: 0,
              },
              {
                chunkId: "chunk-2",
                documentId: "doc-1",
                sourceName: "申请流程.docx",
                sourcePath: "资料/申请流程.docx",
                collectionName: "制度库",
                chunkIndex: 1,
                score: 0.88,
                excerpt: "第二个命中片段内容",
                tags: [],
                favorite: false,
                accessCount: 0,
              },
              {
                chunkId: "chunk-3",
                documentId: "doc-2",
                sourceName: "附件清单.pdf",
                sourcePath: "资料/附件清单.pdf",
                collectionName: "制度库",
                chunkIndex: 0,
                score: 0.81,
                excerpt: "第三个命中片段内容",
                tags: [],
                favorite: false,
                accessCount: 0,
              },
            ],
          },
        }}
        index={0}
      />,
    );

    expect(screen.getByText("3 个片段 · 2 份文档")).toBeInTheDocument();
    expect(container.querySelector(".message-knowledge-source-group[open]")).toBeNull();

    const disclosure = container.querySelector(".message-knowledge-sources__disclosure") as HTMLDetailsElement;
    fireEvent.click(disclosure.querySelector("summary")!);
    expect(disclosure.open).toBe(true);
    const documentGroups = container.querySelectorAll(".message-knowledge-source-group");
    expect(documentGroups).toHaveLength(2);
    expect(documentGroups[0].querySelector("summary")?.textContent).toContain("申请流程.docx");
    expect(documentGroups[0].querySelector("summary")?.textContent).toContain("2 个片段");
    expect(documentGroups[1].querySelector("summary")?.textContent).toContain("附件清单.pdf");

    const documentGroup = documentGroups[0] as HTMLDetailsElement;
    fireEvent.click(documentGroup.querySelector("summary")!);
    expect(documentGroup.open).toBe(true);
    expect(screen.getByText("第一个命中片段内容")).toBeInTheDocument();
    expect(screen.getByText("第二个命中片段内容")).toBeInTheDocument();
    expect(documentGroup.querySelectorAll(".knowledge-citation__button")).toHaveLength(2);
  });

  it("用户消息把附件和截图独立放在正文上方", () => {
    const { container } = render(
      <ChatMessage
        message={{
          role: "user",
          content: "/目标 /summarize UI UX Pro Max GitHub 你好",
          attachments: [{ path: "D:/docs/spec.pdf", name: "spec.pdf", size: 1024 }],
          images: [{ src: "data:image/png;base64,AAAA", name: "screen.png" }],
          selectedKnowledgeCollection: { id: "collection-product", name: "产品知识库" },
          selectedExpert: { id: "writer-expert", name: "写作专家" },
          selectedMode: { kind: "skill", command: "/summarize", name: "内容总结" },
        }}
        index={0}
      />,
    );
    const bubble = container.querySelector(".message-user-bubble")!;
    const attachmentRow = bubble.querySelector(".message-user-attachments")!;
    const contextRow = bubble.querySelector(".message-user-context")!;
    const messageText = bubble.querySelector(".message-user-text")!;

    expect(attachmentRow.querySelectorAll(".attachment-chip")).toHaveLength(2);
    expect(attachmentRow.compareDocumentPosition(messageText) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(contextRow).toHaveTextContent("知识库");
    expect(contextRow).toHaveTextContent("产品知识库");
    expect(contextRow.compareDocumentPosition(messageText) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(messageText.querySelector(".message-user-context")).toBeNull();
    expect(bubble.querySelector(".message-user-context--expert")).toHaveTextContent("写作专家");
    expect(bubble.querySelector(".message-user-context--mode")).toHaveTextContent("内容总结");
    expect(bubble.querySelectorAll(".message-user-command-token")).toHaveLength(2);
    expect(bubble.querySelectorAll(".message-user-command-token")[0]).toHaveTextContent("/目标");
    expect(bubble.querySelectorAll(".message-user-command-token")[1]).toHaveTextContent("/summarize");
    expect(bubble.querySelector(".message-user-media-label")).toHaveTextContent("附件");
    expect(messageText).toHaveTextContent("/目标 /summarize UI UX Pro Max GitHub 你好");
  });

  it("工具结果消息不单独渲染（已合并到 assistant 的思考块）", () => {
    const { container } = render(
      <ChatMessage
        message={{ role: "tool", content: "工具输出", toolCallId: "tc-1", toolCallName: "list_files" }}
        index={1}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("工作区 @文件 显示为路径引用，不进入附件区", () => {
    const { container } = render(
      <ChatMessage
        message={{
          role: "user",
          content: "请分析这个文件",
          workspaceFileMentions: [
            { path: "D:/repo/src/main.ts", name: "main.ts", size: null },
          ],
        }}
        index={0}
      />,
    );
    const bubble = container.querySelector(".message-user-bubble")!;
    const fileChip = bubble.querySelector(".message-user-context--file")!;

    expect(bubble.querySelector(".message-user-attachments")).toBeNull();
    expect(fileChip).toHaveTextContent("文件");
    expect(fileChip).toHaveTextContent("main.ts");
    expect(fileChip.getAttribute("title")).toContain("D:/repo/src/main.ts");
  });

  it("显式历史消息引用显示为可跳转的只读来源", () => {
    const reference: SessionMessageReference = {
      sessionId: "source-session",
      sessionTitle: "架构讨论",
      messageIndex: 2,
      role: "user",
      excerpt: "先按模块拆分 API",
    };
    const onJumpToMessageAnchor = vi.fn();
    const { container } = render(
      <ChatMessage
        message={{
          role: "user",
          content: "按上面的历史结论继续",
          sessionMessageReferences: [reference],
        }}
        index={4}
        onJumpToMessageAnchor={onJumpToMessageAnchor}
      />,
    );
    const bubble = container.querySelector(".message-user-bubble")!;
    const referenceChip = bubble.querySelector(".message-reference-card__content")!;

    expect(referenceChip).toHaveTextContent("引用我的提问");
    expect(referenceChip).toHaveTextContent("架构讨论");
    expect(referenceChip).toHaveTextContent("先按模块拆分 API");
    fireEvent.click(referenceChip);
    expect(onJumpToMessageAnchor).toHaveBeenCalledWith(getMessageReferenceAnchor(reference));
  });

  it("assistant 消息把思考与工具调用合并到一条 DSH 式过程记录", () => {
    const message: Message = {
      role: "project",
      content: "已找到相关文件，下面给出说明。",
      reasoning: "用户想查文件，我先列目录看看有什么。",
      toolCallResults: [
        {
          id: "tc-1",
          name: "list_files",
          arguments: JSON.stringify({ path: "D:/proj" }),
          result: "找到 12 个项目：\n1. [目录] D:/proj/src",
        },
        {
          id: "tc-2",
          name: "read_file",
          arguments: JSON.stringify({ path: "src/index.tsx" }),
          result: "文件：src/index.tsx\n\nimport React ...",
        },
        {
          id: "tc-3",
          name: "search_files",
          arguments: JSON.stringify({ keyword: "Hook" }),
          result: "",
          isError: true,
        },
      ],
    };

    const { container } = render(<ChatMessage message={message} index={2} />);

    // 完成后默认收成一行过程摘要，不再拆成“深度思考 / 执行步骤”两个面板
    expect(screen.getByRole("button", { name: "已完成" })).toBeTruthy();
    expect(container.querySelectorAll(".message-process")).toHaveLength(1);

    fireEvent.click(container.querySelector(".message-process__toggle")!);

    expect(screen.getByText("思考")).toBeTruthy();
    expect(screen.getByText("用户想查文件，我先列目录看看有什么。")).toBeTruthy();
    expect(screen.getByText("List Files")).toBeTruthy();
    expect(screen.getByText("Read File")).toBeTruthy();
    expect(screen.getByText("Search Files")).toBeTruthy();
    expect(screen.getByText("D:/proj")).toBeTruthy();
    expect(screen.getByText("src/index.tsx")).toBeTruthy();
    expect(screen.getByText("找到 12 个项目：")).toBeTruthy();
    expect(screen.getByText("文件：src/index.tsx")).toBeTruthy();

    // 错误步骤有独立错误样式标记
    const errorStep = document.querySelector(".exec-action--error");
    expect(errorStep).not.toBeNull();
  });

  it("普通回答没有过程内容时不渲染空的思考入口", () => {
    const { container } = render(
      <ChatMessage
        message={{ role: "project", content: "普通回答。" }}
        index={3}
      />,
    );
    expect(container.querySelector(".message-process")).toBeNull();
    expect(screen.getByText("普通回答。")).toBeTruthy();
  });

  it("在回答底部展示完成时间，不再显示本轮用量胶囊", () => {
    render(
      <ChatMessage
        message={{
          role: "project",
          content: "本次回答完成。",
          turnUsage: {
            inputTokens: 12_345,
            outputTokens: 678,
            totalTokens: 51_100,
            model: "gpt-4.1",
            toolRounds: 2,
          },
        }}
        index={4}
      />,
    );

    expect(screen.queryByRole("button", { name: /^用量 / })).toBeNull();
    expect(document.querySelector(".message-turn-time")).toBeTruthy();
    expect(document.querySelector(".message-turn-time")?.textContent).toMatch(/^\d{1,2}\/\d{1,2} \d{2}:\d{2}$|^\d{2}:\d{2}$/);
  });

  it("回答底部动作条不再展示估算用量入口", () => {
    render(
      <ChatMessage
        message={{
          role: "project",
          content: "本次回答完成。",
          turnUsage: {
            inputTokens: 48_200,
            outputTokens: 2_900,
            totalTokens: 51_100,
            model: "deepseek-v3",
            toolRounds: 3,
            estimated: true,
          },
        }}
        index={5}
      />,
    );

    const copyButton = screen.getByRole("button", { name: "复制" });
    const saveButton = screen.getByRole("button", { name: "存为 .md" });
    expect(screen.queryByRole("button", { name: /^估算 / })).toBeNull();
    expect(copyButton).toBeTruthy();
    expect(saveButton).toBeTruthy();
    expect(document.querySelector(".message-turn-time")).toBeTruthy();
  });

  it("没有 usage 或消息仍在流式输出时不展示用量入口", () => {
    const { rerender } = render(
      <ChatMessage
        message={{ role: "project", content: "普通回答。" }}
        index={5}
      />,
    );
    expect(screen.queryByRole("button", { name: /^用量 / })).toBeNull();

    rerender(
      <ChatMessage
        message={{
          role: "project",
          content: "",
          turnUsage: {
            inputTokens: 120,
            outputTokens: 12,
            totalTokens: 132,
            model: "gpt-4.1",
            toolRounds: 0,
          },
        }}
        index={5}
        isStreaming
      />,
    );
    expect(screen.queryByRole("button", { name: /^用量 / })).toBeNull();
  });

  it("steps 在单条过程记录内按原顺序交错渲染思考与工具", () => {
    const message: Message = {
      role: "project",
      content: "已完成查询。",
      steps: [
        { type: "reasoning", text: "用户想知道项目里有什么类型的组件，我先列文件看看。" },
        {
          type: "tool_call",
          name: "list_files",
          arguments: JSON.stringify({ path: "src/components" }),
          result: "找到 8 个组件：\n1. [文件] ChatMessage.tsx",
        },
        { type: "reasoning", text: "看到了，现在读一下 ChatMessage 来分析结构。" },
        {
          type: "tool_call",
          name: "read_file",
          arguments: JSON.stringify({ path: "src/components/ChatMessage.tsx" }),
          result: "import React ...",
          isError: false,
        },
      ],
    };

    const { container } = render(<ChatMessage message={message} index={4} />);

    fireEvent.click(container.querySelector(".message-process__toggle")!);

    const flows = container.querySelectorAll(".exec-timeline");
    expect(flows.length).toBe(1);
    const processFlow = flows[0];

    expect(processFlow.children).toHaveLength(4);
    expect(processFlow.children[0].classList.contains("exec-seg")).toBe(true);
    expect(processFlow.children[0].textContent).toContain("用户想知道项目里有什么类型的组件");
    expect(processFlow.children[1].classList.contains("exec-action")).toBe(true);
    expect(processFlow.children[1].textContent).toContain("List Files");
    expect(processFlow.children[1].textContent).toContain("src/components");
    expect(processFlow.children[2].classList.contains("exec-seg")).toBe(true);
    expect(processFlow.children[2].textContent).toContain("看到了，现在读一下");
    expect(processFlow.children[3].classList.contains("exec-action")).toBe(true);
    expect(processFlow.children[3].textContent).toContain("Read File");
    expect(processFlow.children[3].textContent).toContain("ChatMessage.tsx");
  });

  it("artifact step 渲染为可点击的产物迷你卡片，点击发出「在产物面板打开」事件", () => {
    const message: Message = {
      role: "project",
      content: "已导出文档。",
      steps: [
        {
          type: "tool_call",
          name: "export_docx",
          arguments: JSON.stringify({ path: "D:/out/周报.docx", topic: "周报" }),
          result: "已导出 D:/out/周报.docx",
        },
        { type: "artifact", artifactId: "art-1", title: "周报.docx" },
      ],
    };

    const { container } = render(<ChatMessage message={message} index={5} />);
    fireEvent.click(container.querySelector(".message-process__toggle")!);

    const row = container.querySelector(".exec-artifact");
    expect(row).not.toBeNull();
    expect(row!.textContent).toContain("周报.docx");
    expect(row!.textContent).toContain("在产物面板打开");

    let openedArtifactId: string | null = null;
    const handler = (event: Event) => {
      openedArtifactId = (event as CustomEvent).detail.artifactId;
    };
    window.addEventListener("omni:open-artifact", handler);
    try {
      fireEvent.click(row!);
    } finally {
      window.removeEventListener("omni:open-artifact", handler);
    }
    expect(openedArtifactId).toBe("art-1");
  });

  it("running 过渡态步骤（流式中）渲染为 spinner 动作行，且不显示文件卡片与结果", async () => {
    const message: Message = {
      role: "project",
      content: "",
      steps: [
        {
          type: "tool_call",
          name: "export_docx",
          arguments: JSON.stringify({ path: "D:/out/周报.docx", topic: "周报" }),
          result: "",
          status: "running",
        },
      ],
    };

    const { container } = render(<ChatMessage message={message} index={6} isStreaming />);

    // 流式中：ProcessBlock 经 useEffect 自动展开，running 步骤以 spinner 呈现
    // （isRunning 仅在 isStreaming 时成立；非流式会被降级为「已中断」）
    await waitFor(() => {
      expect(container.querySelector(".exec-action--running")).not.toBeNull();
    });
    const row = container.querySelector(".exec-action--running")!;
    expect(row.textContent).toContain("正在导出");
    expect(row.textContent).toContain("Export Word");
    // running 态不显示「已导出」文件卡片与结果预览
    expect(container.querySelector(".exec-action__file")).toBeNull();
    expect(container.querySelector(".exec-action__result")).toBeNull();
  });

  it("中断消息（遗留 running / 定案 interrupted）过程摘要显示「已停止」，展开后动作行弱化呈现", () => {
    const message: Message = {
      role: "project",
      content: "中途被你停止了。",
      steps: [
        { type: "reasoning", text: "先导出文档，再生成图表。" },
        {
          type: "tool_call",
          name: "export_docx",
          arguments: JSON.stringify({ path: "D:/out/周报.docx", topic: "周报" }),
          result: "",
          status: "interrupted",
        },
      ],
    };

    const { container } = render(<ChatMessage message={message} index={6} />);

    expect(screen.getByText("已停止")).toBeTruthy();
    expect(screen.queryByText(/已完成/)).toBeNull();

    fireEvent.click(container.querySelector(".message-process__toggle")!);

    const row = container.querySelector(".exec-action--interrupted");
    expect(row).not.toBeNull();
    expect(row!.textContent).toContain("已中断");
    expect(row!.textContent).toContain("Export Word");
    // 中断态不显示文件卡片与结果
    expect(container.querySelector(".exec-action__file")).toBeNull();
    expect(container.querySelector(".exec-action__result")).toBeNull();
    expect(container.querySelector(".exec-action--running")).toBeNull();
  });

  it.each([
    ["unknown-outcome", "工具结果待核对", "结果待核对", false],
    ["not-dispatched", "有工具未派发", "未派发", true],
  ] as const)("取消凭据 %s 显示在摘要和时间线，不进入文件变更", (recovery, summary, label, legacy) => {
    const tool = {
      id: "write-1", name: "export_docx", arguments: '{"path":"D:/out/report.docx"}',
      result: "未取得成功凭据", isError: true, recovery,
    };
    const message: Message = {
      role: "project", content: "",
      ...(legacy ? { toolCallResults: [tool] } : { steps: [{ type: "tool_call", ...tool }] }),
    };
    const { container } = render(<ChatMessage message={message} index={6} />);

    expect(screen.getByText(summary)).toBeTruthy();
    fireEvent.click(container.querySelector(".message-process__toggle")!);
    expect(screen.getByText(label)).toBeTruthy();
    expect(container.querySelector(".exec-action__file, .exec-action--error")).toBeNull();
    expect(screen.queryByText(/查看所有变更/)).toBeNull();
  });

  it("内部收敛重复工具调用时按正常整理流程展示，不标记未派发或中断", () => {
    const message: Message = {
      role: "project",
      content: "本轮搜索已停止，现有结果不足以可靠回答该问题。",
      steps: [{
        type: "action",
        label: "已收敛",
        title: "搜索调用已停止",
        icon: "Search",
        detail: "本轮 Web 搜索调用已达上限，已停止继续搜索。",
      }],
    };
    const { container } = render(<ChatMessage message={message} index={6} />);

    expect(screen.getByText("已完成")).toBeTruthy();
    expect(container.querySelector(".message-process--stopped")).toBeNull();
    expect(screen.queryByText("有工具未派发")).toBeNull();
    fireEvent.click(container.querySelector(".message-process__toggle")!);
    expect(screen.getByText("整理")).toBeTruthy();
    expect(screen.getByText("已有信息")).toBeTruthy();
    expect(screen.queryByText("搜索调用已停止")).toBeNull();
    expect(screen.queryByText("本轮 Web 搜索调用已达上限，已停止继续搜索。")).toBeNull();
    expect(screen.queryByText("未派发")).toBeNull();
    expect(screen.queryByText("已中断")).toBeNull();
  });

  it("内部跳过凭据不显示工具行，也不把正常回复标为停止", () => {
    const message: Message = {
      role: "project",
      content: "整理后的回答",
      steps: [
        { type: "reasoning", text: "根据已有信息整理回答。" },
        ...["running", "interrupted"].map((status) => ({
          type: "tool_call" as const,
          id: status,
          name: "web_search",
          arguments: "{}",
          result: "内部调用收敛",
          isError: true,
          recovery: "policy-stopped" as const,
          status: status as "running" | "interrupted",
        })),
      ],
    };
    const { container } = render(<ChatMessage message={message} index={6} />);

    expect(screen.getByText("已完成")).toBeTruthy();
    fireEvent.click(container.querySelector(".message-process__toggle")!);
    expect(screen.queryByText("Web Search")).toBeNull();
    expect(screen.queryByText("已中断")).toBeNull();
    expect(container.querySelector(".message-process--stopped, .exec-action--error")).toBeNull();
  });

  it("race 兜底：running 步骤带回成功 result（非流式）摘要显示「已完成」而非「已中断」", () => {
    // 模拟：appendLastProjectStep 因参数序列化差异未匹配、或 onToolStep 比 finishTaskResult 慢一拍，
    // 导致 message.steps 里残留一条 status="running" 的工具步骤，但 result 已带回成功信息。
    // 这种情况下 ProcessBlock 的收起摘要不应标「已停止」（毕竟是成功生成）。
    const message: Message = {
      role: "project",
      content: "已生成并保存完成。",
      steps: [
        { type: "reasoning", text: "导出 SpringBoot 介绍。" },
        {
          type: "tool_call",
          name: "export_md",
          arguments: JSON.stringify({ path: "D:/SpringBoot介绍.md" }),
          result: "Markdown 已生成：D:/SpringBoot介绍.md（3.2 KB）",
          status: "running",
        },
      ],
    };

    render(<ChatMessage message={message} index={9} />);

    // 应显示「已完成」而不是「已停止」——该 running 步骤的 result 是成功结果
    expect(screen.queryByText("已停止")).toBeNull();
    expect(screen.getByText(/已完成/)).toBeTruthy();
  });

  it("race 兜底：带成功 result 的 running file-producing 步骤让「查看所有变更」按钮仍可见", () => {
    // 模拟：onToolStep 比 finishTaskResult 慢一拍、或 appendLastProjectStep 因 arguments 微差未匹配，
    // message.steps 里遗留一条 status="running" 但 result 已带回成功内容 + 是 file-producing tool 的步骤。
    // ProcessBlock 摘要会按 isResolvedAsSuccess 显示「已完成」，
    // 同样的兜底也要落到 changeEntries 上——避免 footer 区的「查看所有变更」按钮消失。
    const message: Message = {
      role: "project",
      content: "已生成并保存完成。",
      steps: [
        { type: "reasoning", text: "把调研报告导出到 Documents/Omni。" },
        {
          type: "tool_call",
          name: "export_md",
          arguments: JSON.stringify({ path: "C:/Users/PengY/Documents/Omni/调研报告 v1.md" }),
          result: "Markdown 已生成：C:/Users/PengY/Documents/Omni/调研报告 v1.md（4.2 KB）",
          status: "running",
        },
      ],
    };

    const { container } = render(<ChatMessage message={message} index={10} />);

    // 摘要应显示「已完成」（与 stepSettlement.isResolvedAsSuccess 一致）
    expect(screen.getAllByText(/已完成/).length).toBeGreaterThan(0);
    // 「查看所有变更 (1)」应可见——不能让 race 兜底只覆盖摘要、不覆盖 footer
    expect(screen.getByText("查看所有变更 (1)")).toBeTruthy();
    expect(container.querySelector(".message-aggregate__link")).not.toBeNull();
  });

  it("race 兜底：带失败 result 的 running 步骤不进 changeEntries（不会谎报变更）", () => {
    // 失败 result 不算成功；不通过 isResolvedAsSuccess 兜底——避免把错误步骤包装成完成。
    const message: Message = {
      role: "project",
      content: "导出失败。",
      steps: [
        {
          type: "tool_call",
          name: "export_md",
          arguments: JSON.stringify({ path: "D:/out/周报.md" }),
          result: "写入失败：磁盘空间不足",
          isError: true,
          status: "running",
        },
      ],
    };

    render(<ChatMessage message={message} index={11} />);

    // 错误步骤不进 changeEntries，所以 footer 不该有「查看所有变更」按钮
    expect(screen.queryByText(/查看所有变更/)).toBeNull();
  });

  it("action 步骤（引擎级动作如知识检索）渲染为动作行，不再误判为空态", () => {
    const message: Message = {
      role: "project",
      content: "基于知识库回答。",
      steps: [
        { type: "action", label: "检索", title: "Knowledge Search", icon: "Search", detail: "「测试」命中 3 条知识片段" },
      ],
    };

    const { container } = render(<ChatMessage message={message} index={7} />);

    // 有动作步骤时不应显示空态提示
    expect(screen.queryByText(/本次回答未使用推理模型或工具调用/)).toBeNull();

    fireEvent.click(container.querySelector(".message-process__toggle")!);
    const row = container.querySelector(".exec-action");
    expect(row).not.toBeNull();
    expect(row!.textContent).toContain("检索");
    expect(row!.textContent).toContain("Knowledge Search");
    expect(row!.textContent).toContain("命中 3 条知识片段");
  });

  it("steps 与独立 reasoning 并存时，过程面板同时展示两者", () => {
    const message: Message = {
      role: "project",
      content: "已根据知识库回答。",
      reasoning: "我先核对知识库返回的文件清单。",
      steps: [
        { type: "action", label: "检索", title: "Knowledge Search", icon: "Search", detail: "读取了 1 个文件" },
      ],
    };

    const { container } = render(<ChatMessage message={message} index={8} />);
    fireEvent.click(container.querySelector(".message-process__toggle")!);

    expect(screen.getByText("我先核对知识库返回的文件清单。")).toBeTruthy();
    expect(screen.getByText("Knowledge Search")).toBeTruthy();
  });
});

describe("ChatMessage · 流式展开与结束自动折叠（单一滚动容器）", () => {
  const streamingMessage = (text: string): Message => ({
    role: "project",
    content: "",
    steps: [
      { type: "reasoning", text },
      { type: "tool_call", name: "list_files", arguments: JSON.stringify({ path: "src" }), result: "找到 5 个文件" },
    ],
  });

  /** 过程区展开态读取：思考与工具共用同一条 DSH 式过程记录。 */
  const processExpanded = (container: HTMLElement) =>
    container.querySelector(".message-process__toggle")!.getAttribute("aria-expanded") === "true";

  it("推理内容区不再是独立滚动容器：不再渲染内层「最新」浮层", () => {
    const { container } = render(
      <ChatMessage message={streamingMessage("第一段思考")} index={30} isStreaming />,
    );
    expect(container.querySelector(".message-process__body")).not.toBeNull();
    // 内层跟随 UI 已移除：贴底只由消息列表（MainChatView）负责
    expect(container.querySelector(".message-process__follow")).toBeNull();
  });

  it("流式进行中：过程区自动展开，思考预览与工具内容都能看到", () => {
    const { container } = render(
      <ChatMessage message={streamingMessage("第一段思考")} index={31} isStreaming />,
    );
    expect(processExpanded(container)).toBe(true);
    expect(screen.getByText("第一段思考")).toBeTruthy();
    expect(screen.getByText("List Files")).toBeTruthy();
  });

  it("流式结束：过程区自动折叠为一行摘要", () => {
    const { container, rerender } = render(
      <ChatMessage message={streamingMessage("第一段思考")} index={32} isStreaming />,
    );
    expect(processExpanded(container)).toBe(true);

    rerender(<ChatMessage message={streamingMessage("第一段思考")} index={32} />);

    expect(processExpanded(container)).toBe(false);
    expect(container.querySelector(".message-process__body")).toBeNull();
    expect(container.querySelector(".message-process__label")).toHaveTextContent("已完成");
  });

  it("已完成的消息：过程区默认收起，用户手动展开后不会被再次自动收起", () => {
    const message = streamingMessage("第一段思考");
    const { container, rerender } = render(<ChatMessage message={message} index={33} />);

    expect(processExpanded(container)).toBe(false);

    fireEvent.click(container.querySelector(".message-process__toggle")!);
    expect(processExpanded(container)).toBe(true);
    expect(screen.getByText("List Files")).toBeTruthy();

    // 非流式状态下的重渲染不应把用户展开的面板收回去
    rerender(<ChatMessage message={message} index={33} />);
    expect(processExpanded(container)).toBe(true);
  });

  it("已完成过程使用本轮真实耗时显示 DSH 式摘要", () => {
    const message: Message = {
      ...streamingMessage("第一段思考"),
      turnUsage: {
        inputTokens: 100,
        outputTokens: 20,
        totalTokens: 120,
        model: "deepseek-r1",
        toolRounds: 1,
        turnDurationMs: 65_000,
      },
    };
    render(<ChatMessage message={message} index={34} />);
    expect(screen.getByRole("button", { name: "已完成，用时 1分5秒" })).toBeTruthy();
  });

});
