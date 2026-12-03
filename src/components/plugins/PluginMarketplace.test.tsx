import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import PluginMarketplace from "./PluginMarketplace";
import { pluginRegistry } from "../../plugins/registry";
import { expertDraftRegistry } from "../../plugins/expertDrafts";
import { saveAgentPreset } from "../../plugins/agentPresets";

const tauriMocks = vi.hoisted(() => ({
  fetchWorkBuddyCatalog: vi.fn<() => Promise<unknown> | undefined>(),
  downloadWorkBuddyPackage: vi.fn<() => Promise<unknown> | undefined>(),
  inspectWorkBuddyPackage: vi.fn<() => Promise<unknown> | undefined>(),
}));

vi.mock("@tauri-apps/api/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tauri-apps/api/core")>();
  const invoke: typeof actual.invoke = <T,>(command: string, ...args: Parameters<typeof actual.invoke<T>> extends [string, ...infer Rest] ? Rest : never) => {
    const result = command === "fetch_workbuddy_expert_catalog" ? tauriMocks.fetchWorkBuddyCatalog()
      : command === "download_workbuddy_expert_package" ? tauriMocks.downloadWorkBuddyPackage()
      : command === "inspect_workbuddy_expert_package" ? tauriMocks.inspectWorkBuddyPackage()
      : undefined;
    return (result as Promise<T> | undefined) ?? actual.invoke<T>(command, ...args);
  };
  return { ...actual, invoke };
});

vi.mock("../../plugins/workBuddyCatalog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../plugins/workBuddyCatalog")>();
  return { ...actual, cacheWorkBuddyCatalog: vi.fn() };
});

// ensureMcpConnector 的真实实现会 invoke Tauri 命令；这里只关心「连接中」这段 UI，
// 用手动 resolve 的 promise 把连接悬停在飞行中，才能断言中间态。
const mcpMocks = vi.hoisted(() => ({ ensureMcpConnector: vi.fn() }));

vi.mock("../../plugins/mcp", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../plugins/mcp")>();
  return { ...actual, ensureMcpConnector: mcpMocks.ensureMcpConnector };
});

/**
 * 回归：「我的技能」列表必须随注册表变更实时刷新。
 *
 * 原缺陷：列表来自 `useMemo([kind, query, refreshKey])`，而 `refreshKey` 只在本组件的
 * 处理函数里自增。安装如果发生在别处（SkillHub 子面板、远程技能、技能创作、对话里
 * 模型调用 /install_skill），组件收不到任何回调 —— 且切换 tab 也不会重算
 * （source 不在 memo 依赖里），表现为「已安装但列表里看不见」。
 */
describe("PluginMarketplace「我的技能」实时刷新", () => {
  it("外部安装技能后，列表无需切 tab 就出现该技能", async () => {
    pluginRegistry.load();
    const id = "test-live-refresh-skill";
    const name = "实时刷新测试技能";

    render(
      <PluginMarketplace
        mainView
        embedded
        source="local"
        onSourceChange={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.queryByText(name)).toBeNull();

    act(() => {
      pluginRegistry.install(
        {
          id,
          name,
          description: "用于验证「我的技能」实时刷新的测试技能",
          version: "1.0.0",
          kind: "skill",
          systemPrompt: "echo live-refresh",
        },
        { type: "local", path: "user" },
      );
    });

    expect(await screen.findByText(name)).toBeTruthy();

    act(() => {
      pluginRegistry.uninstall(id);
    });
    expect(screen.queryByText(name)).toBeNull();
  });
});

/**
 * 回归：属于已安装技能套件的子技能不能在「我的技能」里平铺。
 *
 * 子技能只在所属套件卡片内出现，避免重复展示。
 * 但**不能顺手把子技能永久藏起来**：套件卸载后它们必须重新成为独立卡片，
 * 否则这些技能会在 UI 上凭空消失（磁盘上还在、斜杠命令也还能用）。
 */
describe("PluginMarketplace「我的技能」按技能套件归组", () => {
  const renderMySkills = () =>
    render(
      <PluginMarketplace
        mainView
        embedded
        source="local"
        onSourceChange={vi.fn()}
        onClose={vi.fn()}
      />,
    );

  const installSuite = (suiteId: string, suiteName: string, slug: string) =>
    pluginRegistry.install(
      {
        id: suiteId,
        name: suiteName,
        description: "成套展示测试用技能套件",
        version: "1.0.0",
        kind: "skill",
      },
      { type: "marketplace", repository: `skillset/${slug}` },
    );

  const installChild = (childId: string, childName: string, slug: string) =>
    pluginRegistry.install(
      {
        id: childId,
        name: childName,
        description: "成套展示测试用子技能",
        version: "1.0.0",
        kind: "skill",
      },
      {
        type: "marketplace",
        repository: `skillhub/${childId}`,
        skillsetSlug: slug,
      },
    );

  it("已装子技能收进套件卡片不平铺；套件卸载后重新出现", async () => {
    pluginRegistry.load();
    const suiteId = "test-skillset-parent";
    const suiteName = "归组测试技能套件";
    const childId = "ns-group/child-skill";
    const childName = "归组测试子技能";

    act(() => {
      installSuite(suiteId, suiteName, "test-suite");
      installChild(childId, childName, "test-suite");
    });

    renderMySkills();

    expect(await screen.findByRole("tab", { name: "技能套件" })).toBeTruthy();
    expect(screen.queryByRole("tab", { name: "专家团" })).toBeNull();

    // 套件本体渲染为套件卡片（带「套件」徽标）
    expect(await screen.findByText(suiteName)).toBeTruthy();
    expect(screen.getByText("套件")).toBeTruthy();
    // 子技能不在平铺列表里 —— 它只该出现在套件卡片的展开态
    expect(screen.queryByText(childName)).toBeNull();

    // 套件卸载后子技能必须回到平铺列表
    act(() => {
      pluginRegistry.uninstall(suiteId);
    });
    expect(await screen.findByText(childName)).toBeTruthy();

    act(() => {
      pluginRegistry.uninstall(childId);
    });
  });
});

/**
 * 「连接」按钮必须有中间态。
 *
 * MCP 拉起要 spawn 子进程或走完整 HTTP 握手（initialize + tools/list），
 * 慢的时候数秒没有任何反馈，用户会以为按钮没点上而反复点 —— 按钮必须锁住
 * 并显示「连接中…」。这条用例把连接悬停在飞行中，断言按钮确实被锁住。
 */
describe("PluginMarketplace MCP 连接中间态", () => {
  it("点击连接后按钮显示「连接中…」并禁用，完成后恢复", async () => {
    pluginRegistry.load();
    const id = "test-mcp-connecting";
    act(() => {
      pluginRegistry.install(
        {
          id,
          name: "连接中间态测试连接器",
          description: "用于验证连接中间态的测试连接器",
          version: "1.0.0",
          kind: "connector",
        },
        { type: "local", path: "user" },
      );
      pluginRegistry.setConnectorConfig(id, {
        url: "https://example.invalid/mcp",
        trusted: true,
      });
    });

    let release: () => void = () => {};
    mcpMocks.ensureMcpConnector.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = () => resolve();
        }),
    );

    render(
      <PluginMarketplace
        mainView
        embedded
        source="my"
        initialFilter={{ kind: "connector" }}
        onSourceChange={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const button = (await screen.findByText("连接")).closest("button");
    expect(button).toBeTruthy();

    fireEvent.click(button!);

    await waitFor(() => expect(screen.getByText("连接中…")).toBeTruthy());
    expect(button!.disabled).toBe(true);
    // 飞行中不能被重复触发
    expect(mcpMocks.ensureMcpConnector).toHaveBeenCalledTimes(1);

    act(() => release());

    await waitFor(() => expect(screen.getByText("连接")).toBeTruthy());
    expect(button!.disabled).toBe(false);

    act(() => {
      pluginRegistry.uninstall(id);
    });
  });
});

/**
 * 回归：只有需要承载连接管理操作的连接器卡片使用 `plugin-card--compact`。
 *
 * 该类在 plugins.css 里承载「紧凑卡片的布局」：不参与描述区 3 行预留
 * （卡片底部不再空一大片）、底部操作行撑满整行、内边距 12px。少了它，连接器卡片
 * 会静默退回 8b29f15 的统一高度预留，而这正是用户 2026-09-12「卡片大小排版调整」
 * 要修掉的表现。技能卡片必须**不带**这个类 —— 它们仍需要预留行来保证同行等高。
 */
describe("PluginMarketplace 紧凑卡片布局", () => {
  it("连接器卡片带 plugin-card--compact，技能卡片不带", async () => {
    pluginRegistry.load();
    const connectorId = "test-compact-connector";
    const skillId = "test-compact-skill";
    act(() => {
      pluginRegistry.install(
        {
          id: connectorId,
          name: "紧凑布局测试连接器",
          description: "位置信息",
          version: "1.0.0",
          kind: "connector",
        },
        { type: "local", path: "user" },
      );
      pluginRegistry.install(
        {
          id: skillId,
          name: "紧凑布局测试技能",
          description: "审阅改动",
          version: "1.0.0",
          kind: "skill",
          systemPrompt: "echo compact-layout",
        },
        { type: "local", path: "user" },
      );
    });

    const connectorView = render(
      <PluginMarketplace
        mainView
        embedded
        source="my"
        initialFilter={{ kind: "connector" }}
        onSourceChange={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const connectorCard = (await screen.findByText("紧凑布局测试连接器")).closest(
      ".plugin-card",
    );
    expect(connectorCard?.className ?? "").toContain("plugin-card--compact");
    connectorView.unmount();

    render(
      <PluginMarketplace
        mainView
        embedded
        source="local"
        initialFilter={{ kind: "skill" }}
        onSourceChange={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const skillCard = (await screen.findByText("紧凑布局测试技能")).closest(
      ".plugin-card",
    );
    expect(skillCard?.className ?? "").not.toContain("plugin-card--compact");

    // 专家预设卡片不承载项目操作，保持普通卡片布局。
    const template = pluginRegistry.list({ kind: "expert" })[0];
    expect(template).toBeTruthy();
    render(
      <PluginMarketplace
        mainView
        embedded
        source="my"
        initialFilter={{ kind: "expert" }}
        initialExpertSection="mine"
        onSourceChange={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const presetCard = (await screen.findByText(template.name)).closest(
      ".plugin-card",
    );
    expect(presetCard?.className ?? "").not.toContain("plugin-card--compact");

    act(() => {
      pluginRegistry.uninstall(connectorId);
      pluginRegistry.uninstall(skillId);
    });
  });
});

/**
 * 专家预设的项目应用与起手句操作。
 *
 * 在此之前 `kind:"template"` 在扩展中心是条死路：操作行当年只在「选择模式或连接器」
 * 时渲染（那个「选择模式」`onPick` 已于 2026-09-13 随项目对话框三行统一而删除）
 * ⇒ 卡片一个按钮都没有；点开详情抽屉，
 * footer 只有「已安装（内置）」灰按钮，还显示无意义的「命令 /」—— 用户看得到、用不了。
 * 现在预设卡片/抽屉有主操作「新建项目」（把 instruction 写进新项目）与次操作
 * 专家详情的项目应用入口**必须由宿主提供回调
 * 才渲染**：没传就退回纯浏览态，而不是渲染一排点了没反应的按钮。
 */
describe("PluginMarketplace DSH 专家目录", () => {

  const renderPresets = (props: Record<string, unknown> = {}) =>
    render(
      <PluginMarketplace
        mainView
        embedded
        source="my"
        initialFilter={{ kind: "expert" }}
        onSourceChange={vi.fn()}
        onClose={vi.fn()}
        {...props}
      />,
    );

  it("展示三位 Omni 专家且不显示默认专家标题", async () => {
    pluginRegistry.load();
    const defaults = pluginRegistry.list({ kind: "expert" }).filter((manifest) => pluginRegistry.isBuiltin(manifest.id));
    expect(defaults.map((manifest) => manifest.name)).toEqual(["需求分析顾问", "文档评审顾问", "工作复盘顾问"]);

    renderPresets({ source: "my", initialExpertSection: "mine" });

    expect(await screen.findByText("需求分析顾问")).toBeTruthy();
    expect(screen.getByText("文档评审顾问")).toBeTruthy();
    expect(screen.getByText("工作复盘顾问")).toBeTruthy();
    expect(screen.getAllByText("Omni")).toHaveLength(3);
    expect(screen.queryByText("DSH")).toBeNull();
    expect(screen.queryByText("默认专家")).toBeNull();
    expect(screen.queryByText("新建项目")).toBeNull();
    expect(screen.queryByRole("button", { name: "插入输入框" })).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "需求分析顾问 详情" }));
    expect(await screen.findByText("角色定位")).toBeTruthy();
    expect(screen.getByText("工作方法")).toBeTruthy();
    expect(screen.getByText("行为边界")).toBeTruthy();
    expect(screen.getByText("交付物")).toBeTruthy();
    expect(screen.getByText("使用示例 · 2")).toBeTruthy();
  });

  it("外部专家目录提供专家和专家团两个 Tab，列表底部不展示额外导航区", async () => {
    pluginRegistry.load();
    renderPresets();

    const catalogTabs = screen.getByRole("tablist", { name: "专家类型" });
    expect(within(catalogTabs).getByRole("tab", { name: /^专家$/ })).toHaveAttribute("aria-selected", "true");
    expect(within(catalogTabs).getByRole("tab", { name: /我的专家/ })).not.toHaveTextContent(/\d/);
    fireEvent.click(within(catalogTabs).getByRole("tab", { name: "专家团" }));

    expect(screen.getByRole("tabpanel", { name: "专家团" })).toBeInTheDocument();
    expect(screen.getByText("专家团目录")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "查看我的专家团" })).not.toBeInTheDocument();
    expect(screen.queryByText("已安装的专家团可在“我的专家 → 专家团”管理并用于对话。")).not.toBeInTheDocument();
  });

  it("专家目录优先显示职业身份，并将目录昵称作为次级信息", async () => {
    tauriMocks.fetchWorkBuddyCatalog.mockResolvedValueOnce({
      categories: [{ id: "content", name: { zh: "内容创作" } }],
      experts: [{
        id: "ContentCreator",
        plugin: "content-creator",
        expertType: "agent",
        categoryId: "content",
        displayName: { zh: "文博凯" },
        profession: { zh: "内容创作专家" },
        description: { zh: "创作多平台内容" },
      }],
      meta: {},
      sourceUrl: "https://example.test/catalog.json",
      fetchedAt: 1,
    });
    pluginRegistry.load();
    renderPresets();

    expect(await screen.findByRole("heading", { name: "内容创作专家" })).toBeInTheDocument();
    expect(screen.getByText("昵称：文博凯")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "文博凯" })).toBeNull();
    expect(screen.queryByRole("button", { name: "选择 .tar.gz" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "选择文件夹" })).not.toBeInTheDocument();
  });

  it("WorkBuddy 导入预检以专家能力为标题，昵称作为辅助信息", async () => {
    tauriMocks.fetchWorkBuddyCatalog.mockResolvedValueOnce({
      categories: [{ id: "content", name: { zh: "内容创作" } }],
      experts: [{
        id: "import-preview-member",
        plugin: "import-preview-member",
        expertType: "agent",
        categoryId: "content",
        displayName: { zh: "文博凯" },
        profession: { zh: "内容创作专家" },
        description: { zh: "创作多平台内容" },
      }],
      meta: {},
      sourceUrl: "https://example.test/catalog.json",
      fetchedAt: 1,
    });
    tauriMocks.downloadWorkBuddyPackage.mockResolvedValueOnce({
      path: "C:/temp/import-preview-member.tar.gz",
      sha256: "a".repeat(64),
      integrity: "trusted",
    });
    tauriMocks.inspectWorkBuddyPackage.mockResolvedValueOnce({
      packageId: "import-preview-member",
      packagePath: "C:/temp/import-preview-member.tar.gz",
      sha256: "a".repeat(64),
      compressedSize: 1024,
      expandedSize: 2048,
      files: [
        { path: ".codebuddy-plugin/plugin.json", size: 128, text: JSON.stringify({
          name: "import-preview-member",
          displayName: { zh: "文博凯" },
          agents: ["./agents/writer.md"],
        }) },
        { path: "agents/writer.md", size: 96, text: "---\nname: writer\n---\n先确认读者和目标，再拟定内容结构。" },
      ],
    });
    renderPresets();

    fireEvent.click(await screen.findByRole("button", { name: "下载并使用" }));
    expect(await screen.findByRole("dialog", { name: "WorkBuddy 专家导入预检" })).toBeInTheDocument();
    const importDialog = screen.getByRole("dialog", { name: "WorkBuddy 专家导入预检" });
    expect(importDialog).toHaveTextContent("创作多平台内容");
    expect(importDialog).toHaveTextContent("昵称：文博凯");
  });

  it.each([
    { section: "experts", type: "agent", label: "下载并使用" },
    { section: "teams", type: "team", label: "下载并安装" },
  ])("$section 目录只在被点击的卡片显示下载状态", async ({ section, type, label }) => {
    tauriMocks.fetchWorkBuddyCatalog.mockResolvedValueOnce({
      categories: [{ id: "content", name: "内容创作" }],
      experts: ["第一条目", "第二条目"].map((displayName, index) => ({
        id: `download-${index}`,
        plugin: `download-${index}`,
        expertType: type,
        categoryId: "content",
        displayName,
      })),
    });
    let rejectDownload!: (reason: Error) => void;
    tauriMocks.downloadWorkBuddyPackage.mockReturnValueOnce(new Promise((_, reject) => {
      rejectDownload = reject;
    }));
    renderPresets({ initialExpertSection: section });

    const first = within((await screen.findByRole("heading", { name: "第一条目" })).closest("article")!);
    const second = within(screen.getByRole("heading", { name: "第二条目" }).closest("article")!);
    fireEvent.click(first.getByRole("button", { name: label }));

    const pending = first.getByRole("button", { name: "正在下载…" });
    expect(pending).toBeDisabled();
    expect(pending.querySelector(".spin")).not.toBeNull();
    const inactive = second.getByRole("button", { name: label });
    expect(inactive).toBeDisabled();
    expect(inactive.querySelector(".spin")).toBeNull();

    await act(async () => rejectDownload(new Error("测试下载失败")));
    expect(first.getByRole("button", { name: label })).toBeEnabled();
    expect(second.getByRole("button", { name: label })).toBeEnabled();
    const directory = screen.getByRole("region", { name: type === "agent" ? "WorkBuddy 专家目录" : "WorkBuddy 专家团目录" });
    expect(within(directory).getByRole("alert")).toHaveTextContent("测试下载失败");
  });

  it("分别将单个专家和专家团的制作草稿交给聊天入口", async () => {
    pluginRegistry.load();
    const onDraftExpert = vi.fn();
    const onCreateExpert = vi.fn();
    render(
      <PluginMarketplace
        mainView
        embedded
        source="my"
        initialFilter={{ kind: "expert" }}
        onSourceChange={vi.fn()}
        onClose={vi.fn()}
        onDraftExpert={onDraftExpert}
        onCreateExpert={onCreateExpert}
      />,
    );

    expect(screen.queryByRole("button", { name: "专家制作" })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: /我的专家/ }));
    fireEvent.click(await screen.findByRole("button", { name: "专家制作" }));
    expect(onDraftExpert).toHaveBeenNthCalledWith(1, expect.stringMatching(/^\/expert-manager 帮我创建一位专家。.*查询真实可调用技能.*不要发布安装。$/));
    expect(onCreateExpert).not.toHaveBeenCalled();
    expect(screen.queryByText("填写表单创建")).toBeNull();

    expect(screen.queryByRole("tablist", { name: "专家类型" })).toBeNull();
    expect(screen.getByRole("button", { name: "返回专家目录" })).toBeInTheDocument();
    const mineTabs = screen.getByRole("tablist", { name: "我的专家分类" });
    expect(within(mineTabs).getByRole("tab", { name: /^专家（/ })).toHaveAttribute("aria-selected", "true");
    fireEvent.click(within(mineTabs).getByRole("tab", { name: /^专家团（/ }));
    expect(screen.getByRole("tabpanel", { name: "专家团（0）" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "专家团制作" }));
    expect(onDraftExpert).toHaveBeenCalledTimes(2);
    expect(onDraftExpert).toHaveBeenNthCalledWith(2, expect.stringMatching(/^\/expert-manager 帮我创建一个专家团。.*成员分工和协作流程.*等我确认后再保存。$/));

    fireEvent.click(screen.getByRole("button", { name: "返回专家目录" }));
    expect(screen.getByRole("tablist", { name: "专家类型" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /^专家$/ })).toHaveAttribute("aria-selected", "true");
  });

  it("草稿只进入对应我的专家分类，确认发布后才变为可用专家", async () => {
    pluginRegistry.load();
    const manifest = {
      id: "marketplace-expert-draft-test",
      name: "草稿测试专家",
      description: "验证未发布专家不可用",
      version: "1.0.0",
      kind: "expert" as const,
      templatePrompt: "只用于生命周期测试。",
    };
    act(() => expertDraftRegistry.saveExpert(manifest));
    try {
      renderPresets({ source: "my" });
      fireEvent.click(screen.getByRole("tab", { name: /我的专家/ }));

      expect(screen.getByRole("region", { name: "待发布专家" })).toHaveTextContent("草稿测试专家");
      expect(pluginRegistry.listExperts().some(({ id }) => id === manifest.id)).toBe(false);
      fireEvent.click(screen.getByRole("button", { name: "发布并安装" }));
      const confirmation = screen.getByRole("alertdialog");
      expect(confirmation).toHaveTextContent("发布后");
      fireEvent.click(within(confirmation).getByRole("button", { name: "发布并安装" }));

      expect(pluginRegistry.listExperts().some(({ id }) => id === manifest.id)).toBe(true);
      expect(expertDraftRegistry.getExpert(manifest.id)).toBeNull();
    } finally {
      pluginRegistry.uninstall(manifest.id);
      expertDraftRegistry.removeExpert(manifest.id);
    }
  });

  it("我的专家只统计并展示实际安装的专家", async () => {
    pluginRegistry.load();
    const builtinAdvisorCount = pluginRegistry.list({ kind: "expert" }).filter((manifest) => pluginRegistry.isBuiltin(manifest.id)).length;
    const id = "test-installed-expert-entry";
    const manifest = {
      id,
      name: "已安装测试专家",
      description: "用于验证我的专家入口的测试专家",
      version: "1.0.0",
      kind: "expert" as const,
      systemPrompt: "负责验证我的专家入口。",
    };
    const installedBefore = builtinAdvisorCount + pluginRegistry
      .listInstalled()
      .filter(({ entry }) => entry.manifest.kind === "expert").length;

    act(() => {
      pluginRegistry.install(manifest, { type: "local", path: "test" });
    });

    renderPresets({ source: "my" });

    const expertTypeTabs = screen.getByRole("tablist", { name: "专家类型" });
    const mineTab = within(expertTypeTabs).getByRole("tab", { name: /我的专家/ });
    fireEvent.click(mineTab);
    expect(screen.queryByRole("tablist", { name: "专家类型" })).toBeNull();
    const mineTabs = screen.getByRole("tablist", { name: "我的专家分类" });
    const mineExpertTab = within(mineTabs).getByRole("tab", { name: /^专家（/ });
    expect(mineExpertTab).toHaveTextContent(String(installedBefore + 1));
    expect(within(mineTabs).getByRole("tab", { name: /^专家团（/ })).toHaveTextContent("0");
    expect(await screen.findByText("已安装测试专家")).toBeTruthy();

    act(() => {
      pluginRegistry.uninstall(id);
    });
  });

  it("从专家详情召唤时交给宿主创建绑定会话", async () => {
    pluginRegistry.load();
    const onSummonExpert = vi.fn();
    const manifest = pluginRegistry.getManifest("requirement-analysis-advisor");
    expect(manifest).toBeTruthy();
    act(() => {
      pluginRegistry.install(manifest!, { type: "local", path: "test" });
    });
    renderPresets({ onSummonExpert, source: "my", initialExpertSection: "mine" });

    fireEvent.click(await screen.findByRole("button", { name: "需求分析顾问 详情" }));
    fireEvent.click(await screen.findByRole("button", { name: "召唤专家" }));

    expect(onSummonExpert).toHaveBeenCalledWith(
      expect.objectContaining({ id: expect.any(String), kind: "expert" }),
    );
    act(() => pluginRegistry.uninstall("requirement-analysis-advisor"));
  });
});

/** 自建专家预设需支持卸载与删除；内置专家只提供安装状态操作。 */
describe("PluginMarketplace 自建预设的删除入口", () => {
  const createdIds: string[] = [];

  afterEach(() => {
    while (createdIds.length > 0) {
      const id = createdIds.pop();
      if (id) pluginRegistry.uninstall(id);
    }
  });

  const renderPresets = (props: Record<string, unknown> = {}) =>
    render(
      <PluginMarketplace
        mainView
        embedded
        source="my"
        initialFilter={{ kind: "expert" }}
        onSourceChange={vi.fn()}
        onClose={vi.fn()}
        {...props}
      />,
    );

  it("自建预设的详情抽屉给出「删除」；内置预设只有安装/卸载", async () => {
    pluginRegistry.load();
    const saved = saveAgentPreset({
      name: "抽屉删除用例",
      instruction: "本项目只输出结论，不写过程。",
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    createdIds.push(saved.manifest.id);

    const builtin = pluginRegistry
      .list({ kind: "expert" })
      .find((manifest) => pluginRegistry.isBuiltin(manifest.id));
    expect(builtin).toBeTruthy();

    renderPresets({ source: "my", initialExpertSection: "mine" });

    // 内置预设：抽屉里没有删除
    const trigger = await screen.findByRole("button", { name: `${builtin!.name} 详情` });
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = await screen.findByRole("dialog", { name: `${builtin!.name} 详情` });
    const closeButton = screen.getByLabelText("关闭详情");
    expect(document.activeElement).toBe(closeButton);
    const actions = dialog.querySelectorAll<HTMLButtonElement>("button:not(:disabled)");
    actions[actions.length - 1].focus();
    fireEvent.keyDown(actions[actions.length - 1], { key: "Tab" });
    expect(document.activeElement).toBe(closeButton);
    expect(screen.queryByText("删除")).toBeNull();
    fireEvent.click(closeButton);
    expect(document.activeElement).toBe(trigger);

    // 自建预设：有删除，且点了真的从注册表消失
    fireEvent.click(await screen.findByRole("button", { name: `${saved.manifest.name} 详情` }));
    const removeButton = await screen.findByText("删除");
    fireEvent.click(removeButton.closest("button")!);
    const confirmation = await screen.findByRole("alertdialog", { name: "删除自建专家？" });
    fireEvent.click(within(confirmation).getByRole("button", { name: "删除专家" }));

    await waitFor(() => {
      expect(pluginRegistry.isInstalled(saved.manifest.id)).toBe(false);
    });
  });

  it("自建专家详情同时提供卸载和删除，卸载保留档案并停用", async () => {
    pluginRegistry.load();
    const manifest = {
      id: "test-custom-expert-uninstall-delete",
      name: "卸载删除测试专家",
      description: "验证专家档案和启用状态分开管理",
      version: "1.0.0",
      kind: "expert" as const,
      templatePrompt: "生命周期测试专家。",
    };
    createdIds.push(manifest.id);
    pluginRegistry.install(manifest, { type: "local", path: "expert-created" });

    renderPresets();
    fireEvent.click(screen.getByRole("tab", { name: /我的专家/ }));
    fireEvent.click(await screen.findByRole("button", { name: `${manifest.name} 详情` }));

    let detail = await screen.findByRole("dialog", { name: `${manifest.name} 详情` });
    expect(within(detail).getByRole("button", { name: "卸载" })).toBeInTheDocument();
    fireEvent.click(within(detail).getByRole("button", { name: "卸载" }));

    expect(pluginRegistry.isInstalled(manifest.id)).toBe(false);
    expect(pluginRegistry.listExperts().some(({ id }) => id === manifest.id)).toBe(false);
    expect(expertDraftRegistry.getExpert(manifest.id)?.manifest.name).toBe(manifest.name);

    act(() => {
      expertDraftRegistry.removeExpert(manifest.id);
      pluginRegistry.install(manifest, { type: "local", path: "expert-created" });
    });
    fireEvent.click(await screen.findByRole("button", { name: `${manifest.name} 详情` }));
    detail = await screen.findByRole("dialog", { name: `${manifest.name} 详情` });
    expect(within(detail).getByRole("button", { name: "卸载" })).toBeInTheDocument();
    expect(within(detail).getByRole("button", { name: "删除" })).toBeInTheDocument();

    fireEvent.click(within(detail).getByRole("button", { name: "删除" }));
    const confirmation = await screen.findByRole("alertdialog", { name: "删除自建专家？" });
    fireEvent.click(within(confirmation).getByRole("button", { name: "删除专家" }));
    await waitFor(() => expect(pluginRegistry.isInstalled(manifest.id)).toBe(false));
  });

  it("已安装目录专家只配置技能；工具/MCP 由运行环境提供且目录定义不被覆盖", async () => {
    pluginRegistry.load();
    const expert = {
      id: "test-configurable-expert",
      name: "可配置能力专家",
      description: "验证已安装专家的能力配置",
      version: "1.0.0",
      kind: "expert" as const,
      templatePrompt: "目录专家原始定义。",
      defaultSkillIds: ["original-skill"],
      defaultToolIds: ["read_file"],
      defaultMcpConnectorIds: ["original-mcp"],
    };
    act(() => {
      pluginRegistry.install(
        {
          id: "test-live-refresh-skill",
          name: "能力配置测试技能",
          description: "用于验证已安装专家的能力配置",
          version: "1.0.0",
          kind: "skill",
          systemPrompt: "echo configure-expert-skill",
        },
        { type: "local", path: "test" },
      );
      pluginRegistry.install(expert, { type: "marketplace", repository: "test/expert" });
      pluginRegistry.install(
        {
          id: "test-configurable-mcp",
          name: "能力配置测试连接器",
          description: "用于验证当前技能配置",
          version: "1.0.0",
          kind: "connector",
        },
        { type: "local", path: "test" },
      );
    });

    renderPresets({ source: "my" });
    fireEvent.click(screen.getByRole("tab", { name: /我的专家/ }));
    fireEvent.click(await screen.findByRole("button", { name: `${expert.name} 详情` }));
    const detail = await screen.findByRole("dialog", { name: `${expert.name} 详情` });
    expect(within(detail).getByRole("button", { name: "配置技能" })).toBeInTheDocument();
    expect(within(detail).queryByRole("button", { name: "编辑专家" })).toBeNull();

    fireEvent.click(within(detail).getByRole("button", { name: "配置技能" }));
    const checkboxes = within(detail).getAllByRole("checkbox");
    const newSkillCheckbox = checkboxes.find((checkbox) =>
      checkbox.closest("label")?.textContent?.includes("能力配置测试技能"));
    expect(newSkillCheckbox).toBeTruthy();
    fireEvent.click(newSkillCheckbox!);
    expect(within(detail).queryByText("Write File")).toBeNull();
    expect(within(detail).queryByText("能力配置测试连接器")).toBeNull();
    fireEvent.click(within(detail).getByRole("button", { name: "保存技能配置" }));

    expect(pluginRegistry.getExpertCapabilities(expert.id)).toEqual({
      defaultSkillIds: ["original-skill", "test-live-refresh-skill"],
    });
    expect(pluginRegistry.getManifest(expert.id)?.defaultSkillIds).toEqual(["original-skill"]);
    expect(pluginRegistry.getManifest(expert.id)?.defaultToolIds).toEqual(["read_file"]);
    expect(pluginRegistry.getManifest(expert.id)?.defaultMcpConnectorIds).toEqual(["original-mcp"]);

    act(() => {
      pluginRegistry.uninstall(expert.id);
      pluginRegistry.uninstall("test-configurable-mcp");
      pluginRegistry.uninstall("test-live-refresh-skill");
    });
  });
});

describe("PluginMarketplace 批量卸载确认弹窗焦点", () => {
  it("锁定弹窗焦点，并在取消后返回卸载入口", async () => {
    pluginRegistry.load();
    const id = "test-marketplace-dialog-focus";
    pluginRegistry.install(
      {
        id,
        name: "弹窗焦点测试技能",
        description: "用于验证批量卸载确认弹窗的键盘焦点",
        version: "1.0.0",
        kind: "skill",
      },
      { type: "local", path: "user" },
    );

    const { unmount } = render(
      <PluginMarketplace
        mainView
        embedded
        source="local"
        onSourceChange={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "批量管理" }));
    const uninstallButton = await screen.findByTitle("卸载所有非内置技能");
    uninstallButton.focus();
    fireEvent.click(uninstallButton);

    const dialog = await screen.findByRole("alertdialog", { name: "确认批量卸载" });
    const cancelButton = dialog.querySelector<HTMLButtonElement>("[data-dialog-initial-focus]")!;
    const confirmButton = dialog.querySelector<HTMLButtonElement>(".omni-confirm-dialog__button--danger")!;
    expect(cancelButton).toHaveTextContent("取消");
    expect(document.activeElement).toBe(cancelButton);

    fireEvent.keyDown(confirmButton, { key: "Tab" });
    expect(document.activeElement).toBe(cancelButton);

    fireEvent.keyDown(cancelButton, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(document.activeElement).toBe(uninstallButton);

    unmount();
    pluginRegistry.uninstall(id);
  });
});
