import { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  BookOpen,
  ChevronDown,
  Copy,
  FileCode2,
  FileDown,
  GitBranch,
  LoaderCircle,
  Paperclip,
  Pencil,
  RefreshCw,
  UsersRound,
  MessagesSquare,
} from "lucide-react";
import type { ChatAttachment, ChatImage, ChatStep, ChatToolCallResult, Message } from "../adapters/types";
import type { FileDiff } from "../chat/fileDiff";
import { getAllLocalCommands } from "../chat/skills";
import { BUILTIN_SLASH_COMMANDS } from "../chat/builtinCommands";
import KnowledgeSourceCard from "./knowledge/KnowledgeSourceCard";
import { renderMarkdown } from "../app/renderMarkdown";
import { stripStructuredOutputBlocks } from "../hooks/chatRuntimeHelpers";
import MessageReferenceCard from "./MessageReferenceCard";
import { formatCompactionTrace, type CompactionTrace } from "../chat/compactionTrace";
import { getToolActionMeta, isFileProducingTool, getFileBadgeLabel, extractToolFilePath, type ChangeEntry } from "../chat/toolActionMap";
import { countIncompleteToolSteps, isResolvedAsSuccess } from "../chat/stepSettlement";
import { ExecutionTimeline, formatToolArgs, formatToolResult } from "./ExecutionTimeline";
import ArtifactCards from "./ArtifactCards";
import AttachmentChip from "./AttachmentChip";
import { readText } from "@tauri-apps/plugin-clipboard-manager";
import { savePastedFileAttachment, compressImageBlob } from "./attachmentUtils";
import { ExpertIcon } from "./icons/OmniIcons";
import { getMessageReferenceAnchor } from "../chat/sessionMessageReference";

/** 用户消息正文 + 附件 + 图片的混合片段：文本段与附件/图片段交错，按 offset 决定先后顺序 */
type UserMessageSegment =
  | { kind: "text"; text: string }
  | { kind: "attachment"; attachment: ChatAttachment }
  | { kind: "image"; image: ChatImage };

/**
 * 用户消息的附件/图片统一排在正文之前（「统一在前方」）。
 * 不再按上传时的光标位置（offset）交错插入——textarea 无法在文字流内嵌 chip，
 * 光标中/后的位置在预览与渲染里都难以对齐，故简化为：所有附件与图片一律在正文前面。
 * 附件按数组顺序、图片按数组顺序，整体置于正文之前。
 */
export function buildUserMessageSegments(
  content: string | undefined,
  attachments: ChatAttachment[],
  images: ChatImage[] = [],
): UserMessageSegment[] {
  const safeContent = content ?? "";
  const segments: UserMessageSegment[] = [];

  for (const attachment of attachments) {
    segments.push({ kind: "attachment", attachment });
  }
  for (const image of images) {
    segments.push({ kind: "image", image });
  }
  if (safeContent) {
    segments.push({ kind: "text", text: safeContent });
  }

  return segments;
}

function splitKnownCommands(content: string, selectedCommand?: string) {
  const knownCommands = new Set(getAllLocalCommands().map((command) => command.command.toLocaleLowerCase()));
  for (const command of BUILTIN_SLASH_COMMANDS) {
    knownCommands.add(command.command.toLocaleLowerCase());
    for (const alias of command.aliases ?? []) knownCommands.add(alias.toLocaleLowerCase());
  }
  if (selectedCommand) knownCommands.add(selectedCommand.toLocaleLowerCase());

  const segments: Array<{ text: string; command: boolean }> = [];
  const tokenPattern = /(^|[\s,，.。!?！？;；:：、([{"'`“”‘’「」『』【】])\/([^\s,，.。!?！？;；:：、()[\]{}"'`“”‘’「」『』【】]+)/gu;
  let cursor = 0;
  for (const match of content.matchAll(tokenPattern)) {
    const boundary = match[1] ?? "";
    const token = `/${match[2] ?? ""}`;
    const start = match.index ?? 0;
    const tokenStart = start + boundary.length;
    if (/[A-Za-z][A-Za-z0-9+.-]*:$/.test(content.slice(0, tokenStart))) continue;
    if (!knownCommands.has(token.toLocaleLowerCase())) continue;
    if (tokenStart > cursor) segments.push({ text: content.slice(cursor, tokenStart), command: false });
    segments.push({ text: token, command: true });
    cursor = tokenStart + token.length;
  }
  if (cursor < content.length) segments.push({ text: content.slice(cursor), command: false });
  return segments.length > 0 ? segments : [{ text: content, command: false }];
}

function formatMessageClock(time: number, now: number = Date.now()) {
  const date = new Date(time);
  const reference = new Date(now);
  const pad = (value: number) => String(value).padStart(2, "0");
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const sameDay = date.getFullYear() === reference.getFullYear()
    && date.getMonth() === reference.getMonth()
    && date.getDate() === reference.getDate();
  if (sameDay) return clock;
  const dateLabel = date.getFullYear() === reference.getFullYear()
    ? `${date.getMonth() + 1}/${date.getDate()}`
    : `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
  return `${dateLabel} ${clock}`;
}

interface ChatMessageProps {
  message: Message;
  index?: number;
  isStreaming?: boolean;
  isEditing?: boolean;
  isReferenced?: boolean;
  currentSessionId?: string | null;
  onCopy?: (message: Message) => void;
  onEdit?: (index: number) => void;
  onCancelEdit?: () => void;
  onSubmitEdit?: (index: number, content: string, images?: ChatImage[], attachments?: ChatAttachment[]) => void;
  onRegenerate?: (index: number) => void;
  onSaveAsMarkdown?: (message: Message) => void | Promise<void>;
  /** 打开右侧变更面板（按事件总线通知 MainChatView 切换 tab） */
  onOpenChangesPanel?: (entries: ChangeEntry[]) => void;
  /** 点击 /search_files 命中行：在右侧产物面板打开该文件并定位行号 */
  onOpenFileLocation?: (path: string, line: number) => void;
  /** 点击 /search_sessions / /read_session 锚点：跳回对应会话消息（跨会话由调用方切换会话） */
  onJumpToMessageAnchor?: (anchor: string) => void;
  /** 点击消息中的文件附件：在右侧产物面板打开该文件 */
  onOpenAttachment?: (path: string) => void;
  /** 用户显式引用该消息：调用方用当前会话身份生成稳定锚点和只读摘录。 */
  onReferenceMessage?: (messageIndex: number) => void;
  /** 复制当前 Host 轮次前缀，开启不重放历史工具的新分支。 */
  onForkFromTurn?: (messageIndex: number, turn: number) => void;
  onOpenBackgroundSession?: (runId: string) => void;
  getProjectLabel?: (projectId: string) => string | undefined;
}

function ChatMessage({
  message,
  index,
  isStreaming,
  isEditing,
  isReferenced = false,
  currentSessionId,
  onCopy,
  onEdit,
  onCancelEdit,
  onSubmitEdit,
  onRegenerate,
  onSaveAsMarkdown,
  onOpenChangesPanel,
  onOpenFileLocation,
  onJumpToMessageAnchor,
  onOpenAttachment,
  onReferenceMessage,
  onForkFromTurn,
  onOpenBackgroundSession,
  getProjectLabel,
}: ChatMessageProps) {
  const isToolMessage = message.role === "tool";
  const isUser = message.role === "user";
  const visibleProjectContent = useMemo(
    () => (isUser ? message.content : stripStructuredOutputBlocks(message.content)),
    [isUser, message.content],
  );
  const renderedProjectContent = useMemo(
    () => (isUser ? null : renderMarkdown(visibleProjectContent)),
    [isUser, visibleProjectContent],
  );

  const [editValue, setEditValue] = useState(message.content);
  // 编辑态下附件的可变副本：用户可删除旧附件，也可在文本框粘贴新文件/图片，
  // 提交时随 onSubmitEdit 回传，覆盖原消息的 images / attachments。
  const [editImages, setEditImages] = useState<ChatImage[]>(message.images ?? []);
  const [editAttachments, setEditAttachments] = useState<ChatAttachment[]>(message.attachments ?? []);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const knowledgeSources = message.knowledgeContext?.sources ?? [];
  const documentInventory = message.knowledgeContext?.documentInventory;
  const knowledgeSourceGroups = useMemo(() => {
    const groups = new Map<string, typeof knowledgeSources>();
    for (const source of knowledgeSources) {
      const key = source.documentId || `${source.sourceName}:${source.sourcePath ?? ""}`;
      const group = groups.get(key);
      if (group) {
        group.push(source);
      } else {
        groups.set(key, [source]);
      }
    }
    return Array.from(groups, ([id, sources]) => ({ id, name: sources[0]?.sourceName ?? "知识文档", sources }));
  }, [knowledgeSources]);
  const artifactSectionRef = useRef<HTMLDivElement>(null);
  const artifactCount = message.artifacts?.length ?? 0;
  /** 所有「产出/修改文件」的工具步骤，用于「查看所有变更」弹层。
   *  与 stepSettlement.ts 共享 isResolvedAsSuccess 兜底：流式期间 race 让 step.status
   *  遗留为 running 但 result 已带回成功信息时，依旧作为「已完成变更」计入，
   *  避免「摘要显示已完成 · 6 个动作」但 footer 区无「查看所有变更」按钮。 */
  const changeEntries = useMemo<ChangeEntry[]>(() => {
    const sourceTools: Array<{
      name: string;
      arguments: string;
      result: string;
      isError?: boolean;
      recovery?: "unknown-outcome" | "not-dispatched" | "policy-stopped";
      path?: string;
      fileDiff?: FileDiff;
    }> = (
      message.steps && message.steps.length > 0
        ? (message.steps as ChatStep[]).filter(
            (s): s is Extract<ChatStep, { type: "tool_call" }> =>
              s.type === "tool_call" && !s.recovery && (isResolvedAsSuccess(s) || !s.status),
          )
        : (message.toolCallResults ?? []).map((t) => ({
            name: t.name,
            arguments: t.arguments,
            result: t.result,
            isError: t.isError,
            recovery: t.recovery,
            path: t.path,
            fileDiff: t.fileDiff,
          }))
    );
    const toolEntries = sourceTools
      .filter((t) => !t.recovery && !t.isError && isFileProducingTool(t.name))
      .map((t) => {
        const meta = getToolActionMeta(t.name);
        const path = t.path ?? extractToolFilePath(t.arguments, t.name);
        return {
          name: t.name,
          verb: meta.verb,
          title: meta.title,
          Icon: meta.icon,
          path,
          badge: getFileBadgeLabel(t.name),
          argsSummary: formatToolArgs(t.arguments),
          resultPreview: formatToolResult(t.result),
          isError: t.isError,
          diff: t.fileDiff,
        };
      });
    const workspaceChanges = message.workspaceChanges;
    if (!workspaceChanges) return toolEntries;

    const normalizePath = (path: string) => {
      let normalized = path.trim().replace(/^\\\\\?\\/, "").replace(/[\\/]+/g, "/").replace(/\/$/, "");
      if (!/^(?:[a-z]:\/|\/)/i.test(normalized)) {
        normalized = `${workspaceChanges.workspacePath.replace(/[\\/]+/g, "/").replace(/\/$/, "")}/${normalized}`;
      }
      return /^[a-z]:\//i.test(normalized) ? normalized.toLocaleLowerCase() : normalized;
    };
    const changedPaths = new Set(workspaceChanges.files.map((file) => normalizePath(file.absolutePath)));
    const uncoveredPaths = new Set(workspaceChanges.uncoveredPaths.map(normalizePath));
    const fallbackEntries = toolEntries.filter((entry) => {
      if (!entry.path) return false;
      const path = normalizePath(entry.path);
      return !changedPaths.has(path) && uncoveredPaths.has(path);
    });
    const workspaceEntries: ChangeEntry[] = workspaceChanges.files.map((file) => ({
      name: "workspace_snapshot",
      verb: "变更",
      title: file.path,
      Icon: FileCode2,
      path: file.absolutePath,
      badge: file.status === "added" ? "新增" : file.status === "deleted" ? "删除" : "已修改",
      argsSummary: file.path,
      resultPreview: file.unavailableReason === "binary"
        ? "二进制文件，无法显示行级 diff"
        : file.unavailableReason === "oversized"
          ? "文件超过大小限制，无法显示 diff"
          : file.unavailableReason === "diffLimit"
            ? "变更内容较大，已跳过 diff 预览"
            : "本轮工作区净变更",
      diff: file.diffContent
        ? {
            filename: file.path,
            insertions: Math.max(0, file.additions),
            deletions: Math.max(0, file.deletions),
            diffContent: file.diffContent,
          }
        : undefined,
      workspaceStatus: file.status,
      unavailableReason: file.unavailableReason ?? undefined,
      additions: file.additions,
      deletions: file.deletions,
    }));
    return [...workspaceEntries, ...fallbackEntries];
  }, [message.steps, message.toolCallResults, message.workspaceChanges]);
  const changeCount = changeEntries.length;
  /** 用户消息：附件/图片统一排在正文之前（与 composer 输入框预览一致） */
  const userSegments = useMemo(
    () => buildUserMessageSegments(message.content, message.attachments ?? [], message.images ?? []),
    [message.content, message.attachments, message.images],
  );

  useEffect(() => {
    if (!isEditing) return;
    setEditValue(message.content ?? "");
    setEditImages(message.images ?? []);
    setEditAttachments(message.attachments ?? []);
    window.requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      textarea.focus();
      textarea.selectionStart = textarea.value.length;
      textarea.selectionEnd = textarea.value.length;
      textarea.style.height = "auto";
      textarea.style.height = `${Math.min(textarea.scrollHeight, 220)}px`;
    });
  }, [isEditing, message.content]);

  // 工具结果消息已合并到对应 assistant 的 toolCallResults，不单独渲染；
  // 提前返回必须放在所有 Hook 之后，避免流式时消息角色变化触发条件 Hook。
  if (isToolMessage) return null;

  // 编辑态：通过 Tauri 文件对话框补充图片/文件附件（与输入框上传同一套逻辑）
  const appendEditImageFiles = (files: File[], insertOffset = 0) => {
    const imageFiles = files.filter((file) => file.type.startsWith("image/"));
    if (imageFiles.length === 0) return;

    void Promise.all(
      imageFiles.map((file) =>
        compressImageBlob(file).then((src) => ({
          src,
          name: file.name?.trim() || "Clipboard Image.png",
          offset: insertOffset,
        })),
      ),
    ).then((nextImages) => {
      setEditImages((prev) => [...prev, ...nextImages.filter((entry) => entry.src.length > 0)]);
    });
  };

  const handleEditPaste = (event: React.ClipboardEvent) => {
    // 同步采样编辑框光标位置：下面的 savePastedFileAttachment 是异步的，届时 event 已不可用。
    const pasteOffset = textareaRef.current?.selectionStart ?? editValue.length;

    // 剪贴板同时携带文件（CF_HDROP）时，Chromium/WebView2 会切「文件模式」导致 getData("text/plain") 空，
    // 但系统剪贴板 CF_UNICODETEXT 仍在。先同步取文字，取不到再用 Tauri readText() 异步补回。
    const pastedText = event.clipboardData.getData("text/plain") ?? "";
    const insertPastedText = (textToInsert: string = pastedText) => {
      if (!textToInsert) return;
      const nextValue = editValue.slice(0, pasteOffset) + textToInsert + editValue.slice(pasteOffset);
      setEditValue(nextValue);
      window.requestAnimationFrame(() => {
        const textarea = textareaRef.current;
        if (!textarea) return;
        const nextCaret = pasteOffset + textToInsert.length;
        textarea.focus();
        textarea.setSelectionRange(nextCaret, nextCaret);
      });
    };
    const fallbackReadSystemText = () => {
      void readText()
        .then((systemText) => insertPastedText(systemText ?? ""))
        .catch(() => {
          // 非 Tauri 环境或权限不足：至少保留文件。
        });
    };

    const clipboardFiles = event.clipboardData.files;
    if (clipboardFiles && clipboardFiles.length > 0) {
      event.preventDefault();
      // 先把文字插回编辑框：否则上面的 preventDefault 会把文字的默认粘贴一起取消。
      insertPastedText();
      if (!pastedText) fallbackReadSystemText();

      const fileList = Array.from(clipboardFiles);
      const imageFiles = fileList.filter((file) => file.type.startsWith("image/"));
      const docFiles = fileList.filter((file) => !file.type.startsWith("image/"));

      if (imageFiles.length > 0) {
        appendEditImageFiles(imageFiles, pasteOffset);
      }

      if (docFiles.length > 0) {
        void (async () => {
          const nextAttachments: ChatAttachment[] = [];
          for (const file of docFiles) {
            const attachment = await savePastedFileAttachment(file);
            if (attachment) {
              nextAttachments.push({ ...attachment, offset: pasteOffset });
            }
          }
          if (nextAttachments.length === 0) return;
          setEditAttachments((prev) => {
            const existingPaths = new Set(prev.map((attachment) => attachment.path));
            return [...prev, ...nextAttachments.filter((attachment) => !existingPaths.has(attachment.path))];
          });
        })();
      }
      return;
    }

    const items = event.clipboardData.items;
    for (const item of items) {
      if (item.type.startsWith("image/")) {
        event.preventDefault();
        insertPastedText();
        if (!pastedText) fallbackReadSystemText();
        const blob = item.getAsFile();
        if (blob) appendEditImageFiles([blob], textareaRef.current?.selectionStart ?? editValue.length);
        break;
      }
    }
  };

  /** 编辑框预览：附件与图片统一排在正文之前，与最终消息渲染顺序一致 */
  const composedEditMedia = (() => {
    type Media =
      | { kind: "image"; image: ChatImage; key: string }
      | { kind: "attachment"; attachment: ChatAttachment; key: string };
    const items: Media[] = [];
    editAttachments.forEach((attachment) =>
      items.push({ kind: "attachment", attachment, key: `edit-att-${attachment.path}` }),
    );
    editImages.forEach((image, imageIndex) =>
      items.push({ kind: "image", image, key: `edit-img-${imageIndex}-${image.src.slice(0, 16)}` }),
    );
    return items;
  })();

  return (
    <div data-message-index={index} data-follow-up-echo={index === undefined || undefined} className={`message-row animate-fade-in flex flex-col ${isUser ? "message-row--user items-end" : "items-start"}`}>
      {isUser && isEditing && index !== undefined ? (
        <div className="message-edit-box">
          <div className="message-edit-box__row">
            {(editImages.length > 0 || editAttachments.length > 0) && (
              <div className="message-edit-box__attachments">
                {composedEditMedia.map((media, mediaIndex) =>
                  media.kind === "image" ? (
                    <AttachmentChip
                      key={media.key}
                      src={media.image.src}
                      name={media.image.name ?? `image_${mediaIndex + 1}.png`}
                      index={mediaIndex}
                      removable
                      onRemove={() => setEditImages((prev) => prev.filter((item) => item !== media.image))}
                    />
                  ) : (
                    <AttachmentChip
                      key={media.key}
                      src={media.attachment.path}
                      name={media.attachment.name}
                      index={mediaIndex}
                      size={media.attachment.size}
                      removable
                      onRemove={() => setEditAttachments((prev) => prev.filter((item) => item !== media.attachment))}
                      onClick={
                        !media.attachment.path.startsWith("data:")
                          ? () => onOpenAttachment?.(media.attachment.path)
                          : undefined
                      }
                    />
                  ),
                )}
              </div>
            )}
            <textarea
              ref={textareaRef}
              value={editValue}
              onChange={(event) => {
                setEditValue(event.target.value);
                event.currentTarget.style.height = "auto";
                event.currentTarget.style.height = `${Math.min(event.currentTarget.scrollHeight, 220)}px`;
              }}
              onPaste={handleEditPaste}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  onCancelEdit?.();
                }
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  if (editValue.trim()) {
                    onSubmitEdit?.(index, editValue.trim(), editImages, editAttachments);
                  }
                }
              }}
              className="message-edit-box__textarea"
              rows={1}
            />
          </div>
          <div className="message-edit-box__footer">
            <div className="message-edit-box__hint" title="提交后从此条往下所有消息与产物都会保留，仅删除其后的对话回合">
              <AlertCircle size={13} strokeWidth={1.8} />
              <span>编辑后将从此处重新开始对话，已有产物不会被删除</span>
            </div>
            <div className="message-edit-box__actions">
              <button type="button" className="message-edit-box__button" onClick={onCancelEdit}>
                取消
              </button>
              <button
                type="button"
                className="message-edit-box__button message-edit-box__button--primary"
                disabled={!editValue.trim()}
                onClick={() => onSubmitEdit?.(index, editValue.trim(), editImages, editAttachments)}
              >
                发送
              </button>
            </div>
          </div>
        </div>
      ) : isUser ? (
        <div className="message-user-bubble">
          {userSegments.some((segment) => segment.kind !== "text") && (
            <div className="message-user-attachments">
              <span className="message-user-media-label">
                <Paperclip size={13} strokeWidth={1.8} />
                <span>附件</span>
              </span>
              {userSegments.map((segment, segmentIndex) => {
                if (segment.kind === "text") return null;
                if (segment.kind === "attachment") {
                  return (
                    <AttachmentChip
                      key={`attachment-${segment.attachment.path}-${segmentIndex}`}
                      src={segment.attachment.path}
                      name={segment.attachment.name}
                      index={segmentIndex}
                      size={segment.attachment.size}
                      onClick={
                        onOpenAttachment && !segment.attachment.path.startsWith("data:")
                          ? () => onOpenAttachment(segment.attachment.path)
                          : undefined
                      }
                    />
                  );
                }
                return (
                  <AttachmentChip
                    key={`image-${segmentIndex}`}
                    src={segment.image.src}
                    name={segment.image.name ?? `image_${segmentIndex + 1}.png`}
                    index={segmentIndex}
                  />
                );
              })}
            </div>
          )}
          {(message.workspaceFileMentions?.length || message.selectedKnowledgeCollection || message.selectedExpert || message.selectedExpertTeam || message.selectedMode) && (
            <div className="message-user-context-list">
              {message.workspaceFileMentions?.map((mention) => (
                <div
                  key={`workspace-file-${mention.path}`}
                  className="message-user-context message-user-context--file"
                  title={`本轮 @ 的工作区文件（只引用路径）：${mention.path}`}
                >
                  <FileCode2 className="message-user-context__icon" size={14} strokeWidth={1.8} />
                  <span className="message-user-context__label">文件</span>
                  <span className="message-user-context__name">{mention.name || mention.path.split(/[\\/]/).pop() || mention.path}</span>
                </div>
              ))}
              {message.selectedKnowledgeCollection && (
                <div
                  className="message-user-context message-user-context--knowledge"
                  title={`本轮使用知识库：${message.selectedKnowledgeCollection.name}`}
                >
                  <BookOpen className="message-user-context__icon" size={14} strokeWidth={1.8} />
                  <span className="message-user-context__label">知识库</span>
                  <span className="message-user-context__name">{message.selectedKnowledgeCollection.name}</span>
                </div>
              )}
              {message.selectedExpert && (
                <div
                  className="message-user-context message-user-context--expert"
                  title={`本轮使用专家：${message.selectedExpert.name}`}
                >
                  <ExpertIcon className="message-user-context__icon" size={14} strokeWidth={1.8} />
                  <span className="message-user-context__label">专家</span>
                  <span className="message-user-context__name">{message.selectedExpert.name}</span>
                </div>
              )}
              {message.selectedExpertTeam && (
                <span className="message-user-context__item message-user-context__item--expert" title={`本轮协作专家团：${message.selectedExpertTeam.name}`}>
                  <UsersRound size={13} strokeWidth={1.8} />
                  <span className="message-user-context__name">{message.selectedExpertTeam.name}</span>
                </span>
              )}
              {message.selectedMode && (
                <div
                  className={`message-user-context message-user-context--mode message-user-context--${message.selectedMode.kind}`}
                  title={`本轮使用${message.selectedMode.kind === "skill" ? "技能" : "工具"}：${message.selectedMode.name}`}
                >
                  <span className="message-user-context__icon message-user-context__command">/</span>
                  <span className="message-user-context__label">{message.selectedMode.kind === "skill" ? "技能" : "工具"}</span>
                  <span className="message-user-context__name">{message.selectedMode.name}</span>
                </div>
              )}
            </div>
          )}
          {message.sessionMessageReferences?.length ? (
            <div className="message-user-references">
              {message.sessionMessageReferences.map((reference) => (
                <MessageReferenceCard
                  key={`session-reference-${getMessageReferenceAnchor(reference)}`}
                  reference={reference}
                  currentSessionId={currentSessionId}
                  onJump={onJumpToMessageAnchor}
                />
              ))}
            </div>
          ) : null}
          {userSegments.map((segment, segmentIndex) => {
            if (segment.kind !== "text") return null;
            const commandSegments = splitKnownCommands(segment.text, message.selectedMode?.command);
            return (
              <div key={`text-${segmentIndex}`} className="message-user-text whitespace-pre-wrap break-words">
                {commandSegments.map((part, partIndex) => part.command
                  ? <span key={`command-${partIndex}`} className="message-user-command-token">{part.text}</span>
                  : <span key={`text-${partIndex}`}>{part.text}</span>)}
              </div>
            );
          })}
        </div>
      ) : (
        <div className="message-project">
          {/* DSH 式过程折叠：思考与工具执行合并到一条过程记录，最终回答单独留在下方。 */}
          <ProcessBlock
            reasoning={message.reasoning}
            toolCallResults={message.toolCallResults}
            steps={message.steps}
            isStreaming={isStreaming}
            interrupted={message.agentHost?.interrupted}
            turnDurationMs={message.turnUsage?.turnDurationMs ?? message.turnUsage?.modelDurationMs}
            onOpenFileLocation={onOpenFileLocation}
            onJumpToMessageAnchor={onJumpToMessageAnchor}
            onOpenBackgroundSession={onOpenBackgroundSession}
            getProjectLabel={getProjectLabel}
          />
          {visibleProjectContent.trim() && (
            <div className="message-response markdown-body">
              {renderedProjectContent}
            </div>
          )}
          <CompactionTraceList traces={message.compactionTraces} />
          {knowledgeSources.length || documentInventory ? (
            <section className="message-knowledge-sources">
              <details className="message-knowledge-sources__disclosure">
                <summary className="message-knowledge-sources__summary">
                  <BookOpen size={15} aria-hidden="true" />
                  <span className="message-knowledge-sources__summary-title">
                    {documentInventory ? `知识库文件 · ${documentInventory.collectionName}` : "知识来源"}
                  </span>
                  <span className="message-knowledge-sources__summary-count">
                    {documentInventory
                      ? `${documentInventory.documents.length} 个文件`
                      : `${knowledgeSources.length} 个片段 · ${knowledgeSourceGroups.length} 份文档`}
                  </span>
                  <ChevronDown className="message-knowledge-sources__chevron" size={15} aria-hidden="true" />
                </summary>
                {documentInventory ? (
                  documentInventory.documents.length > 0 ? (
                    <div className="message-knowledge-inventory" role="list">
                      {documentInventory.documents.map((document) => (
                        <div className="message-knowledge-inventory__item" role="listitem" key={document.id}>
                          <span className="message-knowledge-inventory__name">{document.name}</span>
                          <span className="message-knowledge-inventory__meta">
                            {document.processingStatus && document.processingStatus !== "searchable"
                              ? document.processingStatus
                              : `${document.chunkCount} 个片段`}
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="message-knowledge-inventory__empty">该知识库当前没有已导入的文件</div>
                  )
                ) : (
                  <div className="message-knowledge-sources__groups">
                    {knowledgeSourceGroups.map((group) => (
                      <details className="message-knowledge-source-group" key={group.id}>
                        <summary className="message-knowledge-source-group__summary">
                          <span className="message-knowledge-source-group__name" title={group.name}>{group.name}</span>
                          <span className="message-knowledge-source-group__count">{group.sources.length} 个片段</span>
                          <ChevronDown className="message-knowledge-source-group__chevron" size={14} aria-hidden="true" />
                        </summary>
                        <div className="message-knowledge-sources__list">
                          {group.sources.map((source, index) => (
                            <KnowledgeSourceCard key={`${source.documentId}-${source.chunkId}-${index}`} source={source} />
                          ))}
                        </div>
                      </details>
                    ))}
                  </div>
                )}
              </details>
            </section>
          ) : null}
          {message.artifacts && message.artifacts.length > 0 ? (
            <div ref={artifactSectionRef}>
              <ArtifactCards artifacts={message.artifacts} />
            </div>
          ) : null}
          {(artifactCount > 0 || changeCount > 0) && (
            <div className="message-aggregate">
              {artifactCount > 0 && (
                <button
                  type="button"
                  className="message-aggregate__link"
                  onClick={() => artifactSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" })}
                >
                  查看所有产物 ({artifactCount})
                </button>
              )}
              {changeCount > 0 && (
                <button
                  type="button"
                  className="message-aggregate__link"
                  onClick={() => onOpenChangesPanel?.(changeEntries)}
                >
                  查看所有变更 ({Math.max(message.workspaceChanges?.total ?? 0, changeCount)})
                </button>
              )}
            </div>
          )}
          {isStreaming && <RunningProgress />}
        </div>
      )}
      {!isStreaming && !isEditing && (
        <div
          className={`message-actions flex flex-wrap items-center gap-1.5 ${
            isUser ? "message-actions--user justify-end" : "message-actions--assistant justify-start"
          }`}
        >
          <MessageActionButton label="复制" onClick={() => onCopy?.(message)}>
            <Copy size={16} strokeWidth={1.8} />
          </MessageActionButton>
          {onReferenceMessage && index !== undefined && (
            <MessageActionButton
              label={isReferenced ? "取消引用该消息" : "引用该消息"}
              pressed={isReferenced}
              onClick={() => onReferenceMessage(index)}
            >
              <MessagesSquare size={16} strokeWidth={1.8} />
            </MessageActionButton>
          )}
          {onForkFromTurn && index !== undefined && !isUser && message.agentHost && (
            <MessageActionButton
              label="从此处分支"
              className="message-fork-button"
              onClick={() => onForkFromTurn(index, message.agentHost!.turn)}
            >
              <span className="message-fork-button__content">
                <GitBranch size={14} strokeWidth={1.8} />
              </span>
            </MessageActionButton>
          )}
          {isUser ? (index !== undefined && onEdit && (
            <MessageActionButton label="重新编辑" onClick={() => onEdit?.(index)}>
              <Pencil size={16} strokeWidth={1.8} />
            </MessageActionButton>
          )) : index !== undefined && (
            <>
              <MessageActionButton label="重新生成" onClick={() => onRegenerate?.(index)}>
                <RefreshCw size={16} strokeWidth={1.8} />
              </MessageActionButton>
              <MessageActionButton label="存为 .md" onClick={() => onSaveAsMarkdown?.(message)}>
                <FileDown size={16} strokeWidth={1.8} />
              </MessageActionButton>
            </>
          )}
          {!isUser && (
            <span className="message-turn-time" title="对话完成时间">
              {formatMessageClock(Date.now())}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

export default memo(ChatMessage);

function MessageActionButton({ label, onClick, children, className, pressed }: { label: string; onClick: () => void; children: React.ReactNode; className?: string; pressed?: boolean }) {
  return (
    <button type="button" className={`message-action-button${className ? ` ${className}` : ""}`} title={label} aria-label={label} aria-pressed={pressed} onClick={onClick}>
      <span className="sr-only">{label}</span>
      <span className="h-4 w-4">{children}</span>
    </button>
  );
}

function CompactionTraceList({ traces }: { traces?: CompactionTrace[] }) {
  if (!traces?.length) return null;
  return (
    <details className="message-compaction-trace">
      <summary className="message-compaction-trace__summary">
        <span>上下文压缩记录</span>
        <span className="message-compaction-trace__count">{traces.length}</span>
      </summary>
      <ul className="message-compaction-trace__list">
        {traces.map((trace) => (
          <li key={trace.id} title={trace.summaryFingerprint ? `摘要指纹：${trace.summaryFingerprint}` : undefined}>
            <span className="message-compaction-trace__time">
              {new Date(trace.at).toLocaleTimeString()}
            </span>
            <span className="message-compaction-trace__detail">
              {formatCompactionTrace(trace)}
            </span>
          </li>
        ))}
      </ul>
    </details>
  );
}

function RunningProgress() {
  const [startedAt] = useState(() => Date.now());
  const [now, setNow] = useState(startedAt);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);

  return (
    <>
      <span className="sr-only" role="status" aria-live="polite">回答仍在处理中</span>
      <div className="message-running-progress" aria-hidden="true">
        <LoaderCircle className="message-running-progress__spinner" size={14} />
        <span>本轮进行中 · 用时 {formatProcessDuration(Math.max(1_000, now - startedAt))}</span>
        <span className="message-running-progress__dots">···</span>
      </div>
    </>
  );
}

// 工具图标 / 动作标签映射已迁移至 src/chat/toolActionMap.ts（getToolActionMeta 等）。
// 执行时间线组件已抽取至 src/components/ExecutionTimeline.tsx（聊天消息与任务面板共用）。

/**
 * DSH 式过程折叠块。
 *
 * 思考与工具执行属于同一个 Turn Process：收起时只显示“执行中 / 已完成，用时 N”；
 * 展开后按 steps 的原始顺序交错呈现“思考 → 工具 → 思考 → 工具”，最终回答始终在
 * 本组件之外。无过程内容时不占用聊天区。
 */
function ProcessBlock({
  reasoning,
  toolCallResults,
  steps,
  isStreaming,
  interrupted,
  turnDurationMs,
  forceExpandSignal,
  onOpenFileLocation,
  onJumpToMessageAnchor,
  onOpenBackgroundSession,
  getProjectLabel,
}: {
  reasoning?: string;
  toolCallResults?: ChatToolCallResult[];
  steps?: ChatStep[];
  isStreaming?: boolean;
  interrupted?: boolean;
  turnDurationMs?: number;
  /** 自增信号：变化时强制展开时间线（供「查看所有变更」按钮触发） */
  forceExpandSignal?: number;
  /** 点击 /search_files 命中行：在产物面板打开文件并定位行号 */
  onOpenFileLocation?: (path: string, line: number) => void;
  onJumpToMessageAnchor?: (anchor: string) => void;
  onOpenBackgroundSession?: (runId: string) => void;
  getProjectLabel?: (projectId: string) => string | undefined;
}) {
  const [expanded, setExpanded] = useState(false);
  /** 用户手动切换过后，本轮结束时不自动覆盖其选择。 */
  const userToggledRef = useRef(false);
  const wasStreamingRef = useRef(false);

  // 与 DSH 一致：执行期间过程展开，Turn 完成后自动收起为一行；用户手动切换优先。
  useEffect(() => {
    const streaming = Boolean(isStreaming);
    if (streaming && !wasStreamingRef.current) {
      userToggledRef.current = false;
      setExpanded(true);
    } else if (!streaming && wasStreamingRef.current && !userToggledRef.current) {
      setExpanded(false);
    }
    wasStreamingRef.current = streaming;
  }, [isStreaming]);

  // 外部「查看所有变更」等信号触发时强制展开
  useEffect(() => {
    if (forceExpandSignal && forceExpandSignal > 0) setExpanded(true);
  }, [forceExpandSignal]);

  const useSteps = Array.isArray(steps) && steps.length > 0;
  const stepReasoning = useSteps
    ? (steps as ChatStep[])
        .filter((s): s is Extract<ChatStep, { type: "reasoning" }> => s.type === "reasoning")
        .map((s) => s.text)
        .join("\n\n")
        .trim()
    : "";
  const standaloneReasoning = reasoning?.trim() ?? "";
  const hasStepReasoning = Boolean(stepReasoning);
  const displaySteps = useSteps
    ? !hasStepReasoning && standaloneReasoning
      ? [{ type: "reasoning" as const, text: standaloneReasoning }, ...(steps as ChatStep[])]
      : (steps as ChatStep[])
    : undefined;
  const trimmedReasoning = hasStepReasoning ? stepReasoning : standaloneReasoning;
  const tools = useSteps
    ? (steps as ChatStep[]).filter((s): s is Extract<ChatStep, { type: "tool_call" }> => s.type === "tool_call")
    : (toolCallResults ?? []);
  const hasReasoning = Boolean(trimmedReasoning);
  /** 引擎级动作（知识检索/历史压缩）与产物步骤也计入「动作」，避免只有这些步骤时被误判为空态 */
  const actionTotal =
    tools.length +
    (useSteps ? (steps as ChatStep[]).filter((s) => s.type === "action" || s.type === "artifact" || s.type === "model_retry").length : 0);
  const isThinking = Boolean(isStreaming) && !hasReasoning && actionTotal === 0;
  const hasProcess = hasReasoning || actionTotal > 0 || Boolean(isStreaming) || interrupted;
  /** 未完成（running 过渡态或已中断定案）的工具步骤数：>0 说明本轮被中断。 */
  const incompleteToolCount = countIncompleteToolSteps(steps as ChatStep[] | undefined);
  const hasUnknownOutcome = tools.some((tool) => tool.recovery === "unknown-outcome");
  const hasNotDispatched = tools.some((tool) => tool.recovery === "not-dispatched");

  if (!hasProcess) return null;

  const stopped = !isStreaming && (
    incompleteToolCount > 0
    || hasUnknownOutcome
    || hasNotDispatched
    || interrupted
  );
  const durationText = formatProcessDuration(turnDurationMs);
  const lastStep = useSteps ? (steps as ChatStep[])[(steps as ChatStep[]).length - 1] : undefined;
  const runningStage = isThinking
    ? "正在分析请求"
    : lastStep?.type === "model_retry"
      ? "模型重试中"
    : lastStep?.type === "tool_call" && lastStep.status === "running"
      ? `${getToolActionMeta(lastStep.name).verb}中`
      : lastStep?.type === "action" && lastStep.status === "running"
        ? `${lastStep.label}中`
        : hasReasoning || isStreaming
          ? "正在思考"
          : "执行中";
  const summaryText = isStreaming
    ? runningStage
    : hasUnknownOutcome
      ? "工具结果待核对"
      : hasNotDispatched
        ? "有工具未派发"
        : stopped
          ? interrupted ? "回复已中断" : "已停止"
          : durationText
            ? `已完成，用时 ${durationText}`
            : "已完成";
  /** 子智能体派遣卡片数（递归嵌套计入），摘要行一眼看出本轮派发了几个子 Agent。 */
  const countSubAgentDispatches = (items: ChatStep[] | undefined): number =>
    (items ?? []).reduce(
      (total, step) =>
        total +
        (step.type === "action" && step.dispatchId ? 1 : 0) +
        (step.type === "action" ? countSubAgentDispatches(step.subSteps) : 0),
      0
    );
  const subAgentCount = countSubAgentDispatches(steps as ChatStep[] | undefined);
  const modelRetryCount = useSteps
    ? new Set((steps as ChatStep[]).filter((step) => step.type === "model_retry").map((step) => step.id)).size
    : 0;
  const summaryWithSubAgents =
    [
      subAgentCount > 0 ? `${subAgentCount} 次子智能体` : "",
      modelRetryCount > 0 ? `模型重试 ${modelRetryCount} 次` : "",
    ].filter(Boolean).reduce((summary, detail) => `${summary} · ${detail}`, summaryText);

  return (
    <div
      className={`message-process ${expanded ? "message-process--expanded" : ""} ${
        isStreaming ? "message-process--running" : ""
      } ${stopped ? "message-process--stopped" : ""}`}
    >
      <button
        type="button"
        className="message-process__toggle"
        onClick={() => {
          userToggledRef.current = true;
          setExpanded((current) => !current);
        }}
        aria-expanded={expanded}
      >
        <span className="message-process__label">{summaryWithSubAgents}</span>
        <ChevronDown
          size={14}
          strokeWidth={1.8}
          className={`message-process__chevron ${expanded ? "message-process__chevron--open" : ""}`}
        />
      </button>
      {expanded && !isThinking && (
        <div className="message-process__body">
          <ExecutionTimeline
            steps={displaySteps}
            legacyReasoning={!useSteps ? reasoning : undefined}
            legacyTools={!useSteps ? toolCallResults : undefined}
            isStreaming={isStreaming}
            onOpenFileLocation={onOpenFileLocation}
            onJumpToMessageAnchor={onJumpToMessageAnchor}
            onOpenBackgroundSession={onOpenBackgroundSession}
            getProjectLabel={getProjectLabel}
          />
        </div>
      )}
    </div>
  );
}

/** 与 DSH 一致：至少显示 1 秒，超过小时后保留时/分/秒。 */
function formatProcessDuration(ms: number | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "";
  const total = Math.max(1, Math.floor(ms / 1_000));
  const hours = Math.floor(total / 3_600);
  const minutes = Math.floor(total / 60) % 60;
  const seconds = total % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}小时`);
  if (total >= 60) parts.push(`${minutes}分`);
  parts.push(`${seconds}秒`);
  return parts.join("");
}
