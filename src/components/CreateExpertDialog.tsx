import { useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import { X, Check } from "lucide-react";
import { ExpertIcon, SkillIcon } from "./icons/OmniIcons";
import { pluginRegistry } from "../plugins/registry";
import { expertDraftRegistry } from "../plugins/expertDrafts";
import { canonicalizeExpertManifest, legacyExpertProfile, compileExpertTemplatePrompt } from "../plugins/expertProfiles";
import type { ExpertProfile, PluginManifest } from "../plugins/types";
import { useDialogFocus } from "../hooks/useDialogFocus";
import { isModelInvocable } from "../plugins/invocation";

export type CreateExpertDialogProps = {
  open: boolean;
  editing?: PluginManifest | null;
  copying?: PluginManifest | null;
  onClose: () => void;
  onCreated?: (manifest: PluginManifest) => void;
};

const EXPERT_CATEGORIES = [
  "开发编程", "内容创作", "数据分析", "知识管理", "商业运营", "产品管理",
  "质量管理", "项目管理", "设计多媒体", "AI Agent", "教育学习", "行业专业",
];

type DraftExample = { title: string; prompt: string };

const EMPTY_EXAMPLES: DraftExample[] = [
  { title: "示例一", prompt: "" },
  { title: "示例二", prompt: "" },
];

function profileFromManifest(source: PluginManifest | null): ExpertProfile {
  const profile = source?.expertProfile ?? (source ? legacyExpertProfile(source) : {
    role: "",
    methodology: "",
    boundaries: "",
    deliverables: "",
    examples: [],
  });

  // 专家档案可能来自旧版本或对话生成的草稿，运行时数据未必满足当前 TS 类型。
  // 编辑弹窗在渲染时会校验字段并调用 trim，因此先把不完整数据收敛为表单可编辑形状。
  const asText = (value: unknown): string => typeof value === "string" ? value : "";
  const examples = Array.isArray(profile.examples)
    ? profile.examples.map((example, index) => {
        const item = example as Partial<ExpertProfile["examples"][number]> | null;
        return {
          id: asText(item?.id) || `example-${index + 1}`,
          title: asText(item?.title),
          prompt: asText(item?.prompt),
        };
      })
    : [];

  return {
    role: asText(profile.role),
    methodology: asText(profile.methodology),
    boundaries: asText(profile.boundaries),
    deliverables: asText(profile.deliverables),
    examples,
  };
}

function splitTags(value: string): string[] {
  return [...new Set(value.split(/[、,，\n]/).map((tag) => tag.trim()).filter(Boolean))].slice(0, 8);
}

function profileIsComplete(profile: ExpertProfile): boolean {
  return Boolean(
    profile.role.trim() && profile.methodology.trim() && profile.boundaries.trim() &&
    profile.deliverables.trim() && profile.examples.length >= 2 &&
    profile.examples.every((example) => example.prompt.trim()),
  );
}

/** 创建、复制、编辑统一使用 DSH ExpertProfile，再编译为运行时提示词。 */
export default function CreateExpertDialog({
  open,
  editing = null,
  copying = null,
  onClose,
  onCreated,
}: CreateExpertDialogProps) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [category, setCategory] = useState(EXPERT_CATEGORIES[0]);
  const [role, setRole] = useState("");
  const [methodology, setMethodology] = useState("");
  const [boundaries, setBoundaries] = useState("");
  const [deliverables, setDeliverables] = useState("");
  const [tagsText, setTagsText] = useState("");
  const [examples, setExamples] = useState<DraftExample[]>(EMPTY_EXAMPLES);
  const [selectedSkillIds, setSelectedSkillIds] = useState<string[]>([]);
  const dialogRef = useRef<HTMLDivElement>(null);

  useDialogFocus(dialogRef, open);

  const isEditing = Boolean(editing);
  const isEditingInstalledExpert = Boolean(editing && pluginRegistry.isInstalled(editing.id));

  useEffect(() => {
    if (!open) return;
    const source = editing ?? copying;
    const profile = profileFromManifest(source);
    setName(source ? (editing ? source.name : `${source.name}（自定义）`) : "");
    setDescription(source?.description ?? "");
    setCategory(source?.category && EXPERT_CATEGORIES.includes(source.category) ? source.category : EXPERT_CATEGORIES[0]);
    setRole(profile.role);
    setMethodology(profile.methodology);
    setBoundaries(profile.boundaries);
    setDeliverables(profile.deliverables);
    setTagsText(source?.tags?.join("、") ?? "");
    setExamples(profile.examples.length > 0
      ? profile.examples.slice(0, 2).map((example) => ({ title: example.title, prompt: example.prompt }))
      : EMPTY_EXAMPLES);
    setSelectedSkillIds([...(source?.defaultSkillIds ?? [])]);
  }, [open, editing, copying]);

  const skillOptions = useMemo(
    () => {
      const available = pluginRegistry.listEnabledSkills()
        .filter((skill) => isModelInvocable(skill.invocation) && Boolean((skill.systemPrompt ?? skill.body)?.trim()))
        .map((skill) => ({ id: skill.id, title: skill.name }));
      const availableIds = new Set(available.map((skill) => skill.id));
      const unavailableSelections = selectedSkillIds
        .filter((id) => !availableIds.has(id))
        .map((id) => ({
          id,
          title: `${pluginRegistry.getManifest(id)?.name ?? id}（当前不可调用，取消绑定）`,
        }));
      return [...available, ...unavailableSelections];
    },
    [open, selectedSkillIds],
  );
  if (!open) return null;

  const profile: ExpertProfile = {
    role,
    methodology,
    boundaries,
    deliverables,
    examples: examples.map((example, index) => ({
      id: `example-${index + 1}`,
      title: example.title.trim() || `示例${index + 1}`,
      prompt: example.prompt,
    })),
  };
  const tags = splitTags(tagsText);
  const canSubmit = Boolean(name.trim() && description.trim() && tags.length > 0 && profileIsComplete(profile));

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      onClose();
    }
  };

  const handleConfirm = () => {
    if (!canSubmit) return;
    const fields = {
      name: name.trim(),
      description: description.trim(),
      category,
      tags,
      expertProfile: {
        ...profile,
        role: profile.role.trim(),
        methodology: profile.methodology.trim(),
        boundaries: profile.boundaries.trim(),
        deliverables: profile.deliverables.trim(),
        examples: profile.examples.map((example) => ({ ...example, prompt: example.prompt.trim() })),
      },
      templatePrompt: compileExpertTemplatePrompt(name.trim(), profile),
      defaultSkillIds: [...selectedSkillIds],
    };
    let manifest: PluginManifest;
    if (editing) {
      manifest = { ...editing, ...fields };
      delete manifest.defaultToolIds;
      delete manifest.defaultMcpConnectorIds;
    } else {
      const slug = name.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-").replace(/^-+|-+$/g, "") || "expert";
      const base = `expert-${slug}-${Date.now().toString(36)}`;
      let id = base;
      for (let n = 2; pluginRegistry.getManifest(id) || expertDraftRegistry.getExpert(id); n += 1) id = `${base}-${n}`;
      manifest = { id, version: "1.0.0", author: "用户", kind: "expert", icon: "UserCog", ...fields };
      manifest = canonicalizeExpertManifest(manifest);
    }
    expertDraftRegistry.saveExpert(manifest);
    onCreated?.(manifest);
    onClose();
  };

  const field = (
    label: string,
    value: string,
    setValue: (value: string) => void,
    placeholder: string,
    rows = 3,
  ) => (
    <label className="omni-dialog__field">
      <span className="omni-dialog__label">{label}</span>
      <textarea value={value} onChange={(event) => setValue(event.target.value)} placeholder={placeholder} rows={rows} />
    </label>
  );

  return (
    <>
      <div className="omni-dialog-backdrop" onClick={onClose} />
      <div
        ref={dialogRef}
        className="omni-dialog omni-dialog--create-project omni-dialog--create-expert"
        role="dialog"
        aria-modal="true"
        aria-labelledby="create-expert-title"
        tabIndex={-1}
        onKeyDown={handleKeyDown}
      >
        <div className="omni-dialog__header">
          <div>
            <h2 id="create-expert-title">{isEditing ? "编辑专家" : "创建专家草稿"}</h2>
            <p className="omni-dialog__subtitle">
              {isEditingInstalledExpert
                ? "保存后生成该专家的更新草稿；重新发布前，当前已发布版本保持不变。"
                : isEditing
                  ? "保存后更新待发布草稿；发布并安装后才可用于对话和 Agent 委派。"
                  : "按 Omni 专家定义完善档案，保存后进入草稿；发布并安装后才可用于对话和 Agent 委派。"}
            </p>
          </div>
          <button type="button" className="omni-dialog__close" onClick={onClose} aria-label="关闭"><X size={18} strokeWidth={1.8} /></button>
        </div>

        <div className="omni-dialog__body">
          <div className="omni-dialog__section-heading"><strong>基本信息</strong><span>用于目录展示和专家匹配</span></div>
          <label className="omni-dialog__field"><span className="omni-dialog__label">专家名称</span><input data-dialog-initial-focus value={name} onChange={(event) => setName(event.target.value)} placeholder="如：周报分析顾问" maxLength={40} /></label>
          <label className="omni-dialog__field"><span className="omni-dialog__label">专家描述</span><input value={description} onChange={(event) => setDescription(event.target.value)} placeholder="说明专家解决什么问题、适用于什么场景" maxLength={160} /></label>
          <label className="omni-dialog__field"><span className="omni-dialog__label">分类</span><select value={category} onChange={(event) => setCategory(event.target.value)}>{EXPERT_CATEGORIES.map((item) => <option key={item} value={item}>{item}</option>)}</select></label>
          <label className="omni-dialog__field"><span className="omni-dialog__label">标签</span><input value={tagsText} onChange={(event) => setTagsText(event.target.value)} placeholder="用顿号或逗号分隔，例如：复盘、改进、团队协作" /></label>

          <div className="omni-dialog__section-heading"><strong>专家定义</strong><span>这四项会原样进入 Omni 专家档案</span></div>
          {field("角色定位", role, setRole, "这个专家是谁，擅长解决什么类型的问题？", 4)}
          {field("工作方法", methodology, setMethodology, "描述专家如何分析、判断和推进任务。", 5)}
          {field("行为边界", boundaries, setBoundaries, "说明不能臆造什么、遇到信息不足如何处理。", 4)}
          {field("交付物", deliverables, setDeliverables, "说明最终应该输出什么结果。", 3)}

          <div className="omni-dialog__section-heading"><strong>使用示例</strong><span>至少提供两个真实提问，帮助用户直接召唤专家</span></div>
          {examples.map((example, index) => (
            <div className="omni-dialog__example-fields" key={index}>
              <input value={example.title} onChange={(event) => setExamples((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, title: event.target.value } : item))} placeholder={`示例${index + 1}标题`} />
              <textarea value={example.prompt} onChange={(event) => setExamples((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, prompt: event.target.value } : item))} placeholder="用户会怎样向这个专家提问？" rows={3} />
            </div>
          ))}

          <div className="omni-dialog__section-heading"><strong>绑定技能</strong><span>只绑定当前可调用且与专家职责相关的技能；工具和已信任 MCP 由运行环境提供</span></div>
          <PluginChips icon={<SkillIcon size={16} strokeWidth={1.8} />} title="技能" hint="可多选" options={skillOptions} selected={selectedSkillIds} setSelected={setSelectedSkillIds} />

          <p className="omni-dialog__hint"><ExpertIcon size={12} strokeWidth={1.8} /> 保存后会生成统一的 Omni ExpertProfile，并由系统编译运行时角色提示词。</p>
        </div>
        <div className="omni-dialog__footer">
          <button type="button" className="omni-dialog__button omni-dialog__button--secondary" onClick={onClose}>取消</button>
          <button type="button" className="omni-dialog__button omni-dialog__button--primary" onClick={handleConfirm} disabled={!canSubmit}>{isEditing ? "保存修改" : "保存草稿"}</button>
        </div>
      </div>
    </>
  );
}

function PluginChips({
  icon,
  title,
  hint,
  options,
  selected,
  setSelected,
  empty,
}: {
  icon: ReactNode;
  title: string;
  hint: string;
  options: Array<{ id: string; title: string }>;
  selected: string[];
  setSelected: (update: (current: string[]) => string[]) => void;
  empty?: string;
}) {
  return (
    <div className="omni-dialog__plugin-row">
      <div className="omni-dialog__plugin-row-header"><div className="omni-dialog__plugin-row-title">{icon}<span>{title}</span><span className="omni-dialog__plugin-row-hint">（{hint}）</span></div></div>
      {options.length > 0 ? <div className="omni-dialog__plugin-chips">{options.map((option) => {
        const active = selected.includes(option.id);
        return <button key={option.id} type="button" className={`omni-dialog__plugin-chip${active ? " omni-dialog__plugin-chip--active" : ""}`} onClick={() => setSelected((current) => current.includes(option.id) ? current.filter((id) => id !== option.id) : [...current, option.id])}>{active ? <Check size={12} strokeWidth={1.8} /> : icon}<span>{option.title}</span></button>;
      })}</div> : <p className="omni-dialog__hint">{empty ?? "暂无可用项"}</p>}
    </div>
  );
}
