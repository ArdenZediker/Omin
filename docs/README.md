# 文档索引

| 文档 | 用途 | 状态 |
|---|---|---|
| [HANDOVER.md](HANDOVER.md) | 当前实现、验证记录和接手提示 | 持续更新 |
| [planning/IMPL_macos-build-verification-desktop-completion.md](planning/IMPL_macos-build-verification-desktop-completion.md) | 桌面版八项收尾计划与逐项验收 | 已评审，实施中 |
| [manual-smoke-checklist.md](manual-smoke-checklist.md) | 原生桌面交互验收 | 待本轮复核 |
| [testing/TestCase-macos-build-verification-desktop-completion.md](testing/TestCase-macos-build-verification-desktop-completion.md) | 桌面版收尾验收用例与 C1–C8/T02–T12 覆盖映射 | 已建立，待终审执行 |
| [testing/TestReport-macos-build-verification-desktop-completion.md](testing/TestReport-macos-build-verification-desktop-completion.md) | 桌面版收尾亲验收报告骨架 | DRAFT，待独立复跑和原生验收 |
| [rag-flow.md](rag-flow.md) | 知识入库和检索流程 | 参考 |

### 技术调研

| 文档 | 用途 | 状态 |
|---|---|---|
| [research/v2.0-工具权限技能与子Agent架构审计.md](research/v2.0-工具权限技能与子Agent架构审计.md) | **架构审计**：对比 DeepSeek Harness 与 Omni 当前工作树的工具注册、执行权限、技能加载和子 Agent 入口，附具体分支与源码行号 | 静态源码核准（2026-12-13；未做实机权限或后台任务验证） |
| [research/macos-build-verification-悬浮球窗口框架调研.md](research/macos-build-verification-悬浮球窗口框架调研.md) | **技术调研**：比较 GitHub 上 Tauri、Electron、Qt/PyQt、WPF、Win32/Rust 的悬浮窗模式，并对比 Omni 当前架构 | 调研稿（2026-11-08，含方案建议） |
| [research/macos-build-verification-Tauri透明窗口浮层菜单闪烁.md](research/macos-build-verification-Tauri透明窗口浮层菜单闪烁.md) | **技术调研**：分析 Tauri/WebView2 透明窗口的几何与首帧时序风险，提供 instrumentation、固定宿主和独立 popup 的 A/B 决策门 | 调研稿（2026-11-08，静态分析；未做运行时验证） |
| [research/macos-build-verification-宠物菜单边缘闪烁方案验证.md](research/macos-build-verification-宠物菜单边缘闪烁方案验证.md) | **技术调研**：结合最新 GIF 与当前代码，区分菜单关闭与重绘闪帧，并比较固定 viewport 和独立 popup | 调研稿（2026-11-09，静态分析 + GIF 帧观察；待运行时验证） |
| [research/macos-build-verification-上下文优先级与召回排序.md](research/macos-build-verification-上下文优先级与召回排序.md) | **技术调研**：核验上下文管理文章并对比 Omni 的召回排序、近期保护和预算压缩策略 | 首期已实施（2026-11-27；回归测试通过，真实质量对照待观察） |
| [research/v2.0-WorkBuddy-expert-library-size.md](research/v2.0-WorkBuddy-expert-library-size.md) | **技术调研**：评估 WorkBuddy 专家/专家团完整包对 Omni 体积的影响，比较内置、按需和独立离线数据包方案 | 调研稿（2026-12-01；全量包体积待低频实测） |
| [research/v2.0-WorkBuddy-vs-Omni能力差距.md](research/v2.0-WorkBuddy-vs-Omni能力差距.md) | **技术调研**：对照 WorkBuddy 5.11.3 与 Omni 当前代码，区分任务工作台、企业连接、浏览器自动化和插件供给差异 | 调研稿（2026-12-01；静态对照，账号权限与实机差异待验） |
| [research/v2.0-WorkBuddy专家目录按需下载.md](research/v2.0-WorkBuddy专家目录按需下载.md) | **技术调研**：评估将 WorkBuddy 轻量专家目录渲染到 Omni，并在使用时按需下载专家包的方案、安全边界与分阶段路径 | 调研稿（2026-12-01；基于公开清单、下载器源码及 Omni 当前实现） |
| [research/v2.0-WorkDSH-歧义澄清闭环.md](research/v2.0-WorkDSH-歧义澄清闭环.md) | **技术调研/实现记录**：依据最新 DeepSeek Harness 源码对齐追问 composer 接管、同轮等待及跳过答案协议 | 首期已实施（2026-12-04；定向测试通过，原生桌面和模型行为待实测） |
| [research/v2.0-DeepSeekHarness对齐盘点.md](research/v2.0-DeepSeekHarness对齐盘点.md) | **技术调研**：盘点 Omni 明确借鉴 DeepSeek Harness 的功能，区分协议对齐、思路适配、WorkDSH 来源和 Omni 原生实现 | 静态源码对照（2026-12-04；最新版本地 checkout，未运行时验证） |
| [research/v2.0-DeepSeekHarness升级机会清单.md](research/v2.0-DeepSeekHarness升级机会清单.md) | **技术调研/实施跟踪**：按替换、新增、补齐排序；覆盖持久调度、会话权限、计划审批、稳定轮次导航、技能实际调用证据和运行恢复凭据 | 持续推进（2026-12-05；权限隔离/计划门首期通过定向测试，Host 持久调度和统一运行台账仍未完成） |
| [research/v2.0-DeepSeekHarness-Agent运行机制对齐审计.md](research/v2.0-DeepSeekHarness-Agent运行机制对齐审计.md) | **技术调研与实施跟踪**：对照 Omni 与 DSH 的主循环、上下文构建、流式持久化、压缩恢复、工具调度、子 Agent 与 Schedule 所有权；记录部分实现及未闭环差距 | 持续实施（2026-12-13；runtime-context 与 Host 项目指令快照接入，85 项定向测试和类型检查通过；架构仍未整体对齐） |
| [research/v2.0-DeepSeekHarness运行恢复与调度闭环.md](research/v2.0-DeepSeekHarness运行恢复与调度闭环.md) | **实施记录**：Agent Host 冷启动收尾、Inbox 恢复、定时任务运行历史关联与手动重试闭环 | 首期已实施（2026-12-04；全量测试与生产构建通过，崩溃注入和桌面联调待验） |
