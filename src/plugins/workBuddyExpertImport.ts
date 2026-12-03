import { TOOL_MANIFESTS } from "../config/manifests/tools";
import { pluginRegistry } from "./registry";
import { canonicalizeExpertManifest } from "./expertProfiles";
import { validateTeam, type ExpertTeam } from "./expertTeams";
import type { ExpertProfile, PluginManifest } from "./types";

export type WorkBuddyPackageFile = {
  path: string;
  size: number;
  text?: string | null;
};

export type WorkBuddyPackage = {
  packageId: string;
  packagePath: string;
  sha256: string;
  compressedSize: number;
  expandedSize: number;
  files: WorkBuddyPackageFile[];
};

export type WorkBuddyDependency = {
  kind: "skill" | "tool" | "mcp" | "service";
  name: string;
  state: "mapped" | "needs-review" | "missing";
  omniId?: string;
  detail: string;
  selected: boolean;
  candidates?: Array<{ id: string; name: string }>;
};

export type WorkBuddyImportPreview = {
  source: "agent" | "team";
  package: WorkBuddyPackage;
  experts: PluginManifest[];
  team?: ExpertTeam;
  dependencies: WorkBuddyDependency[];
  warnings: string[];
  license: string;
  avatar?: string;
  catalogEntryId?: string;
  catalogPlugin?: string;
  sourceIntegrity?: "unverified-source" | "catalog-sha256-verified";
  sourcePackageSha256?: string;
};

type WorkBuddyPlugin = {
  name?: string;
  version?: string;
  description?: string;
  author?: string | { name?: string };
  expertType?: string;
  agentName?: string;
  displayName?: { zh?: string; en?: string } | string;
  profession?: { zh?: string; en?: string } | string;
  displayDescription?: { zh?: string; en?: string } | string;
  avatar?: string;
  categoryId?: string;
  tags?: Array<{ zh?: string; en?: string } | string>;
  quickPrompts?: Array<{ zh?: string; en?: string } | string>;
  agents?: string[];
  skills?: string[];
  tools?: string[];
  mcpServers?: Record<string, unknown> | string[];
  externalServices?: string[];
  license?: string;
  members?: Array<{ id?: string; role?: string; name?: { zh?: string; en?: string } | string; profession?: { zh?: string; en?: string } | string }>;
  teamInfo?: { leadAgent?: string; memberAgents?: string[] };
};

type AgentDocument = {
  name?: string;
  description?: string;
  displayName?: { zh?: string; en?: string } | string;
  profession?: { zh?: string; en?: string } | string;
  maxTurns?: number;
  body: string;
};

type WorkBuddyMember = {
  id?: string;
  role?: string;
  name?: { zh?: string; en?: string } | string;
  profession?: { zh?: string; en?: string } | string;
};

const slug = (value: string) => value.toLowerCase().normalize("NFKC")
  .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-").replace(/^-+|-+$/g, "") || "expert";
const importedExpertId = (pluginName: string, agentId: string) =>
  `workbuddy-${slug(pluginName)}-${slug(agentId)}`;

function localized(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (!value || typeof value !== "object") return "";
  const record = value as Record<string, unknown>;
  return (typeof record.zh === "string" && record.zh.trim())
    || (typeof record.en === "string" && record.en.trim())
    || "";
}

function parseJson<T>(text: string | undefined, label: string): T {
  if (!text) throw new Error(`专家包缺少 ${label}`);
  try { return JSON.parse(text) as T; }
  catch { throw new Error(`${label} 不是有效 JSON`); }
}

function findFile(files: WorkBuddyPackageFile[], path: string): WorkBuddyPackageFile | undefined {
  const normalized = path.replace(/^\.\//, "").replace(/^\//, "");
  return files.find((file) => file.path.replace(/\\/g, "/") === normalized);
}

function parseAgentDocument(text: string): AgentDocument {
  const normalized = text.replace(/^\uFEFF/, "");
  const match = normalized.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/);
  const frontmatter: Record<string, string> = {};
  if (match) {
    for (const line of match[1].split(/\r?\n/)) {
      const field = line.match(/^([A-Za-z][\w-]*):\s*(.*)$/);
      if (field) frontmatter[field[1]] = field[2].replace(/^['"]|['"]$/g, "").trim();
    }
  }
  return {
    name: frontmatter.name,
    description: frontmatter.description,
    displayName: frontmatter.displayName,
    profession: frontmatter.profession,
    body: (match ? normalized.slice(match[0].length) : normalized).trim(),
  };
}

function skillDependencies(plugin: WorkBuddyPlugin): WorkBuddyDependency[] {
  return (plugin.skills ?? []).map((path) => {
    const parts = path.split(/[\\/]/).filter(Boolean);
    const id = slug(parts[parts.length - 1] ?? path);
    const options = pluginRegistry.listEnabledSkills().map((skill) => ({ id: skill.id, name: skill.name }));
    const existing = options.find((skill) => skill.id === id);
    return existing && pluginRegistry.isEnabled(id)
      ? { kind: "skill", name: path, state: "needs-review", omniId: id, selected: false, candidates: options, detail: `存在同 ID 的 Omni 技能「${existing.name}」；需确认两边技能内容等价后才能绑定` }
      : { kind: "skill", name: path, state: "missing", selected: false, candidates: options, detail: "WorkBuddy 技能包不会自动安装；可从已启用 Omni 技能中选择经确认的等价项" };
  });
}

function toolDependencies(plugin: WorkBuddyPlugin, files: WorkBuddyPackageFile[]): WorkBuddyDependency[] {
  const declared = new Set(plugin.tools ?? []);
  for (const skillDirectory of plugin.skills ?? []) {
    const normalizedDirectory = skillDirectory.replace(/^\.\//, "").replace(/\/$/, "");
    const skillFile = findFile(files, `${normalizedDirectory}/SKILL.md`);
    if (!skillFile?.text) continue;
    const frontmatter = skillFile.text.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
    if (!frontmatter) continue;
    for (const line of frontmatter[1].split(/\r?\n/)) {
      const match = line.match(/^(?:allowed-tools|tools):\s*(.*)$/i);
      if (!match) continue;
      const value = match[1].replace(/^\[|\]$/g, "");
      value.split(/[,\s]+/).map((entry) => entry.trim()).filter(Boolean).forEach((entry) => declared.add(entry));
    }
  }
  for (const fileName of ["settings.json", ".codebuddy-plugin/tools.json"]) {
    const file = findFile(files, fileName);
    if (!file?.text) continue;
    try {
      const data = JSON.parse(file.text) as { tools?: unknown };
      if (Array.isArray(data.tools)) data.tools.forEach((tool) => { if (typeof tool === "string") declared.add(tool); });
    } catch { /* malformed optional metadata is surfaced through package warnings */ }
  }
  return [...declared].map((name) => {
    const match = TOOL_MANIFESTS.find((tool) => tool.id === name || tool.title.toLowerCase() === name.toLowerCase());
    return match
      ? { kind: "tool", name, state: "needs-review", selected: false, detail: `对应 Omni 工具「${match.title}」由运行环境提供，不单独绑定到专家` }
      : { kind: "tool", name, state: "missing", selected: false, detail: "WorkBuddy 专属工具不会迁移；专家只能使用当前会话实际提供的 Omni 工具" };
  });
}

function mcpDependencies(plugin: WorkBuddyPlugin, files: WorkBuddyPackageFile[]): WorkBuddyDependency[] {
  const names = new Set(Array.isArray(plugin.mcpServers) ? plugin.mcpServers : Object.keys(plugin.mcpServers ?? {}));
  for (const path of ["settings.json", ".codebuddy-plugin/mcp.json"]) {
    const file = findFile(files, path);
    if (!file?.text) continue;
    try {
      const config = JSON.parse(file.text) as { mcpServers?: unknown; mcp?: unknown };
      for (const value of [config.mcpServers, config.mcp]) {
        if (Array.isArray(value)) value.forEach((name) => { if (typeof name === "string") names.add(name); });
        else if (value && typeof value === "object") Object.keys(value).forEach((name) => names.add(name));
      }
    } catch { /* malformed optional metadata is surfaced through the regular dependency review */ }
  }
  const connectors = pluginRegistry.listEnabledConnectors().filter((connector) => !connector.provider);
  return [...names].map((name) => {
    const existing = connectors.find((connector) => connector.id === name);
    return existing
      ? { kind: "mcp", name, state: "needs-review", selected: false, detail: `检测到 Omni MCP 连接器「${existing.name}」；不会绑定到专家，是否可用仍由当前项目范围决定` }
      : { kind: "mcp", name, state: "missing", selected: false, detail: "该声明不会导入或绑定；专家只继承当前会话中已信任且项目允许的 MCP 工具" };
  });
}

function externalServiceDependencies(plugin: WorkBuddyPlugin, files: WorkBuddyPackageFile[]): WorkBuddyDependency[] {
  const services = new Set(plugin.externalServices ?? []);
  for (const file of files) {
    if (!/\/SKILL\.md$/i.test(file.path) || !file.text) continue;
    const frontmatter = file.text.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
    if (!frontmatter) continue;
    const content = frontmatter[1];
    const bins = content.match(/(?:^|\n)\s*bins:\s*\r?\n((?:\s+-\s*[^\r\n]+\s*\r?\n?)*)/);
    for (const match of bins?.[1]?.matchAll(/^\s*-\s*([^\s#]+)/gm) ?? []) services.add(`binary:${match[1]}`);
    for (const match of content.matchAll(/network:([^\s\r\n]+)/g)) services.add(`network:${match[1]}`);
  }
  return [...services].map((name) => ({
    kind: "service", name, state: "missing", selected: false,
    detail: "专家包声明了外部二进制或网络服务；需要用户另行安装、配置并审查权限，导入不会自动执行或连接。",
  }));
}

function profileFor(name: string, profession: string, description: string, body: string, prompts: string[]): ExpertProfile {
  const examples = prompts.map((prompt, index) => ({ id: `workbuddy-example-${index + 1}`, title: `WorkBuddy 示例 ${index + 1}`, prompt }))
    .filter((item) => item.prompt.length > 0).slice(0, 5);
  while (examples.length < 2) examples.push({
    id: `workbuddy-example-${examples.length + 1}`,
    title: examples.length === 0 ? "明确目标" : "核对交付",
    prompt: examples.length === 0 ? `请作为${name}，根据我的目标制定解决方案。` : "请核对结论的依据、边界和仍需确认的事项。",
  });
  const capabilityDescription = description && description !== profession ? description : null;
  return {
    role: [profession, capabilityDescription].filter(Boolean).join("\n\n") || `围绕「${name}」的专业领域协助用户。`,
    methodology: `${body || "先明确用户目标、现有事实与约束，再组织分析并给出可执行结论。"}\n\nOmni 兼容边界：WorkBuddy 的 dispatch/spawn、工具命令和脚本指引不是 Omni 运行时接口。仅按 Omni 已安装专家团工作流和实际暴露的工具执行，不得声称运行了不可用的 WorkBuddy 能力。`,
    boundaries: "WorkBuddy 声明的外部服务、工具和脚本不会随角色提示词自动变成 Omni 能力。只使用 Omni 实际提供且用户已授权的工具；缺少能力时明确说明，不伪称执行。",
    deliverables: "按用户目标提供结构化、可核验的结论；区分已知事实、推断和待确认事项。",
    examples,
  };
}

function buildExpert(
  plugin: WorkBuddyPlugin,
  agentId: string,
  agentPath: string,
  files: WorkBuddyPackageFile[],
  member?: WorkBuddyMember,
): PluginManifest {
  const docFile = findFile(files, agentPath);
  if (!docFile?.text) throw new Error(`专家包缺少角色提示词：${agentPath}`);
  const agent = parseAgentDocument(docFile.text);
  const name = localized(agent.displayName) || localized(member?.name) || localized(plugin.displayName) || agent.name || agentId;
  const profession = localized(agent.profession) || localized(member?.profession) || localized(plugin.profession);
  const description = localized(member?.profession)
    || localized(plugin.displayDescription)
    || agent.description
    || plugin.description
    || profession
    || "";
  const tags = (plugin.tags ?? []).map(localized).filter(Boolean).slice(0, 8);
  const promptExamples = (plugin.quickPrompts ?? []).map(localized).filter(Boolean);
  const manifest: PluginManifest = {
    id: importedExpertId(plugin.name || agentId, agentId),
    name,
    description,
    version: plugin.version || "1.0.0",
    author: typeof plugin.author === "string" ? plugin.author : plugin.author?.name || "WorkBuddy 导入",
    kind: "expert",
    category: plugin.categoryId || "WorkBuddy 导入",
    icon: "UserCog",
    tags,
    templatePrompt: "",
    expertProfile: profileFor(name, profession, description, agent.body, promptExamples),
    defaultSkillIds: [],
  };
  return canonicalizeExpertManifest(manifest);
}

export function analyzeWorkBuddyExpertPackage(pkg: WorkBuddyPackage): WorkBuddyImportPreview {
  const pluginFile = findFile(pkg.files, ".codebuddy-plugin/plugin.json");
  const plugin = parseJson<WorkBuddyPlugin>(pluginFile?.text ?? undefined, ".codebuddy-plugin/plugin.json");
  const agentPaths = (plugin.agents ?? []).map((path) => path.replace(/^\.\//, ""));
  const isTeam = plugin.expertType === "team" || Boolean(plugin.teamInfo?.memberAgents?.length);
  if (!agentPaths.length) throw new Error("WorkBuddy 插件没有声明 agents 角色文件");
  if (new Set(agentPaths.map((path) => path.toLowerCase())).size !== agentPaths.length) {
    throw new Error("WorkBuddy 插件重复声明了同一个角色文件");
  }
  const experts = agentPaths.map((path) => {
    const parts = path.split(/[\\/]/);
    const id = parts[parts.length - 1]?.replace(/\.md$/i, "") || plugin.agentName || "expert";
    return buildExpert(plugin, id, path, pkg.files, plugin.members?.find((entry) => entry.id === id));
  });
  if (new Set(experts.map((expert) => expert.id)).size !== experts.length) {
    throw new Error("WorkBuddy 插件存在重复专家 ID");
  }
  const dependencies = [
    ...skillDependencies(plugin),
    ...toolDependencies(plugin, pkg.files),
    ...mcpDependencies(plugin, pkg.files),
    ...externalServiceDependencies(plugin, pkg.files),
  ];
  const warnings: string[] = [
    "导入只转换角色提示词与声明式元数据；WorkBuddy 脚本、凭据和服务端不执行、不迁移。",
    "SHA-256 用于识别和校验导入内容，不代表 WorkBuddy 专家内容获得再分发授权。",
  ];
  const duplicateExperts = experts.filter((expert) => pluginRegistry.isInstalled(expert.id));
  if (duplicateExperts.length) {
    warnings.push(`将更新已安装的同 ID 专家：${duplicateExperts.map((expert) => expert.name).join("、")}。`);
  }
  let team: ExpertTeam | undefined;
  if (isTeam) {
    const leadId = plugin.teamInfo?.leadAgent || plugin.agentName || "";
    const memberIds = new Set(plugin.teamInfo?.memberAgents ?? plugin.members?.filter((member) => member.role !== "lead").map((member) => member.id ?? "") ?? []);
    const members = experts.filter((expert) => {
      const originalId = agentPaths.map((path) => path.split(/[\\/]/).pop()?.replace(/\.md$/i, "") ?? "")
        .find((id) => expert.id === importedExpertId(plugin.name || id, id));
      return Boolean(originalId && originalId !== leadId && (!memberIds.size || memberIds.has(originalId)));
    });
    if (members.length < 2) throw new Error("专家团包中至少需要两位成员专家才能转换为 Omni 专家团");
    const workflowId = `imported-${slug(plugin.name || "team")}`;
    const phaseId = `${workflowId}-review`;
    team = {
      id: `workbuddy-${slug(plugin.name || "team")}-team`,
      name: localized(plugin.displayName) || plugin.name || "WorkBuddy 专家团",
      description: localized(plugin.displayDescription) || plugin.description || "从 WorkBuddy 专家团导入",
      leadInstruction: experts.find((expert) => expert.id === importedExpertId(plugin.name || leadId, leadId))?.expertProfile?.methodology,
      members: members.slice(0, 5).map((expert, index) => ({
        id: `member-${index + 1}`,
        expertId: expert.id,
        name: expert.name,
        role: localized(plugin.members?.find((entry) => expert.id === importedExpertId(plugin.name || entry.id || "expert", entry.id || ""))?.profession)
          || expert.description,
      })),
      workflows: [{
        id: workflowId,
        name: "WorkBuddy 默认协作流程",
        description: "从团队成员职责生成的初始流程，保存草稿后可在 Omni 中调整阶段和依赖。",
        triggers: ["用户明确选择该专家团并提出团队目标"],
        phases: [{
          id: phaseId,
          name: "成员分析与汇总",
          description: "按成员职责分别分析，Omni 主理人基于真实成员结果综合。",
          dependsOn: [],
          assignments: members.slice(0, 5).map((expert, index) => ({
            memberId: `member-${index + 1}`,
            instruction: `基于「${expert.name}」的职责独立分析任务，标明依据、限制和建议。`,
          })),
        }],
      }],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    if (members.length > 5) warnings.push("Omni 专家团最多支持 5 名成员；超出的成员未纳入初始工作流。");
    warnings.push("WorkBuddy 包未提供可直接导入的 Omni 工作流定义；当前阶段是按成员职责生成的可编辑初稿，不代表复刻原团队调度行为。");
    validateTeam(team);
  }
  const licenseFileNames = pkg.files.filter((file) => /(^|\/)(license|licence)(\/|\.|$)/i.test(file.path)).map((file) => file.path);
  const license = plugin.license?.trim()
    || (licenseFileNames.length ? `包内含许可文件：${licenseFileNames.join("、")}` : "未在包元数据中声明或未验证");
  return {
    source: isTeam ? "team" : "agent",
    package: pkg,
    experts,
    ...(team ? { team } : {}),
    dependencies,
    warnings,
    license,
    ...(typeof plugin.avatar === "string" ? { avatar: plugin.avatar } : {}),
  };
}

export function availableOmniImportCapabilities() {
  return {
    tools: TOOL_MANIFESTS.filter((tool) => tool.id !== "agent").map(({ id, title, description }) => ({ id, title, description })),
    skills: pluginRegistry.listEnabledSkills().map(({ id, name, description }) => ({ id, name, description })),
    connectors: pluginRegistry.listEnabledConnectors().filter((connector) => !connector.provider).map(({ id, name, description }) => ({ id, name, description })),
  };
}
