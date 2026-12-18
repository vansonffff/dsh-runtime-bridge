# 更新日志

## 0.2.0-rc.1（2026-12-18）

RC / 试用，非稳定版。基于 `0.2.0-dev.1`（`ee8f045`）发布快照（分支 `release/v0.2.0-rc.1`，提交 `92796a7`），包含三路 CLI 剩余额度查询、Typert Remote `runtimeBridge`、输入框实底防透浮层（支持按 `Escape` / 点击外部关闭）、设置页双窗口合并卡与 `/runtime-quota` 命令，并为 `dsh-workplace-pro` 会话面板行内提供轻量 `5h · 周` 余量。

## 0.2.0-dev.1（开发版，2026-12-17）

- 新增三路 CLI 剩余额度查询：AGY `agy usage --json`、Codex `account/rateLimits/read` + `account/rateLimits/updated` 通知、WorkBuddy `unsupported` 诚实降级（不逆向私有凭据）。
- 新增 `QuotaService`：60s TTL 内存缓存、并发去重、15s 超时、5 分钟陈旧缓存兜底、停用态零子进程、输出字段白名单脱敏。
- 新增官方 Typert Remote 命名空间 `runtimeBridge`（`quota` / `sessionState`），声明 `./typert` 与 `./remote-client`，`@deepseek-ai/dsh-typert-protocol` 为可选 peer / devDependency。
- 新增三路展示与跨插件供给：`conversation.input.right` 输入框圆环徽章（order 105，实底防透浮层且支持按 `Escape` / 点击外部关闭，仅当前模型为外部 CLI 时显示）、`settings.models.footer` 底部合并卡（order 45，含 5h 与周额度双窗口）、`/runtime-quota [agy|codex|workbuddy|all]` 命令，以及经 `remote.runtimeBridge` 为 `dsh-workplace-pro` 会话面板「外部 CLI 运行时」行内轻量供给 `5h · 周` 余量（替代重复的独立会话面板分栏），并改善浅色主题琥珀警告色对比度。
- 新增额度解析、TTL/去重/超时/陈旧缓存、脱敏、UI 注入与卸载清理回归测试。

## 0.1.0-rc.2（2026-12-14）

RC / 试用，非稳定版。

- 接受任意 0.3.x DSH Desktop（`>=0.3.0-rc.1 <0.4.0`，兼容 `0.3.0-rc.1` / `0.3.0-rc.2`）。
- 代理环境变量测试不再依赖外部 `NO_PROXY` / `no_proxy`。
- 使用 Desktop `0.2.2-rc.5` 的用户请保留 `0.1.0-dev.12`。

## 0.1.0-rc.1（2026-12-13）

RC / 试用，非稳定版。

- 适配 DSH Desktop `0.3.0-rc.1` 和 Cordis 4.2。
- 从宿主模型目录读取模型，忽略过期的异步刷新结果。
- 使用 Desktop `0.2.2-rc.5` 的用户请保留 `0.1.0-dev.12`。
