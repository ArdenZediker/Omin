import { getDefaultWorkspacePath } from "./storage";

export type WorkspaceSessionLite = {
  id?: string | null;
  projectId?: string | null;
  workspacePath?: string;
};

export type WorkspaceProjectLite = {
  id?: string | null;
  workspacePath?: string;
};

/**
 * 统一会话有效工作目录解析：
 * 会话固化目录 → 所属项目目录 → 全局默认目录 → 应用默认目录。
 * UI、IDE 入口、文件引用与工具执行共用同一顺序，避免编辑/执行目录分叉。
 */
export function resolveSessionWorkspace(options: {
  sessionId?: string | null;
  session?: WorkspaceSessionLite | null;
  sessionProject?: WorkspaceProjectLite | null;
  activeProject?: WorkspaceProjectLite | null;
  defaultWorkspacePath?: string | null;
}): string {
  const session = options.session ?? null;
  if (session?.workspacePath?.trim()) {
    return session.workspacePath.trim();
  }

  const project = (options.sessionId && session?.projectId
    ? options.sessionProject
    : options.activeProject)
    ?? options.sessionProject
    ?? options.activeProject;
  if (project?.workspacePath?.trim()) {
    return project.workspacePath.trim();
  }
  if (options.defaultWorkspacePath?.trim()) {
    return options.defaultWorkspacePath.trim();
  }
  return getDefaultWorkspacePath();
}
