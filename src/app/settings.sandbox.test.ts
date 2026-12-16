import { beforeEach, describe, expect, it } from "vitest";
import { BASIC_SETTINGS_STORAGE_KEY, DEFAULT_BASIC_SETTINGS } from "./constants";
import { loadBasicSettings, normalizeBasicSettings } from "./settings";

describe("sandbox mode settings migration", () => {
  beforeEach(() => localStorage.removeItem(BASIC_SETTINGS_STORAGE_KEY));

  it("legacy sandboxEnabled=true migrates to workspace-write", () => {
    const settings = normalizeBasicSettings({
      ...DEFAULT_BASIC_SETTINGS,
      sandboxMode: undefined as never,
      defaultPermissionMode: undefined as never,
      sandboxEnabled: true,
    });
    expect(settings.sandboxMode).toBe("workspace-write");
    expect(settings.sandboxEnabled).toBe(true);
  });

  it("legacy sandboxEnabled=false migrates to danger-full-access", () => {
    const settings = normalizeBasicSettings({
      ...DEFAULT_BASIC_SETTINGS,
      sandboxMode: undefined as never,
      defaultPermissionMode: undefined as never,
      sandboxEnabled: false,
    });
    expect(settings.sandboxMode).toBe("danger-full-access");
    expect(settings.sandboxEnabled).toBe(false);
  });

  it("explicit sandbox mode survives normalization and repairs the legacy flag", () => {
    const settings = normalizeBasicSettings({
      ...DEFAULT_BASIC_SETTINGS,
      sandboxMode: "read-only",
      defaultPermissionMode: undefined as never,
      sandboxEnabled: false,
    });
    expect(settings.sandboxMode).toBe("read-only");
    expect(settings.defaultPermissionMode).toBe("read-only");
    expect(settings.sandboxEnabled).toBe(true);
  });

  it("corrupt settings without a legacy flag fall back to the platform default", () => {
    const settings = normalizeBasicSettings({
      ...DEFAULT_BASIC_SETTINGS,
      sandboxMode: "invalid" as never,
      sandboxEnabled: undefined as never,
    });
    expect(settings.sandboxMode).toBe(DEFAULT_BASIC_SETTINGS.sandboxMode);
    expect(settings.sandboxEnabled).toBe(
      DEFAULT_BASIC_SETTINGS.sandboxMode !== "danger-full-access",
    );
  });

  it("loads the stored legacy sandbox mode as the new-session permission default", () => {
    localStorage.setItem(BASIC_SETTINGS_STORAGE_KEY, JSON.stringify({ sandboxMode: "read-only" }));

    expect(loadBasicSettings(BASIC_SETTINGS_STORAGE_KEY, DEFAULT_BASIC_SETTINGS).defaultPermissionMode).toBe("read-only");
  });
});

describe("shell mode settings migration", () => {
  it("keeps old custom shell paths in custom mode", () => {
    const settings = normalizeBasicSettings({
      ...DEFAULT_BASIC_SETTINGS,
      shellMode: undefined as never,
      shellPath: "C:/Program Files/PowerShell/7/pwsh.exe",
    });
    expect(settings.shellMode).toBe("custom");
    expect(settings.shellPath).toBe("C:/Program Files/PowerShell/7/pwsh.exe");
  });

  it("defaults old empty shell settings to automatic detection", () => {
    const settings = normalizeBasicSettings({
      ...DEFAULT_BASIC_SETTINGS,
      shellMode: undefined as never,
      shellPath: "",
    });
    expect(settings.shellMode).toBe("auto");
  });
});

describe("busy input mode defaults", () => {
  it("defaults Enter during generation to steering while preserving an explicit queue preference", () => {
    expect(DEFAULT_BASIC_SETTINGS.busyEnterBehavior).toBe("steer");
    expect(normalizeBasicSettings({ ...DEFAULT_BASIC_SETTINGS }).busyEnterBehavior).toBe("steer");
    expect(normalizeBasicSettings({ ...DEFAULT_BASIC_SETTINGS, busyEnterBehavior: "followup" }).busyEnterBehavior).toBe("followup");
  });
});

describe("floating chat entry settings", () => {
  it("defaults old settings to built-in entries and always keeps Omni", () => {
    const settings = normalizeBasicSettings({
      ...DEFAULT_BASIC_SETTINGS,
      compactChatEntries: undefined as never,
    });

    expect(settings.compactChatEntries.map((entry) => entry.id)).toContain("omni");
    expect(settings.compactChatEntries.find((entry) => entry.id === "deepseek")?.enabled).toBe(true);
  });

  it("preserves hidden built-ins and accepts custom HTTPS entries", () => {
    const settings = normalizeBasicSettings({
      ...DEFAULT_BASIC_SETTINGS,
      compactChatEntries: [
        ...DEFAULT_BASIC_SETTINGS.compactChatEntries.map((entry) =>
          entry.id === "deepseek" ? { ...entry, enabled: false, title: "renamed", url: "javascript:alert(1)" } : entry
        ),
        {
          id: "custom-my-chat",
          title: "我的聊天",
          description: "chat.example.com",
          group: "domestic",
          kind: "external",
          url: "https://chat.example.com/",
          icon: "link",
          enabled: true,
          custom: true,
        },
      ],
    });

    expect(settings.compactChatEntries.find((entry) => entry.id === "deepseek")).toMatchObject({
      title: "DeepSeek",
      url: "https://chat.deepseek.com/",
      enabled: false,
    });
    expect(settings.compactChatEntries.find((entry) => entry.id === "custom-my-chat")).toMatchObject({
      title: "我的聊天",
      url: "https://chat.example.com/",
      icon: "link",
      enabled: true,
    });
  });

  it("rejects unsafe or invalid custom URLs and duplicate IDs", () => {
    const settings = normalizeBasicSettings({
      ...DEFAULT_BASIC_SETTINGS,
      compactChatEntries: [
        ...DEFAULT_BASIC_SETTINGS.compactChatEntries,
        { id: "unsafe", title: "不安全", description: "", group: "common", kind: "external", url: "javascript:alert(1)", icon: "link", enabled: true },
        { id: "custom-duplicate", title: "第一个", description: "", group: "common", kind: "external", url: "https://first.example/", icon: "link", enabled: false },
        { id: "custom-duplicate", title: "第二个", description: "", group: "common", kind: "external", url: "https://second.example/", icon: "link", enabled: true },
      ],
    });

    expect(settings.compactChatEntries.some((entry) => entry.id === "unsafe")).toBe(false);
    expect(settings.compactChatEntries.filter((entry) => entry.id === "custom-duplicate")).toHaveLength(1);
  });
});
