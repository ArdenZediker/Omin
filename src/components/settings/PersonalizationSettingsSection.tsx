import { useCallback, useEffect, useMemo, useState } from "react";
import { BrainCircuit, FileCode2, IdCard, MessageSquareQuote, Sparkles, UserRound } from "lucide-react";
import OmniSelect from "../ui/OmniSelect";
import type { PersonaConfig, PersonaStyle } from "../../chat/types";
import {
  DEFAULT_PERSONA_CONFIG,
  loadPersonaConfig,
  savePersonaField,
  type PersonaFieldKey,
} from "../../chat/storage";

const STYLE_OPTIONS: Array<{ value: PersonaStyle; label: string; description: string }> = [
  { value: "default", label: "默认", description: "不设定特定风格" },
  { value: "professional", label: "专业严谨", description: "清晰准确，值得信赖" },
  { value: "friendly", label: "亲和友善", description: "温暖平易近人，鼓励支持" },
  { value: "direct", label: "直言不讳", description: "简明扼要，直击要点" },
  { value: "creative", label: "天马行空", description: "富有想象力，善用比喻" },
  { value: "efficient", label: "高效务实", description: "最少文字，最大信息量" },
  { value: "snarky", label: "毒舌吐槽", description: "犀利吐槽，但绝不伤人" },
  { value: "socratic", label: "启发引导", description: "用提问引导思考，授人以渔" },
];

const CUSTOM_INSTRUCTION_LIMIT = 1500;
const MEMORY_FIELD_LIMIT = 2000;
const AGENTS_MD_LIMIT = 4000;

const MEMORY_CARDS: Array<{
  key: PersonaFieldKey;
  title: string;
  hint: string;
  icon: typeof UserRound;
  placeholder: string;
  emptyText: string;
}> = [
  {
    key: "userName",
    title: "Omni 对你的称呼",
    hint: "让回复更自然地称呼你",
    icon: UserRound,
    placeholder: "例如：小明、老板、主人",
    emptyText: "暂无内容，点击编辑添加",
  },
  {
    key: "assistantName",
    title: "Omni 的名字",
    hint: "给助手一个固定身份",
    icon: Sparkles,
    placeholder: "给 Omni 起一个专属名字，例如：小欧",
    emptyText: "暂无内容，点击编辑添加",
  },
  {
    key: "personaDescription",
    title: "Omni 的人设 / 人格描述",
    hint: "定义语气、边界和协作方式",
    icon: MessageSquareQuote,
    placeholder: "例如：你是一位冷静高效的编程搭档，说话直接、注重可执行性。",
    emptyText: "暂无内容，点击编辑添加",
  },
  {
    key: "longTermMemory",
    title: "Omni 的长期记忆记录",
    hint: "记录偏好、习惯和长期背景",
    icon: BrainCircuit,
    placeholder: "例如：用户是前端开发者，偏好 React + TypeScript；讨厌冗长解释。",
    emptyText: "暂无内容，点击编辑添加",
  },
];

function usePersonaConfig() {
  const [config, setConfig] = useState<PersonaConfig>(DEFAULT_PERSONA_CONFIG);
  const [isLoaded, setIsLoaded] = useState(false);

  useEffect(() => {
    loadPersonaConfig().then((loaded) => {
      setConfig(loaded);
      setIsLoaded(true);
    });
  }, []);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/event").then(({ listen }) => {
      return listen("omni-persona-changed", () => {
        if (disposed) return;
        void loadPersonaConfig().then((loaded) => setConfig(loaded));
      });
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    }).catch(() => undefined);
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const persistField = useCallback(async (key: PersonaFieldKey, value: string) => {
    setConfig((prev) => ({ ...prev, [key]: value }));
    try {
      await savePersonaField(key, value);
    } catch {
      // 写入失败时保留界面状态，下次编辑会重试。
    }
  }, []);

  return { config, persistField, isLoaded };
}

function truncatePreview(text: string, maxLength = 72) {
  const normalized = text.trim().replace(/\s+/g, " ");
  if (normalized.length <= maxLength) return normalized || null;
  return `${normalized.slice(0, maxLength)}…`;
}

export default function PersonalizationSettingsSection() {
  const { config, persistField, isLoaded } = usePersonaConfig();
  const [customInstruction, setCustomInstruction] = useState(config.customInstruction);
  const [agentsMd, setAgentsMd] = useState(config.agentsMd);
  const [editingKey, setEditingKey] = useState<PersonaFieldKey | null>(null);
  const [draftValue, setDraftValue] = useState("");

  useEffect(() => {
    setCustomInstruction(config.customInstruction);
  }, [config.customInstruction]);

  useEffect(() => {
    setAgentsMd(config.agentsMd);
  }, [config.agentsMd]);

  const handleStyleChange = useCallback(
    (value: string) => {
      const style = value as PersonaStyle;
      void persistField("style", style);
    },
    [persistField]
  );

  const handleCustomInstructionChange = useCallback(
    (event: React.ChangeEvent<HTMLTextAreaElement>) => {
      const next = event.target.value.slice(0, CUSTOM_INSTRUCTION_LIMIT);
      setCustomInstruction(next);
    },
    []
  );

  const handleCustomInstructionBlur = useCallback(() => {
    if (customInstruction !== config.customInstruction) {
      void persistField("customInstruction", customInstruction.trim());
    }
  }, [config, customInstruction, persistField]);

  const handleAgentsMdChange = useCallback((event: React.ChangeEvent<HTMLTextAreaElement>) => {
    const next = event.target.value.slice(0, AGENTS_MD_LIMIT);
    setAgentsMd(next);
  }, []);

  const handleAgentsMdBlur = useCallback(() => {
    if (agentsMd !== config.agentsMd) {
      void persistField("agentsMd", agentsMd.trim());
    }
  }, [config, agentsMd, persistField]);

  const startEditing = useCallback(
    (key: PersonaFieldKey) => {
      const value = String(config[key] ?? "");
      setDraftValue(value);
      setEditingKey(key);
    },
    [config]
  );

  const cancelEditing = useCallback(() => {
    setEditingKey(null);
    setDraftValue("");
  }, []);

  const confirmEditing = useCallback(() => {
    if (!editingKey) return;
    const trimmed = draftValue.trim();
    void persistField(editingKey, trimmed);
    setEditingKey(null);
    setDraftValue("");
  }, [draftValue, editingKey, persistField]);

  const editingCard = useMemo(
    () => MEMORY_CARDS.find((card) => card.key === editingKey) ?? null,
    [editingKey]
  );

  if (!isLoaded) {
    return (
      <section className="omni-settings-card space-y-5 rounded-xl border p-5">
        <div className="omni-persona-skeleton h-20 animate-pulse rounded-lg" />
      </section>
    );
  }

  return (
    <section className="omni-personalization space-y-5">
      <div className="omni-settings-card omni-persona-section rounded-xl border p-5">
        <div className="omni-persona-section__head">
          <div className="omni-persona-section__icon"><Sparkles size={16} strokeWidth={1.8} /></div>
          <div className="min-w-0 flex-1">
            <h3 className="omni-settings-title text-sm font-medium">基本风格和语调</h3>
            <p className="omni-persona-section__intro">决定 Omni 的默认表达方式，可随时调整。</p>
          </div>
          <OmniSelect
            value={config.style}
            options={STYLE_OPTIONS.map((option) => ({
              value: option.value,
              label: option.label,
              description: option.description,
            }))}
            onChange={handleStyleChange}
            ariaLabel="选择回复风格"
            className="omni-persona-style-select w-full max-w-[160px] shrink-0"
          />
        </div>
      </div>

      <div className="omni-settings-card omni-persona-section rounded-xl border p-5">
        <div className="omni-persona-section__head">
          <div className="omni-persona-section__icon"><IdCard size={16} strokeWidth={1.8} /></div>
          <div className="min-w-0 flex-1">
          <h3 className="omni-settings-title text-sm font-medium">本地长期记忆文件</h3>
          <p className="omni-persona-section__intro">这些内容保存在本地，用于持续保持上下文一致。</p>
          </div>
        </div>

        <div className="omni-persona-memory-list space-y-2">
          {MEMORY_CARDS.map((card) => {
            const value = String(config[card.key] ?? "");
            const preview = truncatePreview(value);
            const Icon = card.icon;
            return (
              <div
                key={card.key}
                className="omni-persona-memory-card group flex items-center gap-3 rounded-lg border p-3 transition-colors"
              >
                <span className="omni-persona-memory-card__icon"><Icon size={15} strokeWidth={1.7} /></span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <h4 className="omni-settings-title text-[13px] font-medium">{card.title}</h4>
                    {!value.trim() && <span className="omni-persona-memory-card__empty">待填写</span>}
                  </div>
                  <p className="omni-settings-muted mt-0.5 truncate text-xs">
                    {preview ?? card.hint}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => startEditing(card.key)}
                  className="omni-knowledge-button omni-knowledge-button--secondary shrink-0 px-2.5 py-1 text-xs font-medium"
                >
                  编辑
                </button>
              </div>
            );
          })}
        </div>
      </div>

      <div className="omni-settings-card omni-persona-section rounded-xl border p-5">
        <div className="omni-persona-section__head">
          <div className="omni-persona-section__icon"><MessageSquareQuote size={16} strokeWidth={1.8} /></div>
          <div className="min-w-0 flex-1">
            <h3 className="omni-settings-title text-sm font-medium">自定义指令</h3>
            <p className="omni-persona-section__intro">在每次对话开始前注入，适合简短、稳定的偏好。</p>
          </div>
        </div>

        <div className="space-y-2">
          <textarea
            value={customInstruction}
            onChange={handleCustomInstructionChange}
            onBlur={handleCustomInstructionBlur}
            placeholder='例如："每次回答我之前都说 ok，再接后续内容"'
            rows={6}
            className="omni-persona-textarea w-full resize-y rounded-lg px-3 py-2.5 text-sm"
          />
          <div className="omni-settings-muted flex justify-end text-xs">
            <span>{customInstruction.length}/{CUSTOM_INSTRUCTION_LIMIT}</span>
          </div>
        </div>
      </div>

      <div className="omni-settings-card omni-persona-section rounded-xl border p-5">
        <div className="omni-persona-section__head">
          <div className="omni-persona-section__icon"><FileCode2 size={16} strokeWidth={1.8} /></div>
          <div className="min-w-0 flex-1">
            <h3 className="omni-settings-title text-sm font-medium">AGENTS.md 指令文件</h3>
            <p className="omni-persona-section__intro">用于描述项目级规则、角色和回答约束。</p>
          </div>
        </div>

        <div className="space-y-2">
          <textarea
            value={agentsMd}
            onChange={handleAgentsMdChange}
            onBlur={handleAgentsMdBlur}
            placeholder='例如："你是一名注重可维护性的前端工程师；回答时优先给出可运行的最小改动，并说明取舍。"'
            rows={8}
            className="omni-persona-textarea w-full resize-y rounded-lg px-3 py-2.5 text-sm"
          />
          <div className="omni-settings-muted flex justify-end text-xs">
            <span>{agentsMd.length}/{AGENTS_MD_LIMIT}</span>
          </div>
        </div>
      </div>

      {editingCard && (
        <div className="fixed inset-0 z-[12000] flex items-center justify-center bg-[var(--omni-overlay-scrim)] p-4">
            <div
              className="omni-settings-card omni-model-dialog w-full max-w-lg rounded-xl p-5"
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.stopPropagation();
                  cancelEditing();
                }
              }}
            >
            <h3 className="omni-settings-title text-sm font-medium">{editingCard.title}</h3>
            <textarea
              autoFocus
              value={draftValue}
              onChange={(event) => setDraftValue(event.target.value.slice(0, MEMORY_FIELD_LIMIT))}
              placeholder={editingCard.placeholder}
              rows={8}
              className="omni-persona-textarea mt-4 w-full resize-y rounded-lg px-3 py-2.5 text-sm"
            />
            <div className="mt-2 flex items-center justify-between">
              <span className="omni-settings-muted text-xs">{draftValue.length}/{MEMORY_FIELD_LIMIT}</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={cancelEditing}
                  className="omni-knowledge-button omni-knowledge-button--secondary px-3 py-1.5 text-xs font-medium"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={confirmEditing}
                  className="omni-knowledge-button omni-knowledge-button--primary px-3 py-1.5 text-xs font-medium"
                >
                  确认
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
