# 执行路径

原生输入框的按钮和原生模型选择器共用当前会话的 ModelDirectory。按钮选择 agy-runtime 路由，宿主照常保存和展示模型。插件与 DS Bot 使用不同路由，AGY 运行不依赖 DS Bot。

每个活动会话有独立的 AGY ACP 进程。一次普通文本提交对应一条 session/prompt。DSH 获取回复分片，权限请求交给当前会话的审批服务。只接受 allow_once，超时或缺少服务时取消。会话关闭、插件停用或取消时负责回收进程。

会话映射文件以 DSH 会话 ID 和规范化工作目录共同索引。新建收到 AGY 的 ID 后先保存，再设置模型。模型切换保持该绑定，重启或中断后使用 session/resume。结果不明确的同一消息不自动重放；无法恢复时使用者可以显式新建 DSH 会话。普通对话之外的自动标题在本地生成。

lib/client.js 注册按钮，lib/index.js 连接宿主，lib/acp.js 管理 AGY CLI 及协议，lib/runtime.js 管理发送、映射和生命周期。当前支持单一 Desktop 宿主进程管理同一 profile。
