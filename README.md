# Omni

基于 **Tauri 2 + React 19 + Rust** 构建的本地优先 AI 桌面工作台。

模型不仅能和你对话，还能直接读写本地文件、搜索代码、查 Git、跑命令、导出 Office 文档，并在你确认后执行写操作；本地文档可整理进知识库参与检索问答；界面还能收缩成悬浮窗或桌面宠物常驻桌面。应用数据主要存于本机 SQLite、会话 JSONL 及相关文件目录，不依赖 Omni 自有后端服务；在线模型和插件连接器仍可能访问各自的外部服务。

---

## ✨ 核心优势

| 优势 | 说明 |
|---|---|
| 🏠 **本地优先** | 数据保存在本机 SQLite、会话 JSONL 与文件目录；无 Omni 自有后端或账号依赖。断网时可使用本地功能，调用在线模型仍需联网。 |
| 🔌 **不绑任何模型** | OpenAI / Claude / Gemini / DeepSeek / Ollama（本地）平权切换，适配器层自动抹平厂商差异，换模型无需改业务代码。 |
| 🤖 **会真做事** | 31 个内置工具（文件 / 代码 / Git / 命令 / Office 导出 / 网页 / 编排）；具体可用范围受项目权限和操作确认控制。 |
| 🧠 **对思考模型友好** | 长首包自动续跑（不再因“长时间思考无首包”被误杀）；按模型派生的 reasoning 回传策略，DeepSeek-R1 / o 系 / Kimi 等正确工作。 |
| 🧩 **插件 + 专家协作** | 技能 / 工具 / 连接器 / 专家统一注册；专家团支持分工与协作流程，按阶段依赖调度成员并汇总结果。 |
| ⏱️ **定时任务** | 通过对话创建任务，支持立即运行、启停与运行历史；每次执行有独立会话，可在同一聊天页切换查看。 |
| 🛡️ **读写区别对待** | 读取无摩擦、写入才确认、敏感路径默认黑名单——既不被确认弹窗淹没，也不会让模型误删文件。 |
| 🪟 **长任务不断线** | 工具循环带安全预算，跑满自动续跑；上下文逼近窗口上限时先剪枝工具结果、再摘要压缩，而不是报错中断。 |
| ⚙️ **重活交给 Rust** | 文件搜索用 ripgrep 同款底层库、PDF/Office 解析与向量检索在原生层，命令跑在真 PTY 会话里，界面不掉帧。 |

---

## 核心能力

### 1. 会动手的对话（Function Calling）

模型不是只能“说”，它可以调用工具真的去做事。内置 31 个工具，具体可用范围受项目权限、沙箱和操作确认控制：

输入区的“+”菜单集中提供附件、专家、专家团和知识库选择；悬停或聚焦专家/知识库入口时，候选列表以独立浮层展开，不改变输入区布局。知识库来源默认收起，展开后按文档分组查看片段。

| 分组 | 工具 | 说明 |
|---|---|---|
| 会话 | `search_sessions` `read_session` | 按标题或内容检索历史会话、读取指定会话的上下文 |
| 文件 | `list_files` `read_file` `search_files` `write_file` `edit_file` | glob 列目录、分页读文件（带行号）、正则搜内容；写入与精确替换改文件（带 diff 预览与撤销） |
| 代码 | `code_outline` | 只看一个文件里声明了哪些类 / 函数 / 方法及其行号，不必把整份文件读进上下文 |
| Git | `git_info` `git_commit` `git_pr` | 读 status / log / diff / 分支，提交，推送并创建 PR |
| 导出 | `export_docx` `export_xlsx` `export_pptx` `export_md` | 生成 Office / Markdown 文档 |
| 网络 | `web_search` `web_fetch` | 网页搜索、抓取页面正文与关键链接 |
| 自动化 | `bash` `todo_write` | 在持久 shell 会话里执行命令；维护当前会话的任务清单 |
| 编排 | `agent` `use_skill` | 派发子 Agent 执行子任务；按需加载已安装技能的完整指令 |
| 助手 | `read_persona` `install_expert` `install_skill` | 读取长期记忆与助手人设、安装专家与技能；长期偏好由日常对话自动补充 |

几个刻意打磨的细节：

- **`search_files` 是 ripgrep 风格的**：支持正则/字面量/忽略大小写/前后上下文行，自动跳过二进制文件，并尊重 `.gitignore`。
- **`read_file` 会告诉模型预算**：返回结构化元信息 `[file-meta total=N offset=A returned=B lines=S-E truncated=Y/N]`，文件被截断时模型知道还剩多少、该用什么 offset 续读，而不是默默丢内容。
- **`bash` 是持久会话，不是一次性进程**：跑在真 PTY 里（Windows ConPTY），`cd` 与 `export` 跨调用保留，可以真的 `npm install` 完接着跑测试；单条命令超时**不杀会话**，返回已产生的部分输出。
- **`code_outline` 省上下文**：改大文件前先看结构，比先整份读进来便宜一个数量级。
- **执行过程可见**：每一次工具调用在时间线上展开，你可以看到它读了哪个文件、搜了什么、产出了什么；超长输出自动落盘并附路径，不丢内容。
- **长期偏好自动补充**：高置信度的日常对话会生成隐藏的 `<omni_profile_update>` 结构块，只更新 `userName`、`assistantName`、`personaDescription`、`longTermMemory`，按行增量合并去重，不覆盖人工编辑内容；可在设置中关闭。项目内事实仍走隐藏的 `<omni_memory>` 块。

### 2. 智能体编排（子 Agent）

主模型可以把子任务委托给子 Agent，而不必自己串行硬扛：

- **两种形态**：通用调研（缺省只读白名单）与专家模式（绑定专家的系统提示词、工具与技能）。
- **并行子任务**：一次可派发最多 5 个独立任务，并行执行后回填报告。
- **强弱模型路由**：通用调研走轻量快模型、专家任务走强模型，成本与质量自动平衡。
- **安全护栏**：子 Agent 深度上限为 1（禁止嵌套派发），长报告自动截断，失败以文本返回而非抛错。

### 3. 本地知识库（RAG）

把本地文档整理成可检索的知识，参与问答：

- 文本、Markdown、代码、`pdf`、`docx` 的导入与解析
- 三种检索模式混用：**hybrid / vector / keyword**
- 完整处理管线：`validate → parse → extract_assets → chunk → embed → index → finalize`
- 失败可重试、可取消、可重新解析/重新向量化，还有 dead-letter 队列与回放
- **多模态**：`docx`/`pdf` 里的嵌入图片会被抽取成资产，图片走 OCR、音频走 caption，作为子 chunk 持久化；命中图片 chunk 时会回滚到父文本 chunk 展示
- 知识库页面可在文档列表空白处右键打开上传入口；对话中的检索来源默认折叠，并按来源文档分组展开，避免片段过多时挤占消息正文

### 4. 多模型鲁棒适配（不绑模型）

同一套界面接 5 种模型后端，随时切换，且对“奇怪的模型/端点”做了大量鲁棒处理：

`OpenAI` · `Claude` · `Gemini` · `DeepSeek` · `Ollama`（本地模型）

流式响应、多模态输入、工具调用在各适配器层统一抽象，并在此之上额外提供：

- **参数自动兼容降级**：某端点拒绝某个请求参数（如某些模型不接受 `temperature`）时，自动识别并跳过该参数后重建请求，最多重试 2 次——无需为“某个模型又 400”反复改代码。
- **每模型独立参数**：温度 / 最大输出 / 是否流式 / 是否允许图片等偏好按模型分别保存，而非全局一份。
- **思考强度旋钮**：`reasoning_effort` 等经中立 `ChatOptions` 抽象，由引擎统一下发、各适配器映射到各自的 wire 格式（Claude 的 `thinking.budget_tokens`、Gemini 的 `thinkingConfig` 等）。
- **长思考不超时**：思考模型长时间不出首包时，自动触发首包超时续跑（最多 2 次指数退避），不再被误判为“无响应而中断”。
- **推理回传策略**：按模型名派生是否回传历史 `reasoning_content`（如 DeepSeek-v4 / Kimi / MiniMax 回传，R1 / GLM 不回传），避免“工具轮必须回传 reasoning 否则 400”的硬错误。
- **DeepSeek V4 上下文**：官方 V4 模型按 1M 上下文注册与发现（含 `context_window` / `max_output_tokens` 等字段），自定义模型保存时保留最大上下文配置。
- **用量看得见**：输入框旁有上下文用量面板，实时显示当前会话占用了窗口的多少，接近上限时才触发压缩。

### 5. 上下文治理（长会话不崩）

对话跑长之后真正的敌人是上下文窗口。Omni 的处理是一条有优先级的阶梯，且每一步都上屏可查：

1. **先剪枝、再摘要**：逼近窗口预算时，先把超长工具结果就地截断（保留头 + 尾，中间标注省略了多少字符），零 LLM 调用即降占用；工具结果本来就是上下文里最占地方的部分。
2. **摘要压缩**：仍超预算时，把最旧的一段历史压成一条摘要。
3. **无收益守卫**：如果摘要几乎和被压缩的原文一样长（白付一次调用），放弃摘要、直接丢最旧一轮。
4. **零 LLM 策略**：可切换 `token_budget` 策略，跳过摘要、用滑动窗口重置，牺牲上下文换成本。

工具循环本身也有预算：一段跑满自动续跑并提示预算延展；同一工具用同样参数连续重复调用（无进展）会被守卫拦截，避免写类操作的重复副作用。

### 6. 插件生态：一切皆插件

技能、工具、连接器、专家、项目预设统一抽象成 `PluginManifest`，由同一个注册表管理：

- **连接器**有两种形态——带 `provider` 的走模型适配器，不带的走 **MCP**（Model Context Protocol），由 Rust 侧拉起 stdio 子进程
- **SkillHub 技能市场**与**连接器仓库**可直接浏览安装，社区技能与专家团装完即为本地插件
- **项目预设**：把「一个项目该怎么起手」沉淀成可复用条目（起手句 + 项目指令），新建项目时一键套用
- 内置 4 个技能：**专家管理**、**任务规划**、**代码审查**、**技能创作**
- MCP 服务器需**显式信任**才会被拉起，改了启动命令会自动重置信任态

### 7. 专家与专家团

- 专家目录和已安装专家分开展示；目录专家需安装后才能参与对话，内置专家可直接使用。
- 专家可绑定已安装技能；工具由 Omni 运行环境提供，MCP 按当前项目连接和信任状态使用。
- 专家团由多个不同专家组成，可设置团队分工、主理人职责和可复用协作场景；阶段可配置依赖，满足依赖的阶段并行执行。
- 专家团成员的能力名称用于主要识别，昵称作为辅助信息；运行结果会记录成员汇报与任务状态。
- 对话制作的专家或专家团先保存为草稿，审阅后发布并安装才可使用；已安装的自建专家和专家团可编辑或卸载。

### 8. 桌面形态

- 主窗口、设置窗口、**紧凑悬浮窗**多窗口联动，会话状态**跨窗实时同步**（单写者 + 增量广播）
- **桌面宠物**模式（sprite 图集逐帧动画，含思考气泡/思考窗口）
- 系统托盘 + **全局快捷键**随时唤起
- 无边框透明窗口、窗口圆角与主题同步（浅色 / 深色 / 跟随系统）

### 9. 组织与自动化

- 按**项目**组织会话（而非平铺列表），每个项目可绑定工作目录、工具权限与知识库
- 聊天页支持终端 tab：可切换 `PowerShell` / `cmd.exe` 等 shell，tab 跟随实际打开的终端类型，悬浮显示删除入口
- 会话摘要独立于项目记忆保存；没有绑定项目或项目记忆范围关闭时，仍可保留会话摘要，但不会写入项目自动记忆
- 会话历史搜索、置顶、重命名
- 定时任务支持五字段 cron 和最近 24 小时补运行，可投递系统通知、主窗口或指定会话。指定会话任务会自动执行一轮模型回复；每次运行都会创建独立运行会话，聊天页右侧可按任务切换运行记录，失败可见并可手动重试。
- 本地备份与恢复：SQLite 快照连同会话、知识原件、人设、附件及应用数据根内的文件一起备份；恢复到空的新目录，重启后才切换，原目录保留。备份不含仓库内宠物美术资源、SkillHub 用户级安装目录或用户自行指定的外部工作区文件。
- 助手人设：自定义称呼、风格、系统提示词与长期记忆，随每轮对话注入

---

## 架构

### 分层

```text
┌──────────────────────────────────────────────────────────┐
│  前端 UI 层      React 19 · TypeScript · Vite 7          │
│                  Tailwind 4                              │
│  主窗口 / 悬浮窗 / 设置 / 知识库 / 产物 / 变更面板         │
├──────────────────────────────────────────────────────────┤
│  业务层          adapters（模型适配 · function calling）  │
│                  chat（引擎 · 工具 · 任务 · 压缩 · 知识库）│
│                  plugins（技能 / 连接器 / 专家 / 预设）   │
│                  agent-host（事件溯源会话 · 工具编排）    │
├─────────────── Tauri invoke / 事件 ──────────────────────┤
│  原生层 (Rust)   workspace_files（文件 · glob · 搜索）    │
│                  filemod（写入 · 撤销 · 快照）            │
│                  gittools · mcp · webtools · office_export│
│                  shellcmd · shell_session（持久 PTY）     │
│                  sandbox（受限 token）· tool_output_spill │
│                  knowledge*（解析 · 分块 · 向量 · 检索）  │
│                  persona · storage · backup · tray        │
├──────────────────────────────────────────────────────────┤
│  存储与外联       SQLite (rusqlite) · 本地文件系统         │
│                  远程模型 API · MCP 子进程                 │
└──────────────────────────────────────────────────────────┘
```

**职责边界**：UI 与业务逻辑全在 React/TypeScript，凡涉及文件、Git、数据库、子进程、外网的都下沉到 Rust，两侧只通过 Tauri 的 `invoke` 与事件通信。

### 关键设计

**一切皆插件**
技能、工具、连接器、专家、项目预设统一为 `PluginManifest`，由 `pluginRegistry` 单例管理。新增能力不需要改核心代码。

**Agent Host 与会话级工具目录**
`src/agent-host` 是独立的事件溯源 Agent 运行时，通过 Node SEA 打包成 `omni-agent-host` sidecar；Tauri 负责进程生命周期、事件转发和原生工具路由。每次会话都有独立工具目录，Omni 工具调用再通过 UI bridge 回到现有确认门执行，因此 sidecar 化不会绕过写入确认、沙箱或 UI 监听缺失时的默认拒绝策略。

**工具循环（Tool Loop）与安全预算**
`adapters/wireTools.ts` 把工具定义装配成模型的 function calling schema；主运行时由 `agent-core/runtime.ts` 在 Agent Host 中驱动「模型 → 调工具 → 拿结果 → 再问模型」的循环，`chat/engine.ts` 保留工具实现所需的引擎逻辑。工具步骤有明确的状态机：`running`（流式进行中）/ `interrupted`（已中断）/ 缺省（正常完成），中断后不会留下悬空的“假完成”步骤。

回答运行中可继续插话，Host 在下一次模型边界通过 `session.steer` 并入，不会丢弃中途消息；UI 会等到 Host idle 后收口，避免迟到 steer 的第二轮丢失。

**三层隔离**
- **项目级**：工作目录、工具白名单、知识库按项目隔离
- **会话级**：消息按会话隔离，运行 ID 防止并发串扰
- **任务级**：每次请求一个 task，写类工具按工作目录串行化，冲突走并发写确认

**安全模型**

| 层级 | 机制 | 说明 |
|---|---|---|
| P0 | 信任门 | MCP 走旁路不经工具白名单，未信任不拉起、不注入、不执行 |
| P1 | 确认门 | `git_commit` `git_pr`（改仓库状态 / 推远端）、`bash`（修改类命令）、`install_skill` `install_expert`（改插件库）执行前必须人工确认；受限文件模式被拒绝后，模型必须同时提交 `sandbox_permissions` 与 `justification`，经用户批准后才可对本次调用升权 |
| P2 | 路径围栏 | `read-only` 拒绝一切写入；`workspace-write` 同时约束 shell、文件工具和 Office 导出，只允许当前工作区与系统临时目录；`danger-full-access` 仍需经过 No-Go Zones 与有意的越界确认 |

确认门有几条硬约定：**没有 UI 监听时默认拒绝**（宁可失败也不静默放行）、**5 分钟无响应自动拒绝**（不让工具循环永久挂起）、**会话级授权只对读/写生效**（破坏性与不可逆操作必须每次确认）、**沙箱升权只对当前一次精确调用生效**，不会修改常驻设置。

**读取完全放开**——模型拿到绝对路径可以直接读，不需要授权；写入才需要确认。此外对 `~/.ssh`、`~/.aws`、系统凭据文件等敏感路径有默认读取黑名单。

**命令执行的兜底**
文件权限按 WorkDSH 的三档模型执行：`read-only`、`workspace-write`、`danger-full-access`。Windows 受限档使用 `WRITE_RESTRICTED` Token、能力 SID、目录 ACL 与 Low Integrity；macOS 使用 `/usr/bin/sandbox-exec` 的 Seatbelt profile，以 `deny file-write*` 为底、只放行工作区与临时目录。两个平台都在后端初始化或策略生成失败时 fail-closed。同一有效模式也覆盖 `/write_file`、`/edit_file` 和 `/export_*`，不能从 `bash` 换工具绕过。环境变量另走白名单，密钥不进子进程；危险命令仍由前端硬拦截，修改类命令仍逐次确认。

**产出归档**
导出物与会话快照按 `产出根目录/项目/会话` 三级目录落盘；上传的非图片附件会在发送时复制成快照，原文件被移动或删除后仍可读。删除会话或项目时按关联级联清理。

---

## 为什么这样设计

**本地优先，数据在自己手里**
单文件 SQLite 存全部数据，没有后端、没有账号、没有云端同步。断网可用（除调用模型 API 外）。

**重活交给 Rust，界面不掉帧**
遍历几万文件、逐行正则匹配、解析 PDF/Office、跑向量检索、维持一个常驻 PTY 会话——这些都在 Rust 侧。文件搜索直接用了 ripgrep 同款底层库（`ignore` + `globset` + `regex`），而不是在 WebView 里用 JS 硬扛。

**读写区别对待，而不是一刀切**
很多助手要么什么都问、要么什么都放行。Omni 的思路是：读取无摩擦（这是助手最常做的事），写入才拦截确认，再用路径围栏兜住最坏情况。既不让确认弹窗淹没你，也不会让模型误删文件。

**能力对模型透明**
工具返回结构化元信息而不是隐式字符串约定——文件被截断会明确告知总量与偏移，搜索结果带行号。模型知道自己“看到了多少”，才不会编造没读到的内容。

**不绑任何模型，且对“野模型”鲁棒**
适配器层抽象掉厂商差异，云端模型与本地 Ollama 平权。换模型不需要改任何业务代码。更进一步，参数自动兼容降级、每模型独立参数、思考强度旋钮、长首包续跑与推理回传策略，让那些“非标准”或“思考很久才出字”的端点也能稳定工作，而不是遇到一个 400 或超时就要改代码。

**长任务不半途而废**
工具循环带安全预算与无进展守卫：预算用尽会自动续跑而非失败，重复无效调用会被拦截，收尾统一给出可继续的提示；上下文逼近上限时按「剪枝 → 摘要 → 丢最旧」的阶梯降级，而不是把整段会话判死。整个过程对用户是“进度可见、可接管”的，而非黑盒卡死。

---

## 技术栈

| 层 | 技术 |
|---|---|
| 桌面运行时 | **Tauri 2**（多窗口、托盘、全局快捷键、protocol-asset）+ opener / shell / dialog / clipboard 官方插件 |
| 前端 | **React 19** · **TypeScript 5.8** · **Vite 7** · **Tailwind CSS 4** |
| 渲染增强 | react-markdown + remark-gfm、`@file-viewer`（PDF/Office 内嵌预览）、pdfjs-dist、mammoth、lucide-react、`@lobehub/icons-static-svg`（模型图标）、`@fontsource-variable/noto-sans-sc` |
| 原生层 | **Rust**：rusqlite（bundled）、reqwest + tokio、`ignore` + `globset` + `regex`、portable-pty（持久 shell）、`zip` / `quick-xml` / `lopdf` / `image`、serde |
| 数据 | **SQLite** |
| 测试 | Vitest（前端）· `cargo test --lib`（Rust；最新验证记录见 [docs/HANDOVER.md](docs/HANDOVER.md)）· TypeScript 严格模式 |

---

## 目录结构

```text
omni/
├── src/                    # React 前端
│   ├── adapters/           # 模型适配器（OpenAI/Claude/Gemini/DeepSeek/Ollama）+ function calling
│   ├── chat/               # 对话引擎、工具执行、压缩、任务、权限、记忆、知识库接入
│   ├── plugins/            # 插件注册表、MCP 客户端、SkillHub、连接器仓库、项目预设
│   ├── components/         # 界面组件（聊天、产物、变更、知识库、宠物、设置…）
│   ├── hooks/              # 运行时状态（useChatRuntime、窗口与紧凑模式控制等）
│   ├── config/manifests/   # 工具与项目的单一事实来源
│   ├── app/                # 存储、设置、窗口、产出归档、宠物资源
│   └── styles/             # 分域 CSS（globals / chat / compact / knowledge / …）
├── src-tauri/              # Rust 原生层
│   ├── workspace_files.rs  # 文件读写、glob 列目录、内容搜索
│   ├── filemod.rs          # 文件写入 / 编辑 / 撤销快照
│   ├── gittools.rs         # Git 只读 / 提交 / PR
│   ├── mcp.rs              # MCP stdio 客户端
│   ├── shellcmd.rs         # 一次性命令执行
│   ├── shell_session.rs    # 持久 PTY shell 会话
│   ├── sandbox.rs          # Windows ACL + macOS Seatbelt 文件沙箱
│   ├── tool_output_spill.rs# 超长工具输出落盘
│   ├── office_export.rs    # 导出与路径围栏
│   ├── persona.rs          # 人设与长期记忆文件
│   ├── knowledge/          # 知识库：解析、分块、嵌入、检索
│   ├── knowledge_pipeline/ # 摄取管线、任务队列、多模态
│   ├── storage.rs / backup.rs # 数据存取与备份
│   └── webtools.rs         # 网页搜索与抓取
├── docs/                   # 规格、流程与计划文档
├── scripts/                # 宠物图集等工作流脚本
└── public/                 # 静态资源与宠物资源
```

---

## 快速开始

### 环境要求

- Node.js 20+
- pnpm 10+
- Rust stable
- Windows：需安装 Tauri 所需的 MSVC C++ 工具链；开发与 Windows 安装包已验证
- macOS：GitHub Actions 可构建 Apple Silicon 与 Intel 的 DMG；当前 CI 检查不等同于 Mac 实机 UI 验收

macOS 实机交互仍需按 [docs/manual-smoke-checklist.md](docs/manual-smoke-checklist.md) 验收。公开分发前还需配置 Apple Developer ID 签名与公证；Windows 安装包目前也未做代码签名。平台验证状态以 [docs/HANDOVER.md](docs/HANDOVER.md) 为准。

### 安装

```bash
pnpm install
```

### 运行

```bash
pnpm tauri dev
```

这会同时编译 Rust 后端与前端、拉起桌面窗口，并支持热重载。这是运行应用的**主要命令**。
它也会先构建当前平台的 Agent Host sidecar，聊天轮次默认走事件溯源 Host 运行时。

> 只跑 `pnpm dev` 只会启动 Vite 网页，没有桌面窗口、没有 Tauri 运行时、也没有本地 SQLite 或 Agent Host，
> 一般只用于纯前端调试。所有聊天轮次（主对话、宠物窗口、子 Agent）统一经 Agent Host 执行，不再提供旧引擎回退开关。

Vite 开发端口固定为 `15420`，`tauri dev` 复用它作为前端入口。

> 端口选在 Windows 动态端口范围（默认 `1024-15000`）之外。若落在范围内，可能被 Hyper-V / WSL / Docker
> 整段预留（`netsh interface ipv4 show excludedportrange protocol=tcp` 可查），绑定时报
> `EACCES: permission denied`。改动端口时需同步 `vite.config.ts`、`src-tauri/tauri.conf.json`（`devUrl`）与本处。

### 构建

```bash
pnpm build              # 前端
pnpm build:desktop      # 前端 + 当前平台 Agent Host sidecar
pnpm agent-host:build   # 只生成当前平台 sidecar
pnpm agent-host:smoke   # 真实 sidecar 两轮工具调用、重启回放与会话删除
pnpm tauri build        # 桌面应用
```

---

## 知识库能力边界

- 文本、Markdown、代码、`pdf`、`docx` 支持导入解析
- 图片和音频需在对应知识库开启并配置多模态模型后再上传
- 当前版本不支持视频上传

RAG 内部流程见 [docs/rag-flow.md](docs/rag-flow.md)。

---

## 宠物资源脚本

宠物图集（sprite atlas）相关工作流：

```bash
pnpm pet:v2:plan
pnpm pet:v2:normalize
pnpm pet:v2:compose
pnpm pet:v3:plan
pnpm pet:v3:normalize
pnpm pet:v3:compose
```

脚本会操作 `output/` 下的生成资源。

---

## 相关文档

- [docs/rag-flow.md](docs/rag-flow.md) — 知识库 RAG 流程
- [docs/manual-smoke-checklist.md](docs/manual-smoke-checklist.md) — 手工冒烟清单
- [docs/dependency-risk-audit.md](docs/dependency-risk-audit.md) — 依赖风险审计
- [docs/roadmap/task-checklist.md](docs/roadmap/task-checklist.md) — 任务清单路线
- [docs/roadmap/ui-visibility-checklist.md](docs/roadmap/ui-visibility-checklist.md) — 界面可见性清单
- [docs/pet-atlas-spec.md](docs/pet-atlas-spec.md) — 宠物图集规格
- [docs/pet-v2-workflow.md](docs/pet-v2-workflow.md) — 宠物资源工作流
- [docs/superpowers/](docs/superpowers) — 设计规格（`specs/`）与实施计划（`plans/`）
