import { invoke } from "@tauri-apps/api/core";
import { AGENT_HOST_SESSION_MAP_KEY } from "../app/constants";
import { loadAutomationStorage, loadMemoryStorage, saveAutomationStorage, saveMemoryStorage, persistStorageOperation } from "../app/sqliteStorage";
import type {
  ProjectMemoryRecord,
  Project,
  ChatSession,
  ScheduledTaskRecord,
  SessionSummaryRecord,
  UserPreferenceRecord,
} from "./types";
import {
  PROJECT_MEMORIES_STORAGE_KEY,
  CHAT_PROJECTS_STORAGE_KEY,
  CHAT_SESSIONS_STORAGE_KEY,
  getInitialProjects,
  getInitialChatSessions,
  parseProjectMemoriesSnapshot,
  parseProjectsSnapshot,
  parseChatSessionsSnapshot,
  parseSessionSummariesSnapshot,
  parseScheduledTasksSnapshot,
  parseUserPreferencesSnapshot,
  serializeProjectMemoriesSnapshot,
  serializeProjectsSnapshot,
  serializeChatSessionsSnapshot,
  serializeSessionSummariesSnapshot,
  serializeScheduledTasksSnapshot,
  serializeUserPreferencesSnapshot,
  setDataRootPath,
  SCHEDULED_TASKS_STORAGE_KEY,
  SESSION_SUMMARIES_STORAGE_KEY,
  USER_PREFERENCES_STORAGE_KEY,
} from "./storage";
import { getDataRootInfo } from "../app/storageApi";

type ChatStoragePayload = {
  projectsJson?: string | null;
  sessionsJson?: string | null;
};

type PersistedChatState = {
  projects: Project[];
  sessions: ChatSession[];
  projectMemories: ProjectMemoryRecord[];
  sessionSummaries: SessionSummaryRecord[];
  userPreferences: UserPreferenceRecord[];
  scheduledTasks: ScheduledTaskRecord[];
};

function canUseTauriStorage() {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function getLegacyProjectsJson() {
  if (typeof window === "undefined") return null;
  return localStorage.getItem(CHAT_PROJECTS_STORAGE_KEY);
}

function getLegacySessionsJson() {
  if (typeof window === "undefined") return null;
  return localStorage.getItem(CHAT_SESSIONS_STORAGE_KEY);
}

function getLegacyProjectMemoriesJson() {
  if (typeof window === "undefined") return null;
  return localStorage.getItem(PROJECT_MEMORIES_STORAGE_KEY);
}

function getLegacySessionSummariesJson() {
  if (typeof window === "undefined") return null;
  return localStorage.getItem(SESSION_SUMMARIES_STORAGE_KEY);
}

function getLegacyUserPreferencesJson() {
  if (typeof window === "undefined") return null;
  return localStorage.getItem(USER_PREFERENCES_STORAGE_KEY);
}

function getLegacyScheduledTasksJson() {
  if (typeof window === "undefined") return null;
  return localStorage.getItem(SCHEDULED_TASKS_STORAGE_KEY);
}

export async function loadPersistedChatState(): Promise<PersistedChatState> {
  // 任一权威存储读取失败都禁止把默认空状态当成成功加载并写回。
  let payload: ChatStoragePayload | null = null;
  let memoryPayload: Awaited<ReturnType<typeof loadMemoryStorage>> | null = null;
  let automationPayload: Awaited<ReturnType<typeof loadAutomationStorage>> | null = null;
  const loadErrors: string[] = [];

  if (canUseTauriStorage()) {
    try {
      payload = await invoke<ChatStoragePayload>("load_chat_storage", {
        legacyProjectsJson: getLegacyProjectsJson(),
        legacySessionsJson: getLegacySessionsJson(),
        legacySessionMapJson: localStorage.getItem(AGENT_HOST_SESSION_MAP_KEY),
      });
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error("loadPersistedChatState: load_chat_storage failed", error);
      loadErrors.push(`会话：${String(error)}`);
    }
  }

  try {
    memoryPayload = await loadMemoryStorage();
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error("loadPersistedChatState: loadMemoryStorage failed", error);
    loadErrors.push(`记忆：${String(error)}`);
  }

  try {
    automationPayload = await loadAutomationStorage();
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error("loadPersistedChatState: loadAutomationStorage failed", error);
    loadErrors.push(`提醒：${String(error)}`);
  }

  if (loadErrors.length) throw new Error(`本地数据读取失败，已暂停写入以保护现有数据。${loadErrors.join("；")}`);

  // 缓存数据根路径，供 TS 侧解析应用默认工作目录（与 Rust default_workspace_root 对应）。
  // 即便此处失败也不影响加载——Rust 文件操作仍可解析兜底目录。
  if (canUseTauriStorage()) {
    try {
      const info = await getDataRootInfo();
      if (info?.path) setDataRootPath(info.path);
    } catch {
      // 忽略：缓存仅为展示/写串行化键优化，非必须。
    }
  }

  return {
    projects: payload?.projectsJson ? parseProjectsSnapshot(payload.projectsJson) : getInitialProjects(),
    sessions: payload?.sessionsJson ? parseChatSessionsSnapshot(payload.sessionsJson) : getInitialChatSessions(),
    projectMemories: memoryPayload?.projectMemoriesJson
      ? parseProjectMemoriesSnapshot(memoryPayload.projectMemoriesJson)
      : parseProjectMemoriesSnapshot(getLegacyProjectMemoriesJson()),
    sessionSummaries: memoryPayload?.sessionSummariesJson
      ? parseSessionSummariesSnapshot(memoryPayload.sessionSummariesJson)
      : parseSessionSummariesSnapshot(getLegacySessionSummariesJson()),
    userPreferences: memoryPayload?.userPreferencesJson
      ? parseUserPreferencesSnapshot(memoryPayload.userPreferencesJson)
      : parseUserPreferencesSnapshot(getLegacyUserPreferencesJson()),
    scheduledTasks: automationPayload?.scheduledTasksJson
      ? parseScheduledTasksSnapshot(automationPayload.scheduledTasksJson)
      : parseScheduledTasksSnapshot(getLegacyScheduledTasksJson()),
  };
}

export async function savePersistedChatState(projects: Project[], sessions: ChatSession[]) {
  const projectsJson = serializeProjectsSnapshot(projects);
  const sessionsJson = serializeChatSessionsSnapshot(sessions);

  if (typeof window !== "undefined" && !canUseTauriStorage()) {
    localStorage.setItem(CHAT_PROJECTS_STORAGE_KEY, projectsJson);
    localStorage.setItem(CHAT_SESSIONS_STORAGE_KEY, sessionsJson);
  }

  if (canUseTauriStorage()) {
    try {
      await persistStorageOperation("chat", () => invoke("save_chat_storage", {
        projectsJson,
        sessionsJson,
      }));
      if (typeof window !== "undefined") {
        localStorage.removeItem(CHAT_PROJECTS_STORAGE_KEY);
        localStorage.removeItem(CHAT_SESSIONS_STORAGE_KEY);
      }
      return;
    } catch {
      // Fall back to localStorage below.
    }
  }
  if (typeof window !== "undefined") {
    localStorage.setItem(CHAT_PROJECTS_STORAGE_KEY, projectsJson);
    localStorage.setItem(CHAT_SESSIONS_STORAGE_KEY, sessionsJson);
  }
}

/**
 * **窄写**：只 upsert 传入的会话，不删除任何其他会话。
 *
 * 专供「非整快照写者」（紧凑窗 follower）使用。它内存里的快照不完整 ——
 * 可能缺少另一窗口新建的会话，也可能残留已被删除的会话；整快照落盘会把这两类
 * 错误原样写进数据库（幽灵复活 / 幽灵清理），所以它只能写自己确实拥有的会话。
 */
export async function savePersistedChatSessions(sessions: ChatSession[]) {
  const sessionsJson = serializeChatSessionsSnapshot(sessions);

  if (typeof window !== "undefined" && !canUseTauriStorage()) {
    localStorage.setItem(CHAT_SESSIONS_STORAGE_KEY, sessionsJson);
    return;
  }

  if (canUseTauriStorage()) {
    try {
      await persistStorageOperation("chat", () => invoke("save_chat_sessions", { sessionsJson }));
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error("savePersistedChatSessions: save_chat_sessions failed", error);
    }
  }
}

export async function savePersistedMemoryState(
  projectMemories: ProjectMemoryRecord[],
  sessionSummaries: SessionSummaryRecord[],
  userPreferences: UserPreferenceRecord[]
) {
  const projectMemoriesJson = serializeProjectMemoriesSnapshot(projectMemories);
  const sessionSummariesJson = serializeSessionSummariesSnapshot(sessionSummaries);
  const userPreferencesJson = serializeUserPreferencesSnapshot(userPreferences);

  if (typeof window !== "undefined" && !canUseTauriStorage()) {
    localStorage.setItem(PROJECT_MEMORIES_STORAGE_KEY, projectMemoriesJson);
    localStorage.setItem(SESSION_SUMMARIES_STORAGE_KEY, sessionSummariesJson);
    localStorage.setItem(USER_PREFERENCES_STORAGE_KEY, userPreferencesJson);
  }

  try {
    await saveMemoryStorage({
      projectMemoriesJson,
      sessionSummariesJson,
      userPreferencesJson,
    });
    if (typeof window !== "undefined" && canUseTauriStorage()) {
      localStorage.removeItem(PROJECT_MEMORIES_STORAGE_KEY);
      localStorage.removeItem(SESSION_SUMMARIES_STORAGE_KEY);
      localStorage.removeItem(USER_PREFERENCES_STORAGE_KEY);
    }
  } catch {
    if (typeof window !== "undefined") {
      localStorage.setItem(PROJECT_MEMORIES_STORAGE_KEY, projectMemoriesJson);
      localStorage.setItem(SESSION_SUMMARIES_STORAGE_KEY, sessionSummariesJson);
      localStorage.setItem(USER_PREFERENCES_STORAGE_KEY, userPreferencesJson);
    }
  }
}

export async function savePersistedAutomationState(tasks: ScheduledTaskRecord[]) {
  const scheduledTasksJson = serializeScheduledTasksSnapshot(tasks);

  if (typeof window !== "undefined" && !canUseTauriStorage()) {
    localStorage.setItem(SCHEDULED_TASKS_STORAGE_KEY, scheduledTasksJson);
  }

  try {
    await saveAutomationStorage({
      scheduledTasksJson,
    });
    if (typeof window !== "undefined" && canUseTauriStorage()) {
      localStorage.removeItem(SCHEDULED_TASKS_STORAGE_KEY);
    }
  } catch {
    if (typeof window !== "undefined") {
      localStorage.setItem(SCHEDULED_TASKS_STORAGE_KEY, scheduledTasksJson);
    }
  }
}

