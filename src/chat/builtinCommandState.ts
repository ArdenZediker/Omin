import { readSqliteBackedJson, saveSqliteBackedValue } from "../app/sqliteStorage";

export const BUILTIN_SESSION_STATE_KEY = "omni_builtin_command_session_state_v1";

export type BuiltinGoalPhase = "active" | "paused";

export type BuiltinGoal = {
  objective: string;
  phase: BuiltinGoalPhase;
  createdAt: number;
  updatedAt: number;
};

export type BuiltinSessionState = {
  goal: BuiltinGoal | null;
  planMode: boolean;
};

type BuiltinSessionStateStore = Record<string, BuiltinSessionState>;

export const EMPTY_BUILTIN_SESSION_STATE: BuiltinSessionState = {
  goal: null,
  planMode: false,
};

function normalizeScopeKey(scopeKey: string): string {
  return scopeKey.trim() || "draft:default";
}

function readStore(): BuiltinSessionStateStore {
  return readSqliteBackedJson<BuiltinSessionStateStore>(BUILTIN_SESSION_STATE_KEY, {});
}

function writeStore(store: BuiltinSessionStateStore): void {
  saveSqliteBackedValue(BUILTIN_SESSION_STATE_KEY, JSON.stringify(store));
}

export function readBuiltinSessionState(scopeKey: string): BuiltinSessionState {
  const state = readStore()[normalizeScopeKey(scopeKey)];
  if (!state || typeof state !== "object") {
    return EMPTY_BUILTIN_SESSION_STATE;
  }

  const goal = state.goal && typeof state.goal.objective === "string" && state.goal.objective.trim()
    ? {
        objective: state.goal.objective.trim(),
        phase: state.goal.phase === "paused" ? "paused" as const : "active" as const,
        createdAt: Number.isFinite(state.goal.createdAt) ? state.goal.createdAt : Date.now(),
        updatedAt: Number.isFinite(state.goal.updatedAt) ? state.goal.updatedAt : Date.now(),
      }
    : null;

  return {
    goal,
    planMode: state.planMode === true,
  };
}

export function saveBuiltinSessionState(scopeKey: string, state: BuiltinSessionState): void {
  const store = readStore();
  const key = normalizeScopeKey(scopeKey);
  if (!state.goal && !state.planMode) {
    delete store[key];
  } else {
    store[key] = state;
  }
  writeStore(store);
}

export function setBuiltinGoal(scopeKey: string, objective: string): BuiltinSessionState {
  const current = readBuiltinSessionState(scopeKey);
  const now = Date.now();
  const next: BuiltinSessionState = {
    ...current,
    goal: {
      objective: objective.trim(),
      phase: "active",
      createdAt: current.goal?.createdAt ?? now,
      updatedAt: now,
    },
  };
  saveBuiltinSessionState(scopeKey, next);
  return next;
}

export function setBuiltinGoalPhase(scopeKey: string, phase: BuiltinGoalPhase): BuiltinSessionState {
  const current = readBuiltinSessionState(scopeKey);
  if (!current.goal) {
    return current;
  }
  const next: BuiltinSessionState = {
    ...current,
    goal: {
      ...current.goal,
      phase,
      updatedAt: Date.now(),
    },
  };
  saveBuiltinSessionState(scopeKey, next);
  return next;
}

export function clearBuiltinGoal(scopeKey: string): BuiltinSessionState {
  const current = readBuiltinSessionState(scopeKey);
  const next: BuiltinSessionState = {
    ...current,
    goal: null,
  };
  saveBuiltinSessionState(scopeKey, next);
  return next;
}

export function setBuiltinPlanMode(scopeKey: string, planMode: boolean): BuiltinSessionState {
  const current = readBuiltinSessionState(scopeKey);
  const next: BuiltinSessionState = {
    ...current,
    planMode,
  };
  saveBuiltinSessionState(scopeKey, next);
  return next;
}

export function migrateBuiltinSessionState(fromScopeKey: string, toScopeKey: string): void {
  if (normalizeScopeKey(fromScopeKey) === normalizeScopeKey(toScopeKey)) {
    return;
  }
  const store = readStore();
  const fromKey = normalizeScopeKey(fromScopeKey);
  const toKey = normalizeScopeKey(toScopeKey);
  const source = store[fromKey];
  if (!source) {
    return;
  }
  if (!store[toKey]) {
    store[toKey] = source;
  }
  delete store[fromKey];
  writeStore(store);
}

/**
 * 目标与计划模式不伪装成普通聊天文本，而是作为隐藏上下文进入每一轮请求。
 * 目标只在 active 时持续注入；暂停后保留记录但不再影响模型。
 */
export function buildBuiltinSessionContext(
  state: BuiltinSessionState,
  options?: { unattended?: boolean },
): string | undefined {
  const blocks: string[] = [];
  if (state.goal?.phase === "active") {
    blocks.push([
      "【长期任务目标】",
      state.goal.objective,
      "请持续围绕该目标推进当前任务；不要因为单轮完成就丢失目标。若目标已经完成，明确说明完成依据。",
    ].join("\n"));
  }
  if (state.planMode) {
    if (!options?.unattended) {
      blocks.push([
        "【计划模式】",
        "当前处于强制审批的计划模式。先通过只读工具调查，再将完整计划、风险和验收标准提交给 submit_plan_for_approval。",
        "只有用户在计划审阅界面明确批准后，当前运行才允许开始执行；修改、MCP、Shell、专家或子 Agent 派遣在批准前都不可用。",
        "批准只针对本次运行且不扩大任何文件、工具、连接器或沙箱权限。被拒绝时继续规划或询问用户，不得绕过审批工具执行。",
      ].join("\n"));
    } else {
      blocks.push([
        "【计划模式 · 无人值守】",
        "这次运行没有可交互用户，submit_plan_for_approval 会被拒绝；不要等待批准，也不要因此停止。",
        "请输出完整计划，包含步骤、风险、验收标准，以及哪些副作用步骤因缺少人工确认而暂缓；只执行计划中的只读调查，修改、MCP、Shell、专家或子 Agent 派遣不要执行。",
      ].join("\n"));
    }
  }
  return blocks.length > 0 ? blocks.join("\n\n") : undefined;
}
