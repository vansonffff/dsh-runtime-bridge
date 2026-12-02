# 能力与证据

目标宿主为 macOS arm64 DSH Desktop `0.2.2-rc.5`，CLI 为 AGY `1.5.21`。

| 能力 | 已核对的层次 |
|---|---|
| 代理注入与真 CLI 模型发现 | 真 CLI `1.5.21` 实测对照：无代理超 12s 超时；经 `lib/acp.js` 注入 `http://127.0.0.1:7897` 返回 20 项模型 |
| 原生模型分组 `AGY CLI Runtime`、去按钮、插件配置页 | 代码边界与静态装载检查通过；Desktop 实机界面重启待用户确认 |
| `session/new` / `reuse` / `session/resume` / `/agy-new` 标识与双块折叠流 | 自动化单测 + 确定性 `fixture-agy` stdio 管道验证通过 |
| 仅首轮 `AGENTS.md` + 记忆引导、中断失败可重试、已结算防重 | 自动化单测验证通过 |
| 默认开启 AGY 全局技能/规则/同源 Magpie MCP + `--add-dir` | 真 CLI `initialize` 确认不支持 HTTP `mcpServers`，开启 `includeDefaultCustomizations` 复用本机配置；真实业务技能与 MCP 端到端待 Desktop 实机确认 |
| 真实账号完成任务与跨重启恢复 | `test/real-account.test.js`（仅 opt-in `AGY_ACCOUNT_TEST=1` 运行，本轮未自动消耗订阅） |
