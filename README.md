# DSH Runtime Bridge

在 DSH Desktop 原生对话框点击“应用 AGY Runtime”，随后从原模型列表的 AGY Runtime 分组切换模型。选回其他供应商即可恢复原执行方式。按钮作用于当前会话。首次切换从下一条用户文本开始；AGY 有独立历史。

每次委派（包括追问和重启后续聊）都会提示 AGY 先查看当前工作目录的 AGENTS.md，再按指引读取与任务有关的记忆。如文件不存在，继续执行原任务。

需要 Desktop 0.2.2-rc.5、可执行且已登录的 agy（验证版本 1.5.21）。插件优先使用 ~/.local/bin/agy，其次从 PATH 中的绝对目录查找。模型来源为 agy models。AGY 在当前工作目录执行并使用原生会话，权限请求转到 DSH 审批。停止按钮会取消任务。当前仅支持文本输入。

安装时在 Desktop 插件管理器导入 tgz。停用前可先为已有对话选回原模型。卸载插件后，插件自己的会话映射仍保存在 DSH_HOME/dsh-runtime-bridge/sessions，原生历史归 AGY 管理。

默认关闭 AGY 默认自定义项。插件配置 sharedSkills 可选填明确同意共享的 DSH 技能名称数组；每次发送检查当前 scope 的可调用文件型技能。根外文件能否读取由 AGY 沙箱决定。此版本未实现动态资源导出、DSH MCP 转交和附件输入。

开发使用 pnpm install --frozen-lockfile、pnpm test、pnpm pack。宿主核心包由 Desktop 提供。
