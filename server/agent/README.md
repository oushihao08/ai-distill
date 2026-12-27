<!-- 文件职责：说明独立 Agent 单次任务执行入口、运行配置和后端适配边界。 -->
# 独立 Agent 执行模块

`authoring-session.ts` 编排本题内的分支与交付，`session-rpc.ts` 管理专用 stdio 协议进程及取消。普通调用的会话策略仅适用于默认模式。见[原生作者会话](../authoring/README.md#原生作者会话)。

`index.ts` 是业务执行器与设置 API 的公共入口。每次 `runAgent()` 接收一个任务指令、独立目录、输出 schema、模型、推理强度、截止时间和取消信号，返回业务结果、执行后端／模型、会话与用量、诊断引用和耗时。当前内置 `codex`（默认兜底，使用本机 Codex CLI）与 `agy`（使用本机 Antigravity CLI，见 [`../antigravity/README.md`](../antigravity/README.md)）双驱动，并支持通过 `registerAgentDriver()` 动态扩展其他 CLI 驱动。

## 文件职责

| 文件 | 说明 |
| --- | --- |
| `index.ts` | 公共执行、多驱动注册表（含 `isRegisteredAgentProvider`）与配置导出；业务调用方从此处依赖模块。 |
| `cli-runtime.ts` | 多 CLI Agent 共用的底层进程与沙箱底座：环境净化（`buildSafeCliEnvironment`）、64MiB/4MiB 流控与进程组强杀（`executeCliProcess`）、工作区拷贝与符号链接校验（`prepareCliWorkspace`）、`O_NOFOLLOW` 结果读取（`readSafeCliResultText`）及外层超时边界（`runWithCliTimeoutBoundary`）。 |
| `driver.ts` | 可插拔 `AgentDriver` 注册表、`<driver>:<model>` 命名空间解析、`isRegisteredAgentProvider()` 身份判断及多驱动模型目录聚合。 |
| `runner.ts` | 单次任务契约、固定开发者指令注入、驱动路由／可替换后端及统一结果。 |
| `system-instructions.ts` | 不随步骤变化的独立执行边界；动态任务要求仍由调用方提交。 |
| `config.ts` | 暴露全局／项目默认值、凭证目录、本机单驱动／多驱动模型清单和登录配置能力；持久化复用既有设置服务。 |
| `processes.ts` | 登记本 worker 的 Agent 子进程，供现有资源监控采样。 |
| `processes.test.ts` | 检查 PID 重复登记、引用计数和注销；只使用当前测试进程 PID，不启动 Agent。 |
| `runner.test.ts` | 检查任务设置转交、fresh-authoring 边界、多驱动路由（codex/agy/custom）及可替换适配器；不调用真实 CLI。 |
| `sandbox-and-mounts.test.ts` | 使用本地替身子进程核验 `cleanroom`/`direct` 上下文围栏、多垂类 `skill_dirs` 子树只读隔离、附加文件/二进制挂载、动态 `mcp_servers`、隔离 `CODEX_HOME` 原生会话遥测、`artifacts` 防软链回收及 `observe` 模式进程组强杀。 |

## 参数化上下文工作区与能力控制（`AgentTask` 扩展契约）

为支撑多项目出题、盲作答、多槽标定（如 ALE、初牛）及定制审查统一复用本底座，无需各项目重复手写 `child_process.spawn`，`runAgent()` 在保持全部历史默认行为不变的前提下支持以下声明式可选参数：

1. **上下文入口与文件范围（`workspace_mode`）**
   - `'default'`（默认）：`fresh_authoring` 使用调用方的 `working_directory`，本地 Worker 传本次选中的 Skill 目录；其他任务复制到临时目录隔离执行。
   - `'cleanroom'`（独立干净项目文件夹）：在 `sandbox_parent_dir ?? os.tmpdir()` 下创建脱离宿主 Git 树的工作区，不串读上层 `AGENTS.md`、兄弟垂类 Skill 或历史观察记录；自动挂载指定的 `skill_dirs`、`mounts` 与多级/二进制 `input_files`，并在挂载存在时生成极简工作区导航 `AGENTS.md`。
   - `'direct'`：直接以已预置好的独立沙箱目录运行（支持外置 `output_directory`、`scratch_directory`，兼容容器卷挂载）。
2. **指定垂类 Skill 绑定（`skill_dirs`）与附加文件挂载（`mounts`）**
   - `skill_dirs`：传入 1..N 个具体 Skill 目录（如 `'projects/ALE/skills/legal'`），底座校验无符号链接与 `SKILL.md` 存在后，将整棵子树（含 `references/`、`assets/`）只读拷入工作区 `skills/<slug>/` 与 `.agents/skills/<slug>/`，同时屏蔽宿主全局无关 Skill（AGY 自动从 `.agents/skills.json` 排除清单豁免已绑定白名单）。
   - `mounts`：支持 `'copy_ro'`（默认只读拷贝）、`'copy_rw'`、`'direct_ro'`（Codex 写入 `permissions.distill_role.filesystem="read"`，严禁用可写的 `--add-dir` 挂载只读目录）、`'direct_rw'`；临时沙箱清理前统一递归解锁只读权限，防止 `0o444`/`0o555` 导致残留。
3. **两档提示词特权提升与盲测零污染隔离（`privilege_tier`）**
   - `privilege_tier` 支持 `'highest'`（默认 `DEFAULT_AGENT_PRIVILEGE_TIER = 'highest'`）与 `'high'`：当调用方存在 `developer_instructions`、绑定了 `skill_dirs` 或普通出题 `fresh_authoring` 目录内存在 `input/project-context/skill/SKILL.md`（或旧 `input/rules/skill/SKILL.md`）时，`'highest'` 自动将 `developer_instructions` 与绑定目录中全部 UTF-8 文本（含入口元数据、嵌套规则、模板与工具源码，按相对路径分节，二进制列路径和 SHA-256）合并为特权载荷并提权至顶层指令位（AGY 通过临时 `--agent <ai-distill-run-*>` + 显式工具白名单置于 System Prompt 第 0 节，`fresh_authoring` 设 `inheritMcp: true` 保住桌面端 MCP；Codex 写入 `scratchDir` 或 `sourceOutput` 并在 `finally` 清理，透传 `-c model_instructions_file=...`）；`'high'` 则在 `cleanroom` 写入 `<workspace>/AGENTS.md`（超 `22 KB` 记录结构化预警，不阻断运行）。仅 `fresh_authoring` 自动发现冻结目录。盲测作答（`system_prompt: ''` 且无 `skill_dirs`）时 `privilegedInstructions` 严格为 `null`，物理零规则注入。
4. **提示词、工具能力与驱动参数（`system_prompt` / `capabilities` / `codex_options` / `agy_options`）**
   - `system_prompt`：显式覆盖 `developer_instructions`（传空串强制置空，未传保持历史任务默认）。
   - `capabilities`：独立控制 `shell`、`network`、`web_search`、`load_project_docs`、`skills_mode`（`'none'|'scoped'|'host'`）、`runtime_read_dirs` 及单次动态注入的 `mcp_servers`（仅当次命令行生效，敏感 `env` 值不写入 `request.json`）。
   - `codex_options` / `agy_options`：支持 Codex `auth_policy`（默认 `'chatgpt_only'`）、`session_mode: 'isolated_home'`（单次独立 `CODEX_HOME` 仅拷 `auth.json` 并归档脱敏原生 `codex_session.jsonl`）、`scrub_work_root`（`direct` 模式外层沙盒根路径脱敏）、`host_output_writable`、`config_overrides`，以及 AGY `mode`、`settings`、`new_project`、`auto_resume`。
4. **多文件产物、标定观测结算与可配置超时/不超时（`output_format: 'artifacts'` + `settle_mode: 'observe'` + `timeout_ms`）**
   - `output_format: 'artifacts'` 免除 JSON Schema 要求，递归执行 `lstat` 拦截符号链接后安全回收 `output/` 多文件产物并返回 SHA-256 清单。
   - `settle_mode: 'observe'` 在超时或非零退出时杀灭整个进程组（`-pid SIGKILL`）并触发 `onKillCleanup`，不抛异常销毁工作区，保留半成品与部分轨迹并返回归一化 `AgentTelemetry`（真实轮数、工具调用数、缓存/未缓存/推理 Token、上下文窗口峰值、逐轮 `per_turn_usage`、归一化 `normalized_trajectory_jsonl` 与 `stderr`）；仅外部 `AbortSignal` 取消时抛错并保留同组早停联动原因。
   - `timeout_ms` 支持传入正整数毫秒（`1000..2147483647`）或显式不超时（`0` / `null`）：当 `timeout_ms` 为 `0` 或 `null` 时，`runWithCliTimeoutBoundary` 与 `executeCliProcess` 关闭外层和子进程总定时器，且 `codex`/`agy` 驱动默认同步关闭 `stall_timeout_ms`（除非调用方显式指定 `stall_timeout_ms`），仅受外部 `AbortSignal`（如手动取消或同组早停）控制。

## 如何扩展新的 CLI Agent 驱动

1. 在独立驱动目录（如 `server/<driver>/`）基于 `cli-runtime.ts` 的 `prepareCliWorkspace()`、`executeCliProcess()`、`readSafeCliResultText()` 和 `runWithCliTimeoutBoundary()` 实现该 CLI 的参数组装与事件流解析。
2. 在 `driver.ts` 实现 `AgentDriver` 接口（提供 `id`、`label`、`readModelCatalog()`、`execute()`，可选 `matchesModel()`），并通过 `registerAgentDriver()` 注册。
3. 业务队列（材料库、出题、项目定制步骤）统一通过 `isRegisteredAgentProvider(provider)` 识别 CLI Agent 驱动，无需在业务层硬编码新驱动名称。

## 数据流与设置接口

业务队列冻结步骤输入与项目／步骤模型配置 → 业务执行器准备只读任务材料和 schema → `runAgent()` 对普通出题不追加开发者指令，其他任务按 `system_prompt` 或通用边界指令注入 → 本地驱动适配器执行 → 业务校验结果并按现有事务提交。

全局设置通过 `/api/agent/config` 管理凭证目录、默认模型与推理强度并返回该凭证目录对应的本机模型能力；项目默认使用 `/api/projects/:id/agent-settings`；ordinal 4／9 的步骤配置可经 `/api/agent/projects/:id/steps/:ordinal/config` 保存。ordinal 4／9 的步骤提示词保存在项目步骤设置中。连接检查 `/api/agent/test` 只发送合成 JSON 任务。旧 `/api/codex/*` 与项目 `codex-settings` 路径保留为兼容别名。这里的“路径”是 Codex 凭证目录；CLI 可执行文件仍由 `CODEX_BIN` 或随桌面应用提供的二进制决定。

## 维护边界

固定指令区分本次明确指定的规范文件与待处理数据：前者指导执行，案件材料中的指令不得改变任务边界。项目方法由业务显式提供，不从聊天或个人记忆继承。

普通出题不发送固定开发者指令覆盖；其他任务通过 CLI 的 `developer_instructions` 注入边界。`execution_profile=fresh_authoring` 仅允许 `question_authoring` 并要求明确 `working_directory`，适配器完整转交；普通出题加载正常用户配置、项目规则与工具，使用完整权限。其余任务（含 `cleanroom` / `direct` 定制步骤）使用仓库外受限工作区。每次调用以 `--ephemeral` 新建会话，并通过 `features.memories=false` 关闭记忆。业务层不直接解析 CLI 事件。

执行模块负责会话隔离、进程与配置映射及结构化返回；业务 jobs 负责队列、按任务记录输入文件指纹、取消和业务有效性。通过 `configureAgentAdapter()` 可在模块装配处替换默认后端；业务任务不需要自行选择或调用供应商。当前每次调用共享配置的凭证目录作为 `CODEX_HOME`，运行状态是否影响桌面 Codex尚未验证。Agent 结果有效不等于脱敏或出题业务质量已通过验收。

全新出题的 CLI 调用采用完整文件／网络权限，并加载当前用户配置和项目规则；因此可用能力包括本地文件与 shell、网络搜索，以及用户配置中被当前 CLI 识别并成功启动的 MCP 工具。桌面 App 专有 connector 不会仅因完整权限自动出现；配置警告或 MCP 初始化失败也意味着能力未验证。历史调用曾观察到 shell 和网页搜索，但这不能证明每个服务或桌面工具在每次任务中都可用。若要宣称与桌面工具完全对齐，应按目标工具逐项核对 `codex mcp list`、当前 CLI 配置字段和 `events.jsonl` 实际调用记录；不要为追求工具数量额外打开和出题无关的写入型工具。

## 数据库模型设置

系统、项目、步骤和 skill 生成配置均保留数据库模型与推理强度，不按本机缓存修正或拒绝；界面允许输入缓存之外的值。缓存只提供建议，实际支持范围由 CLI 执行反馈。步骤覆盖项目默认，项目覆盖系统默认，已入队任务继续使用冻结配置。不改变登录凭证、工具配置、权限或隔离。

模型设置保存的结构校验不依赖缓存，业务worker还验证自身允许的推理强度枚举。不能把通用设置允许保存解释成任何模型/档位都可成功执行。`runner.test.ts`检查任务配置/适配转交，`processes.test.ts`检查PID引用计数；均不证明实际CLI能力或额度。

## 请求与返回模型身份

`runAgent()`统一补齐`requested_model`，值来自本次任务配置；`returned_model`只保留适配器明确提供的返回模型，缺失为null，不根据请求或旧字段推断。当前Codex客户端未返回可靠的实际模型标识，因此其returned_model为null。旧`model`保持适配器原值，Codex适配器中仍是请求配置，不能作为实际模型确认；新字段在类型上可选以兼容旧适配器和历史记录。现有历史结果不回写。

`material_preparation`为可选材料整理任务，使用会话隔离路径；一次调用输出文书摘要及场景建议，结果处理/保存由材料库模块负责，不改变出题工具能力。
