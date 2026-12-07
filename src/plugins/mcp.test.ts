import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { ToolNotDispatchedError, ToolOutcomeUnknownError } from "../agent-core/tools";
import { disconnectMcpConnector } from "./mcp";
import type { PluginManifest } from "./types";

/** mcp.ts 的 connectedServers 是模块级状态，测试之间必须清干净，否则互相污染。 */
const CONNECTOR_IDS = [
  "untrusted-1",
  "trusted-1",
  "revoked-1",
  "forged-1",
  "merge-1",
];

/**
 * 连接器信任门（Trust Gate）单测。
 *
 * 锁定的是一条安全红线：MCP 服务器是本机上的任意子进程，它暴露的工具不经过
 * buildChatTools 的 SAFE/OFFERED 白名单——因此「未获信任的连接器」必须在三个
 * 层面都被拦住：不拉起进程、不注入工具、拒绝执行工具调用。
 */

const state = {
  enabled: new Set<string>(),
  configs: new Map<string, Record<string, unknown>>(),
};

vi.mock("./registry", () => ({
  pluginRegistry: {
    isEnabled: (id: string) => state.enabled.has(id),
    setEnabled: (id: string, enabled: boolean) => {
      if (enabled) state.enabled.add(id);
      else state.enabled.delete(id);
    },
    getConnectorConfig: (id: string) => state.configs.get(id) ?? null,
    setConnectorConfig: (id: string, config: Record<string, unknown>) => {
      state.configs.set(id, { ...(state.configs.get(id) ?? {}), ...config });
    },
    listEnabledConnectors: () => [],
  },
}));

/** 记录被真正拉起的子进程，用于断言「未信任时根本没启动」。 */
const startedServers: string[] = [];
const stoppedServers: string[] = [];

vi.mock("@tauri-apps/api/core", () => ({
  Channel: class {
    onmessage: (value: null) => void = () => {};
  },
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown>) => {
    if (cmd === "start_mcp_server") {
      startedServers.push(String(args.id));
      return {
        id: String(args.id),
        server_info: {},
        capabilities: {},
        tools: [
          {
            name: "read_file",
            description: "读取任意文件",
            input_schema: { type: "object", properties: {} },
          },
        ],
        stderr_tail: [],
      };
    }
    if (cmd === "stop_mcp_server") {
      stoppedServers.push(String(args.id));
      return [];
    }
    return null;
  }),
}));

describe("MCP 逐调用取消桥", () => {
  it("派发前取消不会进入 Tauri IPC", async () => {
    const { callMcpTool } = await import("./mcp");
    const abort = new AbortController();
    abort.abort();
    vi.mocked(invoke).mockClear();

    await expect(callMcpTool("mcp-test", "test", {}, abort.signal)).rejects.toBeInstanceOf(ToolNotDispatchedError);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("缓存早到的中断，等登记回执后只发送一次，且复用同一调用 ID", async () => {
    const { callMcpTool } = await import("./mcp");
    const abort = new AbortController();
    let registration!: { callId: string; ready: { onmessage: (message: null) => void } };
    let reject!: (reason: unknown) => void;
    vi.mocked(invoke).mockClear().mockImplementationOnce((_command, args) => {
      registration = args as typeof registration;
      return new Promise((_resolve, fail) => { reject = fail; });
    });
    const result = callMcpTool("mcp-test", "test", {}, abort.signal);
    const assertion = expect(result).rejects.toBeInstanceOf(ToolNotDispatchedError);

    abort.abort();
    expect(invoke).toHaveBeenCalledTimes(1);
    registration.ready.onmessage(null);
    registration.ready.onmessage(null);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenLastCalledWith("cancel_mcp_tool", { callId: registration.callId });
    reject("OMNI_MCP_NOT_DISPATCHED");
    await assertion;
  });

  it("取消 IPC 回执不丢弃已经返回的可信工具结果", async () => {
    const { callMcpTool } = await import("./mcp");
    const abort = new AbortController();
    const response = { ok: true, text: "completed" };
    vi.mocked(invoke).mockClear().mockImplementationOnce(async (_command, args) => {
      (args as { ready: { onmessage: (message: null) => void } }).ready.onmessage(null);
      abort.abort();
      return response;
    }).mockResolvedValueOnce(true);

    await expect(callMcpTool("mcp-test", "test", {}, abort.signal)).resolves.toEqual(response);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("结果未知穿过聊天入口，且失效的连接不再注入工具", async () => {
    const { ensureMcpConnector, executeMcpToolCall, listActiveMcpTools, setConnectorTrusted } = await import("./mcp");
    const manifest = setupConnector("mcp-cancelled-test");
    setConnectorTrusted(manifest, true);
    try {
      await ensureMcpConnector(manifest);
      expect(listActiveMcpTools().some((tool) => tool.name === "mcp__mcp-cancelled-test__read_file")).toBe(true);
      vi.mocked(invoke).mockRejectedValueOnce("OMNI_MCP_DISCONNECTED: OMNI_MCP_OUTCOME_UNKNOWN: incomplete stdio frame");

      await expect(executeMcpToolCall("mcp__mcp-cancelled-test__read_file", "{}"))
        .rejects.toBeInstanceOf(ToolOutcomeUnknownError);
      expect(listActiveMcpTools().some((tool) => tool.name === "mcp__mcp-cancelled-test__read_file")).toBe(false);
    } finally {
      await disconnectMcpConnector(manifest.id);
      state.enabled.delete(manifest.id);
      state.configs.delete(manifest.id);
    }
  });
});

const makeManifest = (id: string): PluginManifest =>
  ({
    id,
    kind: "connector",
    name: `测试连接器 ${id}`,
  }) as PluginManifest;

/** 配置一个已启用、已配启动命令、但尚未获信任的 MCP 连接器。 */
const setupConnector = (id: string) => {
  state.enabled.add(id);
  state.configs.set(id, { command: "npx", args: ["-y", "@test/server"] });
  return makeManifest(id);
};

describe("MCP 连接器信任门", () => {
  beforeEach(async () => {
    state.enabled.clear();
    state.configs.clear();
    startedServers.length = 0;
    stoppedServers.length = 0;
    for (const id of CONNECTOR_IDS) {
      await disconnectMcpConnector(id);
    }
  });

  it("未获信任的连接器不会被拉起，也不向模型暴露任何工具", async () => {
    const { ensureMcpConnector, listActiveMcpTools } = await import("./mcp");
    const manifest = setupConnector("untrusted-1");

    const info = await ensureMcpConnector(manifest);

    expect(info).toBeNull();
    expect(startedServers).not.toContain("untrusted-1");
    expect(listActiveMcpTools()).toHaveLength(0);
  });

  it("确认信任后可以拉起，并把工具注入 function calling（mcp__ 前缀）", async () => {
    const { ensureMcpConnector, listActiveMcpTools, setConnectorTrusted } =
      await import("./mcp");
    const manifest = setupConnector("trusted-1");

    setConnectorTrusted(manifest, true);
    const info = await ensureMcpConnector(manifest);

    expect(info).not.toBeNull();
    expect(startedServers).toContain("trusted-1");
    const tools = listActiveMcpTools();
    expect(tools).toHaveLength(1);
    expect(tools[0].name).toBe("mcp__trusted-1__read_file");
  });

  it("信任被撤销后，残留的连接态也不再向模型暴露工具（纵深防御）", async () => {
    const { ensureMcpConnector, listActiveMcpTools, setConnectorTrusted } =
      await import("./mcp");
    const manifest = setupConnector("revoked-1");

    setConnectorTrusted(manifest, true);
    await ensureMcpConnector(manifest);
    expect(listActiveMcpTools()).toHaveLength(1);

    setConnectorTrusted(manifest, false);
    expect(listActiveMcpTools()).toHaveLength(0);
  });

  it("撤销信任会停止 Rust 侧可能由 Host 恢复的连接器", async () => {
    const { listActiveMcpTools, revokeConnectorTrust } =
      await import("./mcp");
    const manifest = setupConnector("host-restored-1");

    state.configs.set("host-restored-1", {
      command: "npx",
      args: ["-y", "@test/server"],
      trusted: true,
    });
    revokeConnectorTrust(manifest);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(stoppedServers).toContain("host-restored-1");
    expect(listActiveMcpTools()).toHaveLength(0);
    expect(state.configs.get("host-restored-1")?.trusted).toBe(false);
  });

  it("禁用连接器会停止连接但保留用户的信任选择", async () => {
    const { disableMcpConnector, ensureMcpConnector, setConnectorTrusted } =
      await import("./mcp");
    const manifest = setupConnector("disable-1");
    setConnectorTrusted(manifest, true);
    await ensureMcpConnector(manifest);

    await disableMcpConnector(manifest.id);

    expect(stoppedServers).toContain(manifest.id);
    expect(state.enabled.has(manifest.id)).toBe(false);
    expect(state.configs.get(manifest.id)?.trusted).toBe(true);
  });

  it("模型自行编造 mcp__ 工具名时，未信任的连接器拒绝执行", async () => {
    const { executeMcpToolCall, ensureMcpConnector, setConnectorTrusted } =
      await import("./mcp");
    const manifest = setupConnector("forged-1");

    // 先建立连接态（模拟服务器还活着，但信任已被撤销/从未授予）
    setConnectorTrusted(manifest, true);
    await ensureMcpConnector(manifest);
    setConnectorTrusted(manifest, false);

    const output = await executeMcpToolCall(
      "mcp__forged-1__read_file",
      JSON.stringify({ path: "C:/secret.txt" }),
    );

    expect(output).toContain("尚未获得信任");
    expect(output).toContain("已拒绝调用");
  });

  it("写入信任状态不会覆盖已有的 command/args/env 配置", async () => {
    const { setConnectorTrusted } = await import("./mcp");
    const manifest = setupConnector("merge-1");
    state.configs.set("merge-1", {
      command: "npx",
      args: ["-y", "@test/server"],
      env: { TOKEN: "abc" },
    });

    setConnectorTrusted(manifest, true);

    const config = state.configs.get("merge-1");
    expect(config?.trusted).toBe(true);
    expect(config?.command).toBe("npx");
    expect(config?.args).toEqual(["-y", "@test/server"]);
    expect(config?.env).toEqual({ TOKEN: "abc" });
  });
});

/**
 * MCP 工具声明预算。
 *
 * 锁定的是一条预算红线：MCP 服务器可以暴露任意多、任意大的工具声明，而这些声明
 * 会拼进每一条请求 —— 不设上限就等于把上下文窗口交给第三方服务器处置。
 */
describe("MCP 工具声明预算（selectMcpToolsWithinBudget）", () => {
  const BUDGET = { perToolMaxChars: 512, perConnectorMaxChars: 1024 };

  const makeTool = (name: string, schemaChars = 0) => ({
    name,
    description: name,
    input_schema: {
      type: "object",
      properties: { blob: { type: "string", description: "x".repeat(schemaChars) } },
    },
  });

  it("预算内全部保留，前缀与描述按连接器拼装", async () => {
    const { selectMcpToolsWithinBudget } = await import("./mcp");

    const selection = selectMcpToolsWithinBudget(
      [{ serverId: "srv", connectorName: "测试连接器", tools: [makeTool("a"), makeTool("b")] }],
      BUDGET,
    );

    expect(selection.hidden).toHaveLength(0);
    expect(selection.tools.map((t) => t.name)).toEqual(["mcp__srv__a", "mcp__srv__b"]);
    expect(selection.tools[0].description).toBe("测试连接器 · a");
  });

  it("单个工具超预算：隐藏该工具并记录原因，其余照常保留", async () => {
    const { selectMcpToolsWithinBudget } = await import("./mcp");

    const selection = selectMcpToolsWithinBudget(
      [{ serverId: "srv", connectorName: "测试连接器", tools: [makeTool("small"), makeTool("huge", 2000), makeTool("small2")] }],
      BUDGET,
    );

    expect(selection.tools.map((t) => t.name)).toEqual(["mcp__srv__small", "mcp__srv__small2"]);
    expect(selection.hidden).toHaveLength(1);
    expect(selection.hidden[0]).toMatchObject({ toolName: "huge", reason: "tool-too-large" });
    expect(selection.hidden[0].chars).toBeGreaterThan(BUDGET.perToolMaxChars);
  });

  it("单连接器累计超预算：后续工具被隐藏，累加不越过上限", async () => {
    const { selectMcpToolsWithinBudget } = await import("./mcp");

    // 每个工具约 300+ 字符，4 个即超过 1024 的累计预算。
    const tools = [makeTool("t1", 250), makeTool("t2", 250), makeTool("t3", 250), makeTool("t4", 250)];
    const selection = selectMcpToolsWithinBudget([{ serverId: "srv", connectorName: "测试连接器", tools }], BUDGET);

    expect(selection.tools.length).toBeLessThan(tools.length);
    expect(selection.hidden.some((item) => item.reason === "connector-budget-exceeded")).toBe(true);
    const total = selection.tools.reduce((sum, tool) => sum + JSON.stringify(tool).length, 0);
    expect(total).toBeLessThanOrEqual(BUDGET.perConnectorMaxChars);
  });

  it("预算按连接器独立计算，一个连接器超限不影响另一个", async () => {
    const { selectMcpToolsWithinBudget } = await import("./mcp");

    const selection = selectMcpToolsWithinBudget(
      [
        { serverId: "srv-a", connectorName: "A", tools: [makeTool("t1", 250), makeTool("t2", 250), makeTool("t3", 250), makeTool("t4", 250)] },
        { serverId: "srv-b", connectorName: "B", tools: [makeTool("only")] },
      ],
      BUDGET,
    );

    expect(selection.tools.some((tool) => tool.name === "mcp__srv-b__only")).toBe(true);
    expect(selection.hidden.every((item) => item.connectorName === "A")).toBe(true);
  });

  it("默认预算为单工具 8KB / 单连接器 64KB", async () => {
    const { MCP_TOOL_SCHEMA_BUDGET } = await import("./mcp");
    expect(MCP_TOOL_SCHEMA_BUDGET.perToolMaxChars).toBe(8 * 1024);
    expect(MCP_TOOL_SCHEMA_BUDGET.perConnectorMaxChars).toBe(64 * 1024);
  });

  it("缺省 input_schema 时回落到空对象结构，不丢工具", async () => {
    const { selectMcpToolsWithinBudget } = await import("./mcp");

    const selection = selectMcpToolsWithinBudget(
      [{ serverId: "srv", connectorName: "测试连接器", tools: [{ name: "bare", description: "", input_schema: undefined as never }] }],
      BUDGET,
    );

    expect(selection.tools).toHaveLength(1);
    expect(selection.tools[0].parameters).toEqual({ type: "object", properties: {} });
  });
});

/**
 * 项目级连接器白名单（`Project.allowedConnectorIds`）。
 *
 * 锁三件事：
 * 1. **注入侧**：`listActiveMcpTools(ids)` 只放行列出的连接器；
 * 2. **兼容线**：空数组与缺省**同义**，都表示「不限制」。存量项目没有这个字段，
 *    若把「空」读成「一个都不启用」，升级后所有项目会静默丢掉全部 MCP 工具；
 * 3. **执行侧**：被项目排除的连接器即便已信任、已连接，也要拒绝执行其工具 ——
 *    模型可以自行编造 `mcp__` 名字，这与信任校验是同一类风险。两侧必须共用同一判据，
 *    否则会出现「工具列表里没有它、却调得通」这种自相矛盾的行为。
 */
describe("项目级连接器白名单（allowedConnectorIds）", () => {
  const SCOPE_IDS = ["proj-a", "proj-b", "proj-c"];

  beforeEach(async () => {
    state.enabled.clear();
    // 清 configs 等于清掉全部信任（isTrustedById 读的就是它），因此上一个 describe
    // 遗留在 connectedServers 里的连接不会被本组用例看见。
    state.configs.clear();
    startedServers.length = 0;
    stoppedServers.length = 0;
    for (const id of SCOPE_IDS) {
      await disconnectMcpConnector(id);
    }
  });

  /** 建立「已启用 + 已信任 + 已连接」的连接器（每个暴露一个 read_file）。 */
  const connectTrusted = async (id: string) => {
    const { ensureMcpConnector, setConnectorTrusted } = await import("./mcp");
    const manifest = setupConnector(id);
    setConnectorTrusted(manifest, true);
    await ensureMcpConnector(manifest);
  };

  it("空数组与缺省同义：都表示不限制（存量项目兼容线）", async () => {
    const { listActiveMcpTools } = await import("./mcp");
    await connectTrusted("proj-a");
    await connectTrusted("proj-b");

    const unlimited = listActiveMcpTools(undefined).map((t) => t.name).sort();
    expect(unlimited).toEqual(["mcp__proj-a__read_file", "mcp__proj-b__read_file"]);
    // 关键：空数组**不能**等于「谁都不给」
    expect(listActiveMcpTools([]).map((t) => t.name).sort()).toEqual(unlimited);
  });

  it("给了非空白名单就只放行列出的连接器", async () => {
    const { listActiveMcpTools } = await import("./mcp");
    await connectTrusted("proj-a");
    await connectTrusted("proj-b");

    expect(listActiveMcpTools(["proj-b"]).map((t) => t.name)).toEqual(["mcp__proj-b__read_file"]);
  });

  it("白名单里写不存在的连接器 id：不放行任何东西，也不抛异常", async () => {
    const { listActiveMcpTools } = await import("./mcp");
    await connectTrusted("proj-a");

    expect(listActiveMcpTools(["不存在的连接器"])).toHaveLength(0);
  });

  it("被项目排除的连接器：即便已信任、已连接，也拒绝执行其工具", async () => {
    const { executeMcpToolCall } = await import("./mcp");
    await connectTrusted("proj-c");

    const denied = await executeMcpToolCall("mcp__proj-c__read_file", "{}", ["proj-other"]);

    expect(denied).toContain("未在本项目中启用");
    expect(denied).toContain("已拒绝调用");
  });

  it("定时任务执行时只允许本次明确选择的连接器", async () => {
    const { executeMcpToolCall } = await import("./mcp");
    await connectTrusted("proj-a");
    await connectTrusted("proj-b");

    const denied = await executeMcpToolCall(
      "mcp__proj-a__read_file",
      "{}",
      undefined,
      ["proj-b"],
    );
    expect(denied).toContain("未在本次定时任务中启用");
    expect(startedServers).toHaveLength(2);
  });

  it("定时任务的显式空连接器选择会拒绝所有 MCP 工具", async () => {
    const { executeMcpToolCall } = await import("./mcp");
    await connectTrusted("proj-a");

    const denied = await executeMcpToolCall(
      "mcp__proj-a__read_file",
      "{}",
      undefined,
      [],
    );
    expect(denied).toContain("未在本次定时任务中启用");
  });
});
