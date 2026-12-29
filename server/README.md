# 服务端与 worker

本地标答处理的会话记录随原始分件回执保留，缓存命中沿用原会话。独立处理和封包均见[交付副本](document-generation/README.md#交付副本)。

本地 Office 交付的 `documents[].tracked_copy` 指向标答 DOCX 私有全文修订稿，见[生成器](document-generation/README.md#交付副本)。不经发布接口外发。

交付副本支持带出处的来源记录。元数据快验和审阅回收为[离线 CLI](../cli/README.md#附件复核)能力，不新增服务路由、数据库字段或 Worker 步骤。

[无界面 Office 交付模块](document-generation/README.md#交付副本)供本地 CLI 按需调用。豆包法律出题保存标答业务属性，归档渲染时应用。私有作者库只由本地 CLI 显式使用，见[作者与交付副本](../cli/README.md#作者与交付副本)。

豆包普通与返修项目的归档后飞书同步可用 `AI_DISTILL_ATTACHMENT_REVIEW=1` 开启[本地附件复核](publishing/README.md)，默认关闭。

步骤 4 通过 `authoring_settings.authoring_mode` 选择本地原生会话。Goal 模式单独冻结主项目可选的 `GOAL.md`，Worker 使用派发时的目标。见[原生作者会话](authoring/README.md#原生作者会话)。

本地作者从 [共用执行器](authoring/README.md#本地作者工具) 获取批读工具和本次尝试的私有底稿。用量查询读取本机事件，沿用既有步骤结果契约。

作者工具脚本在创建工作区时复制。更新 [Codex 解释器启动逻辑](codex/README.md) 后需重启出题 Worker，HTTP 服务无需随此变更重启。

<a id="gemini-native"></a>

## Gemini 原生 Skill 出题

新版 Worker 为 ALE 将原件和 authoring-contract.txt 合并为作者专用 `private/gemini-native/case.zip`，`gemini task status` 提供 `gemini.author_input_zip`。ALE 法律题入库后如需网页文字盲测，按 [分角色导出](../cli/README.md#gemini-blind) 运行 `gemini blind answer`，冻结答卷后在同一窗口另起 Task 用 `gemini blind grade`。只上传各自回执的 `upload` 文件。

步骤 4 的 `web_settings={provider:'gemini',mode:'gemini-native'}` 使用本机 web 槽。入口见 [authoring](authoring/README.md#gemini-native)，[Ego 收发与本地回执](web-agent/README.md#gemini-native)。恢复复用原 HTTP 接口。未启用该模式的任务沿用原执行器。

系统 Agent 与新期出题的初始值共用 [模型默认配置](../shared/agent-defaults.ts)，分别经 `/api/agent/config` 和 `/api/system/step-prompts` 保存。既有期次按步骤 4 设置读取。

本地步骤 4 的 `solution_anchors` 缺省关闭，`豆包高经济价值`、`豆包高经济价值-返修`、`ALE专家出题` 默认启用。期次出题设置可选跟随主项目、启用或关闭。只影响新派发的本地 Worker 作者。配置随本次派发冻结，网页出题跳过本地记事本。见[作者私有记录](authoring/README.md)。

步骤 4 的 Worker 用派发时记录的 `project_prompt.skill_path` 启动本地作者，按 [Agent 规则](agent/README.md)注入所选 Skill 的全部文本。请求快照中的 `privileged_instructions_sha256` 记录驱动包装前的 UTF-8 载荷摘要。 豆包法律及返修的作答端工具配置留在任务快照，作者按业务声明作答需求，详见[出题契约](authoring/README.md)。

Bun/Hono 提供本地 HTTP API，PostgreSQL 保存业务意图、执行归属和结果；local模式由每机SQLite持久化排队、独立worker消费。`app.ts` 负责装配接口，业务模块负责输入冻结、执行和结果提交；请求等待时间不决定后台任务生命周期。

材料库版本上传的HTTP限制与200MiB整包业务上限对齐，另留1MiB封装开销；其他接口仍保持100MiB加封装开销，单文件限制由validation.ts校验。

## 目录关系

| 模块 | 职责 |
| --- | --- |
| [material-library/](material-library/README.md) | 全局材料包、版本、处理任务、期次加载、永久使用记录及题目来源快照 |
| [materials/](materials/README.md) | 旧工作流提取/脱敏及新材料库复用的解析、映射、结构与零空白 DOCX/PDF 工具 |
| [authoring/](authoring/README.md) | 出题队列、作者执行、内容契约及结果校验 |
| [document-generation/](document-generation/README.md) | 各项目共用DOCX与XLSX字节生成、表格显示布局，不承担项目交付资格 |
| [project-cage/](project-cage/README.md) | 多项目入笼契约（三大插座）、跨项目统一交付回执 `delivery-package.json` 读写校验与前端动态能力探测 |
| [publishing/](publishing/README.md) | 持久派发第八步、核对题目与定制步骤版本绑定、调用各项目交付、产物齐全后记录归档/撤回及下载标准交付包/五件套 |
| [reporting/](reporting/README.md) | 单题/项目 Excel、版本一致性与统计投影 |
| [agent/](agent/README.md)、[codex/](codex/README.md)、[antigravity/](antigravity/README.md) | 本地 Agent 任务契约、共用 CLI 进程/沙箱底座（`agent/cli-runtime.ts`）、注册驱动判断（`isRegisteredAgentProvider()`）及底层 Codex / Antigravity CLI 适配 |
| [llm-api/](llm-api/README.md) | API配置、凭证、JSON/SSE共用的消息字段拒绝规则及本机请求槽位；model返回值未知时为null |
| [skill-generation/](skill-generation/README.md) | 项目规则生成候选 Skill、来源校验与采用 |
| [execution-queue/](execution-queue/README.md) | 每机独立 SQLite 执行队列（`agent`/`api`/`web`/`internal`）、容量门控、事务组缓冲池、跨机认领与故障对账 |
| [custom-steps/](custom-steps/README.md) | 项目级隔离定制步骤插座（独立表 `custom_step_runs`、前后置关卡与单槽位并发子运行） |
| [run-group/](run-group/README.md) | 跨项目事务式多子运行组协调器（统一支撑 `5+1` 6 槽、`3+1` 4 槽、`formal_5` 5 槽及异构多模型面板的整组屏障、早停撤单与重评诊断） |
| [lifecycle/](lifecycle/README.md) | 主项目键解析、同步可插拔步骤后置增强与基线契约 |
| [web-agent/](web-agent/README.md)、[web-executors/](web-executors/README.md) | 浏览器 CDP 会话适配（DeepSeek/Gemini/Fake）与网页对话内校验执行器 |
| [batch-dispatch/](batch-dispatch/README.md) | 本机清单、事件、依赖放行、加权派发和分项进度 API |
| [monitoring/](monitoring/README.md) | 本机资源、worker、活动尝试和安全队列状态 |

## 根层生产文件

| 文件 | 入口、调用方与用途 |
| --- | --- |
| `index.ts` | API进程入口；创建pool/app、配置HOST/PORT，可选提供web/dist，退出时关闭资源 |
| `app.ts` | `createApp()`：请求/错误/日志中间件与项目、配置、文件和模块路由装配；题目附件全文接口按共享题快照读取冻结的原文或脱敏正文；项目工作流软删除批量恢复路由按期次、删除时间和预期数量原子恢复题目 |
| `paths.ts` | `repositoryRoot`、存储路径，以及项目目录的 `resolveProjectPath()` / `projectPathReference()`：项目配置保存仓库相对引用，运行时解析本机目录；存储路径保持原语义 |
| `db.ts` | `createPool()`：启用TLS证书验证及可选channel binding；连接/查询安全日志，不输出SQL正文或参数。`readStatusRows()`供取消轮询与worker统计复用有界只读事务，失败连接销毁 |
| `migrate.ts` | 人工迁移入口：互斥事务内按完整文件名执行所有未登记SQL；API健康检查不执行迁移 |
| `concurrency.ts` | `readConcurrencySettings()` / `saveWorkerConcurrencySettings()` 管理本机持久并发；`AgentConcurrencyGate` 协调同一STORAGE_DIR下的Agent槽位 |
| `worker.ts` | 进程入口：按模式、执行端和任务provider装配材料/API/Agent/交付；local队列兼容历史hook任务。限定临时worker可用 `WORKER_BATCH_STDIN=1` 接受自有父执行器的管道EOF，先停领再等待在途完成；常驻worker默认不启用 |
| `worker-pool.ts` | `runWorkerPool()` 控制循环并发、空闲/失败退避；`createFairQueueHandler()` 公平轮转业务队列并在轮转间检查停止；`createWorkerShutdown()` 一次性广播停止、记录请求及10秒未完成诊断，不强杀进程 |
| `task-signal.ts` | `watchTaskCancellation()` 合并查询持久任务状态并取消失效执行；状态SQL服务端限时2秒，BEGIN/SET/SELECT/COMMIT及回滚逐次驱动限时3秒，读取失败不误取消模型；`withTaskSignal()` 传递调用链信号 |
| `attempt-heartbeat.ts` | 出题/作答/评分共用10秒心跳；防止重叠写入，去重失败并记录恢复；调用方在finally停止，不改变任务状态或重试模型 |
| `external-call.ts` | `runExternalCall()` 将一次调用关联到attempt或library_job及call_id，传递安全日志；不重试收费请求 |
| `logging.ts` | `createStructuredLogger()`、`logEvent()` 与上下文入口：安全字段投影、JSONL轮转保留、健康及致命错误记录 |
| `validation.ts` | HTTP请求预算（普通101MiB、库级版本上传201MiB含1MiB封装余量；业务文件仍限100/200MiB）、UUID/文字/标签/source key及PDF/DOCX/TXT/MD类型和大小边界；不代替内容解析 |
| `project-groups.ts` | `resolveProjectGroup()` / `registerProjectGroupRoutes()`：稳定主项目、期次导航、归档恢复；`updatePhaseIdentity()` 修改身份前后比较业务摘要 |
| `project-step-prompts.ts` | 主项目内步骤4提示词同步、乐观并发检查和新期继承读取；只更新各期配置的`prompt`，不改模型、材料模式、流程配置或历史任务快照 |
| `project-folders.ts` | 旧目录扫描/登记；`workflowStepReadiness()` 共用前置条件，实际入队在workflow行锁内复核；`projectStepSummary()` 汇总时保留该就绪依据；阶段配置校验和批量分块 |
| `material-package-questions.ts` | 旧项目内材料包兼容：列成功脱敏版本并复制私有题目快照；不等同于全局材料库包 |
| `question-materials.ts` | `readQuestionMaterials()`：校验共享材料题冻结的原文/脱敏来源；数据库先读身份/摘要元数据，优先复用 `STORAGE_DIR` 下本题同摘要文件，缺失/损坏/越界时仅回读缺少的正文。结构检查通过且正文匹配数据库缓存摘要/大小时，原子写入本题 `.snapshot-cache/`，供后续读取复用；缓存失败不阻断本次读取，不写原件或业务表，不把缓存摘要当业务准入。有限事件 `material.snapshot.read` 记录命中方式与回读正文/索引的UTF-8字节数（不含元数据和协议开销）。可选第三参数指定隔离存储根；旧题脱敏读取不变，新库缺快照不回退旧ordinal9 |
| `intake.ts` | `receiveMaterials()`：旧上传/目录接收、原件及指纹、材料修改后下游失效；库级上传另由material-library管理 |
| `intake-jobs.ts` | `enqueueIngestion()` / `enqueueIntake()` 与 `runNextIntake()`：持久目录接收及接续提取，按执行端领取 |
| `system-step-prompts.ts` | 新主项目首期的出题默认提示词与历史脱敏提示词兼容读取；同一主项目后续新期从`project-step-prompts.ts`继承当前提示词；出题专用model/effort独立保存 |
| `rule-files.ts` | 工作区清单、单目录 `skill/` 与纯多垂类 `skills/*` 有效Skill选择（`skill_path` 支持相对/绝对路径、Skill `name` 或目录短名）、实际文件读取/摘要校验及受限资料写入；独立历史审计/报表可校验Skill指纹，通用归档不据此增加门槛 |
| `rules.ts` | `readProjectRules()`、`editProjectRuleFile()`、`adoptProjectSkill()`：资料管理和候选采用，期次覆盖优先 |
| `rule-loading.ts` | 停用的编号规则绑定兼容入口；明确410，不创建新规则版本或隐藏步骤 |
| `step-dispatch.ts` | `dispatchWorkflowStep()`：稳定ordinal映射到现有业务入口，本身不做队列判断 |
| `workflow-execution-routes.ts` | `registerWorkflowExecutionRoutes()`：单题/批量派发、有限等待、attempt视图；逐题返回资格和失败原因 |
| `attempts.ts` | `waitForAttempt()` / `waitDuration()`：只读有限等待 |
| `workflow-view.ts` | 轻量列表、按需详情及安全尝试摘要投影；归档投影含最近与逐目标飞书安全回执，供[CLI交付查询](../cli/README.md#显式恢复与交付确认)使用 |
| `question-search.ts` | `buildQuestionSearchSql()`：生成参数化多字段题目搜索 SQL 谓词（覆盖标题、材料包、输入附件、`task_name`、`task_type`、`question`/`prompt`、`rubric`、`answer_approach`、`reference_answer` 及工作流元数据），供 `/api/results` 与 `/api/projects/:id/questions` 共用 |
| `generated-data.ts` | `clearGeneratedData()`：无活动任务时重置旧工作流生成数据和管理文件；先隔离文件，数据库失败恢复，不修改用户来源目录 |
| `workflow-hooks.ts` | 冻结可信项目脚本和声明依赖，在私有临时目录运行或请求受控API复核，只收集附加结果 |
| `lifecycle/` | [同步可插拔增强层](lifecycle/README.md)：各步骤事件注册、顺序回调、按项目key分派；项目专属注册位于lifecycle/projects，公共步骤不写项目分支；兼容旧脚本 |
| `workflow-hook-jobs.ts` | 旧导入路径兼容，统一转到 lifecycle/scripts |
| `workflow-hook-worker.ts` | 历史记录有效性SQL与旧消费者；本机队列仍可按明确ID消费历史hook，主worker不再新增独立旧hook轮询池 |
| `workflow-hook-routes.ts` | 受限钩子记录读取、旧原尝试续跑与同步增强补执行；未知主调用不自动重新执行 |
| `material-library/bundles.ts` | [组合材料包](material-library/README.md) 只接受基础包原文，封版后整包化名、分卷加载。永久删除回收组合私有数据，依赖迁移 068、069。 |
| `remote-material-routes.ts` | 显式server执行端和token保护的旧材料组合操作及文件取回入口 |
| `remote-material-operations.ts` | 持久编排旧工作流入库/提取/人工已脱敏声明，固定request key恢复；不同于library_jobs |

## 根层测试文件

同名 `*.test.ts` 验证上述文件的公开契约；其职责、真实/注入执行边界写在文件头和测试中。存在文件不代表本轮运行。以下跨入口测试另说明归属：

| 文件 | 验证对象 |
| --- | --- |
| `app.test.ts`、`routes.test.ts` | Hono装配、请求校验、项目/模型/材料/产物路由、状态投影及健康响应 |
| `extracted-text.test.ts` | 单附件已提取/脱敏正文HTTP读取与原文隔离 |
| `rule-currentness.test.ts`、`rule-files.test.ts`、`rules.test.ts` | 任务文件指纹、旧快照自洽、候选采用与导出失效、越界及并发编辑 |
| `project-folders.test.ts` | 旧目录发现、配置/标签、步骤就绪和共享快照适用性 |
| `project-groups.test.ts`、`question-materials.test.ts` | 主项目/期次身份与不可释放使用账；共享/旧题来源和原文快照边界 |
| `material-package-questions.test.ts` | 旧材料包成功脱敏版本生成独立题目，不再运行脱敏 |
| `remote-material-operations.test.ts` | 远程路由鉴权、请求复用、来源变化终止及成功文件清单 |
| `workflow-view.test.ts` | 轻量/完整读取白名单、当前结果和已有状态快照复用 |
| `attempts.test.ts` | 状态视图长轮询、超时不改写任务、取消及时唤醒 |
| `concurrency.test.ts` | 并发配置校验、持久槽位跨连接互斥和取消退出 |
| `db.test.ts` | 数据库URL/TLS配置及日志中SQL值、原始错误隔离 |
| `external-call.test.ts` | 外部调用结果关联及workflow/library job身份互斥 |
| `generated-data.test.ts` | 工作流产物清理、来源保护、符号链接边界及数据库失败回滚 |
| `intake.test.ts`、`intake-jobs.test.ts` | 当前附件移除后的入库状态，以及领取后停机时入库任务恢复 |
| `logging.test.ts` | 安全字段投影、异步上下文、轮转保留及多进程写入隔离 |
| `step-dispatch.test.ts` | 稳定ordinal到业务处理器的映射及不支持步骤拒绝 |
| `task-signal.test.ts` | 持久任务取消到AbortSignal的传递和轮询故障隔离 |
| `attempt-heartbeat.test.ts` | 以定时器、数据库及日志替身核对间隔、无重叠、失败/恢复和停止，不连接真实数据库 |
| `rule-loading.test.ts` | 旧编号规则入口明确停用，不重建历史步骤 |
| `workflow-hook-jobs.test.ts` | 同步增强/主调用检查点、历史声明兼容、恢复和主结果不重复执行 |
| `workflow-hook-routes.test.ts` | 旧主尝试续跑与同步单增强补执行的输入、状态及副作用边界 |
| `workflow-hook-worker.test.ts` | 历史hook消费者归属、独立结果及停机恢复 |
| `workflow-hooks.test.ts` | 钩子冻结输入、环境白名单、进程取消和声明副作用校验 |
| `worker-pool.test.ts` | worker并发、资源暂停/恢复、停机与公平队列轮转 |

## 当前业务关系

`project_groups` 是稳定主项目，`projects` 是期次执行容器。新界面默认 `library_v1`：材料处理在全局库进行，期次加载可用版本后建立题目。出题设置默认 `redacted`，也可显式使用完整提取的 `original`；新题冻结来源，后续设置/库版本变化不切换旧题。`question-materials.ts` 为出题与交付共用读取入口。

旧 `question_folders` 和旧项目内 `material_packages` 继续兼容。共享材料快照也可供旧项目使用，以题目来源判断，不按项目名称或目录猜测。稳定步骤身份由 `shared/step-registry.ts` 定义：新库题执行步骤 4（出题）、可选隔离定制步骤与步骤 8（交付归档），旧材料工作流执行入库/提取/脱敏；内部 ordinal 2/3 不重编号、不作为新流程独立可见步骤。

出题有效Skill来自期次覆盖或主项目回退；需要实跑标定的项目（如 ALE、初牛）通过独立定制步骤（`custom-steps/` + `run-group/`）执行多槽位盲测与判分。归档先复核题目与定制步骤版本绑定再运行项目脚本；Work五件套不以Harbor身份为前提。归档、使用账中的已提交、平台提交和验收不是同一状态，详情见对应模块。

## worker、并发与恢复

模式及执行端的实际注册以 `worker.ts` 为准：

- `all` 是未设置时的兼容模式，处理本机材料、API、Agent、定制步骤及交付。local队列模式还保留历史hook路由；新生命周期脚本在原任务中同步等待。
- `local` 处理本机材料、Agent、定制步骤、交付及带本地脚本的API任务；local队列还可消费历史hook记录。不能仅凭模式名称认定所有API任务都可领取。
- `api` 不运行Agent或本地脚本；按执行端处理可领取的材料库API任务，server目标还可处理服务器材料/组合操作。
- `materials` 必须是server目标，处理服务器材料、人工声明及旧组合操作。
- `server` 必须是server目标，处理服务器材料/人工声明，不运行Agent。
- 可选 `WORKER_WORKFLOW_IDS` 接收逗号分隔的工作流 UUID；设置后，仅处理范围内工作流的出题、定制步骤及交付。材料、脱敏、项目Skill和历史hook任务不进入该范围。未设置时保持上述默认行为。该范围只限制领取和中断恢复，不改变已冻结任务输入。

新材料库任务按internal/API/Agent lane加入相应公平队列；legacy任务还检查provider、execution_target和钩子归属。配置保存不代表每个进程已经加载。并发逐项优先读取 `.env`／进程环境中的 `AGENT_CONCURRENCY`、`LLM_API_CONCURRENCY`（1–32），未设置或空白才读取 `STORAGE_DIR/.concurrency/agent-slots.sqlite3` 中的持久设置，均缺失时默认Agent2/API8；非法环境值直接报错，两项均配置时不读取持久设置。修改环境变量后须重启API和worker；页面保存的是回退设置，被环境变量覆盖的项不因保存而改变生效值；页面可设置Agent 1–24、API 1–24；范围以 `concurrency.ts` 的常量为准，环境兼容范围另见该文件，变更后按接口的restart_required核对进程。Agent槽位协调同一存储下的进程；API传输槽位见llm-api模块，不宣称跨机器全局限制。内存监控可能暂停新领取，不终止已执行任务。

`steps`是当前状态，`step_attempts`是尝试历史。`waiting`须结合活动尝试、就绪原因和worker归属判断；HTTP202只表示已接受或等待未终结。按原attempt/job/request key恢复，不因超时重新派发。单题与批量资格分别由入口及业务模块复核；批量一题失败不把其余结果改成失败。已有归档结果受重复派发保护，不自动重试。

钩子采用独立检查点和事件，不恢复通用自动返修链。可选033表缺失不阻断无钩子旧流程；启用钩子、迁移和恢复副作用分别遵守对应接口与授权。

## 读取、日志与维护

首屏列表/状态使用服务端白名单和批量快照；项目页并行读取 `GET /api/projects/:id/preview` 的轻量名称与期次及项目详情中的步骤和题目状态。项目步骤状态在数据库端按题目分组、共享题目身份并按固定列顺序聚合成紧凑数组，题目列表同样聚合为单行紧凑载荷，并还原原有字段与日期格式；服务端还原原有响应字段；正文、历史及材料版本按需读取。`GET /api/attempts/:id?view=status`不读取结果正文，CLI等待默认使用该视图；完整内容由show/full显式读取。普通文件下载不证明内容质量或平台成功。

共用安全日志入口为 `logging.ts`，默认位于 `<STORAGE_DIR>/logs/<UTC日期>/`。请求通过 `X-Request-ID`、attempt/job/call ID关联。普通JSONL落盘错误、指定数据库慢查询/连接等待告警，以及精确白名单中的停止生命周期、材料取消和恢复降级事件；下述有限执行里程碑也持久化，其他成功/逐token等进度日志不落盘；不记录材料、题面、提示词、答案、SQL参数或凭证。MinerU结果下载失败可记录下载子阶段、HTTP状态或经过格式白名单过滤的网络错误码，不记录原始错误消息、响应正文或签名地址。Codex私有事件和业务报告不是普通日志。命令和限制见 [诊断脚本](../scripts/diagnostics/README.md)；健康和`/api/monitor`状态不能证明供应商仍在生成。

修改公共契约同时核对前端、CLI、路由、任务输入快照及历史兼容。文档中的配置/迁移/启动命令是参考，授权边界见 [AGENTS.md](../AGENTS.md)。本文件不声明某次数据库、真实模型或外部平台验收已完成；历史证据按其时间和范围单独阅读。

### 空队列探测

worker 对同类队列的并发可用性查询共用一个进行中的探测；空结果最多复用3秒，与原空闲轮询间隔一致。正结果不缓存，实际领取事务、执行并发、公平轮转及过期任务恢复保持独立。此优化不增加并发上限，也不共用已领取任务。

## 每机独立执行

`execution-queue/`提供每机SQLite执行队列、归属登记与结果对账；local模式不再扫描共享等待队列，PG仍保存业务状态与历史。启用、兼容、取消及切换的唯一说明见[每机执行队列](execution-queue/README.md)。API/worker入口默认local，显式legacy用于升级过渡；各台电脑需更新并重启，隔离测试不代表实体双机已启用。

系统出题专用默认存于`system_codex_config.authoring_defaults`（048迁移）；系统步骤提示词接口一并读取/原子保存。新主项目首期使用系统提示词，后续期次继承该主项目当前步骤4提示词；出题模型、材料模式等非提示词设置仍按新期默认独立创建，不回写历史任务快照。

`project-creation-recovery.ts`提供只读创建回执恢复；网页与CLI调用`POST /api/projects/creation-receipt`，使用与创建相同的目录规范化，并核对主项目/期号、关键字段及显式出题默认值。此接口只SELECT，不重新创建或删除。项目详情的`skill_exists`按实际生效的本期覆盖/共享路径判断，路径读取失败作为局部提示，不整体阻断详情。

## 本机容量与有界观测

批量出题遇到当前已归档题目返回 `already_archived`，不创建尝试或清除结果；未归档题目的已完成出题步骤允许用户显式再派发，活动尝试仍拒绝重复派发，历史尝试保留。

普通结构化日志除错误、服务生命周期和数据库慢/等待告警外，还持久化有限执行里程碑：attempt入队/复用/领取/输入校验/完成、外部调用开始/完成、心跳失败及恢复、连接恢复。MinerU另记录上传/轮询/下载阶段、供应商状态变化、提取完成和CLI回退，不逐次记录相同轮询状态；私有批次定位见[PDF提取模块](materials/pdf-extraction/README.md)。工具/token/页进度仍不持久化。数据库连接和查询回调在发起时冻结安全日志上下文，避免复用连接时把慢查询归到先前请求；连接诊断增加获取前后池总数/空闲数/等待数及新连接标记；流错误仅保留事件数/字节数/DONE与finish状态等安全标量，不保留正文或原始响应。没有结束事件不证明上游仍在生成。

钩子033属于按功能启用的可选结构，缺少它不使既有流程健康检查失败。

长期运行的本机队列监控按状态读取，登记/取消/结果对账按稳定键每类每轮最多20条；不会为每轮监控加载全部终态历史。HTTP监控保留材料库历史数量聚合，显式队列管理仍可查看历史。详情见[周期读取](execution-queue/README.md#长期运行的周期读取)。取消状态读取按pool合并且单飞，模型心跳保持原间隔；性能改动不代替真实网络与供应商故障定位。

HTTP监控读取另有同pool/同范围在途合并和每条SQL取得连接后5秒的驱动读取截止；本机空活动集合不查PG，本机库明细带任务ID范围。没有缓存历史状态，不把空本机集合解释为PG健康；获取连接仍遵守原15秒上限。失败连接销毁及接口降级见[监控说明](monitoring/README.md#http监控读取的负载与截止)。

`GET /api/attempts/:id?view=status`包含`heartbeat_at`（数据库最后一次任务心跳），轻量读取不包含结果正文。陈旧心跳只作为诊断证据，不在读取时修改状态、接管其他执行器或重放未知调用；心跳新鲜同样不能证明供应商仍在生成。

### 容量读取的短锁等待

readActiveConcurrencyLimit的只读SQLite连接沿用槽位写连接的5秒busy_timeout，避免短写事务期间默认零等待直接抛SQLITE_BUSY。隔离跨进程150ms独占锁用例验证释放后返回原上限，不改变并发设置或槽位占用。安全日志将SQLite忙锁和worker上限不一致记录为固定reason_code，不输出原始错误。此修复不证明所有历史HTTP500或远端数据库延迟同源。

飞书配置与建表在 `index.ts` 设置 180 秒空闲时限。单题同步和公开输入导出由具体请求的处理时限和客户端预算控制，公开输入 CLI 最长等待 600 秒。超时后按原操作记录和文件核对。

[双附件本地草稿](publishing/README.md#豆包飞书交付)由 CLI 显式调用共用交付函数，独立于 HTTP 自动归档。核验以本地清单摘要、飞书草稿回执及远端回读为准。

豆包法律及返修共用第 8 步归档、按期同步及独立回执。两者通过 `POST /api/workflows/:id/public-input` 按项目布局生成公开送测包，默认按冻结原附件分卷，`?combined=true` 合册。步骤 4 同版保存完整文本标答与分件声明，私有 `reference_files` 仅在详情中加载。声明分件时步骤 8 将私有数据交给项目脚本，按[公用文件生成契约](document-generation/README.md#标答文件)生成标答，复用标准交付包下载。材料与标答逐件核对版本和文件摘要，详见[Office 版本](document-generation/README.md#逐件版本)。正式同步从标答归档 ZIP 提取答案，公开材料由 `publishing/input-archives.ts` 另封一份输入 ZIP，详情见[发布模块](publishing/README.md#豆包飞书交付)。 标答回执 `metadata.office_properties_version` 记录容器属性版本，版本 3 起分件来源时间仅存于私有回执。

`workflow-archive-guard.ts` 在派发事务中锁定工作流并检查当前归档状态：已归档题目拒绝再次出题和归档（HTTP 409），不创建新尝试或清空结果。批量入口返回 `already_archived` 并继续其他题目；显式撤回归档后可返修，下载和辅助导出不受影响。

批量run-batch保留原批次读取及逐题结果顺序，入队同时最多处理2题，避免单个批量请求一次争抢全部连接；不改变worker模型执行并发。数据库慢/失败日志附加SQL内容的不可逆query_id摘要；连接占用超过1秒释放时记录db.connection.held，耗时含本地准备和SQL等待，不能直接等同慢SQL。

运行时项目策略统一由`lifecycle/steps.ts`装配，各项目在`lifecycle/projects/`注册。`emitProjectLifecycle`为各步骤按主项目key路由通知；必要纯策略、外部必需交付、可选通知分别遵守其失败语义，详见生命周期README。

页面及批量派发的active判断与业务新派发共用[他机未开始意图判据](execution-queue/README.md#他机未开始待办与本机明确派发)，共享waiting/queued不代表本机容量；旧字段保留协议兼容。

## 项目目录与多机路径

面向项目配置、API和CLI维护者。`projects.workspace_path`、`local_skill_path`及旧项目`material_root`新指定目录须在当前仓库内，保存为正斜杠仓库相对引用，例如`projects/豆包高经济价值/skill`；不保存用户名或某台机器的仓库根。API创建、修改及创建回执恢复使用同一目录校验；仅表示从绝对改相对不失效题目结果。Skill候选采用写入也使用相同保存规则。

`paths.ts`是唯一解析入口：运行时相对当前源码仓库根定位，不依赖启动cwd；仓库内绝对输入校验后转为相对引用。旧`.../ai-distill/projects/...`及`.../ai-distill/.storage/project-skills/...`配置可在其他机器映射到本机同名子树；仓库外历史目录保留原位置，不猜测搬迁。原件、产物存储和Codex凭证不应用项目路径映射，也不自动同步。旧配置只兼容读取，未批量更新数据库。

任务私有执行目录及运行时文件访问仍使用实际绝对路径；已有任务快照及摘要不批量重写。目录在另一台机器可定位不表示文件内容已经同步；材料/Skill须实际存在。新增持久化写入需用`projectPathReference()`，比较旧绑定用`comparableProjectPath()`，不能把相对配置直接传给依赖cwd的文件API。此说明不代表服务已重载或跨机业务验收。

材料模型正文由shared/document-structure.ts的documentPagesToModelText统一生成：材料整理内联输入与question-materials.ts模型附件共用，后者供出题使用。豆包高经济价值（含返修）与 ALE专家出题（含 B 组）在[出题冻结与执行](authoring/README.md#来源与设计输入)时隔离历史整理建议。历史结构指纹投影与原件/DOCX结构保持独立。

连接持有告警补充 `query_count`、`db_elapsed_ms`、`max_query_ms` 与 `non_db_elapsed_ms`：SQL调用累计耗时包含同连接的驱动等待；非SQL持有时间为持有总时长减累计值的下界估算（截零），不能当作数据库服务器执行/锁等待的精确分解。日志不记录SQL正文或参数。

派发归档保护以 `FOR UPDATE NOWAIT` 获取工作流锁；并发更新已持锁时明确返回HTTP409“当前题目正在更新或派发，未创建新任务”，由调用方回读，不让派发请求在同一工作流锁上长时间排队。其他数据库错误继续透传为失败，不能把网络故障当繁忙。

本机HTTP接受合法UUID格式的 `X-Operation-ID` 并回显，非法或缺省值生成新UUID；`X-Request-ID`始终由服务端生成。operation_id用于丢失响应后的原请求日志对账，不是幂等键，不改变派发资格或任务身份。

本地写入来源保留3700/3800开发来源，同时接受请求URL自身的HTTP环回同源地址（127.0.0.1或localhost，端口须一致），支持自定义PORT及同源开发代理。其他端口来源、外部域名来源仍拒绝；不从X-Forwarded-*头推导信任。

`GET /api/projects/:id/deleted-question-sources?ids=UUID,...` 只读查询明确指定的1至100道已软删除共享库题目的ID、标题、删除时间及材料包/版本/脱敏来源ID，用于删除后的精确重建对账；不返回题面或材料正文，不恢复记录、不派发任务。

显式题面前缀修订由 `authoring/revise.ts` 维护，HTTP契约与版本失效规则见[出题模块](authoring/README.md#显式开头修订)。

数据库连接池最多4条连接，空闲60秒后回收，覆盖工作台10秒刷新间隔，避免每轮刷新重新建立远端TLS连接；关闭进程仍主动结束连接池。

### 最近题目轻量接口

`GET /api/projects/:id/questions?limit=N`在SQL中先按created_at DESC,id DESC限定未删除question集合，再关联ordinal4/7/8简要状态；默认100、范围1–1000。`?ids=UUID,...`精确限定最多1000题，与limit互斥。返回workflows及精简workflow_status，不计算全项目步骤汇总、不读材料/完整题面、不提供派发ready。用于近期列表与CLI交付批次预检；最近创建不等于最近出题成功。

项目工作流批量身份查询使用`GET /api/projects/:id/workflow-ids?page=N&page_size=N`（每页最多1000）；题目列表与全期检索使用`/api/projects/:id/questions?page=N&limit=N&q=...&field=all|title|task_name|task_type|question|attachments|rubric|answer_approach|reference_answer`（`q`最多500字符，与`ids`互斥）。成果库`GET /api/results?page=N&page_size=N&q=...&field=...&publication=all|archived|pending`先在服务端多字段筛选再分页，并返回`task_name`/`task_type`摘要，避免工作台一次接收全部成果。旧的无分页`/api/results`响应仍保留供既有客户端兼容，不建议批量调用。
项目旧材料包列表`GET /api/projects/:id/material-packages?page=N&page_size=N`返回轻量分页结果，最多500条。
期次详情`GET /api/projects/:id?workflow_page=N&workflow_page_size=N`先对工作流排序切片再投影该页关联字段，步骤汇总仍按全期计算（含步骤4 `unauthored_ready` 未出题就绪计数）；省略分页参数保持旧客户端响应。工作台首屏读取100条，轮询刷新保留已加载页，可继续加载后续页。材料库`GET /api/material-library/packages`先完成筛选分页再计算当前页任务状态、加载数与准入评估；`imports`、`revisions`、`preparations`（含`summary_only=true`轻量摘要）、`loaded-materials`、`material-uses`及`events`均支持可选`page`/`page_size`分页；`GET /api/system/execution-queue`默认仅返回活动与待核实任务（`?include_history=true`返回全部本地记录）。

数据库连接工厂对已借出连接的error事件记录安全错误，避免数据库主动断连作为未捕获事件退出API；空闲连接仍由Pool错误处理器负责。不重试事务或未知写入，也不将连接错误转成业务成功。此分支源码支持不代表已做故障注入验收。

### 材料批次预览

`POST /api/material-library/batches/preview` 由 `batch-dispatch/routes.ts` 注册，调用 `material-library/batch-preview.ts` 只读生成冻结清单；启动、查询、停止续派统一走 dispatch-batches。材料无需期次，出题与交付仍必须有期次身份。提取按原件格式使用 API 或 internal 通道，独立于 Agent 容量。
