# ai-distill

豆包法律普通和返修题在出题定稿时保存分件业务属性。题包封装、已有文件独立处理及回执核对见[附件署名与修订流程](projects/豆包高经济价值/附件署名与修订流程.md)。

标答 DOCX 实际改稿后可从[交付副本回执](cli/README.md#作者与交付副本)取内部全文修订稿。提交件仍用清稿。

交付前可用 [local-review 元数据快验及逐件审阅](cli/README.md#附件复核)。来源填报、程序实测和本人审阅分别保存在私有库。

豆包普通、返修共用[私有作者登记与 Office 交付后处理](cli/README.md#作者与交付副本)。仅在本地封包显式指定 `--office-dir` 时启用，也可独立处理。作者库不进入出题上下文。标答署名、用途与内部批注由交付计划按件指定，实际改文对照稿仅进私有库。无须改写的 Office 件核验后保留源字节，案卷图像 PDF 合并和结构检查依赖 qpdf。

豆包交付可选[本地附件复核](cli/README.md#附件复核)，复核库单独保存历史 DOCX、正文对照稿和核验报告。报告按件列明 Office 文件声明属性与实际正文变更记录。默认关闭。

豆包法律普通与返修项目的标答附件按件记录[题版来源与实体生成时间](server/document-generation/README.md#逐件版本)，归档后用 `workflow delivery-package meta --workflow UUID --json` 核对。 自动导出件在应用字段记录生成工具，署名留空，分件来源时间仅存私有回执。

步骤 4 本地出题可选 `--authoring-mode goal|fork`，默认 `standard`。仅 Goal 派发时读取可选的 `projects/<主项目>/GOAL.md`。见[原生作者会话](server/authoring/README.md#原生作者会话)。

各项目的本地步骤 4 自动提供[批读、私有底稿、公式扰动与用量对账](server/authoring/README.md#本地作者工具)，无需项目配置。macOS 本地出题的 Python 选择见 [Codex 执行环境](server/codex/README.md)。

<a id="gemini-native"></a>

## Gemini 原生 Skill 出题

用户要求按历史单卷独立验证 ALE Skill 时，先走[独立网页复现](projects/ALE专家出题/Agent精简操作与实验指南.md#ale-replay)，沿用原交办、原附件与实件盲测。下方步骤 4 派发会追加系统契约，适用于工作流建题。

ALE 法律题入库后如需网页文字盲测，按 [分角色导出](cli/README.md#gemini-blind) 运行 `gemini blind answer`，冻结答卷后在同一窗口另起 Task 用 `gemini blind grade`。只上传各自回执的 `upload` 文件。

步骤 4 可用 `--provider gemini-web` 指定 jac 的 Gemini 原生 Skill 出题。已接入 ALE 专家法律、豆包高经济价值。沿用已有题目、冻结输入、版本与下游流程。见 [CLI 操作](cli/README.md#gemini-native) 和 [项目交接](projects/README.md#gemini-native)。

系统 Agent 和新期出题初始值为 `gpt-6.3-astra medium`。两项分别保存，期次设置及单次派发可覆盖。阿里 ALE、初牛和百度 ALE 本地评测的模型组合见各项目说明，正式验收按订单核对真实运行模型。

本机 Codex / AGY 作者默认从绑定 Skill 整棵目录注入文本，范围及请求摘要见 [Agent 运行时](server/agent/README.md)。

本地出题与项目定制标定工作台。主项目（`project_groups`）拥有多个隔离期次（`projects`）；全局材料库保存原件、文件集合版本、提取与脱敏结果，期次显式加载所需版本后建题。主项目永久材料使用记录独立于题目，跨期防重，提交后可退回原期返修。

ALE 专家法律新题由操作 Agent 在永久占用前[核实委托并选版](projects/ALE专家出题/Agent精简操作与实验指南.md#法律新题先选材再占用)，再向单作者交接工作范围。该流程通过操作 Skill 执行，直接调用加载 API 不会自动审查内容。

步骤 4 出题完成并通过项目注册的隔离定制步骤门控后即可执行第 8 步归档。项目独有的材料要求、定制标定（如 ALE、初牛）、交付规则和交付物由各自主项目目录的 `custom-steps/`、`scripts/archive.ts`（可选准备）和 `scripts/delivery.ts` 负责；未配置项目定制要求时出题完成即可直接归档。零大片留白的材料 DOCX 与 PDF（`image` 图像版 / `hybrid` 合册混合卷）在题目具备可用材料后即可于交付前任意阶段按需导出，亦供交付期复用，不阻断归档。详见 [材料导出](server/materials/README.md) 与 [归档模块](server/publishing/README.md)。

## 阅读入口

豆包法律普通及返修项目共用第 8 步归档和飞书自动同步，分别按本期目标核对回执。步骤 4 同版保存完整文本标答和私有分件声明 `reference_files`。送测用 [CLI](cli/README.md#豆包飞书交付) 的 `workflow public-input export` 仅导出题面和案卷，沿用项目布局（法律与返修默认按冻结原附件分卷，完整结构化脱敏卷保留来源页界，`--combined` 可合册）。新生成的材料 DOCX 与标答 DOCX/XLSX 按件追踪系统首建、内容修改、修订号和实际封装时间，相同版本校验后复用。详见[文件版本](server/document-generation/README.md#逐件版本)。也可离线交接（用 `feishu local-pack --public-only` 导出的隔离 `公开/`，证明材料置于 `公开/` 之外）。声明分件时，步骤 8 通过[跨项目公用函数](server/document-generation/README.md#标答文件)生成标答 DOCX、XLSX 和可选 PDF，内部稿可用 `internal_review` 引用正文意见生成原生批注。归档 ZIP 供下载及飞书取件；九期原行返修走 `projects/豆包高经济价值/返修数据/submission-kit`（`--approved-manifests`）。操作见[标答制作与交付](toolSkills/doubao-answer-review/references/标答制作与交付.md)。

豆包法律普通与返修的飞书「输入附件」按题封成一个标准 ZIP。包内只放公开材料，15 MB 继续用于 PDF 分册。正式交付前核当期原创、脱敏与授权条件，见[交付质检](projects/豆包高经济价值/质检与评分规范/完备性与AI率检查规范.md#三ai-率检查与正式候选资格)。

| 入口 | 用途 |
| --- | --- |
| [AGENTS.md](AGENTS.md) | 工程约束、数据不变量、运行授权和说明文档维护规则 |
| [CLI](cli/README.md)、[操作 Skill](skill/SKILL.md) | AI 的操作入口、命令参数、异步等待与恢复；默认直接调用本机 HTTP API，用户明确要求命令行时使用 CLI |
| [程序批次调度](server/batch-dispatch/README.md) | 清单覆盖脱敏、整理、出题、定制步骤与归档/飞书交付五类任务（支持 `dispatch pipeline` 一键编排与 `dispatch wait`），Worker 按业务回执持续补位 |
| [满载容量调度 Skill](toolSkills/materials-full-capacity-dispatch/SKILL.md) | 按实时队列容量持续补位推进已授权材料入库、脱敏、整理、期次加载与出题 |
| [通用飞书操作 Skill/CLI](toolSkills/feishu-operations/SKILL.md) | 管理多维表格/字段/记录/视图及附件；豆包交付复用其CLI，业务防重/版本/回执仍在交付模块 |
| [后端](server/README.md)、[前端](web/README.md) | 模块与文件用途、接口调用和界面结构 |
| [共享契约](shared/README.md) | 稳定步骤身份、公开类型和输入输出契约 |
| [材料库](server/material-library/README.md) | 全局材料、处理任务、期次加载、本地目录直通建题、题目来源快照和使用记录 |
| [项目笼与统一交付](server/project-cage/README.md) | 20+ 项目入笼三大插座（`skill/` vs `skills/*`、DB 包 vs 本地目录、`custom-steps` 多槽位组、`delivery-package.json`） |
| [定制步骤](server/custom-steps/README.md)、[事务运行组](server/run-group/README.md) | `1 Agent = 1 槽位` 多路并发标定（ALE 默认 `formal_5` 5 槽、`sample_3` 3 槽，[ALE专家出题](projects/ALE专家出题/Agent精简操作与实验指南.md) 日常 `pilot_platform_2slots`（`gpt-6.1-sol / medium`）、正式双模 `formal_platform_3slots` 3 槽，初牛 `formal_3models` 3 槽）、整组屏障、早停撤单与秒级离线重评 |
| [项目工程目录](projects/README.md) | 项目资料、期次、工程工具、受保护哈希子树与业务输入的边界 |
| [运行脚本](scripts/runtime/README.md)、[验证工具](scripts/verification/README.md) | 启动、部署及各项验证的具体影响与前置条件 |
| [架构](docs/architecture.md) | 只读架构背景；不是当前运行行为或操作步骤的权威来源，具体行为以源码、API 与配置核实 |

本 README 描述当前入口，不保存某次部署、模型测试或平台提交的成功结论。源码、配置、进程实际加载、真实业务执行及平台验收分别取证；历史记录不能作为当前环境已启用的证明。

材料库默认Agent整包化名脱敏：提示词存共用配置数据库，每次任务读取并冻结；主体表私有保存、法院名称保留，语义计划由程序编译校验，执行期限由任务冻结预算决定。旧字段映射仅保留历史兼容读取，不可新建任务。详细入口和验证边界见材料库模块README。

期次“出题设置 → 本期材料处理方式”提供两种选项，持久化字段为`material_processing_mode`：`aliases`默认Agent化名、`original`为不脱敏；历史`mask`不自动转换。状态由程序读取，提示词仅指导所选流程的处理内容；详见[材料库处理模式](server/material-library/README.md#期次两种处理模式)。

## 当前材料与题目流程

[材料库](http://127.0.0.1:3800/materials?view=bundles) 分基础材料包与组合材料包。按 [组合操作手册](toolSkills/material-bundle-composer/SKILL.md) 只读未脱敏原文选材，`library bundle compose` 输出 L3、L4、L4+ 等候选，`library bundle create` 固定库内原文组合，随后可整包化名。永久删除同时清除组合自己的脱敏和整理结果，基础包独立保留。私有清理未完成时用原 ID、原版本在任务所属执行端重放删除。需按序应用迁移 068、069 并更新服务与 Worker。[CLI 参数与输出](cli/README.md#bundle-compose)

1. 新界面创建主项目下的 `library_v1` 期次。在全局材料库提交独立提取入库任务（054原子导入契约）。上传只建立任务与暂存文件，全部提取通过后才在一个事务写入正式包、版本、文件与正文；失败不新增正式材料数据。脱敏仍由用户单独派发。**统一材料纯净化**（唯一事实源 [`shared/scan-noise.ts`](shared/scan-noise.ts)）在**提取完**与**脱敏完**自动执行（并在步骤 4 非 `db_text` 锁定文本挂载与材料 DOCX/PDF 导出时兜底），同时可**不重启服务**随时通过 `bun run ai-distill library purify`（支持 `--in`、`--package`、`--redaction`、`--source-batch`、`--all`、`--project`）主动逐件调用。部署和兼容边界见材料库模块README。
2. 每期的出题设置默认 `redacted`，也可显式使用 `original`。脱敏模式须选择成功可用的脱敏结果；原文模式须选择完整成功提取的版本。原文模式使用提取文字与结构，不把原始二进制直接交给模型。
3. 本期材料加载关系保存选版与顺序；建题时可填写角色、场景、方向和标签。除从全局材料库选包建题外，期次还支持直接指定本机/仓库内材料目录或文件列表（`POST /api/projects/:id/direct-raw-questions` 的 `source_dir` / `file_paths` 或 CLI `project materials direct-question`）免云端提取秒级建题（`raw_passthrough`）。新题冻结所选来源与正文摘要，后续更换期次设置或材料版本不切换旧题来源。
4. 题目按步骤 4 出题、可选项目隔离定制步骤（如反例门禁与 `formal_5` / `sample_3` / `formal_3models` 多模型标定组）、第 8 步归档推进。项目同时支持单目录 `skill/`、纯多垂类 `skills/<垂类>/` 及混合布局，所有项目单次或批量出题均可通过 `skill_path` 指定 Skill。本地 Worker 在本次选中的 Skill 目录启动作者，材料与产物按尝试隔离。出题使用本次冻结附件和项目有效 Skill；项目定制步骤中的被测 Agent 仅接收公开任务与工作区材料，绝不读取项目出题 Skill 或参考答案。
5. 普通步骤由用户单步、批量或批次流水线（`dispatch pipeline` / `dispatch start`）派发；每次派发必须吃满实时队列可用空槽（任务不足空槽时一次派完），多路并发定制步骤遵循 **1 Agent = 1 槽位且同组单波全量齐发**（如 ALE 默认 `formal_5` 一次齐发 5 槽、初牛 `formal_3models` 一次齐发 3 槽，严禁拆波分段串行等待；多题任务用 `dispatch pipeline --project <UUID> --all` 一次填满空槽并跨阶段流水线推进），由 [`server/run-group/`](server/run-group/README.md) 统一管理事务屏障、早停撤单与 `regrade_only` 秒级重评。第 8 步归档严格核对当前题面、冻结附件与定制步骤门控的版本绑定。
6. 归档、导出、上传平台与平台验收是不同状态。各项目 `scripts/delivery.ts` 写出标准回执 `delivery-package.json` 后，网页与 CLI 统一经 `GET /api/workflows/:id/delivery-package`（`workflow delivery-package download`）校验 SHA-256 下载交付包（自动兼容 Work `Siriser五件套.json` 与初牛 `初牛交付包.json`；专有路由 `siriser download` 等继续保留兼容）；下载命令不上传外部平台。Harbor 身份是可选的后续转换参数，缺失不阻止生成 Siriser 五件套。

旧 `question_folders` 与旧项目内材料包继续使用兼容路径。它们的入库/提取/脱敏步骤不能机械套到共享材料快照题；步骤身份与适用集合来自 [step-registry.ts](shared/step-registry.ts)，持久化 ordinal 不能按界面顺序重编号。旧目录建题仍要求自己的脱敏材料。历史同步到全局库不修改旧题来源，也不把旧脱敏结果冒记为新成功。

主项目材料占用以稳定项目身份和材料签名记录，移除引用或删除题目不释放跨期使用限制；原期恢复和提交返修按材料使用接口处理。期次题目与配置隔离，共用主项目 Skill 的期次仍可能共同受该本地文件后续修改影响，新任务以派发时的文件指纹为准。

## 运行与操作

技术栈：Vue 3、TypeScript、UnoCSS、Vuetify、Bun、Hono、PostgreSQL/pg。前端默认 `127.0.0.1:3800`，API 默认 `127.0.0.1:3700`；端口和执行位置以当前配置为准。

下列是操作入口，不是执行授权；安装、迁移、重启及真实调用遵守 [AGENTS.md](AGENTS.md)：

```sh
bun run ai-distill --help
bun run server
bun run worker
bun run dev
```

后台处理需要相应 worker。`WORKER_MODE` 决定领取队列，未配置时为 `all`；环境模板使用 `local`。Agent 与 API 并发逐项优先读取 `.env`／进程环境中的 `AGENT_CONCURRENCY`、`LLM_API_CONCURRENCY`，未配置或留空才读取持久配置，均缺失时默认 Agent 2、API 8；具体槽位、跨进程范围和重启要求见 [服务端说明](server/README.md)。不能用进程数量、`waiting` 或心跳单独判断任务正在执行。

远程材料仅通过已有 [远程 CLI](skill/REMOTE.md) 及 SSH 隧道使用；当前共享材料库 job 与旧远程组合操作是不同接口，不能用同一种 ID 混发。发布入口和副作用见 [运行脚本](scripts/runtime/README.md)，不会因阅读本文自动获准部署。

PDF/DOCX/TXT/MD 的当前解析路径、供应商选择和异常保留见 [材料模块](server/materials/README.md)。API 供应商配置、服务端凭证引用及模型目录见 [llm-api](server/llm-api/README.md)；Agent 驱动与隔离沙盒边界见 [Agent](server/agent/README.md)。模型调用分别记录请求与返回身份，返回标识未知时为null，不从请求配置推断。

## 根文件与存储

| 文件/目录 | 用途与编辑边界 |
| --- | --- |
| `package.json`、`bun.lock` | 命令与依赖声明、依赖锁；不因说明更新安装依赖或手工改锁 |
| `tsconfig.json` | 根 TypeScript 检查范围和共享路径别名 |
| `.env.example` | 不含真实凭证的配置模板；`.env`、凭证和连接串不得输出或入库为提示词 |
| `Dockerfile`、`docker-stack.yml`、`.dockerignore` | 构建、服务/挂载/回环端口及构建上下文边界，维护入口在运行脚本 README |
| `.gitignore` | 凭证、依赖、缓存和业务产物的版本控制排除规则 |
| `config/`、`migrations/` | 提取配置和有登记身份的数据库演进；SQL 文件不是自动运行指令 |
| `.agents/`、`skill/` | 本仓库操作 Skill 的发现链接和正文；不等于业务项目出题 Skill |
| `.storage/`、`assets/out/` | 受管理原件/快照/执行产物及导出物；不作为新题原始来源扫描 |
| `执行观察/` | 任务和证据追溯；不能把旧结果当作当前运行状态 |
| `templates/`、`unused/` | 生成器输入与停用资源；按各目录说明使用，不批量加说明污染业务输入 |

数据库状态及受管理文件应共同备份。更换 `STORAGE_DIR`、迁移本地路径或跨机器运行前须核对实际挂载和配置，不从文档中的历史绝对路径推断环境。删除、重置、材料移除与归档撤回有不同的数据边界，按对应接口实施。

## 验证

```sh
bun run check
bun run test:backend
bun run build
```

这些命令仍受运行授权约束。集成脚本可能创建临时数据库、调用付费模型或写入证据，先读 [验证工具说明](scripts/verification/README.md)，不要批量执行。定向测试与类型检查不证明真实模型质量、文件显示效果或平台提交成功。

每机独立执行队列的实现、启用和受控切换见[执行队列](server/execution-queue/README.md)。默认兼容模式不代表已完成业务切换。

## 项目生命周期扩展

公共步骤通过[生命周期策略门面](server/lifecycle/README.md)传入主项目key，各项目在[独立注册目录](server/lifecycle/projects/README.md)维护专属策略和交付接入。事务、模型调用与来源处理保留通用实现；默认项目无需注册空流程。

生命周期按顺序等待项目动作，必要实现失败沿原步骤报告，可选通知失败独立记录。新before/after脚本不另起后台任务；已登记的历史hook队列保留兼容消费。完整输入、失败及恢复边界以生命周期README为准。

项目工作区与Skill配置使用仓库相对路径，例如`projects/豆包高经济价值/skill`，每台机器按自己的仓库根解析；历史绝对路径兼容和文件同步边界见[项目目录契约](server/README.md#项目目录与多机路径)。

新材料先完成[原子提取入库](server/material-library/README.md#新材料处理顺序与可跳过步骤)。**Agent 材料整理（`prepare` / `require_prepared`）当前已暂时废弃，所有环境默认关闭**：aliases 来源完成脱敏后直接加载建题与导出 DOCX/PDF，原文来源直接使用提取结果；历史整理记录仍兼容只读。豆包高经济价值（含返修）与 ALE专家出题（含 B 组）步骤 4 隔离整理建议，作者按可见原卷和明确交办立意，详见[作者输入边界](server/authoring/README.md#来源与设计输入)。豆包法律作者按业务声明 `answer_requirements`，本机作答配置仅保留在队列快照。新加载、选版及恢复须通过[完整材料合并DOCX的快速估算门槛](server/material-library/README.md#拼接docx页数加载门槛)；估算10页及以下不得加载到任何项目期次。既有题目保持冻结来源。

## 前端批量操作与持久任务

工作台以查看状态和产物为主，材料库提供表格勾选、全筛选预览与批量提取/脱敏/整理，项目题目表提供勾选及全期批量出题。确认后统一提交 `/api/dispatch-batches`，关闭网页后 Worker 继续调度。入口、来源冻结和恢复说明见 [材料库](server/material-library/README.md) 与 [批次调度](server/batch-dispatch/README.md)。本轮工程验收见 [修改地图](执行观察/frontend-batch-unification-20261203/修改地图与验收清单.md)。

本地步骤 4 的 `solution_anchors` 缺省关闭，`豆包高经济价值`（含返修）、`ALE专家出题` 默认启用。期次出题设置可选跟随主项目、启用或关闭。只影响新派发的本地作者。题面写定后由同一作者把可核实的解题结果分组存入本次私有记事本，冻结后据同一版提炼考点、制作标答和判据。`focus ID ...` 回读指定整卡和去向，空选时按 `next` 选组。ALE 专家法律作者先从成品取证试判，再从原始材料反查未入卡事项。交办或依据变动时另开版本，清空去向后重核。[设置与回读](server/authoring/README.md#步骤-4--单作者解题锚点)

ALE 专家出题的本地草稿外壳诊断可通过 `bun run ai-distill workflow authoring check-ale-draft --workspace <作者沙盒根目录> --json` 执行，供作者在同次出题中修复缺字段或评分分值错位。法律题按[出题 Skill](projects/ALE专家出题/skills/legal/SKILL.md)形成内部候选，正式提交前另做[独立审查](toolSkills/ale-legal-pre-submit-audit/SKILL.md)并核对专家实作依据。
