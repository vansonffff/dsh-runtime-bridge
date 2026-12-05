# DSH Runtime Bridge

在 DSH Desktop 原生对话的模型下拉框中直接选择 **AGY CLI Runtime** 分组下的任意 AGY 模型即可使用；选回其他供应商即恢复原有执行方式。不再向输入框插入额外按钮。

## 核心能力与设计

- **原生模型目录接入与代理支持**：通过 `agy models` 发现模型并内置 5 分钟内存缓存；插件配置页默认带本地代理 `http://127.0.0.1:7897`（留空可直连），解决 macOS Desktop GUI 启动不继承终端代理的问题。
- **工具链继承（默认开启）**：默认开启 `includeDefaultCustomizations`，直接复用本机 Antigravity 的全局 Skills、Rules、Plugins 与同源 Magpie MCP；也可在插件配置页关闭。可选配置 `sharedSkills` 补充 DSH 侧文件型技能，并自动通过 `--add-dir` 开放读取边界。
- **会前/恢复引导与热复用降噪**：在 `session/new` 与 `session/resume` 时通过 `_meta.antigravity.systemPrompt.append` 注入精简的项目指引，并仅在新建/恢复首轮提示查阅当前工作区 `AGENTS.md` 与任务相关记忆；同一进程连续追问不再重复拼接提示词。
- **新旧会话与执行过程可见**：每轮回复顶部的原生折叠思考区（`reasoning`）首行明确显示 `新建会话 session/new`、`恢复老会话 session/resume` 或 `延续会话` 与轮次、短 ID，并流式展示 AGY 思考与工具进度；正文区保持纯净。
- **原生子代理委派**：在 DSH 原生模型会话中，可用 `/agy <任务>`、`/codex <任务>`、`/workbuddy <任务>` 或 `/runtime <Runtime> <任务>`。命令提交后立即返回，主模型调用对应的 `subagent_*` 工具并呈现结果。三路 Runtime 均可在插件设置中指定子代理默认模型，留空时选择模型目录首项，目录不可用时沿用 CLI 默认模型。
- **主会话命令**：`/runtime-status` 查看三路 Runtime 会话状态，`/runtime-new [agy|codex|workbuddy|all]` 重置主会话绑定。`/agy-status`、`/agy-new` 继续支持 AGY 主会话；旧版 `runtime_dispatch` 工具也可继续使用。
- **安全与审批**：默认启用 `--sandbox` 与 `default` 逐次审批模式，权限请求经 DSH 审批弹窗处理（含 `rawInput` 脱敏摘要，仅支持 `allow_once`）。

## 运行要求与开发

- 需要 Desktop `0.2.2-rc.5`（`<0.3.0-0`）、可执行且已登录的 `agy` CLI（已测版本 `1.5.21`）。
- 卸载后，会话绑定映射保存在 `DSH_HOME/dsh-runtime-bridge/sessions`，原生对话历史归 AGY 管理。
- 开发测试：`pnpm install --frozen-lockfile`、`pnpm test`、`pnpm pack`。
