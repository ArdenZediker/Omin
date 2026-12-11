import { BASIC_SETTINGS_STORAGE_KEY, DEFAULT_BASIC_SETTINGS } from "../app/constants";
import { loadBasicSettings } from "../app/settingsStore";
import { saveSqliteBackedValue } from "../app/sqliteStorage";
import type { SandboxMode } from "../app/types";

export type PermissionMode = SandboxMode;

const PERMISSION_MODES_STORAGE_KEY = "omni_session_permission_modes_v1";
const sessionModes = new Map<string, PermissionMode>(readStoredModes());
const listeners = new Map<string, Set<(mode: PermissionMode) => void>>();
const sessionGrantedSources = new Set<string>();

function isPermissionMode(value: unknown): value is PermissionMode {
  return value === "read-only" || value === "workspace-write" || value === "danger-full-access";
}

function readStoredModes(): Array<[string, PermissionMode]> {
  if (typeof window === "undefined") return [];
  try {
    const parsed = JSON.parse(localStorage.getItem(PERMISSION_MODES_STORAGE_KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    return Object.entries(parsed).filter((entry): entry is [string, PermissionMode] => isPermissionMode(entry[1]));
  } catch {
    return [];
  }
}

function persistModes(): void {
  if (typeof window === "undefined") return;
  try {
    saveSqliteBackedValue(PERMISSION_MODES_STORAGE_KEY, JSON.stringify(Object.fromEntries(sessionModes)));
  } catch {
    return;
  }
}

function defaultMode(): PermissionMode {
  try {
    const settings = loadBasicSettings(BASIC_SETTINGS_STORAGE_KEY, DEFAULT_BASIC_SETTINGS);
    return isPermissionMode(settings.defaultPermissionMode)
      ? settings.defaultPermissionMode
      : settings.sandboxMode;
  } catch {
    return DEFAULT_BASIC_SETTINGS.defaultPermissionMode;
  }
}

function permissionKey(source: string, scopeKey: string): string {
  return `${scopeKey}\u0000${source}`;
}

function notify(scopeKey: string, mode: PermissionMode): void {
  for (const listener of listeners.get(scopeKey) ?? []) listener(mode);
}

function onStorage(event: StorageEvent): void {
  if (event.key === PERMISSION_MODES_STORAGE_KEY) {
    const previousModes = new Map(sessionModes);
    sessionModes.clear();
    for (const [scope, mode] of readStoredModes()) sessionModes.set(scope, mode);
    const affectedScopes = new Set([...previousModes.keys(), ...sessionModes.keys()]);
    for (const scope of affectedScopes) {
      const previous = previousModes.get(scope) ?? defaultMode();
      const next = sessionModes.get(scope) ?? defaultMode();
      if (previous !== next) notify(scope, next);
    }
    return;
  }
  if (event.key === BASIC_SETTINGS_STORAGE_KEY) {
    for (const scope of listeners.keys()) {
      if (!sessionModes.has(scope)) notify(scope, defaultMode());
    }
  }
}

if (typeof window !== "undefined") window.addEventListener("storage", onStorage);

export function getPermissionMode(scopeKey?: string | null): PermissionMode {
  return (scopeKey ? sessionModes.get(scopeKey) : undefined) ?? defaultMode();
}

export function hasPermissionModeOverride(scopeKey: string): boolean {
  return sessionModes.has(scopeKey);
}

export function isFullAccess(scopeKey?: string | null): boolean {
  return getPermissionMode(scopeKey) === "danger-full-access";
}

export function setPermissionMode(mode: PermissionMode, scope: string): void {
  if (!scope) return;
  const previous = getPermissionMode(scope);
  if (sessionModes.get(scope) === mode) return;
  sessionModes.set(scope, mode);
  persistModes();
  clearSessionPermissions(scope);
  if (previous !== mode) notify(scope, mode);
}

export function removeSessionPermissionMode(scope: string): void {
  if (!scope || !sessionModes.delete(scope)) return;
  persistModes();
  clearSessionPermissions(scope);
  notify(scope, defaultMode());
}

export function promoteDraftPermissionMode(draftScope: string | undefined, sessionId: string): void {
  if (!draftScope?.startsWith("draft:") || !sessionId) return;
  setPermissionMode(sessionModes.get(draftScope) ?? defaultMode(), sessionId);
  if (sessionModes.delete(draftScope)) persistModes();
  clearSessionPermissions(draftScope);
  notify(draftScope, defaultMode());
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
