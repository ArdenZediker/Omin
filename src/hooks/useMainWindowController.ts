import { useCallback, useEffect, useRef } from "react";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { PhysicalPosition } from "@tauri-apps/api/dpi";
import { loadProviderConfigs, modelRegistry } from "../adapters/registry";
import {
  AGENT_HOST_SESSION_MAP_KEY,
  BASIC_SETTINGS_STORAGE_KEY,
  COMPACT_WINDOW_LABEL,
  CURRENT_MODEL_STORAGE_KEY,
  MAIN_VIEW_STORAGE_KEY,
  THEME_MODE_STORAGE_KEY,
  THEME_CONFIG_STORAGE_KEY,
} from "../app/constants";
import type { BasicSettings, ViewMode } from "../app/types";
import { bootstrapSqliteStorage, readSqliteBackedValue, saveSqliteBackedValue } from "../app/sqliteStorage";
import { MODEL_USAGE_PREFERENCES_STORAGE_KEY, USAGE_PREFERENCES_STORAGE_KEY } from "../chat/storage";
import { ARTIFACTS_KEY, ARTIFACT_PANEL_STATE_KEY } from "../chat/artifacts";
import { resolveCurrentModelId } from "../chat/modelSelection";
import { getPetWindowScale } from "../app/compactPetScale";
import { COMPACT_PET_HIDDEN_STORAGE_KEY, isCompactPetHidden } from "../app/compactVisibility";
import { expertTeamRegistry } from "../plugins/expertTeams";
import { CHARACTER_SCALE_STORAGE_KEY, type CompactAppearance } from "./useCompactWindowState";
import {
  applyCompactWindowChrome,
  applyThemeFromStorage,
  getBasicSettings,
  getMainWindowSizeForView,
  getSafeStoredMainPosition,
  persistMainPosition,
  resizeWindow,
  restoreMainWindow,
  showCompactWindow,
} from "../app/window";
import { applyOpenMainShortcut } from "../app/globalShortcut";
import { classifyInAppShortcut, shortcutFromEvent } from "../app/shortcuts";
import { migrateMainWindowPositionPreference } from "../app/settingsStore";
import type { Message, ChatImage } from "../adapters/types";

function getSafeCurrentWindow() {
  try {
    return getCurrentWindow();
  } catch {
    return null;
  }
}
const appWindow = getSafeCurrentWindow();

/** 启动引导涉及的应用存储键：启动时从 SQLite 一次性同步进 localStorage。 */
const BOOTSTRAP_STORAGE_KEYS = [
  THEME_MODE_STORAGE_KEY,
  THEME_CONFIG_STORAGE_KEY,
  BASIC_SETTINGS_STORAGE_KEY,
  MAIN_VIEW_STORAGE_KEY,
  "omni_compact_appearance",
  CHARACTER_SCALE_STORAGE_KEY,
  COMPACT_PET_HIDDEN_STORAGE_KEY,
  "omni_provider_configs",
  AGENT_HOST_SESSION_MAP_KEY,
  "omni_installed_plugins",
  "omni_expert_drafts_v1",
  "omni_expert_library_v1",
  "omni_workbuddy_expert_catalog_v1",
  "omni_expert_teams_v1",
  USAGE_PREFERENCES_STORAGE_KEY,
  MODEL_USAGE_PREFERENCES_STORAGE_KEY,
  "omni_knowledge_embedding_profile",
  CURRENT_MODEL_STORAGE_KEY,
  "omni_model_connection_status",
  "omni_basic_settings",
  "omni_compact_position",
  "omni_main_position",
  ARTIFACTS_KEY,
  ARTIFACT_PANEL_STATE_KEY,
  "omni_output_root_v1",
  "omni_mirror_sessions_md_v1",
];

/** 启动引导只做一次；多次调用共享同一个 Promise。 */
let bootstrapStoragePromise: Promise<void> | null = null;

/**
 * 保证 SQLite 里的值已经同步进 localStorage 之后再继续。
 *
 * 几何定位与设置迁移都必须等这次同步完成：否则读到的还是上一版残留在 localStorage 的值，
 * 而且随后的同步事件会把刚写回的新值再覆盖一次（典型症状是"改了设置，启动时又变回去"）。
 */
function ensureBootstrapStorage() {
  bootstrapStoragePromise ??= bootstrapSqliteStorage(BOOTSTRAP_STORAGE_KEYS)
    .then(() => { expertTeamRegistry.recoverInterruptedRuns(); })
    .catch(() => undefined);
  return bootstrapStoragePromise;
}

type UseMainWindowControllerArgs = {
  basicSettings: BasicSettings;
  compactAppearance: CompactAppearance;
  effectiveCompactScale: number;
  isCompactWindow: boolean;
  messages: Message[];
  messagesScrollRef: RefObject<HTMLDivElement | null>;
  previousModel: string | null;
  setBasicSettings: Dispatch<SetStateAction<BasicSettings>>;
  setCurrentModel: Dispatch<SetStateAction<string>>;
  setInputDraft: Dispatch<SetStateAction<string>>;
  setInputDraftImages: Dispatch<SetStateAction<ChatImage[]>>;
  setInputDraftKey: Dispatch<SetStateAction<number>>;
  setInputFocusKey: Dispatch<SetStateAction<number>>;
  setView: Dispatch<SetStateAction<ViewMode>>;
  view: ViewMode;
  onModelChange: (modelId: string) => void;
};

export function useMainWindowController({
  basicSettings,
  compactAppearance,
  effectiveCompactScale,
  isCompactWindow,
  messages,
  messagesScrollRef,
  previousModel,
  setBasicSettings,
  setCurrentModel,
  setInputDraft,
  setInputDraftImages,
  setInputDraftKey,
  setInputFocusKey,
  setView,
  view,
  onModelChange,
}: UseMainWindowControllerArgs) {
  const hasAppliedInitialMainGeometryRef = useRef(false);
  // 「唤起主界面」的全局热键是否注册成功。成功时 DOM 侧让位，避免一次按键被响应两次；
  // 失败（如组合键已被其它程序占用）则回落到 DOM 监听，保证窗口聚焦时仍可用。
  const openMainHandledGloballyRef = useRef(false);

  useEffect(() => {
    let cancelled = false;

    void ensureBootstrapStorage().then(() => {
      if (cancelled) return;
      applyThemeFromStorage();
      void loadProviderConfigs().then(() => {
        if (cancelled) return;
        setCurrentModel(
          resolveCurrentModelId({
            savedModelId: readSqliteBackedValue(CURRENT_MODEL_STORAGE_KEY),
            registryModelId: modelRegistry.getCurrentModel(),
            availableModels: modelRegistry.getAvailableModels(),
          })
        );
      });
    });

    const onThemeStorage = (event: StorageEvent) => {
      if (!event.key || event.key === THEME_MODE_STORAGE_KEY) {
        applyThemeFromStorage();
      }
    };
    const media = window.matchMedia("(prefers-color-scheme: light)");
    const onSystemThemeChange = () => applyThemeFromStorage();
    let usagePreferencesCleanup: (() => void) | undefined;
    void listen("omni-usage-preferences-changed", () => {
      void bootstrapSqliteStorage([USAGE_PREFERENCES_STORAGE_KEY, MODEL_USAGE_PREFERENCES_STORAGE_KEY]);
    }).then((cleanup) => {
      usagePreferencesCleanup = cleanup;
    });
    let providerConfigsCleanup: (() => void) | undefined;
    void listen("omni-provider-configs-changed", () => {
      void configureAgentHostProviders().catch(() => undefined);
    }).then((cleanup) => {
      providerConfigsCleanup = cleanup;
    });
    window.addEventListener("storage", onThemeStorage);
    media.addEventListener("change", onSystemThemeChange);
    return () => {
      cancelled = true;
      usagePreferencesCleanup?.();
      providerConfigsCleanup?.();
      window.removeEventListener("storage", onThemeStorage);
      media.removeEventListener("change", onSystemThemeChange);
    };
  }, []);

  useEffect(() => {
    if (isCompactWindow || !appWindow) {
      return;
    }

    let cleanup: (() => void) | undefined;
    void appWindow.listen("omni-knowledge-embedding-profile-changed", () => {
      void bootstrapSqliteStorage(["omni_knowledge_embedding_profile"]);
    }).then((unlisten) => {
      cleanup = unlisten;
    });

    return () => {
      cleanup?.();
    };
  }, [isCompactWindow]);

  useEffect(() => {
    let compactStartupTimer: number | null = null;
    let cancelled = false;

    if (isCompactWindow && appWindow) {
      void applyCompactWindowChrome(appWindow);
    }
    if (!isCompactWindow && appWindow) {
      void ensureBootstrapStorage().then(() => {
        if (cancelled || !getBasicSettings().showCompactBall) return;
        // 等主窗口和 WebView 完成首屏初始化后再创建紧凑窗口，避免 Windows
        // 原生窗口属性调用与主窗口初始化同时发生导致 WebView2 卡死。
        const showAfterStartupDelay = (attempt: number) => {
          if (cancelled) return;
          const storedAppearance = readSqliteBackedValue("omni_compact_appearance");
          const appearance: CompactAppearance = storedAppearance === "compact" || storedAppearance === "large" || storedAppearance === "pet" ? storedAppearance : "default";
          void showCompactWindow(
            appearance,
            appearance === "pet" ? getPetWindowScale() : 1,
            COMPACT_WINDOW_LABEL,
            { avoidMainWindowOverlap: true }
          ).catch((error) => {
            if (cancelled) return;
            if (attempt < 2) {
              compactStartupTimer = window.setTimeout(() => showAfterStartupDelay(attempt + 1), 1500);
              return;
            }
            console.error("[Omni] 悬浮球显示失败", error);
          });
        };

        compactStartupTimer = window.setTimeout(() => {
          showAfterStartupDelay(0);
        }, 2000);
      }).catch((error) => console.error("[Omni] 悬浮球初始化失败", error));
    }

    return () => {
      cancelled = true;
      if (compactStartupTimer !== null) {
        window.clearTimeout(compactStartupTimer);
      }
    };
  }, [isCompactWindow, setCurrentModel]);

  useEffect(() => {
    if (isCompactWindow || !appWindow) {
      return;
    }

    const onStorage = (event?: StorageEvent) => {
      if (!event || event.key === BASIC_SETTINGS_STORAGE_KEY) {
        setBasicSettings(getBasicSettings());
      }
    };

    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [isCompactWindow, setBasicSettings]);

  useEffect(() => {
    if (isCompactWindow || !appWindow) {
      return;
    }

    const win = appWindow;
    saveSqliteBackedValue(MAIN_VIEW_STORAGE_KEY, view);

    void (async () => {
      // 先等 SQLite → localStorage 同步完成：否则这里读到的是上一版残留值，
      // 随后的同步事件又会把它覆盖回去（表现为"改了窗口尺寸/定位，重启又变回旧值"）。
      await ensureBootstrapStorage();
      migrateMainWindowPositionPreference();

      const isFirstApply = !hasAppliedInitialMainGeometryRef.current;
      const isMaximized = await win.isMaximized();
      if (isMaximized) {
        // 进程刚启动时窗口若已是最大化（上次会话遗留 / 系统还原），必须先还原再摆放，
        // 否则「配置尺寸 + 定位模式」整体失效——窗口会一直铺满屏幕、永远不会居中。
        // 运行中用户自己点最大化的场景（非首次应用）保持不动。
        if (!isFirstApply) {
          return;
        }
        await win.unmaximize().catch(() => undefined);
      }

      const targetSize = getMainWindowSizeForView(view);
      await resizeWindow(win, targetSize.width, targetSize.height);

      if (!isFirstApply) {
        return;
      }
      hasAppliedInitialMainGeometryRef.current = true;

      // Let the native window process its new size before calculating its final origin.
      await new Promise<void>((resolve) => {
        window.requestAnimationFrame(() => resolve());
      });

      const settings = getBasicSettings();
      if (settings.mainWindowPositionMode === "remember") {
        // 读取即归一化到物理像素（含旧版逻辑值的一次性迁移），并且可见性按**全部
        // 显示器**的物理工作区判定 —— 不能用 window.screen（当前屏）判，否则在
        // 别块屏上保存的位置会被误判为不可见、每次启动都回落居中。
        const safeStored = await getSafeStoredMainPosition(targetSize);
        if (safeStored) {
          await win.setPosition(new PhysicalPosition(safeStored.position.x, safeStored.position.y));
          return;
        }
      }

      await win.center();
    })().catch(() => undefined);
  }, [
    isCompactWindow,
    view,
  ]);

  useEffect(() => {
    if (isCompactWindow || !appWindow) {
      return;
    }
    const win = appWindow;

    let focusCleanup: (() => void) | undefined;
    let draftCleanup: (() => void) | undefined;
    let knowledgeCleanup: (() => void) | undefined;
    let moveCleanup: (() => void) | undefined;

    void win
      .listen("omni-focus-input", () => {
        setInputFocusKey((value) => value + 1);
      })
      .then((unlisten) => {
        focusCleanup = unlisten;
      });

    void win
      .listen("omni-set-draft", (event) => {
        const payload = event.payload as { draft?: string; images?: ChatImage[] } | null;
        setInputDraft(payload?.draft ?? "");
        setInputDraftImages(payload?.images ?? []);
        setInputDraftKey((value) => value + 1);
      })
      .then((unlisten) => {
        draftCleanup = unlisten;
      });

    void win
      .listen("omni-open-knowledge", () => {
        setView("knowledge");
      })
      .then((unlisten) => {
        knowledgeCleanup = unlisten;
      });

    void win
      .onMoved(async (event) => {
        // event.payload 原生就是**物理像素**，直接存；不要 toLogical —— 那是
        // 「窗口当前所在屏」的逻辑空间，跨 DPI 屏保存后无法原样还原（读回时用的
        // 是另一块屏的 scale）。scale 一并记下，与紧凑窗同口径。
        const scaleFactor = await win.scaleFactor();
        const next = { x: Math.round(event.payload.x), y: Math.round(event.payload.y) };
        // 透明无边框窗口创建瞬间会在 (0,0) 闪现并触发 moved，
        // 不要把这种退化坐标当作用户真实摆放持久化。
        if (next.x <= 0 && next.y <= 0) {
          return;
        }
        persistMainPosition(next, scaleFactor);
      })
      .then((unlisten) => {
        moveCleanup = unlisten;
      });

    return () => {
      focusCleanup?.();
      draftCleanup?.();
      knowledgeCleanup?.();
      moveCleanup?.();
    };
  }, [isCompactWindow, setInputDraft, setInputDraftImages, setInputDraftKey, setInputFocusKey, setView]);



  // 全局热键：让「唤起主界面」在应用未聚焦时也能生效——DOM keydown 在窗口失焦时根本不会被派发，
  // 这也是该快捷键此前形同虚设的原因。注册结果决定 DOM 是否兜底。
  useEffect(() => {
    if (isCompactWindow) {
      return;
    }

    let cancelled = false;
    void applyOpenMainShortcut(basicSettings.openMainShortcut).then((result) => {
      if (cancelled) {
        return;
      }
      openMainHandledGloballyRef.current = result.ok;
    });

    return () => {
      cancelled = true;
    };
  }, [basicSettings.openMainShortcut, isCompactWindow]);

  // 全局热键触发后由 Rust 唤起窗口并广播该事件；这里只负责切回聊天视图
  // （窗口显示与聚焦已由 Rust 的 show_main_window 完成）。
  useEffect(() => {
    if (isCompactWindow || !appWindow) {
      return;
    }

    let cleanup: (() => void) | undefined;
    void appWindow
      .listen("omni-open-main-shortcut", () => {
        setView("chat");
        saveSqliteBackedValue(MAIN_VIEW_STORAGE_KEY, "chat");
      })
      .then((unlisten) => {
        cleanup = unlisten;
      });

    return () => cleanup?.();
  }, [isCompactWindow, setView]);

  // 应用内快捷键（仅窗口聚焦时生效）。按键 → 动作由 classifyInAppShortcut 归约，
  // 这里只负责派发副作用；新增快捷键改规则表即可，不必再动这个 effect。
  useEffect(() => {
    if (isCompactWindow) {
      return;
    }

    const onKeyDown = (event: KeyboardEvent) => {
      const action = classifyInAppShortcut(shortcutFromEvent(event), basicSettings, {
        openMainHandledGlobally: openMainHandledGloballyRef.current,
        hasPreviousModel: Boolean(previousModel),
      });
      if (!action) {
        return;
      }

      event.preventDefault();

      if (action === "open-main") {
        setView("chat");
        saveSqliteBackedValue(MAIN_VIEW_STORAGE_KEY, "chat");
        void restoreMainWindow(false);
        return;
      }

      if (action === "switch-previous-model" && previousModel) {
        onModelChange(previousModel);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [basicSettings, isCompactWindow, onModelChange, previousModel, setView]);

  const handleOpenCompact = useCallback(async () => {
    if (!appWindow) {
      return;
    }

    const minimizeToTaskbar = async () => {
      await appWindow.setSkipTaskbar(false);
      await appWindow.minimize();
    };

    if (!basicSettings.showCompactBall) {
      await minimizeToTaskbar();
      return;
    }

    const normalizedAppearance: CompactAppearance =
      compactAppearance === "pet" ? "pet" : compactAppearance === "compact" || compactAppearance === "large" ? compactAppearance : "default";
    await showCompactWindow(
      normalizedAppearance,
      normalizedAppearance === "pet" && isCompactPetHidden() ? 1 : normalizedAppearance === "pet" ? getPetWindowScale() : 1,
      COMPACT_WINDOW_LABEL,
      { avoidMainWindowOverlap: false }
    );

    // 桌宠隐藏或紧凑窗未能创建时，不要把主窗口也隐藏到无入口状态。
    const compactWindow = await WebviewWindow.getByLabel(COMPACT_WINDOW_LABEL);
    if (!compactWindow || !(await compactWindow.isVisible().catch(() => false))) {
      await minimizeToTaskbar();
      return;
    }

    await appWindow.hide();
  }, [basicSettings.showCompactBall, compactAppearance, effectiveCompactScale]);

  const handleRestoreMain = useCallback(async (focusInput = false, options?: { restoreGeometry?: boolean }) => {
    await restoreMainWindow(focusInput, options);
  }, []);

  const lastMessagesCountRef = useRef(messages.length);

  useEffect(() => {
    if (isCompactWindow || !appWindow) {
      return;
    }

    let unlisten: (() => void) | undefined;
    void listen<{ modelId?: string }>("omni-model-changed", (event) => {
      void (async () => {
        await loadProviderConfigs();
        const resolvedModel = resolveCurrentModelId({
          savedModelId: event.payload?.modelId ?? readSqliteBackedValue(CURRENT_MODEL_STORAGE_KEY),
          registryModelId: modelRegistry.getCurrentModel(),
          availableModels: modelRegistry.getAvailableModels(),
        });
        if (!resolvedModel) {
          modelRegistry.setCurrentModel("");
          setCurrentModel("");
          return;
        }
        onModelChange(resolvedModel);
      })();
    }).then((cleanup) => {
      unlisten = cleanup;
    });

    return () => {
      unlisten?.();
    };
  }, [isCompactWindow, onModelChange, setCurrentModel]);

  useEffect(() => {
    if (isCompactWindow || !appWindow) {
      return;
    }

    const container = messagesScrollRef.current;
    if (!container) {
      return;
    }

    const previousCount = lastMessagesCountRef.current;
    const nextCount = messages.length;
    lastMessagesCountRef.current = nextCount;

    if (nextCount <= previousCount) {
      return;
    }

    container.scrollTo({ top: container.scrollHeight, behavior: "auto" });
  }, [isCompactWindow, messages.length, messagesScrollRef]);

  return {
    handleOpenCompact,
    handleRestoreMain,
  };
}
import { configureAgentHostProviders } from "../app/agentHostClient";
