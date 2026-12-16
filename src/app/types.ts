export type ViewMode = "chat" | "knowledge" | "scheduled-tasks";
export type MinimizeBehavior = "taskbar" | "compact";
export type WindowPositionMode = "center" | "remember";
export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";
export type ShellMode = "auto" | "custom";

export type BasicSettings = {
  autoLaunch: boolean;
  minimizeBehavior: MinimizeBehavior;
  mainWindowWidth: number;
  mainWindowHeight: number;
  mainWindowPositionMode: WindowPositionMode;
  showCompactBall: boolean;
  /** 悬浮球聊天入口的可见性及用户自定义站点。 */
  compactChatEntries: CompactChatEntry[];
  followCursorScreen: boolean;
  openMainShortcut: string;
  switchPreviousModelShortcut: string;
  busyEnterBehavior: "steer" | "followup";
  /** 允许模型在当前工作空间内自动检索其它会话；默认关闭。 */
  autoSearchSessionHistory: boolean;
  /** 允许高置信度日常对话自动补充本地长期偏好；默认开启。 */
  autoUpdatePersonaProfile: boolean;
  /** 全局「默认工作空间」：未单独配置工作目录的项目/任务会话自动共用此目录 */
  defaultWorkspacePath: string;
  /** 新建空间的目录根路径；留空时使用应用数据目录下的 spaces 文件夹。 */
  spaceStorageRootPath: string;
  /** 命令执行 Shell 的自动/自定义模式；旧配置会按 shellPath 自动迁移。 */
  shellMode: ShellMode;
  /** 自定义 Shell 可执行文件路径；自动模式下为空。 */
  shellPath: string;
  /** WorkDSH 文件权限策略：只读 / 工作区写入 / 完全访问。 */
  sandboxMode: SandboxMode;
  /** 新会话默认权限；会话可单独切换。 */
  defaultPermissionMode: SandboxMode;
  /** 旧版二态开关；仅用于存量配置迁移，新增逻辑统一读取 sandboxMode。 */
  sandboxEnabled: boolean;
  /**
   * 子 Agent「能力强」模型（capable 档）：专家委派与显式 tier=capable 时选用。
   * 留空则回落到本轮主运行模型。对应 atomcode SubagentProvider 的 capable 层。
   */
  subAgentModel: string;
  /**
   * 子 Agent「轻量」模型（fast 档）：通用只读调研默认选用，追求低延迟低成本。
   * 留空则回落到 subAgentModel（再回落主运行模型）。对应 atomcode SubagentProvider 的 fast 层。
   */
  subAgentFastModel: string;
};

export type CompactChatEntry = {
  id: string;
  title: string;
  description: string;
  group: "common" | "domestic";
  kind: "main" | "external";
  url?: string;
  icon: ExternalChatEntry["icon"] | "link";
  enabled: boolean;
  custom?: boolean;
};

export type ExternalChatEntry = {
  id: string;
  title: string;
  description: string;
  group: "common" | "domestic";
  kind: "main" | "external";
  url?: string;
  icon:
    | "omni"
    | "chatgpt"
    | "claude"
    | "gemini"
    | "deepseek"
    | "copilot"
    | "poe"
    | "spark"
    | "zhipu"
    | "metaso"
    | "baichuan"
    | "qwen"
    | "yuanbao"
    | "doubao"
    | "iflytekcloud"
    | "link";
};

export type CompactReply = {
  question: string;
  answer: string;
  isError?: boolean;
};

export type PetThoughtStatus = "thinking" | "complete" | "error" | "cleared";

export type PetThoughtState = {
  thoughtId?: string;
  sessionId: string | null;
  sessionTitle: string;
  previewText: string;
  responseCount: number;
  status: PetThoughtStatus;
  updatedAt: number;
};
