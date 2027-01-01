---
name: ai-distill-workflow
description: Use when inspecting, executing, or scaling ai-distill workflows, zero-memory dispatch pipelines, full-slot parallel scheduling, pre-delivery zero-blank DOCX/PDF material export, material onboarding/redaction/preparation, direct local-path authoring, multi-vertical skills, project custom-steps (ALE formal_5 calibration, Chuniu Harbor 3-model rollout), Feishu sync, or delivery packaging.
---

# ai-distill 工作流操作规则

豆包普通与返修的[附件署名与修订流程](../projects/豆包高经济价值/附件署名与修订流程.md)支持独立调用。已有文件走 `feishu office-process`，结构化题包走 `feishu local-pack`。按回执 `processing_session` 核对实际处理记录与修订，保留原件和私有审改稿。

需要查看标答正文实际修订时，从 `office-process` 或 `local-pack --office-dir` 回执的 `documents[].tracked_copy` 取私有全文。只改属性或批注时此项为空，禁止为凑修订改变正文。

只查交付附件属性时用 `feishu local-review --metadata-only`，需要关联私有处理记录时追加 `--office-receipt`。本人复核用 `--expert-sheet`，另存填写版后用 `--review-file`。保留实际来源，旧审阅结论不得跨版本沿用。见[附件复核](../cli/README.md#附件复核)。

豆包法律结构化分件在定稿时保存可公开标题、主题和用途。交付时核对工作流及署名授权，缺失的业务字段和须确认的身份一次汇总。已获准署名时按[操作规则](../toolSkills/feishu-operations/SKILL.md)执行 `--render-answers --use-bound-author`。真实人员登记见[作者与交付副本](../cli/README.md#作者与交付副本)，人员分工不代表已审核。`retained` 只表示保留原文件字节。

豆包本地快照需要附件复核时用 [feishu local-review](../cli/README.md#附件复核)。按件区分 Office 声明属性、文件内修订和系统对照稿。复核库含历史敏感内容，须隔离保存，禁止作为提交件、专家签审凭据或送测输入。

本地步骤 4 默认 `standard`。明确指定原生目标或分支时，使用 `step dispatch author_question --authoring-mode goal|fork`。Goal 先核对主项目根的 `GOAL.md`，缺省使用所选 Skill 入口。见[适用范围与长度](../server/authoring/README.md#原生作者会话)。

排查本地出题用量时，按本次尝试定位作者目录，执行 `workflow authoring usage --workspace <author目录> --json`。增量只用于核对轮合计，详见[用量口径](../server/authoring/README.md#本地作者工具)。

遇到长中文脚本解码异常，核对[作者子进程的解释器](../server/codex/README.md)及该工作区的创建时间。

<a id="gemini-native"></a>

## Gemini 原生 Skill 出题

用户要求按历史单卷独立验证 ALE Skill 时，先走[独立网页复现](../projects/ALE专家出题/Agent精简操作与实验指南.md#ale-replay)，沿用原交办、原附件与实件盲测。下方步骤 4 派发会追加系统契约，适用于工作流建题。

ALE 法律题入库后如需网页文字盲测，按 [分角色导出](../cli/README.md#gemini-blind) 运行 `gemini blind answer`，冻结答卷后在同一窗口另起 Task 用 `gemini blind grade`。只上传各自回执的 `upload` 文件。

用户指定 Gemini 网页原生 Skill 出题时，先读 `~/.agents/skills/gemini-web-authoring/projects/<主项目>/交接.md`。核对云端入口、授权、冻结来源和 web 容量，按 [CLI](../cli/README.md#gemini-native) 派发既有题目 `step dispatch author_question --provider gemini-web`，保留 attempt ID。仅需接收失败的原会话时使用 `gemini task resume`。不得把作者 Skill 和标答传给盲测会话。

系统 Agent、新期出题初始模型均为 `gpt-6.3-astra medium`。已有期次按 `project settings show` 回读步骤 4，单次覆盖只对本次新派发有效。

所有项目步骤 4 均可通过 `--skill-path` 选定作者 Skill。本地 Worker 以本次选定的 Skill 目录启动作者，核对 `output/request.json` 的 `cwd`。Codex / AGY 默认以 highest 注入整个目录的 UTF-8 文本，二进制按相对路径与 SHA-256 引用。出题核对 `output/request.json` 中的模型、推理强度、`privilege_tier` 与 `privileged_instructions_sha256`。盲答不挂载作者 Skill。 豆包法律及返修默认 `gpt-6.3-astra medium`，单次高档用 `--provider codex --model gpt-6.3-astra --reasoning-effort high`。

本地步骤 4 的 `solution_anchors` 缺省关闭，`豆包高经济价值`、`豆包高经济价值-返修`、`ALE专家出题` 默认启用（豆包法律及返修统一走系统 Worker 出题，禁用 `gemini-web` 及脱离 Worker 的本地裸 `codex exec` 手搓出题）。期次出题设置可选跟随主项目、启用或关闭。只影响新派发的本地作者。用 `project settings show --project <UUID> --json` 看 `solution_anchors.local_author` 和本期覆盖。验收须对照作者私有 `delivery.json`、记事本版本和实际事件，检查先解后评与分组回读。`focus` 返回空卡时按 `next` 选组。ALE 专家法律题另查实物取证是否在判分之前、是否从公开输入反查未入卡事项。不得把底稿交给答题或独审 Agent。[作者工具](../server/authoring/README.md)

## 1. 优先级、协作耦合与硬边界

豆包高经济价值八、九期及其返修允许 AI 出题和 AI 脱敏（2027-01-01 项目负责人确认）。交付或续传前按[题量与交付对账](../projects/豆包高经济价值/返修数据/八九期题量与交付对账.md)核对题号、题版与同版来源。核准原稿、案卷和来源证明按[交付质检规范](../projects/豆包高经济价值/质检与评分规范/完备性与AI率检查规范.md)核对。飞书输入单题单 ZIP，只收公开案卷。

豆包法律普通及返修项目依[标答制作与交付](../toolSkills/doubao-answer-review/references/标答制作与交付.md)执行。步骤 4 同版保存 `reference_answer` 和 `reference_files`，出题与实验按结构核对标答，送测用 `workflow public-input export` 导出的题面及案卷（默认项目布局，`--combined` 合册）（或独立核准的本地快照 `公开/`），核对同版与外发范围。仅旧题缺少所需分件声明时用 `workflow authoring recover-draft` 补入同源完整题包并核对新版本。步骤 8 按声明渲染，`workflow delivery-package download` 下载，归档后自动从同一 ZIP 取件同步本期目标，按 `workflow delivery show` 核对飞书回执。离线原生快照支持 `feishu local-pack`（含 `--proof-dir` 隔离证明与 `--plain-text-answer`/`--public-only`）、`local-check`；仅纯 PDF+非空标答走旧 `local-sync` 草稿上传，九期原行返修统一走 `projects/豆包高经济价值/返修数据/submission-kit`（`--approved-manifests`）。

- **优先级**：`用户当前要求 > 本次任务约定 > 项目配置与项目出题 Skill > 本文件默认规则`。
- **与根规则及工具 Skill 的分工**：
  - 修改仓库源码、CLI 或文档须同时遵守根 [`AGENTS.md`](../AGENTS.md)（含**代码 + CLI + Skill + Markdown 文档四同步门禁**）；
  - 本文件管工作流调度、状态判读、恢复与交付；路由与 CLI 全表查 [`MAP.md`](MAP.md)，状态分层查 [`ARCHITECTURE.md`](ARCHITECTURE.md)，SSH 远程通道查 [`REMOTE.md`](REMOTE.md)，CLI 参数查 `bun run ai-distill [<前缀>] --help`（或 [`cli/README.md`](../cli/README.md)）；
  - 专项任务联动读取 [`toolSkills/`](../toolSkills/README.md)（如材料持续补位 `materials-full-capacity-dispatch`、多包统筹组合 `material-bundle-composer`、飞书表操作 `feishu-operations`、残留核查 `ai-trace-review`）。
  - 豆包高经济[内部实验](../toolSkills/doubao-answer-review/SKILL.md#内部实验直接送测)核准版本和外发范围后直接作答、独立盲评。正式提交前再独审并核当期来源与交付资格。原样复测、网页接管及修订回放按该 Skill 对应分支处理。
- **硬禁令**：严禁直连 PG/SQLite 改状态；未获明确授权不重启服务、不跑迁移、不改模型/阈值/提示词/规则、不删数据；写请求超时或断连**严禁换键重发**，先按原任务 ID / `request-key` 回读对账。

**豆包高经济价值（含返修）与 ALE专家出题（含 B 组）步骤 4** 向作者隐藏整理建议（另：**材料整理 `prepare` / `require_prepared` 自 2026-12-22 起全环境暂时废弃、默认关闭，脱敏后直接加载建题与导出 DOCX/PDF**）。操作方选材勿依赖整理结果。建题时只转交有依据的实际委托。

**ALE专家出题 · 法律新题**：在任何加载或直通建题前执行[加载前选材](../toolSkills/ale-legal-pre-submit-audit/SKILL.md#加载前选材)。只有用途获准、同版已审且适配的委托进入待派集合。按[锁版操作](../projects/ALE专家出题/Agent精简操作与实验指南.md#法律新题先选材再占用)分别加载和建题，再用明确的工作流 ID 派发。勿用自动选包或全期命令绕过筛选。已建题、用户限定范围和历史返修沿用原身份。

## 2. 槽位必吃满铁律与 `<30s` 零记忆流水线 SOP

1. **实时槽位必吃满（严禁闲置空槽或人为串行）**：
   - 派发前必查 `GET /api/system/execution-queue`（或 `bun run ai-distill queue show --json`）实时 `capacity`。**只要待执行合法任务数 `≥` 可用空槽数，单波派发必须 100% 填满当前全部可用槽位**；仅当剩余合法任务少于空槽时一次派完剩余项。
   - **单波满槽锁死（禁拆波）**：ALE（键名保留 `ale_calibrate_8plus1`）默认 `formal_5`=`5`槽（抽测 `sample_3`=`3`槽；历史 `formal_5plus1`/`sample_3plus1` 自动归一为 `formal_5`/`sample_3`）；ALE专家出题（`ale_expert_platform_eval` 为可选预演，不阻断第 8 步归档，**默认关闭 Stage1 红黄牌深审**直接跑盲测）日常盲测默认 `pilot_platform_2slots`（1 槽 `gpt-6.1-sol / medium` 单模盲答），正式双模 `formal_platform_3slots`=`2`槽并发直跑双模（显式传 `enable_stage1_review: true` 才额外加 Stage1），加强 `formal_platform_redteam_5slots`=`5`槽；初牛（`chuniu_l4_rollout_3models`）默认 `formal_3models`=`3`槽（`sample_2models`=`2`槽、`pilot_1model`=`1`槽）。严禁压低 `max_parallel_subruns` 分波跑；止损由内置 `early_stop_failed` 自动杀在途并撤排队保障。
   - **零延迟跨阶衔接与并行只读**：0 槽 `verify_gate`（`internal`）出题后立过并自动接续多槽标定；独立只读查询必须同轮并行。
2. **三步标准流水线 SOP（禁手拼大清单、禁派 1 题等 1 题）**：
   ```sh
   # 1) 启动持久 DAG（自动跳过已归档与已过门禁项，锁死单波满槽：0槽硬筛 -> 多槽标定 -> 第8步归档；新建题支持 --source-dirs|--packages|--count|--bundles，ALE Order v2 必传 --skill-path <legal|life_science|manufacturing>）
   bun run ai-distill dispatch pipeline --project <UUID> --all --json

   # 2) 轻量巡检或有界等待（上限 24h，默认 6h；超时退出码 3 不取消后台批次）
   bun run ai-distill dispatch show --batch <BATCH_UUID> --summary --json
   bun run ai-distill dispatch wait --batch <BATCH_UUID> --timeout 6h --json

   # 3) 买方整批封包与双向 SHA-256 自检
   bun projects/阿里ALE/scripts/batch-package.ts --project <UUID> --batch-id <BATCH_ID> --out <OUT_DIR>
   bun projects/初牛/scripts/batch-package.ts --project <UUID> --batch-id <BATCH_ID> --out <OUT_DIR> --require-l4-runs
   ```
   - **区分命令**：`dispatch`（`pipeline/start/wait/show`）驱动服务端 Worker SQLite 持久 DAG；`batch create/show/skip`（`cli/batches.ts`）仅维护本地静态切片文件，**不派发后台任务**。
3. **三路恢复决策表**：

| 判定依据 | 命令 | 机制与边界 |
| --- | --- | --- |
| **仅修判分器**（题面/输入未变，修 `grade.py`/`checks.py`） | `dispatch pipeline --project <UUID> --ids <UUID,...> --regrade-only --json` | 跳过 `verify_gate` 保护已存轨迹与补丁，`regrade_only:true` 秒级重评（**0 模型调用**）接归档 |
| **基建/超时偶发或抽测升正式**（题包未变） | `dispatch pipeline --project <UUID> --all --reset-failed --json`（或 `--ids <UUID,...> --reset-failed`） | 单趟合并未跑项与失败/`sampling_qualified` 重置项单波重跑；已通过项不重跑 |
| **题面/参考解/立意缺陷**（全对过易、无解或硬筛阻断） | 改方向或生成建议后跑 `step dispatch author_question`（或 `dispatch pipeline --from auto`） | 生成新步骤 4 版本，自动使旧定制步骤失效并重走全链路 |

## 3. 通道、双源建题、交付前材料导出与轻量分页

按 L3、L4 或更高目标组包时，使用 [分档组合材料手册](../toolSkills/material-bundle-composer/SKILL.md)。**先读基础包的未脱敏原文，保存组合材料包，再对组合整体化名。** 即使目标期次为 `aliases`，也禁止用成员化名件、脱敏摘要或整理推荐选材。`library bundle inspect` 和 [compose](../cli/README.md#bundle-compose) 仅接受原文，按成员包、版本、提取任务三个 ID 复核。指定本地目录仅生成候选副本。要求系统保存时执行 `library bundle create` 和 `show`，在材料库「组合材料包」页 `/materials?view=bundles` 查看。

仅组包停在保存。明确授权脱敏后，以组合自身 `source_revision_id` 和 `source_extraction_job_id` 派发 `library job start --kind redact`，`job wait` 成功后回读 `bundle_redaction_id`。加载时 `aliases` 固定整包化名版本，`original` 使用整包原文。可恢复归档用 `library bundle archive|restore`。仅在明确要求永久删除时以组合 ID 和当前版本执行 `library bundle delete`，清理组合自有脱敏、整理结果，保留成员包及其处理成果和永久占用。活动任务、期次加载或冻结引用会阻止删除。回执若有 `cleanup_pending_job_ids`，按任务归属在对应执行端用原组合 ID、原版本重放删除；核对待清理列表为空再报完成。

- **通道隔离**：`agent`（`redact`/`prepare`/步骤4/`queued_subruns`）；`api`（提取、显式 `api_settings` 脱敏/整理，槽不互转）；`web`（6槽 `--web`）；`offline`（CLI zip 作业台）；`remote`（旧工作流材料处理）。
- **双源建题与多垂类 Skill**：`DOC/WPS/OFD` 或超限 PDF 先跑 `library files prepare`，再走 `library import`。查期次处理模式（`aliases`/`original`）：① 数据库单包/组合包用 `project materials onboard`、`library bundle create` + `load-bundle` + `bundle-question` 或 `dispatch pipeline --packages|--count|--bundles`（**Work 固定一包一题**）；② 原件免 OCR 直通用 `project materials direct-question --source-dir` 或 `dispatch pipeline --source-dirs`；③ 多垂类显式传 `--skill-path <legal|life_science|manufacturing>`（`projects/阿里ALE/skill/` 为冻结 v1 兼容目录，Order v2 必传垂类短名）。
- **核对单件版本**：材料生成结果读 `artifacts[].office`，豆包归档回执读 `metadata.office_versions`。同批同秒可正常发生，核对版本时分别看内容摘要与实物 SHA-256。查看题版、分件来源与实际封包时间时，分别读 `metadata.authoring_finished_at`、`metadata.office_versions[].office.source_finished_at` 和 `metadata.packaged_at`。标答回执 `metadata.office_properties_version` 为 3 时，来源完成时间仅在私有回执；未绑定作者的自动生成件留空作者与最后修改者，绑定作者的豆包步骤 8（`renderBoundReferences`）与 `office-process`/`local-pack` 统一将 `creator`、`lastModifiedBy` 及 DOCX/XLSX 批注人设为绑定作者，并在导出前同步写入随机 `created < modified`、`TotalTime`（`18–165`）与 `revision`（`2–12`），与材料纯净化（`v17`）在交付链路一并生效。
- **交付前与交付期通用零空白材料导出**：题目只要具备可用材料（无需等待出题或第 8 步归档），即可随时导出紧凑无大片留白的文书分件/合册 DOCX 或按脱敏分类逐份 `<文书名>.pdf`（无分册；显式 `--combined` 合并为单文件 `案卷材料.pdf`；`--mode image` 分册已废弃，仅保留显式参数兼容）：
  ```sh
  bun run ai-distill workflow material-docx generate --workflow <UUID> [--combined] [--out-dir <新目录>] --json
  bun run ai-distill workflow material-pdf generate --workflow <UUID> [--mode hybrid|image] [--combined] [--out-dir <新目录>] --json
  ```
- **统一材料纯净化（自动生效 + 零重启独立 CLI 调用）**：
  - **自动走**：① **提取完**（`storeExtractedDocument`，含普通提取 / MinerU / GLM-OCR）自动清理确定性 OCR 噪声并留原始副本与坐标审计；② **脱敏完**（`compileAgentTextMaterialPlan`，含 Agent / API / 离线三通道）自动对脱敏后字段与整页做确定性纯净化加固；③ 步骤 4 非 `db_text` 锁定文本挂载与材料 DOCX/PDF 导出自动兜底净化。
  - **主动用（无需重启 API/Worker，不改原件或数据库）**：默认干跑仅输出审计 JSON 报告；显式传 `--out <新文件>` 或 `--out-dir <新目录>` 才独占新建写出（`0600`/`0700`，防覆盖，`--out-dir` 附 `purify-report.json`）。支持 `--drop-english-paragraphs`（去整段英文）、`--strip-all-fences`（一次性剥离全部围栏行；合法 `<=65536` 字符且 `<=200` 行的 JSON 对象/数组剥围栏后仍受保护幂等，勿对已剥围栏非 JSON 代码重复执行）、`--json`（`stdout` 为纯净 JSON）：
    ```sh
    # 1. 本地文件或目录
    bun run ai-distill library purify --in <文件或目录> [--out <新文件> | --out-dir <新目录>] [--drop-english-paragraphs] [--strip-all-fences] --json
    # 2. 单材料包（自动定位最新可用脱敏版本）
    bun run ai-distill library purify --package <包UUID> [--out <新文件> | --out-dir <新目录>] [--drop-english-paragraphs] [--strip-all-fences] --json
    # 3. 单脱敏版本
    bun run ai-distill library purify --redaction <脱敏UUID> [--out <新文件> | --out-dir <新目录>] [--drop-english-paragraphs] [--strip-all-fences] --json
    # 4. 按入库批次或全库批量（支持 --q 关键词与 --limit N；仅可用 --out-dir）
    bun run ai-distill library purify --source-batch <批次名> [--q <关键词>] [--limit N] [--out-dir <新目录>] [--drop-english-paragraphs] [--strip-all-fences] --json
    bun run ai-distill library purify --all [--source-batch <批次名>] [--q <关键词>] [--limit N] [--out-dir <新目录>] [--drop-english-paragraphs] [--strip-all-fences] --json
    # 5. 按期次已加载材料批量（仅处理有 selected_redaction_id 的脱敏版本）
    bun run ai-distill library purify --project <期次UUID> [--limit N] [--out-dir <新目录>] [--drop-english-paragraphs] [--strip-all-fences] --json
    ```
- **轻量分页（严禁拉全表）**：`workflow ids --project <UUID>`（`/workflow-ids?kind=question&page=1&page_size=500`）、`question list --limit 200`、`/workflows/:id?view=status`、`workflow status`（<=100/批）、`dispatch show --summary`、`attempt wait`（默认 `view=status`）、`library prepare list --summary-only`、`library redaction show --metadata-only`。

## 4. 主项目交付矩阵与显式恢复

| 主项目 | 门控与单波槽位 | 交付与组包入口 |
| --- | --- | --- |
| 豆包法律/改题/医疗 | 法律/返修默认按冻结原附件分卷，飞书上传按题封 ZIP，限域只导可见正文，合册时指定格式和 `combined_material:true`；医疗逐份真实文书名 | `feishu [draft-]sync[-batch]`（必验 `status=succeeded` 且 `verification.status=passed`）；`workflow delivery show --project <UUID> --all` |
| Work / Skill Dep. | Work 一包一题五件套；Skill Dep. 步骤4组包 | `workflow delivery-package download` / `skill-dependency download` |
| ALE | `--skill-path legal\|life_science\|manufacturing`（法律 / 生命科学与医疗 / 制造）→ `ale_verify_gate`(0槽) → `ale_calibrate_8plus1`(默认 `formal_5`=5槽，`sample_3`=3槽) | 第8步生成 `<taskId>/` + `<taskId>.zip`；整批 `bun projects/阿里ALE/scripts/batch-package.ts --project <UUID> --batch-id <ID> --out <DIR>` |
| ALE专家出题 | `ale_expert_pre_authoring_lock`（默认 `db_text` 直读数据库材料包与豆包一致，原件 `raw_passthrough`，支持 `[input_mode=db_text\|combined_docx\|prepared_docx\|prepared_pdf_hybrid\|image_pdf]` 按题切换）+ `--skill-path legal\|life_science\|life_health\|manufacturing`（分行业 `skills/*` + Step 4 单次第 1 级特权成稿）+ 一包一题 → `ale_expert_package_gate`(0槽：13字段/`>=20`二元100分/`office_lint.py`；唯一阻断归档门禁)；`dispatch pipeline` 默认直达第 8 步，传 `--preset` 时可选跑 `ale_expert_platform_eval`(日常 `pilot_platform_2slots`，正式双模显式 `formal_platform_3slots`，双模不拒收死线 `x<80, Δ<=45`) | 第8步生成 `<task_id>/` + `<task_id>_网页直交包.zip`；整批（`<=5`题）`bun projects/ALE专家出题/scripts/batch-package.ts --project <UUID> --batch-id <ID> --out <DIR>` |
| 初牛 | `chuniu_pre_authoring_lock`（默认 `prepared_docx`，支持 `[input_mode=db_text\|combined_docx\|prepared_pdf_hybrid\|image_pdf]` 与原件直通） → `chuniu_harbor_verify_gate`(0槽) → `chuniu_l4_rollout_3models`(`formal_3models`=3槽，>60分早停) | 第8步生成 `delivery_<id>.zip`；整批 `bun projects/初牛/scripts/batch-package.ts --project <UUID> --batch-id <ID> --out <DIR> --require-l4-runs` |

- **显式恢复**（[详情](../cli/README.md#显式恢复与交付确认)）：`workflow authoring restore|select|recover-draft`、`library redaction revalidate`、`library purify`、`library name-revision source|review|preview|apply`、`hook retry`、`attempt resume-hooks`、`workflow archive withdraw`、`workflow deleted-sources|restore-deleted`、`queue adopt|abandon-job|abandon-import|reconcile-failed`。

### 工作台材料批次协同

用户从前端发起材料批处理后，按返回 batch ID 使用 `dispatch show/wait` 接续，勿另建重复任务。Agent 发起同类操作可用 `library batch preview --file 请求.json --manifest-out 新清单.json`，核对固定包范围、来源及跳过原因后 `dispatch start --file 新清单.json`。全局整理明确 original/redacted；有期次时来源服从其当前材料模式。预览无 ready 项则不启动。断连沿用原清单和 ID 对账，当前版本变化时重新核查范围。普通批量出题使用 `skip_existing_success:true` 跳过已成功题，明确重出才创建新出题尝试。

ALE 专家题包提交前，可在作者沙盒根目录执行 `input/delivery.json` 的 `project_check_command`，或通过 `workflow authoring check-ale-draft --workspace <沙盒根目录>` 检查外壳与评分分值；正式 `package_gate` 继续检查原件、附件和办公文件。
