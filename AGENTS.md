<!-- 文件职责：约束 AI 与维护者在本仓库中的理解、修改、验证和授权边界。 -->
# ai-distill 项目协作规则

适用于本仓库。用户当前明确要求优先；子目录规则只约束对应模块。本文件指导工程协作，不是出题规则，也不授权部署、迁移或模型调用。

## 工作原则

- **每次开始本项目的修改任务，先读取本文件和涉及模块的说明。** `docs/architecture.md` 仅可作为只读架构背景；其中的描述必须回到当前源码、API 和配置核实，不能覆盖当前实现，也不因此扫描 `docs/`。`docs/` 的计划、证据及其他历史文档不作为当前操作指令，除非用户明确要求审阅它们。若任务明确限定文档范围，按该范围处理。
- 从真实目标、当前实现和必要约束出发，先查根因，走最短有效路径，不为假想需求设计框架。
- **最高效率与满槽并发铁律（零容忍浪费时间）**：凡没有硬性前后数据依赖的工作，**必须以最短墙钟时间（Wall-Clock Time）单波全量并发执行**；任何人为串行、分波挤牙膏或闲置空槽的做法均属严重违规，绝对禁止：
  1. **多槽事务运行组必须单波齐发全部槽位，严禁拆波试探**：例如 **ALE `5+1`（`formal_5plus1`，持久化 `step_key` 仍沿用历史键名 `ale_calibrate_8plus1`）必须一次原子入队并全并发启动全部 `6` 个槽位（5 路标定 + 1 路对照同波齐发，`max_parallel_subruns = 6`）**，**严禁**拆成“先跑 3 个再跑 2 个”（如先跑 `sample_3` 再补跑、或把 `max_parallel_subruns` 压小成 `2`/`3` 分批等待、或等标定跑完再串行发对照）；同理 `formal_5` 一次齐发 `5` 槽、`sample_3plus1` 一次齐发 `4` 槽、`sample_3` 一次齐发 `3` 槽（旧版 v1 本机多路标定已退役下线）、**初牛 `formal_3models` 一次齐发 `3` 槽**。成本止损由内置早停机制（`early_stop_failed` 自动杀在途并撤排队）保障，绝不靠人为分波把 1 轮耗时拖成 2 轮。
  2. **多题/多包任务必须吃满实时队列空槽并流水线衔接（零记忆 Agent 默认走 `<30s` `dispatch pipeline` 标准三步 SOP）**：派发前读取 `/api/system/execution-queue` 实时 `capacity`，命令行推进整期或新建题流水线优先一条命令启动持久化 DAG：`bun run ai-distill dispatch pipeline --project <UUID> --all --json`（自动裁剪已归档与已过门禁项、锁死单波满槽 `max_parallel_subruns`、串联 0 槽硬筛 → 多槽标定 → 第 8 步归档）→ `bun run ai-distill dispatch wait --batch <BATCH_UUID> --timeout 6h --json`（或 `dispatch show --batch <BATCH_UUID> --summary --json`）→ 买方整批封包 `bun projects/<初牛|ALE>/scripts/batch-package.ts --project <UUID> --batch-id <BATCH_ID> --out <OUT_DIR>`（注意区分持久化 Worker DAG 命令 `dispatch` 与仅维护本地静态切片文件的 `batch create/show/skip`）。严禁派 1 题等 1 题或等整批全部出完题才开始下一阶段。
  3. **只改问题层与零模型成本捷径优先（三路恢复分流）**：① 题面未变、仅修补判分脚本（`grade.py` / `checks.py`）或容差时，**必须走 `regrade_only: true` 秒级离线重评**（`dispatch pipeline --project <UUID> --ids <UUID,...> --regrade-only --json`，自动跳过 `verify_gate` 保护已存轨迹，0 模型调用）；② 环境/超时偶发失败或抽测转正式标定且题包未改时，用 `--reset-failed` 仅重跑失败项；③ 题面或立意缺陷才回退步骤 4 重出题。独立文件读取、状态/日志查询与子 Agent 任务必须并行调用，禁止串行往返浪费时间。
- 判断请求只交付判断；包含实施的请求在授权内直接完成。普通实现细节自主决定，只在关键输入缺失、重大数据风险或越权时询问。
- 修改前检查 `git status` 与相关差异，保留已有修改。不重构、清理或回退无关代码。
- 读取项目协作规则后，再读根 README、目标模块 README、适用的子目录规则，以及任务直接相关的源码和契约；不无差别通读。`docs/` 不属于当前实现说明的默认检索范围；架构背景仅按用户要求只读参考。
- 文档与实现冲突时核对日期、版本和适用范围；历史验收只证明当时注明的范围。不能仅因旧文档写“未接入”就删除当前实现。
- 检索文件用 `rg --files`，字面检索用 `rg`。

## 项目导航

| 路径 | 职责 |
| --- | --- |
| `web/` | Vue 工作台；先读 `web/README.md` 与 `web/STYLE_GUIDE.md` |
| `server/app.ts`、`server/index.ts` | Hono 路由装配与本地 HTTP 入口 |
| `server/worker.ts`、`server/worker-pool.ts` | 持久化任务消费、并发和停止处理 |
| `server/materials/` | 文本提取、PDF provider、缓存与独立脱敏 |
| `server/authoring/`、`server/scoring/` | 隔离的出题／质检与独立评分 |
| `server/llm-api/` | 独立大模型 API 的供应商配置、消息/JSON 调用、凭证和用量 |
| `server/answer-models/` | 供应商客户端、模型集合与答案队列 |
| `server/decisions/` | 达标判断及评分完成后的结果记录 |
| `server/skill-generation/` | 项目 skill 候选生成与采用 |
| `server/publishing/`、`server/reporting/` | 成果发布、导出、产量与 API 费用 |
| `server/project-cage/` | 多项目入笼契约（三大插座）、跨项目零业务规则纯工具唯一主源（`python/` + `cage-tools-sync.ts`）、标准交付包回执 `delivery-package.json` 与统一下载校验 |
| `server/custom-steps/`、`server/run-group/` | 项目隔离定制步骤底座与跨项目事务式多槽位运行组（`5+1` 6 槽、`3+1` 4 槽、初牛 `3models` 3 槽单波全并发、早停撤单与秒级重评） |
| `server/batch-dispatch/`、`server/execution-queue/` | 本机 SQLite 独立执行队列、批次清单（`redact`/`prepare`/`author`/`custom_step`/`deliver`）与容量调度 |
| `server/codex/`、`server/monitoring/` | Codex 配置／执行隔离与 worker 监控 |
| `cli/` | 本机 HTTP API 命令行客户端（`bun run ai-distill`），含零记忆流水线 `dispatch pipeline` / `dispatch wait`、多垂类 `skill_path`、本地目录直通建题与统一交付包下载 |
| `shared/` | 前后端契约、稳定步骤注册表 |
| `migrations/`、`config/`、`scripts/` | 数据库演进、提取配置与人工运行工具 |
| `projects/` | 各主项目笼目录（规则资料、`skill/` 或多垂类 `skills/*`、`custom-steps/`、`scripts/`）；不是运行队列 |

## 实现与兼容

- 沿用 Vue 3、TypeScript、UnoCSS、Vuetify、Bun、Hono、pg；不为套用偏好迁移技术栈。
- Vue 使用 `<script setup>`；布局优先现有 Row／Column，样式优先语义 token 与 UnoCSS 原子类。沿用已配置自动导入；不要手改生成的 `auto-imports.d.ts`、`components.d.ts`。
- 优先复用已有业务语义一致的组件、函数、状态及流程；不因代码相似强行合并。
- async 明确处理错误，不新增空 catch；接口、任务错误不泄露凭证、原文或完整私有事件。
- 改动公共契约同时检查前端调用、路由、队列快照、数据库字段和历史兼容。

## 工作流与数据不变量

- **出题 Codex 的能力以用户在桌面端手动出题为对齐基线。** 后端普通出题应加载同一来源的用户配置、适用项目规则、指定 skill 和可用工具，保留文件读写、shell／计算、网络检索及已配置 MCP 的实际可用能力；新增输入校验、交付格式或诊断不得通过关闭工具、缩小工作目录权限、替换配置或改写出题方法来实现。每次尝试新建会话；业务材料只主动提供本次题目冻结来源附件与指定 skill，不注入历史题目、答案、评分或个人记忆；用户显式生成的同版手动返修建议文本可在下一次出题冻结后提供，原历史正文不随建议注入，不形成自动返修链。是否真正对齐须核对实际调用参数、配置来源、工具初始化与执行事件，不能从参数或工具清单推断成功。出题和独立评分各自的输入边界分别维护，不能把被测模型的 `text/text/tools=[]` 当成作者 Codex 的工具限制。
- `shared/step-registry.ts` 是步骤身份依据。`ordinal` 是持久化 ID，`position` 是可见顺序；不能按页面顺序重编号历史记录。内部 ordinal 2、3 保留但不作为单独可见步骤。
- 项目主身份由 `project_groups` 表示，一主项目可以有多个相互隔离的期次。全局材料库包/版本不属于某个项目；期次只通过显式加载关系使用包。`library_v1` 新期默认脱敏来源，也可在期次设置选择已成功提取的原文；来源模式只影响新题，题目快照冻结来源。旧 `question_folders`、旧项目内材料包及既有题目继续走各自兼容路径。区分 `source_manifest`、当前附件和历史结果；不把文件夹数量当作已入库题量。
- 项目级材料包与题目的数量约束由该项目 AI 规则定义，不从系统兼容能力推导。Work法律全场景固定一个材料包对应一道题；出题前读取 [`projects/Work法律全场景/AGENTS.md`](projects/Work法律全场景/AGENTS.md) 和 [`projects/Work法律全场景/skill/SKILL.md`](projects/Work法律全场景/skill/SKILL.md)。此限制不推广到其他项目或全局材料库能力。
- 新库材料的主项目永久使用记录独立于题目生命周期；同一原件集合在一个主项目内普通加载不能跨期重复使用。显式跨期复用须绑定原期成功题目和不同的新出题方向，保留原期永久占用，不转移或释放；新题按目标期次冻结材料与方向。提交后可按事件将原期材料退回使用中以返修，不能释放主项目的历史占用；项目删除/题目删除不应抹去提交与返修历史。
- 每机独立执行队列由 `EXECUTION_QUEUE_MODE=local` 启用，SQLite只在所属执行节点领取；PG保留业务记录/归属/历史。旧队列仅按明确ID认领，不扫描全库搬入本机、不跨机失租回收；启用与切换见 `server/execution-queue/README.md`。API/worker入口默认local；仅显式legacy用于升级兼容。源码支持不等于各台电脑已经启用。
- local模式的排队与容量只以本机SQLite为准；共享waiting/queued保留未执行意图兼容，不是他机实时队列或永久占用。用户本机明确新派发可在同一事务替代同范围他机初代未开始、无结果意图；不转移旧ID，不自动替代运行/未知或续作，失败整体回滚。条件与例外见 `server/execution-queue/README.md`。
- `steps` 保存当前状态，`step_attempts` 保存尝试历史。`waiting` 不能直接解释为已排队；须结合当前版本的活动尝试和前置状态。前端状态展示以服务端数据为依据。
- 出题返回按用户指定直接接收保存：不执行内容准入、Markdown一致性或保存前的材料/Skill指纹复核；只转换下游兼容字段并按本次最新未取消任务身份写回。作答、评分及交付的独立绑定规则不随此改变。
- 任务创建时固定附件输入、步骤提示词、模型配置及本次本地项目文件指纹；上游改变使旧结果失效。新任务直接读取当前项目资料与 skill，不创建或要求编号规则版本；发布前复核当前题面、答案、有效评分和达标依据的版本绑定，不允许晚到结果覆盖新输入。通用交付/归档不把历史 Skill 指纹、本地题面/答案/评分重复文件或辅助 Office 导出作为额外准入条件；项目独有的材料要求、交付规则和交付物由各项目 `scripts/archive.ts`（可选准备）与 `scripts/delivery.ts`（交付）维护，没有项目要求时当前有效评分达标即放行。
- **多项目入笼与参数化扩展边界（能力与灵活优先）**：各项目专属逻辑统一收拢在 `projects/<主项目>/` 笼内（详见 [`server/project-cage/README.md`](server/project-cage/README.md) 与 [`projects/README.md`](projects/README.md)），底座只做基础安全与契约约束，不限制笼内脚本、容器或评测形态：① **Skill 参数化**：同时支持单目录 `skill/`、纯多垂类 `skills/<垂类名>/`（无根 `skill/`）及两者混合，派发出题可通过 `skill_path` 传相对路径、绝对路径、Skill `name` 或目录短名；② **出题材料双源参数化**：同时支持数据库材料包加载（`library_v1`）与直接指定本地路径免云端提取建题（`POST /api/projects/:id/direct-raw-questions` JSON `source_dir` / `file_paths`、CLI `project materials direct-question`、批次清单 `author.input.source_dir`，强制拦截符号链接并对子目录同名文件按 `subdir__filename` 自动消歧）；③ **1 Agent = 1 槽位与事务运行组**：多路标定或异构模型作答统一拆分为单槽子任务（如 `5+1` 占 6 槽、`3+1` 占 4 槽），经 `server/run-group/` 实现全组屏障、早停撤单与 `regrade_only` 离线重评；④ **统一交付出口**：各项目 `scripts/delivery.ts` 生成 `delivery-package.json` 后，前端与 CLI 统一经 `GET /api/workflows/:id/delivery-package`（及 `/meta`）校验 SHA-256 下载，无需在前端或路由新增项目硬编码分支。
- 系统不修改题目来源文件；管理副本和产物默认位于 `.storage/`。删除项目会逻辑隐藏项目并清除该项目下工作流、附件、执行结果、尝试和导出记录；保留项目级配置、全局配置及本地来源／skill文件。工作流重置／材料移除按各自接口契约处理，不能混同。
- 出题和独立审查读取步骤设置及本地当前项目资料／skill；新共享材料库题目按同一题目快照向作答、评分和交付提供脱敏或提取原文附件，评分提示反映题目冻结来源。修改期次设置只影响新建题目；旧题及旧目录流程不切换来源。评分 Agent 读取同版题面、rubric、匿名答案和评分步骤提示词，不读取作答思路或项目 skill；默认不提供标准答案。显式 model_report_v1 题目按冻结的 calibration 政策可提供标答作为校准参考，不能作为唯一答案键；评分仍校验版本绑定；普通评分不以思路或标答缺失阻断，显式 calibration 评分要求非空标答，项目交付所需完整性由项目交付入口维护；模型作答不读取项目 skill、rubric 或标答。
- 作答只接收题面与允许的题目快照附件；独立评分向评分 Agent 提供同版本题面、rubric、对应来源模式的附件、匿名完整答案及评分步骤提示词，不提供作答思路；标准答案默认不提供，仅显式新契约的冻结 calibration 政策可提供校准参考。评分不暴露目标分数和作答模型身份。出题、质检、评分保持各自目录和会话隔离。
- API评分只内联实际正文与计分数据，不提供无法执行的本地脚本。通用API的JSON与SSE共用工具/函数调用及拒绝字段检查。模型身份区分请求配置与明确返回值；Agent旧model字段保留兼容，不作为实际模型证据，未知返回值为null。同完整依据、有效当前投影及本次计算结果的达标判断复用原记录，不重置下游。
- 全局材料库新上传按原子提取入库处理：先登记独立任务与暂存文件，不先创建正式材料包/版本；整包提取通过后在同一事务发布包、版本、原件与正文。失败只保留任务错误，不新增正式材料数据。054迁移及API/worker协调加载前不能声称已生效；不因此清理历史数据或恢复其他步骤自动推进。
- PDF 使用当前配置的提取 provider；DOCX 使用 MinerU API 结构化提取；TXT／MD 使用已有本地解析路径。提取成功不等于全文准确或脱敏完成，识别 issues 必须保留。
- 期次材料处理由PostgreSQL步骤4配置字段`material_processing_mode`控制：当前可保存`original`不脱敏与`aliases`整包化名（默认）；`mask`只保留历史读取，不允许新保存或派发。页面、CLI与任务派发共用此状态；Skill和提示词不替代状态。化名方法与执行后端分离，未来API Agent可复用执行接口；当前实际后端以实现为准。新题冻结模式和来源，旧题不随设置改变；全局材料处理有项目上下文时必须带`project_id`，由程序解析模式。
- 材料库默认`aliases/codex_plan`走Agent整包化名与结构分册；显式redact请求api_settings可经统一API模块执行同一计划、编译校验与发布流程，默认不变。字段映射引擎和模板解析已删除，旧冻结模型任务也不再执行；历史mask结果仅按原身份只读保留。每次新任务读取共用SQLite配置数据库并冻结提示词/模型；固定虚构姓名表仅存私有任务目录，法院名称按默认模板保留。Agent提供语义决定，程序编译精确坐标并验证；不逐页派发模型任务。单次Agent脱敏使用任务冻结执行预算及领取后的deadline，截止停止并保留进度，不自动重试；先分析原因再显式续作。
- 不为制造达标调整评分规则。修改题面、rubric 或附件后，重新执行受影响的作答和评分步骤；不继承旧答案或旧评分作为新题结果。
- 普通步骤由用户单步／批量派发；不要恢复已撤除的通用自动推进或返修链。 用户显式启动的[批次清单](server/batch-dispatch/README.md)只推进清单内的分项及依赖，范围、业务回执与进度保存在所属执行节点。
- Codex 执行本地工作流时默认直接调用现有本机 HTTP API；只有用户明确要求命令行时才使用 CLI。CLI 是可选 API 客户端，不能绕过 API 直连数据库。CLI 命令以 `bun run ai-distill --help`、`cli/commands.ts` 和 `cli/README.md` 为准；远程材料/作答命令单独遵守隧道与服务端前置条件。

## 运行与授权边界

- 未经用户明确要求，不运行测试、lint、dev server；不执行依赖安装／添加，不改 `package.json`，不创建测试文件。不得换用等价命令绕过这些限制。
- 文档中的启动、验收和迁移命令是操作参考，不是本轮执行授权。类型检查、差异检查与真实模型／数据库／浏览器验证分别报告。
- 未获对应授权，不迁移或写入远程数据库、不重启服务、不运行真实模型调用或会改变业务数据的验收脚本。先确认目标环境与确切影响，已有明确授权不重复询问。
- 迁移按完整文件名登记；`server/migrate.ts` 会顺序应用全部未登记文件。不能为补一个字段盲跑全量迁移；尤其核对 `024_remove_automation_control.sql` 的删除范围。
- API／前端默认用于本地工作台。对外开放、登录权限和多 worker 部署不是现有本地边界的自然延伸，需明确设计和授权。
- 不读取、打印或提交 `.env` 中的密钥、数据库连接串和 Codex 凭证。前端及任务快照不能携带供应商密钥。

## 日志系统与问题定位

- 共用日志入口为 `server/logging.ts`，API、worker、数据库、外部调用和业务步骤复用。日志位于 `<STORAGE_DIR>/logs/<UTC日期>/`，未设置 `STORAGE_DIR` 时使用仓库下 `.storage/logs/`；默认单文件 10 MiB、保留 7 天、总量 200 MiB。当前入口、字段和限制见 [`server/README.md`](server/README.md)；历史验收文档不代表当前覆盖或运行状态。
- 排查先确定项目／题目及本次 `attempt_id`，结合数据库 `steps`、`step_attempts` 的当前状态、结果和错误，再查同一任务的日志时间线。优先使用下列只读命令（在仓库根目录执行，替换示例 ID）：

```sh
bun scripts/diagnostics/read-logs.ts --attempt-id <attempt_id>
bun scripts/diagnostics/read-logs.ts --workflow-id <workflow_id> --from '2026-10-09T17:00:00+08:00' --to '2026-10-09T18:00:00+08:00'
bun scripts/diagnostics/read-logs.ts --call-id <call_id>
bun scripts/diagnostics/read-logs.ts --service worker --level error --from '2026-10-09T17:00:00+08:00'
```

- 查询入口为 `scripts/diagnostics/read-logs.ts`，还支持 `--project-id`、`--request-id`、`--operation-id`、`--skill-attempt-id`、`--library-job-id`、`--library-package-id`、`--component`、`--operation`；多个过滤条件同时满足才返回。日期示例不是默认范围，按实际故障时间填写并明确时区。API 响应头 `X-Request-ID` 可用于关联请求日志，`call_id` 用于关联外部模型／Agent 调用。
- 先看完整时间线，再筛错误：区分入队／领取、输入校验、模型调用开始／返回、输出校验、文件写入和数据库提交。审查拒绝、评分争议、达标未通过应结合对应结果报告判断，不能一律当作模型请求失败。脱敏校验查看 `reason_code`、`material_id`、`page`、`expected_count`／`actual_count` 等字段；JSON 解析失败为 `invalid_json`。字段只在对应事件和已加载相关实现的进程中存在，不补造历史日志。
- 查询脚本限制最多 50 个文件、20 MiB 扫描量和 500 条匹配记录。检查末尾汇总的 `truncated`、`malformed_lines`、`incomplete_tail_lines`；没有匹配不等于没有发生。必要时按实际存储目录、日期和运行实例核查原始 JSONL 文件，输出仍须遵守敏感信息边界。`GET /api/monitor` 的 `logging` 提供日志写入健康、最近写入成功时间及丢弃计数，API 与 worker 是不同实例，须结合目标进程日志判断。
- 普通日志不记录材料正文、提示词、题面、答案、SQL 参数、凭证或原始供应商错误。Codex 的私有 `events.jsonl` 与业务报告不是普通日志，确需读取时按现有受限产物边界处理，不整份复制到日志或回复。
- 任务显示 `running`、心跳正常或只有 `call.started`，只能证明本地状态／等待，不能证明供应商仍在生成；非流式 API 没有页级生成进度。源码已接日志不等于运行进程已加载，也不等于 1–8 步全部故障已验收。查询日志本身不授权重启服务、重跑任务、真实模型调用或数据库写入。

## 注释、文档与交付

- 后端与工具自有 `.ts`／`.js` 文件在文件头说明职责、主要公开入口及调用方/使用场景；测试文件说明被测对象和验证边界。Vue 前端不要求逐文件头注释，按目录 README 说明页面/组件职责、props/events 或主要交互。Shell、Python等工具的入口说明采用语言原生注释，注明用途、运行入口及副作用。
- 每个可维护模块目录维护 `README.md`：目录职责、子目录关系、关键文件及真实用途、入口/调用方、输入输出或数据流、生成物、运行影响及维护边界。内容按需要分表，不重复完整复制 CLI 命令或 HTTP API 列表；每类契约指定唯一权威来源并链接引用。根目录用途写入根 `README.md`。
- 文档写作规范：先写适用范围与读者，再写当前职责/入口、关键数据流、输入输出、状态与失败恢复、验证边界及维护限制；用可验证的现状陈述，区分“源码支持、环境已配置、测试通过、真实业务验收”。命令给出真实参数和结果恢复方法；历史记录标注时间与范围，不改写成当前能力。避免空泛口号、重复命令表、陈旧示例和无来源结论；代码/契约改变时同步更新唯一权威说明及指向它的导航。
- 严格格式文件（如 JSON、锁文件）和二进制文件不插入伪注释；所属模块 README 按文件名说明用途、来源/生成方式和编辑边界。忽略列表或只读生成声明文件只登记维护规则，不机械加注释。
- 不为满足注释或 README 覆盖要求而修改用户原件、题目附件、规则材料、skill 输入、证据正文或冻结快照。题目目录会把新增文件识别为附件，`materials/` 和 `skill/` 会按完整文件集合计算规则指纹，冻结快照还要求逐文件校验；这些受保护子树由最近的非输入父目录 README 逐路径登记，不能在其内部放说明文件。
- 生成文件、依赖、缓存、构建产物和运行时数据不强行加注释或 README；在其上级目录说明生成者和用途（若它们属于本仓库文档范围）。
- 调整模块职责或关键契约时，同步更新当前维护范围内的唯一权威说明及其导航；若架构边界变化，更新根规则和对应模块 README。`docs/architecture.md` 仅作只读参照，本规则不授权修改 `docs/`。
- 中文简明交付，先说结果，再说明实际检查和具体未确认项。源码、静态检查、单元测试、真实 API、浏览器与完整业务验收分别表述，不夸大完成程度。
