# `projects/ALE专家出题/scripts/` 脚本职责索引

日常盲答默认 `gpt-6.1-sol / medium`，由 [预演策略](../custom-steps/README.md) 下发。`platform-runner.ts` 重评优先沿用原 `run.json` 的作答通道、模型和强度。`delivery.ts` 只对双模结果计算结算档和均分复核提示。

本目录维护 `ALE专家出题` 项目笼的确定性题包组装、OOXML 与哈希隔离核验、平台三阶段仿真运行、第 8 步单题归档与整批（`<=5` 题）交付打包脚本。

步骤 4（含 B 组）按[作者输入策略](../../../server/authoring/README.md#来源与设计输入)默认隐藏材料整理建议。核对交卷时以本次 `delivery.json`、冻结文件及明确交办为准，无需回填 `material_scope_selection`。材料可见范围与文件锁继续生效。

## 文件清单与入口

| 文件 | 职责与公开入口 | 调用场景 |
| --- | --- | --- |
| [`cage-tools.json`](cage-tools.json) | 声明将公共母版 `server/project-cage/python/office_lint.py` 原子同步至 `skill/assets/office_lint.py` | `syncProjectCageTools()` / 出题前自动校验 |
| [`contracts.ts`](contracts.ts) | 官方 `15 × 88` 二级方向目录、`ale_expert_v1` 结构与 100 分算术外壳校验、`public_input_digest` 计算及《输入材料说明.txt》/《如何验证成功.md》/《评分细则核对表.xlsx》/《平台填报字段卡.md》同源渲染器 | `verify-package.ts`、`platform-runner.ts`、`delivery.ts` |
| [`verify-package.ts`](verify-package.ts) | 展开单题包（对遗漏明文邮箱做确定性星号兜底脱敏并擦除上游 VLM OCR 英文提示幻觉与连词复读噪声，自动剥离 `output/` 与 `原始项目文件/` 冗余前缀并按申报许可对齐净化 OOXML `docProps`）、校验 `输入材料/` 与《输入材料说明.txt》 `1:1` 对齐、打包自检 `输入材料.zip`、核验跨目录二进制 SHA-256 互斥，并调用 `office_lint.py --json` 校验 `.xlsx`/`.docx` 零公式错误 | `ale_expert_package_gate`、`delivery.ts` |
| [`platform-runner.ts`](platform-runner.ts) | 执行阶段一（支持 `legacy_combined` 兼容单槽与 `redteam_spec_symmetry`［物理省略 `参考结果/`］、`redteam_dossier_facts`［附带 `office_lint_probe.json`］、`redteam_contract_dynamics`［含日期区间/合同闸门/6 类对抗 `--perturb` 与参考 `100/100`］、`buyer_checklist_precheck`［隔离核销清单］五视角；严格对齐买方《ALE专家出题指南》、法律/生命科学垂类真人质检专项、许可/`docProps` 配对、`--audit-inputs`/`--verify-cn-codes` 与可选阶段 2.5 共同 0 分仲裁）与阶段二（双模型离线零剧透盲测作答 + `blind-cache/` 复用 + 无标答自足二元盲评；自动推断 AGY/Codex `graderProvider`，`timeoutMinutes === 0` 全链路不设硬超时） | `ale_expert_platform_eval` / `--stage1-dir` CLI |
| [`pre-seal-refiner.ts`](pre-seal-refiner.ts) | 步骤 4 封包前内置 3 路零清单并行红队预审与原位修补收敛器（每轮并行跑 `spec`/`facts`/`dynamics` 三视角 `DEFAULT_REQUIRED_CONSECUTIVE_ACCEPTS = 1`；上限 `6` 轮） | `AuthoringPlan.post_draft_refine` |
| [`archive.ts`](archive.ts) | 第 8 步归档前置准备钩子：经 `server/project-cage/archive-helper.ts` 校验冻结来源、零符号链接 `staged/tasks/<task_id>` 绑定及当前 `source_digest` 有效 `verified_sub_run_keys` 白名单 | `server/publishing/project-delivery.ts` |
| [`delivery.ts`](delivery.ts) | 第 8 步归档子进程与单题离线构建 CLI：按白名单同步回执输出 `<task_id>/` + `<task_id>.zip`（含 `质检与难度实测回执/双模型难度对账单.json`），并同步导出零内部回执的纯净外部网页填报包 `<task_id>_网页直交包/` + `<task_id>_网页直交包.zip`、`delivery-package.json` 与 `交付验收报告_<task_id>.md` | 第 8 步归档 / `--from-draft` CLI |
| [`batch-package.ts`](batch-package.ts) | 整批（`1–5` 题）打包 CLI：核验同一一级领域、二级子方向与任务名不重复、阶段一/二达标回执（官方 `<80`，默认内控 `<60`；支持显式 `--allow-stage1-yellow-waiver` 仅豁免 0 红牌阶段一黄牌而仍严卡阶段二盲测）、跨题输入 SHA 重合 `<50%`、参考结果零重合、同源分组 `<=2`，输出 `专家批次总览表.xlsx`、`manifest.json`、`checksums.sha256` 与 `ale_expert_batch_<id>.zip` | 整批验收交付 |

- [check-author-draft.ts](check-author-draft.ts) 是 Step 4 作者沙盒内的本地前置确定性诊断入口：除核对正式题包 13 字段外壳与顶层细则 1:1 分值对账外，还会核对挂载 `input.json` 的 `raw_files`（或 `input/raw`；默认 `db_text` 模式下无 `raw_files` 则按 `materials[].path` basename 如 `附件1.txt`）文件名 1:1 对齐、中文任务日文假名编码越界拦截，并解码内嵌 Base64 成品调用沙盒内 `office_lint.py --audit-inputs --verify-cn-codes` 核验公式缓存、生成器元数据清痕、输入格扇出、18 位国标证号校验位、离线 v1 不兼容 `TEXT()` 公式及表头跨列合并吞列名问题，成功返回 0，失败输出具体物理坐标。
- [pre-seal-refiner.ts](pre-seal-refiner.ts) 是 `ALE专家出题` 在步骤 4 封包入库前挂载的内置「零记忆独立阶段一预审 → 同沙盒原位脚本修补」收敛器（由 `server/lifecycle/projects/ale-expert.ts` 注册为 `AuthoringPlan.post_draft_refine`）：零接触盲测信息，前 2 轮要求**连续 `2` 轮互不共享上下文的零记忆独立复核**均达 `Accept (100/100, 0红0黄)` 方予封包；第 `3` 轮起（默认上限 `6` 轮防无限过修退化）支持在 `0红 + <=1黄 + 100/100` 且连续 `2` 轮复核稳定后收敛封包；任一未过轮次即刻将已解包的 `参考结果/`、`result.json` 与 `stage1_pre_audit.json` 挂载回同模型出题器执行原位外科手术式修补，终止边界漏网与跨轮推倒重来。

### Office 工具版本与回放

原生 package gate 从所选出题尝试的冻结文件清单匹配受管 v2 的 SHA-256。没有 v2 标记的旧题沿用 v1。命中后在 `task_submission.json` 和 gate 回执写入 `office_tool_version: v2`。深审、独立评分核对项目内受管脚本的 SHA 后挂为 `office_lint.py`，盲答不挂。归档以同一作者尝试复验题包，并交叉核对当前允许归档的深审及评分回执的版本。发生不匹配时停止归档。离线 `--from-draft` 带 `--staged-task-dir` 时用 staged 版本，其可信来源需另行核对。清单与历史兼容逻辑见 [office-tool.ts](office-tool.ts)。
