<!-- 文件职责：约束 AI 与维护者在 ALE专家出题 主项目中的一包一题铁律、受保护哈希子树、三阶段预演流水线与交付封包边界。 -->
# ALE专家出题：AI 协作与工作事实

适用于 `projects/ALE专家出题/` 主项目及各期工作流。本文件约束工程边界、本地三阶段预检流水线与状态判据；日常最简直出命令、Token/耗时预算及**强化 Skill 专用作答评分实验流程**先看 [`Agent精简操作与实验指南.md`](Agent精简操作与实验指南.md)，官方原始规则与验收细则分别见 [`官方要求说明书.md`](官方要求说明书.md) 与 [`达标与验收标准.md`](达标与验收标准.md)。

## 1. 核心业务与工程硬边界

用户明确要求还原既有独立网页实验时，按[独立网页复现](Agent精简操作与实验指南.md#ale-replay)保留原材料与通道，只做隔离对照；未绑定步骤 4 的实验不得覆盖旧卷或宣称入库。下述工作台规则适用于系统建题。

后续 ALE 法律新题（含改版实验）统一在 [ALE专家出题-B组对照 - 第一期](http://127.0.0.1:3800/projects/491a8b10-3ee5-473f-9dcc-480561e3b702) 建题与出题。按[操作指南](Agent精简操作与实验指南.md#法律新题的工作台归属与交付)回读工作流、题名和版本，交付本题工作台直链。禁止用临时目录出题或同材料旧题链接替代。

法律出题 Skill 每次改版前先按[版本库](法律Skill版本/README.md)核对并封存旧版，改后升独立版本号并在出题前封存复核版。版本档、校验清单、实验结论均留在受保护子树外。已出题的版本禁止原号重写。回退先在临时目录验差异，保留并行改动和既有试验。

1. **严格一包一题与单批反同质化（对标指南 §3 红牌第 3–8 条 & §4.3）**：
   - `server/lifecycle/projects/ale-expert.ts` 与 `shared/material-load-policy.ts` 对主项目 **`ALE专家出题`** 强制执行**一包一题**（禁用多包组合 `allow_bundle: false`，禁止同一材料包创建多道题；与主项目 `ALE` 严格按完整键名精确隔离，绝不串台）。
   - 同一专家批次固定 `1..5` 题、归属唯一一级领域（如 `法律`），各题必须拆分至**互不重叠的二级子方向（`LEG-01..06` 等 88 个子方向）与不同任务类型/核心解法**，输入附件 SHA-256 重合率 `< 50%`、参考结果重合 `= 0`。
2. **代码与智能职责边界（严守全局最高禁令）**：
   - `ale_expert_package_gate` 与 `delivery.ts` / `batch-package.ts` **只做确定性物理事实、算术与公式求值校验**（JSON/枚举结构、`rubric_items.length >= 20`、8 字段非空、分值精确和 `=== 100`、输入与参考结果二进制哈希零交集、ZIP 解压与清单文件名 1:1 对齐、`office_lint.py` 零公式求值错误），**严禁编写正则、词频、字数阈值或文本相似度启发式代码拦截流程**。
   - 题面是否泄底、口径是否完备、评分项是否真正原子/二元/互斥、文件是否自然合规（零无关 `README` Sheet / 零模拟套话）由零记忆独审判断。难度依据真实盲答和独立阅卷结果，日常单模与正式双模分开记录。
3. **受保护哈希子树与分行业 `skills/<垂类>/` 架构**：
   - 本项目参考 `projects/ALE/skills/` 采用**纯分行业专属出题 Skill 架构**（不设跨行业混编根 `skill/`；派发步骤 4 或 `dispatch pipeline` 时按行业传 `--skill-path legal`、`--skill-path life_science`、`--skill-path life_health` 或 `--skill-path manufacturing`）：
     - `skills/legal/`：法律垂类（覆盖官方 `"法律"` `LEG-01..06`）；
     - `skills/life_science/`：生命科学科研垂类（覆盖官方 `"Biology"` `BIO-01..06` 与 `"Life"` `LIFE-01..06` 共 12 个二级子方向，按真实科研载体分流为原生 `.tsv/.csv` 矩阵 + 活公式 `.xlsx` + 科研 `.docx`，严格对齐 `生命科学垂类真人质检与红黄牌判定标准.md` 与纯 Python BGZF `.bam`/.tar.gz 解析能力）；
     - `skills/life_health/`：生命科学与医疗健康全栈垂类（精确映射官方 `"Health"` `HEA-01..07`、`"Life"` `LIFE-01..06`、`"Biology"` `BIO-01..06` 共 19 个二级子方向）；
     - `skills/manufacturing/`：制造与工业工程垂类（严禁填目录外 `"制造"`，按工程实质精确映射至官方 `"Robotics"` `ROB-01..05`、`"Electronic Engineering"` `EE-01..06`、`"Chemistry"` `CHE-03/05/06`、`"芯片"` `CHIP-01..06`、`"Math"` `MTH-02/03`、`"金融"` `FIN-02`、`"Life"` `LIFE-03`；单批 `1..5` 题严格锁定同一 `domain_l1`）。
   - 本项目步骤 4 支持 `--authoring-mode goal`（冻结同级 [`GOAL.md`](GOAL.md)，Unicode 字符数控制在 `CODEX_GOAL_MAX_CHARS=4000` 内以兼容 Codex 与 AGY）；作者工作目录 `cwd` 为只读 Skill 源目录，输入清单与默认 `db_text` 附件（`input/attachments/附件N.txt`；切模/原件直通为 `input/raw/*`）位于 `delivery.json` 父目录 `<author_dir>`，唯一可写目录为 `<author_dir>/output/`。
   - `skills/legal/` 当前为 `2026.12.27.42` 三层正交精简架构（`references/01-出题前方向激活.md` → `02-出题建构与公开边界.md` / `03-实件与分层原子评分.md` → `04-出题后质检与一次直改.md`），零时长/轮次配额，严守 `>=20` 条八栏单事实二元原子 100 分判据。
   - `materials/`（存放 [`ALE专家出题指南.html`](materials/ALE专家出题指南.html)）与 `skills/<垂类>/` 完整文件集参与任务指纹计算，**严禁**在其内部新建 `README.md`、草稿、测试产物或符号链接；`来源/` 仅存立项原始 Word 与解包备份，不进入任何题目附件或交付包。
   - `scripts/office_lint.py` 与各垂类 `skills/{legal,life_science,life_health,manufacturing}/assets/office_lint.py` 均由 `scripts/cage-tools.json` 从唯一母版 `server/project-cage/python/office_lint.py` 自动同步并逐字节核验同源一致。

## 日常盲测约定（2026-12-13）

本项目后续日常盲测默认只用 **`gpt-6.1-sol / medium`**，单份材料实验先做一题。手动盲答用独立新会话，只给公开题面、输入附件及允许的起始文件，不给项目 Skill、标答、评分细则、目标分和历史结果。独立阅卷按冻结细则和实际交件判分，封分后再揭盲。记录实际模型、强度及是否复用答卷。加跑高档或双模须另有明确要求。

工作流按需选 `pilot_platform_2slots`（默认关闭红黄牌深审，直接 1 槽单模盲答）。普通直出跳过预演。单模仅作难度观察，正式双模预演显式选 `formal_platform_3slots`（默认关闭红黄牌，直接 2 槽并发双异构盲测；仅显式传 `enable_stage1_review: true` 或选 `stage1_review_only` / `formal_platform_redteam_5slots` 时才跑红黄牌）。

## 2. `<30s` 零记忆满槽流水线 SOP 与恢复路径

1. **最短官方流水线与并发规则（默认跳过非阻断可选预演）**：
   ```sh
   # 1) 默认最短官方流水线（步骤4单次第1级特权出题 -> 0槽 ale_expert_package_gate -> 第8步直交归档）
   bun run ai-distill dispatch pipeline --project <UUID> --all --skill-path <legal|life_science|life_health|manufacturing> --json
   bun run ai-distill dispatch wait --batch <BATCH_UUID> --timeout 6h --json

   # 日常盲测传 --preset pilot_platform_2slots，单独深审传 --preset stage1_review_only，正式双模传 --preset formal_platform_3slots
   bun run ai-distill dispatch pipeline --project <UUID> --all --skill-path <legal|life_science|life_health|manufacturing> --preset stage1_review_only --json

   # 2) 整批组包与跨题物理重合核验（生成 ale_expert_batch_<ID>/ + .zip）
   bun projects/ALE专家出题/scripts/batch-package.ts --project <UUID> --batch-id <BATCH_ID> --out <OUT_DIR>
   ```
2. **三路故障恢复（对标平台 §2.3 深度评测返修 & §2.4 专家评分反馈）**：
   - **仅修订评分细则 `如何验证成功` 或 `参考结果`（公开【任务名称 + 任务说明 + 具体要求 + 输入材料说明 + 输入材料 + 原始项目文件】哈希 `public_input_digest` 分毫无改）**：更新步骤 4 题包后直接跑常规 `dispatch pipeline --project <UUID> --ids <UUID,...> --json`——先秒过 0 槽 `ale_expert_package_gate`，随后 `ale_expert_platform_eval` 自动命中 `blind-cache/<public_input_digest>/<provider>__<model>__<effort>/` 中已完赛的双模型盲答产物（免重跑盲答模型），仅重跑阶段一深审与独立裁判重算 $S_1, S_2$；若步骤 4 题包本身未重出、仅在同一版本内重跑独立裁判，则使用 `dispatch pipeline --project <UUID> --ids <UUID,...> --regrade-only --json`。
   - **基建/网络偶发中断（题包未变）**：`bun run ai-distill dispatch pipeline --project <UUID> --ids <UUID,...> --reset-failed --json`（或强制重跑盲答传 `force_fresh_blind: true`）。
   - **法律交前审查与同题返修**：归档只说明本地封包成功。交官方前显式调用 `ale-legal-pre-submit-audit`，让独立审查者先只看公开字段与输入，固定判断后再补充参考件和细则。核实真实来源、授权和专家亲自实作。遇 `Minor Revision` 按 `ale-legal-surgical-patch` 核对最新受理版本，从错误前提追到全部受影响位置，保留无关成果。局部问题禁止推倒重出；在获准范围内按原题恢复、重过门禁与归档、新版独立复审。官方深评以平台回执为准。
   - **公开题面、输入材料或参考结果需彻底改向（非局部返修）**：修订方向后方可重跑 `step dispatch author_question`（产生新 `public_input_digest` 与新步骤 4 版本）。

## 3. 五道硬性状态边界（严禁越级声称达标）

1. **静态题包成稿（步骤 4 成功）**：仅表示作者产出 `ale_expert_v1` 字段、原生 `.xlsx`/`.docx` 参考成品字节与评分细则，不代表公式无错或难度合格。
2. **物理与公式门禁通过（`ale_expert_package_gate` 成功）**：证明 13 项字段非空、`≥20` 条评分总和恰为 `100`、输入/参考哈希物理隔离、《输入材料说明.txt》与 `输入材料.zip` 1:1 对齐、`参考结果/*.xlsx` 经 `office_lint.py` 实测零求值错误、含活公式且零缺失/过期 `<v>` 缓存（无 `soffice` 环境统一运行 `python3 -B <skill_dir>/assets/office_lint.py --write-cache --scrub-docprops` 一步写实缓存与清痕）。
3. **正式双模预演达标（`qualification_status=formal_platform_qualified`）**：证明零记忆阶段 1 深度评测给出 `Accept` 且核实 `参考结果` 实得 `100/100`，异构双模型（默认 `agy:gemini-4-neon` + `agy:gemini-4-hydrogen`）离线盲答经无标答独立裁判（`agy:gemini-4-neon`）二元打分满足官方可结算底线 `x < 80`（可通过 `max_mean_score` 或 `feedback_max_question_mean` 观察/收紧；`0 < S₁, S₂`、`Δ ≤ 45`）。
4. **单题直交包归档完成（步骤 8 成功）**：导出 `<task_id>/` + `<task_id>.zip` + `delivery-package.json`，可通过工作台按钮或 `workflow delivery-package download` 下载。
5. **批次组包与外部平台提交验收**：经 `batch-package.ts` 通过单批 `1..5` 题、同领域与跨题附件哈希重合 `< 50%` 校验；最终结算仍以真实专家账号提交外部 ALE 平台后的二轮出分与人工质检结果为准。
