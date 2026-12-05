import type { ChatAttachment } from "../adapters/types";

/**
 * 工作区 @文件 引用：
 * - 只携带路径，不读取文件正文；
 * - 相对路径按当前会话有效工作目录补全；
 * - 绝对路径保持不变，模型仍可用读取工具按需访问。
 */
export type WorkspaceFileMention = {
  path: string;
  name: string;
  size: null;
};

const FILE_PATTERN = /(^|\s)@((?:[A-Za-z]:)?[^\s@,，；;]+)$/;

function looksLikePath(value: string) {
  return value.includes("/") || value.includes("\\") || value.includes(".");
}

export function getFileMentionTrigger(value: string, caretIndex: number): {
  start: number;
  end: number;
  query: string;
} | null {
  const safeCaretIndex = Math.max(0, Math.min(caretIndex, value.length));
  const prefix = value.slice(0, safeCaretIndex);
  const match = prefix.match(FILE_PATTERN);
  if (!match?.[2]) {
    return null;
  }
  if (!looksLikePath(match[2])) {
    return null;
  }
  return {
    start: safeCaretIndex - match[2].length - 1,
    end: safeCaretIndex,
    query: match[2],
  };
}

export function applyFileMention(
  value: string,
  trigger: { start: number; end: number },
  path: string,
): { text: string; caretIndex: number } {
  const before = value.slice(0, trigger.start);
  const after = value.slice(trigger.end);
  const needsLeadingSpace = before.length > 0 && !/\s$/.test(before) && !/^\s/.test(after);
  const suffix = after.replace(/^[ \t]+/, "");
  const separator = suffix.length === 0 || suffix.startsWith("\n") ? "" : " ";
  const text = `${before}${needsLeadingSpace ? " " : ""}${path}${separator}${suffix}`;
  return {
    text,
    caretIndex: Math.min(before.length + (needsLeadingSpace ? 1 : 0) + path.length + separator.length, text.length),
  };
}

export function buildWorkspaceFileMentions(
  value: string,
  workspacePath: string,
): { context: string | undefined; mentions: WorkspaceFileMention[] } {
  if (!value.includes("@")) {
    return { context: undefined, mentions: [] };
  }
  const seen = new Set<string>();
  const mentions: WorkspaceFileMention[] = [];
  const contextLines: string[] = [];
  for (const match of value.matchAll(/(^|\s)@((?:[A-Za-z]:)?[^\s@,，；;]+)/gu)) {
    const raw = match[2]?.trim();
    if (!raw || !looksLikePath(raw)) continue;
    const trimmed = raw.replace(/^[\\/]+/, "");
    const absolute = /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith("/") || trimmed.startsWith("\\\\");
    const path = absolute
      ? trimmed.replace(/\\/g, "/")
      : workspacePath.trim()
        ? `${workspacePath.replace(/[\\/]+$/, "")}/${trimmed.replace(/\\/g, "/")}`
        : trimmed;
    if (seen.has(path.toLocaleLowerCase())) continue;
    seen.add(path.toLocaleLowerCase());
    mentions.push({ path, name: path.split(/[\\/]/).pop() || path, size: null });
    contextLines.push(`- ${path}`);
  }
  const context = contextLines.length > 0
    ? `【用户引用的工作区文件】以下仅为路径引用；相对路径已按当前工作目录补全。按需用文件读取工具访问，不要假设文件内容。\n${contextLines.join("\n")}`
    : undefined;
  return { context, mentions };
}

/** 输入层不主动快照 @引用；只有显式附件才走原有附件快照。 */
export function toChatAttachments(mentions: readonly WorkspaceFileMention[]): ChatAttachment[] {
  return mentions.map((mention) => ({ path: mention.path, name: mention.name, size: mention.size }));
}
