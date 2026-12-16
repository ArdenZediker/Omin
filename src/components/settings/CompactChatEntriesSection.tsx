import { useState } from "react";
import { Eye, Plus, Trash2 } from "lucide-react";
import type { BasicSettings, CompactChatEntry } from "../../app/types";
import OmniSwitch from "../ui/OmniSwitch";
import ChatEntryIcon from "../compact/ChatEntryIcon";

type Props = {
  basicSettings: BasicSettings;
  onUpdateBasicSettings: (patch: Partial<BasicSettings>) => void;
};

export default function CompactChatEntriesSection({ basicSettings, onUpdateBasicSettings }: Props) {
  const [newChatTitle, setNewChatTitle] = useState("");
  const [newChatUrl, setNewChatUrl] = useState("");
  const [isPreviewOpen, setIsPreviewOpen] = useState(false);
  const [selectedEntry, setSelectedEntry] = useState<CompactChatEntry | null>(null);

  const updateEntries = (entries: CompactChatEntry[]) => {
    onUpdateBasicSettings({ compactChatEntries: entries });
  };

  const addEntry = () => {
    const title = newChatTitle.trim();
    let url: URL;
    try {
      url = new URL(newChatUrl.trim());
    } catch {
      return;
    }
    if (!title || url.protocol !== "https:" || url.username || url.password) return;
    const hostname = url.hostname.replace(/^www\./, "").replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "");
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || hostname || "link";
    const idBase = `custom-${slug}`;
    let id = idBase;
    let suffix = 2;
    while (basicSettings.compactChatEntries.some((entry) => entry.id === id)) id = `${idBase}-${suffix++}`;
    updateEntries([...basicSettings.compactChatEntries, {
      id,
      title,
      url: url.toString(),
      description: url.hostname,
      group: "common",
      kind: "external",
      icon: "link",
      enabled: true,
      custom: true,
    }]);
    setNewChatTitle("");
    setNewChatUrl("");
    setIsPreviewOpen(false);
  };

  const previewUrl = (() => {
    try {
      const value = new URL(newChatUrl.trim());
      return value.protocol === "https:" && !value.username && !value.password ? value : null;
    } catch {
      return null;
    }
  })();

  return (
    <section className="omni-settings-group" aria-labelledby="compact-chat-entries-heading">
      <div className="omni-settings-group__heading">
        <h3 id="compact-chat-entries-heading" className="omni-settings-title">悬浮球聊天入口</h3>
      </div>
      <div className="omni-chat-entry-settings omni-chat-entry-settings--standalone">
        {(["common", "domestic"] as const).map((group) => {
          const entries = basicSettings.compactChatEntries.filter((entry) => entry.group === group);
          return entries.length ? (
            <div className="omni-chat-entry-settings__group" key={group}>
              <span className="omni-chat-entry-settings__group-label">{group === "common" ? "通用" : "国内"}</span>
              {entries.map((entry) => (
                <div className="omni-chat-entry-settings__row" key={entry.id}>
                  <span className="omni-chat-entry-settings__icon" aria-hidden="true">
                    <ChatEntryIcon entry={entry} />
                  </span>
                  <span className="omni-chat-entry-settings__name" title={entry.url}>{entry.title}</span>
                  <button
                    type="button"
                    className="omni-chat-entry-settings__preview-button"
                    aria-label={`预览${entry.title}`}
                    title="预览入口"
                    onClick={() => {
                      setSelectedEntry(entry);
                      setIsPreviewOpen(true);
                    }}
                  >
                    <Eye size={14} />
                  </button>
                  {entry.custom ? (
                    <button
                      type="button"
                      className="omni-chat-entry-settings__remove"
                      aria-label={`删除${entry.title}`}
                      title="删除入口"
                      onClick={() => {
                        updateEntries(basicSettings.compactChatEntries.filter((candidate) => candidate.id !== entry.id));
                        if (selectedEntry?.id === entry.id) {
                          setSelectedEntry(null);
                          setIsPreviewOpen(false);
                        }
                      }}
                    >
                      <Trash2 size={14} />
                    </button>
                  ) : null}
                  <OmniSwitch
                    checked={entry.enabled}
                    disabled={entry.id === "omni"}
                    onChange={(enabled) => updateEntries(basicSettings.compactChatEntries.map((candidate) =>
                      candidate.id === entry.id ? { ...candidate, enabled } : candidate
                    ))}
                    ariaLabel={`在悬浮球菜单显示${entry.title}`}
                  />
                </div>
              ))}
            </div>
          ) : null;
        })}
        <div className="omni-chat-entry-settings__add">
          <input
            className="omni-knowledge-model-input h-8 min-w-0 flex-1 rounded-[7px] px-2.5 text-xs"
            value={newChatTitle}
            onChange={(event) => {
              setNewChatTitle(event.target.value);
              setSelectedEntry(null);
            }}
            placeholder="名称"
            aria-label="新聊天入口名称"
            maxLength={40}
          />
          <input
            className="omni-knowledge-model-input h-8 min-w-0 flex-[2] rounded-[7px] px-2.5 text-xs"
            value={newChatUrl}
            onChange={(event) => {
              setNewChatUrl(event.target.value);
              setSelectedEntry(null);
              setIsPreviewOpen(false);
            }}
            placeholder="https://example.com"
            aria-label="新聊天入口网址"
            type="url"
          />
          <button
            type="button"
            className="omni-knowledge-button omni-knowledge-button--secondary inline-flex h-8 shrink-0 items-center gap-1.5 px-2.5 text-xs"
            disabled={!newChatTitle.trim() || !previewUrl}
            onClick={addEntry}
          >
            <Plus size={14} />添加
          </button>
          <button
            type="button"
            className="omni-knowledge-button omni-knowledge-button--secondary inline-flex h-8 shrink-0 items-center gap-1.5 px-2.5 text-xs"
            disabled={!previewUrl}
            onClick={() => {
              setSelectedEntry(null);
              setIsPreviewOpen((current) => selectedEntry ? true : !current);
            }}
            aria-expanded={isPreviewOpen && !selectedEntry}
          >
            <Eye size={14} />预览
          </button>
        </div>
        {isPreviewOpen && (selectedEntry || previewUrl) ? (
          <div className="omni-chat-entry-settings__preview">
            <span className="omni-chat-entry-settings__icon" aria-hidden="true">
              <ChatEntryIcon entry={selectedEntry ?? { icon: "link", url: previewUrl!.toString() }} />
            </span>
            <span className="omni-chat-entry-settings__preview-copy">
              <strong>{selectedEntry?.title ?? (newChatTitle.trim() || previewUrl!.hostname)}</strong>
              <span>{selectedEntry?.url ?? (selectedEntry ? "Omni 主窗口" : previewUrl!.origin)}</span>
            </span>
          </div>
        ) : null}
        <p className="omni-settings-muted text-[11px]">关闭的入口不会显示在悬浮球菜单中。自定义地址仅支持 HTTPS。</p>
      </div>
    </section>
  );
}
