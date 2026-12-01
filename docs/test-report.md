# 开发版验收

- 最终包 dsh-runtime-bridge-0.1.0-dev.2.tgz，SHA-256 为 5f187ef8ec68fe8d8520b60c3253ab8ab79340f31a13d5efa23f7e83254f031d。
- Desktop 插件管理器验证全新安装 dev.2 和从 dev.1 升到 dev.2，点击启用后冷启动。核查隔离安装树的运行依赖为插件、ACP SDK、zod；宿主 dsh-llm 仅声明可选 peer。
- 真实 Desktop + 真实 AGY 验证模型目录、应用按钮及更换模型，实际选中从 Gemini 4 Neon (High) 切到 Gemini 4 Carbon (Low)。真实 CLI 按正式启动参数完成 initialize。
- 真实 Desktop + 确定性测试 CLI 验证文本发送及回显、审批拒绝、允许一次、停止生成、停止后再发和 Desktop 重启后从同一对话追问。
- pnpm test 包括已知坏依赖对照、会话状态测试和真实 stdio/SDK 测试。账号测试默认跳过。可在明确同意使用订阅后执行 AGY_ACCOUNT_TEST=1 node --test test/real-account.test.js。该项会发两条虚构消息。
- 验证范围是隔离 Desktop 和单插件安装包。成员机、日常 profile 的全量插件组合、真实账号回复及专业 Skill 执行待验。
