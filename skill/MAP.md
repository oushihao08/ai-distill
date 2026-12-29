# Workflow Skill 地图

已有附件单独处理 → [附件署名与修订流程](../projects/豆包高经济价值/附件署名与修订流程.md) → `feishu office-process` → 私有回执 `documents[].processing_session`。

豆包法律分件业务属性与授权署名 → [出题定稿](../server/authoring/README.md) → [local-pack --render-answers --use-bound-author](../cli/README.md#作者与交付副本)。

标答全文增删审阅 → [Office 交付计划 edits 与 tracked_copy](../cli/README.md#作者与交付副本)。

交付计划中的 `source_record`、`local-review --metadata-only [--office-receipt ...]`、`--expert-sheet` 与 `--review-file` → [离线附件复核](../cli/README.md#附件复核)。

离线作者与 Office → [feishu author-set / author-show / office-process / local-pack --office-dir](../cli/README.md#作者与交付副本) → 独立私有库与新快照。`--office-plan` 支持标答 `properties` 和内部文稿 `comments`。按 `retained` 核对保留件，按 `reused` 核对缓存命中。

可选离线附件对照 → [feishu local-review --manifest … --review-dir …](../cli/README.md#附件复核)，读取 local-pack 快照，查看报告 v2 中的 Office 声明属性和版本差异，不派发、不写业务库。

本地 `step dispatch author_question --authoring-mode standard|goal|fork` → `authoring_settings.authoring_mode` → Goal 单独绑定可选的主项目 `GOAL.md` → [Worker 会话及回执](../server/authoring/README.md#原生作者会话)。

本地步骤 4 的 `notes`、`watch` 读取路径见[作者工具契约](../server/authoring/README.md#本地作者工具)，macOS 解释器选择见 [Codex 执行环境](../server/codex/README.md)。

`workflow authoring usage --workspace <author目录> --json` → 本机 `output/events.jsonl` → [用量明细与对账](../server/authoring/README.md#本地作者工具)，无 HTTP 请求。

<a id="gemini-native"></a>

## Gemini 原生 Skill 出题

用户要求按历史单卷独立验证 ALE Skill 时，先走[独立网页复现](../projects/ALE专家出题/Agent精简操作与实验指南.md#ale-replay)，沿用原交办、原附件与实件盲测。下方步骤 4 派发会追加系统契约，适用于工作流建题。

ALE 法律题入库后如需网页文字盲测，按 [分角色导出](../cli/README.md#gemini-blind) 运行 `gemini blind answer`，冻结答卷后在同一窗口另起 Task 用 `gemini blind grade`。只上传各自回执的 `upload` 文件。

[命令与参数](../cli/README.md#gemini-native) · `gemini skill list|sync` → `step dispatch author_question --provider gemini-web` → `gemini task status|resume`。[项目目录与收件差异](../projects/README.md#gemini-native) · [回执及故障定位](../server/web-agent/README.md#gemini-native)。

通用 Agent 用 `agent config show|update`，新期出题用 `system prompts show|update` 的 `authoring_defaults`，初始值均为 `gpt-6.3-astra medium`。已有期次另查 `project settings show`。

本地步骤 4 的 `solution_anchors` 缺省关闭，`豆包高经济价值`、`豆包高经济价值-返修`、`ALE专家出题` 默认启用（豆包法律及返修统一走系统 Worker 出题）。期次出题设置可选跟随主项目、启用或关闭。只影响新派发的本地作者。`project settings apply` 沿用设置文件 `steps.author_question.solution_anchors`，通过 `PUT /api/projects/:id/steps/4/config` 保存完整设置。`project settings show` 回读默认、覆盖、本地生效值。`input/solution_anchors.py` 只在启用的作者沙盒中操作。`brief` 单读交办，`index` 选组，`focus ID ...` 读整卡及去向，空选按 `next` 提示处理。详见[操作与恢复](../server/authoring/README.md)。

步骤 4 的 `--skill-path` 经 `server/authoring/jobs.ts` 解析并绑定，`executor.ts` 用本次 `skill_path` 作为本地作者工作目录，`server/agent/cli-runtime.ts` 组装完整 Skill 文本，Codex / AGY 分别通过 `model_instructions_file` 和 `--agent` 注入。 豆包法律及返修的 `answer_capabilities` 由 `server/lifecycle/projects/doubao-projection.ts` 指定从作者输入中省略，`answer_requirements` 仍由原题包契约接收。

豆包高经济价值（含返修）与 ALE专家出题（含 B 组）步骤 4 的[整理建议隔离](../server/authoring/README.md#来源与设计输入)由项目策略控制。`workflow material-scope sync` 更新来源范围，作者只接收获准材料及显式设计输入。

ALE 专家法律新题：[操作方选材](../toolSkills/ale-legal-pre-submit-audit/SKILL.md#加载前选材) → [指定版本加载、建题与方向交接](../projects/ALE专家出题/Agent精简操作与实验指南.md#法律新题先选材再占用) → 单作者 → 隔离复核。`project material candidates` 为只读，`project materials load` 已登记永久占用。

路径均相对于仓库根目录。细粒度只读可直调本机 `http://127.0.0.1:3700` HTTP API；持久流水线、材料上车、交付前材料导出或用户指定命令行时使用 CLI（`bun run ai-distill [<前缀>] --help`）。严禁直连数据库。

## 1. 核心目录地图

```text
ai-distill/
├── AGENTS.md                      # 仓库工程协作原则、Skill/CLI分工、四同步门禁、数据不变量与授权边界
├── skill/                         # 工作流主操作 Skill（.agents/skills/ai-distill-workflow 软链接至此）
├── toolSkills/                    # 专项工程工具 Skill（满载补位、多包组合、飞书通用CLI、AI痕迹审查、豆包复测、出题模拟）
├── cli/                           # HTTP API 命令行客户端 + 共用底座(shared.ts) + 零记忆流水线(dispatch-pipeline.ts) + 离线作业台
├── shared/step-registry.ts        # 唯一稳定步骤身份来源（ordinal ↔ key）
├── server/app.ts                  # Hono HTTP 路由总装配
├── server/execution-queue/        # 本机 SQLite 队列（agent/api/web/internal）、实时空槽容量与故障对账
├── server/project-cage/           # 多项目入笼三大插座、纯工具母版(python/)、前置材料锁、staged生命周期、归档底座与统一交付回执
├── server/custom-steps/           # 项目级隔离定制步骤插座（custom_step_runs、0槽前后置关卡与单波全并发子运行）
├── server/run-group/              # 跨项目事务式多槽位运行组（formal_5=5槽、sample_3=3槽、3models=3槽单波齐发、早停撤单、秒级重评）
├── server/batch-dispatch/         # 本机持久化批次清单调度（redact/prepare/author/custom_step/deliver 满槽补位）
├── server/lifecycle/              # 主项目注册解析、工作流后置钩子与标准流程基线
├── server/material-library/       # 全局材料库：原子入库、提取、Agent/API化名、整理、组合包、名称修订与本地路径直通建题
├── server/materials/              # 解析提取及交付前/交付期共用零空白 DOCX/PDF（material-pdf-render.ts / material-export-service.ts）
├── server/authoring|publishing|reporting|document-generation/ # 出题、归档交付导出与紧凑流式文档生成
├── server/web-agent|web-executors/# 浏览器通道驱动与网页对话内校验执行器
└── projects/<项目>/               # 各主项目笼目录：规则资料、skill/或skills/*（仅作者读取）、custom-steps 与交付脚本
```

## 2. 稳定步骤与模块映射

| 稳定 key / 插座 | ordinal | 服务端核心模块 | 说明 |
| --- | --- | --- | --- |
| `receive_materials` | `1` (内含`2`) | `server/intake-jobs.ts`、`server/materials/jobs.ts` | 旧目录/旧材料包入库与 PDF 提取（`library_v1` 改走材料库导入） |
| `redact_materials` | `9` | `server/materials/redaction-jobs.ts` | 旧流程脱敏（`library_v1` 改走材料库 `redact` 任务） |
| `author_question` | `4` | `server/authoring/jobs.ts`、`executor.ts` | 隔离出题（支持 `skill_path` 选垂类、`codex`/`agy`/`web`/`offline`、自动同步 `cage-tools`、前置 0 槽 `inline_before_gate` 与多模态锁定输入挂载） |
| `custom-steps` | 锚定 `1/4/8/9` | `server/custom-steps/`、`server/run-group/`、`server/project-cage/staged-lifecycle.ts`、`projects/*/custom-steps/` | 隔离定制步骤插座（ALE `ale_verify_gate` + 持久化键 `ale_calibrate_8plus1` 默认 `formal_5`=5槽齐发、`sample_3`=3槽；ALE专家出题 `ale_expert_package_gate`［阻断归档］+ 可选 `ale_expert_platform_eval` 默认关闭 Stage1 红黄牌直跑盲测：日常 `pilot_platform_2slots`=1槽 `gpt-6.1-sol / medium`，正式双模 `formal_platform_3slots`=2槽直跑、`x<80`，不阻断归档；初牛 `chuniu_harbor_verify_gate` + `chuniu_l4_rollout_3models` 默认 `formal_3models`=3槽齐发），可设 `blocks_downstream_ordinal=8` |
| `publish_export` | `8` | 豆包法律及返修在 `server/lifecycle/projects/doubao.ts` 共用脚本与归档后同步，目标按期次隔离。 `server/publishing/tasks.ts`、`jobs.ts`、`project-delivery.ts`、`server/project-cage/{archive-helper,delivery-receipt}.ts` | 本地归档、调用项目 `scripts/{archive,delivery}.ts` 生成 `delivery-package.json` 供统一校验下载；Excel 另走 `server/reporting/export.ts` |

## 3. 服务端 HTTP API 导航

| 领域 | 主要 HTTP 路由 | 关键契约与分页/轻量参数 |
| --- | --- | --- |
| 系统、并发与队列 | `GET /api/health`、`/api/monitor-sources`、`/api/monitor[?source=]`、`GET/PUT /api/system/concurrency-settings`、`GET/PUT /api/system/step-prompts`、`GET/PUT /api/agent/config`、`POST /api/agent/test`、`GET /api/system/execution-queue[?include_history=true]`、`POST /execution-queue/adopt`、`/:id/cancel`、`/:id/abandon-library-job`、`/:id/abandon-library-import`、`/:id/reconcile-failed` | 队列默认仅返回活动与待核实项；派发前必查 `capacity` 吃满空槽；并发修改若返回 `restart_required=true` 需授权重启 |
| 主项目与期次管理 | `GET/POST /api/projects`、`POST /api/projects/creation-receipt`、`GET/PATCH/DELETE /api/projects/:id[?workflow_page=&workflow_page_size=]`、`GET /projects/:id/preview`、`GET/PATCH/DELETE /api/project-groups...`、`PATCH /projects/:id/phase-identity` | 项目详情带 `workflow_page` 时内层先分页后投影（单页<=500） |
| 期次设置、模型、规则与 Skill | `GET/PUT/DELETE /projects/:id/agent-settings`、`GET /api/llm-api/models`、`PUT/DELETE /steps/:ordinal/config`、`PUT /steps/4/prompt`、`GET /projects/:id/skills`、`GET/PUT/POST/DELETE /projects/:id/rules[/file]`、`POST /skill/generate`、`GET /skill/attempts`、`POST /skill/attempts/:attemptId/adopt` | `/projects/:id/skills` 列出 `skill/` 与 `skills/*` 全部可选垂类；`/api/llm-api/models` 查 API 通道模型 |
| 全局材料库 | `POST/GET /api/material-library/imports[?page=&page_size=]`、`GET /packages[?page=&page_size=&q=&redaction_state=&preparation_state=]`、`GET/PATCH/DELETE /packages/:id`、`GET/POST /packages/:id/revisions[?page=&page_size=]`、`POST /revisions/:id/jobs`、`GET /jobs/:id`、`POST /jobs/:id/cancel`、`POST /revisions/:id/prepare`、`POST /jobs/:id/prepare-resume`、`GET /packages/:id/preparations[?page=&page_size=&summary_only=true]`、`GET /preparations/:id[?include_content=true]`、`GET /revisions/:id/documents`、`GET /redactions/:id/preview[?file_id=&metadata_only=true]`、`POST /redactions/:id/revalidate`、`GET /redactions/:id/name-revision-source`、`POST /name-revisions/review-mappings`、`POST /redactions/:id/name-revisions/{preview,apply}` | 基础包走 `POST /imports` 原子提取入库；`redact` 与 `prepare` 均支持 `agent_settings`/`api_settings`；判存整理加 `summary_only=true` |
| [组合材料包](../toolSkills/material-bundle-composer/SKILL.md) | `GET /api/material-library/bundle-templates`、`POST /bundles/inspect-candidates`、`GET/POST /bundles`、`GET/PATCH/DELETE /bundles/:id`、`POST /bundles/:id/restore`、`DELETE /bundles/:id/permanent` | 未脱敏原文选材后保存，按组合版本走 `POST /revisions/:id/jobs` 整包化名。普通 DELETE 归档，永久删除及恢复等传 `If-Match`。永久删除可按原 ID、原版本重放清理并回读回执。页面 `/materials?view=bundles` |
| 期次材料加载与建题 | `GET /projects/:id/material-processing`、`/material-load-policy`、`/loaded-materials/summary?processing_mode=`、`/material-candidates`、`GET/POST/PATCH/DELETE /loaded-materials[?page=&page_size=]`、`POST /loaded-materials/:linkId/questions`、`/loaded-bundles...`、`POST /projects/:id/direct-raw-questions`（`source_dir` / `file_paths` 本地直通）、`GET/PATCH /material-uses[?page=&page_size=]`、`GET /material-uses/:useId/events[?page=&page_size=]`、`/legacy-materials` | 修改关系与使用台账带 `If-Match` 版本锁；`direct-raw-questions` 支持最多 100 份文件免 OCR 锁哈希建题及 `auto_author` |
| 题目、定制步骤与恢复 | `GET /projects/:id/custom-steps`、`/workflow-ids?kind=&page=&page_size=`、`/questions?page=&limit=[&q=&field=]`（或 `?ids=`）、`/workflow-status?ids=`、`GET /workflows/:id[?view=status]`、`/library-history`、`GET/POST /workflows/:id/custom-steps[/:stepKey/run|/cancel]`、`PUT .../custom-steps/:stepKey/repair-evaluation`、`POST /projects/:id/steps/:ordinal/run-batch`、`POST /api/dispatch-batches[/preview]`、`GET /api/dispatch-batches[/:id?summary=1]`、`POST /workflows/:id/publish`、`GET /attempts/:id[?wait_ms=&view=status]`、`POST /workflows/:id/material-scope`、`PATCH /authoring-direction`、`POST /opening-revisions`、`/authoring-results/:attemptId/restore|/select|/recover-draft`、`/withdraw-archive`、`GET /hooks`、`POST /hooks/:id/retry`、`/attempts/:id/resume-hooks`、`GET /projects/:id/deleted-question-sources`、`POST /projects/:id/workflows/restore-soft-deleted` | 列表/轮询优先用 `workflow-ids`、`questions`、`workflow-status`、`?summary=1` 与 `?view=status`；`questions` 与 `/results` 均支持按 `task_name`/`task_type`/`question`/`attachments`/`rubric`/`answer_approach`/`reference_answer`/`title`/`all` 检索；整期推进优先走 `dispatch pipeline` 填满空槽 |
| 成果、交付前材料导出与交付包 | `GET /api/results[?page=&page_size=&q=&field=&publication=]`、`GET/POST /projects/:id/exports`、`/export`、`GET /exports/:id/download`、`/artifacts/:id/download`、`/materials/:id/download`、`GET /workflows/:id/delivery-package[/meta]`（跨项目统一标准出口）、`POST /workflows/:id/material-docx`、`POST /workflows/:id/material-pdf`、`GET /workflows/:id/material-export-file`、`/redacted-docx`、`GET /material-image-docx`、`/archive-xlsx`、`/siriser-zip`、`/skill-dependency-package`、`GET/PUT /projects/:id/feishu-delivery`、`POST /feishu-tables`、`/workflows/:id/feishu-draft-sync`、`/feishu-sync` | `/material-docx` 与 `/material-pdf`（`mode: image\|hybrid`）支持交付前任意阶段调用；统一交付包经 `delivery-package.json` 核验 SHA-256；飞书交付须核对回执 `status=succeeded` 且 `verification.status=passed` |

## CLI 工具地图

所有命令支持 `--json` 与按前缀查帮助（如 `bun run ai-distill custom-step --help`）。参数规范见 [cli/README.md](../cli/README.md) 与 `cli/commands.ts`。

| 能力组 | CLI 命令 | 实现文件 | 说明 |
| --- | --- | --- | --- |
| 项目、提示词、规则与 Skill | `project list/show/create/update/phase-update/delete/sync/skills`、`project-group list/phases/rename/archive/restore`、`project settings show/apply`、`project prompt update`、`rules list/file/update/delete`、`project skill list/generate/adopt` | `commands.ts`、`shared.ts` | `show` 支持 `--workflow-page/--workflow-page-size`；`skills` 列出单目录与多垂类出题 Skill；`prompt update` 同步主项目步骤 4 提示词 |
| 全局材料库 | `library files prepare`、`library import`（含 `--source-batch`/`--material-grade`/`--profile-file`/`--description`/`--tags`）、`library imports list`、`library package list/show/usage/revisions/update/archive/restore/create`、`library revision create`、`library job start/show/wait/cancel`、`library prepare start/resume/diagnose/list/show [暂时废弃]`、`library batch plan/run`、`library bundle templates/inspect/compose/create/list/show/update/archive/restore/delete`、`library documents show/export/import`、`library redaction show/revalidate`、`library purify`、`library name-revision source/review/preview/apply`、`library file download`、`library template list/show`、`library processing show/update` | `commands.ts`、`purify.ts`、`bundle-compose.ts`、`bundle-local.ts`、`library-batch.ts`、`material-export.ts`、`shared.ts` | `job start`（`redact`）支持 `--api-provider --api-model` / `--api-settings-file`（`library prepare` 当前已暂时废弃，全环境默认关闭 `require_prepared=false`）；统一材料纯净化引擎 `shared/scan-noise.ts` 在**提取完 / 脱敏完自动执行**（出题非锁定文本与材料 DOCX/PDF 导出自动兜底），亦可经 `library purify` 零重启随时主动调用逐件净化本地文件/目录、单包（`--package`）、单脱敏版（`--redaction`）、入库批次/全库（`--source-batch`/`--all`/`--q`）或期次材料（`--project`），支持 `--drop-english-paragraphs`/`--strip-all-fences`/`--limit`/`--out`/`--out-dir`；`library import`、`library package list/update` 支持 `source_batch`、`material_grade`、`package_profile` 结构化筛选与分级；[bundle compose](../cli/README.md#bundle-compose) 用原文生成本地候选或库内创建请求，`bundle create` 保存后用组合自身的版本和提取 ID 整包化名。永久删除 `bundle delete --bundle UUID --version N`；`name-revision` 支持坐标级主体名称复核、预览与原子应用 |
| 期次材料与旧包 | `project material candidates`、`project materials mode/summary/policy/policy-update/policy-reset/onboard/direct-question/list/load/update/remove/restore/question/bundles/load-bundle/remove-bundle/restore-bundle/bundle-question`、`project material uses`、`project material use events/update`、`project legacy-materials list/import/activate`、`material-package list/versions`、`project material-mode` | `commands.ts`、`project-onboard.ts`、`shared.ts` | `policy/policy-update/policy-reset` 管理期次加载准入；`onboard` 自动选版加载建题；`load-bundle/bundle-question` 组合包建题；`direct-question` 指定本地 `--source-dir` 免 OCR 建题 |
| 批次流水线与定制步骤 | `dispatch pipeline/wait/preview/start/list/show/limits/stop/events`、`custom-step list/run/wait/cancel/repair-evaluation`、`question list/show/create/delete`、`workflow ids/status/attempts/delivery show/delivery-package meta\|download/design update/opening revise/material-scope sync/authoring restore/authoring select/authoring recover-draft/publish/archive withdraw/library-history/deleted-sources/restore-deleted/hooks show`、`hook retry`、`attempt show/wait/resume-hooks`、`step list/dispatch`、`batch create/show/skip`、`material text --redacted-only`、`material download`、`models api-catalog` | `commands.ts`、`dispatch-pipeline.ts`、`batches.ts`、`shared.ts` | `dispatch pipeline` 自动生成单波满槽持久化 DAG（ALE 默认 `formal_5`=5槽、抽测 `sample_3`=3槽，初牛默认 `formal_3models`=3槽）并支持 `--regrade-only` / `--reset-failed` / `--wait`（最长 24h）；`batch create` 仅写本地静态切片文件 |
| 系统、队列、网页与离线 | `system health`、`system concurrency show/update`、`system prompts show/update`、`monitor sources`、`monitor show [--source]`、`queue show[--history]/diagnose/cancel/adopt/abandon-job/abandon-import/reconcile-failed`、`agent config show/update`、`agent test`、`web status/doctor/login/close`、`offline export/import/status`、`remote material ...` | `commands.ts`、`queue-diagnostics.ts`、`offline.ts`、`remote-materials.ts`、`shared.ts` | `offline export` 分页早停并 4 并发拉取；覆盖多实例监控、队列对账、浏览器通道与离线作业台 |
| 豆包送测与标准答案导出 | `workflow public-input export --workflow [--combined] --out-dir`；步骤 8 后 `workflow delivery-package meta --workflow`（属性版本 `metadata.office_properties_version`，分件来源 `metadata.office_versions[].office.source_finished_at`，题版完成与封包时间 `metadata.authoring_finished_at` / `metadata.packaged_at`）、`workflow delivery-package download --workflow --out` | `cli/public-input.ts`、`server/publishing/public-input.ts`、`server/document-generation/reference-files.ts` | POST public-input 仅含题面与输入，豆包法律及返修默认按冻结原附件分卷；步骤 4 保存标答正文和分件结构，步骤 8 据此生成私有 ZIP。旧题缺所需声明时走 recover-draft。正式同步按原 ZIP 取件。 |
| 豆包单题快照与双附件 | `feishu local-pack --workflow --attempt --file --input-dir [--answer-dir \| --plain-text-answer \| --public-only] [--proof-dir] [--max-input-bytes] --out-dir` → `feishu local-check --manifest [--max-input-bytes]` → 仅纯 PDF+非空标答获准走 `feishu local-sync --input-zip --manifest --manifest-sha256 --base-token --table --out` | `cli/feishu-local-pack.ts`、`cli/feishu-local.ts` | 原生 `.docx`/`.xlsx`/图片验主部件与魔数头（默认 <=15MB）；`证明材料/` 隔离在 `公开/` 外；九期原行返修走 `submission-kit` |
| 交付前材料导出、成果下载与飞书 | `workflow material-docx generate [--combined] [--out-dir]`（`artifacts[].office`）、`workflow material-pdf generate [--mode hybrid\|image] [--combined] [--out-dir]`（默认按脱敏分类逐份 `<文书名>.pdf`，无分册；`--combined` 单文件 `案卷材料.pdf`；`image` 分册已废弃）、`workflow redacted-docx generate`、`workflow material-image-docx download`、`workflow archive-xlsx download`、`result list/show`、`export list/create/download`、`artifact download`、`siriser download`、`skill-dependency download`、`feishu config/table/draft-sync/draft-sync-batch/sync/sync-batch/local-sync` | `commands.ts`、`feishu*.ts`、`server/materials/material-export-service.ts`、`server/publishing/feishu-delivery.ts` | 法律与返修项目飞书输入自动封单 ZIP；`material-docx` 与 `material-pdf` 支持交付前随时导出零留白文档及本地 `--out-dir` 直出（`material-pdf` 默认按脱敏分类逐份 PDF）；`draft-sync-batch`/`sync-batch` 默认 4 并发（`--concurrency N`） |

## 4. 代码、CLI 与文档四同步修改定位

| 修改目标 | 首查位置 | 必须同轮同步更新 |
| --- | --- | --- |
| 调度/恢复/停止决策规则 | `skill/SKILL.md` | `AGENTS.md`（若涉工程铁律）、`skill/MAP.md`、`cli/README.md` |
| HTTP 路由与分页/投影契约 | `server/app.ts`、`server/workflow-execution-routes.ts`、`server/material-library/routes.ts` | `cli/commands.ts` + `cli/commands.test.ts`、`skill/MAP.md`、`cli/README.md`、`web/`、模块 `README.md` |
| 项目笼前置锁、定制步骤或归档底座 | `server/project-cage/`、`server/custom-steps/`、`projects/<项目>/{custom-steps,scripts}/` | `cli/commands.ts`、`web/src/components/WorkflowCustomSteps.vue`、`server/project-cage/README.md`、项目 `README.md` |
| 本机 CLI 命令与旗标白名单 | `cli/commands.ts`（`HELP` + ` parse` 布尔表 + `COMMAND_FLAGS` + `switch`）、`cli/shared.ts` | `cli/commands.test.ts`、`cli/README.md`、本文 |
| 步骤就绪或归档门控 | `shared/step-registry.ts`、`server/project-folders.ts`、`server/publishing/` | `server/rule-currentness.test.ts`、前后端测试与对应模块 `README.md` |

### 材料持久批次入口

`library batch preview --file 请求.json [--manifest-out 新清单.json]` → `/api/material-library/batches/preview` → `dispatch start --file 新清单.json` → `dispatch show/wait --batch UUID`。材料请求的项目为可选，范围是显式包 ID，来源是 original/redacted。前端与 CLI 共用此接口和同一 SQLite 批次状态。

ALE 专家作者包外壳诊断使用 `workflow authoring check-ale-draft --workspace <作者沙盒根目录> [--json]`。这是本地读取命令，不派发、不占模型槽。
