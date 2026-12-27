# `projects/ALE专家出题/custom-steps/` 定制步骤说明

本目录定义 `ALE专家出题`（`project_key === "ALE专家出题"`）专属的三道隔离定制步骤，经 [`server/custom-steps/index.ts`](../../../server/custom-steps/index.ts) 白名单注册。

## 步骤拓扑与并发槽位规则

| 顺序 | `step_key` | 模式与通道 | 槽位占用 | 核心门禁与恢复路径 |
| --- | --- | --- | --- | --- |
| 1（`before:4`） | `ale_expert_pre_authoring_lock` | `inline_before_gate` / `internal` | `0` | 核验 `skills/*/assets/office_lint.py` 无漂移，执行同源未遮蔽邮箱星号兜底脱敏，**默认 `defaultInputMode: 'db_text'` 直读数据库材料包（`附件N.txt`，与豆包一致，不渲染 `input/raw/` 碎片 `.docx`）**；原件期次自动 `raw_passthrough`，并支持 `authoring_direction` 显式 `[input_mode=db_text|combined_docx|prepared_docx|prepared_pdf_hybrid|image_pdf]` 按题灵活切换 |
| 2（`after:4, order:1`） | `ale_expert_package_gate` | `queued_single` / `internal` | `0` | 展开 `staged/tasks/<task_id>/`（含同源未遮蔽邮箱星号兜底脱敏），核验 13 字段、`>=20` 项 8 字段总分 `=== 100`、《输入材料说明.txt》 `1:1` 对齐、`输入材料.zip`、SHA-256 隔离与 `office_lint.py` 零公式报错 |
| 3（`after:4, order:2`） | `ale_expert_platform_eval` | `queued_subruns` / `agent` | 可选，不阻断第 8 步。**默认关闭阶段一红黄牌深审与参考 100 分门禁**，直接盲测：默认 `pilot_platform_2slots` 用 `gpt-6.1-sol / medium` 1 槽单模盲答、独立判分。 | `formal_platform_3slots` 默认 2 槽直跑双异构盲测（显式传 `enable_stage1_review: true` 才额外开启 Stage1）。`stage1_review_only` 显式只跑红黄牌深审。`formal_platform_redteam_5slots` 显式三路红队后双模。双模可开启 `audit_consensus_zero` 追加仲裁。 |

直出跳过预演。新单模任务在深审配置中冻结 `pilot_solver_effort`，续排时独立于深审的 high。旧深审按历史档位接续。`model_1` 和 `reasoning_effort` 可显式覆盖。单模通过仅记 `sampling_qualified`。未指定预设但指定第二模型、共同反馈阈值或共同零分仲裁时使用正式双模，默认 neon + hydrogen，按 `x < 80`、单分非零、分差不超过 45 核验。

## 缓存与最短恢复边界

- **盲测公开输入寻址缓存（`blind-cache/`）**：当仅修订《如何验证成功.md》（`rubric_items`）或 `参考结果/` 而公开输入（完整 `instruction.md`［含任务名称、软件环境/OS、任务说明、具体要求］+《输入材料说明.txt》SHA-256 + `输入材料/` SHA-256 + `原始项目文件/` SHA-256）未变时，`public_input_digest`（`ale_expert_public_input_v2`）保持不变，重跑 `ale_expert_platform_eval` 自动按 `public_input_digest + provider + model + effort` 秒级复用已完赛的盲测交付物并仅重跑阶段一与无标答独立 Grader（传入 `force_fresh_blind: true` 或仅传 `--reset-failed` 时强制重跑盲测；显式传入 `force_fresh_blind: false` 时即便伴随 `reset_failed: true` 仍复用 `blind-cache`；阶段一/二/二点五均支持按模型名前缀自动推断 `agy` 通道）。
- **零盲答秒级重评（`--regrade-only`）**：对当前已保存盲测产物直接重跑独立二元盲评裁判。

### 下一轮作者可用的实测反馈

正式评测取到同一工作流、同一来源摘要、同一题包版本的两份异构模型真实评分后，终态 `summary.author_feedback` 带两份原分、模型/裁判名、均分、共同获分项的原始判据名称和分值、两位裁判各自记录的答卷证据与给分理由。参考深审的原分、失分项另列在 `reference_review`。这些字段仅复述当轮回执；跨轮稳定性由作者对照各轮案卷、答卷和评分判定。

失败终态还将相同对象存入 `repair_evaluation.notes`（JSON 字符串），沿既有同来源摘要的返修诊断随下一次出题注入作者（保留完整阶段一缺陷与未满分评分项证据，并按盲测均分高低分流给出「去剧透收紧公开题面」或「保住零剧透题面边界、仅修参考解与细则」的归层隔离指引）。通过题在终态汇总提供同一份证据，跨轮实验接续时由调度方带入下一轮创作输入。旧回执没有逐项通过证据、两份评分版本不符、缺作答或未正常完赛时不生成共同得分清单。评测摘要和作者反馈均不进入盲答公开输入。

实验可在定制步骤选项传 `feedback_max_question_mean: 40`，仅在实际双模型均分严格大于 40 时提示作者；恰为 40 时满足该观察目标。`max_mean_score` 默认对齐官方不拒收死线 `80`（传值可按需收紧）。四个材料包的整轮均分由实验调度汇总。
