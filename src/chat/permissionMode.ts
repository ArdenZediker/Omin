/**
 * Permission modes are isolated by chat scope. Mode choices and temporary grants
 * live only for this app process so an approval cannot survive a restart.
 */

export type PermissionMode = "default" | "full-access";

const sessionModes = new Map<string, PermissionMode>();
const listeners = new Map<string, Set<(mode: PermissionMode) => void>>();
const sessionGrantedSources = new Set<string>();

function permissionKey(source: string, scopeKey: string): string {
  return `${scopeKey}\u0000${source}`;
}


function notify(scopeKey: string, mode: PermissionMode): void {
  for (const listener of listeners.get(scopeKey) ?? []) listener(mode);
}

export function getPermissionMode(scopeKey?: string | null): PermissionMode {
  return scopeKey ? sessionModes.get(scopeKey) ?? "default" : "default";
}

export function isFullAccess(scopeKey?: string | null): boolean {
  return getPermissionMode(scopeKey) === "full-access";
}

export function setPermissionMode(mode: PermissionMode, scope: string): void {
  if (!scope || getPermissionMode(scope) === mode) return;
  if (mode === "default") sessionModes.delete(scope);
  else sessionModes.set(scope, mode);
  clearSessionPermissions(scope);
  notify(scope, mode);
}

/** Promote the draft's selection once; temporary grants are never transferred. */
export function promoteDraftPermissionMode(draftScope: string | undefined, sessionId: string): void {
  if (!draftScope?.startsWith("draft:") || !sessionId) return;
  const mode = sessionModes.get(draftScope);
  if (!mode) return;
  setPermissionMode(mode, sessionId);
  setPermissionMode("default", draftScope);
}

export function subscribePermissionMode(
  listener: (mode: PermissionMode) => void,
  scope: string,
): () => void {
  const scopeListeners = listeners.get(scope) ?? new Set<(mode: PermissionMode) => void>();
  scopeListeners.add(listener);
  listeners.set(scope, scopeListeners);
  listener(getPermissionMode(scope));
  return () => {
    scopeListeners.delete(listener);
    if (scopeListeners.size === 0) listeners.delete(scope);
  };
}

/** Grant one confirmation source only within this chat scope. */
export function grantSessionPermission(source: string, scopeKey: string): void {
  sessionGrantedSources.add(permissionKey(source, scopeKey));
}

export function isSessionGranted(source: string, scopeKey: string): boolean {
  return sessionGrantedSources.has(permissionKey(source, scopeKey));
}

export function clearSessionPermissions(scopeKey?: string | null): void {
  if (scopeKey == null) {
    sessionGrantedSources.clear();
    return;
  }
  const prefix = `${scopeKey}\u0000`;
  for (const key of sessionGrantedSources) {
    if (key.startsWith(prefix)) sessionGrantedSources.delete(key);
  }
}

export function canGrantSessionPermission(request: {
  source: string;
  riskLevel: string;
  forcePrompt?: boolean;
}): boolean {
  return !request.forcePrompt &&
    (request.riskLevel === "write" || request.riskLevel === "read") &&
    !request.source.startsWith("ui:");
}
