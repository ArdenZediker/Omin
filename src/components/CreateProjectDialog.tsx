import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { FolderOpen, X } from "lucide-react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import type { ProjectDraft } from "../chat/types";
import { pluginRegistry } from "../plugins/registry";
import { useDialogFocus } from "../hooks/useDialogFocus";

export type CreateProjectDialogProps = {
  open: boolean;
  onClose: () => void;
  onCreate: (draft: ProjectDraft) => void | Promise<void>;
  onCreateWorkspacePath?: (title: string) => Promise<string>;
  /** 扩展中心「用它新建项目」带来的指令来源；普通新建不展示预设选择。 */
  initialAgentPresetId?: string | null;
};

export default function CreateProjectDialog({
  open,
  onClose,
  onCreate,
  onCreateWorkspacePath,
  initialAgentPresetId,
}: CreateProjectDialogProps) {
  const [title, setTitle] = useState("");
  const [instruction, setInstruction] = useState("");
  const [workspacePath, setWorkspacePath] = useState("");
  const [workspaceError, setWorkspaceError] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  const [isChoosingDirectory, setIsChoosingDirectory] = useState(false);
  const savingRef = useRef(false);
  const dialogRef = useRef<HTMLDivElement>(null);

  useDialogFocus(dialogRef, open);

  useEffect(() => {
    if (open) {
      setTitle("");
      setInstruction("");
      setWorkspacePath("");
      setWorkspaceError("");
      setIsSaving(false);
      setIsChoosingDirectory(false);
      savingRef.current = false;
    }
  }, [open]);

  useEffect(() => {
    if (!open || !initialAgentPresetId) return;
    const preset = pluginRegistry.listAgentPresets().find((manifest) => manifest.id === initialAgentPresetId);
    setInstruction(preset?.instruction ?? "");
  }, [open, initialAgentPresetId]);

  const handleConfirm = async () => {
    const nextTitle = title.trim();
    if (!nextTitle || savingRef.current || isChoosingDirectory) return;

    savingRef.current = true;
    setIsSaving(true);
    setWorkspaceError("");
    try {
      let nextWorkspacePath = workspacePath.trim();
      if (!nextWorkspacePath) {
        nextWorkspacePath = (await onCreateWorkspacePath?.(nextTitle))?.trim() ?? "";
        if (!nextWorkspacePath) throw new Error("创建默认空间目录失败");
      }

      await onCreate({
        title: nextTitle,
        systemPrompt: instruction.trim(),
        workspacePath: nextWorkspacePath,
      });
      onClose();
    } catch {
      setWorkspaceError("空间创建失败，请重试或关联其他文件夹");
    } finally {
      savingRef.current = false;
      setIsSaving(false);
    }
  };

  const handleChooseDirectory = async () => {
    if (savingRef.current || isChoosingDirectory) return;
    setIsChoosingDirectory(true);
    try {
      const selected = await openDialog({ directory: true, title: "选择空间工作目录" });
      if (typeof selected === "string" && selected.trim()) {
        setWorkspacePath(selected.trim());
        setWorkspaceError("");
      }
    } catch {
      setWorkspaceError("无法打开目录选择器，请重试");
    } finally {
      setIsChoosingDirectory(false);
    }
  };

  const handleClose = () => {
    if (!savingRef.current) onClose();
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      handleClose();
    }
  };

  if (!open) return null;

  return (
    <>
      <div className="omni-dialog-backdrop" onClick={handleClose} />
      <div
        ref={dialogRef}
        className="omni-dialog omni-dialog--create-project"
        role="dialog"
        aria-modal="true"
        aria-labelledby="create-project-title"
        aria-busy={isSaving}
        tabIndex={-1}
        onKeyDown={handleKeyDown}
      >
        <div className="omni-dialog__header">
          <h2 id="create-project-title">新建空间</h2>
          <button type="button" className="omni-dialog__close" onClick={handleClose} aria-label="关闭" disabled={isSaving}>
            <X size={18} strokeWidth={1.8} />
          </button>
        </div>

        <div className="omni-dialog__body">
          <label className="omni-dialog__field create-project-dialog__name-field">
            <input
              data-dialog-initial-focus
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="输入空间名称"
              aria-label="空间名称"
              maxLength={15}
              disabled={isSaving}
            />
          </label>

          <p className="create-project-dialog__description">
            空间可用于整理你的任务列表，还可{" "}
            <button
              type="button"
              className="create-project-dialog__folder-link"
              onClick={handleChooseDirectory}
              disabled={isSaving || isChoosingDirectory}
            >
              <FolderOpen size={15} strokeWidth={1.8} aria-hidden="true" />
              关联电脑上的文件夹
            </button>
            ，让 Omni 参考已有资料，并优先将生成的产物文件保存到关联文件夹内
          </p>

          {workspacePath && (
            <div className="create-project-dialog__folder">
              <FolderOpen size={15} strokeWidth={1.8} aria-hidden="true" />
              <span className="create-project-dialog__folder-path" title={workspacePath}>
                {workspacePath}
              </span>
              <button
                type="button"
                className="create-project-dialog__unlink"
                aria-label="取消关联文件夹"
                title="取消关联文件夹"
                onClick={() => {
                  setWorkspacePath("");
                  setWorkspaceError("");
                }}
                disabled={isSaving}
              >
                <X size={14} strokeWidth={1.8} aria-hidden="true" />
              </button>
            </div>
          )}

          {workspaceError && (
            <p className="create-project-dialog__warning" role="alert">
              {workspaceError}
            </p>
          )}
        </div>

        <div className="omni-dialog__footer">
          <button type="button" className="omni-dialog__button omni-dialog__button--secondary" onClick={handleClose} disabled={isSaving}>
            取消
          </button>
          <button
            type="button"
            className="omni-dialog__button omni-dialog__button--primary"
            onClick={handleConfirm}
            disabled={!title.trim() || isSaving || isChoosingDirectory}
          >
            {isSaving ? "保存中…" : "保存"}
          </button>
        </div>
      </div>
    </>
  );
}
