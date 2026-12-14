# DSH Runtime Bridge

把本机的 AGY、Codex、WorkBuddy 三条命令行 Agent 接进 DSH Desktop：既是原生模型下拉框里的三路 Runtime，也是 DSH 原生子代理的提供方，并统一接管上下文、技能、MCP、审批与会话恢复。

界面仍是 DSH 原生界面：不新增对话输入框按钮，不替换主界面，不另开网页。

## 与 `dsh-workplace-pro` 的关系

这两个插件**各自独立、按需安装**，同时安装时形成完整的多项目 × 多 Runtime 编排闭环：

- **单独安装 `dsh-runtime-bridge`（本插件）**：将本机 AGY / Codex / WorkBuddy 接入 DSH 原生模型下拉框与原生子代理（`/agy`、`/codex`、`/workbuddy`），无需依赖项目工作台。
- **单独安装 [`dsh-workplace-pro`](https://github.com/vansonffff/dsh-workplace-pro)**：提供多项目工作台、双列会话、跨会话交接、工作区组合、日历/滴答同步与多目录授权，直接使用 DSH 原生模型即可运行。
- **同时安装两者**：`dsh-runtime-bridge` 负责底层 CLI 执行、模型发现、图片透传、`file://` 链接归一化与插件唤醒投递；`dsh-workplace-pro` 负责上层项目主会话（`/lead`）拆解、路由分流、编排批次、双 CLI 双向通信（`ask` / `reply` / `send`）、轻量 DAG 与人工决策门。

## 功能一览

| 能力 | 说明 |
|---|---|
| 三路原生模型供应商 | 模型下拉框出现 `AGY CLI Runtime`、`Codex CLI Runtime`、`WorkBuddy CLI Runtime` 三组，支持原生思考强度选择；切回 DSH 原生模型即恢复原执行方式 |
| 原生子代理 | 注册 `agy`、`codex`、`workbuddy` 三个 SubagentProvider，由官方 `dsh-tool-subagent` 暴露为 `subagent_agy` / `subagent_codex` / `subagent_workbuddy`，并接入顶部子代理栏 |
| 非阻塞命令派发 | `/agy`、`/codex`、`/workbuddy`、`/runtime` 把输入框里的一句话交给对应子代理，输入框立即清空，结果以普通 Markdown 气泡返回 |
| 子代理默认模型与思考强度 | 设置页按 Runtime 分别指定；模型留空取模型目录首项，强度留空取模型默认档位，模型未宣告的强度不会下发 |
| 项目上下文打通 | 自动发现 DSH 全局、工作区与预设技能，只向 CLI 注入名称、简述与 `SKILL.md` 绝对路径；同时透传项目级与全局 `AGENTS.md` 路径，并提示按需使用 `mnemon --readonly recall` 与 `kdocs-cli` |
| 共享技能 | `auto` 自动共享全部模型可调用技能，`manual` 仅共享名单内技能，`off` 关闭；工作区外的技能目录自动通过 `--add-dir` 或等价参数开放 |
| Magpie MCP 挂载 | Codex 与 WorkBuddy 按同一 MCP Hub 地址挂载（默认 `http://127.0.0.1:3425/mcp/magpie/hub`，留空不挂载）；AGY 默认复用本机 AGY 自身的 Magpie 配置 |
| 跨 Runtime 自动交接 | 同一会话切换到另一路 Runtime 时，自动带上前序真实对话（最多 6 轮、约 4000 字），折叠思考区首行标注「承接前序 N 轮」 |
| 闲置子进程回收 | 默认 15 分钟无活动即关闭常驻子进程释放内存，磁盘绑定保留，下次发消息自动恢复 |
| 左栏 Runtime 图标 | 会话行显示最近一次助手回复来自哪路 CLI，切回 DSH 原生模型并收到回复后隐藏 |
| Codex 图片输入 | 透出 Codex 模型的图片输入模态，优先将 DSH 图片附件转为 `localImage` 路径（无本地文件时回退 data URL）发送给 `codex app-server` |
| AGY 文件链接归一化 | 输出桥接层对 `text` 流做跨 chunk 安全的 Markdown 链接归一化，自动将 AGY 输出的 `file://` 路径转为 DSH 原生可点击预览的裸路径并保留行号锚点 |
| 插件编排唤醒投递 | 白名单放行 `plugin:dsh-workplace-pro` 唤醒消息并合并末轮连续 `inject + steer`（继续严格屏蔽 `dsh-mnemon` 等后台注入），支撑与 `dsh-workplace-pro` 的原生↔CLI 及 CLI↔CLI 双向通信 |
| 安全与审批 | 复用 DSH 审批弹窗，权限请求只接受一次性放行；审批详情附脱敏参数摘要；默认开启本地沙箱；Codex 桥接 `mcpServer/elicitation/request` MCP 调用审批并过滤非真实目录的可写根 |
| 旧接口兼容 | 保留 `runtime_dispatch` 工具、`/agy-status`、`/agy-new` 与 AGY 早期扁平配置字段 |

## 运行要求

- macOS。当前验证环境为 macOS arm64 + DSH Desktop。
- DSH Desktop `>=0.3.0-rc.1 <0.4.0`（接受任意 0.3.x，兼容 `0.3.0-rc.1` / `0.3.0-rc.2`）。使用 Desktop `0.2.2-rc.5` 时，请安装 Runtime Bridge `0.1.0-dev.12`。
- 三路 CLI 各自安装并完成登录；只用其中一路时，只配置那一路即可。
  - AGY：`agy`（开发时实测 `1.5.21`）。
  - Codex：`codex`（开发时实测 `codex-cli 0.166.0`）。
  - WorkBuddy：独立版 `codebuddy` 优先，缺失时回退 `WorkBuddy.app` 内置 CLI。
- AGY 与 Codex 的默认代理为 `http://127.0.0.1:7897`：macOS 桌面 GUI 启动的进程不继承终端代理环境变量，留空表示显式直连。

## 安装

在 DSH Desktop 的「插件」页安装打包好的 `dsh-runtime-bridge-<版本>.tgz`，然后重启 DSH。安装后出现在「插件 → dsh-runtime-bridge」的设置页。

源码开发时，desktop profile 以 `link:` 方式安装本目录；修改 `lib/client.js` 后刷新页面或重启宿主即可生效，修改宿主侧代码需要重启。

卸载插件不会删除会话绑定（位于 `DSH_HOME/dsh-runtime-bridge/sessions`，每条绑定一个 JSON 文件，按 Runtime、DSH 会话、工作区真实路径与任务键隔离）。绑定只记录会话标识与状态；各 CLI 的原生会话历史由对应 CLI 管理。需要彻底清除时删除该目录。

## 快速上手

1. 安装并在设置页确认要用的 Runtime 已启用，按需填写 CLI 路径、代理与执行模式。
2. 在 DSH 原生模型下拉框选择 `AGY CLI Runtime` / `Codex CLI Runtime` / `WorkBuddy CLI Runtime` 下的模型，主对话即由该 CLI 执行。
3. 想让 DSH 原生模型当主编排层时，在原生模型会话里用 `/agy <任务>`、`/codex <任务>`、`/workbuddy <任务>` 或 `/runtime <agy|codex|workbuddy> <任务>` 派生子代理。
4. 在设置页为每路 Runtime 指定子代理默认模型与默认思考强度；留空表示自动。
5. 用 `/runtime-status` 查看三路会话绑定与工作区，用 `/runtime-new [agy|codex|workbuddy|all]` 重置绑定。

## 设置项

设置页按「通用上下文 + 三路 Runtime」分组，全部写入 DSH 官方插件配置，保存后后续调用立即生效。

| 分组 | 字段 | 默认 | 说明 |
|---|---|---|---|
| 通用 | `injectProjectGuidance` | 开启 | 新建或恢复 CLI 会话时注入 `AGENTS.md` 路径与记忆、文档提示 |
| 通用 | `enableRuntimeHandoff` | 开启 | 同会话切换 Runtime 时自动交接前序对话 |
| 通用 | `idleTimeoutMinutes` | `15` | 闲置回收分钟数，`0` 为关闭 |
| 通用 | `sharedSkillsMode` | `auto` | `auto` 自动发现、`manual` 仅名单、`off` 关闭 |
| 通用 | `sharedSkills` | 空 | `manual` 模式下的技能名单，逗号分隔 |
| 通用 | `mcpHubUrl` | Magpie Hub 地址 | 供 Codex 与 WorkBuddy 挂载的 MCP Hub；AGY 走本机配置，留空关闭 |
| 每路 | `enabled` | 开启 | 停用后该 Runtime 不参与模型目录与子代理派发 |
| 每路 | `command` | 空 | CLI 可执行文件路径，留空按内置顺序查找 |
| 每路 | `proxyUrl` | AGY/Codex 为 `127.0.0.1:7897`，WorkBuddy 为空 | 留空显式直连 |
| 每路 | `mode` | `auto` | 执行与审批模式：`auto` / `accept-edits` / `default` |
| 每路 | `sandbox` | 开启 | 本地沙箱开关，按各 CLI 的等价机制映射 |
| 每路 | `subagentModel` | 空 | 子代理默认模型，留空取目录首项 |
| 每路 | `subagentEffort` | 空 | 子代理默认思考强度，留空取模型默认档位 |
| AGY | `includeDefaultCustomizations` | 开启 | 继承本机 AGY 全局技能、规则与同源 Magpie MCP |

三种执行模式的实际映射：

- AGY：`--sandbox` 控制沙箱，执行模式通过会话模式配置切换。
- Codex：`default` 为只读沙箱 + `untrusted` 审批；其余模式下沙箱为 `workspace-write`，关闭沙箱时为 `danger-full-access`，审批为 `never`（不向用户弹审批；模型声明的提权请求不再获批，需要越界的命令会失败）。
- WorkBuddy：`--permission-mode` 取 `acceptEdits`、`auto` 或 `default`，沙箱通过 `--settings` 传递。

早期版本写在 AGY 分组之外的扁平字段（`proxyUrl`、`command`、`mode`、`sandbox`、`includeDefaultCustomizations`）仍可读取，新建配置请使用分组字段。

## 命令与工具

| 命令 | 作用 |
|---|---|
| `/runtime-status` | 查看三路 Runtime 的会话绑定、轮次、子进程状态、工作区与上下文配置 |
| `/runtime-new [agy\|codex\|workbuddy\|all]` | 解除当前对话的主会话绑定，下次发消息新建 CLI 会话 |
| `/runtime <agy\|codex\|workbuddy> <任务>` | 把任务派发给指定子代理 |
| `/agy <任务>`、`/codex <任务>`、`/workbuddy <任务>` | 同上，直接指定 Runtime |
| `/agy-status` | 查看当前对话绑定的 AGY 主会话 |
| `/agy-new` | 解除当前对话的 AGY 主会话绑定 |

| 工具 | 说明 |
|---|---|
| `subagent_agy` / `subagent_codex` / `subagent_workbuddy` | 官方子代理工具，参数为 `description` 与 `prompt`；子代理不继承对话历史，需给出独立任务描述 |
| `runtime_dispatch` | 旧版文本子任务派发；`taskKey` 区分同一 DSH 会话内的独立子任务，`fresh` 重建绑定，`model` 可临时覆盖模型 |

子代理完成或失败后，一次性 worker 与绑定立即清理；主会话在外部 Runtime 下时，斜杠命令会提示先切回 DSH 原生模型，不会空转。

## 工作方式

- **模型层**：三路分别注册 `dsh-llm` 适配器，模型列表带 5 分钟缓存、并发去重、配置变更失效与启动预热；模型未提供上下文窗口时按 500000 处理，避免切换模型触发压缩失败。
- **子代理层**：通过 `ctx.subagents.registerProvider` 注册，由 `cordis.patch.yml` 挂载官方 `dsh-tool-subagent`，因此工具名、顶部子代理栏与结果回传都走 DSH 原生通道。
- **会话绑定**：AGY 走 ACP，Codex 走 `app-server --stdio`，WorkBuddy 走双向 stream-json；首次创建、进程热复用、恢复与重置都有明确状态，并在折叠思考区标注。
- **客户端数据**：左栏图标来自 `ctx.sessionProjections` 只读投影；设置页的模型目录来自宿主 `session/modelCatalog`（`remote.session`），不在浏览器里推断会话事件。

## 已知边界

- 子代理不继承对话历史，只接收文本任务；会话附件不会自动传给 CLI，需要时请在任务中写明可访问的文件路径。需要连续上下文时，请直接在主会话使用该 Runtime 模型。
- 主会话一旦运行在外部 Runtime 下，DSH 原生子代理不可用，斜杠命令会提示切换。
- 技能索引与模型目录依赖 DSH 对应服务；服务未就绪时自动降级，不阻断对话，模型下拉可能暂时为空，可在设置页点「刷新模型列表」。
- WorkBuddy 未登录时会在诊断末尾提示：在终端运行 `codebuddy` 并执行 `/login`。
- AGY 模型发现依赖网络与代理；无代理环境可能需要更长的首次探测时间。

## 开发

```bash
pnpm install --frozen-lockfile
pnpm test     # node --test，覆盖三路适配器协议、Cordis 接线、命令与工具、设置页渲染、宿主依赖边界
pnpm pack     # 生成安装包
```

测试使用三路 fixture CLI 驱动真实 stdio 协议；真实账号测试默认跳过，设置 `AGY_ACCOUNT_TEST=1` 才会消耗订阅。

`docs/` 保留了各阶段的执行路径、能力与证据、编排层设计计划；其中部分文档只覆盖 AGY 早期阶段，以当前代码与 `logs/dsh-runtime-bridge.md` 的记录为准。

以 MIT 许可发布。
