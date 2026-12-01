import { describe, expect, it, vi } from "vitest";
import { parseSkillMarkdown, pluginRegistry } from "./registry";
import type { PluginManifest } from "./types";

/**
 * 注册表变更订阅（2026-09-12）。
 *
 * 锁定的是一条「UI 与注册表同步」的红线：插件是渲染进程模块级单例，UI 只能靠
 * 订阅感知变更。一旦订阅漏发，就会出现「装好了但「我的技能」里看不见」
 * ——安装动作成功、列表却停在旧快照上。
 */
const makeSkill = (id: string, name = id): PluginManifest => ({
  id,
  name,
  description: "订阅测试用技能",
  version: "1.0.0",
  kind: "skill",
  systemPrompt: "echo hello",
});

describe("pluginRegistry 变更订阅", () => {
  it("install 触发订阅者并把版本号推进", () => {
    pluginRegistry.load();
    const id = "test-subscribe-skill";
    const listener = vi.fn();
    const unsubscribe = pluginRegistry.subscribe(listener);
    const before = pluginRegistry.getVersion();

    pluginRegistry.install(makeSkill(id), { type: "local", path: "user" });

    expect(listener).toHaveBeenCalledTimes(1);
    expect(pluginRegistry.getVersion()).toBeGreaterThan(before);
    expect(pluginRegistry.getManifest(id)?.name).toBe(id);

    unsubscribe();
    pluginRegistry.uninstall(id);
  });

  it("开关 / 更新 manifest / 卸载都会广播", () => {
    pluginRegistry.load();
    const id = "test-subscribe-mutations";
    pluginRegistry.install(makeSkill(id), { type: "local", path: "user" });

    const listener = vi.fn();
    const unsubscribe = pluginRegistry.subscribe(listener);

    pluginRegistry.setEnabled(id, false);
    pluginRegistry.updateManifest(makeSkill(id, "改名后"));
    pluginRegistry.uninstall(id);

    expect(listener).toHaveBeenCalledTimes(3);
    unsubscribe();
  });

  it("取消订阅后不再收到通知", () => {
    pluginRegistry.load();
    const id = "test-subscribe-cancel";
    const listener = vi.fn();
    const unsubscribe = pluginRegistry.subscribe(listener);
    unsubscribe();

    pluginRegistry.install(makeSkill(id), { type: "local", path: "user" });
    expect(listener).not.toHaveBeenCalled();

    pluginRegistry.uninstall(id);
  });

  it("订阅者自身抛错不影响安装结果，也不影响其它订阅者", () => {
    pluginRegistry.load();
    const id = "test-subscribe-throw";
    const healthy = vi.fn();
    const unsubscribeBad = pluginRegistry.subscribe(() => {
      throw new Error("订阅者炸了");
    });
    const unsubscribeGood = pluginRegistry.subscribe(healthy);

    expect(() => pluginRegistry.install(makeSkill(id), { type: "local", path: "user" })).not.toThrow();
    expect(healthy).toHaveBeenCalledTimes(1);
    expect(pluginRegistry.getManifest(id)).toBeTruthy();

    unsubscribeBad();
    unsubscribeGood();
    pluginRegistry.uninstall(id);
  });

  it("未获信任连接器的配置写入同样广播（信任状态影响工具暴露）", () => {
    pluginRegistry.load();
    const id = "test-subscribe-connector";
    pluginRegistry.install(
      { id, name: id, description: "连接器", version: "1.0.0", kind: "connector" },
      { type: "local", path: "user" },
    );

    const listener = vi.fn();
    const unsubscribe = pluginRegistry.subscribe(listener);
    pluginRegistry.setConnectorConfig(id, { trusted: true });

    expect(listener).toHaveBeenCalledTimes(1);
    expect(pluginRegistry.getConnectorConfig(id)?.trusted).toBe(true);

    unsubscribe();
    pluginRegistry.uninstall(id);
  });

  it("内置专家可安装后卸载，卸载后仍保留在目录且不可用", () => {
    pluginRegistry.load();
    const manifest = pluginRegistry.getManifest("requirement-analysis-advisor");
    expect(manifest?.kind).toBe("expert");
    if (!manifest) return;

    pluginRegistry.install(manifest, { type: "local", path: "test" });
    expect(pluginRegistry.isInstalled(manifest.id)).toBe(true);
    expect(pluginRegistry.listExperts().some(({ id }) => id === manifest.id)).toBe(true);

    expect(pluginRegistry.uninstall(manifest.id)).toBe(true);
    expect(pluginRegistry.isInstalled(manifest.id)).toBe(false);
    expect(pluginRegistry.listExperts().some(({ id }) => id === manifest.id)).toBe(false);
    expect(pluginRegistry.getManifest(manifest.id)).toBeTruthy();
  });

  it("已安装专家只支持本地技能覆盖，旧工具/MCP 声明不进入运行时定义", () => {
    const expert = {
      id: "test-expert-skill-override",
      name: "技能覆盖专家",
      description: "验证专家技能配置只作为本地覆盖",
      version: "1.0.0",
      kind: "expert" as const,
      templatePrompt: "原始专家。",
      defaultSkillIds: ["original-skill"],
      defaultToolIds: ["read_file"],
      defaultMcpConnectorIds: ["original-mcp"],
    };
    pluginRegistry.install(expert, { type: "marketplace", repository: "test/expert" });

    expect(pluginRegistry.getExpertCapabilities(expert.id)).toEqual({
      defaultSkillIds: ["original-skill"],
    });
    expect(pluginRegistry.setExpertCapabilities(expert.id, {
      skillIds: ["new-skill", "new-skill", ""],
    })).toBe(true);
    expect(pluginRegistry.getExpertCapabilities(expert.id)).toEqual({
      defaultSkillIds: ["new-skill"],
    });
    const installedManifest = pluginRegistry.getInstalledExpertManifest(expert.id);
    expect(installedManifest?.defaultToolIds).toBeUndefined();
    expect(installedManifest?.defaultSkillIds).toEqual(["new-skill"]);
    expect(installedManifest?.defaultMcpConnectorIds).toBeUndefined();
    expect(pluginRegistry.getManifest(expert.id)?.defaultSkillIds).toEqual(["original-skill"]);
    expect(pluginRegistry.getManifest(expert.id)?.defaultToolIds).toEqual(["read_file"]);
    expect(pluginRegistry.getManifest(expert.id)?.defaultMcpConnectorIds).toEqual(["original-mcp"]);

    pluginRegistry.uninstall(expert.id);
    expect(pluginRegistry.setExpertCapabilities(expert.id, {})).toBe(false);
    expect(pluginRegistry.getExpertCapabilities(expert.id)).toBeNull();
  });
});

describe("pluginRegistry.linkSkillset（专家团子技能归属）", () => {
  const sourceOf = (id: string) =>
    pluginRegistry.listInstalled().find((e) => e.id === id)?.entry.source;

  it("补归属不重装：保留开关状态，重复写不广播", () => {
    pluginRegistry.load();
    const id = "test-link-child";
    pluginRegistry.install(makeSkill(id), {
      type: "marketplace",
      repository: `skillhub/${id}`,
    });
    pluginRegistry.setEnabled(id, false);

    const listener = vi.fn();
    const unsubscribe = pluginRegistry.subscribe(listener);

    expect(pluginRegistry.linkSkillset(id, "suite-a")).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);

    const source = sourceOf(id);
    expect(source && source.type === "marketplace" ? source.skillsetSlug : undefined).toBe(
      "suite-a",
    );
    // 归组不能是破坏性操作：用户手工关掉的开关必须原样保留
    expect(pluginRegistry.isEnabled(id)).toBe(false);

    // 重复写同一归属 = 无变化 → 不广播（历史回填才不会把订阅者推进无限重渲染）
    expect(pluginRegistry.linkSkillset(id, "suite-a")).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    pluginRegistry.uninstall(id);
  });

  it("非 marketplace 来源（本地导入）没有归属概念", () => {
    pluginRegistry.load();
    const id = "test-link-local";
    pluginRegistry.install(makeSkill(id), { type: "local", path: "user" });

    expect(pluginRegistry.linkSkillset(id, "suite-a")).toBe(false);
    expect(sourceOf(id)).toEqual({ type: "local", path: "user" });

    pluginRegistry.uninstall(id);
  });

  it("未安装的 id 直接返回 false（不抛错、不落盘）", () => {
    pluginRegistry.load();
    expect(pluginRegistry.linkSkillset("no-such-plugin", "suite-a")).toBe(false);
  });
});

describe("parseSkillMarkdown（dsh 调用策略）", () => {
  it("解析 whenToUse 与两面调用策略", () => {
    const manifest = parseSkillMarkdown(`---
name: private-skill
description: Internal workflow
whenToUse: 仅在用户明确要求内部流程时使用
disable-model-invocation: true
user-invocable: false
---

正文`);

    expect(manifest?.whenToUse).toBe("仅在用户明确要求内部流程时使用");
    expect(manifest?.invocation).toEqual({
      modelInvocable: false,
      userInvocable: false,
    });
  });

  it("省略策略时两面默认开放，并接受 dsh 的布尔拼写", () => {
    const manifest = parseSkillMarkdown(`---
name: default-skill
description: Default
disable-model-invocation: off
user-invocable: YES
---

正文`);

    expect(manifest?.invocation).toEqual({
      modelInvocable: true,
      userInvocable: true,
    });
  });

  it("非法布尔值使整个技能失效，而不是静默放开调用面", () => {
    const manifest = parseSkillMarkdown(`---
name: broken-skill
description: Broken
user-invocable: sometimes
---

正文`);

    expect(manifest).toBeNull();
  });
});
