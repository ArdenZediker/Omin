import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FolderOpen } from "lucide-react";
import {
  getWorkspaceOpenAppIcon,
  openPath,
  listWorkspaceOpenApps,
  openWorkspaceWith,
  type WorkspaceOpenApp,
} from "../app/storageApi";
import { WorkspaceAppIcon } from "./OpenWorkspaceMenu";

const APPS_STORAGE_KEY = "omni.open-workspace.apps.v1";
const APPS_CACHE_DURATION_MS = 24 * 60 * 60 * 1000;
const STATIC_ICON_APP_IDS = new Set([
  "explorer",
  "vscode",
  "vscodeinsiders",
  "intellij",
  "pycharm",
]);

type SharedOpenWorkspaceState = {
  apps: WorkspaceOpenApp[];
  icons: Record<string, string | null>;
  loadPromise: Promise<void> | null;
  loadFailed: boolean;
  subscribers: Set<() => void>;
};

export const sharedOpenWorkspaceState: SharedOpenWorkspaceState = {
  apps: [],
  icons: {},
  loadPromise: null,
  loadFailed: false,
  subscribers: new Set(),
};

function notifySubscribers() {
  sharedOpenWorkspaceState.subscribers.forEach((subscriber) => subscriber());
}

function loadSharedApps() {
  if (sharedOpenWorkspaceState.loadPromise) return sharedOpenWorkspaceState.loadPromise;
  sharedOpenWorkspaceState.loadPromise = (async () => {
    try {
      const rawCachedAt = localStorage.getItem(`${APPS_STORAGE_KEY}.updatedAt`);
      const cachedAt = rawCachedAt ? Number(rawCachedAt) : 0;
      const cacheIsValid = cachedAt > 0
        && Number.isFinite(cachedAt)
        && Date.now() - cachedAt < APPS_CACHE_DURATION_MS;
      if (cacheIsValid) {
        if (sharedOpenWorkspaceState.apps.length === 0) {
          sharedOpenWorkspaceState.apps = readCachedApps();
          notifySubscribers();
        }
        return;
      }
      const available = await listWorkspaceOpenApps();
      if (available.length > 0) {
        sharedOpenWorkspaceState.apps = available;
        localStorage.setItem(APPS_STORAGE_KEY, JSON.stringify(available));
        localStorage.setItem(`${APPS_STORAGE_KEY}.updatedAt`, String(Date.now()));
        notifySubscribers();
      }
    } catch {
      sharedOpenWorkspaceState.loadPromise = null;
      if (sharedOpenWorkspaceState.apps.length === 0) {
        notifySubscribers();
      }
    } finally {
      sharedOpenWorkspaceState.loadPromise = sharedOpenWorkspaceState.loadPromise === undefined ? null : sharedOpenWorkspaceState.loadPromise;
    }
  })();
  return sharedOpenWorkspaceState.loadPromise;
}

async function loadSharedIcon(appId: string) {
  if (STATIC_ICON_APP_IDS.has(appId) || appId in sharedOpenWorkspaceState.icons) return;
  try {
    const icon = await getWorkspaceOpenAppIcon(appId);
    sharedOpenWorkspaceState.icons[appId] = icon;
  } catch {
    sharedOpenWorkspaceState.icons[appId] = null;
  }
  notifySubscribers();
}

export type OpenWorkspaceMenuItemProps = {
  workspacePath: string;
  disabled?: boolean;
  onError: (message: string) => void;
  onSuccess?: () => void;
};

function readCachedApps(): WorkspaceOpenApp[] {
  try {
    const cached = JSON.parse(localStorage.getItem(APPS_STORAGE_KEY) ?? "null") as unknown;
    return Array.isArray(cached)
      ? cached.filter((app): app is WorkspaceOpenApp => {
          return Boolean(app)
            && typeof (app as WorkspaceOpenApp).id === "string"
            && typeof (app as WorkspaceOpenApp).name === "string";
        })
      : [];
  } catch {
    return [];
  }
}

export default function OpenWorkspaceMenuItem({
  workspacePath,
  disabled = false,
  onError,
  onSuccess,
}: OpenWorkspaceMenuItemProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const [, setSharedVersion] = useState(0);
  const apps = sharedOpenWorkspaceState.apps.length
    ? sharedOpenWorkspaceState.apps
    : readCachedApps();

  useEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!trigger || !menu) return;

    const anchor = trigger.getBoundingClientRect();
    const bounds = menu.getBoundingClientRect();
    const left = Math.max(
      8,
      Math.min(anchor.right - bounds.width, window.innerWidth - bounds.width - 8),
    );
    const below = anchor.bottom + 4;
    const top = below + bounds.height <= window.innerHeight - 8
      ? below
      : Math.max(8, anchor.top - bounds.height - 4);
    setPosition({ left, top });
    menu.querySelector<HTMLButtonElement>("button[data-app-id]")?.focus();

    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node) && !menu.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const closeOnScroll = (event: Event) => {
      if (!menu.contains(event.target as Node)) setOpen(false);
    };
    const closeOnResize = () => setOpen(false);
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };

    document.addEventListener("pointerdown", closeOnOutsidePointer);
    document.addEventListener("scroll", closeOnScroll, true);
    window.addEventListener("resize", closeOnResize);
    document.addEventListener("keydown", closeOnEscape, true);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsidePointer);
      document.removeEventListener("scroll", closeOnScroll, true);
      window.removeEventListener("resize", closeOnResize);
      document.removeEventListener("keydown", closeOnEscape, true);
    };
  }, [open]);

  useEffect(() => {
    const subscriber = () => setSharedVersion((current) => current + 1);
    sharedOpenWorkspaceState.subscribers.add(subscriber);
    return () => {
      sharedOpenWorkspaceState.subscribers.delete(subscriber);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    void loadSharedApps();
  }, [open]);


  const openWithApp = async (app: WorkspaceOpenApp) => {
    setOpen(false);
    try {
      if (app.id === "explorer") {
        await openPath(workspacePath);
      } else {
        await openWorkspaceWith(workspacePath, app.id);
      }
      onSuccess?.();
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    }
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const selector = "button[data-app-id]:not(:disabled)";
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(selector));
    if (!items.length) return;
    const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const nextIndex = currentIndex < 0
        ? (event.key === "ArrowDown" ? 0 : items.length - 1)
        : (currentIndex + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
      items[nextIndex]?.focus();
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      items[event.key === "Home" ? 0 : items.length - 1]?.focus();
    } else if (event.key === "Tab") {
      setOpen(false);
    }
  };

  return (
    <div ref={rootRef} className="open-workspace-menu-item">
      <button
        ref={triggerRef}
        type="button"
        role="menuitem"
        aria-haspopup="menu"
        aria-expanded={open}
        className="open-workspace-menu-item__trigger"
        disabled={disabled || !workspacePath}
        onClick={(event) => {
          event.stopPropagation();
          setOpen((current) => !current);
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        <FolderOpen size={16} strokeWidth={1.8} />
        <span>在应用中打开</span>
        <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false">
          <path d="m7.5 4.5 5 5.5-5 5.5" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open && createPortal(
        <div
          ref={menuRef}
          role="menu"
          aria-label="在应用中打开"
          className="open-workspace-menu-item__popover"
          data-omni-nested-menu="true"
          style={position ? { left: position.left, top: position.top } : undefined}
          onKeyDown={handleKeyDown}
        >
          {apps.length === 0 && !sharedOpenWorkspaceState.loadFailed ? (
            <div className="open-workspace-menu-item__empty">检测可用应用中…</div>
          ) : apps.length === 0 ? (
            <div className="open-workspace-menu-item__empty">无法获取打开方式</div>
          ) : apps.map((app) => (
            <button
              key={app.id}
              type="button"
              role="menuitem"
              data-app-id={app.id}
              onMouseEnter={() => void loadSharedIcon(app.id)}
              onFocus={() => void loadSharedIcon(app.id)}
              onClick={() => void openWithApp(app)}
            >
              {sharedOpenWorkspaceState.icons[app.id]
                ? <img src={sharedOpenWorkspaceState.icons[app.id] ?? ""} alt="" draggable={false} />
                : <WorkspaceAppIcon appId={app.id} className="open-workspace-menu-item__app-icon" />}
              <span>{app.name}</span>
            </button>
          ))}
        </div>,
        document.body,
      )}
    </div>
  );
}
