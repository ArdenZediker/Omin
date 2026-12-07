import { readSqliteBackedJson, readSqliteBackedValue, saveSqliteBackedValue } from "../app/sqliteStorage";

export type BackgroundSubAgentStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "interrupted"
  | "outcome_unknown";

export type BackgroundSubAgentOutcome = {
  status: BackgroundSubAgentStatus;
  report?: string;
  error?: string;
};

export function isBackgroundSubAgentActive(status: BackgroundSubAgentStatus): boolean {
  return status === "queued" || status === "running";
}

export type BackgroundSubAgentRecord = {
  version: 1;
  runId: string;
  parentSessionId: string;
  childSessionId: string;
  task: string;
  model: string;
  expertId?: string;
  /** 专家显示名；专家后台派遣的只读凭据，用于步骤标题与详情投影。 */
  expertName?: string;
  /** 专家团身份；团队派遣的只读凭据，用于详情投影。 */
  expertTeamId?: string;
  expertTeamName?: string;
  /** 对应专家团运行；避免详情投影靠 parentSession + teamId 模糊匹配。 */
  teamRunId?: string;
  /** Member id inside the expert team, for task-board ownership and reporting. */
  teamMemberId?: string;
  projectId?: string;
  status: BackgroundSubAgentStatus;
  createdAt: number;
  updatedAt: number;
  report?: string;
  error?: string;
  hostInput?: { sessionId: string; promptId: string };
};

const STORAGE_PREFIX = "omni_background_sub_agent_v1:";
const INDEX_PREFIX = "omni_background_sub_agents_parent_v1:";
const CHILD_INDEX_PREFIX = "omni_background_sub_agent_child_v1:";
const listeners = new Map<string, Set<() => void>>();

function storageKey(runId: string) {
  return `${STORAGE_PREFIX}${runId}`;
}

function publish(runId: string) {
  listeners.get(runId)?.forEach((listener) => listener());
}

export function readBackgroundSubAgent(runId: string): BackgroundSubAgentRecord | null {
  const record = readSqliteBackedJson<BackgroundSubAgentRecord | null>(storageKey(runId), null);
  if (
    !record
    || record.version !== 1
    || record.runId !== runId
    || typeof record.parentSessionId !== "string"
    || typeof record.childSessionId !== "string"
    || typeof record.status !== "string"
  ) {
    return null;
  }
  return record;
}

export function writeBackgroundSubAgent(record: BackgroundSubAgentRecord): void {
  saveSqliteBackedValue(storageKey(record.runId), JSON.stringify(record));
  saveSqliteBackedValue(`${CHILD_INDEX_PREFIX}${record.childSessionId}`, record.runId);
  const indexKey = `${INDEX_PREFIX}${record.parentSessionId}`;
  const runIds = readSqliteBackedJson<string[]>(indexKey, []);
  if (!runIds.includes(record.runId)) {
    saveSqliteBackedValue(indexKey, JSON.stringify([record.runId, ...runIds].slice(0, 200)));
  }
  publish(record.runId);
}

export function findBackgroundSubAgentByChildSession(childSessionId: string): BackgroundSubAgentRecord | null {
  const runId = readSqliteBackedValue(`${CHILD_INDEX_PREFIX}${childSessionId}`);
  const record = runId ? readBackgroundSubAgent(runId) : null;
  return record?.childSessionId === childSessionId ? record : null;
}

export function listBackgroundSubAgents(parentSessionId: string): BackgroundSubAgentRecord[] {
  const runIds = readSqliteBackedJson<string[]>(`${INDEX_PREFIX}${parentSessionId}`, []);
  return runIds
    .map(readBackgroundSubAgent)
    .filter((record): record is BackgroundSubAgentRecord => record !== null)
    .sort((left, right) => right.createdAt - left.createdAt);
}

/**
 * A child run may move from queued to running and then to exactly one terminal
 * state. Late stream events must never turn a terminal record back to running.
 */
export function transitionBackgroundSubAgent(
  runId: string,
  status: BackgroundSubAgentStatus,
  detail?: { report?: string; error?: string; hostInput?: { sessionId: string; promptId: string } },
): BackgroundSubAgentRecord | null {
  const current = readBackgroundSubAgent(runId);
  if (!current) return null;
  if (!isBackgroundSubAgentActive(current.status)) return current;
  if (status === "queued") return current;
  const next: BackgroundSubAgentRecord = {
    ...current,
    status,
    updatedAt: Date.now(),
    ...(detail?.report !== undefined ? { report: detail.report } : {}),
    ...(detail?.error !== undefined ? { error: detail.error } : {}),
    ...(detail?.hostInput !== undefined ? { hostInput: detail.hostInput } : {}),
  };
  writeBackgroundSubAgent(next);
  return next;
}

/** Apply an observation only while it still describes the same active dispatch. */
export async function reconcileBackgroundSubAgent(
  record: BackgroundSubAgentRecord,
  options: {
    readOutcome: (childSessionId: string, hostInput: BackgroundSubAgentRecord["hostInput"]) => Promise<BackgroundSubAgentOutcome | null>;
    shouldApply: () => boolean;
    persistOutcome: (childSessionId: string, task: string, content: string) => void;
    /** Called only for a transition into a terminal state. UI notifications stay best effort. */
    onSettled?: (next: BackgroundSubAgentRecord) => void;
  },
): Promise<BackgroundSubAgentRecord | null> {
  if (!isBackgroundSubAgentActive(record.status) || !options.shouldApply()) return null;
  const outcome = await options.readOutcome(record.childSessionId, record.hostInput);
  if (!options.shouldApply()) return null;
  const current = readBackgroundSubAgent(record.runId);
  if (!current || !isBackgroundSubAgentActive(current.status) || current.childSessionId !== record.childSessionId
    || current.hostInput?.sessionId !== record.hostInput?.sessionId
    || current.hostInput?.promptId !== record.hostInput?.promptId) return null;

  if (outcome?.status === "queued") return current;
  if (outcome?.status === "running") {
    return current.status === "running" ? current : transitionBackgroundSubAgent(record.runId, "running");
  }
  const next = outcome
    ? transitionBackgroundSubAgent(record.runId, outcome.status, outcome)
    : transitionBackgroundSubAgent(record.runId, "outcome_unknown", {
      error: "Agent Host 当前没有该子会话的持久事件记录，执行结果需要核对；系统不会自动重跑。",
    });
  if (next) {
    options.onSettled?.(next);
    options.persistOutcome(next.childSessionId, next.task, next.report ?? next.error ?? "后台子 Agent 已结束。");
  }
  return next;
}

export function subscribeBackgroundSubAgent(runId: string, listener: () => void): () => void {
  const runListeners = listeners.get(runId) ?? new Set<() => void>();
  runListeners.add(listener);
  listeners.set(runId, runListeners);
  return () => {
    runListeners.delete(listener);
    if (runListeners.size === 0) listeners.delete(runId);
  };
}

export function createBackgroundSubAgentRecord(options: {
  runId: string;
  parentSessionId: string;
  childSessionId: string;
  task: string;
  model: string;
  expertId?: string;
  expertName?: string;
  expertTeamId?: string;
  expertTeamName?: string;
  teamRunId?: string;
  teamMemberId?: string;
  projectId?: string;
}): BackgroundSubAgentRecord {
  const now = Date.now();
  const record: BackgroundSubAgentRecord = {
    version: 1,
    ...options,
    status: "queued",
    createdAt: now,
    updatedAt: now,
  };
  writeBackgroundSubAgent(record);
  return record;
}
