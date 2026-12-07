import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  X,
  ArrowLeft,
  Search,
  Download,
  Check,
  Star,
  Puzzle,
  Cable,
  LayoutTemplate,
  Settings,
  Loader2,
  Package,
  PlugZap,
  Unplug,
  Plus,
  Pencil,
  AlertTriangle,
  Trash2,
  Hash,
  LayoutGrid,
  LayoutList,
  Eye,
  Power,
  PowerOff,
  ShieldCheck,
  ShieldAlert,
  Terminal,
  Globe,
  UsersRound,
} from "lucide-react";
import { pluginRegistry } from "../../plugins/registry";
import { getExpertCapabilityLabel } from "../../plugins/expertProfiles";
import { isModelInvocable } from "../../plugins/invocation";
import { CapabilityIcon, ExpertIcon, SkillIcon } from "../icons/OmniIcons";
import { useDialogFocus } from "../../hooks/useDialogFocus";
import {
  ensureMcpConnector,
  disconnectMcpConnector,
  listConnectedMcpServers,
  listMcpTools,
  isConnectorTrusted,
  revokeConnectorTrust,
  disableMcpConnector,
  setConnectorTrusted,
  getMcpTrustInfo,
  parseMcpJson,
} from "../../plugins/mcp";
import type { McpToolInfo } from "../../plugins/mcp";
import { PLUGIN_CATEGORIES } from "../../plugins/builtins";
import {
  listSkillhubSkills,
  mapSkillhubCategory,
} from "../../plugins/skillhub";
import type {
  PluginFilter,
  PluginKind,
  PluginManifest,
} from "../../plugins/types";
import SkillhubBrowser from "./SkillhubBrowser";
import SkillsetsBrowser from "./SkillsetsBrowser";
import InstalledSkillsetCard, {
  collectSkillsetChildIds,
  collectSkillsetSlugs,
} from "./InstalledSkillsetCard";
import ConnectorhubBrowser from "./ConnectorhubBrowser";
import { getMcpCommandTemplate } from "../../plugins/connectorhub";
import { uninstallSkillhubSkill } from "../../plugins/skillhub";
import { repairSkillsetChildLinks } from "../../plugins/skillhubSkillsets";
import { expertTeamRegistry, type ExpertTeam } from "../../plugins/expertTeams";
import { EXPERT_DRAFT_SAVED_EVENT, expertDraftRegistry } from "../../plugins/expertDrafts";
import { expertLibraryRegistry, type ExpertLibraryRecord } from "../../plugins/expertLibrary";
import { analyzeWorkBuddyExpertPackage, type WorkBuddyImportPreview, type WorkBuddyPackage } from "../../plugins/workBuddyExpertImport";
import { cacheWorkBuddyCatalog, normalizeWorkBuddyCatalog, readCachedWorkBuddyCatalog, type WorkBuddyCatalog, type WorkBuddyCatalogEntry } from "../../plugins/workBuddyCatalog";
import OmniSwitch from "../ui/OmniSwitch";
import ExpertTeamManager from "../ExpertTeamManager";

const EXPERT_DRAFT_PROMPT = "/expert-manager 帮我创建一位专家。专业领域：[填写领域]。主要职责、使用场景和预期交付物：[描述需求]。请按专家职责查询真实可调用技能，选择相关技能并写入草稿；完成后给我审阅，不要发布安装。";
const EXPERT_TEAM_DRAFT_PROMPT = "/expert-manager 帮我创建一个专家团。团队目标：[填写目标]。成员角色：[填写已有想法]。请设计成员分工和协作流程，先给我完整草案，等我确认后再保存。";
const EXPERT_SECTION_TABS = [
  { value: "experts", label: "专家", Icon: ExpertIcon },
  { value: "teams", label: "专家团", Icon: UsersRound },
  { value: "mine", label: "我的专家（管理）", Icon: ExpertIcon },
] as const;
const MY_EXPERT_TABS = [
  { value: "experts", label: "专家", Icon: ExpertIcon },
  { value: "teams", label: "专家团", Icon: UsersRound },
] as const;

type StoredWorkBuddyPackage = Pick<WorkBuddyPackage, "packageId" | "packagePath" | "sha256" | "compressedSize" | "expandedSize">;
type DownloadedWorkBuddyPackage = { path: string; sha256: string; compressedSize: number; integrity: "unverified-source" | "catalog-sha256-verified" };

function getPluginAuthorLabel(manifest: PluginManifest): string {
  const author = manifest.author?.trim();
  if (!author || (pluginRegistry.isBuiltin(manifest.id) && author.toLocaleLowerCase() === "omni")) {
    return "Omni";
  }
  return author;
}

type PluginMarketplaceProps = {
  initialFilter?: Omit<PluginFilter, "kind"> & { kind?: PluginKind };
  onClose: () => void;
  embedded?: boolean;
  mainView?: boolean;
  /** 「创建专家」入口：点击后由宿主打开创建对话框。 */
  onCreateExpert?: () => void;
  initialExpertSection?: "experts" | "teams" | "mine";
  initialMyExpertSection?: "experts" | "teams";
  /** 「编辑专家」入口：点击后由宿主打开编辑对话框（传入待编辑 manifest）。 */
  onEditExpert?: (manifest: PluginManifest) => void;
  /** 从一个可用的专家预设复制出用户自己的档案。 */
  onCopyExpert?: (manifest: PluginManifest) => void;
  /** 用「创造模式」在对话里生成并注册自定义专家预设。 */
  onDraftExpert?: (prompt: string) => void;
  /** 新建绑定该专家的会话，并把当前草稿带过去。 */
  onSummonExpert?: (manifest: PluginManifest) => void;
  /** 「新增 MCP」入口：连接器 tab 页面内会渲染新增按钮，点击回调。 */
  onAddMcp?: () => void;
  /** Marketplace 数据源（local/skillhub/...）。传入即受控；省略则用内部默认行为（=未推荐）。
   *  受控时父组件需同步保存 state，组件内部按 `kind` 自动同步 source 的逻辑也会
   *  改为通过 `onSourceChange` 回写，避免双 state 不同步。 */
  source?: MarketplaceSource;
  onSourceChange?: (next: MarketplaceSource) => void;
  /** 主视图（mainView）默认会折叠自身的 source-tabs 到顶部 toolbar——重复渲染两份
   *  即上方蓝框 vs 顶部 chrome 都出现同一组控件。本 prop = true 时 Marketplace
   *  不渲染自己的 source-tabs 块，由调用方（如 MainChatView）负责顶部渲染。
   *  第三方用（CreateProjectDialog 等）保持默认 false，自身渲染。 */
  omitTopTabs?: boolean;
  /**
   * 专家预设卡片 / 详情抽屉的项目应用操作。
   * 由宿主负责真正打开新建项目对话框（预设 id 会带过去当初始值）。
   * 不传则不渲染该操作 —— 预设卡片退回纯浏览态，和其它 kind 一致。
   */
  onUseAgentPreset?: (manifest: PluginManifest) => void;
};

/** Marketplace 二级数据源（在「一级 kind」之下的二级切换）。
 *  - skill     → local = "我的技能"，skillhub = "SkillHub 实时"，suites = "技能套件"，connectors = "远程技能"
 *  - connector → local = "我的连接器"（仅 MCP；原远程接入市场已并入「我的技能」的「远程技能」tab）
 *  - expert    → my = "我的专家"（专家不再内置，已无 local 视图）
 *  - tool → 只能 local */
export type MarketplaceSource =
  | "local"
  | "skillhub"
  | "suites"
  | "connectors"
  | "my";

const KIND_TABS: {
  kind: PluginKind;
  label: string;
  icon: typeof SkillIcon;
}[] = [
  { kind: "skill", label: "技能", icon: SkillIcon },
  { kind: "tool", label: "工具", icon: Puzzle },
  { kind: "connector", label: "连接器", icon: Cable },
  { kind: "expert", label: "专家", icon: ExpertIcon },
];

const ICON_MAP: Record<string, typeof SkillIcon> = {
  skill: SkillIcon,
  tool: Puzzle,
  connector: Cable,
  expert: ExpertIcon,
};

/** 内置工具在 Marketplace 中的功能分组展示顺序。 */
const TOOL_GROUP_ORDER = [
  "文件",
  "会话",
  "档案",
  "Git",
  "导出",
  "联网",
  "插件安装",
];

/** Render plugin artwork when supplied, otherwise use the shared Lucide family. */
function renderPluginIcon(manifest: PluginManifest) {
  const iconValue = manifest.icon?.trim();
  if (iconValue) {
    if (
      /^(https?:|data:|blob:|file:)/i.test(iconValue) ||
      iconValue.startsWith("/")
    ) {
      return (
        <img
          src={iconValue}
          alt=""
          className="plugin-card__icon-img"
          loading="lazy"
        />
      );
    }
  }
  const Icon = ICON_MAP[manifest.kind] ?? Puzzle;
  return <Icon size={20} strokeWidth={1.8} aria-hidden="true" />;
}

function ExpertTeamDetailDrawer({
  team,
  onClose,
  onEdit,
}: {
  team: ExpertTeam | null;
  onClose: () => void;
  onEdit: (team: ExpertTeam) => void;
}) {
  const dialogRef = useRef<HTMLElement>(null);
  useDialogFocus(dialogRef, Boolean(team));

  useEffect(() => {
    if (!team) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [team, onClose]);

  if (!team) return null;

  return (
    <div className="skillhub-detail__overlay" onClick={onClose} role="presentation">
      <aside
        ref={dialogRef}
        className="skillhub-detail"
        onClick={(event) => event.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={`${team.name} 专家团详情`}
        tabIndex={-1}
      >
        <header className="skillhub-detail__header">
          <div className="skillhub-detail__identity">
            <div className="skillhub-detail__icon"><UsersRound size={22} strokeWidth={1.8} /></div>
            <div className="skillhub-detail__title-wrap">
              <h2>{team.name || "未命名专家团"}</h2>
              <div className="skillhub-detail__title-row"><span className="plugin-card__badge">专家团</span></div>
            </div>
          </div>
          <button type="button" className="skillhub-detail__close" onClick={onClose} title="关闭 (Esc)" aria-label="关闭详情"><X size={18} strokeWidth={1.8} /></button>
        </header>

        <div className="skillhub-detail__body plugin-team-detail__body">
          <p className="skillhub-detail__description">{team.description || "暂无团队目标描述。"}</p>
          <div className="skillhub-detail__meta-grid">
            <div className="skillhub-detail__meta-item"><span className="skillhub-detail__meta-label">专家成员</span><span className="skillhub-detail__meta-value">{team.members.length} 位</span></div>
            <div className="skillhub-detail__meta-item"><span className="skillhub-detail__meta-label">协作流程</span><span className="skillhub-detail__meta-value">{(team.workflows ?? []).length} 个</span></div>
          </div>

          {team.leadInstruction?.trim() && (
            <section className="plugin-team-detail__section">
              <h3>主理人职责</h3>
              <p>{team.leadInstruction}</p>
            </section>
          )}

          <section className="plugin-team-detail__section">
            <h3>专家成员与职责</h3>
            <div className="plugin-team-detail__members">
              {team.members.map((member) => {
                const expert = pluginRegistry.getManifest(member.expertId);
                const capability = getExpertCapabilityLabel(expert, member.name);
                return (
                  <article className="plugin-team-detail__member" key={member.id}>
                    <strong>{capability}</strong>
                    {member.name && member.name !== capability && <span className="plugin-team-detail__nickname">昵称：{member.name}</span>}
                    <p>{member.role || "未设置成员职责"}</p>
                  </article>
                );
              })}
            </div>
          </section>

          <section className="plugin-team-detail__section">
            <h3>协作流程</h3>
            {(team.workflows ?? []).length > 0 ? (team.workflows ?? []).map((workflow) => (
              <article className="plugin-team-detail__workflow" key={workflow.id}>
                <strong>{workflow.name || "未命名流程"}</strong>
                {workflow.description && <p>{workflow.description}</p>}
                {workflow.triggers.length > 0 && <div className="plugin-team-detail__triggers"><span>适用场景</span>{workflow.triggers.map((trigger) => <span key={trigger}>{trigger}</span>)}</div>}
                {workflow.phases.length > 0 && (
                  <ol>
                    {workflow.phases.map((phase) => (
                      <li key={phase.id}>
                        <strong>{phase.name || "未命名阶段"}</strong>
                        {phase.description && <p>{phase.description}</p>}
                        {phase.assignments.length > 0 && <span>{phase.assignments.map((assignment) => {
                          const member = team.members.find((entry) => entry.id === assignment.memberId);
                          const expert = member ? pluginRegistry.getManifest(member.expertId) : undefined;
                          return `${getExpertCapabilityLabel(expert, member?.name ?? "未指定成员")}：${assignment.instruction}`;
                        }).join("；")}</span>}
                      </li>
                    ))}
                  </ol>
                )}
              </article>
            )) : <p className="plugin-team-detail__empty">暂无协作流程。</p>}
          </section>
        </div>

        <footer className="skillhub-detail__footer">
          <button type="button" className="plugin-card__button plugin-card__button--primary" onClick={() => onEdit(team)}><Pencil size={14} strokeWidth={1.8} /><span>编辑专家团</span></button>
        </footer>
      </aside>
    </div>
  );
}

/** 通用插件详情抽屉。复用 .skillhub-detail* 样式（从右滑入、半透明遮罩、Esc 关闭），
 *  显示基础元数据 + body + 标签，底部按安装状态切换按钮。
 * skill / tool / connector / expert 都可用。 */
function PluginDetailDrawer({
  manifest,
  isInstalled,
  isBuiltin,
  onClose,
  onInstall,
  onUninstall,
  onDeleteExpert,
  onUseAgentPreset,
  onCopyExpert,
  onEditExpert,
  onConfigureExpertCapabilities,
  onSummonExpert,
  canDeleteExpert,
}: {
  manifest: PluginManifest | null;
  isInstalled: boolean;
  isBuiltin: boolean;
  onClose: () => void;
  onInstall: (m: PluginManifest) => void;
  onUninstall: (m: PluginManifest) => void;
  onDeleteExpert: (m: PluginManifest) => void;
  /** 将专家预设应用到新项目。 */
  onUseAgentPreset?: (m: PluginManifest) => void;
  onCopyExpert?: (manifest: PluginManifest) => void;
  onEditExpert?: (manifest: PluginManifest) => void;
  onConfigureExpertCapabilities?: (manifest: PluginManifest, capabilities: {
    skillIds?: string[];
  }) => void;
  onSummonExpert?: (manifest: PluginManifest) => void;
  canDeleteExpert: boolean;
}) {
  const dialogRef = useRef<HTMLElement>(null);
  const [configureSkillsOpen, setConfigureSkillsOpen] = useState(false);
  const [selectedExpertSkillIds, setSelectedExpertSkillIds] = useState<string[]>([]);
  useDialogFocus(dialogRef, Boolean(manifest));

  useEffect(() => {
    if (!manifest || manifest.kind !== "expert") return;
    setSelectedExpertSkillIds(
      pluginRegistry.getExpertCapabilities(manifest.id)?.defaultSkillIds ?? manifest.defaultSkillIds ?? [],
    );
    setConfigureSkillsOpen(false);
  }, [manifest?.id]);

  useEffect(() => {
    if (!manifest) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [manifest, onClose]);

  if (!manifest) return null;

  const installed = isInstalled;
  const description =
    manifest.description ||
    (manifest.body ? manifest.body.split("\n")[0] : "（暂无描述）");
  const sourceUrl = manifest.sourceUrl ?? "";
  const callableSkills = pluginRegistry.listEnabledSkills()
    .filter((skill) => isModelInvocable(skill.invocation) && Boolean((skill.systemPrompt ?? skill.body)?.trim()));
  const callableSkillIds = new Set(callableSkills.map((skill) => skill.id));
  const selectedUnavailableSkills = selectedExpertSkillIds
    .filter((id) => !callableSkillIds.has(id))
    .map((id) => pluginRegistry.getManifest(id) ?? ({ id, name: id } as PluginManifest));
  const expertSkillOptions = [...callableSkills, ...selectedUnavailableSkills];

  return (
    <div
      className="skillhub-detail__overlay"
      onClick={onClose}
      role="presentation"
    >
      <aside
        ref={dialogRef}
        className="skillhub-detail"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={`${manifest.name} 详情`}
        tabIndex={-1}
      >
        <header className="skillhub-detail__header">
          <div className="skillhub-detail__identity">
            <div className="skillhub-detail__icon">
              {renderPluginIcon(manifest)}
            </div>
            <div className="skillhub-detail__title-wrap">
              <h2>{manifest.name}</h2>
              <div className="skillhub-detail__title-row">
                {/* 徽标使用本地化类别名，避免直接暴露内部 kind。 */}
                <span className="plugin-card__badge">
                  {KIND_TABS.find((item) => item.kind === manifest.kind)?.label ??
                    manifest.kind}
                </span>
                {manifest.category && (
                  <span className="skillhub-detail__source">
                    {manifest.category}
                  </span>
                )}
                {isBuiltin && (
                  <span className="skillhub-detail__source">内置</span>
                )}
              </div>
            </div>
          </div>
          <button
            type="button"
            className="skillhub-detail__close"
            onClick={onClose}
            title="关闭 (Esc)"
            aria-label="关闭详情"
          >
            <X size={18} strokeWidth={1.8} />
          </button>
        </header>

        <div className="skillhub-detail__body">
          <p className="skillhub-detail__description">{description}</p>

          <div className="skillhub-detail__meta-grid">
            <div className="skillhub-detail__meta-item">
              <span className="skillhub-detail__meta-label">
                <Hash size={12} /> 作者
              </span>
              <span className="skillhub-detail__meta-value">
                {getPluginAuthorLabel(manifest)}
              </span>
            </div>
            {!isBuiltin && (
              <div className="skillhub-detail__meta-item">
                <span className="skillhub-detail__meta-label">
                  <Package size={12} /> 版本
                </span>
                <span className="skillhub-detail__meta-value">
                  v{manifest.version}
                </span>
              </div>
            )}
            <div className="skillhub-detail__meta-item">
              <span className="skillhub-detail__meta-label">分类</span>
              <span className="skillhub-detail__meta-value">
                {manifest.category ?? "其他"}
              </span>
            </div>
            <div className="skillhub-detail__meta-item">
              <span className="skillhub-detail__meta-label">ID</span>
              <span className="skillhub-detail__meta-value">{manifest.id}</span>
            </div>
            {/* 专家预设没有斜杠命令，不展示没有意义的「命令 /」。 */}
            {manifest.kind !== "expert" && (
              <div className="skillhub-detail__meta-item">
                <span className="skillhub-detail__meta-label">命令</span>
                <span className="skillhub-detail__meta-value">
                  <code>{manifest.command ?? "/"}</code>
                </span>
              </div>
            )}
            <div className="skillhub-detail__meta-item">
              <span className="skillhub-detail__meta-label">来源</span>
              <span className="skillhub-detail__meta-value">
                {sourceUrl ? (
                  <a
                    href={sourceUrl}
                    target="_blank"
                    rel="noreferrer"
                    onClick={(e) => e.stopPropagation()}
                  >
                    打开
                  </a>
                ) : (
                  "Omni 本地"
                )}
              </span>
            </div>
          </div>

          {manifest.tags && manifest.tags.length > 0 && (
            <div className="skillhub-detail__tags">
              <div className="skillhub-detail__tags-label">标签</div>
              <div className="skillhub-detail__tag-list">
                {manifest.tags.map((tag) => (
                  <span key={tag} className="skillhub-detail__tag">
                    {tag}
                  </span>
                ))}
              </div>
            </div>
          )}

          {manifest.body && manifest.body !== description && (
            <details className="skillhub-detail__description-en">
              <summary>查看正文（systemPrompt）</summary>
              <pre
                style={{
                  whiteSpace: "pre-wrap",
                  fontFamily: "inherit",
                  fontSize: "12px",
                  lineHeight: 1.55,
                }}
              >
                {manifest.body}
              </pre>
            </details>
          )}

          {manifest.expertProfile && (
            <div className="plugin-expert-profile">
              <details className="skillhub-detail__description-en" open>
                <summary>角色定位</summary>
                <p>{manifest.expertProfile.role}</p>
              </details>
              <details className="skillhub-detail__description-en" open>
                <summary>工作方法</summary>
                <p>{manifest.expertProfile.methodology}</p>
              </details>
              <details className="skillhub-detail__description-en" open>
                <summary>行为边界</summary>
                <p>{manifest.expertProfile.boundaries}</p>
              </details>
              <details className="skillhub-detail__description-en" open>
                <summary>交付物</summary>
                <p>{manifest.expertProfile.deliverables}</p>
              </details>
              <details className="skillhub-detail__description-en">
                <summary>使用示例 · {manifest.expertProfile.examples.length}</summary>
                {manifest.expertProfile.examples.map((example) => (
                  <div key={example.id}>
                    <strong>{example.title}</strong>
                    <p>{example.prompt}</p>
                  </div>
                ))}
              </details>
            </div>
          )}

          {manifest.kind === "expert" && onConfigureExpertCapabilities && configureSkillsOpen && (
            <section className="plugin-expert-skill-config" aria-label="配置专家能力">
              <div className="plugin-expert-skill-config__header">
                <strong>专家技能</strong>
                <span>内置工具默认提供给专家；已信任且当前项目允许的 MCP 也可用。此处只选择专家专属技能。</span>
              </div>
              <div className="plugin-expert-skill-config__group">
                <strong>技能</strong>
                {expertSkillOptions.length > 0 ? (
                  <div className="plugin-expert-skill-config__list">
                    {expertSkillOptions.map((skill) => {
                      const available = callableSkillIds.has(skill.id);
                      const checked = selectedExpertSkillIds.includes(skill.id);
                      return (
                        <label className="plugin-expert-skill-config__option" key={`skill-${skill.id}`}>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => setSelectedExpertSkillIds((current) => checked
                              ? current.filter((id) => id !== skill.id)
                              : [...current, skill.id])}
                          />
                          <span>{skill.name}</span>
                          {!available && <small>不可用，取消勾选以解除绑定</small>}
                        </label>
                      );
                    })}
                  </div>
                ) : (
                  <p className="plugin-expert-skill-config__empty">没有已启用且可调用的技能。</p>
                )}
              </div>
              <div className="plugin-expert-skill-config__actions">
                <span>{selectedExpertSkillIds.length} 项技能</span>
                <button
                  type="button"
                  className="plugin-card__button plugin-card__button--primary"
                  onClick={() => {
                    onConfigureExpertCapabilities(manifest, {
                      skillIds: selectedExpertSkillIds,
                    });
                    setConfigureSkillsOpen(false);
                  }}
                >保存技能配置</button>
              </div>
            </section>
          )}

          {/* 展示专家预设的项目长期指令与起手句，让用户明白这份档案可如何复用。 */}
          {manifest.instruction && (
            <details className="skillhub-detail__description-en" open>
              <summary>应用于项目的长期指令（每轮生效）</summary>
              <pre
                style={{
                  whiteSpace: "pre-wrap",
                  fontFamily: "inherit",
                  fontSize: "12px",
                  lineHeight: 1.55,
                }}
              >
                {manifest.instruction}
              </pre>
            </details>
          )}

        </div>

        <footer className="skillhub-detail__footer">
          {manifest.kind === "expert" && installed && onSummonExpert && (
            <button
              type="button"
              className="plugin-card__button plugin-card__button--primary"
              onClick={() => onSummonExpert(manifest)}
            >
              <CapabilityIcon size={14} strokeWidth={1.8} />
              <span>召唤专家</span>
            </button>
          )}
          {manifest.kind === "expert" && onCopyExpert && (
            <button
              type="button"
              className="plugin-card__button plugin-card__button--secondary"
              onClick={() => {
                onCopyExpert(manifest);
                onClose();
              }}
            >
              <Plus size={14} strokeWidth={1.8} />
              <span>复制专家</span>
            </button>
          )}
          {manifest.kind === "expert" && installed && !pluginRegistry.canEditExpertDefinition(manifest.id) && onConfigureExpertCapabilities && (
            <button
              type="button"
              className="plugin-card__button plugin-card__button--secondary"
              aria-expanded={configureSkillsOpen}
              onClick={() => setConfigureSkillsOpen((current) => !current)}
            >
              <SkillIcon size={14} strokeWidth={1.8} />
              <span>{configureSkillsOpen ? "收起技能" : "配置技能"}</span>
            </button>
          )}
          {manifest.kind === "expert" && installed && pluginRegistry.canEditExpertDefinition(manifest.id) && onEditExpert && (
            <button
              type="button"
              className="plugin-card__button plugin-card__button--secondary"
              onClick={() => {
                onEditExpert(manifest);
                onClose();
              }}
            >
              <Pencil size={14} strokeWidth={1.8} />
              <span>编辑专家</span>
            </button>
          )}
          {manifest.kind === "expert" ? (
            <>
              {manifest.instruction && onUseAgentPreset && (
                <button
                  type="button"
                  className="plugin-card__button plugin-card__button--primary"
                  onClick={() => onUseAgentPreset(manifest)}
                >
                  <Plus size={14} strokeWidth={1.8} />
                  <span>用它新建项目</span>
                </button>
              )}
              {installed ? (
                <>
                  {canDeleteExpert && !isBuiltin ? (
                    <>
                      <button
                        type="button"
                        className="plugin-card__button plugin-card__button--secondary"
                        onClick={() => onUninstall(manifest)}
                        title="卸载后移出我的专家；可从待发布专家中重新发布"
                      >
                        <Unplug size={14} strokeWidth={1.8} />
                        卸载
                      </button>
                      <button
                        type="button"
                        className="plugin-card__button plugin-card__button--danger"
                        onClick={() => onDeleteExpert(manifest)}
                        title="永久删除这个自建专家（不影响已有对话记录）"
                      >
                        <Trash2 size={14} strokeWidth={1.8} />
                        删除
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="plugin-card__button plugin-card__button--secondary"
                      onClick={() => onUninstall(manifest)}
                      title="卸载后暂停使用，可从目录重新安装"
                    >
                      <Unplug size={14} strokeWidth={1.8} />
                      卸载
                    </button>
                  )}
                </>
              ) : (
                <button
                  type="button"
                  className="plugin-card__button plugin-card__button--primary"
                  onClick={() => onInstall(manifest)}
                  title="安装后才可用于对话、委派和项目配置"
                >
                  <Download size={14} strokeWidth={1.8} />
                  安装
                </button>
              )}
            </>
          ) : manifest.instruction ? (
            <>
              {onUseAgentPreset && (
                <button
                  type="button"
                  className="plugin-card__button plugin-card__button--primary"
                  onClick={() => onUseAgentPreset(manifest)}
                >
                  <Plus size={14} strokeWidth={1.8} />
                  <span>用它新建项目</span>
                </button>
              )}
              {/* 自建项目预设可以删除。 */}
              {isInstalled && !isBuiltin && (
                <button
                  type="button"
                  className="plugin-card__button plugin-card__button--danger"
                  onClick={() => onUninstall(manifest)}
                  title="删除这个自建预设（不影响已用它的项目）"
                >
                  <Trash2 size={14} strokeWidth={1.8} />
                  <span>删除</span>
                </button>
              )}
            </>
          ) : isBuiltin ? (
            <button
              type="button"
              className="plugin-card__button plugin-card__button--installed"
              disabled
            >
              <Check size={14} /> 已安装（内置）
            </button>
          ) : isInstalled ? (
            <>
              <button
                type="button"
                className="plugin-card__button plugin-card__button--installed"
                disabled
              >
                <Check size={14} /> 已安装
              </button>
              <button
                type="button"
                className="plugin-card__button plugin-card__button--danger"
                onClick={() => onUninstall(manifest)}
              >
                <Trash2 size={14} strokeWidth={1.8} />
                删除
              </button>
            </>
          ) : (
            <button
              type="button"
              className="plugin-card__button plugin-card__button--primary"
              onClick={() => onInstall(manifest)}
            >
              <Download size={14} strokeWidth={1.8} />
              安装
            </button>
          )}
          <button
            type="button"
            className="plugin-card__button plugin-card__button--secondary"
            onClick={onClose}
          >
            关闭
          </button>
        </footer>
      </aside>
    </div>
  );
}

export default function PluginMarketplace({
  initialFilter = {},
  onClose,
  embedded = false,
  mainView = false,
  onCreateExpert,
  initialExpertSection = "experts",
  initialMyExpertSection = "experts",
  onEditExpert,
  onCopyExpert,
  onDraftExpert,
  onSummonExpert,
  onAddMcp,
  source: controlledSource,
  onSourceChange,
  omitTopTabs = false,
  onUseAgentPreset,
}: PluginMarketplaceProps) {
  const [query, setQuery] = useState(initialFilter.query ?? "");
  // 搜索框以「开关」形式展开/收起：mainView 顶部为折叠图标，点击展开全宽单行搜索框。
  // 「我的技能」tab 下默认展开（placeholder「搜索已安装的技能」必须可见以引导批量管理）。
  const [searchExpanded, setSearchExpanded] = useState(!mainView);
  // 本地主视图（mainView）下卡片布局：默认 grid（多列平铺卡片，全应用统一）。
  // 用户可切到 list（一行一张，按钮在右侧）。三个浏览器自己管理 viewMode，默认值同为 grid。
  // 约定：任何带视图切换的列表页默认一律走 grid，保证跨页面视觉一致。
  const [localViewMode, setLocalViewMode] = useState<"grid" | "list">("grid");
  // 不设「全部」混合列表：一级分类必须具体，默认落在技能（SkillHub）。
  // 「工具」tab 已从扩展中心移除（内置工具始终暴露，无需在此管理）。
  const [kind, setKind] = useState<PluginKind>(
    initialFilter.kind === "tool" ? "skill" : (initialFilter.kind ?? "skill"),
  );
  const [category, setCategory] = useState(initialFilter.category ?? "全部");
  // source 受控 ↔ 非受控：当 parent 传入 `source` 时即走受控模式，所有写入通过
  // `onSourceChange` 回写父组件；不传则保留未受控默认行为，内部 `useEffect([kind])`
  // 会自动把 source 重置到该 kind 的默认视图。
  const isSourceControlled = controlledSource !== undefined;
  const [internalSource, setInternalSource] = useState<MarketplaceSource>(
    initialFilter.kind === "skill"
      ? "skillhub"
      : initialFilter.kind === "connector"
        ? "connectors"
        : initialFilter.kind === "expert"
          ? "my"
          : "local",
  );
  const source: MarketplaceSource = isSourceControlled
    ? (controlledSource as MarketplaceSource)
    : internalSource;
  const setSource = useCallback(
    (next: MarketplaceSource) => {
      if (isSourceControlled) {
        onSourceChange?.(next);
      } else {
        setInternalSource(next);
      }
    },
    [isSourceControlled, onSourceChange],
  );
  const [refreshKey, setRefreshKey] = useState(0);
  const [editingTeam, setEditingTeam] = useState<ExpertTeam | "new" | null>(null);
  const [editingTeamDraft, setEditingTeamDraft] = useState(false);
  const [teamDetail, setTeamDetail] = useState<ExpertTeam | null>(null);
  const [workBuddyImportPreview, setWorkBuddyImportPreview] = useState<WorkBuddyImportPreview | null>(null);
  const [workBuddyImportError, setWorkBuddyImportError] = useState<string | null>(null);
  const [workBuddyImportBusy, setWorkBuddyImportBusy] = useState(false);
  const [workBuddyCatalogEntryLoadingId, setWorkBuddyCatalogEntryLoadingId] = useState<string | null>(null);
  const [workBuddyCatalogEntryError, setWorkBuddyCatalogEntryError] = useState<{ type: WorkBuddyCatalogEntry["expertType"]; message: string } | null>(null);
  const [workBuddyCatalog, setWorkBuddyCatalog] = useState<WorkBuddyCatalog | null>(() => readCachedWorkBuddyCatalog());
  const [workBuddyCatalogLoading, setWorkBuddyCatalogLoading] = useState(false);
  const [workBuddyCatalogError, setWorkBuddyCatalogError] = useState<string | null>(null);
  const [workBuddyCatalogCategory, setWorkBuddyCatalogCategory] = useState("全部");
  const [workBuddyCatalogRefreshKey, setWorkBuddyCatalogRefreshKey] = useState(0);
  const [expertSection, setExpertSection] = useState<(typeof EXPERT_SECTION_TABS)[number]["value"]>(initialExpertSection);
  const [myExpertSection, setMyExpertSection] = useState<(typeof MY_EXPERT_TABS)[number]["value"]>(initialMyExpertSection);
  const expertTabId = useId();
  useEffect(() => {
    const onDraftTab = (event: Event) => {
      const detail = (event as CustomEvent<{ section?: "experts" | "teams" | "mine"; mySection?: "experts" | "teams" }>).detail;
      if (detail?.section) setExpertSection(detail.section);
      if (detail?.mySection) setMyExpertSection(detail.mySection);
    };
    window.addEventListener("omni:expert-draft-tab", onDraftTab);
    return () => window.removeEventListener("omni:expert-draft-tab", onDraftTab);
  }, []);
  const expertTeams = useSyncExternalStore(
    expertTeamRegistry.subscribe,
    expertTeamRegistry.getSnapshot,
  );
  const expertDrafts = useSyncExternalStore(
    expertDraftRegistry.subscribe,
    expertDraftRegistry.getSnapshot,
  );
  const expertLibraryRecords = useSyncExternalStore(
    expertLibraryRegistry.subscribe,
    expertLibraryRegistry.getSnapshot,
  );
  useEffect(() => {
    if (kind !== "expert") return;
    let cancelled = false;
    setWorkBuddyCatalogLoading(true);
    setWorkBuddyCatalogError(null);
    void invoke<WorkBuddyCatalog>("fetch_workbuddy_expert_catalog")
      .then((payload) => {
        const catalog = normalizeWorkBuddyCatalog(payload);
        if (cancelled) return;
        cacheWorkBuddyCatalog(catalog);
        setWorkBuddyCatalog(catalog);
      })
      .catch((error) => {
        if (cancelled) return;
        setWorkBuddyCatalogError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => { if (!cancelled) setWorkBuddyCatalogLoading(false); });
    return () => { cancelled = true; };
  }, [kind, workBuddyCatalogRefreshKey]);
  const useWorkBuddyCatalogEntry = useCallback(async (entry: WorkBuddyCatalogEntry) => {
    setWorkBuddyImportError(null);
    setWorkBuddyCatalogEntryError(null);
    setWorkBuddyImportBusy(true);
    setWorkBuddyCatalogEntryLoadingId(entry.id);
    try {
      const downloaded = await invoke<DownloadedWorkBuddyPackage>("download_workbuddy_expert_package", {
        request: { plugin: entry.plugin, expectedSha256: entry.sha256, updatedAt: entry.updatedAt },
      });
      const pkg = await invoke<WorkBuddyPackage>("inspect_workbuddy_expert_package", { path: downloaded.path });
      const preview = analyzeWorkBuddyExpertPackage(pkg);
      if ((entry.expertType === "team") !== (preview.source === "team")) {
        throw new Error("目录条目标记的类型与下载包内容不一致，已停止导入");
      }
      setWorkBuddyImportPreview({
        ...preview,
        experts: preview.experts.map((expert) => ({
          ...expert,
          name: expert.name || entry.name,
          description: expert.description || entry.description,
          category: workBuddyCatalog?.categories.find((categoryItem) => categoryItem.id === entry.categoryId)?.name ?? entry.categoryId,
        })),
        ...(entry.license ? { license: entry.license } : {}),
        catalogEntryId: entry.id,
        catalogPlugin: entry.plugin,
        sourceIntegrity: downloaded.integrity,
        sourcePackageSha256: downloaded.sha256,
      });
    } catch (error) {
      setWorkBuddyCatalogEntryError({ type: entry.expertType, message: error instanceof Error ? error.message : String(error) });
    } finally {
      setWorkBuddyCatalogEntryLoadingId(null);
      setWorkBuddyImportBusy(false);
    }
  }, [workBuddyCatalog]);
  const installWorkBuddyPackage = useCallback(async () => {
    if (!workBuddyImportPreview) return;
    setWorkBuddyImportError(null);
    if (workBuddyImportPreview.team && expertTeamRegistry.listRuns(workBuddyImportPreview.team.id)
      .some((run) => run.status === "provisioning" || run.status === "running")) {
      setWorkBuddyImportError("同 ID 的专家团正在运行，完成或中断运行后才能导入更新。");
      return;
    }
    setWorkBuddyImportBusy(true);
    try {
    const stored = await invoke<StoredWorkBuddyPackage>("store_workbuddy_expert_package", {
      path: workBuddyImportPreview.package.packagePath,
      expectedSha256: workBuddyImportPreview.package.sha256,
    });
    const preview = { ...workBuddyImportPreview, package: { ...workBuddyImportPreview.package, ...stored } };
    const importedSkillIds = preview.dependencies
      .filter((dependency) => dependency.kind === "skill" && dependency.selected && dependency.omniId)
      .map((dependency) => dependency.omniId!);
    const installedIds = preview.experts.map((expert) => expert.id);
    for (const sourceExpert of preview.experts) {
      const expert = { ...sourceExpert, defaultSkillIds: importedSkillIds };
      pluginRegistry.install(expert, { type: "local", path: preview.package.packagePath });
      expertDraftRegistry.removeExpert(expert.id);
    }
    if (preview.team) {
      expertTeamRegistry.save(preview.team);
      expertDraftRegistry.removeTeam(preview.team.id);
      installedIds.push(preview.team.id);
    }
    const first = preview.experts[0];
    const record: ExpertLibraryRecord = {
      id: preview.package.packageId,
      name: preview.team?.name ?? first?.name ?? "WorkBuddy 导入包",
      description: preview.team?.description ?? first?.description ?? "",
      category: first?.category ?? "WorkBuddy 导入",
      ...(preview.avatar ? { avatar: preview.avatar } : {}),
      kind: preview.source,
      packageVersion: first?.version ?? "1.0.0",
      packageSize: preview.package.compressedSize,
      expandedSize: preview.package.expandedSize,
      sha256: preview.package.sha256,
      packageId: preview.package.packageId,
      packagePath: preview.package.packagePath,
      source: preview.catalogEntryId ? "WorkBuddy 在线目录" : "WorkBuddy 本地导入",
      ...(preview.catalogEntryId ? { catalogEntryId: preview.catalogEntryId } : {}),
      ...(preview.catalogPlugin ? { catalogPlugin: preview.catalogPlugin } : {}),
      ...(preview.catalogEntryId && preview.sourcePackageSha256 ? { sourceSha256: preview.sourcePackageSha256 } : {}),
      ...(preview.catalogEntryId && preview.sourceIntegrity ? { sourceIntegrity: preview.sourceIntegrity } : {}),
      license: preview.license,
      importedAt: Date.now(),
      installedIds,
    };
    expertLibraryRegistry.save(record);
    setWorkBuddyImportPreview(null);
    setExpertSection("mine");
    setMyExpertSection(preview.team ? "teams" : "experts");
    if (!preview.team && preview.catalogEntryId && first) onSummonExpert?.(first);
    } catch (error) {
      setWorkBuddyImportError(error instanceof Error ? error.message : String(error));
    } finally {
      setWorkBuddyImportBusy(false);
    }
  }, [workBuddyImportPreview, onSummonExpert]);
  // 注册表一变更就重算：安装/卸载可能发生在**本组件之外**（SkillHub 子面板、
  // 远程技能子面板、技能创作、对话里模型调用 /install_skill），这些路径收不到
  // 本组件的任何回调 —— 只靠自身 handler bump 刷新键会漏，表现为「已安装
  // 但「我的技能」里看不见」（切 tab 也不会重算：source 不在各 useMemo 的依赖里）。
  // 订阅注册表是唯一不漏的口径。
  useEffect(
    () => pluginRegistry.subscribe(() => setRefreshKey((current) => current + 1)),
    [],
  );
  useEffect(() => {
    const refreshAfterDraftSave = (event: Event) => {
      const kind = (event as CustomEvent<{ kind?: "expert" | "team" }>).detail?.kind;
      setExpertSection("mine");
      setMyExpertSection(kind === "team" ? "teams" : "experts");
    };
    window.addEventListener(EXPERT_DRAFT_SAVED_EVENT, refreshAfterDraftSave);
    return () => window.removeEventListener(EXPERT_DRAFT_SAVED_EVENT, refreshAfterDraftSave);
  }, []);
  const [configuringId, setConfiguringId] = useState<string | null>(null);
  const [configDraft, setConfigDraft] = useState<Record<string, string>>({});
  // 详情抽屉选中（点击整卡打开）。
  const [detailManifest, setDetailManifest] = useState<PluginManifest | null>(
    null,
  );
  // MCP 型连接器（无 provider 的 connector）启动配置草稿（统一 JSON 输入）
  const [mcpDraft, setMcpDraft] = useState("");
  const [mcpDraftError, setMcpDraftError] = useState<string | null>(null);
  // 配置面板的连接模式分段（仅视觉：Remote = http / Stdio = 子进程）。
  // 点击切换会把草稿换成对应模式的空骨架，底层仍是 JSON，不改变解析链路。
  const [mcpMode, setMcpMode] = useState<"stdio" | "http">("stdio");
  // 当前已连接的 MCP 服务器（内存态，来自 mcp.ts）
  const [connectedList, setConnectedList] = useState(() =>
    listConnectedMcpServers(),
  );
  // 连接失败的错误提示（卡片上展示）
  const [mcpError, setMcpError] = useState<{
    connectorId: string;
    message: string;
  } | null>(null);
  // 正在拉起中的连接器 id。
  // 拉起要 spawn 子进程 / 走完整 HTTP 握手（initialize + tools/list），慢的时候数秒无反馈，
  // 用户会以为按钮没点上而反复点 —— 因此必须有「连接中」中间态把按钮锁住。
  // 用 id 而不是布尔值：列表里同时只可能有一个连接在飞，但卡片是复用的，
  // 布尔值会让所有卡片一起变灰。
  const [mcpConnectingId, setMcpConnectingId] = useState<string | null>(null);
  // 信任门：待用户确认信任的 MCP 连接器（WorkBuddy 式「配置完不自动激活」）
  const [trustPromptId, setTrustPromptId] = useState<string | null>(null);
  // 一级分类切换时联动来源：技能 → SkillHub，连接器 → 远程连接器，专家 → 我的专家，其他 → 本地。
  // 受控模式下 source 由父组件持有，本组件只读不写，kind 变化后的联动也由父组件
  // （MainChatView）监听 `kind` 调 onSourceChange 完成；这里保留非受控分支保
  // CreateProjectDialog 等调用方的向后兼容。
  useEffect(() => {
    if (isSourceControlled) return;
    setInternalSource(
      kind === "skill"
        ? "skillhub"
        : kind === "connector"
          ? "connectors"
          : kind === "expert"
            ? "my"
            : "local",
    );
  }, [kind, isSourceControlled]);

  const allPlugins = useMemo(() => {
    // 本地列表 = 已安装/内置；不再混入 MARKETPLACE_PLUGINS 静态示例（2026-09-01 移除）。
    const list = pluginRegistry.list({ kind, query });
    // 内置工具是 Omni 自带能力，无需在扩展中心作为插件展示/管理，故从「工具」tab 隐藏。
    if (kind === "tool")
      return list.filter((m) => !pluginRegistry.isBuiltin(m.id));
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, query, refreshKey]);

  // SkillHub / 技能套件浏览界面只在「技能」一级分类下出现；远程连接器只在「连接器」下出现。
  const showSkillhub = source === "skillhub" && kind === "skill";
  const showSuites = source === "suites" && kind === "skill";
  const showConnectorhub = source === "connectors" && kind === "skill";
  // 外部目录提供专家与专家团两个入口；我的专家是独立页面，进入后收起外层导航。
  const showMyExperts = kind === "expert";
  // 「我的技能」：用户已安装/内置的本地技能（不混入 SkillHub/技能套件），按用户要求不分类、一栏通览。
  const showMySkills = source === "local" && kind === "skill";

  // 「我的技能」tab 下的批量管理模式：toggle 切换，多选删除已安装技能（2026-09-01）
  const [batchMode, setBatchMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  // 通用确认对话框：danger 操作（尤其是批量卸载、无撤销的破坏性动作）
  // 必须二次确认，避免误触。confirm 中点击取消则不执行；点击确认才执行
  // onConfirm。state 同时承载文案与回调，让调用方写一段配置而非重复模板。
  const [confirmDialog, setConfirmDialog] = useState<{
    title: string;
    message: string;
    danger: boolean;
    confirmLabel?: string;
    onConfirm: () => void;
  } | null>(null);
  const confirmDialogRef = useRef<HTMLDivElement>(null);
  useDialogFocus(confirmDialogRef, Boolean(confirmDialog));
  // MCP 工具列表弹窗：点击已连接连接器的「X 工具」徽标查看暴露的工具。
  const [toolsDialog, setToolsDialog] = useState<{
    connectorId: string;
    connectorName: string;
    tools: McpToolInfo[];
    loading: boolean;
    error?: string;
  } | null>(null);
  const toolsDialogRef = useRef<HTMLDivElement>(null);
  useDialogFocus(toolsDialogRef, Boolean(toolsDialog));
  // 离开「我的技能」时清理批量状态，避免回到「我的技能」时残留选择
  useEffect(() => {
    if (!showMySkills && (batchMode || selectedIds.size > 0)) {
      setBatchMode(false);
      setSelectedIds(new Set());
    }
  }, [showMySkills, batchMode, selectedIds.size]);
  // 「我的技能」tab 自动展开搜索框（让 placeholder「搜索已安装的技能」立即可见）
  useEffect(() => {
    if (mainView && showMySkills && !searchExpanded) setSearchExpanded(true);
  }, [mainView, showMySkills, searchExpanded]);

  // 已安装的 SkillHub 技能套件（id → skillset slug）；子技能收进套件卡片内。
  const skillsetSlugs = useMemo(() => collectSkillsetSlugs(), [refreshKey]);

  // 属于这些已安装技能套件的子技能 id：在「我的技能」里不单独平铺。
  // 「我的技能」在批量模式下不过滤 —— 那个场景要逐项勾选/卸载，
  // 隐藏项会让用户以为技能不见了。
  const skillsetChildIds = useMemo(
    () => collectSkillsetChildIds(skillsetSlugs.values()),
    [skillsetSlugs],
  );
  const hideSkillsetChildren = showMySkills && !batchMode;

  // 历史回填：本字段引入之前装的子技能没有归属记录，会一直散在平铺列表里。
  // 这里对已安装的套件各拉一次详情，把已装的子技能补上归属（best-effort，
  // 每个套件每会话只试一次，见 repairSkillsetChildLinks）。只有真的补上了才刷新，
  // 否则会把订阅者推进无限重渲染。
  useEffect(() => {
    let cancelled = false;
    void repairSkillsetChildLinks([...skillsetSlugs.values()]).then((changed) => {
      if (changed && !cancelled) setRefreshKey((current) => current + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [skillsetSlugs]);

  const filteredPlugins = useMemo(() => {
    // 「我的技能」按用户要求不分类、一栏通览，跳过 category 过滤。
    const list =
      showMySkills || category === "全部"
        ? allPlugins
        : allPlugins.filter((m) => m.category === category);
    // 子技能只在套件卡片内出现，避免与所属技能套件重复展示。
    return hideSkillsetChildren
      ? list.filter((m) => !skillsetChildIds.has(m.id))
      : list;
  }, [allPlugins, category, showMySkills, hideSkillsetChildren, skillsetChildIds]);

  /** 工具按功能分组（用于「工具」tab 下按会话/文件/Git/导出等分块展示）。 */
  const groupedTools = useMemo(() => {
    if (kind !== "tool") return [];
    const map = new Map<string, PluginManifest[]>();
    for (const m of filteredPlugins) {
      const group = m.group || "其他";
      if (!map.has(group)) map.set(group, []);
      map.get(group)!.push(m);
    }
    const entries = Array.from(map.entries());
    entries.sort((a, b) => {
      const idxA = TOOL_GROUP_ORDER.indexOf(a[0]);
      const idxB = TOOL_GROUP_ORDER.indexOf(b[0]);
      if (idxA !== -1 && idxB !== -1) return idxA - idxB;
      if (idxA !== -1) return -1;
      if (idxB !== -1) return 1;
      return a[0].localeCompare(b[0], "zh-CN");
    });
    return entries;
  }, [filteredPlugins, kind]);

  const stats = useMemo(() => pluginRegistry.stats(), [refreshKey]);
  const myExperts = useMemo(
    () => {
      const installedExperts = pluginRegistry
        .listInstalled()
        .map(({ entry }) => entry.manifest)
        .filter((manifest) => manifest.kind === "expert");
      // 内置顾问属于“我的专家”候选，不放在外部专家目录里。
      const builtinExperts = pluginRegistry.list({ kind: "expert" }).filter((manifest) => pluginRegistry.isBuiltin(manifest.id));
      const experts = new Map<string, PluginManifest>();
      for (const manifest of installedExperts) experts.set(manifest.id, manifest);
      for (const manifest of builtinExperts) experts.set(manifest.id, manifest);
      return [...experts.values()];
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [refreshKey],
  );
  const visibleWorkBuddyEntries = useMemo(() => {
    if (!workBuddyCatalog) return [];
    const targetType = expertSection === "teams" ? "team" : "agent";
    const normalizedQuery = query.trim().toLocaleLowerCase();
    return workBuddyCatalog.experts.filter((entry) => {
      if (entry.expertType !== targetType) return false;
      if (workBuddyCatalogCategory !== "全部" && entry.categoryId !== workBuddyCatalogCategory) return false;
      if (!normalizedQuery) return true;
      return [entry.name, entry.profession, entry.description, entry.plugin]
        .some((value) => value.toLocaleLowerCase().includes(normalizedQuery));
    });
  }, [workBuddyCatalog, expertSection, workBuddyCatalogCategory, query]);

  const emptyInfo = useMemo(() => {
    switch (kind) {
      case "skill":
        return {
          icon: SkillIcon,
          title: "没有找到匹配的技能",
          hint: "试试其他关键词，或切换到「SkillHub 实时」发现更多技能",
        };
      case "connector":
        return {
          icon: Cable,
          title: "没有找到匹配的连接器",
          hint: onAddMcp
            ? "试试其他关键词，或点击右上角「新增 MCP」添加自定义连接器"
            : "试试其他关键词，或从「远程技能」浏览更多技能",
        };
      case "expert":
        return {
          icon: ExpertIcon,
          title: "没有找到匹配的专家",
          hint: onCreateExpert
            ? "试试其他关键词，或用「对话制作」创建专家或专家团"
            : "试试其他关键词",
        };
      default:
        return {
          icon: Puzzle,
          title: "没有找到匹配的插件",
          hint: "试试其他关键词，或从本地/远程导入 SKILL.md",
        };
    }
  }, [kind, onAddMcp, onCreateExpert]);

  // 数据迁移（2026-09-01 启动 effect）：为「我的技能」tab 内已安装但缺 icon 的
  // SkillHub 来源技能按 slug 拉一次 SkillHub summary，补全 iconUrl/author/category。
  // 老版本 installSkillhubSkill 没合并 summary.iconUrl 字段，已存在的技能
  // manifest.icon 为 undefined；本次迁移只动 kind === "skill" 且 source 标记
  // 为 SkillHub 的项，其它来源（本地导入、内置、用户自建）一律跳过。
  const migratedIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!showMySkills) return;
    const candidates = pluginRegistry
      .listInstalled()
      .filter(({ id, entry }) => {
        if (migratedIdsRef.current.has(id)) return false;
        const m = entry.manifest;
        const source = entry.source;
        return (
          m.kind === "skill" &&
          !m.icon &&
          (m.sourceUrl ?? "").includes("skillhub.cn") &&
          source.type === "marketplace" &&
          source.repository.startsWith("skillhub/")
        );
      });
    if (candidates.length === 0) return;

    let cancelled = false;
    (async () => {
      for (const { id, entry } of candidates) {
        migratedIdsRef.current.add(id); // 先标记，避免 effect 多次触发重复拉
        const source = entry.source;
        if (source.type !== "marketplace") continue;
        const parts = id.split("/");
        const slug = parts[parts.length - 1] ?? id;
        try {
          const list = await listSkillhubSkills({ query: slug, limit: 20 });
          if (cancelled) return;
          const summary = list.find((s) => s.slug === slug) ?? list[0];
          if (!summary) continue;
          const patched: PluginManifest = {
            ...entry.manifest,
            icon: entry.manifest.icon || summary.iconUrl,
            author: entry.manifest.author || summary.ownerName,
            category:
              entry.manifest.category ||
              (summary.category
                ? mapSkillhubCategory(summary.category)
                : undefined),
          };
          pluginRegistry.install(patched, source);
          setRefreshKey((current) => current + 1);
        } catch (e) {
          // 拉取失败不抛，保留技能占位图标，下一次启动再试
          if (!cancelled) {
            // eslint-disable-next-line no-console
            console.warn(`SkillHub icon migration failed for ${slug}:`, e);
          }
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // 只在 showMySkills 首次切到 true 时跑一次（migratedIdsRef 防重）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showMySkills]);

  const handleInstall = useCallback((manifest: PluginManifest) => {
    pluginRegistry.install(manifest, {
      type: "marketplace",
      repository: `skillhub/${manifest.id}`,
    });
    expertDraftRegistry.removeExpert(manifest.id);
    setRefreshKey((current) => current + 1);
  }, []);

  const confirmPublishExpert = useCallback((manifest: PluginManifest) => {
    const callableSkillIds = new Set(
      pluginRegistry.listEnabledSkills()
        .filter((skill) => isModelInvocable(skill.invocation) && Boolean((skill.systemPrompt ?? skill.body)?.trim()))
        .map((skill) => skill.id),
    );
    const unavailableSkills = (manifest.defaultSkillIds ?? []).filter((id) => !callableSkillIds.has(id));
    if (unavailableSkills.length > 0) {
      setConfirmDialog({
        title: "专家技能依赖不可用",
        message: `「${manifest.name}」绑定的技能当前未安装、未启用或不能由模型调用：${unavailableSkills.join("、")}。请编辑草稿后移除或替换这些技能，再发布。`,
        danger: false,
        confirmLabel: "知道了",
        onConfirm: () => undefined,
      });
      return;
    }
    setConfirmDialog({
      title: "发布并安装专家？",
      message: `发布后「${manifest.name}」将进入可用专家列表，并可用于对话和 Agent 委派。`,
      danger: false,
      confirmLabel: "发布并安装",
      onConfirm: () => {
        pluginRegistry.install(manifest, { type: "local", path: "expert-created" });
        expertDraftRegistry.removeExpert(manifest.id);
        setRefreshKey((current) => current + 1);
      },
    });
  }, []);

  const confirmPublishTeam = useCallback((team: ExpertTeam) => {
    const enabledExpertIds = new Set(pluginRegistry.listExperts().map((expert) => expert.id));
    const unavailableMembers = team.members.filter((member) => !enabledExpertIds.has(member.expertId));
    const hasActiveRun = expertTeamRegistry.listRuns(team.id).some((run) => run.status === "provisioning" || run.status === "running");
    const cannotPublish = unavailableMembers.length > 0 || hasActiveRun;
    setConfirmDialog({
      title: "发布并安装专家团？",
      message: unavailableMembers.length > 0
        ? `无法发布「${team.name}」：成员专家 ${unavailableMembers.map((member) => member.name).join("、")} 尚未安装或已停用。请先发布并启用这些专家。`
        : hasActiveRun
          ? `专家团「${team.name}」当前仍有协作运行，完成或中断后再发布更新。`
        : `发布后「${team.name}」将进入可用专家团列表，可在新对话中选择并运行。`,
      danger: false,
      confirmLabel: cannotPublish ? "知道了" : "发布并安装",
      onConfirm: () => {
        if (cannotPublish) return;
        expertTeamRegistry.save(team);
        expertDraftRegistry.removeTeam(team.id);
        setMyExpertSection("teams");
      },
    });
  }, []);

  /** 卸载非内置插件：
   *  - skill 走 uninstallSkillhubSkill（删 ~/.dsh/skills/<slug> + 移注册表），
   *    Rust 失败兜底仅移注册表；
   *  - expert / tool / connector 没有磁盘目录，仅 pluginRegistry.uninstall
   *    即可（不调 Rust 命令，避免 Rust 端找不到目录抛错）。 */
  const handleUninstall = useCallback(async (manifest: PluginManifest) => {
    const parts = manifest.id.split("/");
    const slug = parts[parts.length - 1] ?? manifest.id;
    const namespace =
      parts.length > 1 ? parts.slice(0, -1).join("/") : undefined;
    if (manifest.kind === "skill") {
      try {
        await uninstallSkillhubSkill(slug, namespace);
      } catch {
        pluginRegistry.uninstall(manifest.id);
      }
      setRefreshKey((current) => current + 1);
    } else {
      if (manifest.kind === "connector") await revokeConnectorTrust(manifest);
      pluginRegistry.uninstall(manifest.id);
      if (manifest.kind === "expert") expertLibraryRegistry.removeInstalledId(manifest.id);
      setRefreshKey((current) => current + 1);
    }
  }, []);

  const handleUninstallCustomExpert = useCallback((manifest: PluginManifest) => {
    // 卸载保留自建专家档案，移回待发布区；删除才会永久清除此档案。
    expertDraftRegistry.saveExpert(manifest);
    pluginRegistry.uninstall(manifest.id);
    expertLibraryRegistry.removeInstalledId(manifest.id);
    setDetailManifest(null);
    setRefreshKey((current) => current + 1);
  }, []);

  const confirmDeleteExpert = useCallback((manifest: PluginManifest) => {
    setConfirmDialog({
      title: "删除自建专家？",
      message: `删除后「${manifest.name}」将从我的专家中移除，且需要重新制作才能恢复。已有对话记录不会受影响。`,
      danger: true,
      confirmLabel: "删除专家",
      onConfirm: () => {
        pluginRegistry.uninstall(manifest.id);
        expertDraftRegistry.removeExpert(manifest.id);
        expertLibraryRegistry.removeInstalledId(manifest.id);
        setDetailManifest(null);
        setRefreshKey((current) => current + 1);
      },
    });
  }, []);

  /** 切换/设置单张卡的选中状态（在 batchMode 下被整卡 onClick 调用）。 */
  const toggleSelected = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const isInstalled = (id: string) => {
    if (pluginRegistry.isInstalled(id)) return true;
    const manifest = pluginRegistry.getManifest(id);
    return Boolean(pluginRegistry.isBuiltin(id) && manifest?.kind !== "expert");
  };

  /** 切换技能启用状态：内置项固定 enabled=true 不允许关闭（保护内置基础栈）。 */
  const handleToggleEnabled = useCallback(
    (manifest: PluginManifest, next: boolean) => {
      if (pluginRegistry.isBuiltin(manifest.id)) return;
      const update = async () => {
        if (manifest.kind === "connector" && !next) {
          await disableMcpConnector(manifest.id);
        } else {
          pluginRegistry.setEnabled(manifest.id, next);
        }
        setRefreshKey((current) => current + 1);
      };
      void update();
    },
    [],
  );

  /** 顶部 batch toolbar 用的「全局」actions：对所有可见非内置项生效（不需要先选中）。
   *  selectedIds 仍清空，因为顶部操作后选中状态无意义了。 */
  const handleBatchAllSetEnabled = useCallback(
    (next: boolean) => {
      const targets = filteredPlugins.filter(
        (m) => !pluginRegistry.isBuiltin(m.id),
      );
      void (async () => {
        for (const m of targets) {
          if (m.kind === "connector" && !next) {
            await disableMcpConnector(m.id);
          } else {
            pluginRegistry.setEnabled(m.id, next);
          }
        }
        if (targets.length > 0) {
          setRefreshKey((current) => current + 1);
          setSelectedIds(new Set());
        }
      })();
    },
    [filteredPlugins],
  );
  const handleBatchAllUninstall = useCallback(() => {
    const targets = filteredPlugins.filter(
      (m) => !pluginRegistry.isBuiltin(m.id),
    );
    if (targets.length === 0) return;
    for (const m of targets) handleUninstall(m);
    setSelectedIds(new Set());
    setBatchMode(false);
  }, [filteredPlugins, handleUninstall]);
  // MCP 型连接器：kind=connector 且无 provider（无 provider 即本机 MCP 服务器，
  // 走 command/args/env 启动配置；模型统一在「模型设置」配置，不在此作为卡片管理）。
  const isMcpConnector = (manifest: PluginManifest) =>
    manifest.kind === "connector" && !manifest.provider;

  const refreshConnected = useCallback(() => {
    setConnectedList(listConnectedMcpServers());
  }, []);

  useEffect(() => {
    refreshConnected();
  }, [refreshKey, refreshConnected]);

  const openConfig = useCallback((manifest: PluginManifest) => {
    const existing = (pluginRegistry.getConnectorConfig(manifest.id) ??
      {}) as Record<string, unknown>;
    const draft: Record<string, string> = {};
    for (const field of manifest.configFields ?? []) {
      const value = existing[field.id];
      draft[field.id] = value == null ? "" : String(value);
    }
    setConfigDraft(draft);
    if (isMcpConnector(manifest)) {
      const url = String(existing.url ?? "").trim();
      const command = String(existing.command ?? "").trim();
      // 优先回显新增/上次保存时的原始 JSON，保证打开配置与填写时完全一致
      // （parseMcpJson 会归一化并丢弃 mcpServers 包装、字段顺序等，不能丢原始输入）。
      const rawJson =
        typeof existing.rawJson === "string"
          ? existing.rawJson.trim()
          : "";
      let jsonText: string;
      if (rawJson) {
        jsonText = rawJson;
      } else if (url) {
        const headers =
          existing.headers && typeof existing.headers === "object"
            ? (existing.headers as Record<string, unknown>)
            : {};
        const configJson: Record<string, unknown> = { url };
        if (Object.keys(headers).length > 0) configJson.headers = headers;
        jsonText = JSON.stringify(configJson, null, 2);
      } else if (command) {
        const args = Array.isArray(existing.args)
          ? (existing.args as unknown[]).map(String)
          : [];
        const env =
          existing.env && typeof existing.env === "object"
            ? (existing.env as Record<string, unknown>)
            : {};
        const configJson: Record<string, unknown> = { command };
        if (args.length > 0) configJson.args = args;
        if (Object.keys(env).length > 0) configJson.env = env;
        jsonText = JSON.stringify(configJson, null, 2);
      } else {
        // 未配置过 command/url 时用高频服务模板预填
        const template = getMcpCommandTemplate(manifest.id);
        const configJson: Record<string, unknown> = template
          ? { command: template.command }
          : { command: "" };
        if (template && template.args.trim())
          configJson.args = template.args.trim().split(/\s+/);
        if (template && template.env.trim()) {
          const env: Record<string, string> = {};
          for (const line of template.env.split("\n")) {
            const trimmed = line.trim();
            const eq = trimmed.indexOf("=");
            if (eq > 0) env[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
          }
          if (Object.keys(env).length > 0) configJson.env = env;
        }
        jsonText = JSON.stringify(configJson, null, 2);
      }
      setMcpDraft(jsonText);
      // 已有 url → Remote(http) 模式；否则 Stdio 模式（默认骨架）。
      setMcpMode(url ? "http" : "stdio");
    }
    setMcpDraftError(null);
    setConfiguringId(manifest.id);
  }, []);

  // 切换连接模式分段：把草稿替换为对应模式的空骨架模板。
  // 内部仍是 JSON 文本，不改变 parseMcpJson 解析链路。
  const switchMcpMode = useCallback((mode: "stdio" | "http") => {
    if (mode === mcpMode) return;
    setMcpMode(mode);
    const skeleton =
      mode === "http"
        ? { url: "", headers: {} }
        : { command: "", args: [], env: {} };
    const text = JSON.stringify(skeleton, null, 2);
    setMcpDraft(text);
    setMcpDraftError(null);
  }, [mcpMode]);

  const updateDraft = useCallback((id: string, value: string) => {
    setConfigDraft((current) => ({ ...current, [id]: value }));
  }, []);

  const updateMcpDraft = useCallback((value: string) => {
    setMcpDraft(value);
    if (!value.trim()) {
      setMcpDraftError(null);
      return;
    }
    const result = parseMcpJson(value);
    setMcpDraftError("error" in result ? result.error : null);
  }, []);

  const saveConfig = useCallback(
    async (manifest: PluginManifest) => {
      const values: Record<string, unknown> = {};
      for (const field of manifest.configFields ?? []) {
        const raw = configDraft[field.id];
        if (raw === undefined || raw === "") continue;
        values[field.id] = field.type === "number" ? Number(raw) : raw;
      }
      if (isMcpConnector(manifest)) {
        const jsonText = mcpDraft.trim();
        if (!jsonText) {
          setMcpDraftError("配置不能为空");
          return;
        }
        const parsed = parseMcpJson(jsonText);
        if ("error" in parsed) {
          setMcpDraftError(parsed.error);
          return;
        }

        // 写入解析后的配置，并清理旧配置中可能冲突的字段
        if (parsed.type === "http") {
          values.url = parsed.url;
          values.headers = parsed.headers;
          delete values.command;
          delete values.args;
          delete values.env;
        } else {
          values.command = parsed.command;
          values.args = parsed.args;
          values.env = parsed.env;
          delete values.url;
          delete values.headers;
        }

        // 启动命令/远程地址变更 → 重置信任态。新的配置可能指向完全不同的
        // 服务器（比如从只读的文件服务器换成能执行 shell 的服务器），必须让
        // 用户重新确认一次，不能沿用旧信任。
        const prev = pluginRegistry.getConnectorConfig(manifest.id) ?? {};
        const prevUrl = String(prev.url ?? "").trim();
        const prevCommand = String(prev.command ?? "").trim();
        const configChanged =
          parsed.type === "http"
            ? prevUrl !== parsed.url ||
              JSON.stringify(prev.headers ?? {}) !==
                JSON.stringify(parsed.headers)
            : prevCommand !== parsed.command ||
              JSON.stringify(Array.isArray(prev.args) ? prev.args : []) !==
                JSON.stringify(parsed.args);
        if (configChanged) {
          await revokeConnectorTrust(manifest);
        }
      }
      // 同步保存原始 JSON 草稿，保证下次打开配置与本次编辑完全一致
      // （parseMcpJson 只存归一化字段，会丢失 mcpServers 包装 / 字段顺序）。
      values.rawJson = mcpDraft.trim();
      pluginRegistry.setConnectorConfig(manifest.id, values);
      setConfiguringId(null);
      setMcpDraftError(null);
      setRefreshKey((current) => current + 1);
      // MCP 型连接器：已信任 → 立即拉起；未信任 → 只弹信任确认，不自动激活。
      if (isMcpConnector(manifest)) {
        const hasLaunch =
          String(values.command ?? "").trim() ||
          String(values.url ?? "").trim();
        if (hasLaunch) {
          if (isConnectorTrusted(manifest)) {
            try {
              await ensureMcpConnector(manifest);
            } catch (error) {
              setMcpError({
                connectorId: manifest.id,
                message: error instanceof Error ? error.message : String(error),
              });
            }
          } else {
            setTrustPromptId(manifest.id);
          }
        }
      }
      refreshConnected();
    },
    [configDraft, mcpDraft, refreshConnected],
  );

  const handleConnect = useCallback(
    async (manifest: PluginManifest) => {
      const config = pluginRegistry.getConnectorConfig(manifest.id) ?? {};
      const hasLaunch =
        String(config.command ?? "").trim() ||
        String(config.url ?? "").trim();
      if (!hasLaunch) {
        openConfig(manifest);
        return;
      }
      setMcpError(null);
      // 信任门：未受信任的连接器先弹确认，不直接拉起子进程。
      if (!isConnectorTrusted(manifest)) {
        setTrustPromptId(manifest.id);
        return;
      }
      setMcpConnectingId(manifest.id);
      try {
        await ensureMcpConnector(manifest);
      } catch (error) {
        setMcpError({
          connectorId: manifest.id,
          message: error instanceof Error ? error.message : String(error),
        });
      } finally {
        setMcpConnectingId(null);
        refreshConnected();
      }
    },
    [openConfig, refreshConnected],
  );

  /** 信任弹窗里点「信任并连接」：写入信任态后再拉起服务器。 */
  const confirmTrust = useCallback(
    async (manifest: PluginManifest) => {
      setConnectorTrusted(manifest, true);
      setTrustPromptId(null);
      setMcpError(null);
      setRefreshKey((current) => current + 1);
      // 弹窗一关就没有任何反馈了，这里同样要进「连接中」态。
      setMcpConnectingId(manifest.id);
      try {
        await ensureMcpConnector(manifest);
      } catch (error) {
        setMcpError({
          connectorId: manifest.id,
          message: error instanceof Error ? error.message : String(error),
        });
      } finally {
        setMcpConnectingId(null);
        refreshConnected();
      }
    },
    [refreshConnected],
  );

  const handleDisconnect = useCallback(
    async (manifest: PluginManifest) => {
      await disconnectMcpConnector(manifest.id);
      refreshConnected();
    },
    [refreshConnected],
  );

  const handleShowTools = useCallback(
    async (manifest: PluginManifest) => {
      setToolsDialog({
        connectorId: manifest.id,
        connectorName: manifest.name,
        tools: [],
        loading: true,
      });
      try {
        const tools = await listMcpTools(manifest.id);
        setToolsDialog({
          connectorId: manifest.id,
          connectorName: manifest.name,
          tools,
          loading: false,
        });
      } catch (error) {
        setToolsDialog({
          connectorId: manifest.id,
          connectorName: manifest.name,
          tools: [],
          loading: false,
          error:
            error instanceof Error
              ? error.message
              : String(error ?? "获取工具列表失败"),
        });
      }
    },
    [],
  );

  const renderMarketplace = () => {
    /** 单张插件卡片渲染，被平铺列表与工具分组列表共用。 */
    const renderPluginCard = (manifest: PluginManifest) => {
      const installed = isInstalled(manifest.id);
      const mcpConnected = connectedList.find(
        (s) => s.connectorId === manifest.id,
      );
              const isBuiltin = pluginRegistry.isBuiltin(manifest.id);
      const inBatch = batchMode && showMySkills && !isBuiltin;
      // 已安装的技能套件在「我的技能」里渲染为可展开的套件卡片
      // （批量模式仍用普通卡片，避免干扰选择逻辑）。
      const skillsetSlug =
        showMySkills && !inBatch
          ? (skillsetSlugs.get(manifest.id) ?? null)
          : null;
      if (skillsetSlug) {
        return (
          <InstalledSkillsetCard
            key={manifest.id}
            manifest={manifest}
            slug={skillsetSlug}
            enabled={pluginRegistry.isEnabled(manifest.id)}
            isBuiltin={isBuiltin}
            onToggleEnabled={(next) => handleToggleEnabled(manifest, next)}
            onChanged={() => setRefreshKey((current) => current + 1)}
          />
        );
      }
      const isSelected = inBatch && selectedIds.has(manifest.id);
      const enabled = pluginRegistry.isEnabled(manifest.id);
      // 连接器卡片走紧凑布局；专家预设的项目操作放在详情中，卡片保持统一高度。
      const compactClass = manifest.kind === "connector" ? " plugin-card--compact" : "";
      const cardClass =
        (inBatch
          ? `plugin-card plugin-card--batch ${isSelected ? "plugin-card--batch-selected" : ""} ${enabled || isBuiltin ? "" : "plugin-card--disabled"}`
                  : `plugin-card plugin-card--clickable ${
                      manifest.kind === "expert"
                        ? ""
                        : enabled || isBuiltin
                          ? ""
                          : "plugin-card--disabled"
                    }`
        ).trim() + compactClass;
      const cardRole: "button" | "checkbox" = inBatch ? "checkbox" : "button";
      return (
        <div
          key={manifest.id}
          className={cardClass}
          role={cardRole}
          aria-checked={inBatch ? isSelected : undefined}
          tabIndex={0}
          onClick={
            inBatch ? () => toggleSelected(manifest.id) : () => setDetailManifest(manifest)
          }
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              if (inBatch) toggleSelected(manifest.id);
              else setDetailManifest(manifest);
            }
          }}
          aria-label={
            inBatch
              ? `${isSelected ? "取消选中" : "选中"} ${manifest.name}`
              : `${manifest.name} 详情`
          }
        >
          <div className="plugin-card__header">
            <div className="plugin-card__icon">
              {inBatch ? (
                <span
                  className={`plugin-card__batch-checkbox ${isSelected ? "plugin-card__batch-checkbox--checked" : ""}`}
                  aria-hidden="true"
                >
                  {isSelected ? <Check size={14} strokeWidth={1.8} /> : null}
                </span>
              ) : (
                renderPluginIcon(manifest)
              )}
            </div>
            <div className="plugin-card__main">
              <div className="plugin-card__title-row">
                <h3 title={manifest.name}>{manifest.name}</h3>
                {showMySkills && (
                  <div
                    className="plugin-card__enable"
                    onClick={(e) => e.stopPropagation()}
                    title={
                      isBuiltin
                        ? "内置项始终启用，不可关闭"
                        : enabled
                          ? "点击关闭"
                          : "点击开启"
                    }
                  >
                    <OmniSwitch
                      checked={enabled}
                      disabled={isBuiltin}
                      onChange={(next) =>
                        void handleToggleEnabled(manifest, next)
                      }
                      ariaLabel={
                        isBuiltin
                          ? `${manifest.name}（内置项不可关闭）`
                          : `${enabled ? "关闭" : "开启"} ${manifest.name}`
                      }
                    />
                  </div>
                )}
              </div>
              <p
                className="plugin-card__description"
                title={manifest.description}
              >
                {manifest.description}
              </p>
              {manifest.tags && manifest.tags.length > 0 && (
                <div className="plugin-card__tags">
                  {manifest.tags.map((tag) => (
                    <span key={tag} className="plugin-card__tag">
                      {tag}
                    </span>
                  ))}
                </div>
              )}
              <div className="plugin-card__meta">
                <span>{getPluginAuthorLabel(manifest)}</span>
                {manifest.category && <span>· {manifest.category}</span>}
                {!isBuiltin && <span>· v{manifest.version}</span>}
              </div>
            </div>
          </div>
          {/* 专家安装、卸载和删除统一收纳到详情抽屉；连接器保留即时状态操作。 */}
          {manifest.kind === "connector" && (
            <div
              className="plugin-card__actions"
              onClick={(e) => e.stopPropagation()}
            >
              {inBatch ? (
                isBuiltin ? (
                  <span className="plugin-card__connected">
                    <span className="plugin-card__connected-dot" />
                    <span>内置</span>
                  </span>
                ) : (
                  <button
                    type="button"
                    className={
                      isSelected
                        ? "plugin-card__button plugin-card__button--danger"
                        : "plugin-card__button plugin-card__button--secondary"
                    }
                    onClick={() => toggleSelected(manifest.id)}
                    aria-label={
                      isSelected
                        ? `取消选中 ${manifest.name}`
                        : `选中 ${manifest.name}`
                    }
                  >
                    {isSelected ? <Check size={14} strokeWidth={1.8} /> : null}
                    <span>{isSelected ? "已选中" : "选择"}</span>
                  </button>
                )
              ) : manifest.kind === "connector" ? (
                <>
                  <button
                    type="button"
                    className="plugin-card__button plugin-card__button--secondary"
                    onClick={(e) => {
                      e.stopPropagation();
                      openConfig(manifest);
                    }}
                  >
                    <Settings size={14} strokeWidth={1.8} />
                    <span>配置</span>
                  </button>
                  {!installed ? (
                    <button
                      type="button"
                      className="plugin-card__button plugin-card__button--primary"
                      onClick={() => handleInstall(manifest)}
                    >
                      <Download size={14} strokeWidth={1.8} />
                      <span>安装</span>
                    </button>
                  ) : isMcpConnector(manifest) ? (
                    mcpConnected ? (
                      <>
                        <button
                          type="button"
                          className="plugin-card__connected plugin-card__connected--clickable"
                          title={`已连接 · 暴露 ${mcpConnected.toolCount} 个工具，点击查看详情`}
                          onClick={() => void handleShowTools(manifest)}
                        >
                          <span className="plugin-card__connected-dot" />
                          <span>{mcpConnected.toolCount} 工具</span>
                        </button>
                        <button
                          type="button"
                          className="plugin-card__button plugin-card__button--secondary"
                          onClick={() => void handleDisconnect(manifest)}
                        >
                          <Unplug size={14} strokeWidth={1.8} />
                          <span>断开</span>
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className={
                          isConnectorTrusted(manifest)
                            ? "plugin-card__button plugin-card__button--primary"
                            : "plugin-card__button plugin-card__button--trust"
                        }
                        onClick={() => void handleConnect(manifest)}
                        disabled={mcpConnectingId === manifest.id}
                        aria-busy={mcpConnectingId === manifest.id}
                        title={
                          mcpConnectingId === manifest.id
                            ? "正在连接，请稍候…"
                            : isConnectorTrusted(manifest)
                              ? "启动该 MCP 服务器，并将其工具注入 AI 对话"
                              : "该连接器尚未获得信任，点击后需确认信任才会启动"
                        }
                      >
                        {mcpConnectingId === manifest.id ? (
                          <Loader2 size={14} strokeWidth={1.8} className="spin" />
                        ) : isConnectorTrusted(manifest) ? (
                          <PlugZap size={14} strokeWidth={1.8} />
                        ) : (
                          <ShieldAlert size={14} strokeWidth={1.8} />
                        )}
                        <span>
                          {mcpConnectingId === manifest.id
                            ? "连接中…"
                            : isConnectorTrusted(manifest)
                              ? "连接"
                              : "信任并连接"}
                        </span>
                      </button>
                    )
                  ) : null}
                </>
              ) : installed && !pluginRegistry.isBuiltin(manifest.id) ? (
                <button
                  type="button"
                  className="plugin-card__button plugin-card__button--danger"
                  onClick={() => handleUninstall(manifest)}
                  title="卸载并删除此插件"
                >
                  <Trash2 size={14} strokeWidth={1.8} />
                  <span>删除</span>
                </button>
              ) : installed ? (
                <button
                  type="button"
                  className="plugin-card__button plugin-card__button--installed"
                  disabled
                >
                  <Star size={14} strokeWidth={1.8} />
                  <span>已安装</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="plugin-card__button plugin-card__button--primary"
                  onClick={() => handleInstall(manifest)}
                >
                  <Download size={14} strokeWidth={1.8} />
                  <span>安装</span>
                </button>
              )}
            </div>
          )}
          {trustPromptId === manifest.id &&
            (() => {
              const info = getMcpTrustInfo(manifest);
              return (
                <div
                  className="plugin-card__trust-prompt"
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="plugin-card__trust-head">
                    <ShieldAlert size={15} strokeWidth={1.8} />
                    <span>信任「{manifest.name}」？</span>
                  </div>
                  <p className="plugin-card__trust-warn">
                    该连接器会暴露 MCP 工具给 AI 直接调用，
                    <strong>
                      不受 Omni 内置工具权限（只读 / 写入白名单）约束
                    </strong>
                    。请确认你信任它的来源与连接配置。
                  </p>
                  {info.type === "stdio" ? (
                    <>
                      <div className="plugin-card__trust-cmd">
                        <Terminal size={12} strokeWidth={1.8} />
                        <code>
                          {info.command}
                          {info.args.length > 0
                            ? ` ${info.args.join(" ")}`
                            : ""}
                        </code>
                      </div>
                      {info.envKeys.length > 0 && (
                        <div className="plugin-card__trust-env">
                          <span>环境变量</span>
                          {info.envKeys.map((key) => (
                            <code key={key}>{key}=••••</code>
                          ))}
                        </div>
                      )}
                    </>
                  ) : info.type === "http" ? (
                    <>
                      <div className="plugin-card__trust-cmd">
                        <Globe size={12} strokeWidth={1.8} />
                        <code>{info.url}</code>
                      </div>
                      {info.headerKeys.length > 0 && (
                        <div className="plugin-card__trust-env">
                          <span>请求头</span>
                          {info.headerKeys.map((key) => (
                            <code key={key}>{key}: ••••</code>
                          ))}
                        </div>
                      )}
                    </>
                  ) : null}
                  <div className="plugin-card__trust-actions">
                    <button
                      type="button"
                      className="plugin-card__button plugin-card__button--secondary"
                      onClick={() => setTrustPromptId(null)}
                    >
                      <span>取消</span>
                    </button>
                    <button
                      type="button"
                      className="plugin-card__button plugin-card__button--primary"
                      onClick={() => void confirmTrust(manifest)}
                    >
                      <ShieldCheck size={14} strokeWidth={1.8} />
                      <span>信任并连接</span>
                    </button>
                  </div>
                </div>
              );
            })()}
          {mcpError?.connectorId === manifest.id && (
            <div
              className="plugin-card__mcp-error"
              onClick={(e) => e.stopPropagation()}
            >
              <AlertTriangle size={13} strokeWidth={1.8} />
              <span>{mcpError.message}</span>
            </div>
          )}
          {configuringId === manifest.id &&
            ((manifest.configFields?.length ?? 0) > 0 ||
              isMcpConnector(manifest)) && (
              <div
                className="plugin-card__config"
                onClick={(e) => e.stopPropagation()}
              >
                {manifest.configFields?.map((field) => (
                  <label key={field.id} className="plugin-card__config-field">
                    <span>
                      {field.label}
                      {field.required ? " *" : ""}
                    </span>
                    {field.type === "boolean" ? (
                      <input
                        type="checkbox"
                        checked={configDraft[field.id] === "true"}
                        onChange={(event) =>
                          updateDraft(
                            field.id,
                            event.target.checked ? "true" : "false",
                          )
                        }
                      />
                    ) : field.type === "select" ? (
                      <select
                        value={configDraft[field.id] ?? ""}
                        onChange={(event) =>
                          updateDraft(field.id, event.target.value)
                        }
                      >
                        <option value="">
                          {field.placeholder ?? "请选择"}
                        </option>
                        {field.options?.map((option) => (
                          <option key={option.value} value={option.value}>
                            {option.label}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        type={
                          field.type === "password"
                            ? "password"
                            : field.type === "number"
                              ? "number"
                              : "text"
                        }
                        value={configDraft[field.id] ?? ""}
                        placeholder={field.placeholder}
                        onChange={(event) =>
                          updateDraft(field.id, event.target.value)
                        }
                      />
                    )}
                  </label>
                ))}
                {isMcpConnector(manifest) && (
                  <>
                    <div className="plugin-card__config-section">
                      <div
                        className="omni-mcp-seg"
                        role="tablist"
                        aria-label="连接模式"
                      >
                        <button
                          type="button"
                          role="tab"
                          aria-selected={mcpMode === "http"}
                          className={`omni-mcp-seg__btn ${
                            mcpMode === "http"
                              ? "omni-mcp-seg__btn--active"
                              : ""
                          }`}
                          onClick={() => switchMcpMode("http")}
                        >
                          Remote
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={mcpMode === "stdio"}
                          className={`omni-mcp-seg__btn ${
                            mcpMode === "stdio"
                              ? "omni-mcp-seg__btn--active"
                              : ""
                          }`}
                          onClick={() => switchMcpMode("stdio")}
                        >
                          Stdio
                        </button>
                      </div>
                      <span className="plugin-card__config-section-label">
                        MCP 启动配置（JSON）
                      </span>
                    </div>
                    <label className="plugin-card__config-field">
                      <span>配置 JSON *</span>
                      <textarea
                        className="omni-mcp-create-json"
                        value={mcpDraft}
                        onChange={(event) => updateMcpDraft(event.target.value)}
                        rows={10}
                        spellCheck={false}
                        placeholder='{
  "command": "npx",
  "args": ["-y", "@modelcontextprotocol/server-github"],
  "env": { "GITHUB_TOKEN": "ghp_xxxx" }
}

// 或远程 Streamable HTTP：
{
  "url": "https://api.example.com/mcp",
  "headers": { "Authorization": "Bearer xxx" }
}'
                      />
                    </label>
                    {mcpDraftError && (
                      <div className="omni-mcp-create-field__error">
                        {mcpDraftError}
                      </div>
                    )}
                  </>
                )}
                <div className="plugin-card__config-actions">
                  <button
                    type="button"
                    className="plugin-card__button plugin-card__button--secondary"
                    onClick={() => setConfiguringId(null)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="plugin-card__button plugin-card__button--primary"
                    onClick={() => saveConfig(manifest)}
                  >
                    保存
                  </button>
                </div>
              </div>
            )}
        </div>
      );
    };

    return (
      <div
        className={`plugin-marketplace ${embedded ? "plugin-marketplace--embedded" : ""} ${mainView ? "plugin-marketplace--main-view" : ""}`}
        role={embedded || mainView ? undefined : "dialog"}
        aria-modal={embedded || mainView ? undefined : "true"}
        aria-labelledby={
          embedded || mainView ? undefined : "plugin-marketplace-title"
        }
      >
        <div className="plugin-marketplace__header">
          {!mainView && (
            <>
              <div className="plugin-marketplace__title-row">
                <h2 id="plugin-marketplace-title">扩展中心</h2>
                {!embedded && (
                  <button
                    type="button"
                    className="plugin-marketplace__close"
                    onClick={onClose}
                    aria-label="关闭"
                  >
                    <X size={18} strokeWidth={1.8} />
                  </button>
                )}
              </div>
              <p className="plugin-marketplace__subtitle">
                参考 SkillHub / DeepSeek Harness，发现可安装的插件与技能
              </p>
            </>
          )}

          {!omitTopTabs && kind === "skill" && (
            <div
              className="plugin-marketplace__source-tabs"
              role="tablist"
              aria-label="技能来源"
            >
              <button
                type="button"
                role="tab"
                aria-selected={source === "local"}
                className={`plugin-marketplace__source-tab ${source === "local" ? "plugin-marketplace__source-tab--active" : ""}`}
                onClick={() => setSource("local")}
              >
                <LayoutTemplate size={14} strokeWidth={1.8} />
                <span>我的技能</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={source === "skillhub"}
                className={`plugin-marketplace__source-tab ${source === "skillhub" ? "plugin-marketplace__source-tab--active" : ""}`}
                onClick={() => setSource("skillhub")}
              >
                <ExpertIcon size={14} strokeWidth={1.8} />
                <span>SkillHub 实时</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={source === "suites"}
                className={`plugin-marketplace__source-tab ${source === "suites" ? "plugin-marketplace__source-tab--active" : ""}`}
                onClick={() => setSource("suites")}
              >
                <Package size={14} strokeWidth={1.8} />
                <span>技能套件</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={source === "connectors"}
                className={`plugin-marketplace__source-tab ${source === "connectors" ? "plugin-marketplace__source-tab--active" : ""}`}
                onClick={() => setSource("connectors")}
              >
                <Cable size={14} strokeWidth={1.8} />
                <span>远程技能</span>
              </button>
            </div>
          )}

          {!omitTopTabs && kind === "connector" && (
            <div
              className="plugin-marketplace__source-tabs"
              role="tablist"
              aria-label="连接器来源"
            >
              <button
                type="button"
                role="tab"
                aria-selected={source === "local"}
                className={`plugin-marketplace__source-tab ${source === "local" ? "plugin-marketplace__source-tab--active" : ""}`}
                onClick={() => setSource("local")}
              >
                <Settings size={14} strokeWidth={1.8} />
                <span>我的连接器</span>
              </button>
            </div>
          )}

          {showSkillhub ||
          showSuites ||
          showConnectorhub ||
          showMyExperts ? null : (
            <>
              {mainView ? (
                <>
                  <div className="plugin-marketplace__top-bar">
                    {showMySkills && (
                      <button
                        type="button"
                        className={`plugin-marketplace__batch-btn ${batchMode ? "plugin-marketplace__batch-btn--active" : ""}`}
                        onClick={() => {
                          setBatchMode((v) => !v);
                          setSelectedIds(new Set());
                        }}
                        aria-pressed={batchMode}
                        aria-label="批量管理"
                        title={
                          batchMode
                            ? "退出批量管理模式"
                            : "进入批量管理模式：多选并删除已安装技能"
                        }
                      >
                        <Eye size={14} strokeWidth={1.8} />
                        <span>批量管理</span>
                      </button>
                    )}
                    {!showMySkills && (
                      <div className="plugin-marketplace__category-tabs">
                        {PLUGIN_CATEGORIES.filter(
                          (c) =>
                            c === "全部" ||
                            allPlugins.some((m) => m.category === c),
                        ).map((c) => (
                          <button
                            key={c}
                            type="button"
                            className={`plugin-marketplace__category-tab ${category === c ? "plugin-marketplace__category-tab--active" : ""}`}
                            onClick={() => setCategory(c)}
                          >
                            {c}
                          </button>
                        ))}
                      </div>
                    )}

                    <div
                      className={`plugin-marketplace__search ${searchExpanded ? "plugin-marketplace__search--expanded" : ""}`}
                    >
                      {searchExpanded ? (
                        <>
                          <Search size={16} strokeWidth={1.8} />
                          <input
                            value={query}
                            onChange={(event) => setQuery(event.target.value)}
                            placeholder={
                              showMySkills
                                ? "搜索已安装的连接器"
                                : "搜索连接器..."
                            }
                            autoFocus
                          />
                          <button
                            type="button"
                            className="plugin-marketplace__search-close"
                            onClick={() => {
                              setQuery("");
                              setSearchExpanded(false);
                            }}
                            aria-label="清除搜索"
                          >
                            <X size={14} strokeWidth={1.8} />
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="plugin-marketplace__search-toggle"
                          onClick={() => setSearchExpanded(true)}
                          aria-label="展开搜索"
                          title="搜索"
                        >
                          <Search size={18} strokeWidth={1.8} />
                        </button>
                      )}
                    </div>

                    <div
                      className="plugin-marketplace__view-toggle"
                      role="group"
                      aria-label="视图布局"
                    >
                      <button
                        type="button"
                        className={
                          localViewMode === "grid"
                            ? "plugin-marketplace__icon-btn plugin-marketplace__icon-btn--active"
                            : "plugin-marketplace__icon-btn"
                        }
                        onClick={() => setLocalViewMode("grid")}
                        title="网格视图"
                        aria-label="网格视图"
                        aria-pressed={localViewMode === "grid"}
                      >
                        <LayoutGrid size={16} />
                      </button>
                      <button
                        type="button"
                        className={
                          localViewMode === "list"
                            ? "plugin-marketplace__icon-btn plugin-marketplace__icon-btn--active"
                            : "plugin-marketplace__icon-btn"
                        }
                        onClick={() => setLocalViewMode("list")}
                        title="列表视图"
                        aria-label="列表视图"
                        aria-pressed={localViewMode === "list"}
                      >
                        <LayoutList size={16} />
                      </button>
                    </div>

                    {kind === "connector" && onAddMcp && (
                      <button
                        type="button"
                        className="plugin-marketplace__add-mcp-btn"
                        onClick={onAddMcp}
                        title="新增自定义 MCP 连接器"
                      >
                        <Plus size={14} strokeWidth={1.8} />
                        <span>新增 MCP</span>
                      </button>
                    )}
                  </div>
                </>
              ) : (
                <>
                  <div className="plugin-marketplace__search">
                    <Search size={16} strokeWidth={1.8} />
                    <input
                      value={query}
                      onChange={(event) => setQuery(event.target.value)}
                      placeholder={
                        showMySkills
                          ? "搜索已安装的技能"
                          : "搜索插件、技能、专家..."
                      }
                    />
                    {query && (
                      <button
                        type="button"
                        className="plugin-marketplace__search-clear"
                        onClick={() => setQuery("")}
                        aria-label="清除搜索"
                      >
                        <X size={14} strokeWidth={1.8} />
                      </button>
                    )}
                  </div>

                  <div className="plugin-marketplace__kind-tabs">
                    {KIND_TABS.filter((tab) => tab.kind !== "tool").map(
                      (tab) => (
                        <button
                          key={tab.kind}
                          type="button"
                          className={`plugin-marketplace__kind-tab ${kind === tab.kind ? "plugin-marketplace__kind-tab--active" : ""}`}
                          onClick={() => setKind(tab.kind)}
                        >
                          <tab.icon size={14} strokeWidth={1.8} />
                          <span>{tab.label}</span>
                        </button>
                      ),
                    )}
                  </div>

                  {!showMySkills && (
                    <div className="plugin-marketplace__category-tabs">
                      {PLUGIN_CATEGORIES.filter(
                        (c) =>
                          c === "全部" ||
                          allPlugins.some((m) => m.category === c),
                      ).map((c) => (
                        <button
                          key={c}
                          type="button"
                          className={`plugin-marketplace__category-tab ${category === c ? "plugin-marketplace__category-tab--active" : ""}`}
                          onClick={() => setCategory(c)}
                        >
                          {c}
                        </button>
                      ))}
                    </div>
                  )}
                </>
              )}
            </>
          )}
        </div>

        <div className="plugin-marketplace__body">
          {showMySkills && batchMode && (
            <div
              className="plugin-marketplace__batch-top-bar"
              role="toolbar"
              aria-label="批量操作"
            >
              <div className="plugin-marketplace__batch-top-left">
                <span className="plugin-marketplace__batch-top-count">
                  已选 <strong>{selectedIds.size}</strong> 项
                </span>
                <button
                  type="button"
                  className="plugin-marketplace__batch-top-mini"
                  onClick={() => {
                    const selectable = filteredPlugins.filter(
                      (m) => !pluginRegistry.isBuiltin(m.id),
                    );
                    const allSelected =
                      selectable.length > 0 &&
                      selectable.every((m) => selectedIds.has(m.id));
                    if (allSelected) setSelectedIds(new Set());
                    else setSelectedIds(new Set(selectable.map((m) => m.id)));
                  }}
                >
                  {filteredPlugins
                    .filter((m) => !pluginRegistry.isBuiltin(m.id))
                    .every((m) => selectedIds.has(m.id))
                    ? "取消全选"
                    : "全选"}
                </button>
                <button
                  type="button"
                  className="plugin-marketplace__batch-top-mini"
                  disabled={selectedIds.size === 0}
                  onClick={() => setSelectedIds(new Set())}
                >
                  清空
                </button>
              </div>
              <div className="plugin-marketplace__batch-top-right">
                <button
                  type="button"
                  className="plugin-marketplace__batch-top-btn plugin-marketplace__batch-top-btn--primary"
                  onClick={() => handleBatchAllSetEnabled(true)}
                  title="开启所有非内置技能"
                >
                  <Power size={14} strokeWidth={1.8} />
                  <span>开启</span>
                </button>
                <button
                  type="button"
                  className="plugin-marketplace__batch-top-btn"
                  onClick={() => handleBatchAllSetEnabled(false)}
                  title="关闭所有非内置技能"
                >
                  <PowerOff size={14} strokeWidth={1.8} />
                  <span>关闭</span>
                </button>
                <button
                  type="button"
                  className="plugin-marketplace__batch-top-btn plugin-marketplace__batch-top-btn--danger"
                  onClick={() => {
                    const targets = filteredPlugins.filter(
                      (m) => !pluginRegistry.isBuiltin(m.id),
                    );
                    if (targets.length === 0) return;
                    setConfirmDialog({
                      title: "确认批量卸载",
                      message: `将卸载当前列表中全部 ${targets.length} 个已安装技能（含 SkillHub / 技能套件 / 工具 / 连接器 / 专家预设）。内置基础栈不受影响。此操作无法撤销，是否继续？`,
                      danger: true,
                      onConfirm: () => handleBatchAllUninstall(),
                    });
                  }}
                  title="卸载所有非内置技能"
                >
                  <Trash2 size={14} strokeWidth={1.8} />
                  <span>卸载</span>
                </button>
                <button
                  type="button"
                  className="plugin-marketplace__batch-top-btn"
                  onClick={() => {
                    setBatchMode(false);
                    setSelectedIds(new Set());
                  }}
                >
                  取消
                </button>
              </div>
            </div>
          )}
          {showSkillhub ? (
            <SkillhubBrowser />
          ) : showSuites ? (
            <SkillsetsBrowser />
          ) : showConnectorhub ? (
            <ConnectorhubBrowser />
          ) : showMyExperts ? (
            <div className="plugin-marketplace__my-experts">
              {expertSection !== "mine" ? (
                <div className="plugin-marketplace__expert-tabs" role="tablist" aria-label="专家类型">
                  {EXPERT_SECTION_TABS.map(({ value, label, Icon }, index) => (
                  <button
                    key={value}
                    type="button"
                    role="tab"
                    id={`${expertTabId}-${value}-tab`}
                    aria-selected={expertSection === value}
                    aria-controls={`${expertTabId}-${value}-panel`}
                    tabIndex={expertSection === value ? 0 : -1}
                    className={`plugin-marketplace__expert-tab${value === "mine" ? " plugin-marketplace__expert-tab--mine" : ""}${expertSection === value ? " plugin-marketplace__expert-tab--active" : ""}`}
                    onClick={() => setExpertSection(value)}
                    onKeyDown={(event) => {
                      let nextIndex: number;
                      switch (event.key) {
                        case "ArrowLeft":
                        case "ArrowRight":
                          nextIndex = (index + (event.key === "ArrowRight" ? 1 : EXPERT_SECTION_TABS.length - 1)) % EXPERT_SECTION_TABS.length;
                          break;
                        case "Home":
                          nextIndex = 0;
                          break;
                        case "End":
                          nextIndex = EXPERT_SECTION_TABS.length - 1;
                          break;
                        default:
                          return;
                      }
                      event.preventDefault();
                      const next = EXPERT_SECTION_TABS[nextIndex].value;
                      setExpertSection(next);
                      event.currentTarget.ownerDocument.getElementById(`${expertTabId}-${next}-tab`)?.focus();
                    }}
                  >
                    <Icon size={16} strokeWidth={1.8} /> {label}
                  </button>
                  ))}
                </div>
              ) : (
                <button
                  type="button"
                  className="plugin-marketplace__experts-back"
                  onClick={() => setExpertSection("experts")}
                >
                  <ArrowLeft size={15} strokeWidth={1.8} />
                  <span>返回专家目录</span>
                </button>
              )}

              {expertSection === "experts" && <section role="tabpanel" id={`${expertTabId}-experts-panel`} aria-labelledby={`${expertTabId}-experts-tab`}>
                {expertSection === "experts" && (
                  <>
                  <section className="plugin-workbuddy-directory" aria-label="WorkBuddy 专家目录">
                    <div className="plugin-workbuddy-directory__heading">
                      <div>
                        <strong>专家目录</strong>
                        <span>{workBuddyCatalog
                          ? `${visibleWorkBuddyEntries.length} 位专家 · ${workBuddyCatalog.meta.lastUpdated ? `目录更新于 ${new Date(workBuddyCatalog.meta.lastUpdated).toLocaleDateString()}` : "在线目录"}`
                          : "按需下载，安装后可离线使用"}</span>
                      </div>
                      <button type="button" className="plugin-marketplace__icon-btn" aria-label="刷新专家目录" title="刷新目录" disabled={workBuddyCatalogLoading} onClick={() => setWorkBuddyCatalogRefreshKey((value) => value + 1)}>
                        {workBuddyCatalogLoading ? <Loader2 size={14} className="spin" /> : <Globe size={14} />}
                      </button>
                    </div>
                    {workBuddyCatalog && (
                      <div className="plugin-marketplace__category-tabs" role="group" aria-label="专家业务分类">
                        <button type="button" className={`plugin-marketplace__category-tab${workBuddyCatalogCategory === "全部" ? " plugin-marketplace__category-tab--active" : ""}`} onClick={() => setWorkBuddyCatalogCategory("全部")}>全部</button>
                        {workBuddyCatalog.categories.map((item) => (
                          <button type="button" key={item.id} title={item.description} className={`plugin-marketplace__category-tab${workBuddyCatalogCategory === item.id ? " plugin-marketplace__category-tab--active" : ""}`} onClick={() => setWorkBuddyCatalogCategory(item.id)}>{item.name}</button>
                        ))}
                      </div>
                    )}
                    {workBuddyCatalogError && <div className="plugin-workbuddy-directory__status" role="status">{workBuddyCatalog ? `目录刷新失败，正在显示缓存：${workBuddyCatalogError}` : `暂时无法加载在线目录：${workBuddyCatalogError}`}</div>}
                    {workBuddyCatalogEntryError?.type === "agent" && <p className="plugin-workbuddy-directory__status" role="alert">无法下载或预检专家包：{workBuddyCatalogEntryError.message}</p>}
                    {!workBuddyCatalog && workBuddyCatalogLoading && <div className="plugin-workbuddy-directory__status"><Loader2 size={15} className="spin" /> 正在加载专家目录…</div>}
                    {workBuddyCatalog && visibleWorkBuddyEntries.length > 0 && (
                      <div className="plugin-marketplace__grid plugin-workbuddy-directory__grid">
                        {visibleWorkBuddyEntries.map((entry) => {
                          const categoryName = workBuddyCatalog.categories.find((item) => item.id === entry.categoryId)?.name ?? entry.categoryId;
                          const installedRecord = expertLibraryRecords.find((record) => record.catalogPlugin === entry.plugin && record.installedIds.length > 0);
                          const installedManifest = installedRecord?.installedIds
                            .map((id) => pluginRegistry.getManifest(id))
                            .find((manifest): manifest is PluginManifest => Boolean(manifest && manifest.kind === "expert"));
                          const installedTeam = installedRecord?.installedIds.some((id) => expertTeamRegistry.get(id));
                          const installed = Boolean(installedManifest || installedTeam);
                          const entryLoading = workBuddyCatalogEntryLoadingId === entry.id;
                          return (
                            <article className="plugin-card plugin-workbuddy-directory__card" key={entry.id}>
                              <div className="plugin-card__header">
                                <div className="plugin-card__icon">
                                  {entry.avatar ? <img src={entry.avatar} alt="" loading="lazy" referrerPolicy="no-referrer" /> : <ExpertIcon size={17} />}
                                </div>
                                <div className="plugin-card__main">
                                  <div className="plugin-card__title-row"><h3 title={entry.profession || entry.name}>{entry.profession || entry.name}</h3></div>
                                  {entry.profession && entry.name !== entry.profession && <span className="plugin-workbuddy-directory__nickname" title={`昵称：${entry.name}`}>昵称：{entry.name}</span>}
                                  <p className="plugin-card__description" title={entry.description || entry.profession}>{entry.description || entry.profession}</p>
                                  <div className="plugin-card__meta"><span>{categoryName}</span><span>·</span><span>{entry.expertType === "team" ? "专家团" : "专家"}</span></div>
                                </div>
                              </div>
                              <div className="plugin-workbuddy-directory__actions">
                                {installed && installedManifest ? (
                                  <button type="button" className="plugin-card__button plugin-card__button--primary" onClick={() => onSummonExpert?.(installedManifest)}><ExpertIcon size={14} /><span>使用专家</span></button>
                                ) : installed && installedTeam ? (
                                  <button type="button" className="plugin-card__button plugin-card__button--primary" onClick={() => { setExpertSection("mine"); setMyExpertSection("teams"); }}><UsersRound size={14} /><span>查看已安装专家团</span></button>
                                ) : (
                                  <button type="button" className="plugin-card__button plugin-card__button--primary" disabled={workBuddyImportBusy} onClick={() => void useWorkBuddyCatalogEntry(entry)}>
                                    {entryLoading ? <Loader2 size={14} className="spin" /> : <Download size={14} />}
                                    <span>{entryLoading ? "正在下载…" : entry.expertType === "team" ? "下载并安装" : "下载并使用"}</span>
                                  </button>
                                )}
                              </div>
                            </article>
                          );
                        })}
                      </div>
                    )}
                    {workBuddyCatalog && visibleWorkBuddyEntries.length === 0 && <div className="plugin-workbuddy-directory__status">当前分类没有匹配的专家。</div>}
                  </section>
                  </>
                )}
              </section>}
              {expertSection === "teams" && <section role="tabpanel" id={`${expertTabId}-teams-panel`} aria-labelledby={`${expertTabId}-teams-tab`}>
                <section className="plugin-workbuddy-directory" aria-label="WorkBuddy 专家团目录">
                  <div className="plugin-workbuddy-directory__heading"><div><strong>专家团目录</strong><span>{workBuddyCatalog ? `${visibleWorkBuddyEntries.length} 个专家团` : "按需下载，安装后可离线使用"}</span></div><button type="button" className="plugin-marketplace__icon-btn" aria-label="刷新专家目录" title="刷新目录" disabled={workBuddyCatalogLoading} onClick={() => setWorkBuddyCatalogRefreshKey((value) => value + 1)}>{workBuddyCatalogLoading ? <Loader2 size={14} className="spin" /> : <Globe size={14} />}</button></div>
                  {workBuddyCatalog && <div className="plugin-marketplace__category-tabs" role="group" aria-label="专家团业务分类"><button type="button" className={`plugin-marketplace__category-tab${workBuddyCatalogCategory === "全部" ? " plugin-marketplace__category-tab--active" : ""}`} onClick={() => setWorkBuddyCatalogCategory("全部")}>全部</button>{workBuddyCatalog.categories.map((item) => <button type="button" key={item.id} title={item.description} className={`plugin-marketplace__category-tab${workBuddyCatalogCategory === item.id ? " plugin-marketplace__category-tab--active" : ""}`} onClick={() => setWorkBuddyCatalogCategory(item.id)}>{item.name}</button>)}</div>}
                  {workBuddyCatalogError && <div className="plugin-workbuddy-directory__status" role="status">{workBuddyCatalog ? `目录刷新失败，正在显示缓存：${workBuddyCatalogError}` : `暂时无法加载在线目录：${workBuddyCatalogError}`}</div>}
                  {workBuddyCatalogEntryError?.type === "team" && <p className="plugin-workbuddy-directory__status" role="alert">无法下载或预检专家团包：{workBuddyCatalogEntryError.message}</p>}
                  {!workBuddyCatalog && workBuddyCatalogLoading && <div className="plugin-workbuddy-directory__status"><Loader2 size={15} className="spin" /> 正在加载专家目录…</div>}
                  {workBuddyCatalog && visibleWorkBuddyEntries.length > 0 && <div className="plugin-marketplace__grid plugin-workbuddy-directory__grid">{visibleWorkBuddyEntries.map((entry) => {
                    const categoryName = workBuddyCatalog.categories.find((item) => item.id === entry.categoryId)?.name ?? entry.categoryId;
                    const installedRecord = expertLibraryRecords.find((record) => record.catalogPlugin === entry.plugin && record.installedIds.length > 0);
                    const installedTeam = installedRecord?.installedIds.some((id) => expertTeamRegistry.get(id));
                    const entryLoading = workBuddyCatalogEntryLoadingId === entry.id;
                    return <article className="plugin-card plugin-workbuddy-directory__card" key={entry.id}><div className="plugin-card__header"><div className="plugin-card__icon">{entry.avatar ? <img src={entry.avatar} alt="" loading="lazy" referrerPolicy="no-referrer" /> : <UsersRound size={17} />}</div><div className="plugin-card__main"><div className="plugin-card__title-row"><h3 title={entry.profession || entry.name}>{entry.profession || entry.name}</h3></div>{entry.profession && entry.name !== entry.profession && <span className="plugin-workbuddy-directory__nickname" title={`昵称：${entry.name}`}>昵称：{entry.name}</span>}<p className="plugin-card__description" title={entry.description || entry.profession}>{entry.description || entry.profession}</p><div className="plugin-card__meta"><span>{categoryName}</span><span>·</span><span>专家团</span></div></div></div><div className="plugin-workbuddy-directory__actions">{installedTeam ? <button type="button" className="plugin-card__button plugin-card__button--primary" onClick={() => { setExpertSection("mine"); setMyExpertSection("teams"); }}><UsersRound size={14} /><span>查看已安装专家团</span></button> : <button type="button" className="plugin-card__button plugin-card__button--primary" disabled={workBuddyImportBusy} onClick={() => void useWorkBuddyCatalogEntry(entry)}>{entryLoading ? <Loader2 size={14} className="spin" /> : <Download size={14} />}<span>{entryLoading ? "正在下载…" : "下载并安装"}</span></button>}</div></article>;
                  })}</div>}
                  {workBuddyCatalog && visibleWorkBuddyEntries.length === 0 && <div className="plugin-workbuddy-directory__status">当前分类没有匹配的专家团。</div>}
                </section>
              </section>}
              {expertSection === "mine" && <section role="tabpanel" id={`${expertTabId}-mine-panel`} aria-labelledby={`${expertTabId}-mine-tab`}>
                {expertSection === "mine" && (
                  <>
                  <div className="plugin-marketplace__expert-tabs" role="tablist" aria-label="我的专家分类">
                  {MY_EXPERT_TABS.map(({ value, label, Icon }, index) => (
                      <button
                        key={value}
                        type="button"
                        role="tab"
                        id={`${expertTabId}-mine-${value}-tab`}
                        aria-label={value === "experts" ? `专家（${myExperts.length}）` : `专家团（${expertTeams.length}）`}
                        aria-selected={myExpertSection === value}
                        aria-controls={`${expertTabId}-mine-${value}-panel`}
                        tabIndex={myExpertSection === value ? 0 : -1}
                        className={`plugin-marketplace__expert-tab${myExpertSection === value ? " plugin-marketplace__expert-tab--active" : ""}`}
                        onClick={() => setMyExpertSection(value)}
                        onKeyDown={(event) => {
                          let nextIndex: number;
                          switch (event.key) {
                            case "ArrowLeft":
                            case "ArrowRight":
                              nextIndex = (index + (event.key === "ArrowRight" ? 1 : MY_EXPERT_TABS.length - 1)) % MY_EXPERT_TABS.length;
                              break;
                            case "Home":
                              nextIndex = 0;
                              break;
                            case "End":
                              nextIndex = MY_EXPERT_TABS.length - 1;
                              break;
                            default:
                              return;
                          }
                          event.preventDefault();
                          const next = MY_EXPERT_TABS[nextIndex].value;
                          setMyExpertSection(next);
                          event.currentTarget.ownerDocument.getElementById(`${expertTabId}-mine-${next}-tab`)?.focus();
                        }}
                      >
                        <Icon size={16} strokeWidth={1.8} /> {label}
                        <span
                          className="plugin-marketplace__expert-tab-count"
                          aria-hidden="true"
                        >
                          {value === "experts" ? myExperts.length : expertTeams.length}
                        </span>
                      </button>
                    ))}
                  </div>
                  <section role="tabpanel" id={`${expertTabId}-mine-experts-panel`} aria-labelledby={`${expertTabId}-mine-experts-tab`} hidden={myExpertSection !== "experts"}>
                    {myExpertSection === "experts" && (
                      <>
                        <div className="plugin-marketplace__my-experts-toolbar">
                          <span>我的专家</span>
                          <button
                            type="button"
                            className="plugin-marketplace__create-expert"
                            onClick={() => {
                              if (onDraftExpert) {
                                onDraftExpert(EXPERT_DRAFT_PROMPT);
                              } else {
                                onCreateExpert?.();
                              }
                            }}
                          >
                            {onDraftExpert ? <CapabilityIcon size={14} strokeWidth={1.8} /> : <Plus size={14} strokeWidth={1.8} />}
                            <span>{onDraftExpert ? "专家制作" : "创建专家"}</span>
                          </button>
                        </div>
                        {myExperts.length === 0 && expertDrafts.experts.length === 0 ? (
                          <div className="plugin-marketplace__empty plugin-marketplace__empty--my-experts">
                            <ExpertIcon size={40} strokeWidth={1.8} />
                            <p>暂无可用专家</p>
                            <span>通过对话创建并保存专家后，会显示在这里。</span>
                          </div>
                        ) : myExperts.length > 0 ? (
                          <div className="plugin-marketplace__grid">
                            {myExperts.map((manifest) => renderPluginCard(manifest))}
                          </div>
                        ) : null}
                        {expertDrafts.experts.length > 0 && (
                          <section className="plugin-marketplace__draft-list" aria-label="待发布专家">
                            <h3>待发布（不可用）</h3>
                            {expertDrafts.experts.map(({ manifest, updatedAt }) => (
                              <div className="plugin-marketplace__draft-row" key={manifest.id}>
                                <div className="plugin-marketplace__draft-copy">
                                  <strong>{manifest.name}</strong>
                                  <span>{manifest.description}</span>
                                  <small>草稿 · {new Date(updatedAt).toLocaleDateString()}</small>
                                </div>
                                <button type="button" className="plugin-marketplace__create-expert" onClick={() => confirmPublishExpert(manifest)}>
                                  <Check size={14} strokeWidth={1.8} />
                                  <span>发布并安装</span>
                                </button>
                                {onEditExpert && (
                                  <button type="button" className="plugin-card__button plugin-card__button--secondary" onClick={() => onEditExpert(manifest)}>
                                    <Pencil size={14} strokeWidth={1.8} />
                                    <span>编辑草稿</span>
                                  </button>
                                )}
                              </div>
                            ))}
                          </section>
                        )}
                      </>
                    )}
                  </section>
                  <section role="tabpanel" id={`${expertTabId}-mine-teams-panel`} aria-labelledby={`${expertTabId}-mine-teams-tab`} hidden={myExpertSection !== "teams"}>
                    {myExpertSection === "teams" && (
                      <>
                        <div className="plugin-marketplace__my-experts-toolbar">
                          <span>{expertTeams.length === 0 ? "专家团" : `${expertTeams.length} 个专家团`}</span>
                          <button
                            type="button"
                            className="plugin-marketplace__create-expert"
                            onClick={() => {
                              if (onDraftExpert) {
                                onDraftExpert(EXPERT_TEAM_DRAFT_PROMPT);
                              } else {
                                setEditingTeamDraft(true);
                                setEditingTeam("new");
                              }
                            }}
                          >
                            {onDraftExpert ? <CapabilityIcon size={14} strokeWidth={1.8} /> : <Plus size={14} strokeWidth={1.8} />}
                            <span>{onDraftExpert ? "专家团制作" : "创建专家团"}</span>
                          </button>
                        </div>
                        {expertTeams.length === 0 && expertDrafts.teams.length === 0 ? (
                          <div className="plugin-marketplace__empty plugin-marketplace__empty--my-experts">
                            <UsersRound size={40} strokeWidth={1.8} />
                            <p>暂无可用专家团</p>
                            <span>将多个专家组合起来，设置成员分工和可复用的协作流程。</span>
                          </div>
                        ) : expertTeams.length > 0 ? (
                          <div className="plugin-marketplace__grid">
                            {expertTeams.map((team) => (
                              <div
                                className="plugin-card plugin-card--clickable plugin-marketplace__team-card"
                                key={team.id}
                                role="button"
                                tabIndex={0}
                                aria-label={`${team.name || "未命名专家团"}详情`}
                                onClick={() => setTeamDetail(team)}
                                onKeyDown={(event) => {
                                  if (event.key === "Enter" || event.key === " ") {
                                    event.preventDefault();
                                    setTeamDetail(team);
                                  }
                                }}
                              >
                                <span className="plugin-card__header">
                                  <span className="plugin-card__icon"><UsersRound size={18} strokeWidth={1.8} /></span>
                                  <span className="plugin-card__main">
                                    <span className="plugin-card__title-row"><h3>{team.name || "未命名专家团"}</h3></span>
                                    <span className="plugin-card__description">{team.description || "由多位专家协作完成任务"}</span>
                                  </span>
                                </span>
                                <span className="plugin-card__meta">
                                  <span className="plugin-marketplace__team-meta">{team.members.length} 位专家 · {(team.workflows ?? []).length} 个流程</span>
                                </span>
                              </div>
                            ))}
                          </div>
                        ) : null}
                        {expertDrafts.teams.length > 0 && (
                          <section className="plugin-marketplace__draft-list" aria-label="待发布专家团">
                            <h3>待发布（不可用）</h3>
                            {expertDrafts.teams.map(({ team, updatedAt }) => (
                              <div className="plugin-marketplace__draft-row" key={team.id}>
                                <div className="plugin-marketplace__draft-copy">
                                  <strong>{team.name}</strong>
                                  <span>{team.description}</span>
                                  <small>草稿 · {team.members.length} 位成员 · {new Date(updatedAt).toLocaleDateString()}</small>
                                </div>
                                <button type="button" className="plugin-marketplace__create-expert" onClick={() => confirmPublishTeam(team)}>
                                  <Check size={14} strokeWidth={1.8} />
                                  <span>发布并安装</span>
                                </button>
                                <button type="button" className="plugin-card__button plugin-card__button--secondary" onClick={() => { setEditingTeamDraft(true); setEditingTeam(team); }}>
                                  <span>编辑草稿</span>
                                </button>
                              </div>
                            ))}
                          </section>
                        )}
                      </>
                    )}
                  </section>
                  </>
                )}
              </section>}
            </div>
          ) : filteredPlugins.length === 0 ? (
            (() => {
              const EmptyIcon = emptyInfo.icon;
              return (
                <div className="plugin-marketplace__empty">
                  <EmptyIcon size={40} strokeWidth={1.8} />
                  <p>{emptyInfo.title}</p>
                  <span>{emptyInfo.hint}</span>
                </div>
              );
            })()
          ) : kind === "tool" && groupedTools.length > 0 ? (
            <div className="plugin-marketplace__groups">
              {groupedTools.map(([group, items]) => (
                <section key={group} className="plugin-marketplace__group">
                  <h3 className="plugin-marketplace__group-title">
                    {group}
                    <span className="plugin-marketplace__group-count">
                      {items.length}
                    </span>
                  </h3>
                  <div
                    className={
                      mainView && localViewMode === "list"
                        ? "plugin-marketplace__grid plugin-marketplace__grid--list"
                        : "plugin-marketplace__grid"
                    }
                  >
                    {items.map((manifest) => renderPluginCard(manifest))}
                  </div>
                </section>
              ))}
            </div>
          ) : (
            <div
              className={
                mainView && localViewMode === "list"
                  ? "plugin-marketplace__grid plugin-marketplace__grid--list"
                  : "plugin-marketplace__grid"
              }
            >
              {filteredPlugins.map((manifest) => renderPluginCard(manifest))}
            </div>
          )}
        </div>

        <div className="plugin-marketplace__footer">
          <div className="plugin-marketplace__stats">
            <span>已启用：{stats.skill} 技能</span>
            <span>{stats.tool} 工具</span>
            <span>{stats.connector} 连接器</span>
            <span>{stats.expert} 专家</span>
          </div>
        </div>

        <PluginDetailDrawer
          manifest={detailManifest}
          isInstalled={detailManifest ? isInstalled(detailManifest.id) : false}
          isBuiltin={
            detailManifest ? pluginRegistry.isBuiltin(detailManifest.id) : false
          }
          onClose={() => setDetailManifest(null)}
          onInstall={(m) => void handleInstall(m)}
          onUninstall={(m) => void (expertSection === "mine" && m.kind === "expert" && !pluginRegistry.isBuiltin(m.id)
            ? handleUninstallCustomExpert(m)
            : handleUninstall(m))}
          onDeleteExpert={(m) => confirmDeleteExpert(m)}
          onUseAgentPreset={onUseAgentPreset}
          onCopyExpert={onCopyExpert}
          onEditExpert={onEditExpert}
          onConfigureExpertCapabilities={(manifest, capabilities) => {
            pluginRegistry.setExpertCapabilities(manifest.id, { skillIds: capabilities.skillIds });
            setRefreshKey((current) => current + 1);
          }}
          onSummonExpert={onSummonExpert}
          canDeleteExpert={expertSection === "mine" && Boolean(detailManifest && !pluginRegistry.isBuiltin(detailManifest.id))}
        />

        <ExpertTeamDetailDrawer
          team={teamDetail}
          onClose={() => setTeamDetail(null)}
          onEdit={(team) => {
            setTeamDetail(null);
            setEditingTeamDraft(false);
            setEditingTeam(team);
          }}
        />

        {/* 危险操作二次确认 dialog（参考 .omni-confirm-overlay / .omni-confirm-dialog
          共享样式）。打开时 Esc 关闭 + 聚焦「取消」按钮（不是「确认」——
          因为危险操作的「确认」红色按钮如果默认 focus，Enter 会直接破坏数据
          而无取消机会；让 focus 落在「取消」反而要求用户主动选择「确认」
          才能继续破坏操作，是 UX 安全设计）。 */}
        {confirmDialog && (
          <div
            className="omni-confirm-overlay"
            role="presentation"
            onClick={() => setConfirmDialog(null)}
          >
            <div
              ref={confirmDialogRef}
              className="omni-confirm-dialog"
              role="alertdialog"
              aria-modal="true"
              aria-labelledby="plugin-marketplace-confirm-title"
              aria-describedby="plugin-marketplace-confirm-message"
              tabIndex={-1}
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  setConfirmDialog(null);
                }
              }}
            >
              <div
                className="omni-confirm-dialog__title"
                id="plugin-marketplace-confirm-title"
              >
                {confirmDialog.title}
              </div>
              <div
                className="omni-confirm-dialog__message"
                id="plugin-marketplace-confirm-message"
              >
                {confirmDialog.message}
              </div>
              <div className="omni-confirm-dialog__actions">
                <button
                  type="button"
                  className="omni-confirm-dialog__button"
                  onClick={() => setConfirmDialog(null)}
                  data-dialog-initial-focus
                >
                  取消
                </button>
                <button
                  type="button"
                  className={
                    confirmDialog.danger
                      ? "omni-confirm-dialog__button omni-confirm-dialog__button--danger"
                      : "omni-confirm-dialog__button omni-confirm-dialog__button--primary"
                  }
                  onClick={() => {
                    const cb = confirmDialog.onConfirm;
                    setConfirmDialog(null);
                    cb();
                  }}
                >
                  {confirmDialog.confirmLabel ?? (confirmDialog.danger ? "确认卸载" : "确认")}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* MCP 工具列表弹窗：点击已连接连接器的「X 工具」徽标打开。 */}
        {toolsDialog && (
          <div
            className="omni-confirm-overlay"
            role="presentation"
            onClick={() => setToolsDialog(null)}
          >
            <div
              ref={toolsDialogRef}
              className="omni-confirm-dialog omni-tools-dialog"
              role="dialog"
              aria-modal="true"
              aria-labelledby="plugin-marketplace-tools-title"
              tabIndex={-1}
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  setToolsDialog(null);
                }
              }}
            >
              <div className="omni-tools-dialog__header">
                <div>
                  <div
                    className="omni-confirm-dialog__title omni-tools-dialog__title"
                    id="plugin-marketplace-tools-title"
                  >
                    {toolsDialog.connectorName} 的工具
                  </div>
                  <div className="omni-tools-dialog__subtitle">
                    {toolsDialog.loading
                      ? "正在加载…"
                      : `${toolsDialog.tools.length} 个工具已暴露给 AI 调用`}
                  </div>
                </div>
                <button
                  type="button"
                  className="omni-tools-dialog__close"
                  onClick={() => setToolsDialog(null)}
                  aria-label="关闭"
                >
                  <X size={18} strokeWidth={1.8} />
                </button>
              </div>
              <div className="omni-tools-dialog__body">
                {toolsDialog.error ? (
                  <div className="omni-tools-dialog__error">
                    <AlertTriangle size={16} strokeWidth={1.8} />
                    <span>{toolsDialog.error}</span>
                  </div>
                ) : toolsDialog.loading ? (
                  <div className="omni-tools-dialog__loading">
                    正在获取工具列表…
                  </div>
                ) : toolsDialog.tools.length === 0 ? (
                  <div className="omni-tools-dialog__empty">
                    该连接器未暴露任何工具。
                  </div>
                ) : (
                  <ul className="omni-tools-dialog__list">
                    {toolsDialog.tools.map((tool) => (
                      <li key={tool.name} className="omni-tools-dialog__item">
                        <div className="omni-tools-dialog__item-name">
                          {tool.name}
                        </div>
                        <div className="omni-tools-dialog__item-desc">
                          {tool.description || "无描述"}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div className="omni-confirm-dialog__actions omni-tools-dialog__actions">
                <button
                  type="button"
                  className="omni-confirm-dialog__button omni-confirm-dialog__button--primary"
                  onClick={() => setToolsDialog(null)}
                >
                  关闭
                </button>
              </div>
            </div>
          </div>
        )}
        {workBuddyImportPreview && (
          <div className="omni-confirm-overlay" role="presentation" onClick={() => { if (!workBuddyImportBusy) setWorkBuddyImportPreview(null); }}>
            <section className="omni-confirm-dialog plugin-workbuddy-import-dialog" role="dialog" aria-modal="true" aria-labelledby="workbuddy-import-title" onClick={(event) => event.stopPropagation()}>
              <header className="plugin-workbuddy-import-dialog__header">
                <div>
                  <h2 id="workbuddy-import-title">WorkBuddy {workBuddyImportPreview.source === "team" ? "专家团" : "专家"}导入预检</h2>
                  <p>{(() => {
                    const first = workBuddyImportPreview.experts[0];
                    return workBuddyImportPreview.team?.name ?? (first ? getExpertCapabilityLabel(first, first.name) : "") ;
                  })()} · 包 {workBuddyImportPreview.package.packageId}</p>
                </div>
                <button type="button" className="omni-tools-dialog__close" aria-label="关闭" disabled={workBuddyImportBusy} onClick={() => setWorkBuddyImportPreview(null)}><X size={18} /></button>
              </header>
              <div className="plugin-workbuddy-import-dialog__body">
                <div className="plugin-workbuddy-import-dialog__summary">
                  <span>{workBuddyImportPreview.experts.length} 个专家草稿</span>
                  {workBuddyImportPreview.team && <span>1 个专家团草稿</span>}
                  <span>{(workBuddyImportPreview.package.expandedSize / 1024 / 1024).toFixed(2)} MiB 解压</span>
                  <span>SHA-256 {workBuddyImportPreview.package.sha256.slice(0, 16)}…</span>
                </div>
                <h3>转换出的专家</h3>
                <ul className="plugin-workbuddy-import-dialog__experts">
                  {workBuddyImportPreview.experts.map((expert) => {
                    const capability = getExpertCapabilityLabel(expert, expert.name);
                    return (
                      <li key={expert.id}>
                        <strong>{capability}</strong>
                        {expert.name && expert.name !== capability && <span>昵称：{expert.name}</span>}
                        {expert.description && expert.description !== capability && <span>{expert.description}</span>}
                      </li>
                    );
                  })}
                </ul>
                {workBuddyImportPreview.team && <p className="plugin-workbuddy-import-dialog__team">专家团「{workBuddyImportPreview.team.name}」将引用上方成员专家，含 {workBuddyImportPreview.team.workflows?.length ?? 0} 个 Omni 初始协作流程。</p>}
                <h3>能力依赖</h3>
                {workBuddyImportPreview.team && <p className="plugin-workbuddy-import-dialog__empty">所选技能会绑定到本包生成的成员专家；工具由 Omni 运行环境提供，MCP 仍受当前项目范围与信任状态控制。</p>}
                {workBuddyImportPreview.dependencies.length === 0 ? <p className="plugin-workbuddy-import-dialog__empty">包未声明技能依赖；角色提示词中的能力描述不会自动安装或映射。</p> : (
                  <ul className="plugin-workbuddy-import-dialog__dependencies">
                    {workBuddyImportPreview.dependencies.map((dependency, index) => <li key={`${dependency.kind}-${dependency.name}-${index}`} data-state={dependency.state}>
                      <div className="plugin-workbuddy-import-dialog__dependency-map">
                        <strong>{dependency.kind === "skill" ? "技能" : dependency.kind === "tool" ? "工具" : dependency.kind === "mcp" ? "MCP" : "服务"} · {dependency.name}</strong>
                        <span>{dependency.detail}</span>
                        {dependency.kind === "skill" && (dependency.candidates?.length ?? 0) > 0 && (
                          <select aria-label={`为 ${dependency.name} 选择 Omni 能力`} value={dependency.selected ? dependency.omniId ?? "" : ""} onChange={(event) => setWorkBuddyImportPreview((current) => current ? ({
                            ...current,
                            dependencies: current.dependencies.map((item, itemIndex) => itemIndex === index ? {
                              ...item,
                              omniId: event.target.value || undefined,
                              selected: Boolean(event.target.value),
                              state: event.target.value ? "needs-review" : "missing",
                            } : item),
                          }) : current)}>
                            <option value="">不绑定</option>
                            {dependency.candidates?.map((candidate) => <option key={candidate.id} value={candidate.id}>{candidate.name}</option>)}
                          </select>
                        )}
                      </div>
                    </li>)}
                  </ul>
                )}
                <h3>导入说明</h3>
                <ul className="plugin-workbuddy-import-dialog__warnings">{workBuddyImportPreview.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>
                {workBuddyImportPreview.catalogEntryId && <p className="plugin-workbuddy-import-dialog__hash">来源包 SHA-256：{workBuddyImportPreview.sourcePackageSha256 ?? workBuddyImportPreview.package.sha256}。{workBuddyImportPreview.sourceIntegrity === "catalog-sha256-verified" ? "与目录声明的摘要一致；此校验不等同于发布者签名验证。" : "上游目录未提供摘要，当前摘要只标识下载内容，不能证明发布者身份。"}</p>}
                <p className="plugin-workbuddy-import-dialog__hash">确认后将包保存到 Omni 应用数据目录；许可信息：{workBuddyImportPreview.license}。</p>
                {workBuddyImportError && <p className="plugin-workbuddy-import-dialog__error" role="alert">{workBuddyImportError}</p>}
              </div>
              <footer className="omni-confirm-dialog__actions">
                <button type="button" className="omni-confirm-dialog__button" disabled={workBuddyImportBusy} onClick={() => setWorkBuddyImportPreview(null)}>取消</button>
                <button type="button" className="omni-confirm-dialog__button omni-confirm-dialog__button--primary" disabled={workBuddyImportBusy} onClick={() => void installWorkBuddyPackage()}>{workBuddyImportBusy ? "正在校验并安装…" : "确认导入并安装"}</button>
              </footer>
            </section>
          </div>
        )}
        {editingTeam && (
          <ExpertTeamManager
            key={editingTeam === "new" ? "new" : editingTeam.id}
            initialTeam={editingTeam === "new" ? undefined : editingTeam}
            createNew={editingTeam === "new"}
            draftMode={editingTeamDraft}
            onTeamRemoved={(teamId) => expertLibraryRegistry.removeInstalledId(teamId)}
            onClose={() => { setEditingTeam(null); setEditingTeamDraft(false); }}
          />
        )}
      </div>
    );
  };

  if (embedded || mainView) {
    return renderMarketplace();
  }

  return (
    <>
      <div className="plugin-marketplace-backdrop" onClick={onClose} />
      {renderMarketplace()}
    </>
  );
}
