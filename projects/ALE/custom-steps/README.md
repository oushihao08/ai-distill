<!-- 文件职责：说明 ALE 项目专属定制步骤的职责、锚点顺序、防剧透/M10 门控、Order v2 5+1 单波并发标定状态机与隔离边界。 -->
# ALE 专属定制步骤（`projects/ALE/custom-steps`）

面向 ALE 项目维护者与工作台定制步骤调度层。本目录封装仅对主项目 `ALE` 生效的三道出题前后专属步骤，通过 `server/custom-steps/index.ts` 显式白名单注册，不导入其他项目目录，也不影响豆包或 Work 项目。通用定制步骤契约以 `server/custom-steps/contract.ts`（`MAX_ALLOWED_PARALLEL_SUBRUNS = 12`）与 `server/custom-steps/jobs.ts` 为唯一权威来源。

## 步骤与锚点清单

| `step_key` | 锚点位置 | 运行模式与通道 | 职责与门控 |
| --- | --- | --- | --- |
| `ale_pre_authoring_lock` | `before` 步骤 `4`（`#1`） | `inline_before_gate`（`internal`，0 槽位） | 出题派发前校验来源材料非空：脱敏案卷模式计算确定性 DOCX 二进制指纹并锁定 `environment/input/附件N.docx`；原件直通模式（`raw_passthrough`）按原文件名与二进制 SHA-256 直接锁定 `environment/input/<原文件名>`，写入冻结元数据 `custom_before_gates` |
| `ale_verify_gate` | `after` 步骤 `4`（`#1`） | `queued_single`（`internal`，0 Agent 槽） | 展开沙盒 `staged/tasks/<task_id>/` 预备包，实跑 `B01`/`B02`/`B03` 动态基线与 `M01`–`M09` 单因子反例，并执行 **Rubric 70/30 关键门控平衡审计**、**`instruction.md` 防剧透宽表拦截**与 **`M10` 表层诱饵反例（`shallow_decoy_trap`）检查**；阻断步骤 `8` 归档（不可跳过） |
| `ale_calibrate_8plus1` | `after` 步骤 `4`（`#2`） | `queued_subruns`（`agent`，严格 1 Agent = 1 槽位，`max_parallel_subruns = 12`） | **注：`ale_calibrate_8plus1` 仅为兼容历史数据库记录保留的持久化 `step_key`，旧版 v1 本机多路标定已退役下线**。当前活跃预设：默认 **`formal_5plus1`**（5 路标定 + 1 路强模型对照 = **6 槽单波齐发**，统一经 `order-v2-calibrate.ts` 离线锁定容器与 `server/agent/runAgent()` 调度）、**`formal_5`**（5 槽）、**`sample_3plus1`**（4 槽）与 **`sample_3`**（3 槽）；具备全组完赛屏障、超上限/必败/超时熔断（`≥3/5` 超时判未测得）早停撤单与 `regrade_only` 离线秒级重评；阻断步骤 `8` 归档（支持显式 `pilot_skip_optional` 试包豁免） |

## 关键门控与 Order v2 `5+1` 单波并发状态机

### 1. `ale_verify_gate` 防误杀、防剧透与 `M10` 压难门禁

除 `materializeAleTaskFromDraft(..., executeDynamic: true)` 执行静态契约、`B01`–`B03` 基线与 `M01`–`M09` 单因子反例外，`verify-gate.ts` 额外执行两类硬筛：

- **Rubric 门控分层审计（`auditAleRubricGateBalance`）**：当评分项总数 `≥ 4` 且全部被设为 `is_key_gate: true` 时拒绝通过（防止单点边缘小瑕导致 `0/N` 整题归零，要求按约 70/30 保留至少 1 条非一票否决细节项；仅显式传 `allow_all_key_gates: true` 可豁免）。
- **防剧透与 `M10` 表层诱饵审计（`auditAleAntiSpoilerDesign`）**：
  - 拦截 `instruction.md` 单处反引号枚举 `> 16` 个固定过程字段的宽表说明书式剧透（仅允许锁定 `6–12` 个终点业务结果键；`allow_wide_schema: true` 可豁免）。
  - 当存在 `tests/reference/variants/manifest.json` 时，强制要求包含 `kind === "shallow_decoy_trap"`（如 `M10_shallow_decoy_trap`）表层诱饵仿真反例（`allow_without_decoy_variant: true` 可豁免），防止模型轻信表层汇总导致全过报废。

### 2. `ale_calibrate_8plus1` 的单波满槽并发铁律与状态机转移

`resolveAleCalibrationPolicy()` 与纯状态机 `planAleCalibrationSubRuns()` 控制子任务规划：

- **单波满槽并发铁律（严禁分波挤牙膏）**：
  - **`formal_5plus1`（Order v2 默认）**：首轮直接原子入队并全并发启动 `cal_run_01..05` + `demo_run_01` 共 **`6` 个槽位**（`default_parallel_slots = 6`，过 `1–3/5` + 对照），**严禁先跑 3 个再跑 2 个或调小 `max_parallel_subruns < 6`**。
  - **`formal_5`**：首轮原子齐发 `cal_run_01..05` 共 **`5` 个槽位**（`default_parallel_slots = 5`）；**`sample_3plus1`**：首轮原子齐发 **`4` 个槽位**（`default_parallel_slots = 4`）；**`sample_3`**：首轮原子齐发 **`3` 个槽位**（`default_parallel_slots = 3`）。
- **状态边界与早停/补发规则**：
  - **基建故障中止**：任一子任务 `status === 'failed'`（CLI/环境异常，注意模型未解出题仍为 `status === 'succeeded'` 且 `result.run_success === false`）时，立即返回 `early_stop_failed` 且 `cancel_waiting_sub_runs: true`，撤掉所有 `waiting` 子任务。
  - **标定早停与未过线撤单**：标定通过数超出 `max_pass`（如 `formal_5plus1` 出现第 4 次通过）、`≥3/5` 超时触发未测得熔断、开启 `early_stop_impossible` 后剩余全对仍低于 `min_pass`、或全部 `calibration_runs`（默认 5 路）跑完但通过数不在 `[min_pass, max_pass]`（默认 `1..3`）内时，立即返回 `early_stop_failed` 且 `cancel_waiting_sub_runs: true`，同步取消未启动的 `cal_run` 与 `demo_run`。
  - **示范先过等待标定完结**：若并发 `demo_run` 已达到 `demo_required`，但全部标定轮次尚未完成，绝不提前判整步成功；停止补充任何新 `demo_run` 并返回 `wait`，直至全部标定轮次完结并核验合格。
  - **标定合格后的示范结算与按波补发**：全部标定轮次合格后，若 `demoPassCount >= demo_required` 立即返回 `succeeded` 并 `cancel_waiting_sub_runs: true`；若当前波次仍有运行/排队中的 `demo_run` 则 `wait`；若当前波次全部未通过且总尝试 `< demo_max_attempts`，自动补发下一波（最多 `demo_parallel` 路，总计不超过 `demo_max_attempts`）；耗尽 `demo_max_attempts` 仍未达标则返回 `failed`。
- **离线秒级重评与返修诊断**：传入 `regrade_only: true` 时复用沙盒已存 `runs/<model>/<sub_run_key>/artifacts` 调用 `tests/grade.py` 重算（0 模型调用；此前未实际生成产物的并发示范槽位按未通过计，不触发基建崩溃）；未达标时由 `buildAleCalibrationRepairEvaluation()` 自动聚合并持久化 `custom_repair_eval_v1` 结构化 JSON。

## 文件说明与维护边界

| 文件 | 职责与公开入口 |
| --- | --- |
| `index.ts` | 导出 `ALE_PROJECT_KEY`、`ALE_CUSTOM_STEPS` 与 `registerAleCustomSteps()`，声明三道定制步骤的锚点、通道与并发上限 |
| `pre-authoring-lock.ts` | 实现 `runAlePreAuthoringLock()`，出题前冻结输入映射与哈希 |
| `verify-gate.ts` | 实现 `executeAleVerifyGate()`、`prepareStagedMaterialsForAleDraft()`、`auditAleRubricGateBalance()`、`auditAleAntiSpoilerDesign()` 与 `buildAleVerifyRepairEvaluation()` |
| `calibrate-8plus1.ts` | 实现 `resolveAleCalibrationPolicy()`、`planAleCalibrationSubRuns()`、`executeAleCalibrationSubRun()` 与 `buildAleCalibrationRepairEvaluation()`，统一委托 `../scripts/order-v2-calibrate.ts`（底层经 `server/agent/runAgent()` 调度）完成离线容器执行与秒级重评 |
| `custom-steps.test.ts` | 覆盖前置输入锁、70/30 门控分层、防剧透与 `M10` 门禁、`formal_5plus1`/`formal_5`/`sample_3plus1`/`sample_3` 并发规划、早停撤单、等待闭环、按波补发、非 Order v2 阻断与返修评价 JSON 校验 |

- 所有运行时产物仅写入经 `realpath` 校验的 `.storage/<workflow_id>/custom-steps/ALE/` 沙盒目录，严禁写入 `projects/ALE/skill/`、`projects/ALE/materials/` 或跨项目引用。
