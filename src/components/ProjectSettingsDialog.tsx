import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { X, FolderOpen, BookmarkPlus } from "lucide-react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import type { Project } from "../chat/types";
import { pluginRegistry } from "../plugins/registry";
import { saveAgentPreset } from "../plugins/agentPresets";
import { usePromptDialog } from "./PromptDialog";
import OmniSelect, { type OmniSelectOption } from "./ui/OmniSelect";
import { useDialogFocus } from "../hooks/useDialogFocus";

export type ProjectSettingsDialogProps = {
  open: boolean;
  project: Project | null;
  onClose: () => void;
  /** 提交设置补丁（useChatSessions.updateProjectProfile 透传）。 */
  onUpdate: (projectId: string, patch: Partial<Project>) => Project | null;
};

export default function ProjectSettingsDialog({ open, project, onClose, onUpdate }: ProjectSettingsDialogProps) {
  const [title, setTitle] = useState("");
  const [instruction, setInstruction] = useState("");
  const [workspacePath, setWorkspacePath] = useState("");
  /** 单行反馈区（套用预设 / 另存为预设共用一行，避免弹 toast）。 */
  const [notice, setNotice] = useState("");
  const { openPrompt } = usePromptDialog();
  const dialogRef = useRef<HTMLDivElement>(null);

  useDialogFocus(dialogRef, open && Boolean(project));

  useEffect(() => {
    if (open && project) {
      setTitle(project.title);
      setInstruction(project.systemPrompt ?? "");
      setWorkspacePath(project.workspacePath ?? "");
      setNotice("");
    }
  }, [open, project]);

  // 预设选项的唯一事实来源是专家注册表。订阅理由同 CreateProjectDialog：
  // 注册表是渲染进程模块级单例，预设可能是本组件之外存的（「另存为预设」就在本组件里，
  // 但扩展中心、对话工具都会写），靠自身 handler 刷新必漏。
  const agentPresetVersion = useSyncExternalStore(
    (listener) => pluginRegistry.subscribe(listener),
    () => pluginRegistry.getVersion(),
  );

  const agentPresetOptions = useMemo<OmniSelectOption[]>(() => {
    void agentPresetVersion;
    return pluginRegistry.listAgentPresets().map((manifest) => ({
      value: manifest.id,
      label: manifest.name,
    }));
  }, [agentPresetVersion]);

  /** 套用预设：写进 textarea（**覆盖**现有指令），由用户决定要不要「保存」。 */
  const applyPreset = useCallback((agentPresetId: string) => {
    const agentPreset = pluginRegistry.listAgentPresets().find((manifest) => manifest.id === agentPresetId);
    if (!agentPreset?.instruction) return;
    setInstruction(agentPreset.instruction);
    setNotice(`已套用专家预设「${agentPreset.name}」的指令，可继续编辑后再保存。`);
  }, []);

  /**
   * 「保存为专家预设」：把当前 textarea 里的项目指令存入统一专家目录。
   *
   * 存的是**当前编辑中的内容**（不是已保存项目的 systemPrompt）—— 用户往往是先调顺了眼下的
   * 指令、再想把它沉淀成预设，此时强迫他先点「保存」再另存是多余的。
   * 名称/说明走 `usePromptDialog`（≤2 个字段），不新造一张表单弹窗。
   */
  const handleSaveAsPreset = async () => {
    const values = await openPrompt({
      title: "保存为专家预设",
      description:
        "保存后可在项目中套用，并为会话委派配置专家专属技能。同名预设会更新。",
      confirmLabel: "保存专家预设",
      fields: [
        {
          label: "专家名称",
          defaultValue: title.trim(),
          placeholder: "如：周报专家",
          autoFocus: true,
        },
        {
          label: "一句话说明",
          required: false,
          placeholder: "会显示在预设列表里，便于以后辨认",
        },
      ],
    });
    if (!values) return;

    const [name, description] = values;
    const result = saveAgentPreset({ name, description, instruction });
    setNotice(
      result.ok
        ? result.created
          ? `已保存专家预设「${result.manifest.name}」，可在专家管理和项目选择器中使用。`
          : `已更新同名专家预设「${result.manifest.name}」。`
        : `保存失败：${result.error}`,
    );
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      onClose();
    }
  };

  if (!open || !project) return null;

  const handleConfirm = () => {
    onUpdate(project.id, {
      title: title.trim() || project.title,
      systemPrompt: instruction,
      workspacePath: workspacePath.trim(),
    });
    onClose();
  };

  return (
    <>
      <div className="omni-dialog-backdrop" onClick={onClose} />
      <div
        ref={dialogRef}
        className="omni-dialog omni-dialog--create-project omni-dialog--project-settings"
        role="dialog"
        aria-modal="true"
        aria-labelledby="project-settings-title"
        tabIndex={-1}
        onKeyDown={handleKeyDown}
      >
        <div className="omni-dialog__header">
          <h2 id="project-settings-title">项目设置</h2>
          <button type="button" className="omni-dialog__close" onClick={onClose} aria-label="关闭">
            <X size={18} strokeWidth={1.8} />
          </button>
        </div>

        <div className="omni-dialog__body">
          <label className="omni-dialog__field">
            <span className="omni-dialog__label">项目名称</span>
            <input
              data-dialog-initial-focus
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="请输入项目名称"
              maxLength={15}
            />
            <span className="omni-dialog__counter">{title.length}/15</span>
          </label>

          <div className="omni-dialog__field">
            <div className="omni-dialog__label-row">
              <label className="omni-dialog__label" htmlFor="project-settings-instruction">
                指令
              </label>
              {/* 两个动作与新建项目对话框同位置、同形态：
                  「选择预设」是**选**（套用会覆盖当前指令，下方有常驻提示），
                  「另存为预设」是**存**（把这份指令沉淀成一条预设）。
                  外层不能是 `<label>`：label 只关联第一个可标签元素，
                  包住按钮/选择器后点「指令」就去触发它们而不聚焦 textarea 了。 */}
              <div className="omni-dialog__label-actions" title="套用预设会覆盖已编辑的指令">
                <OmniSelect
                  className="omni-select--preset"
                  ariaLabel="选择专家预设"
                  placeholder="选择预设"
                  value=""
                  options={agentPresetOptions}
                  onChange={applyPreset}
                />
                <button
                  type="button"
                  className="omni-dialog__preset-save"
                  onClick={() => void handleSaveAsPreset()}
                  disabled={!instruction.trim()}
                  title={
                    instruction.trim()
                      ? "保存为可在项目和专家委派中复用的专家预设（同名时更新）"
                      : "指令为空，没有可保存的内容"
                  }
                >
                  <BookmarkPlus size={14} strokeWidth={1.8} />
                  <span>保存为专家预设</span>
                </button>
              </div>
            </div>
            <textarea
              id="project-settings-instruction"
              value={instruction}
              onChange={(event) => setInstruction(event.target.value)}
              placeholder="项目背景信息与规范：项目目标、团队习惯、风格偏好、输出约束等"
              rows={5}
            />
            <p className="omni-dialog__hint">套用预设会覆盖已编辑的指令</p>
            {notice && <p className="omni-dialog__hint">{notice}</p>}
          </div>

          <div className="omni-dialog__field omni-dialog__field--workspace">
            <span className="omni-dialog__label">工作目录</span>
            <div className="omni-dialog__workspace-row">
              <input value={workspacePath} readOnly placeholder="未设置（使用全局默认工作空间）" />
              <button
                type="button"
                onClick={async () => {
                  try {
                    const selected = await openDialog({ directory: true, title: "选择项目工作目录" });
                    if (typeof selected === "string" && selected.trim()) {
                      setWorkspacePath(selected.trim());
                    }
                  } catch {
                    // ignore
                  }
                }}
              >
                <FolderOpen size={14} strokeWidth={1.8} />
                <span>选择目录</span>
              </button>
            </div>
          </div>
        </div>

        <div className="omni-dialog__footer">
          <button type="button" className="omni-dialog__button omni-dialog__button--secondary" onClick={onClose}>
            取消
          </button>
          <button type="button" className="omni-dialog__button omni-dialog__button--primary" onClick={handleConfirm}>
            保存
          </button>
        </div>
      </div>
    </>
  );
}
