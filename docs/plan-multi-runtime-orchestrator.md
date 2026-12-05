# `dsh-runtime-bridge` 多 Runtime 统一编排层开发与验收计划

> 状态：计划已定稿，待启动分阶段开发（Codex 执行实现，主 Agent 逐阶段审查与验收）
> 基线版本：`dsh-runtime-bridge@0.1.0-dev.4`（commit `49355f5`）
> 目标宿主：DSH Desktop `>=0.2.2-rc.5 <0.3.0-0`（优先适配 Desktop，不主动扩展 Web 适配）

---

## 一、Phase 0 真实环境实测结论

以下结论均基于本机实测，不依赖猜测：

| 检查项 | 实测结果 | 架构影响 |
|---|---|---|
| **AGY CLI** | `/Users/vanson/.local/bin/agy`（1.5.21），ACP `session/new` / `session/resume` + `agy models` 已稳定运行 | 保留为 `AgyAdapter`，迁入统一适配器接口，零行为退化 |
| **Codex CLI** | `/opt/homebrew/bin/codex`（`codex-cli 0.166.0`）；`codex app-server --stdio` JSON-RPC 握手秒回，支持 `model/list`（返回 `gpt-6.2-sol`、`gpt-6.2-astra` 等 8 项模型及 reasoning effort）与会话/审批协议 | `CodexAdapter` 走 `codex app-server --stdio`；默认代理 `http://127.0.0.1:7897` |
| **WorkBuddy CLI** | `/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy`（`@genie/agent-cli 2.181.0`）；精简包 `codebuddy-lite-wb.mjs` 的 `--acp` 静默退出（exit 0），但 `CODEBUDDY_FORCE_LITE_WB_BUNDLE=1` 下 `-p --input-format stream-json --output-format stream-json` 双向 JSONL 模式正常常驻，支持 `--resume`、`--append-system-prompt`、`--permission-mode`、`--add-dir`、`--model` | `WorkBuddyAdapter` 走 `stream-json` 双向协议（如配置指向独立完整版 `codebuddy` 且支持 `--acp`，可按能力探针扩展）；默认直连（代理为空） |
| **左侧会话栏图标** | `DeepSeek Harness.app` `app.asar` 已确认存在官方槽位 **`sidebar.session.row.leading`**（直接接收 `{ sessionId }`），以及后端 **`ctx.sessionProjections`** 原生会话投影机制 | 图标完全走官方槽位 + 原生投影，**无需 DOM Adapter，不新增 HTTP 路由** |

---

## 二、总体架构（对齐 DSH Orchestrator 示意图）

```
DSH 原生 Desktop / Web
  ├── 模型选择器：DSH 原生模型 | AGY CLI Runtime | Codex CLI Runtime | WorkBuddy CLI Runtime
  ├── 左侧会话栏：sidebar.session.row.leading（动态展示 AGY / Codex / WorkBuddy 14px 图标）
  └── 插件设置页：plugins.bundle.config（分组配置：通用上下文 + AGY / Codex / WorkBuddy）
          │
          ▼
DSH Orchestrator（dsh-runtime-bridge 核心编排层）
  ├── Project Registry   ← 复用 DSH ctx.workingDirectory / uiWorkspace
  ├── Session Registry   ← 多 Runtime 会话绑定 + ctx.sessionProjections 图标投影
  ├── Task Dispatcher    ← 三路 LlmAdapter + 跨 Runtime 派发工具 runtime_dispatch + 斜杠命令
  ├── Event Bridge       ← 统一 session / reasoning / tool / text / approval / cancel 流
  ├── Context Injector   ← 统一 AGENTS.md / 项目记忆 / 事实库 / 共享技能 / --add-dir
  └── Runtime Adapter    ← 统一契约
        ├── AgyAdapter       (agy acp --process-per-session, 默认代理 127.0.0.1:7897)
        ├── CodexAdapter     (codex app-server --stdio, 默认代理 127.0.0.1:7897)
        └── WorkBuddyAdapter (codebuddy stream-json + CODEBUDDY_FORCE_LITE_WB_BUNDLE=1, 默认直连)
          │
          ▼
共享项目上下文（同 cwd + --add-dir / 只读放行，不复制正文）
  AGENTS.md · 项目记忆（mnemon / 案件记忆）· 事实库 · 本地文件 · 金山文档（kdocs-cli）· 工作成果
```

---

## 三、核心设计决策（已与用户确认）

1. **会话前缀图标策略**：
   - 展示位置：官方 `sidebar.session.row.leading` 槽位。
   - 动态语义：**按当前/最近一次使用的 Runtime 动态更新**；同一会话从 AGY 切到 Codex 时即时切换为 Codex 图标；切回 DSH 原生模型后隐藏图标（恢复纯净原生样式）。
   - 数据来源：通过 `ctx.sessionProjections` 折叠会话运行事件/供应商标记（持久化，重启不丢失），客户端仅订阅原生投影，不引入私有 HTTP 通道。
2. **默认网络代理策略**：
   - `agy.proxyUrl`：默认 `http://127.0.0.1:7897`
   - `codex.proxyUrl`：默认 `http://127.0.0.1:7897`
   - `workbuddy.proxyUrl`：默认 `""`（直连）
   - 三者均在插件设置页独立可配，留空显式清除代理走直连。
3. **跨 Runtime 任务派发（一并纳入本期）**：
   - 在 DSH 原生对话（或任意会话）中注册统一编排工具 **`runtime_dispatch`**（参数：`runtime: 'agy' | 'codex' | 'workbuddy'`、`prompt`、`model?`、`sessionMode?: 'reuse' | 'fresh'`、`taskKey?`），将子任务直接派发给指定 CLI Runtime 执行，复用同一套 `Session Registry`、`Context Injector`、`Event Bridge` 与 DSH 审批流，返回结构化结果（含 `runtime`、`sessionId`、`turnCount`、`text`、`summary`）。
   - 注册统一命令：
     - `/runtime-status`：查看当前会话在 AGY / Codex / WorkBuddy 的绑定状态与活跃子进程
     - `/runtime-new [agy|codex|workbuddy|all]`：重置指定或全部 CLI Runtime 的原生会话绑定
     - `/runtime <agy|codex|workbuddy> <任务>`：在当前 DSH 原生对话中显式通过 `runtime_dispatch` 派发任务（不与现有 `dsh-subagent-agy-acp` 的 `/agy` 冲突）
     - 保留 `/agy-status`、`/agy-new` 作为向后兼容别名。

---

## 四、目标目录结构

```
dsh-runtime-bridge/
├── package.json
├── cordis.patch.yml
├── lib/
│   ├── index.js                         # 插件入口：配置 Schema、注册 3 个 LlmAdapter、sessionProjections、runtime_dispatch 工具与命令
│   ├── client.js                        # 浏览器侧：分组设置页（plugins.bundle.config）+ 左侧会话图标（sidebar.session.row.leading）
│   ├── icons.js                         # AGY / Codex / WorkBuddy 14px 内置 SVG 图标定义（供 client.js 复用与单测校验）
│   ├── orchestrator/
│   │   ├── session-registry.js          # 多 Runtime 会话持久化（兼容读取 dev.4 旧 AGY 文件）+ 运行时投影状态
│   │   ├── context-injector.js          # AGENTS.md / 项目记忆指引 + DSH 共享技能目录解析与 --add-dir
│   │   ├── event-bridge.js              # 统一事件流转 dsh-llm reasoning/text 双块流 + 脱敏审批格式化
│   │   ├── model-catalog.js             # 通用模型目录缓存（TTL + 并发去重 + 失效 + 预热）
│   │   └── dispatcher.js                # 统一任务调度（LlmAdapter 流式调用 + runtime_dispatch 子任务委派共用核心）
│   └── adapters/
│       ├── base.js                      # RuntimeAdapter 契约与共享 env/proxy 工具
│       ├── agy.js                       # AGY CLI (ACP) 适配器
│       ├── codex.js                     # Codex CLI (app-server stdio JSON-RPC) 适配器
│       └── workbuddy.js                 # WorkBuddy CLI (stream-json stdio) 适配器
└── test/
    ├── orchestrator.test.js             # SessionRegistry / ContextInjector / EventBridge / Dispatcher 单元测试
    ├── agy-adapter.test.js              # AGY 回归测试（覆盖原 dev.4 全部 7 项断言）
    ├── codex-adapter.test.js            # Codex JSON-RPC 协议、流式、审批、恢复、取消测试（Mock + 可选真 CLI）
    ├── workbuddy-adapter.test.js        # WorkBuddy stream-json 协议、流式、恢复、取消测试（Mock + 可选真 CLI）
    ├── sidebar-icon.test.js             # sidebar.session.row.leading 图标渲染、动态切换与原生模型隐藏测试
    └── host-boundary.test.js            # 宿主核心 peer 边界（严禁打包 @deepseek-ai/* 核心包）与 client 加载校验
```

---

## 五、分阶段开发任务与验收标准（Codex 执行，主 Agent 验收）

### 阶段 1：Orchestrator 底座重构 + AGY 无损迁移
- **Codex 任务**：
  1. 建立 `lib/orchestrator/*` 与 `lib/adapters/base.js`、`lib/adapters/agy.js`。
  2. 将多 Runtime 配置收敛到分组 `Config` Schema（保留旧扁平配置字段读取兼容，避免升级 `dev.4` 后用户原配置丢失）。
  3. 更新 `lib/index.js` 走新 `Dispatcher` 与 `SessionRegistry`，保持 `agy-runtime` 行为 100% 兼容。
  4. 补充 `test/orchestrator.test.js`、`test/agy-adapter.test.js`、`test/host-boundary.test.js`。
- **主 Agent 验收标准**：
  - `node --test test/*.test.js` 全绿；旧 AGY `selectLatestUserMessage`、`mode=auto`、脱敏审批、取消重连、`session/new` / `session/resume` 全部通过。
  - `package.json` 不引入任何宿主核心包到 `dependencies`。

### 阶段 2：WorkBuddy CLI Runtime 接入（`workbuddy-runtime`）
- **Codex 任务**：
  1. 先用真机最小脚本验证 `codebuddy` `stream-json` 输入/输出事件格式（含 `system`、`assistant`、`content_block_delta` / `result`、`session_id`、`--resume`、工具调用与权限模式）。
  2. 实现 `lib/adapters/workbuddy.js`：默认路径自动发现 `/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy`（自动注入 `CODEBUDDY_FORCE_LITE_WB_BUNDLE=1`），默认直连无代理，支持模型列表发现/兜底与 `--append-system-prompt` / `--add-dir`。
  3. 在 `lib/index.js` 注册 `workbuddy-runtime`（显示名 `WorkBuddy CLI Runtime`），并完善 `test/workbuddy-adapter.test.js`。
- **主 Agent 验收标准**：
  - Mock 全链路单测通过（新建会话、多轮续接、重启 `--resume`、取消、错误 stderr 透出）。
  - 真机 WorkBuddy CLI 探针可成功返回模型列表并完成基础协议校验（不触发破坏性操作）。

### 阶段 3：Codex CLI Runtime 接入（`codex-runtime`）
- **Codex 任务**：
  1. 通过 `codex app-server generate-json-schema` 核实 `initialize`、`model/list`、`thread/start`、`thread/resume`、`turn/start`、`turn/interrupt` 与审批回调的精确字段。
  2. 实现 `lib/adapters/codex.js`：自动发现 `/opt/homebrew/bin/codex` 及 PATH，默认代理 `http://127.0.0.1:7897`，支持模型与 reasoning effort 映射、思考/工具/正文流式输出、DSH 审批弹窗桥接与取消。
  3. 在 `lib/index.js` 注册 `codex-runtime`（显示名 `Codex CLI Runtime`），并完善 `test/codex-adapter.test.js`。
- **主 Agent 验收标准**：
  - Mock 全链路单测通过（含审批批准/拒绝、取消、多轮续接与切换模型）。
  - 真机 `codex app-server --stdio` 探针实测拉取模型列表成功。

### 阶段 4：左侧会话栏 Runtime 小图标 + 分组配置页
- **Codex 任务**：
  1. 在 `lib/index.js` 注册 `ctx.sessionProjections` 投影（记录每会话当前/最近一次使用的 Runtime：`agy` / `codex` / `workbuddy` / `null`；监听原生会话 turn 切换，切回非桥接供应商时置为 `null`）。
  2. 在 `lib/client.js` 中：
     - 注册 `sidebar.session.row.leading` 槽位，订阅会话投影，渲染 14px SVG 图标（AGY / Codex / WorkBuddy 各具清晰辨识度，原生会话返回 `null`）。
     - 将 `plugins.bundle.config` 升级为分组式配置页（通用上下文 + AGY / Codex / WorkBuddy 独立配置区与启用开关）。
  3. 完善 `test/sidebar-icon.test.js`（覆盖三类图标渲染、AGY→Codex 动态切换、切回原生模型隐藏、卸载清理）。
- **主 Agent 验收标准**：
  - 模拟 `__ModuleLoader__` 加载 `lib/client.js` 无语法/Hooks 顺序错误。
  - 单测验证图标状态机与负向用例通过。

### 阶段 5：跨 Runtime 任务派发（`runtime_dispatch` + `/runtime`）
- **Codex 任务**：
  1. 在 `lib/orchestrator/dispatcher.js` 封装 `dispatchSubtask()`，复用 `SessionRegistry`（支持独立 `taskKey` 隔离与复用）、`ContextInjector`、`EventBridge` 与 DSH 审批。
  2. 在 `lib/index.js` 注册 DSH 工具 `runtime_dispatch` 及 `/runtime`、`/runtime-status`、`/runtime-new` 命令（保留 `/agy-status`、`/agy-new`）。
  3. 补充跨 Runtime 派发单测（含并发隔离、取消传播、禁用 Runtime 拦截）。
- **主 Agent 验收标准**：
  - 全部自动化测试通过。
  - 无工具名/命令名冲突（核对 `dsh-subagent-agy-acp` 与 DSH 原生命令）。

### 阶段 6：打包、隔离 Desktop 安装验收与文档更新
- **主 Agent 执行与验收**：
  1. `pnpm pack` 生成 `0.1.0-dev.5` `.tgz`，核验包内文件清单与依赖树（无独立 `@deepseek-ai/*` 核心依赖）。
  2. 在隔离 Desktop profile 经官方安装入口验证：全新安装、从 `dev.4` 升级、冷启动、服务激活、配置保存后再次冷启动。
  3. 更新 [logs/dsh-runtime-bridge.md](file:///Users/vanson/Documents/DSH/logs/dsh-runtime-bridge.md)、`docs/architecture.md`、`docs/capability-matrix.md`，列出需用户实机确认的清单。
