import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { BASIC_SETTINGS_STORAGE_KEY } from "../app/constants";
import { resolveConfirmation, subscribeConfirmation } from "../chat/confirmationGate";
import { getPermissionMode, setPermissionMode } from "../chat/permissionMode";
import PermissionModeSelector from "./PermissionModeSelector";

describe("PermissionModeSelector", () => {
  beforeEach(() => {
    localStorage.removeItem(BASIC_SETTINGS_STORAGE_KEY);
    setPermissionMode("workspace-write", "permission-selector-test");
  });

  it("confirms full access before switching the three-mode session selector", async () => {
    render(<PermissionModeSelector scope="permission-selector-test" />);

    fireEvent.click(screen.getByRole("button", { name: /工作区内修改/ }));
    const menu = screen.getByRole("menu", { name: "会话权限模式" });
    expect(menu).toHaveTextContent("仅可查看");
    expect(menu).toHaveTextContent("工作区内修改");
    expect(menu).toHaveTextContent("完全权限");

    let pending: { id: string } | null = null;
    const unsubscribe = subscribeConfirmation((request) => { pending = request; });
    fireEvent.click(screen.getByRole("menuitemradio", { name: /完全权限/ }));
    expect(pending).toMatchObject({ source: "ui:enable_full_access", confirmLabel: "启用完全权限" });
    expect(getPermissionMode("permission-selector-test")).toBe("workspace-write");
    resolveConfirmation(pending!.id, true);
    unsubscribe();

    await waitFor(() => expect(getPermissionMode("permission-selector-test")).toBe("danger-full-access"));
    expect(getPermissionMode("permission-selector-test")).toBe("danger-full-access");
    expect(screen.getByRole("button", { name: /完全权限/ })).toBeInTheDocument();
  });

  it("opens from the /permission slash command signal", () => {
    render(<PermissionModeSelector scope="permission-selector-test" openSignal={1} />);
    expect(screen.getByRole("menu", { name: "会话权限模式" })).toBeInTheDocument();
  });
});
