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

const QUOTED_QUERY = /(^|\s)@"((?:\\"|[^"\r\n])*)$/u;
const BARE_QUERY = /(^|\s)@([^\s@",，；;。！？!?、]+)$/u;
const FILE_TOKEN = /(^|\s)@(?:"((?:\\"|[^"\r\n])+?)"(?=$|[\s,，；;。！？!?、])|([^\s@",，；;。！？!?、]+))/gu;

function looksLikePath(value: string) {
  return /[/\\]/.test(value) || /\.[^.]+$/.test(value) || value.startsWith(".");
}

function resolveMentionPath(rawPath: string, workspacePath: string) {
  const normalized = rawPath.replace(/\\/g, "/");
  const absolute = /^(?:[A-Za-z]:\/|\/)/.test(normalized);
  return absolute || !workspacePath.trim()
    ? normalized
    : `${workspacePath.replace(/[\\/]+$/, "")}/${normalized}`;
}

export function getFileMentionTrigger(value: string, caretIndex: number): {
  start: number;
  end: number;
  query: string;
} | null {
  const safeCaretIndex = Math.max(0, Math.min(caretIndex, value.length));
  const prefix = value.slice(0, safeCaretIndex);
  const quoted = prefix.match(QUOTED_QUERY);
  const match = quoted ?? prefix.match(BARE_QUERY);
  if (!match || (!quoted && !looksLikePath(match[2]))) return null;
  const suffix = value.slice(safeCaretIndex);
  const remaining = quoted
    ? suffix.match(/^(?:\\"|[^"\r\n])*"/u)?.[0]
    : suffix.match(/^[^\s@",，；;。！？!?、]+/u)?.[0];
  return {
    start: (match.index ?? 0) + match[1].length,
    end: safeCaretIndex + (remaining?.length ?? 0),
    query: match[2].replace(/\\"/g, '"'),
  };
}

/** 搜索只使用工作区相对路径；绝对路径与父目录路径不参与补全。 */
export function getWorkspaceFileSearch(query: string) {
  const relative = query.replace(/\\/g, "/").replace(/^\.\//, "");
  if (/^(?:[A-Za-z]:|\/)/.test(relative) || relative.split("/").includes("..")) return null;
  const nested = relative.includes("/");
  const literal = relative.replace(/[*?\[\]{}]/g, (char) => `[${char}]`);
  return {
    relative,
    nested,
    glob: literal ? `${nested ? "" : "*"}${literal}*` : "*",
  };
}

export function applyFileMention(
  value: string,
  trigger: { start: number; end: number },
  path: string,
): { text: string; caretIndex: number } {
  const before = value.slice(0, trigger.start);
  const after = value.slice(trigger.end);
  const token = `@"${path.replace(/"/g, '\\"')}"`;
  const separator = !after || !/^[\s,，；;。！？!?、]/u.test(after) ? " " : "";
  const text = `${before}${token}${separator}${after}`;
  return { text, caretIndex: before.length + token.length + separator.length };
}

/** 使用 @"路径" 消除含空格文件名与正文的边界歧义。 */
export function buildWorkspaceFileMentions(
  value: string,
  workspacePath: string,
): { context: string | undefined; mentions: WorkspaceFileMention[] } {
  const seen = new Set<string>();
  const mentions: WorkspaceFileMention[] = [];
  for (const [, , quoted, bare] of value.matchAll(FILE_TOKEN)) {
    const raw = quoted?.replace(/\\"/g, '"') ?? bare;
    if (!raw?.trim() || (quoted === undefined && !looksLikePath(raw))) continue;
    const path = resolveMentionPath(raw, workspacePath);
    const key = /^[A-Za-z]:\//.test(path) || path.startsWith("//") ? path.toLowerCase() : path;
    if (seen.has(key)) continue;
    seen.add(key);
    const pathParts = path.split("/");
    mentions.push({ path, name: pathParts[pathParts.length - 1] || path, size: null });
  }
  const lines = mentions.map(({ path }) => `- ${JSON.stringify(path)}`);
  const context = lines.length
    ? `【用户引用的工作区文件】以下仅为路径引用；相对路径已按当前工作目录补全。按需用文件读取工具访问，不要假设文件内容。\n${lines.join("\n")}`
    : undefined;
  return { context, mentions };
}

/** 输入层不主动快照 @引用；只有显式附件才走原有附件快照。 */
export function toChatAttachments(mentions: readonly WorkspaceFileMention[]): ChatAttachment[] {
  return mentions.map((mention) => ({ path: mention.path, name: mention.name, size: mention.size }));
}
