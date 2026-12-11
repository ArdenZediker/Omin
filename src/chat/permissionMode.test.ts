import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPermissionMode, grantSessionPermission, isFullAccess, isSessionGranted, promoteDraftPermissionMode, removeSessionPermissionMode, setPermissionMode, subscribePermissionMode } from "./permissionMode";

const scope = "chat-a";

describe("permissionMode", () => {
  beforeEach(() => {
    localStorage.setItem("omni_basic_settings", JSON.stringify({
      sandboxMode: "workspace-write",
      defaultPermissionMode: "workspace-write",
    }));
  });

  afterEach(() => {
    setPermissionMode("workspace-write", scope);
    setPermissionMode("workspace-write", "draft:test");
    localStorage.removeItem("omni_basic_settings");
  });

  it("默认状态为工作区写入且非完全访问", () => {
    expect(getPermissionMode()).toBe("workspace-write");
    expect(isFullAccess()).toBe(false);
  });

  it("切换为完全权限后状态同步更新", () => {
    setPermissionMode("danger-full-access", scope);
    expect(getPermissionMode(scope)).toBe("danger-full-access");
    expect(isFullAccess(scope)).toBe(true);
    expect(isFullAccess("chat-b")).toBe(false);
    expect(isFullAccess()).toBe(false);
  });

  it("单个会话保持自己的权限，其他新会话跟随默认设置", () => {
    setPermissionMode("read-only", scope);
    localStorage.setItem("omni_basic_settings", JSON.stringify({
      sandboxMode: "danger-full-access",
      defaultPermissionMode: "danger-full-access",
    }));

    expect(getPermissionMode(scope)).toBe("read-only");
    expect(getPermissionMode("new-chat")).toBe("danger-full-access");
  });

  it("重复设置相同模式不会触发订阅回调", () => {
    const listener = vi.fn();
    const unsubscribe = subscribePermissionMode(listener, scope);
    listener.mockClear();

    setPermissionMode("workspace-write", scope);
    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("订阅者会立即收到当前模式，并在切换后收到通知", () => {
    setPermissionMode("workspace-write", scope);
    const values: string[] = [];
    const unsub = subscribePermissionMode((mode) => values.push(mode), scope);

    expect(values).toEqual(["workspace-write"]);

    setPermissionMode("read-only", scope);
    expect(values).toEqual(["workspace-write", "read-only"]);

    unsub();
  });

  it("取消订阅后不再接收通知", () => {
    const listener = vi.fn();
    const unsub = subscribePermissionMode(listener, scope);
    unsub();

    setPermissionMode("read-only", scope);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("删除会话时移除权限覆盖并回退到默认设置", () => {
    setPermissionMode("read-only", scope);
    let notified: string | undefined;
    const unsub = subscribePermissionMode((mode) => { notified = mode; }, scope);
    removeSessionPermissionMode(scope);
    expect(notified).toBe("workspace-write");
    expect(getPermissionMode(scope)).toBe("workspace-write");
    unsub();
  });

  it("只将草稿模式迁移到新对话，不迁移授权", () => {
    setPermissionMode("danger-full-access", "draft:test");
    grantSessionPermission("read", "draft:test");
    promoteDraftPermissionMode("draft:test", scope);
    expect(isFullAccess(scope)).toBe(true);
    expect(isFullAccess("draft:test")).toBe(false);
    expect(isSessionGranted("read", scope)).toBe(false);
    expect(isSessionGranted("read", "draft:test")).toBe(false);
  });
});
