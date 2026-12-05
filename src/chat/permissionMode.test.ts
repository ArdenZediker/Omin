import { afterEach, describe, expect, it, vi } from "vitest";
import { getPermissionMode, grantSessionPermission, isFullAccess, isSessionGranted, promoteDraftPermissionMode, setPermissionMode, subscribePermissionMode } from "./permissionMode";

const scope = "chat-a";

describe("permissionMode", () => {
  afterEach(() => {
    setPermissionMode("default", scope);
  });

  it("默认状态为 default 且非完全访问", () => {
    expect(getPermissionMode()).toBe("default");
    expect(isFullAccess()).toBe(false);
  });

  it("切换为 full-access 后状态同步更新", () => {
    setPermissionMode("full-access", scope);
    expect(getPermissionMode(scope)).toBe("full-access");
    expect(isFullAccess(scope)).toBe(true);
    expect(isFullAccess("chat-b")).toBe(false);
    expect(isFullAccess()).toBe(false);
  });

  it("重复设置相同模式不会触发订阅回调", () => {
    const listener = vi.fn();
    const unsubscribe = subscribePermissionMode(listener, scope);
    listener.mockClear();

    setPermissionMode("default", scope);
    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("订阅者会立即收到当前模式，并在切换后收到通知", () => {
    setPermissionMode("default", scope);
    const values: string[] = [];
    const unsub = subscribePermissionMode((mode) => values.push(mode), scope);

    expect(values).toEqual(["default"]);

    setPermissionMode("full-access", scope);
    expect(values).toEqual(["default", "full-access"]);

    unsub();
  });

  it("取消订阅后不再接收通知", () => {
    const listener = vi.fn();
    const unsub = subscribePermissionMode(listener, scope);
    unsub();

    setPermissionMode("full-access", scope);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("只将草稿模式迁移到新对话，不迁移授权", () => {
    setPermissionMode("full-access", "draft:test");
    grantSessionPermission("read", "draft:test");
    promoteDraftPermissionMode("draft:test", scope);
    expect(isFullAccess(scope)).toBe(true);
    expect(isFullAccess("draft:test")).toBe(false);
    expect(isSessionGranted("read", scope)).toBe(false);
    expect(isSessionGranted("read", "draft:test")).toBe(false);
  });
});
