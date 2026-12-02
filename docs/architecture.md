# 执行路径

插件向 DSH 注册 `agy-runtime` 供应商适配器（显示名 `AGY CLI Runtime`），直接复用 DSH 原生模型选择器、工作目录、审批弹窗与流式消息渲染；插件设置表单挂载在「插件」页 `plugins.bundle.config`，不修改对话输入框。

每个活动 `(sessionId, realpath(workspace))` 拥有独立的 `agy acp --process-per-session` 子进程。进程环境变量由插件配置 `proxyUrl`（默认 `http://127.0.0.1:7897`，留空则显式清除代理走直连）统一构造大小写 `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`。

模型列表通过 `ModelCatalog`（5 分钟 TTL + 并发去重 + 配置变更失效 + 后台预热）从 `agy models` 拉取，并经 `llm/models-updated` 通知原生选择器刷新。

会话映射持久化于 `DSH_HOME/dsh-runtime-bridge/sessions/<sha256>.json`，记录 `id`、`cwd`、`createdAt`、`lastUsedAt`、`turnCount`、`lastMessageId`、`lastStatus`。首次创建调用 `session/new`；进程退出或宿主重启后再次提问调用 `session/resume`；同进程内热复用标为 `reuse`。`run()` 产出 `session`、`reasoning`（含思考流与精简工具进度）和 `text` 三类事件，由 `blocks()` 映射为 `dsh-llm` 原生 `reasoning` + `text` 双块流。

额外提供 `/agy-status`（读取 `runtime.inspect`）和 `/agy-new`（调用 `runtime.reset` 清除当前绑定）。
