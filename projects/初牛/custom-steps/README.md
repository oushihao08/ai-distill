<!-- 文件职责：说明初牛（Chuniu）项目专属定制步骤的职责、锚点顺序、本机 Codex 内核级隔离沙盒、多档位并发标定状态机与防误杀熔断边界。 -->
# 初牛专属定制步骤（`projects/初牛/custom-steps`）

面向初牛项目维护者与工作台定制步骤调度层。本目录对标 `projects/ALE/custom-steps` 架构，封装仅对主项目 `初牛` 生效的三道出题前后专属步骤，通过 `server/custom-steps/index.ts` 显式白名单注册，零跨项目引用，不影响豆包、Work 或 ALE 项目。

## 步骤与锚点清单

| `step_key` | 锚点位置 | 运行模式与通道 | 职责与门控 |
| --- | --- | --- | --- |
| `chuniu_pre_authoring_lock` | `before` 步骤 `4`（`#1`） | `inline_before_gate`（`internal`，0 槽位） | 委托共用 `server/project-cage/pre-authoring-lock.ts` 强制校验 `scripts/chuniu_verifier_lib.py` 与 `skill/assets/chuniu_verifier_lib.py`（及可选 `skills/*/assets/`）SHA-256 同源零漂移；支持按整理标题拆分 `001-<整理标题>.docx`（`prepared_docx`）、`[input_mode=prepared_pdf_hybrid]` 合册混合 PDF、`[input_mode=image_pdf]` 去留白图像 PDF、原件二进制直通（`raw_passthrough`）及兼容合册 `附件N.docx`（`redacted_docx`）五种模式锁定 `environment/model_visible_data_room/` 路径与 SHA-256 |
| `chuniu_harbor_verify_gate` | `after` 步骤 `4`（`#1`） | `queued_single`（`internal`，0 Agent 槽） | 委托共用 `server/project-cage/staged-lifecycle.ts` 管理 `staged/` 失败清场与 `.source-digest.json` 签发：展开 `.storage/<workflow_id>/custom-steps/初牛/staged/tasks/<task_id>/` Harbor 包（自动装入零依赖 `environment/tools/archive_vdr_mcp.py`）、校验 `verifier_rubric.json` 非空结构（严守最高禁令，不再用正则/计数/比例代码审查题面或判分脚本内容）、实测 `data_room_text_chars`、同源生成 `rubrics.xlsx`，对 L4 任务自动内置装配独立第四模型 Judge（`tests/judge.py` + `judge.toml` `gpt-5.6-sol` + `judge-prompt.md`），并动态实跑 **可选 Oracle `solve.sh` + 正确（含 `S01_md_format_perturbation` 排版变形）/部分正确/错误违规/空输出** 样本；硬阻断步骤 `8` 归档 |
| `chuniu_l4_rollout_3models` | `after` 步骤 `4`（`#2`） | `queued_subruns`（`agent`，每路占 1 槽，`max_parallel_subruns = 4`） | 盲答实跑与第四模型独立 Judge 100% 统一经 `server/agent/runAgent()` 调度（支持 `codex` 与 `agy` 双驱动、`distill_role` 内核沙盒、`model_context_window = 500,000`、默认 `35m` 宽裕静默看门狗、受控电子阅卷 `archive_vdr` MCP 与每路独立 `CODEX_HOME` 原生会话采集），启动前预检数据室物理字符数（`formal_3models` Codex 下 `< 160,000` 字符直接 0 Token 阻断），默认 **`formal_3models`**（`gpt-6.2-sol` + `gpt-6.3-astra`（medium） + `gpt-6-sol` 3 路作答 + 独立第四模型 `gpt-5.6-sol` 异步 `cleanroom` Judge，单路必败场景自动短路跳过 Judge 调用）；任一模型超分、未达单次硬门槛（含 `peak_call_input_tokens < 262,144`）、非 `completed` / 空产物不可重评硬伤或流式防偷读红线立即通过 `triggerInFlightGroupEarlyAbort()` 毫秒级强杀同组在途进程并取消排队子任务（**完赛且有产物的 `score_100 = 0` 不触发在途强杀，100% 保留三路轨迹供修补 `checks.py` 后 `regrade_only` 秒级重评**） |

## 关键门控与本机 Codex 多档位状态机

### 1. 内核级 `distill_role` 隔离沙盒、256K 双重证明与流式防偷读（复用 `../scripts/rollout-runner.ts`）

- **全盘禁读与最小放行**：默认 `:root = deny` 拒绝读取宿主机任意目录（物理隔离 `tests/`、`solution/`、`reference/` 与仓库代码），仅显式放行只读 Python 运行时与只读 `model_visible_data_room/`（`0444`），仅允许向工作区 `output/` 与临时 `$TMPDIR` 写入（提示词不拼接宿主机随机绝对路径）。
- **零宿主上下文污染与 `35m` 防死挂看门狗**：强制 `--ignore-user-config --ignore-rules` 并关闭 `memories`、`skip_host_skill_discovery`、`plugins`、`hooks` 与外部联网（按 `task.toml` `allow_internet` 控制）；Codex 默认开启 `35 分钟` 宽裕静默超时（`stdout`/`stderr` 任一有输出即重置计时，传 `0` 禁用）。
- **L4 数据室物理下限预检与 `peak_call_input_tokens` 门控**：`verify-gate` 实测 `data_room_text_chars`（`require_l4_256k_corpus: true` 默认要求 `>= 260,000` 字符）；`executeSingleHarborRollout` 在 `enforceL4HardGates` 下对 `< 160,000` 字符的薄数据室在 0 模型 Token 阶段直接拦截；实跑落盘与校验同时强制累计未缓存输入 `uncached_input_tokens >= 262,144` 与单次请求输入峰值 `peak_call_input_tokens >= 262,144`。
- **流式防偷读秒级中止与确定性轨迹审计**：运行期实时扫描事件流中的工具命令，一旦显式访问越权评测真值文件（`verifier_rubric.json`、`rubrics.xlsx`、`tests/checks.py`、`solution/solve.sh`）立即中止当前进程并标记 `anti_hack_passed: false` 触发同组早停；结束后同步生成 `trajectory.jsonl` 与 `runs/<run_id>/review.json`。

### 2. 单波满槽并发铁律、必败 Judge 短路、不可重评早停与可重评零分保护

- **单波满槽齐发（严禁串行逐个跑）**：`formal_3models` 首轮一次原子入队并全并发启动全部 `3` 个模型槽位（`default_parallel_slots = 3`），`sample_2models` 一次齐发 `2` 槽，严禁调小 `max_parallel_subruns` 把同题多模型拆成串行轮次。
- **单路必败 `Live Judge` 零成本短路（`shouldSkipDoomedChuniuLiveJudge`）**：当子运行非 `completed`、未过单次硬门槛、`checks.py` 初评 `detScore100 <= 0`（终分必 `<= 0`），或未触发关键违规封顶且 `detWeight * detScore100 > maxScore100`（即使 Judge 给 `0` 分终分也必超上限）时，自动跳过第四模型 `Live Judge` 调用并保留初评 `scores.json` / `reward.txt`；若后续修补 `checks.py` 执行 `regrade_only`，缺失 `judge_report.json` 的合规产物会自动补跑 Judge。
- **超上限与不可重评硬伤早停撤单**：任一已完成子任务命中 `score_100 > 60`、单次轮次/时长不足、256K 未缓存或峰值 Token 不足、`exec_status !== 'completed'`（如 `timeout` / `agent_error`）或 `collected_artifacts` 为空时，立即触发在途强杀与 `early_stop_failed`（`cancel_waiting_sub_runs: true`）。
- **可重评 0 分红线保护与【同值全灭熔断告警】**：若模型正常 `completed`、产出了非空 `collected_artifacts` 且轮次/时长/256K 均达标，仅因判分器口径导致 `score_100 <= 0`，**绝不在途强杀其余兄弟槽位**，等 3 路全部跑完保留完整产物后再于终局报零分或触发同值全灭熔断（`verdict = "needs_grader_patch"`、`recommended_scope = "grader_only_regrade"`），保障修补 `checks.py` 后 0 模型成本一键秒级重评。

## 文件说明与维护边界

| 文件 | 职责与公开入口 |
| --- | --- |
| `index.ts` | 导出 `CHUNIU_PROJECT_KEY`、`CHUNIU_CUSTOM_STEPS` 与 `registerChuniuCustomSteps()` |
| `pre-authoring-lock.ts` | 实现 `assertChuniuVerifierLibCopiesSynced()` 与 `runChuniuPreAuthoringLock()` |
| `verify-gate.ts` | 实现 `auditChuniuRubricAndVerifier()`、`executeChuniuVerifyGate()` 与 `buildChuniuVerifyRepairEvaluation()` |
| `rollout-3models.ts` | 实现 `resolveChuniuRolloutPolicy()`、`planChuniuRolloutSubRuns()`、`executeChuniuRolloutSubRun()` 与 `buildChuniuRolloutRepairEvaluation()` |
| `custom-steps.test.ts` | 覆盖双副本防漂移锁、键名括号/宽表/部分分门禁、四类样本与 Oracle 动态校验、本机 Codex 三档规划、早停撤单、同值全灭熔断、离线重评及第 8 步标准交付 ZIP 闭环 |

- 所有运行时产物仅写入经 `realpath` 校验的 `.storage/<workflow_id>/custom-steps/初牛/` 沙盒目录，严禁写入 `projects/初牛/skill/` 或 `projects/初牛/materials/`。
