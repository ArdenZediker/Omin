import type { Project } from "../chat/types";
import type { Message } from "../adapters/types";
import type { SkillUsageRecord } from "../adapters/types";
import { FolderOpen } from "lucide-react";
import { readSqliteBackedValue } from "../app/sqliteStorage";

export function SessionAvatarIcon(props: { size?: number; color?: string }) {
  const { size = 12, color = "currentColor" } = props;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke={color}
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M7 5h10a4 4 0 0 1 4 4v4a4 4 0 0 1-4 4h-7l-5 4v-4a2 2 0 0 1-2-2V9a4 4 0 0 1 4-4Z" />
      <path d="M8 9h8m-8 4h5" />
    </svg>
  );
}

export const MAIN_LAYOUT_TOPIC_WIDTH_STORAGE_KEY = "main_layout_topic_width";
export const EMPTY_CHAT_GUIDE_COMPACT_STORAGE_KEY =
  "main_empty_chat_guide_compact";
export const DEFAULT_TOPIC_PANEL_WIDTH = 240;
export const MIN_TOPIC_PANEL_WIDTH = 220;
/** 话题/产物面板的理论最大宽度上限（用于初始化读回持久化值时兜底，
 *  远高于常见屏幕宽度，实际拖动不再受此硬限制，由 MIN_MAIN_CHAT_AREA_WIDTH
 *  决定可拖到的最宽位置）。 */
export const MAX_TOPIC_PANEL_WIDTH = 2000;
/** 中间聊天区域保留的最小宽度；拖动右侧面板时，面板最宽可拖到
 *  window.innerWidth - MIN_MAIN_CHAT_AREA_WIDTH，避免把聊天区完全盖住。 */
export const MIN_MAIN_CHAT_AREA_WIDTH = 220;

export const PROJECT_GROUPS_STORAGE_KEY = "project_groups";
export const DEFAULT_PROJECT_GROUP_LABEL = "项目空间";
export const QUESTION_PREVIEW_MAX_LENGTH = 48;

/** 历史提问列表中展示用的提问摘要：去除首尾空白 + 折叠内部空白后截断，避免
 *  多行换行把列表项撑高。 */
export function truncateQuestionPreview(content: string, maxLength: number = QUESTION_PREVIEW_MAX_LENGTH): string {
  const compact = content.replace(/\s+/g, " ").trim();
  if (compact.length <= maxLength) return compact;
  return `${compact.slice(0, Math.max(1, maxLength - 1))}…`;
}

export function readProjectGroupsStorageValue(): string | null {
  return readSqliteBackedValue(PROJECT_GROUPS_STORAGE_KEY);
}

export function clampPanelWidth(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

export function readStoredPanelWidth(
  storageKey: string,
  fallback: number,
  min: number,
  max: number,
) {
  const saved = readSqliteBackedValue(storageKey);
  if (!saved) return fallback;
  const parsed = Number.parseInt(saved, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return clampPanelWidth(parsed, min, max);
}

export function normalizeSearchText(value: string) {
  return value.toLocaleLowerCase().replace(/\s+/g, "");
}

export type AggregatedSkillUsage = {
  skillId: string;
  displayName: string;
  lastState: SkillUsageRecord["state"];
  lastStateAt: number | null;
  lastVersion?: string;
  lastContentHash: string;
  lastFailureReason?: string;
  loadedTurns: number[];
  failedTurns: number[];
};

const STATE_RANK: Record<SkillUsageRecord["state"], number> = {
  "catalog-visible": 0,
  "load-failed": 1,
  "loaded-by-model": 2,
  "explicit-user-invoked": 3,
};

/**
 * Aggregates per-turn skill evidence across the whole active transcript. The
 * strongest observed state wins for display, but loaded and failed turn
 * identities remain separate so the panel never hides a failed load behind a
 * later successful one.
 */
export function aggregateSkillUsage(messages: readonly Message[], registry: {
  getManifest: (id: string) => { name?: string } | null;
}): AggregatedSkillUsage[] {
  const bySkill = new Map<string, AggregatedSkillUsage>();
  for (const message of messages) {
    const turn = message.agentHost?.turn;
    for (const record of message.skillUsage ?? []) {
      if (!record.skillId || record.skillId === "(empty)") continue;
      const existing = bySkill.get(record.skillId);
      const displayName = registry.getManifest(record.skillId)?.name?.trim() || record.skillId;
      const next: AggregatedSkillUsage = existing ?? {
        skillId: record.skillId,
        displayName,
        lastState: record.state,
        lastStateAt: null,
        lastContentHash: record.contentHash,
        loadedTurns: [],
        failedTurns: [],
      };
      next.displayName = displayName;
      if (STATE_RANK[record.state] >= STATE_RANK[next.lastState]) {
        next.lastState = record.state;
        next.lastVersion = record.version;
        next.lastContentHash = record.contentHash;
        next.lastFailureReason = record.failureReason;
        next.lastStateAt = turn ?? null;
      }
      if (record.state === "loaded-by-model" || record.state === "explicit-user-invoked") {
        if (turn !== undefined && !next.loadedTurns.includes(turn)) next.loadedTurns.push(turn);
      }
      if (record.state === "load-failed") {
        if (turn !== undefined && !next.failedTurns.includes(turn)) next.failedTurns.push(turn);
      }
      if (record.state === "load-failed" && turn !== undefined && !next.loadedTurns.includes(turn)) {
        next.loadedTurns.push(turn);
      }
      bySkill.set(record.skillId, next);
    }
  }
  return [...bySkill.values()].sort((left, right) => left.skillId.localeCompare(right.skillId));
}

export function renderProjectAvatar(project: Project | null) {
  if (project?.avatarType === "image" && project.avatarValue) {
    return (
      <img
        src={project.avatarValue}
        alt=""
        className="chat-history-panel__project-image"
      />
    );
  }

  if (project?.kind === "custom") {
    return (
      <FolderOpen
        size={24}
        strokeWidth={1.8}
        className="chat-history-panel__project-folder-icon"
      />
    );
  }

  return (
    <img
      src="/omni-mark.svg"
      className="chat-history-panel__project-folder-icon"
    />
  );
}

export function getSessionAvatarStyle(
  id: string
): { backgroundColor: string; color: string } {
  const colors = [
    { bg: "var(--omni-accent-soft, rgba(31, 111, 235, 0.15))", fg: "var(--omni-accent-strong, #1d4ed8)" },
    { bg: "var(--omni-skill-bg, rgba(130, 80, 223, 0.12))", fg: "var(--omni-skill, #8250df)" },
    { bg: "var(--omni-warning-bg, rgba(154, 103, 0, 0.1))", fg: "var(--omni-warning, #9a6700)" },
    { bg: "var(--omni-danger-soft, rgba(220, 38, 38, 0.08))", fg: "var(--omni-danger, #cf222e)" },
    { bg: "var(--omni-app-success-bg, rgba(99, 153, 34, 0.12))", fg: "var(--omni-app-success, #3b6d11)" },
    { bg: "color-mix(in srgb, var(--omni-link, #2563eb) 12%, transparent)", fg: "var(--omni-link, #2563eb)" },
    { bg: "color-mix(in srgb, var(--omni-accent, #1f6feb) 9%, transparent)", fg: "var(--omni-primary, #1f6feb)" },
    { bg: "color-mix(in srgb, var(--omni-app-success, #3b6d11) 10%, transparent)", fg: "var(--omni-app-success, #3b6d11)" },
  ];
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = id.charCodeAt(i) + ((hash << 5) - hash);
  }
  const index = Math.abs(hash) % colors.length;
  const { bg, fg } = colors[index];
  return { backgroundColor: bg, color: fg };
}

/** 空间头部「在内部新建会话」按钮图标：圆角消息气泡 + 加号。 */
export function NewSessionInSpaceIcon(props: { size?: number; color?: string }) {
  const { size = 16, color = "currentColor" } = props;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke={color}
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.7-5.7A8.38 8.38 0 0 1 3.9 11.5a8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" />
      <path d="M12 9v6 M9 12h6" />
    </svg>
  );
}
