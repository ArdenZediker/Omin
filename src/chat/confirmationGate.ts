/**
 * 危险操作前置确认门（HITL：Human-In-The-Loop）。
 *
 * 设计要点（对齐「Warn + List + Confirm」铁律）：
 * - 纯 TS 模块，不依赖 React，工具执行层（src/chat/localTools.ts）与 UI 层都能调用；
 * - 执行前必须展示：① 要做什么 ② 影响哪些对象 ③ 参数预览 ④ 风险说明；
 * - 同一时刻只允许一个待确认请求（队列无意义：用户必须逐个看清）；
 * - 无 UI 监听器时**默认拒绝**而非静默放行——宁可失败也不能绕过确认；
 * - 超时自动拒绝，避免工具循环永久挂起导致会话卡死。
 */

/** 风险等级：决定弹窗配色与措辞强度。 */
import { canGrantSessionPermission, grantSessionPermission, isFullAccess, isSessionGranted } from "./permissionMode";

export type RiskLevel =
  /** 读取越界：工作区外读文件，仅信息泄露风险，副作用可控 */
  | "read"
  /** 不可逆：推到远端、发布、删除远端资源等，撤不回来 */
  | "irreversible"
  /** 破坏性：本地删除、覆盖、仓库状态变更，理论可撤销但代价高 */
  | "destructive"
  /** 写入：新建文件、写配置等，副作用可控 */
  | "write";

/** 参数预览的一行（label/value 均需在展示前脱敏）。 */
export type ConfirmationDetail = {
  label: string;
  value: string;
};

export type ConfirmationRequest = {
  /** 标识来源：工具 id（git_pr）或 UI 动作（ui:delete_project） */
  source: string;
  /** 弹窗标题，如「推送分支并创建 PR」 */
  title: string;
  /** 一句话说明本次操作要做什么 */
  summary: string;
  riskLevel: RiskLevel;
  /** 参数预览（给用户看清实际传了什么） */
  details: ConfirmationDetail[];
  /** 影响对象清单（文件、分支、会话名等） */
  targets: string[];
  /** 风险说明（为什么需要你确认） */
  warning: string;
  /** 确认按钮文案，默认「确认执行」 */
  confirmLabel?: string;
  /** 强制 HITL 的审批请求；完全权限下仍保留交互确认。 */
  forcePrompt?: boolean;
  /** 显式申请额外权限；完全权限下按 approval=never 自动拒绝。 */
  requiresApproval?: boolean;
  plan?: string;
};

export type ConfirmationScope = {
  sessionId: string | null;
  workspacePath: string;
  signal?: AbortSignal;
  unattended?: boolean;
};

export type ConfirmationView = ConfirmationRequest & { id: string; canGrantForSession: boolean };

type PendingRequest = {
  view: ConfirmationView;
  scope?: ConfirmationScope;
  resolve: (approved: boolean) => void;
};

/** 无响应时的自动拒绝时限（5 分钟）：防止工具循环永久挂起。 */
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;

let pending: PendingRequest | null = null;
let timeoutMs = DEFAULT_TIMEOUT_MS;
const listeners = new Set<(request: ConfirmationView | null) => void>();

let idSeed = 0;
const nextId = () => `confirm-${Date.now()}-${++idSeed}`;

function notify() {
  for (const listener of listeners) listener(getPendingConfirmation());
}

/** 当前是否挂着待确认请求。 */
export function getPendingConfirmation(): ConfirmationView | null {
  return pending?.view ?? null;
}

/**
 * 订阅待确认请求的变化。返回取消订阅函数。
 * React 侧用它在根组件弹出确认对话框。
 */
export function subscribeConfirmation(
  listener: (request: ConfirmationView | null) => void,
): () => void {
  listeners.add(listener);
  listener(getPendingConfirmation());
  return () => {
    listeners.delete(listener);
  };
}

/**
 * 结算某个待确认请求。approved=true 放行，false 拒绝。
 * grantForSession=true 时（仅用户点「本次会话不再询问」）同时把该来源加入会话临时授权，
 * 后续同来源请求直接放行——只对允许授予的类别生效（write/read 且非 ui: 动作）。
 */
export function resolveConfirmation(id: string, approved: boolean, grantForSession = false): void {
  if (!pending || pending.view.id !== id) return;
  const current = pending;
  const allowed = approved && !current.scope?.signal?.aborted;
  if (allowed && grantForSession && current.view.canGrantForSession && current.scope?.sessionId) {
    grantSessionPermission(grantKey(current.view, current.scope), current.scope.sessionId);
  }
  current.resolve(allowed);
}

/** 测试用：调整自动拒绝超时。 */
export function setConfirmationTimeout(ms: number): void {
  timeoutMs = ms;
}

/**
 * 发起一次确认请求。
 *
 * - 已存在未处理的请求时，新的请求直接被拒绝（不排队，避免用户连点一串看不清的弹窗）；
 * - 无 UI 监听器时直接拒绝（安全优先于可用性）；
 * - 超过 timeoutMs 未响应自动拒绝。
 */
function grantKey(request: ConfirmationRequest, scope: ConfirmationScope): string {
  return JSON.stringify([scope.workspacePath, request.source, request.riskLevel, request.targets, request.details]);
}

export function requestConfirmation(request: ConfirmationRequest, scope?: ConfirmationScope): Promise<boolean> {
  const canBypass = Boolean(scope?.sessionId && canGrantSessionPermission(request));
  const canGrantForSession = canBypass && Boolean(scope?.workspacePath && request.targets.length);
  const unattendedBypass = Boolean(
    scope?.sessionId &&
    isFullAccess(scope.sessionId) &&
    !request.forcePrompt &&
    !request.requiresApproval &&
    !request.source.startsWith("ui:"),
  );
  if (scope?.signal?.aborted || (scope?.unattended && !unattendedBypass)) return Promise.resolve(false);
  if (scope?.sessionId && isFullAccess(scope.sessionId) &&
    !request.forcePrompt && !request.source.startsWith("ui:")) {
    if (request.requiresApproval) return Promise.resolve(false);
    return Promise.resolve(true);
  }
  if (scope?.sessionId && canBypass && canGrantForSession &&
    isSessionGranted(grantKey(request, scope), scope.sessionId)) {
    return Promise.resolve(true);
  }
  if (pending) return Promise.resolve(false);
  if (listeners.size === 0) return Promise.resolve(false);

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (approved: boolean) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      scope?.signal?.removeEventListener("abort", onAbort);
      if (pending?.view.id === id) {
        pending = null;
        notify();
      }
      resolve(approved);
    };

    const id = nextId();
    const onAbort = () => finish(false);
    const timer = window.setTimeout(() => finish(false), timeoutMs);
    pending = { view: { ...request, id, canGrantForSession }, scope, resolve: finish };
    scope?.signal?.addEventListener("abort", onAbort, { once: true });
    notify();
  });
}

export function requestPlanReview(
  request: Omit<ConfirmationRequest, "forcePrompt" | "riskLevel">,
  scope: ConfirmationScope,
): Promise<boolean> {
  return requestConfirmation({
    ...request,
    riskLevel: "write",
    forcePrompt: true,
    confirmLabel: "批准此计划",
  }, scope);
}
