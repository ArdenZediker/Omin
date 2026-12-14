import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  BookOpen, ChevronDown, ChevronRight, Clock3, FolderInput, FolderOpen, FolderPlus, History, MessageSquare, Pencil, Play, Plug, Plus, Search, Settings, Sparkles, Trash2, UserRound, X,
} from "lucide-react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import type { Project, ScheduledTaskRecord } from "../chat/types";
import type { KnowledgeCollection } from "../chat/knowledgeTypes";
import { parseCron } from "../chat/scheduledTaskCron";
import { DEFAULT_PROJECT_ID, isUserCreatedSpace } from "../chat/storage";
import type { ScheduleDeliveryRecord, ScheduleHistoryEntry } from "../hooks/scheduledTaskState";
import type { ScheduleIssue } from "../hooks/useScheduledTasks";
import { useDialogFocus } from "../hooks/useDialogFocus";
import { requestConfirmation } from "../chat/confirmationGate";
import { getPermissionMode, type PermissionMode } from "../chat/permissionMode";
import { omniIconSrc } from "../app/constants";
import ModelSelector from "./ModelSelector";
import PermissionModeSelector from "./PermissionModeSelector";
import OmniSelect, { type OmniSelectMenuAction } from "./ui/OmniSelect";
import { CapabilityIcon, KnowledgeBaseIcon } from "./icons/OmniIcons";
import { pluginRegistry } from "../plugins/registry";
import { loadKnowledgeLibrary } from "./knowledge/knowledgeApi";
import RowActionsMenu from "./ui/RowActionsMenu";
import OpenWorkspaceMenuItem from "./OpenWorkspaceMenuItem";

type Props = {
  tasks: ScheduledTaskRecord[];
  deliveries: Record<string, ScheduleDeliveryRecord>;
  runningTaskIds: string[];
  history: ScheduleHistoryEntry[];
  issues: Record<string, ScheduleIssue>;
  onRetry: (taskId: string) => void;
  /** 立即运行一次指定任务，不等待下一个计划时间。 */
  onRunNow: (taskId: string) => void;
  onDeleteTaskRecords: (taskId: string) => Promise<void>;
  onTasksChange: (update: (current: ScheduledTaskRecord[]) => ScheduledTaskRecord[]) => void;
  onBackToChat: () => void;
  /** 回聊天并预填对话式创建指令；空值时只保留模板创建入口。 */
  onJumpToChat?: (text: string) => void;
  onOpenKnowledge: () => void;
  onOpenRunSession?: (sessionId: string) => void;
  onOpenMarketplace: () => void;
  onSettingsOpen: () => void;
  windowControls?: React.ReactNode;
  /** 确认创建后回聊天：新建会话并返回会话 id，供任务投递绑定。 */
  onCreateChatSession?: (input: { title: string; prompt: string; projectId?: string }) => string | null;
  /** 新任务的初始模型；保存后由任务单独固定。 */
  currentModel?: string | null;
  currentProjectId?: string | null;
  projects?: Array<Pick<Project, "id" | "title" | "kind">>;
  /** 在后台创建空间项目，不改变当前聊天项目。 */
  onCreateProject?: (input: { title: string; workspacePath?: string }) => Promise<Pick<Project, "id" | "title"> | null>;
  getSessionProjectId?: (sessionId: string) => string | null;
  getSessionWorkspacePath?: (task: ScheduledTaskRecord) => string;
  taskActionRequest?: { taskId: string; action: "edit" | "history" | "delete" } | null;
  onTaskActionHandled?: () => void;
};

type Filter = "all" | "enabled" | "paused";
type Section = "tasks" | "history";
type Draft = Pick<ScheduledTaskRecord, "title" | "prompt" | "cron" | "permissionMode" | "skillIds" | "knowledgeCollectionId" | "knowledgeCollectionName" | "expertId" | "expertName" | "connectorIds">;
const EMPTY_DRAFT: Draft = {
  title: "", prompt: "", cron: "0 9 * * *", permissionMode: undefined, skillIds: [], knowledgeCollectionId: null,
  knowledgeCollectionName: null, expertId: null, expertName: null, connectorIds: [],
};
/** 新任务默认继承全局默认权限，并在保存时固化到任务上，避免之后全局设置变化导致任务权限漂移。 */
function createDraft(permissionMode: PermissionMode = getPermissionMode()): Draft {
  return { ...EMPTY_DRAFT, permissionMode };
}
type ResourceTab = "skill" | "knowledge" | "expert" | "connector";
type ScheduleInterval = "once" | "hourly" | "daily" | "weekly" | "biweekly" | "monthly" | "yearly";
const WEEKDAY_OPTIONS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const DAY_OPTIONS = Array.from({ length: 31 }, (_, index) => index + 1);
const MONTH_LABELS = ["一月", "二月", "三月", "四月", "五月", "六月", "七月", "八月", "九月", "十月", "十一月", "十二月"];
const TASK_TEMPLATES = [
  { title: "每日 AI 新闻推送", description: "关注当天 AI 领域的重要动态，侧重 AI coding 与具身智能进展，筛选 3-5 条有价值的信息，简要说明事件内容及值得关注的原因。", cron: "0 9 * * *" },
  { title: "每日 5 个英语单词", description: "每天推荐 5 个高频实用英语单词，包含词义、音标、例句与记忆提示。", cron: "0 8 * * *" },
  { title: "每日儿童睡前故事", description: "生成 3-5 分钟可读的温和睡前故事，情节完整，篇幅简短。", cron: "0 21 * * *" },
  { title: "每周工作报告", description: "每周五汇总本周进展，输出关键变更、风险与待关注事项。", cron: "0 17 * * 5" },
  { title: "经典电影推荐", description: "推荐一部高分经典电影，简要介绍剧情梗概、亮点与推荐理由。", cron: "0 20 * * 6" },
  { title: "历史上的今天", description: "从科技、电影、音乐等领域挑选一件今天发生过的有趣事件，做 200-300 字介绍。", cron: "0 10 * * *" },
  { title: "每日一个为什么", description: "每天抛出一个有趣问题，先提问再解答，语气轻松，通俗易懂。", cron: "0 12 * * *" },
  { title: "父母联系提醒", description: "每周日 10:00 提醒你给家人打电话或发消息，简单问候近况。", cron: "0 10 * * 0" },
  { title: "体检预约提醒", description: "在指定时间提醒你确认体检时间、准备证件，并注意空腹等事项。", cron: "0 7 * * *" },
  { title: "面试准备提醒", description: "工作日每 2 小时提醒你复习大模型面试内容，并生成 3 个模拟问题。", cron: "0 9-17/2 * * 1-5" },
  { title: "会议前准备", description: "在会议开始前提醒你整理议题、目标、待确认问题和关键结论。", cron: "0 9 * * 1-5" },
  { title: "可爱萌宠手机壁纸", description: "随机从 7 种不同风格中挑选一种，为你生成一张 9:16 竖版高清萌宠壁纸。", cron: "0 9 * * *" },
] as const;
function describeCron(cron: string) {
  const WEEK_LABELS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
  const time = (minute: string, hour: string) => `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`;
  const match = /^(\d{1,2}) (\d{1,2}) (\d{1,2}) (\d{1,2}) \*$/.exec(cron);
  if (match) {
    const [, minute, hour, day, month] = match;
    return `每年 ${month.padStart(2, "0")}-${day.padStart(2, "0")} ${time(minute, hour)}`;
  }
  const standard = /^(\S+) (\S+) (\S+) (\S+) (\S+)$/.exec(cron);
  if (standard) {
    const [, minute, hour, day, month, week] = standard;
    if (minute === "0" && hour === "*" && day === "*" && month === "*" && week === "*") return "每小时";
    if (/^\d{1,2}$/.test(minute) && /^\d{1,2}$/.test(hour) && day === "*" && month === "*" && week === "*") {
      return `每天 ${time(minute, hour)}`;
    }
    if (/^\d{1,2}$/.test(minute) && /^\d{1,2}$/.test(hour) && day === "*" && month === "*" && week !== "*") {
      const days = week.split(",").map((item) => {
        const value = Number(item);
        return WEEK_LABELS[value] ?? item;
      }).join("、");
      return `每周${days} ${time(minute, hour)}`;
    }
    if (/^\d{1,2}$/.test(minute) && /^\d{1,2}$/.test(hour) && day !== "*" && month === "*" && week === "*") {
      return `每月 ${day.padStart(2, "0")} 日 ${time(minute, hour)}`;
    }
    if (minute.startsWith("*/")) return `每 ${minute.slice(2)} 分钟`;
    if (hour.startsWith("*/") && minute === "0") return `每 ${hour.slice(2)} 小时`;
    if (/^\d{1,2}$/.test(minute) && /^\d{1,2}$/.test(hour) && day === "*" && month === "*" && week === "1-5") {
      return `工作日 ${time(minute, hour)}`;
    }
  }
  try { parseCron(cron); return `自定义 ${cron}`; }
  catch { return `无效计划 · ${cron}`; }
}

function formatTime(value?: number | null) {
  if (value == null) return "尚未触发";
  return new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(value);
}

function taskStatus(task: ScheduledTaskRecord, delivery?: ScheduleDeliveryRecord, issue?: ScheduleIssue) {
  if (!task.enabled) return { label: "已暂停", tone: "muted" };
  if (delivery?.status === "claimed") return { label: "正在核对", tone: "warning" };
  if (delivery?.status === "unknown") return { label: "结果待确认", tone: "warning" };
  if (delivery?.status === "failed" || issue) return { label: "上次运行异常", tone: "warning" };
  return { label: "运行中", tone: "active" };
}

export default function ScheduledTasksView({
  tasks, deliveries, runningTaskIds, history, issues, onRetry, onRunNow, onDeleteTaskRecords, onTasksChange, currentModel, projects, onCreateProject, getSessionProjectId,
  onCreateChatSession, onJumpToChat, onBackToChat, onOpenKnowledge, onOpenMarketplace, onSettingsOpen, windowControls,
  onOpenRunSession, getSessionWorkspacePath, taskActionRequest, onTaskActionHandled,
}: Props) {
  const [filter, setFilter] = useState<Filter>("all");
  const [section, setSection] = useState<Section>("tasks");
  const [historyTaskId, setHistoryTaskId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<ScheduledTaskRecord | null>(null);
  const [creating, setCreating] = useState(false);
  const [templatePickerOpen, setTemplatePickerOpen] = useState(false);
  const [resourcePickerOpen, setResourcePickerOpen] = useState(false);
  const [resourceTab, setResourceTab] = useState<ResourceTab | null>(null);
  const [knowledgeCollections, setKnowledgeCollections] = useState<KnowledgeCollection[]>([]);
  const [createMenuOpen, setCreateMenuOpen] = useState(false);
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [draftModelId, setDraftModelId] = useState("");
  const [draftProjectId, setDraftProjectId] = useState<string | undefined>();
  const [spaceDialogOpen, setSpaceDialogOpen] = useState(false);
  const [spaceName, setSpaceName] = useState("");
  const [spaceDirectory, setSpaceDirectory] = useState("");
  const [spaceError, setSpaceError] = useState("");
  const [spaceSaving, setSpaceSaving] = useState(false);
  const [interval, setInterval] = useState<ScheduleInterval>("daily");
  /** 每周/每双周选的周几（0=周日）；每月/每年选的几号（1-31）。 */
  const [weekday, setWeekday] = useState<number>(1);
  const [monthDay, setMonthDay] = useState<number>(new Date().getDate());
  /** 每年模式选的月份（1-12）。 */
  const [yearlyMonth, setYearlyMonth] = useState<number>(new Date().getMonth() + 1);
  const [intervalMenuOpen, setIntervalMenuOpen] = useState(false);
  const [intervalSubmenu, setIntervalSubmenu] = useState<ScheduleInterval | null>(null);
  const [timeMenuOpen, setTimeMenuOpen] = useState(false);
  const [runTime, setRunTime] = useState("09:00");
  /** 单次模式的触发时间（datetime-local 格式）。 */
  const [onceAt, setOnceAt] = useState(() => {
    const now = new Date(Date.now() + 60_000);
    const pad = (value: number) => String(value).padStart(2, "0");
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}`;
  });
  const [expiresAt, setExpiresAt] = useState("");
  /** 间隔模式（图二）：每小时/每 N 小时；为空表示不按间隔。 */
  const [intervalHours, setIntervalHours] = useState<number>(1);
  const [intervalMode, setIntervalMode] = useState(false);
  const [error, setError] = useState("");
  const handledTaskActionRef = useRef<Props["taskActionRequest"]>(null);
  const dialogRef = useRef<HTMLElement | null>(null);
  const spaceDialogRef = useRef<HTMLElement | null>(null);
  const timeFieldRef = useRef<HTMLDivElement | null>(null);
  pluginRegistry.load();
  const pluginVersion = useSyncExternalStore(pluginRegistry.subscribe.bind(pluginRegistry), pluginRegistry.getVersion.bind(pluginRegistry));
  const resourceOptions = useMemo(() => ({
    skills: pluginRegistry.listEnabledSkills(),
    experts: pluginRegistry.listExperts(),
    connectors: pluginRegistry.listEnabledConnectors(),
  }), [pluginVersion]);
  /** 项目下拉选项；固定会话任务已有运行会话，项目变更会破坏运行一致性，因此锁住。 */
  const draftProjectLocked = Boolean(editing?.sessionId);
  const draftProject = projects?.find((project) => project.id === draftProjectId);
  const draftProjectValue = draftProject && !isUserCreatedSpace(draftProject) ? "" : draftProjectId ?? "";
  const draftProjectOptions = useMemo(() => {
    const availableProjects = (projects ?? []).filter(isUserCreatedSpace);
    return [
      { value: "", label: "不使用分组", triggerLabel: "选择分组", disabled: draftProjectLocked },
      ...availableProjects.map((project) => ({
        value: project.id,
        label: project.title || "未命名空间",
        icon: <FolderOpen size={14} strokeWidth={1.8} />,
        disabled: draftProjectLocked,
      })),
      ...(draftProjectValue && !availableProjects.some((project) => project.id === draftProjectValue)
        ? [{ value: draftProjectValue, label: "原绑定空间", icon: <FolderOpen size={14} strokeWidth={1.8} />, disabled: draftProjectLocked }]
        : []),
    ];
  }, [projects, draftProjectValue, draftProjectLocked]);
  useDialogFocus(dialogRef, creating);
  useDialogFocus(spaceDialogRef, spaceDialogOpen);

  const showSpaceDialog = () => {
    setSpaceName("");
    setSpaceDirectory("");
    setSpaceError("");
    setSpaceDialogOpen(true);
  };

  const chooseSpaceFolder = async () => {
    if (!onCreateProject) return;
    setError("");
    try {
      const selected = await openDialog({ directory: true, multiple: false, title: "选择空间工作目录" });
      if (typeof selected !== "string" || !selected.trim()) return;
      const workspacePath = selected.trim();
      const title = workspacePath.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).pop() || "本地空间";
      const project = await onCreateProject({ title, workspacePath });
      if (!project) throw new Error("空间创建失败，请重试。");
      setDraftProjectId(project.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "选择目录失败，请重试。");
    }
  };

  const createSpace = async () => {
    const title = spaceName.trim();
    if (!title) {
      setSpaceError("请输入空间名称。");
      return;
    }
    if (!onCreateProject) {
      setSpaceError("当前环境暂不支持创建空间。");
      return;
    }
    setSpaceSaving(true);
    setSpaceError("");
    try {
      const project = await onCreateProject({ title, workspacePath: spaceDirectory.trim() || undefined });
      if (!project) throw new Error("空间创建失败，请重试。");
      setDraftProjectId(project.id);
      setSpaceDialogOpen(false);
    } catch (cause) {
      setSpaceError(cause instanceof Error ? cause.message : "空间创建失败，请重试。");
    } finally {
      setSpaceSaving(false);
    }
  };

  const draftProjectActions: OmniSelectMenuAction[] = [
    {
      label: "新建空间",
      icon: <FolderPlus size={14} strokeWidth={1.8} />,
      disabled: draftProjectLocked || !onCreateProject,
      onSelect: showSpaceDialog,
    },
    {
      label: "选择本地文件夹",
      icon: <FolderInput size={14} strokeWidth={1.8} />,
      disabled: draftProjectLocked || !onCreateProject,
      onSelect: () => { void chooseSpaceFolder(); },
    },
  ];

  useEffect(() => {
    let cancelled = false;
    void loadKnowledgeLibrary().then((payload) => {
      if (!cancelled) setKnowledgeCollections(payload.collections);
    }).catch(() => {
      if (!cancelled) setKnowledgeCollections([]);
    });
    return () => { cancelled = true; };
  }, []);

  const filteredTasks = useMemo(() => tasks.filter((task) => {
    if (filter === "enabled" && !task.enabled) return false;
    if (filter === "paused" && task.enabled) return false;
    const text = `${task.title} ${task.prompt} ${task.cron}`.toLocaleLowerCase();
    return text.includes(query.trim().toLocaleLowerCase());
  }), [tasks, filter, query]);

  const historyEntries = useMemo(() => history
    .map((entry) => ({ entry, task: tasks.find((item) => item.id === entry.taskId) }))
    .filter((item): item is { entry: ScheduleHistoryEntry; task: ScheduledTaskRecord } => !!item.task)
    .filter(({ entry }) => historyTaskId === null || entry.taskId === historyTaskId)
    .filter(({ entry, task }) => `${task.title} ${task.prompt} ${entry.message ?? ""}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
    .sort((a, b) => b.entry.occurredAt - a.entry.occurredAt),
  [history, tasks, historyTaskId, query]);

  useEffect(() => {
    if (!timeMenuOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (timeFieldRef.current?.contains(event.target as Node)) return;
      setTimeMenuOpen(false);
    };
    document.addEventListener("pointerdown", handlePointerDown);
    return () => document.removeEventListener("pointerdown", handlePointerDown);
  }, [timeMenuOpen]);

  const openTaskHistory = (taskId: string) => {
    setHistoryTaskId(taskId);
    setQuery("");
    setSection("history");
  };

  const openCreate = () => {
    setEditing(null);
    setDraft(createDraft());
    setDraftModelId(currentModel ?? "");
    setDraftProjectId(undefined);
    setError("");
    setCreating(true);
    setCreateMenuOpen(false);
    setIntervalMenuOpen(false);
    setIntervalSubmenu(null);
    setTimeMenuOpen(false);
    setIntervalMode(false);
    setIntervalHours(1);
  };
  const openTemplates = () => {
    setCreateMenuOpen(false);
    setTemplatePickerOpen(true);
  };
  const applyTemplate = (template: typeof TASK_TEMPLATES[number]) => {
    setEditing(null);
    setDraftModelId(currentModel ?? "");
    setDraftProjectId(undefined);
    const timeMatch = /^(\d{1,2}) (\d{1,2}) /.exec(template.cron);
    const nextTime = timeMatch ? `${timeMatch[2].padStart(2, "0")}:${timeMatch[1].padStart(2, "0")}` : "09:00";
    setInterval("daily");
    setRunTime(nextTime);
    setExpiresAt("");
    setDraft({ ...createDraft(), title: template.title, prompt: template.description, cron: template.cron });
    setError("");
    setTemplatePickerOpen(false);
    setCreating(true);
  };
  const createFromChat = () => {
    setCreateMenuOpen(false);
    onJumpToChat?.(
      "/save_scheduled_task 帮我创建一个定时任务。任务内容：[描述要做什么]。执行频率：[例如每天上午 9 点]。投递方式：系统通知/主窗口/指定会话。确认前请先复述我需要的任务计划。"
    );
    onBackToChat();
  };
  const openEdit = (task: ScheduledTaskRecord) => {
    setEditing(task);
    setDraftModelId(task.modelId ?? currentModel ?? "");
    const previousSessionProject = task.sessionId ? getSessionProjectId?.(task.sessionId) : null;
    const projectId = task.projectId ?? previousSessionProject ?? undefined;
    setDraftProjectId(projectId === DEFAULT_PROJECT_ID ? undefined : projectId);
    const cronMatch = /^(\d{1,2}) (\d{1,2}) \* \* \*$/.exec(task.cron);
    setInterval(cronMatch ? "daily" : "daily");
    setRunTime(cronMatch ? `${cronMatch[2].padStart(2, "0")}:${cronMatch[1].padStart(2, "0")}` : "09:00");
    setExpiresAt(task.expiresAt ? new Date(task.expiresAt).toISOString().slice(0, 10) : "");
    setDraft({
      ...EMPTY_DRAFT,
      title: task.title,
      prompt: task.prompt,
      cron: task.cron,
      permissionMode: task.permissionMode ?? getPermissionMode(),
      skillIds: task.skillIds ?? [],
      knowledgeCollectionId: task.knowledgeCollectionId ?? null,
      knowledgeCollectionName: task.knowledgeCollectionName ?? null,
      expertId: task.expertId ?? null,
      expertName: task.expertName ?? null,
      connectorIds: task.connectorIds ?? [],
    });
    setError("");
    setCreating(true);
  };
  const closeEditor = () => {
    setCreating(false);
    setEditing(null);
    setResourcePickerOpen(false);
    setError("");
    setTemplatePickerOpen(false);
    setInterval("daily");
    setIntervalMenuOpen(false);
    setIntervalSubmenu(null);
    setTimeMenuOpen(false);
    setIntervalMode(false);
    setIntervalHours(1);
    setRunTime("09:00");
    setExpiresAt("");
  };

  const saveTask = () => {
    const title = draft.title.trim();
    const prompt = draft.prompt.trim();
    if (!title || !prompt) { setError("请填写任务名称和提醒内容。"); return; }
    if (!editing && !draftModelId) { setError("请选择任务的执行模型。未配置模型时，请先前往设置。"); return; }
    let cron = "";
    let taskExpiresAt: number | null = null;
    let taskCreatedAt = editing?.createdAt ?? Date.now();
    try {
      if (intervalMode) {
        // 间隔模式：每小时/每 N 小时，从创建时间起每 N 小时触发一次。
        cron = `0 */${intervalHours} * * *`;
      } else if (interval === "once") {
        // 单次模式：只在选定时间触发一次（用 expiresAt 承载，触发后自动停用）。
        const parsed = new Date(onceAt);
        if (Number.isNaN(parsed.getTime())) throw new Error("单次触发时间无效。");
        if (parsed.getTime() < Date.now()) throw new Error("单次触发时间必须晚于当前时间。");
        taskExpiresAt = parsed.getTime();
        cron = "0 0 1 1 *";
      } else {
        const [hourText, minuteText] = runTime.split(":");
        const hour = Number(hourText);
        const minute = Number(minuteText);
        if (interval === "weekly") {
          cron = `${minute} ${hour} * * ${weekday}`;
        } else if (interval === "monthly") {
          cron = `${minute} ${hour} ${monthDay} * *`;
        } else if (interval === "yearly") {
        cron = `${minute} ${hour} ${monthDay} ${yearlyMonth} *`;
        } else {
          cron = `${minute} ${hour} * * *`;
        }
      }
      parseCron(cron);
    }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Cron 表达式无效。"); return; }
    let sessionId = editing?.sessionId ?? null;
    const projectId = draftProjectId || DEFAULT_PROJECT_ID;
    if (!editing && onCreateChatSession) {
      sessionId = onCreateChatSession({ title, prompt, projectId });
      if (!sessionId) { setError("任务会话创建失败，请稍后重试。"); return; }
    }
    const now = Date.now();
    const value: ScheduledTaskRecord = {
      id: editing?.id ?? crypto.randomUUID(), title, prompt, cron, target: "session",
      ...(draftModelId ? { modelId: draftModelId } : {}),
      ...(draft.permissionMode ? { permissionMode: draft.permissionMode } : {}),
      projectId,
      sessionId,
      skillIds: [...new Set(draft.skillIds ?? [])],
      knowledgeCollectionId: draft.knowledgeCollectionId ?? null,
      knowledgeCollectionName: draft.knowledgeCollectionName ?? null,
      expertId: draft.expertId ?? null,
      expertName: draft.expertName ?? null,
      connectorIds: [...new Set(draft.connectorIds ?? [])],
      enabled: editing?.enabled ?? true, expiresAt: taskExpiresAt, lastRunAt: editing?.lastRunAt ?? null,
      createdAt: taskCreatedAt, updatedAt: now,
    };
    onTasksChange((current) => editing
      ? current.map((task) => task.id === editing.id ? value : task)
      : [value, ...current]);
    closeEditor();
  };

  const confirmDelete = async (task: ScheduledTaskRecord) => {
    const taskRuns = history.filter((entry) => entry.taskId === task.id);
    const runSessionCount = new Set([
      ...(task.sessionId ? [task.sessionId] : []),
      ...taskRuns.flatMap((entry) => entry.sessionId ? [entry.sessionId] : []),
    ]).size;
    const approved = await requestConfirmation({
      source: "ui:delete_scheduled_task",
      title: "删除定时任务",
      summary: `从本机删除这项提醒计划及其 ${taskRuns.length} 条运行记录、${runSessionCount} 个运行会话。`,
      riskLevel: "destructive",
      details: [
        { label: "任务名称", value: task.title },
        { label: "运行记录", value: `${taskRuns.length} 条` },
        { label: "运行会话", value: `${runSessionCount} 个` },
      ],
      targets: [task.title],
      warning: "删除后任务、运行记录和关联运行会话都无法恢复。",
      confirmLabel: "确认删除",
    });
    if (!approved) return;
    try {
      await onDeleteTaskRecords(task.id);
      onTasksChange((current) => current.filter((item) => item.id !== task.id));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "删除任务记录失败，请重试。");
    }
  };

  const retryTask = async (task: ScheduledTaskRecord, delivery: ScheduleDeliveryRecord) => {
    if (delivery.status === "unknown") {
      const approved = await requestConfirmation({
        source: "ui:retry_scheduled_task",
        title: "重新运行任务",
        summary: "上次运行结果尚未确认，重新运行可能重复执行。建议先查看运行记录。",
        riskLevel: "write",
        details: [{ label: "任务", value: task.title }],
        warning: "重新运行会创建一次新的执行，旧记录会保留。",
        targets: [task.title],
        confirmLabel: "重新运行",
      });
      if (!approved) return;
    }
    onRetry(task.id);
  };

  useEffect(() => {
    if (!taskActionRequest || handledTaskActionRef.current === taskActionRequest) return;
    handledTaskActionRef.current = taskActionRequest;
    const task = tasks.find((item) => item.id === taskActionRequest.taskId);
    onTaskActionHandled?.();
    if (!task) return;
    if (taskActionRequest.action === "edit") openEdit(task);
    else if (taskActionRequest.action === "history") openTaskHistory(task.id);
    else void confirmDelete(task);
  }, [taskActionRequest]);

  return (
    <div className="scheduled-task-root flex h-full min-h-0 flex-col text-[var(--omni-app-text)]">
      <div className="scheduled-task-layout flex min-h-0 flex-1">
        <aside className="main-chat-nav">
          <button type="button" className="main-chat-nav__brand no-drag" title="Omni" aria-label="Omni">
            <img src="/omni-mark.svg" alt="" className="omni-knowledge-brand-icon" />
          </button>
          <div className="main-chat-nav__items">
            <button type="button" className="main-chat-nav__item no-drag" title="聊天" aria-label="聊天" onClick={onBackToChat}><MessageSquare size={18} strokeWidth={1.8} /></button>
            <button type="button" className="main-chat-nav__item no-drag" title="扩展中心" aria-label="扩展中心" onClick={onOpenMarketplace}><CapabilityIcon size={18} strokeWidth={1.8} /></button>
            <button type="button" className="main-chat-nav__item main-chat-nav__item--active no-drag" title="自动化任务" aria-label="自动化任务" aria-current="page"><Clock3 size={18} strokeWidth={1.8} /></button>
            <button type="button" className="main-chat-nav__item no-drag" title="知识库" aria-label="知识库" onClick={onOpenKnowledge}><KnowledgeBaseIcon size={18} strokeWidth={1.8} /></button>
          </div>
          <button type="button" className="main-chat-nav__item main-chat-nav__item--bottom no-drag" title="设置" aria-label="设置" onClick={onSettingsOpen}><Settings size={18} strokeWidth={1.8} /></button>
        </aside>

        <aside className="scheduled-task-nav" aria-label="自动化任务菜单">
          <div className="scheduled-task-nav__brand">
            <span className="scheduled-task-nav__brand-mark">
              <img src={omniIconSrc} alt="" />
            </span>
            <span className="scheduled-task-nav__brand-copy">
              <strong>Omni</strong>
              <span>桌面 AI 工作台</span>
            </span>
          </div>
          <div className="scheduled-task-nav__header">自动化任务</div>
          <div className="scheduled-task-nav__list">
            <button type="button" className={`scheduled-task-nav__item${section === "tasks" ? " is-active" : ""}`} aria-current={section === "tasks" ? "page" : undefined} onClick={() => setSection("tasks")}>
              <Clock3 size={16} strokeWidth={1.8} />自动化任务
            </button>
            <button type="button" className={`scheduled-task-nav__item${section === "history" ? " is-active" : ""}`} aria-current={section === "history" ? "page" : undefined} onClick={() => { setHistoryTaskId(null); setSection("history"); }}>
              <History size={16} strokeWidth={1.8} />运行历史
            </button>
          </div>
        </aside>

        <main className="scheduled-task-main min-h-0 min-w-0 flex-1">
          <header className="omni-workbench-header scheduled-task-header drag-region">
            <div className="scheduled-task-header__copy">
              <h1>{section === "tasks" ? "自动化任务" : "运行历史"}</h1>
            </div>
            <div className="scheduled-task-header__actions no-drag">
              {section === "tasks" && (
                <div className="scheduled-task-create-group">
                  <button type="button" className="scheduled-task-create" onClick={openCreate}><Plus size={16} />新建任务</button>
                  <button
                    type="button"
                    className="scheduled-task-create scheduled-task-create-caret"
                    aria-label="选择新建方式"
                    aria-expanded={createMenuOpen}
                    onClick={() => setCreateMenuOpen((current) => !current)}
                  ><ChevronDown size={16} strokeWidth={2.8} /></button>
                  {createMenuOpen && (
                    <div className="scheduled-task-menu scheduled-task-create-menu">
                      <button type="button" onClick={createFromChat}><MessageSquare size={14} />从对话新建</button>
                      <button type="button" onClick={openTemplates}><Pencil size={14} />从模板新建</button>
                    </div>
                  )}
                </div>
              )}
              <div className="omni-window-control-slot">{windowControls}</div>
            </div>
          </header>

          <section className="omni-workbench-content scheduled-task-page min-h-0 flex-1 overflow-y-auto" aria-label="自动化任务列表">
            <div className="scheduled-task-toolbar">
              {section === "tasks" ? <div className="scheduled-task-filters" aria-label="任务状态">
                {([
                  ["all", "全部", tasks.length],
                  ["enabled", "运行中", tasks.filter((task) => task.enabled).length],
                  ["paused", "已暂停", tasks.filter((task) => !task.enabled).length],
                ] as const).map(([key, label, count]) => (
                  <button key={key} type="button" aria-pressed={filter === key} className={filter === key ? "scheduled-task-filter is-active" : "scheduled-task-filter"} onClick={() => setFilter(key)}>
                    {label}<span>{count}</span>
                  </button>
                ))}
              </div> : <span className="scheduled-task-history-caption">{historyTaskId ? "当前任务的运行记录" : "每项任务最近一次结果"}</span>}
              <label className="scheduled-task-search"><Search size={15} /><input aria-label={section === "tasks" ? "搜索任务" : "搜索运行记录"} value={query} onChange={(event) => setQuery(event.target.value)} placeholder={section === "tasks" ? "搜索任务" : "搜索运行记录"} />{query && <button type="button" aria-label="清除搜索" onClick={() => setQuery("")}><X size={14} /></button>}</label>
            </div>
            {!creating && error && <p className="scheduled-task-issue" role="alert">{error}</p>}
            {section === "tasks" ? <>
            {filteredTasks.length ? (
              <div className="scheduled-task-list">
                {filteredTasks.map((task) => {
                  const delivery = deliveries[task.id];
                  const isRunning = runningTaskIds.includes(task.id);
                  const issue = issues[task.id];
                  const status = isRunning ? { label: "任务执行中", tone: "active" } : taskStatus(task, delivery, issue);
                  return (
                    <article key={task.id} className={`scheduled-task-row${task.enabled ? "" : " is-paused"}`}>
                      <div className="scheduled-task-content">
                        <div className="scheduled-task-title-line">
                          <h2>{task.title}</h2>
                          <div className="scheduled-task-actions">
                            <RowActionsMenu
                              label={`更多操作：${task.title}`}
                              groups={[
                                [
                                  { id: "run", label: isRunning ? "正在运行" : "立即运行", icon: isRunning ? <span className="scheduled-task-run-spinner" aria-hidden="true" /> : <Play size={16} />, disabled: isRunning || !task.enabled, onSelect: () => onRunNow(task.id) },
                                ],
                                [
                                  { id: "edit", label: "编辑", icon: <Pencil size={16} />, onSelect: () => openEdit(task) },
                                ],
                                [
                                  { id: "history", label: "运行历史", icon: <History size={16} />, onSelect: () => openTaskHistory(task.id) },
                                  ...(delivery && (delivery.status === "failed" || delivery.status === "unknown") && task.enabled ? [{ id: "retry", label: "重新运行", icon: <Clock3 size={16} />, disabled: isRunning, onSelect: () => { void retryTask(task, delivery); } }] : []),
                                ],
                                [{ id: "delete", label: "删除", icon: <Trash2 size={16} />, danger: true, onSelect: () => { void confirmDelete(task); } }],
                              ]}
                              footer={getSessionWorkspacePath ? (
                                <div className="scheduled-task-menu__workspace-item">
                                  <OpenWorkspaceMenuItem
                                    workspacePath={getSessionWorkspacePath(task)}
                                    onError={setError}
                                  />
                                </div>
                              ) : undefined}
                            />
                          </div>
                          <button type="button" role="switch" aria-checked={task.enabled} aria-label={`${task.enabled ? "暂停" : "启用"}${task.title}`} className={`scheduled-task-switch${task.enabled ? " is-on" : ""}`} onClick={() => onTasksChange((current) => current.map((item) => item.id === task.id ? { ...item, enabled: !item.enabled, updatedAt: Date.now() } : item))}><span /></button>
                        </div>
                        <p className="scheduled-task-prompt">{task.prompt}</p>
                        <div className="scheduled-task-meta">
                          <span><Clock3 size={13} />{describeCron(task.cron)}</span>
                          <span className="scheduled-task-card-status">{status.label}</span>
                        </div>
                        {(issue || delivery?.message) && <p className="scheduled-task-issue">{issue?.message ?? delivery?.message}</p>}
                        {!isRunning && delivery && (delivery.status === "unknown" || delivery.status === "failed") && (
                          <div className="scheduled-task-meta">
                            <button type="button" className="scheduled-task-recovery-action" onClick={() => openTaskHistory(task.id)}>查看记录</button>
                            {task.enabled && <button type="button" className="scheduled-task-recovery-action" onClick={() => { void retryTask(task, delivery); }}>重新运行</button>}
                          </div>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
              ) : (
              <div className="scheduled-task-empty">
                <div className="scheduled-task-empty-icon"><Clock3 size={22} strokeWidth={1.7} /></div>
                <h2>{query ? "没有找到匹配的任务" : filter === "all" ? "安排一个定时提醒" : filter === "enabled" ? "当前没有运行中的任务" : "没有已暂停的任务"}</h2>
                {!query && filter === "all" && <button type="button" className="scheduled-task-create" onClick={openTemplates}><Plus size={16} />从模板新建</button>}
              </div>
              )}
            </> : (
              <div className="scheduled-task-history" aria-label="最近运行记录">
                {historyEntries.length ? historyEntries.map(({ entry, task }) => {
                  const status = entry.status === "delivered"
                    ? { label: "已完成", tone: "active" }
                    : entry.status === "failed"
                      ? { label: "投递失败", tone: "warning" }
                      : entry.status === "claimed"
                        ? { label: "处理中", tone: "warning" }
                        : entry.status === "unknown"
                          ? { label: "结果待确认", tone: "warning" }
                          : { label: "已触发", tone: "muted" };
                  return (
                    <article
                      key={entry.id}
                      className="scheduled-task-history__row"
                      role={entry.sessionId && onOpenRunSession ? "button" : undefined}
                      tabIndex={entry.sessionId && onOpenRunSession ? 0 : undefined}
                      aria-disabled={!entry.sessionId || !onOpenRunSession || undefined}
                      aria-label={`${task.title}，${formatTime(entry.occurredAt)}，打开运行会话`}
                      title={entry.sessionId ? "打开本次运行的定时会话" : "此记录没有关联的运行会话"}
                      onClick={() => { if (entry.sessionId) onOpenRunSession?.(entry.sessionId); }}
                      onKeyDown={(event) => {
                        if ((event.key === "Enter" || event.key === " ") && entry.sessionId && onOpenRunSession) {
                          event.preventDefault();
                          onOpenRunSession(entry.sessionId);
                        }
                      }}
                    >
                      <div className="scheduled-task-title-line">
                        <h2>{task.title}</h2>
                        <span className={`scheduled-task-status is-${status.tone}`}><i />{status.label}</span>
                      </div>
                      <p className="scheduled-task-prompt">{entry.summary || task.prompt}</p>
                      <div className="scheduled-task-meta">
                        <span><History size={13} />{formatTime(entry.occurredAt)}</span>
                        <span>{entry.source === "manual" ? "手动运行" : "定时触发"}</span>
                        {entry.recovery && <span className="scheduled-task-recovery-badge">已安全恢复</span>}
                      </div>
                      {entry.message && <p className="scheduled-task-issue">{entry.message}</p>}
                      {entry.recovery && (
                        <p className="scheduled-task-recovery-note">
                          从已持久化的排队输入恢复；恢复前未派发外部工具操作。执行凭据 {entry.recovery.provider} · {entry.recovery.model}，第 {entry.recovery.attempt} 次恢复。
                        </p>
                      )}
                    </article>
                  );
                }) : (
                  <div className="scheduled-task-empty">
                    <div className="scheduled-task-empty-icon"><History size={22} strokeWidth={1.7} /></div>
                    <h2>{query ? "没有找到匹配的记录" : "暂无运行记录"}</h2>
                  </div>
                )}
              </div>
            )}
          </section>
        </main>
      </div>

      {templatePickerOpen && (
        <div className="omni-dialog-backdrop scheduled-task-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) closeEditor(); }}>
          <section ref={dialogRef} className="omni-dialog scheduled-task-template-dialog" role="dialog" aria-modal="true" aria-labelledby="scheduled-task-template-title" tabIndex={-1} onKeyDown={(event) => { if (event.key === "Escape") closeEditor(); }}>
            <header className="omni-dialog__header"><div><h2 id="scheduled-task-template-title">从模板添加</h2></div><button type="button" className="omni-dialog__close" aria-label="关闭" onClick={closeEditor}><X size={18} /></button></header>
            <div className="omni-dialog__body scheduled-task-template-grid">
              {TASK_TEMPLATES.map((template) => (
                <button key={template.title} type="button" className="scheduled-task-template-card" onClick={() => applyTemplate(template)}>
                  <span className="scheduled-task-template-card__title">{template.title}</span>
                  <span className="scheduled-task-template-card__desc">{template.description}</span>
                  <span className="scheduled-task-template-card__cron">{describeCron(template.cron)}</span>
                </button>
              ))}
            </div>
          </section>
        </div>
      )}

      {creating && (
        <div className="omni-dialog-backdrop scheduled-task-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) closeEditor(); }}>
          <section ref={dialogRef} className="omni-dialog scheduled-task-dialog" role="dialog" aria-modal="true" aria-labelledby="scheduled-task-dialog-title" tabIndex={-1} onKeyDown={(event) => { if (event.key === "Escape" && resourcePickerOpen) { event.stopPropagation(); setResourcePickerOpen(false); } else if (event.key === "Escape") closeEditor(); }}>
            <header className="omni-dialog__header"><div><h2 id="scheduled-task-dialog-title">{editing ? "编辑定时任务" : "新建定时任务"}</h2></div><button type="button" className="omni-dialog__close" aria-label="关闭" onClick={closeEditor}><X size={18} /></button></header>
            <div className="omni-dialog__body scheduled-task-form">
              <label className="omni-dialog__field scheduled-task-field-inline"><span className="omni-dialog__label">任务名称</span><input data-dialog-initial-focus maxLength={80} value={draft.title} onChange={(event) => setDraft((current) => ({ ...current, title: event.target.value }))} placeholder="输入任务名称" /></label>
              <div className="scheduled-task-chatbox">
                <textarea rows={5} value={draft.prompt} onChange={(event) => setDraft((current) => ({ ...current, prompt: event.target.value }))} placeholder="添加提示词" />
                <div className="scheduled-task-chatbox__toolbar">
                  <div className="scheduled-task-chatbox__toolbar-left">
                    <div className="scheduled-task-resource-anchor">
                      <button
                        type="button"
                        className="scheduled-task-chatbox__hint"
                        title="选择技能、知识库、专家或连接器"
                        aria-label="选择资源"
                        aria-haspopup="dialog"
                        aria-expanded={resourcePickerOpen}
                        onClick={() => setResourcePickerOpen((open) => {
                          if (open) return false;
                          setResourceTab(null);
                          return true;
                        })}
                      >
                        <Plus size={15} />
                      </button>
                      {resourcePickerOpen && (
                        <div className="scheduled-task-resource-picker" role="dialog" aria-label="选择任务资源">
                          <div className="scheduled-task-resource-picker__tabs" role="tablist" aria-label="资源类别" aria-orientation="vertical">
                            {([
                              ["skill", "技能", Sparkles],
                              ["knowledge", "知识库", BookOpen],
                              ["expert", "专家", UserRound],
                              ["connector", "连接器", Plug],
                            ] as const).map(([id, label, Icon]) => (
                              <button key={id} type="button" role="tab" aria-selected={resourceTab === id} className={resourceTab === id ? "is-active" : ""} onMouseEnter={() => setResourceTab(id)} onFocus={() => setResourceTab(id)} onClick={() => setResourceTab(id)}>
                                <Icon size={15} /><span>{label}</span><ChevronRight size={13} strokeWidth={1.8} className="scheduled-task-resource-picker__tab-chevron" />
                              </button>
                            ))}
                          </div>
                          {resourceTab && <div className="scheduled-task-resource-picker__submenu">
                            <div className="scheduled-task-resource-picker__content">
                              <div className="scheduled-task-resource-picker__list" role="tabpanel" aria-label={{ skill: "技能", knowledge: "知识库", expert: "专家", connector: "连接器" }[resourceTab]}>
                              {resourceTab === "skill" && (resourceOptions.skills.length ? resourceOptions.skills.map((item) => (
                                <label key={item.id} className="scheduled-task-resource-option">
                                  <input type="checkbox" checked={draft.skillIds?.includes(item.id) ?? false} onChange={(event) => setDraft((current) => ({ ...current, skillIds: event.target.checked ? [...new Set([...(current.skillIds ?? []), item.id])] : (current.skillIds ?? []).filter((id) => id !== item.id) }))} />
                                  <span><strong>{item.name}</strong><small>{item.description}</small></span>
                                </label>
                              )) : <p className="scheduled-task-resource-empty">没有已启用的技能</p>)}
                              {resourceTab === "knowledge" && (knowledgeCollections.length ? knowledgeCollections.map((item) => (
                                <label key={item.id} className="scheduled-task-resource-option">
                                  <input type="radio" name="scheduled-task-knowledge" checked={draft.knowledgeCollectionId === item.id} onChange={() => setDraft((current) => ({ ...current, knowledgeCollectionId: item.id, knowledgeCollectionName: item.name }))} />
                                  <span><strong>{item.name}</strong><small>{item.description || "知识库"}</small></span>
                                </label>
                              )) : <p className="scheduled-task-resource-empty">没有可用的知识库</p>)}
                              {resourceTab === "expert" && (resourceOptions.experts.length ? resourceOptions.experts.map((item) => (
                                <label key={item.id} className="scheduled-task-resource-option">
                                  <input type="radio" name="scheduled-task-expert" checked={draft.expertId === item.id} onChange={() => setDraft((current) => ({ ...current, expertId: item.id, expertName: item.name }))} />
                                  <span><strong>{item.name}</strong><small>{item.description}</small></span>
                                </label>
                              )) : <p className="scheduled-task-resource-empty">没有已启用的专家</p>)}
                              {resourceTab === "connector" && (resourceOptions.connectors.length ? resourceOptions.connectors.map((item) => (
                                <label key={item.id} className="scheduled-task-resource-option">
                                  <input type="checkbox" checked={draft.connectorIds?.includes(item.id) ?? false} onChange={(event) => setDraft((current) => ({ ...current, connectorIds: event.target.checked ? [...new Set([...(current.connectorIds ?? []), item.id])] : (current.connectorIds ?? []).filter((id) => id !== item.id) }))} />
                                  <span><strong>{item.name}</strong><small>{item.description}</small></span>
                                </label>
                              )) : <p className="scheduled-task-resource-empty">没有已启用的连接器</p>)}
                              </div>
                            </div>
                            <div className="scheduled-task-resource-picker__footer">
                              <span>{draft.skillIds?.length ?? 0} 项技能 · {draft.knowledgeCollectionId ? 1 : 0} 个知识库 · {draft.expertId ? 1 : 0} 位专家 · {draft.connectorIds?.length ?? 0} 个连接器</span>
                              <button type="button" onClick={() => setResourcePickerOpen(false)}>完成</button>
                            </div>
                          </div>}
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="scheduled-task-chatbox__actions">
                    <ModelSelector currentModel={draftModelId} onModelChange={setDraftModelId} />
                  </div>
                </div>
              </div>
              <div className="scheduled-task-group-field">
                <OmniSelect
                  ariaLabel="任务项目"
                  menuWidth={260}
                  leadingIcon={<FolderOpen size={14} strokeWidth={1.8} />}
                  value={draftProjectValue}
                  options={draftProjectOptions}
                  actions={draftProjectActions}
                  onChange={setDraftProjectId}
                  disabled={draftProjectLocked}
                />
                <PermissionModeSelector
                  scope="draft:scheduled-task-permission"
                  value={draft.permissionMode}
                  onChange={(mode) => setDraft((current) => ({ ...current, permissionMode: mode }))}
                  ariaLabel="任务权限模式"
                  title="选择任务权限"
                />
              </div>
              <div className="scheduled-task-plan-row">
                <label>
                  <div
                    className="scheduled-task-plan-field"
                    onMouseLeave={() => setIntervalSubmenu(null)}
                  >
                    <span className="scheduled-task-plan-field__prefix">重复：</span>
                    <button
                      type="button"
                      className="scheduled-task-plan-trigger"
                      aria-expanded={intervalMenuOpen}
                      onClick={() => {
                        setIntervalMenuOpen((open) => !open);
                        setIntervalSubmenu(null);
                      }}
                    >
                      <span className="scheduled-task-plan-trigger__value">
                        {intervalMode ? "间隔" : interval === "once" ? "单次" : interval === "weekly"
                          ? `每周 ${WEEKDAY_OPTIONS[weekday]}`
                          : interval === "biweekly"
                            ? `每双周 ${WEEKDAY_OPTIONS[weekday]}`
                            : interval === "monthly"
                              ? `每月 ${monthDay} 日`
                              : interval === "yearly"
                                ? `每年 ${yearlyMonth}月${monthDay}日`
                                : "每天"}
                      </span>
                      <ChevronDown size={14} strokeWidth={1.8} className={intervalMenuOpen ? "rotate-180" : ""} />
                    </button>
                    {intervalMenuOpen && (
                      <div className="scheduled-task-plan-menu">
                        {([
                          { value: "once", label: "单次" },
                          { value: "hourly", label: "间隔" },
                          { value: "daily", label: "每天" },
                          { value: "weekly", label: "每周", sub: true },
                          { value: "biweekly", label: "每双周", sub: true },
                          { value: "monthly", label: "每月", sub: true },
                          { value: "yearly", label: "每年", sub: true },
                        ] as Array<{ value: ScheduleInterval; label: string; sub?: boolean }>).map((option) => (
                          <div key={option.value} className="scheduled-task-plan-menu__row">
                            <button
                              type="button"
                              className={`scheduled-task-plan-menu__item ${interval === option.value && !option.sub ? "scheduled-task-plan-menu__item--active" : ""}`}
                              onMouseEnter={() => option.sub ? setIntervalSubmenu(option.value) : setIntervalSubmenu(null)}
                              onClick={() => {
                                if (option.sub) {
                                  setIntervalSubmenu(option.value);
                                } else {
                                  if (option.value === "hourly") {
                                    setIntervalMode(true);
                                  } else {
                                    setIntervalMode(false);
                                    setInterval(option.value);
                                  }
                                  setIntervalMenuOpen(false);
                                  setIntervalSubmenu(null);
                                }
                              }}
                            >
                              {option.label}
                              {option.sub && <ChevronRight size={13} strokeWidth={1.8} />}
                            </button>
                            {option.sub && intervalSubmenu === option.value && (
                              <div className="scheduled-task-plan-menu__submenu">
                                {option.value === "weekly" || option.value === "biweekly"
                                  ? WEEKDAY_OPTIONS.map((label, index) => (
                                      <button
                                        key={label}
                                        type="button"
                                        className={`scheduled-task-plan-menu__item ${weekday === index ? "scheduled-task-plan-menu__item--active" : ""}`}
                                        onClick={() => {
                                          setWeekday(index);
                                          setInterval(option.value);
                                          setIntervalMenuOpen(false);
                                          setIntervalSubmenu(null);
                                        }}
                                      >
                                        {label}
                                      </button>
                                    ))
                                  : option.value === "yearly" ? (
                                      <div className="scheduled-task-plan-day-columns">
                                        <div className="scheduled-task-plan-day-column">
                                          {MONTH_LABELS.map((label, monthIndex) => (
                                            <button
                                              key={label}
                                              type="button"
                                              className={`scheduled-task-plan-menu__item ${yearlyMonth === monthIndex + 1 ? "scheduled-task-plan-menu__item--active" : ""}`}
                                              onClick={() => {
                                                setYearlyMonth(monthIndex + 1);
                                                setInterval(option.value);
                                              }}
                                            >
                                              {label}
                                            </button>
                                          ))}
                                        </div>
                                        <div className="scheduled-task-plan-day-column">
                                          {DAY_OPTIONS.map((day) => (
                                            <button
                                              key={day}
                                              type="button"
                                              className={`scheduled-task-plan-menu__item ${monthDay === day ? "scheduled-task-plan-menu__item--active" : ""}`}
                                              onClick={() => {
                                                setMonthDay(day);
                                                setInterval(option.value);
                                                setIntervalMenuOpen(false);
                                                setIntervalSubmenu(null);
                                              }}
                                            >
                                              {day} 日
                                            </button>
                                          ))}
                                        </div>
                                      </div>
                                    )
                                    : DAY_OPTIONS.map((day) => (
                                      <button
                                        key={day}
                                        type="button"
                                        className={`scheduled-task-plan-menu__item ${monthDay === day ? "scheduled-task-plan-menu__item--active" : ""}`}
                                        onClick={() => {
                                          setMonthDay(day);
                                          setInterval(option.value);
                                          setIntervalMenuOpen(false);
                                          setIntervalSubmenu(null);
                                        }}
                                      >
                                        {day} 日
                                      </button>
                                    ))}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </label>
                <label>
                  <div className="scheduled-task-plan-field">
                    {intervalMode ? (
                      <>
                        <span className="scheduled-task-plan-field__prefix">每隔：</span>
                        <select
                          className="scheduled-task-plan-select"
                          value={intervalHours}
                          onChange={(event) => setIntervalHours(Number(event.target.value))}
                        >
                          {Array.from({ length: 12 }, (_, index) => index + 1).map((hour) => (
                            <option key={hour} value={hour}>{hour} 小时</option>
                          ))}
                        </select>
                      </>
                    ) : interval === "once" ? (
                      <>
                        <span className="scheduled-task-plan-field__prefix">时间：</span>
                        <input
                          type="datetime-local"
                          className="scheduled-task-plan-datetime"
                          value={onceAt}
                          onChange={(event) => setOnceAt(event.target.value)}
                        />
                      </>
                    ) : (
                      <>
                        <div
                          ref={timeFieldRef}
                          className="scheduled-task-time-field no-drag"
                          title="点击选择时间"
                          onPointerDown={(event) => {
                            if ((event.target as HTMLElement).closest(".scheduled-task-time-menu")) return;
                            setTimeMenuOpen((open) => !open);
                          }}
                        >
                          <span className="scheduled-task-plan-field__prefix">时间：</span>
                          <span className="scheduled-task-time-field__value">{runTime}</span>
                          <Clock3 size={14} strokeWidth={1.8} className="scheduled-task-time-field__icon" />
                          {timeMenuOpen && (
                            <div className="scheduled-task-time-menu">
                              <div className="scheduled-task-time-menu__column">
                                {[...Array(24).keys()].map((hour) => (
                                  <button
                                    key={hour}
                                    type="button"
                                    className={`scheduled-task-time-menu__item ${Number(runTime.split(":")[0]) === hour ? "scheduled-task-time-menu__item--active" : ""}`}
                                    onClick={() => setRunTime(`${String(hour).padStart(2, "0")}:${runTime.split(":")[1] || "00"}`)}
                                  >
                                    {String(hour).padStart(2, "0")}
                                  </button>
                                ))}
                              </div>
                              <div className="scheduled-task-time-menu__column">
                                {[...Array(60).keys()].map((minute) => (
                                  <button
                                    key={minute}
                                    type="button"
                                    className={`scheduled-task-time-menu__item ${Number(runTime.split(":")[1]) === minute ? "scheduled-task-time-menu__item--active" : ""}`}
                                    onClick={() => setRunTime(`${runTime.split(":")[0] || "00"}:${String(minute).padStart(2, "0")}`)}
                                  >
                                    {String(minute).padStart(2, "0")}
                                  </button>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                </label>
                <label>
                  <button
                    type="button"
                    className="scheduled-task-expiry"
                    title={expiresAt ? "点击修改有效期" : "点击设置有效期"}
                    onClick={(event) => {
                      const input = event.currentTarget.querySelector("input");
                      try {
                        input?.showPicker?.();
                      } catch {
                        // 与时间字段一致：input 自身接收点击，showPicker 仅作增强
                      }
                      input?.focus();
                    }}
                  >
                    <span className="scheduled-task-plan-field__prefix">有效期：</span>
                    <span className="scheduled-task-expiry__value">
                      {expiresAt
                        ? `${expiresAt.split("-").join("/")} 23:59`
                        : "长期有效"}
                    </span>
                    {expiresAt ? (
                      <span
                        role="button"
                        tabIndex={0}
                        className="scheduled-task-expiry__clear"
                        aria-label="清除有效期，恢复长期有效"
                        onClick={(event) => {
                          event.stopPropagation();
                          setExpiresAt("");
                        }}
                        onKeyDown={(event) => {
                          if (event.key === "Enter" || event.key === " ") {
                            event.stopPropagation();
                            setExpiresAt("");
                          }
                        }}
                      >
                        <X size={13} strokeWidth={1.8} />
                      </span>
                    ) : (
                      <Clock3 size={14} strokeWidth={1.8} className="scheduled-task-expiry__icon" />
                    )}
                    {/* 隐藏的日期输入：点击触发原生日期选择器，值变化立即同步到显示层 */}
                    <input
                      type="date"
                      value={expiresAt}
                      onChange={(event) => setExpiresAt(event.target.value)}
                      className="scheduled-task-expiry__input"
                      tabIndex={-1}
                      aria-hidden="true"
                    />
                  </button>
                </label>
              </div>
              {error && <p className="scheduled-task-form-error" role="alert">{error}</p>}
            </div>
            <footer className="omni-dialog__footer scheduled-task-dialog-footer">
              <button type="button" className="omni-dialog__button omni-dialog__button--secondary" onClick={closeEditor}>取消</button>
              <button type="button" className="omni-dialog__button omni-dialog__button--primary" onClick={saveTask}>{editing ? "确定" : "确定"}</button>
            </footer>
          </section>
        </div>
      )}
      {spaceDialogOpen && (
        <>
          <div className="omni-dialog-backdrop scheduled-task-space-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !spaceSaving) setSpaceDialogOpen(false); }} />
          <section
            ref={spaceDialogRef}
            className="omni-dialog scheduled-task-space-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="scheduled-task-space-title"
            tabIndex={-1}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.stopPropagation();
                if (!spaceSaving) setSpaceDialogOpen(false);
              }
            }}
          >
            <header className="omni-dialog__header">
              <div>
                <h2 id="scheduled-task-space-title">新建空间</h2>
              </div>
              <button type="button" className="omni-dialog__close" aria-label="关闭" disabled={spaceSaving} onClick={() => setSpaceDialogOpen(false)}><X size={18} /></button>
            </header>
            <div className="omni-dialog__body scheduled-task-space-form">
              <label className="omni-dialog__field">
                <span className="omni-dialog__label">空间名称</span>
                <input data-dialog-initial-focus maxLength={80} value={spaceName} onChange={(event) => setSpaceName(event.target.value)} placeholder="输入空间名称" />
              </label>
              <div className="omni-dialog__field">
                <span className="omni-dialog__label">工作目录</span>
                <div className="scheduled-task-space-directory">
                  <span title={spaceDirectory || undefined}>{spaceDirectory || "自动创建在空间存储位置"}</span>
                  <button type="button" className="omni-knowledge-button omni-knowledge-button--secondary" onClick={async () => {
                    try {
                      const selected = await openDialog({ directory: true, multiple: false, title: "选择空间工作目录" });
                      if (typeof selected === "string" && selected.trim()) setSpaceDirectory(selected.trim());
                    } catch (cause) {
                      setSpaceError(cause instanceof Error ? cause.message : "选择目录失败，请重试。");
                    }
                  }}>选择目录</button>
                  {spaceDirectory ? <button type="button" className="scheduled-task-space-directory__clear" onClick={() => setSpaceDirectory("")}>恢复默认</button> : null}
                </div>
                <span className="scheduled-task-space-hint">未指定目录时，会在空间存储根目录下创建同名文件夹。</span>
              </div>
              {spaceError ? <p className="scheduled-task-form-error" role="alert">{spaceError}</p> : null}
            </div>
            <footer className="omni-dialog__footer scheduled-task-dialog-footer">
              <button type="button" className="omni-dialog__button omni-dialog__button--secondary" disabled={spaceSaving} onClick={() => setSpaceDialogOpen(false)}>取消</button>
              <button type="button" className="omni-dialog__button omni-dialog__button--primary" disabled={spaceSaving} onClick={() => { void createSpace(); }}>{spaceSaving ? "创建中…" : "创建空间"}</button>
            </footer>
          </section>
        </>
      )}
    </div>
  );
}
