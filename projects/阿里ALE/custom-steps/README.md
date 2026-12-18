<!-- 文件职责：说明 ALE 项目专属定制步骤的职责、锚点顺序、Harbor 1.0 + ALE 2.0 交付就绪门控、formal_5 双容器并发标定状态机与隔离边界。 -->
# ALE 专属定制步骤（`projects/阿里ALE/custom-steps`）

面向 ALE 项目维护者与工作台定制步骤调度层。本目录封装仅对主项目 `阿里ALE`（持久化 `project_key = "ALE"`，同时兼容 `parent_name = "阿里ALE" | "ALE"`）生效的三道出题前后专属步骤，通过 `server/custom-steps/index.ts` 显式白名单注册，严格对齐 [`../materials/ALE数据交付标准.md`](../materials/ALE数据交付标准.md) 与 [`../ALE交付包格式说明书.md`](../ALE交付包格式说明书.md)，不导入其他项目目录，也不影响豆包或 Work 项目。通用定制步骤契约以 `server/custom-steps/contract.ts`（`MAX_ALLOWED_PARALLEL_SUBRUNS = 12`）与 `server/custom-steps/jobs.ts` 为唯一权威来源。

本地标定默认 `gpt-6.3-astra medium`。订单方案 B 指定 `gpt-6.1-sol high/xhigh`，交付前按买方确认配置另核。旧轨迹重评须显式提供原模型和档位，保持冻结输入一致。

## 步骤与锚点清单

| `step_key` | 锚点位置 | 运行模式与通道 | 职责与门控 |
| --- | --- | --- | --- |
| `ale_pre_authoring_lock` | `before` 步骤 `4`（`#1`） | `inline_before_gate`（`internal`，0 槽位） | 委托共用 `server/project-cage/pre-authoring-lock.ts` 核验 `ale_grader_lib.py` 多副本零漂移与来源材料非空：① 默认按整理文书标题逐份生成确定性 `001-<整理标题>.docx`（`prepared_docx`）；② 方向显式声明 `[input_mode=prepared_pdf_hybrid]` 或 `[input_mode=image_pdf]` 时编译锁定合册混合卷 `案卷材料_第XX册.pdf` 或去留白图像 `<文书名>.pdf`；③ 原件直通模式（`raw_passthrough` / 未整理原文）锁定 `environment/data/<原文件名>`；④ 无分册或显式 `[input_mode=combined_docx]` 锁定 `environment/data/附件N.docx` |
| `ale_verify_gate` | `after` 步骤 `4`（`#1`） | `queued_single`（`internal`，0 Agent 槽） | 委托共用 `server/project-cage/staged-lifecycle.ts` 管理 `staged/` 失败清场与 `.source-digest.json` 签发，严格遵循“代码只校验确定性外壳与物理事实，严禁越界审内容”：展开沙盒暂存题包（含 `solution/reference_output/` 清洁产物），校验 JSON/TOML 语法与字段类型、SHA-256 输入冻结、真值目录隔离、容器 `USER root` → `USER user` / `requirements.lock` / 离线 `.whl` 实体存在性（`auditOrderV2DeliveryReadiness`），并实跑 `B01`/`B02`/`B03`/`B03_AUTO` 动态基线与变体进程判分；阻断步骤 `8` 归档（不可跳过） |
| `ale_calibrate_8plus1` | `after` 步骤 `4`（`#2`） | `queued_subruns`（`agent`，严格 1 Agent = 1 槽位，`max_parallel_subruns = 12`） | **注：`ale_calibrate_8plus1` 仅为兼容历史数据库记录保留的持久化 `step_key`，旧版 v1 本机多路标定与 `formal_5plus1`/`sample_3plus1` 对照采集已退役下线（历史入参自动归一为 `formal_5`/`sample_3`）**。当前活跃预设：默认 **`formal_5`**（`gpt-6.3-astra` + `reasoning_effort = "medium"`，5 路标定 = **5 槽单波齐发**，经 `order-v2-calibrate.ts` 离线双容器 + MCP 工具 `ale_container/run_shell` 与 `server/agent/runAgent()` 调度）与 **`sample_3`**（3 路快速抽测 = **3 槽单波齐发**）；具备标定前 0 Token 双容器单飞冒烟（含 `empty_reward == 0`、`3/3` 参考解验证与专业软件验证/移除测试）、全组完赛屏障、买方 5 项定量门控精确对账（与 `recompute_metrics.py` 公式 1:1 一致）、数学必败态同组在途 `AbortController` 强杀、`trajectories/run_001..run_005` + **9 份 `evidence/*.json`** 生成与 `regrade_only` 离线秒级重评；阻断步骤 `8` 自包含 `<taskId>/` + `<taskId>.zip` 归档（支持显式 `pilot_skip_optional` 试包豁免） |

## 关键门控与 Harbor 1.0 + ALE 2.0 单波并发标定状态机

### 1. `ale_verify_gate` 确定性外壳校验与进程判分验算（严禁内容启发式拦截）

除 `materializeAleTaskFromDraft(..., executeDynamic: true)` 执行文件完整性、UTF-8/LF、可执行权限、隔离边界及 `B01`（精确 `1.0`）/`B02`（`0.0`）/变体进程判分验算外，`verify-gate.ts` 仅执行两项纯物理/结构检查（不再做反引号字段计数、文风正则或 `is_key_gate` 比例限制）：

- **Order v2 容器与离线依赖物理就绪检查（`auditOrderV2DeliveryReadiness`）**：核验 `environment/Dockerfile` 显式声明 `USER root` → `USER user`、`environment/requirements.lock` 非空存在，且当 `Dockerfile`/`solve.sh` 引用离线 wheels 时 `environment/wheels/*.whl` 实体文件存在。
- **Rubric 非空结构统计（`auditAleRubricGateBalance`）**：核验 `tests/rubric.json` 中 `criteria` 非空且正权重总和 `> 0`，输出机械统计信息供日志留存。

原始门禁结果保留失败项和进程回执。`buildAleVerifyRepairEvaluation()` 返回 `null`，返修层由 Agent 对同版材料、评分器及运行证据判断。

### 2. `ale_calibrate_8plus1` 的单波满槽并发铁律与状态机转移

`resolveAleCalibrationPolicy()` 与纯状态机 `planAleCalibrationSubRuns()` 控制子任务规划：

- **单波满槽并发铁律（严禁分波挤牙膏）**：
  - **`formal_5`（默认，`gpt-6.3-astra` + `reasoning_effort = "medium"`）**：首轮直接原子入队并全并发启动 `cal_run_01..05` 共 **`5` 个槽位**（映射输出 `trajectories/run_001..run_005`，`default_parallel_slots = 5`，过 `1–3/5`，`strict_reward_one = true`），**严禁先跑 3 个再跑 2 个或调小 `max_parallel_subruns < 5`**。
  - **`sample_3`（快速抽测）**：首轮原子齐发 `cal_run_01..03` 共 **`3` 个槽位**（`default_parallel_slots = 3`，过 `1–2/3`）。
  - **历史 `5+1` / `3+1` 退役与自动归一**：历史保存或外部传入的 `formal_5plus1` 自动归一为 `formal_5`（`5` 槽，`0` 路 `gpt-5.6-sol` 对照），`sample_3plus1` 自动归一为 `sample_3`（`3` 槽），不再生成 `demo_run_*` 或因对照失败阻断步骤 `8`（仅内部调试显式传 `enable_legacy_control_run: true` 时保留历史对照分支供回归单测使用）。
- **标定前 0 Token 单飞双容器冒烟与软件门禁**：按 `--platform linux/amd64 --network=none --pull=false` 离线构建 Agent 镜像与 Verifier 镜像（禁用静默回退 `ubuntu:22.04`）成功后，单飞执行空提交 `reward == 0`、全新提交目录 `3/3` 次 `/solution/solve.sh` → Verifier `reward == 1` 及 `task_card.software[]` 验证与移除负测试，将真实镜像摘要与验证证据落盘至 `images.json`、`evidence/preflight.json` 与 `evidence/software_gate.json`。
- **状态边界、数学必败在途强杀、买方定量门控与 9 份证据落盘**：
  - **基建故障中止**：任一子任务发生真实环境/CLI 异常（排除 `'同组早停联动取消'`）时，立即返回 `early_stop_failed` 且 `cancel_waiting_sub_runs: true`。
  - **数学必败态同组在途 `AbortController` 强杀**：按 `workflow_id:source_digest` 跟踪在途子运行，一旦进入数学 100% 必败态（① `calPassCount > max_pass` 如 `4/4` 过易；② `≥3/5` 超时判 `unmeasured`；③ 显式开启 `early_stop_impossible` 且剩余全过亦 `< min_pass`），立即 `abort()` 其余在途容器并撤掉排队项；**`formal_5` 在 `0/4` 时绝不强杀第 5 路**（保留 `1/5` 合法达标机会）。
  - **买方 5 项定量门控精确对账（与 `recompute_metrics.py` 1:1 一致）**：5 路完赛后强制核验 `avg_tool_calls >= 10`、`avg_trajectory_tokens >= 128,000`（`cl100k_base` 可观测文本 Token）、声明专业软件时 `avg_professional_software_calls >= 5`、每款声明专业软件在 5 次中至少调用 1 次、至少 1 次满分运行调用全部已声明专业软件，通过后同步合成全部 **9 份 `evidence/*.json`**；不达标按实测指标返回失败；自动返修评价生成函数返回 `null`，不从计数推断语义根因。
- **离线秒级重评与返修诊断**：传入 `regrade_only: true` 时复用沙盒已存提交产物在隔离 Verifier 环境重跑判分并重算 `reward.txt` / `metrics.json` 与 `evidence/*.json`（0 模型调用）；`buildAleCalibrationRepairEvaluation()` 保留兼容入口并返回 `null`；失败原因由 Agent 阅读同版题包与实际轨迹判断。

完整观测任务可在派发 `options` 中显式设置 `complete_all_subruns: true`。规划器与在途取消逻辑会等待全部 `calibration_runs` 返回有效观测，再按原通过数范围、超时上限和定量指标裁决。`formal_5` 仍为 5 槽、通过 1–3 次，单路超时、真实基建故障和用户取消照常处理。此选项默认关闭，任务创建时冻结到各子运行配置，旧任务沿用原早停行为。

## 文件说明与维护边界

| 文件 | 职责与公开入口 |
| --- | --- |
| `index.ts` | 导出 `ALE_PROJECT_KEY`、`ALE_CUSTOM_STEPS` 与 `registerAleCustomSteps()`，声明三道定制步骤的锚点、通道与并发上限 |
| `pre-authoring-lock.ts` | 实现 `runAlePreAuthoringLock()`，出题前校验 `ale_grader_lib.py` 同步并冻结 `environment/data/` 输入映射与 SHA-256 |
| `verify-gate.ts` | 实现 `executeAleVerifyGate()`、`prepareStagedMaterialsForAleDraft()`、`auditAleRubricGateBalance()` 与 `buildAleVerifyRepairEvaluation()` |
| `calibrate-8plus1.ts` | 实现 `resolveAleCalibrationPolicy()`、`planAleCalibrationSubRuns()`、`executeAleCalibrationSubRun()` 与 `buildAleCalibrationRepairEvaluation()`，统一委托 `../scripts/order-v2-calibrate.ts`（底层经 `server/agent/runAgent()` + MCP `ale_container/run_shell` 调度）完成离线双容器执行与秒级重评 |
| `custom-steps.test.ts` | 覆盖前置输入锁、确定性物理就绪校验、`formal_5`/`sample_3` 并发规划、历史 `5+1`/`3+1` 自动归一、早停撤单、完整五路观测与不生成自动返修评价的回归 |

- 所有运行时产物仅写入经 `realpath` 校验的 `.storage/<workflow_id>/custom-steps/ALE/` 沙盒目录，严禁写入 `projects/阿里ALE/skill/`、`projects/阿里ALE/skills/`、`projects/阿里ALE/materials/` 或跨项目引用。
