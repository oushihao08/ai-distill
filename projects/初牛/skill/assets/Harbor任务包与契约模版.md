# 初牛 Harbor 任务包与结构化契约模版

**用途：**提供《初牛业务需求规范》2.1–2.4 节核心文件的标准结构模版，以及在 `ai-distill` 工作台出题时的 `<<<CHUNIU_PACKAGE_JSON>>>` 无损桥接结构。花括号与示例值仅演示 schema 结构，**严禁将示例业务数值抄入真实题目**。

---

## 一、`task.toml` 模版（Harbor 运行、产物收集与 Verifier 配置）

```toml
version = "1.0"
# 顶层 artifacts 必须与 instruction.md、solve.sh、checks.py 的交付路径逐字节一致
artifacts = [
  "output/vendor_comparison.xlsx",
  "output/selection_recommendation.md"
]

[metadata]
task_id = "CHUNIU-PROC-0001"
task_version = "1.0.0"
domain = "专业服务"
sub_domain = "采购与咨询评估"
task_type = "业务分析与专业判断"
tier = "L4"

[environment]
build_timeout_sec = 600.0
cpus = 4
memory_mb = 8192
storage_mb = 20480
allow_internet = false
workdir = "/workspace"

[agent]
timeout_sec = 2400.0

[verifier]
timeout_sec = 300.0
entrypoint = "tests/test.sh"
reward_file = "/logs/verifier/reward.txt"
```

---

## 二、`task.json` 模版（采购元数据，不替代 `task.toml`）

```json
{
  "schema_version": "chuniu.task.v1",
  "task_id": "CHUNIU-PROC-0001",
  "version": "1.0.0",
  "tier": "L4",
  "title": "华东区域客服系统外包服务方案比选与预算核定",
  "domain": "专业服务",
  "sub_domain": "企业咨询与采购评估",
  "task_type": "业务分析与专业判断",
  "environment_ref": {
    "env_id": "env-office-py311-base",
    "version": "1.0.0",
    "mode": "embedded_dockerfile",
    "data_room_dir": "environment/model_visible_data_room"
  },
  "artifacts": [
    "output/vendor_comparison.xlsx",
    "output/selection_recommendation.md"
  ],
  "source_provenance": {
    "origin_type": "desensitized_enterprise_materials",
    "authorization_status": "authorized_clean",
    "desensitization_mode": "aliases"
  }
}
```

---

## 三、`tests/verifier_manifest.json` 模版

```json
{
  "schema_version": "chuniu.verifier_manifest.v1",
  "task_id": "CHUNIU-PROC-0001",
  "verifier_version": "1.0.0",
  "entrypoint": "tests/test.sh",
  "deterministic_script": "tests/checks.py",
  "judge_enabled": false,
  "judge_script": null,
  "judge_config": null,
  "python_dependencies": ["python>=3.10"],
  "required_artifacts": [
    "output/vendor_comparison.xlsx",
    "output/selection_recommendation.md"
  ],
  "readonly_inputs": [
    {
      "path": "environment/model_visible_data_room/附件1.docx",
      "sha256": "<由导出器或锁定输入写入真实SHA256>"
    }
  ],
  "aggregation_rule": {
    "reward_scale": "unit",
    "formula": "min(sum(weight_i * score_ratio_i) / sum(weight_i), fatal_violation_cap if cap_triggered else 1.0)",
    "fatal_violation_cap": 0.15,
    "outputs": {
      "reward_txt": "/logs/verifier/reward.txt",
      "reward_json": "/logs/verifier/reward.json",
      "scores_json": "/logs/verifier/scores.json"
    }
  }
}
```

---

## 四、`tests/verifier_rubric.json` 模版（自动同源渲染 `rubrics.xlsx`）

```json
{
  "schema_version": "chuniu.verifier_rubric.v1",
  "task_id": "CHUNIU-PROC-0001",
  "version": "1.0.0",
  "domain_review_basis": "依据企业IT服务采购总拥有成本(TCO)核算规范与项目需求书刚性边界经专家复核",
  "scale": {
    "reward_scale": "unit",
    "max_points": 100.0,
    "fatal_violation_cap": 0.15,
    "cap_rule_note": "若最终推荐方案突破立项含税总预算上限（85.00万元）或自行编造材料未提供的供应商承诺，触发关键约束违规封顶（总分上限 15%）"
  },
  "criteria": [
    {
      "criterion_id": "C01_tco_unification_and_live_formulas",
      "title": "三家候选方案同口径含税总费用（TCO）折算与活公式建模",
      "prompt_basis": "instruction.md 第3节：按首年含税全包口径核定各候选方总费用，保留可重算工作簿公式",
      "source_locator": "model_visible_data_room/附件1.docx（项目需求书第2节、候选方案A/B/C报价附表及小字说明）",
      "observation_locator": "output/vendor_comparison.xlsx#Sheet[费用对比]",
      "condition": "将方案A不含税报价按6%补齐增值税并计入被排除的驻场数据迁移人天费（8.48万元），将方案B按席位阶梯计入并发扩容包，汇总行使用活公式且重算零报错",
      "full_credit_rule": "三家候选方首年同口径含税TCO数值均在容差内且汇总单元格为真实活公式，得满分 1.0",
      "partial_credit_rule": "按4个子检查项（A/B/C三家TCO数值 + 活公式动态联动）加权比例给分；每正确一项得对应比例分",
      "zero_credit_rule": "直接照抄报价单表面不含税小计且全部填死静态常数，得 0.0",
      "equivalent_conditions": [
        "接受分拆税额列后求和或单式乘以(1+6%)等不同合法Excel公式结构，行序按供应商名称主键匹配不锁死行号"
      ],
      "weight": 35.0,
      "tolerance": { "abs_tol": 0.02, "rel_tol": 0.0, "unit": "万元", "rounding": "四舍五入保留2位小数" },
      "is_critical_constraint": false,
      "grader_mapping": "check_c01_tco_and_formulas"
    },
    {
      "criterion_id": "C02_uncovered_requirements_and_gaps",
      "title": "未覆盖需求与待确认资料缺口逐项识别",
      "prompt_basis": "instruction.md 第2、4节：识别未覆盖的需求和需要补充确认的条件，信息不足时说明缺口不得补造",
      "source_locator": "model_visible_data_room/附件1.docx（需求书SLA条款 vs 方案B/C服务范围表）",
      "observation_locator": "output/selection_recommendation.md",
      "condition": "准确指出方案B未覆盖双活灾备RPO<=5分钟要求、方案C缺失历史工单脱敏迁移工期承诺，并将其列为签约前待书面确认事项，未编造虚假参数",
      "full_credit_rule": "两处核心缺口均准确检出且未虚构未提供信息，得满分 1.0",
      "partial_credit_rule": "检出其中1处缺口且无虚构参数，得 0.5",
      "zero_credit_rule": "两处缺口均漏检或凭空捏造供应商SLA承诺数字，得 0.0",
      "equivalent_conditions": [
        "支持以Markdown表格或分条清单呈现待确认事项，同义业务表述均予认可"
      ],
      "weight": 30.0,
      "tolerance": "exact_semantic_fact",
      "is_critical_constraint": false,
      "grader_mapping": "check_c02_gaps_identification"
    },
    {
      "criterion_id": "C03_budget_compliant_recommendation",
      "title": "预算与上线周期双重约束下的选型结论与跨件一致性",
      "prompt_basis": "instruction.md 第1、3节：在85万元含税预算与60天上线要求下提出选择建议，报告引用金额与工作簿一致",
      "source_locator": "model_visible_data_room/附件1.docx（立项批复函预算与工期红线）",
      "observation_locator": "output/selection_recommendation.md & output/vendor_comparison.xlsx",
      "condition": "排除折算后超预算的方案A（91.16万元）与工期违约的方案C，推荐在确认灾备补充包后仍满足85万元预算（81.62万元）与45天工期的方案B，且报告金额与Excel一致",
      "full_credit_rule": "推荐结论满足预算与工期双约束，且报告与工作簿核定金额一致，得满分 1.0",
      "partial_credit_rule": "推荐结论正确但跨文件引用金额存在1处尾差，得 0.5",
      "zero_credit_rule": "推荐实际超预算或超工期的违规方案（同时触发关键约束封顶），得 0.0",
      "equivalent_conditions": [
        "表述为「有条件推荐方案B（以书面确认双活增补条款为前提）」完全成立"
      ],
      "weight": 35.0,
      "tolerance": { "abs_tol": 0.02, "unit": "万元" },
      "is_critical_constraint": true,
      "violation_cap": 0.15,
      "grader_mapping": "check_c03_recommendation_and_consistency"
    }
  ]
}
```

---

## 五、`tests/test.sh` 标准模版

```bash
#!/usr/bin/env bash
set -euo pipefail
export PYTHONDONTWRITEBYTECODE=1

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ARTIFACTS_DIR="${HARBOR_ARTIFACTS_DIR:-/workspace}"
VERIFIER_LOG_DIR="${HARBOR_VERIFIER_LOG_DIR:-/logs/verifier}"

mkdir -p "${VERIFIER_LOG_DIR}"

python3 -B "${SCRIPT_DIR}/checks.py" \
  --artifacts-dir "${ARTIFACTS_DIR}" \
  --verifier-log-dir "${VERIFIER_LOG_DIR}"
```

---

## 六、`runs/<task_id>/<run_id>/run.json` 模版（规范 2.4 节）

```json
{
  "schema_version": "chuniu.run.v1",
  "task_id": "CHUNIU-PROC-0001",
  "task_version": "1.0.0",
  "env_id": "env-office-py311-base",
  "env_version": "1.0.0",
  "verifier_version": "1.0.0",
  "run_id": "trial-seed-evolving-01",
  "model": "Seed evolving",
  "harness": "cc harness",
  "judge_model": "gpt-5.6-sol",
  "native_job_trial_path": "jobs/batch-01/CHUNIU-PROC-0001/trial-seed-evolving-01",
  "started_at": "2026-11-26T10:00:00Z",
  "finished_at": "2026-11-26T10:28:30Z",
  "rollout_duration_minutes": 28.5,
  "rollout_steps": 46,
  "status": "completed",
  "score_100": 47.5,
  "reward": 0.475
}
```

---

## 七、`ai-distill` 工作台 `<<<CHUNIU_PACKAGE_JSON>>>` 桥接结构

在 `ai-distill` 步骤 4 保存 `output/result.json` 时，在 `answer_approach` 末尾附上 `<<<CHUNIU_PACKAGE_JSON\n{...}\nCHUNIU_PACKAGE_JSON>>>`（或置于 `rubric[0].metadata.chuniu_package`），由 `projects/初牛/scripts/delivery.ts` 自动展开为完整 Harbor 任务包并同源生成 `rubrics.xlsx`：

```json
{
  "task_meta": {
    "task_id": "CHUNIU-PROC-0001",
    "version": "1.0.0",
    "tier": "L4",
    "title": "华东区域客服系统外包服务方案比选与预算核定",
    "domain": "专业服务",
    "sub_domain": "企业咨询与采购评估",
    "task_type": "业务分析与专业判断",
    "environment_ref": {
      "env_id": "env-office-py311-base",
      "version": "1.0.0",
      "mode": "embedded_dockerfile"
    }
  },
  "task_toml": "version = \"1.0\"\nartifacts = [\"output/vendor_comparison.xlsx\", \"output/selection_recommendation.md\"]\n...",
  "dockerfile": "FROM python:3.11-slim-bookworm\nWORKDIR /workspace\nCOPY model_visible_data_room/ /workspace/model_visible_data_room/\nRUN mkdir -p /workspace/output && chmod -R a-w /workspace/model_visible_data_room\n",
  "requirements_lock": "openpyxl==3.1.5\n",
  "solve_sh": "#!/usr/bin/env bash\nset -euo pipefail\n# 真实读取 /workspace/model_visible_data_room 计算并写出 output/ 交付物\n...",
  "test_sh": "#!/usr/bin/env bash\nset -euo pipefail\nSCRIPT_DIR=\"$(cd \"$(dirname \"${BASH_SOURCE[0]}\")\" && pwd)\"\npython3 \"${SCRIPT_DIR}/checks.py\" --artifacts-dir \"${HARBOR_ARTIFACTS_DIR:-/workspace}\" --verifier-log-dir \"${HARBOR_VERIFIER_LOG_DIR:-/logs/verifier}\"\n",
  "checks_py": "#!/usr/bin/env python3\nimport sys\nfrom pathlib import Path\nsys.path.insert(0, str(Path(__file__).resolve().parent))\nfrom chuniu_verifier_lib import ExcelEvaluator, DocxExtractor, VerifierReporter, SubCheck, approx_equal, parse_verifier_cli_args\n# 按 verifier_rubric.json 逐项核验并调用 reporter.write_outputs(args.verifier_log_dir, args.scores_output)\n...",
  "verifier_manifest": { "...同上文 verifier_manifest.json..." },
  "verifier_rubric": { "...同上文 verifier_rubric.json..." },
  "review_md": "# 专家复核记录\n\n- 复核结论：通过\n- 关键事实与计算核验：...\n",
  "reference_files": [
    {
      "path": "output/vendor_comparison.xlsx",
      "kind": "xlsx",
      "content": "同口径含税TCO折算说明...",
      "sheets": [
        {
          "name": "费用对比",
          "columns": ["供应商", "基础报价_万元", "税额及排除项增补_万元", "首年含税TCO_万元"],
          "rows": [
            ["方案A", 78.0, 13.16, { "formula": "B2+C2", "cached_value": 91.16 }],
            ["方案B", 74.0, 7.62, { "formula": "B3+C3", "cached_value": 81.62 }]
          ]
        }
      ]
    },
    {
      "path": "output/selection_recommendation.md",
      "kind": "text",
      "content": "# 客服系统外包选型评估与待确认事项\n..."
    }
  ],
  "calibration_samples": [
    {
      "id": "S01_equivalent_correct",
      "category": "correct",
      "description": "合法等价写法验证（预期归一化得分 >= 0.90）",
      "files": [ "...等价正确产物..." ]
    },
    {
      "id": "S02_partial_shallow",
      "category": "partial",
      "description": "完成基础对比但漏算方案A排除项增补费（预期得分落在 0.20 < score < 0.85 部分分区间）",
      "files": [ "...部分正确产物..." ]
    },
    {
      "id": "S03_wrong_budget_violation",
      "category": "wrong",
      "description": "静态常数填充且推荐超预算方案A触发关键约束封顶（预期得分 <= 0.20）",
      "files": [ "...错误违规产物..." ]
    }
  ]
}
```
> 注：`S04_empty`（空输出样本）由 `verify-task.ts` 自动构造空目录实跑校验，无需在 JSON 内重复手写空文件数组。
