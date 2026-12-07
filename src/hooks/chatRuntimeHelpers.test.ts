import { describe, expect, it, afterEach, beforeEach } from "vitest";
import {
  buildChatTools,
  buildExpertAgentHint,
  createStructuredOutputFilter,
  extractToolCallArgs,
  resolveAgentHostTurnsEnabled,
  resolveChatToolAssembly,
  resolveEnabledToolNames,
  stripStructuredOutputBlocks,
  resolveRunReply,
  backgroundSubAgentCardProjection,
} from "./chatRuntimeHelpers";
import { BUILTIN_TOOL_IDS, DEFAULT_MODEL_TOOL_IDS, getToolManifestById } from "../config/manifests/tools";
import type { Project } from "../chat/types";
import { BASIC_SETTINGS_STORAGE_KEY } from "../app/constants";
import { pluginRegistry } from "../plugins/registry";
import type { PluginManifest } from "../plugins/types";

describe("Agent Host runtime selection", () => {
  it("defaults to Agent Host when the override is absent", () => {
    expect(resolveAgentHostTurnsEnabled(undefined)).toBe(true);
    expect(resolveAgentHostTurnsEnabled("")).toBe(true);
    expect(resolveAgentHostTurnsEnabled("1")).toBe(true);
  });

  it("allows an explicit diagnostic opt-out", () => {
    expect(resolveAgentHostTurnsEnabled("0")).toBe(false);
  });
});

describe("extractToolCallArgs", () => {
  it("纯字符串原样返回", () => {
    expect(extractToolCallArgs('"关键词"')).toBe("关键词");
    expect(extractToolCallArgs("非 JSON 文本")).toBe("非 JSON 文本");
  });

  it("单字段直接返回该字段的值（query / path / sessionId 等单参数工具）", () => {
    expect(extractToolCallArgs(JSON.stringify({ query: "性能优化" }))).toBe("性能优化");
    expect(extractToolCallArgs(JSON.stringify({ path: "src/main.rs" }))).toBe("src/main.rs");
    expect(extractToolCallArgs(JSON.stringify({ sessionId: "chat-1" }))).toBe("chat-1");
  });

  it("单字段为 command（bash）时原样返回完整命令，绝不拼成 command=...", () => {
    const command = 'cd "/c/Users/PengY/Documents/Codex" && find . -type f | head -200';
    // 回归：曾兜底拼成 `command=cd "/c/..." && find ...`——shell 把 `command=cd` 读成
    // 变量赋值，转而把引号内的路径当命令执行 → 退出码 126「Is a directory」。
    expect(extractToolCallArgs(JSON.stringify({ command }))).toBe(command);
    expect(extractToolCallArgs(JSON.stringify({ command: "ls -la /tmp" }))).toBe("ls -la /tmp");
  });

  it("{manifest:{...}} 返回 manifest 的 JSON（install_expert）", () => {
    const manifest = { id: "dev-expert", kind: "expert", templatePrompt: "x" };
    const raw = JSON.stringify({ manifest });
    const out = extractToolCallArgs(raw);
    expect(JSON.parse(out)).toEqual(manifest);
  });

  it("多参数对象保留原始 JSON（web_fetch / git_* / install_skill）", () => {
    const raw = JSON.stringify({ url: "https://example.com", max_chars: 3000 });
    expect(extractToolCallArgs(raw)).toBe(raw);
    const raw2 = JSON.stringify({ operation: "log", limit: 20 });
    expect(extractToolCallArgs(raw2)).toBe(raw2);
    const raw3 = JSON.stringify({ id: "weekly-report", content: "# 正文", name: "周报" });
    expect(extractToolCallArgs(raw3)).toBe(raw3);
  });

  it("含对象/数组字段（spec/paths/manifest 内嵌）保留原始 JSON（export_*）", () => {
    const raw = JSON.stringify({
      path: "C:/out/report.docx",
      spec: { title: "报告", children: [{ type: "h1", text: "一" }] },
      overwrite: true,
    });
    expect(extractToolCallArgs(raw)).toBe(raw);
    const raw2 = JSON.stringify({ message: "fix", paths: ["a.rs", "b.rs"] });
    expect(extractToolCallArgs(raw2)).toBe(raw2);
  });

  it("未知单字符串字段也直接返回值（不再拼 key=value）", () => {
    // 回归：拼成 `foo=bar` 会让 shell/CLI 把 key 当变量赋值，吞掉真正的首个词。
    expect(extractToolCallArgs(JSON.stringify({ foo: "bar" }))).toBe("bar");
    expect(extractToolCallArgs(JSON.stringify({ url: "https://example.com" }))).toBe(
      "https://example.com",
    );
  });

  it("单字段值为非字符串时保留原始 JSON（交由 execute 侧解析）", () => {
    const raw = JSON.stringify({ limit: 20 });
    expect(extractToolCallArgs(raw)).toBe(raw);
  });

  it("空对象与空串返回空", () => {
    expect(extractToolCallArgs("{}")).toBe("");
    expect(extractToolCallArgs("")).toBe("");
  });
});

describe("createStructuredOutputFilter", () => {
  it("普通文本原样累积显示", () => {
    const filter = createStructuredOutputFilter();
    expect(filter.append("Hello ")).toBe("Hello ");
    expect(filter.append("world")).toBe("Hello world");
    expect(filter.getVisibleText()).toBe("Hello world");
  });

  it("检测到 <omni_memory> 起始后停止追加，保留标签前文本", () => {
    const filter = createStructuredOutputFilter();
    filter.append("已完成修改。");
    expect(filter.append("\n<omni_memory>[]</omni_memory>")).toBe("已完成修改。");
    expect(filter.getVisibleText()).toBe("已完成修改。");
  });

  it("标签跨 chunk 到达也能正确截断", () => {
    const filter = createStructuredOutputFilter();
    filter.append("正文");
    filter.append("<omni_");
    filter.append('summary>{"title":"x"}</omni_summary>');
    expect(filter.getVisibleText()).toBe("正文");
  });

  it("结构标签前缀被拆成多个 chunk 时不会提前闪到可见文本", () => {
    const filter = createStructuredOutputFilter();
    filter.append("回答正文<omni_");
    expect(filter.getVisibleText()).toBe("回答正文");
    filter.append("memory");
    expect(filter.getVisibleText()).toBe("回答正文");
    filter.append(">[]</omni_memory>");
    expect(filter.getVisibleText()).toBe("回答正文");
  });

  it("进入结构化块后追加的后续 chunk 不再污染可见文本", () => {
    const filter = createStructuredOutputFilter();
    filter.append("前文");
    filter.append(" <omni_memory>[]</omni_memory>");
    filter.append(" 不应出现 ");
    expect(filter.getVisibleText()).toBe("前文");
  });
});

describe("stripStructuredOutputBlocks", () => {
  it("从最终回答中剥离附加的隐藏结构块", () => {
    expect(stripStructuredOutputBlocks("日常问候，已简短回应。\n<omni_summary>{\"title\":\"问候\"}</omni_summary>"))
      .toBe("日常问候，已简短回应。");
  });

  it("遇到大小写变化、属性或未闭合结构标签时也隐藏后续内容", () => {
    expect(stripStructuredOutputBlocks("可见回答<OMNI_MEMORY mode=\"append\">内部数据"))
      .toBe("可见回答");
  });

  it("没有结构标签时保持原文", () => {
    expect(stripStructuredOutputBlocks("普通回答")).toBe("普通回答");
  });
});

describe("resolveRunReply", () => {
  it("uses durable tool steps as a valid run even without model prose", () => {
    const outcome = resolveRunReply({
      finalResult: {
        steps: [{ type: "tool_call" }, { type: "artifact" }],
        toolCallResults: [{ id: "call-1", result: "saved" }],
      },
      toolOutput: undefined,
    }, "");
    expect(outcome.hasStructuredOutput).toBe(true);
    expect(outcome.reply).toBe("");
  });

  it("still reports an empty response when there is no durable evidence", () => {
    const outcome = resolveRunReply({ finalResult: {} }, "");
    expect(outcome.hasStructuredOutput).toBe(false);
    expect(outcome.reply).toBe("");
  });

  it("does not treat retry metadata as model or tool output", () => {
    const outcome = resolveRunReply({
      finalResult: { steps: [{ type: "model_retry" }] },
    }, "");
    expect(outcome.hasStructuredOutput).toBe(false);
    expect(outcome.reply).toBe("");
  });

  it("prefers final content and falls back to tool output after stripping hidden blocks", () => {
    expect(resolveRunReply({ finalResult: { content: "回答<omni_memory>[]</omni_memory>" } }, "").reply)
      .toBe("回答");
    expect(resolveRunReply({ finalResult: {}, toolOutput: "工具结果" }, "").reply)
      .toBe("工具结果");
  });
});

describe("backgroundSubAgentCardProjection", () => {
  it("preserves expert display names when reconciling durable cards", () => {
    const card = backgroundSubAgentCardProjection({
      runId: "run-1",
      status: "completed",
      task: "检查回归风险",
      expertName: "写作专家",
    });
    expect(card.title).toBe("写作专家");
    expect(card.dispatchId).toBe("run-1");
  });

  it("keeps the generic title for non-expert runs", () => {
    const card = backgroundSubAgentCardProjection({
      runId: "run-2",
      status: "failed",
      task: "整理证据",
    });
    expect(card.title).toBe("Sub Agent");
    expect(card.status).toBe("interrupted");
  });
});

describe("模型默认工具集对齐 WorkDSH", () => {
  it("buildChatTools(null) 暴露完整默认集，而不是全部可执行工具", () => {
    const tools = buildChatTools(null);
    const ids = new Set(tools.map((t) => t.name));
    expect(ids.size).toBe(DEFAULT_MODEL_TOOL_IDS.length);
    for (const id of DEFAULT_MODEL_TOOL_IDS) expect(ids.has(id)).toBe(true);
    // 可执行工具全集仍保留这些斜杠能力，但不再默认塞给模型。
    expect(BUILTIN_TOOL_IDS).toContain("git_commit");
    expect(ids.has("git_commit")).toBe(false);
    expect(ids.has("read_persona")).toBe(false);
    expect(ids.has("update_persona")).toBe(false);
  });

  it("绑定项目时暴露默认集，并叠加项目额外启用的工具", () => {
    const project = { allowedToolIds: ["git_info"] } as unknown as Project;
    const ids = new Set(buildChatTools(project).map((t) => t.name));
    for (const id of DEFAULT_MODEL_TOOL_IDS) expect(ids.has(id)).toBe(true);
    expect(ids.has("git_info")).toBe(true);
  });

  it("resolveEnabledToolNames 在无项目会话也列出默认工具（英文标题）", () => {
    const { toolNames } = resolveEnabledToolNames(null);
    expect(toolNames).toContain("Search Sessions");
    expect(toolNames).toContain("Read File");
    expect(toolNames).toContain("Web Search");
    expect(toolNames).toContain("Export Word");
    expect(toolNames).not.toContain("Update Persona");
  });

  it("prompt 工具名与 function-calling schema 来自同一份装配结果", () => {
    const assembly = resolveChatToolAssembly(null);
    expect(assembly.tools).toHaveLength(DEFAULT_MODEL_TOOL_IDS.length);
    expect(assembly.toolNames).toHaveLength(assembly.tools.length);
    for (const tool of assembly.tools) {
      const manifest = getToolManifestById(tool.name);
      expect(toolNamesContains(assembly.toolNames, manifest?.title)).toBe(true);
      expect(assembly.toolDescriptions[manifest!.title]).toBe(tool.description);
    }
  });
});

function toolNamesContains(names: string[], candidate: string | undefined): boolean {
  return candidate !== undefined && names.includes(candidate);
}

/**
 * 回归：`update_persona` 曾是唯一没有 parameters 声明的内置工具 —— 模型拿到的是空 schema
 * （`buildChatTools` 回落到 `{type:"object",properties:{}}`），而它的执行器只认「字段 内容」纯文本，
 * 于是「模型自主写长期记忆」这条能力从未真正跑通过。这里锁住下发给模型的那一份 schema 与说明文案。
 */
describe("update_persona 下发给模型的 schema 与触发条件", () => {
  function updatePersonaTool() {
    const project = { allowedToolIds: ["update_persona"] } as unknown as Project;
    const tool = buildChatTools(project).find((t) => t.name === "update_persona");
    expect(tool).toBeDefined();
    return tool!;
  }

  it("声明 field / content 为必填，模型才有办法传参", () => {
    const params = updatePersonaTool().parameters as {
      properties?: Record<string, unknown>;
      required?: string[];
    };
    expect(Object.keys(params.properties ?? {}).sort()).toEqual(["content", "field"]);
    expect(params.required).toEqual(["field", "content"]);
  });

  it("说明里回答了「何时主动调用」与「覆盖而非追加」", () => {
    const description = updatePersonaTool().description ?? "";
    expect(description).toContain("PROACTIVELY");
    expect(description).toContain("REPLACES");
    // 追加前必须先读旧值，否则会把既有长期记忆冲掉
    expect(description).toContain("/read_persona");
    // 与项目级记忆（隐藏结构块）的分流判据
    expect(description).toContain("omni_memory");
  });
});

describe("buildExpertAgentHint（agent 工具的动态专家名册）", () => {
  // 专家自 2026-09-13 起不再内置（全部移除，只能用户自建），故此处自备 fixture。
  // 名册逻辑只关心「注册表里有已启用专家」，与来源（内置/自建）无关。
  const fixtures = [
    {
      id: "dev-expert",
      name: "编程专家",
      description: "代码类子任务首选。",
      version: "1.0.0",
      kind: "expert",
      templatePrompt: "你是资深软件工程师。",
    },
    {
      id: "writer-expert",
      name: "写作专家",
      description: "文稿类子任务首选。",
      version: "1.0.0",
      kind: "expert",
      templatePrompt: "你是专业文字编辑。",
    },
  ] as PluginManifest[];

  beforeEach(() => {
    for (const manifest of fixtures) {
      pluginRegistry.install(manifest, { type: "local", path: "test" });
    }
  });

  afterEach(() => {
    localStorage.removeItem(BASIC_SETTINGS_STORAGE_KEY);
    for (const manifest of fixtures) {
      pluginRegistry.uninstall(manifest.id);
    }
  });

  // 口径：专家是「本项目可指派的工作角色」，与技能/MCP 的「安装 + 开启即可用」刻意不同 ——
  // 默认只有项目绑定过的专家才进模型的可委派名册。
  it("没绑定专家时名册为空，并说明专家是项目级的", () => {
    expect(buildExpertAgentHint(null)).toContain("none available");
    expect(buildExpertAgentHint(null)).toContain("project-scoped");
    expect(buildExpertAgentHint(null)).not.toContain("AVAILABLE EXPERTS");

    const unbound = { boundExpertIds: [] } as unknown as Project;
    expect(buildExpertAgentHint(unbound)).not.toContain("AVAILABLE EXPERTS");
  });

  it("项目绑定专家时只暴露绑定集；绑定的专家不存在则回退到无专家提示", () => {
    const bound = { boundExpertIds: ["dev-expert"] } as unknown as Project;
    const hint = buildExpertAgentHint(bound);
    expect(hint).toContain("AVAILABLE EXPERTS");
    expect(hint).toContain("dev-expert");
    expect(hint).not.toContain("writer-expert");

    const boundMissing = { boundExpertIds: ["ghost-expert"] } as unknown as Project;
    expect(buildExpertAgentHint(boundMissing)).toContain("none available");
  });

  it("打开「允许模型指派任意专家」后，未绑定项目也能看到全部已启用专家", () => {
    localStorage.setItem(BASIC_SETTINGS_STORAGE_KEY, JSON.stringify({ allowAnyExpertDelegation: true }));
    const hint = buildExpertAgentHint(null);
    expect(hint).toContain("AVAILABLE EXPERTS");
    expect(hint).toContain("dev-expert");
    expect(hint).toContain("writer-expert");
  });

  it("已停用的专家不进名册（listExperts 按 enabled 过滤）", () => {
    const manifest = {
      id: "tmp-expert",
      name: "临时专家",
      description: "",
      version: "0.0.1",
      kind: "expert",
      templatePrompt: "你是临时专家。",
    } as PluginManifest;
    pluginRegistry.install(manifest, { type: "local", path: "tmp" });
    try {
      expect(pluginRegistry.listExperts().some((m) => m.id === "tmp-expert")).toBe(true);
      pluginRegistry.setEnabled("tmp-expert", false);
      expect(pluginRegistry.listExperts().some((m) => m.id === "tmp-expert")).toBe(false);
    } finally {
      pluginRegistry.uninstall("tmp-expert");
    }
  });

  it("agent 工具描述自动追加专家名册（未绑定项目时为兜底文案）", () => {
    const agentTool = buildChatTools(null).find((t) => t.name === "agent");
    expect(agentTool).toBeDefined();
    expect(agentTool!.description).toContain("none available");
    expect(agentTool!.description).toContain("answer simple questions yourself");
    expect(agentTool!.description).toContain("shared total budget of 5");
    expect(agentTool!.parameters?.properties).toHaveProperty("teamId");
    expect(agentTool!.parameters?.properties).toHaveProperty("memberIds");
  });
});
