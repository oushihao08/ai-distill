<!-- 文件职责：约束 AI 与维护者在本仓库中的工程原则、Skill/CLI 协同入口、数据不变量、文档同步闭环与授权边界。 -->
# ai-distill 项目协作规则

适用于本仓库工程修改与任务协同。优先级：`用户当前明确要求 > 目标主项目/子模块规则 > 本文件 > 工具默认判断`。本文件不是出题内容规范，也不构成部署、数据库迁移或计费模型调用授权。

## 1. 核心项目原则（硬性门禁）

1. **极致效率与实时槽位必吃满（零容忍空槽与人为串行）**：
   - **每次派发必吃满可用槽位**：派发前读取实时队列容量（`GET /api/system/execution-queue` 或 `bun run ai-distill queue show --json`）。**只要待执行合法任务数 `≥` 当前可用空槽数，单波派发必须 100% 用完可用 `agent` / `api` / `web` 槽位**；仅当剩余合法任务少于空槽时一次派完剩余项。严禁留空槽观望、派 1 题等 1 题或等整批跑完再衔接下一阶段。
   - **多槽运行组单波齐发**：`1 Agent = 1 槽位`，多槽运行组必须单波原子齐发全部槽位（ALE 默认 `formal_5`=`5`槽、抽测 `sample_3`=`3`槽；ALE专家出题 `formal_platform_3slots`=`3`槽；初牛 `formal_3models`=`3`槽），严禁压小 `max_parallel_subruns` 分波试探；止损由内置 `early_stop_failed` 自动杀在途并撤排队保障。
   - **最短恢复与并行只读**：题面/输入未变仅修判分器（`grade.py`/`checks.py`）**必须**走 `--regrade-only`（0 模型秒级重评）；偶发失败或抽测升正式走 `--reset-failed`；仅题面/参考解缺陷才回退步骤 4。无依赖的文件读取、状态/日志查询与子 Agent 必须同轮并行。
2. **代码 + CLI + Skill + Markdown 四同步闭环（改完代码必跟上 CLI 与文档）**：
   - 每次新增或修改后端能力、HTTP 路由、定制步骤、交付契约或运行脚本，**必须在同一轮同步完成四项，缺一视为未完成**：
     1. **CLI 跟上功能**：同步补齐或更新 [`cli/commands.ts`](cli/commands.ts)（`HELP`、`COMMAND_FLAGS`、路由映射）及 [`cli/commands.test.ts`](cli/commands.test.ts)，严禁服务端有操作接口而 CLI 缺失或参数失配；
     2. **Skill 跟上流程**：涉及派发、恢复、导出或路由变化时，同步更新 [`skill/SKILL.md`](skill/SKILL.md)、[`skill/MAP.md`](skill/MAP.md) 及关联 [`toolSkills/*`](toolSkills/README.md)；
     3. **Markdown 跟上实现**：同步更新根 [`README.md`](README.md)、模块 `README.md` 与 `projects/<主项目>/` 说明，写清入口、参数、数据流与恢复边界，清理陈旧描述（严格区分“源码支持 / 单测通过 / 真实业务验收”）；
     4. **文件头职责注释**：自有 `.ts`/`.js`/`.py`/`.sh` 头部标明职责、入口与副作用；测试文件标明被测对象与边界（Vue 由目录 `README.md` 索引，JSON/锁文件不加伪注释）。
   - **受保护哈希子树禁放说明文件**：`projects/<主项目>/materials/`、`skill/`、`skills/<垂类>/` 及题目附件目录按完整文件集算 SHA-256 指纹，**严禁**在其中新建 `README.md`、草稿或软链接；说明统一写在最近的非输入父目录 `README.md`。
3. **第一性原理与代码职责边界**：
   - 改动前查 `git status`（保留无关修改），按需读本文件、根/目标模块 `README.md` 与关联源码；`docs/` 仅在用户点名时只读参考。判断请求只给判断，实施请求在授权内一步闭环。
   - **代码只校验物理事实与确定性外壳**（语法解析、Schema 类型、路径防越界、软链拦截、大小、SHA-256、退出码、精确公式对账），**严禁用正则、计数、词频或比例阈值代码评判题面/答案/Rubric 内容质量**。

## 2. 三层 Skill 体系与 CLI 协同入口

| 类别 | 实体目录（`.agents/skills/` 软链暴露） | 读者与职责边界 |
| --- | --- | --- |
| **1. 工作流主操作 Skill** | [`skill/`](skill/README.md)（`ai-distill-workflow`） | **操作工作流/调度/材料/交付的 Agent 开工必读 [`skill/SKILL.md`](skill/SKILL.md)**；查路由与 CLI 全表读 [`skill/MAP.md`](skill/MAP.md)，状态分层读 [`skill/ARCHITECTURE.md`](skill/ARCHITECTURE.md)，SSH 隧道读 [`skill/REMOTE.md`](skill/REMOTE.md)。标准 `<30s` 流水线、三路恢复与主项目交付矩阵均以 `skill/` 为唯一权威源，本文件不重复抄录 |
| **2. 专项工程工具 Skill** | [`toolSkills/*`](toolSkills/README.md) | 按需读取：`materials-full-capacity-dispatch`（材料入库/脱敏/整理/出题实时满槽补位）、`material-bundle-composer`（多包统筹立意与组合建题，全仓总规则见 [`server/material-library/BUNDLES.md`](server/material-library/BUNDLES.md)，五维分级与体量参考见 [`server/material-library/GRADING.md`](server/material-library/GRADING.md)）、`feishu-operations`（飞书多维表格与领题分配）、`doubao-answer-review`（豆包网页复测收件与盲评）、`ai-trace-review`（残留核查）、`question-design-simulator`（出题推演）、`phase8-materials-full-capacity`（八期专班）。维护时改实体目录并保持软链同步 |
| **3. 项目出题内容 Skill** | `projects/<主项目>/skill/` 或 `skills/<垂类>/` | **仅供步骤 4 出题作者 Agent 读取**（支持 `skill_path` 传路径、Skill `name` 或垂类短名如 `legal`、`life_science`）；严禁注入项目定制步骤被测 Agent，严禁混入工程说明文件 |

### CLI 架构与命令域（`bun run ai-distill`，详见 [`cli/README.md`](cli/README.md) 与 [`skill/MAP.md`](skill/MAP.md)）

- **契约准则**：CLI 是本机 `http://127.0.0.1:3700` HTTP API 的安全客户端（白名单与路由见 [`cli/commands.ts`](cli/commands.ts)），全命令支持 `--json` 与分段 `--help`（如 `bun run ai-distill dispatch --help`）。**严禁绕过 HTTP API 直连 PG/SQLite**；写请求超时/断连绝不换键重发（先按原 ID/`request-key` 对账）；`--out`/`--out-dir` 均为 `0600`/`0700` 独占新建防覆盖。退出码：`0` 受理/终态（不等于业务达标或飞书已验证）、`1` 错误、`2` 部分失败/队列满、`3` 等待超时（后台继续运行）、`130` 中断。
- **HTTP 与 CLI 分工**：细粒度只读查询或服务内调用直接走 HTTP API；启动持久 DAG、材料一键建题、交付前材料导出、飞书批量同步或用户要求命令行时用 CLI：
  - **持久 DAG 流水线**：`dispatch pipeline --project <UUID> (--all | --ids ... | --packages ... | --bundles ... | --source-dirs ...)` → `dispatch wait|show`（`dispatch` 驱动 Worker SQLite DAG；`batch create|show|skip` 仅维护本地静态切片文件，不派发任务）。
  - **材料库与期次建题**：`library files prepare` → `library import` → `library job start`（`library prepare start|resume` [暂时废弃]）→ `library bundle templates|inspect|create` → `project materials onboard | load-bundle | bundle-question | direct-question`（统一纯净化在提取完/脱敏完自动走，亦可用 `library purify --in|--package|--redaction|--project|--source-batch|--all` 零重启主动逐件调用）。
  - **单步、定制步骤与轻量查询**：`workflow ids`、`question list|show`、`workflow status`、`step dispatch`、`custom-step list|run|wait|cancel`、`attempt show|wait`。
  - **交付前/交付期导出与发布**：具备可用材料即可在交付前导出零大片留白文档 `workflow material-docx generate`、`workflow material-pdf generate [--mode image|hybrid]`；归档后下载 `workflow delivery-package meta|download`；飞书同步 `feishu [draft-]sync[-batch]` 与对账 `workflow delivery show`。
  - **队列与显式恢复**：`queue show|diagnose|cancel|adopt|abandon-job|reconcile-failed`、`workflow authoring restore|select|recover-draft`、`library name-revision source|review|preview|apply`。

## 3. 仓库导航

| 路径 | 职责（修改前先读对应目录 `README.md`） |
| --- | --- |
| `web/` | Vue 3 + UnoCSS + Vuetify 工作台（必读 [`web/README.md`](web/README.md)、[`web/STYLE_GUIDE.md`](web/STYLE_GUIDE.md)） |
| `server/app.ts`、`server/index.ts`、`server/worker*.ts` | Hono 路由总装配、HTTP 入口、持久化任务公平消费与停机（[`server/README.md`](server/README.md)） |
| `server/execution-queue/`、`server/batch-dispatch/` | 本机 SQLite 独立队列（`agent`/`api`/`web`/`internal` 容量与认领）与持久 DAG 批次调度 |
| `server/material-library/`、`server/materials/` | 全局材料库原子入库/化名/整理/组合包/名称修订；提取解析及**交付前/交付期共用零空白 DOCX/PDF（`image`/`hybrid`）导出** |
| `server/project-cage/`、`server/custom-steps/`、`server/run-group/` | 多项目入笼插座、Python 纯工具母版同步、共用多模态前置锁/`staged` 门禁/归档底座、事务多槽运行组（单波齐发、早停撤单、`regrade_only`）与 `delivery-package.json` |
| `server/authoring/` | 隔离出题（桌面端对齐工具集、冻结输入快照、检查点与显式题包恢复） |
| `server/agent/`、`server/codex/`、`server/antigravity/`、`server/llm-api/`、`server/web-agent/` | 本地 Agent 沙盒驱动（Codex / AGY）、独立大模型 API 客户端及浏览器通道 |
| `server/publishing/`、`server/reporting/`、`server/document-generation/` | 第 8 步归档、项目 `delivery.ts` 调度、飞书同步、报表与紧凑流式 DOCX/XLSX 生成器 |
| `cli/`、`skill/`、`toolSkills/`、`shared/`、`migrations/`、`scripts/`、`projects/` | CLI 客户端、两类工程 Skill、前后端契约（`step-registry.ts`）、迁移、运行/诊断脚本与各业务项目笼 |

## 4. 核心数据与工作流不变量

1. **步骤身份与本机队列**：[`shared/step-registry.ts`](shared/step-registry.ts) `ordinal` 为持久化 ID（可见步骤为 `1`/`9`/`4`/`8`，`2`/`3` 保留内部/历史身份，禁按界面顺序重编号）；`steps` 为当前投影，`waiting` 须结合活动尝试与前置判断。默认 `EXECUTION_QUEUE_MODE=local`，实时排队与容量仅以本机 SQLite 为准，本机新派发仅可同事务替代他机未开始且无结果的初代意图。
2. **材料入库、快照冻结与永久占用**：新上传走原子提取入库；期次 `material_processing_mode` 支持 `aliases`（默认 Agent 整包化名，显式 `api_settings` 可走 API）与 `original`（`mask` 仅历史只读）。**材料整理（`prepare` / `require_prepared`）当前已暂时废弃，所有环境默认关闭，脱敏后直接加载建题与导出 DOCX/PDF。**新题冻结来源快照，改期次设置不影响旧题。`project_material_uses` 永久记录主项目占用（删题/删期不释放；Work法律全场景与 ALE专家出题固定一包一题，出题必读其 `AGENTS.md` 与 `skill/SKILL.md`；跨项目组合材料包总规则与各主项目 `allow_bundle` 矩阵见 [`server/material-library/BUNDLES.md`](server/material-library/BUNDLES.md)）。
3. **出题与项目定制步骤隔离**：步骤 4 出题对齐桌面端完整工具集，新建隔离会话，仅喂冻结附件与指定项目 Skill（结果直接保存，不设内容准入拦截）；项目级实跑标定（如 ALE `ale_calibrate_8plus1`、初牛 `chuniu_l4_rollout_3models`）统一收拢在隔离定制步骤（`custom_steps`），严禁向被测 Agent 泄露项目出题 Skill 或参考答案。
4. **入笼扩展与通用材料导出**：项目专属逻辑收拢在 `projects/<主项目>/`（支持多垂类 `skills/*`、本地 `source_dir` 原件免 OCR 直通、共用前置多模态材料锁/`staged` 门禁/归档与统一 `delivery-package` SHA-256 下载）。具备可用材料即可在交付前调 `exportCurrentMaterialDocx`/`Pdf` 导出零大片留白文档，不改步骤状态。
5. **版本绑定与存储边界**：改题面/Rubric/附件必重跑下游，禁继承旧结果或篡改标准凑达标；绝不改原始来源文件（副本在 `.storage/`，导出在 `assets/out/`）。

## 5. 技术栈、运行授权与日志定位

- **实现与安全**：沿用 Vue 3（`<script setup>`，Row/Column，语义 token + UnoCSS，禁手改 `auto-imports.d.ts`/`components.d.ts`）、TypeScript、Vuetify、Bun、Hono、pg；禁空 `catch`，错误禁泄密；改公共契约同步核对前端、CLI、队列快照与历史兼容。
- **授权边界**：未获本轮明确授权，不启停服务、不装依赖/改 `package.json`、不跑迁移（`server/migrate.ts` 会顺序跑完全部未登记 SQL）、不调计费模型或写现网业务库、不读/打 `.env` 密钥。静态检查、单测与真实运行验证分开报告。
- **只读日志定位**：日志位于 `<STORAGE_DIR>/logs/<UTC日期>/`（默认 `.storage/logs/`，不含正文/凭证；注意 `truncated` 标记，`running` 不等于远端仍在生成）：
  ```sh
  bun scripts/diagnostics/read-logs.ts --attempt-id <attempt_id>
  bun scripts/diagnostics/read-logs.ts --workflow-id <workflow_id> --from '2026-12-02T16:00:00+08:00' --to '2026-12-02T18:00:00+08:00'
  bun scripts/diagnostics/read-logs.ts --service worker --level error --from '2026-12-02T16:00:00+08:00'
  ```
