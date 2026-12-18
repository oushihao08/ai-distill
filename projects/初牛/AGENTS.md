<!-- 文件职责：约束 AI 与维护者在初牛（Chuniu）项目目录中的出题、环境构建、Harbor 封装、Verifier 校准与交付边界。 -->
# 初牛（Chuniu）项目：AI 协作与工作事实

适用于 `projects/初牛/` 主项目及各期工作流。本文件说明本地规则来源、Skill 入口、L0–L4 分档交付契约与验证边界；项目运行状态、题目数量及实跑结果须查当前工作台 API 或实际交付目录，不能从本文推断。

## 规则与入口导航

- **项目权威需求基线**：[`materials/初牛业务需求规范.md`](materials/初牛业务需求规范.md)（源自《业务需求-chuniu(1).pdf · 2026-11-26》7 页全量逐字转换稿）。订单具体跑分模型组合、`xx min` / `xx step` 指标阈值及交付档位（L0–L4）以当期配置或采购确认为准。
- **Agent 出题与 Harbor 打包方法**：从 [`skill/SKILL.md`](skill/SKILL.md) 按其五阶段导航按需读取 `skill/references/` 与 `skill/assets/`。`materials/` 与 `skill/` 完整文件集合参与任务指纹计算，**禁止**在 `materials/`、`skill/` 或题目附件目录内放置 `README.md`、临时文件、运行日志或测试草稿。
- **交付、质检与批量组包工具链**：见 [`scripts/README.md`](scripts/README.md)。
  - 工作台第 8 步归档准备与导出钩子：`scripts/archive.ts` 与 `scripts/delivery.ts`（由 `server/publishing/project-delivery.ts` 按主项目名 `初牛` 自动识别并以独立子进程调用）。
  - 单题 Harbor 结构与四类评分器样本校验：`scripts/verify-task.ts`。
  - 规范 2.2 节 `delivery_<batch_id>/` 标准批量包生成与哈希封签：`scripts/batch-package.ts`（支持 `--project <UUID> --batch-id <BATCH_ID> --out <OUT_DIR> --require-l4-runs` 一键按期次归档产物组包）。

## 零记忆 `<30s` 流水线标准 SOP 与满槽单波并发铁律

1. **三步零记忆标准 SOP（推进整期或新建题全链路首选，禁止手拼 JSON 清单或逐题串行等）**：
   ```sh
   # 1) 启动流式持久化流水线（自动跳过已归档与已过门禁题，锁死 formal_3models = 3 槽齐发，串联 chuniu_harbor_verify_gate -> chuniu_l4_rollout_3models -> 归档）
   bun run ai-distill dispatch pipeline --project <UUID> --all --json
   # （组合包或单包新建题全链路：--bundles <UUID,...> 或 --packages <UUID,...> 或 --count <N>）

   # 2) 巡检状态摘要或有界等待（最长支持 24h，默认 6h；超时返回退出码 3 不取消后台运行中批次）
   bun run ai-distill dispatch show --batch <BATCH_UUID> --summary --json
   bun run ai-distill dispatch wait --batch <BATCH_UUID> --timeout 6h --json

   # 3) 买方 2.2 节标准整批封包与三重置核验
   bun projects/初牛/scripts/batch-package.ts --project <UUID> --batch-id <BATCH_ID> --out <OUT_DIR> --require-l4-runs
   ```
   - 区分命令职责：`dispatch` 驱动服务端 Worker SQLite 持久化有向无环图；`batch create`（`cli/batches.ts`）仅写本地静态切片文件，不触发后台执行。
2. **单波全量并发，严禁逐模型串行**：运行初牛 L4 实跑（`chuniu_l4_rollout_3models`）时，默认 **`formal_3models` 必须单波原子齐发全部 `3` 个异构模型槽位（`max_parallel_subruns = 3`）**，`sample_2models` 一次齐发 `2` 槽，`pilot_1model` 占 `1` 槽；**严禁**拆成 1 个跑完再跑下 1 个。任一模型得分 `> 60` 或破红线时由 `triggerInFlightGroupEarlyAbort()` 立即杀在途并撤排队止损。
3. **三路故障恢复决策表**：
   - **仅修补 Verifier `tests/checks.py` 或评分细则（题面与可见材料未改）**：运行 `bun run ai-distill dispatch pipeline --project <UUID> --ids <UUID,...> --regrade-only --json`（自动跳过 `chuniu_harbor_verify_gate` 保护已存 `runs/` 与补丁，0 模型调用秒级重评并衔接归档）。
   - **基建/网络偶发中断或抽测升正式三模型（题包未变）**：运行 `bun run ai-distill dispatch pipeline --project <UUID> --ids <UUID,...> --reset-failed --json`（仅对失败或抽测项传 `reset_failed: true` 单波重跑，未启动与已通过题绝不重跑）。
   - **题面、参考解或难度立意不达标（得分 `> 60` 过易、轮次/256K 不足或 `verify_gate` 阻断）**：修订方向或生成返修建议后重跑步骤 4（`step dispatch author_question` 或 `dispatch pipeline --from auto`），自动使旧定制步骤失效并重走全链路。

## 材料库真实产能、配包标尺与【材料包组合】规范（严禁误判中小包不可用）

- **初牛默认准入规则（`material_load_policy`）**：初牛各期默认 `allow_bundle: true`、`require_prepared: false`（`aliases` 期次只需完成提取 + 可用脱敏即可加载，无需强制跑 `prepare`；`original` 期次只需提取完成即可加载）。可通过 `bun run ai-distill project materials policy --project <期次UUID> --json` 查看。
- **全库材料可用性基线与配包体量标尺（禁止把“单包不足 256K”误判为废料）**：
  - 初牛无“一包一题”限制。全局材料库约 `1,575` 份材料包中，`1,494` 份已完成化名脱敏（共约 `246.1 MB` 正文），其中约 **`98.6%`（`≥ 30 KB` 的约 `1,473` 份）均可直接投产**，全库现成材料可支撑约 **`220–260` 道初牛 L4 题**：
    1. **单包直出轨（脱敏 Markdown `≥ 500 KB` 或估算 `≥ 350 页`，约 45 份头部大包）**：单包体量已足以支撑 `> 256K` 未缓存输入（如 `CHUNIU-LAW-0002` 单包 `797 页 / 600K 字` 实跑未缓存输入 `46.8 万–67.7 万` token），可直接 1 包 1 题加载。
    2. **多包组合轨（脱敏 Markdown `30 KB–500 KB` / 约 `50–300 页` 的腰部包，约 1,428 份）**：严禁停等或手工硬拼假单包，直接走系统原生一等公民**【材料包组合】（`library_bundles`）**；按实测转化率（约 `0.34–0.38` 未缓存输入 token / Markdown 字节，`CHUNIU-LAW-0006` 6 包共 `1.54 MB / 924 页` 实跑未缓存输入 `51.8 万–59.4 万` token、单次窗口峰值 `43.8 万–44.1 万` token），**每题组合 `4–8` 份腰部包，使合包脱敏 Markdown 总量落在 `0.95 MB–1.55 MB`（估算合计 `550–950 页`）**，即可稳过 `262,144`（256K）双指标与 `≥ 30` 轮硬门槛。
  - **批量组合防同质化铁律（规范 3.1.1“没有实质重复”）**：对同源企业工商/年检/涉执卷批量组合时，严禁反复套用单一“预付款保函授信池”模板，必须轮换真实上层岗位母题（① 招采多标段入库与资格限额核定、② 并购标的池排他尽调与估值扣减、③ 集团授信/担保池瀑布分配与缩池压力传导、④ 供应链账期与赊销敞口分级、⑤ 不良债权包清收优先级与回收测算、⑥ 关联方资金占用与出资穿透清理、⑦ 投后/贷后风险预警与解除条件审签、⑧ 合资/分包商准入清退复核），并错开细分行业与跨包约束机制。
  - **标准 CLI 组合建题三步流**（详见 [`.agents/skills/material-bundle-composer/SKILL.md`](../../.agents/skills/material-bundle-composer/SKILL.md)）：
    1. `bun run ai-distill library bundle inspect --packages <PKG1,PKG2,...> --project <期次UUID> --json`：秒级核验各候选包未被初牛历史占用、合计体量达标并扫描跨包重名；
    2. `bun run ai-distill library bundle create --file bundle.json --request-key <UUID> --json`：保存组合及上层统筹 `blueprint`（可选 `alias_overrides` 消歧，不改底层单包）；
    3. `bun run ai-distill project materials load-bundle --project <期次UUID> --bundle <BUNDLE_UUID> --json` + `bun run ai-distill project materials bundle-question --project <期次UUID> --link <BUNDLE_LINK_UUID> --version 1 --request-key <UUID> --title "<题目名>" --level L4 --json`（或在 `dispatch start` 清单传 `load_bundle_id`）：自动锁死成员包在初牛主项目的永久使用账，挂载为独立 `附件1.docx .. 附件K.docx`，且对被测模型与公开交付包**零内部组合术语泄露**（严禁在 `instruction.md`、`task_name` 或文件名出现“材料包组合/组合材料包/跨包联动/material-bundle”）。

## 买方 L4 交付七项硬性验收红线与工具复现契约（逐条必过）

任何拟交付的初牛 L4 压缩包（`delivery_<task_id>.zip`）必须同时通过以下 7 项买方审核条件及规范 2.2/2.3 工具复现检查（由 `verify-task.ts --execute --require-runs --strict-buyer-audit`、洁净目录 `verify_manifest.py`、`verify_isolation.py` 与 `verify_reset_3x.sh` 实跑核验）：

1. **三次独立运行硬门槛全过**：默认锁定的 3 个作答模型（`gpt-6.2-sol`、`gpt-6.3-astra`（medium）、`gpt-6-sol`）单次运行**每一次**均须同时满足 `0 < score_100 ≤ 60.0`（零判分器格式/表头/子表覆盖误杀），且**单次有效模型轮次 `model_turns ≥ 30` 轮 或 单次有效运行时长 `≥ 30.0 min`**。
2. **有效模型轮数口径严格分离**：一次 LLM 请求及返回计 `1` 轮（`trajectory.jsonl` 中标为 `model_response`，`raw_type="llm_api_turn"`），工具执行返回必须单独标为 `tool_result`（不计入 `model_turns`），并与 `context_usage.json` 的 `per_turn_usage` 逐轮请求用量一一对应。
3. **256K（`262,144`）Context 容量与实际单次使用双重证明**：① 三次运行的累计未缓存输入（`input_tokens - cached_input_tokens`）每次均 `≥ 262,144`；② 全部作答模型与 Judge 统一开启 `model_context_window = 500,000`（Codex 原始会话 `475,000 ≥ 262,144`），且每次运行的**单次请求实际输入峰值 `peak_call_input_tokens ≥ 262,144`**，包内随附逐轮 `context_usage.json`。
4. **Harbor 原生 `jobs/` 归档与原始事件时间戳齐全**：`jobs/<job_name>/<run_id>/` 必须完整落盘 `trial.json`、`agent/codex_session.jsonl`、`agent/raw_events.jsonl`（逐行含 ISO 时间戳）、`agent/context_usage.json` 及 `verifier/` 判分日志，与 `run.json` 的 `native_job_trial_path` 严格对应，不得只留说明文件。
5. **独立第四模型 Judge 零重名与实跑留痕**：评判模型固定使用与三路作答模型完全分离的第四模型 **`gpt-5.6-sol`**；`verifier_manifest.json` 须设 `judge_enabled: true`、`judge_model: "gpt-5.6-sol"`，随包交付 `tests/judge.py`、`tests/judge.toml`、`tests/judge-prompt.md` 及三路与最新客观事实审计一致的真实评判会话日志 `verifier/judge_session.jsonl`（严禁复用旧事实审计缓存）。
6. **全包版本号与 `run_id` 严丝合缝**：`task.json`、`task.toml`、`tests/checks.py`（`VERSION`）、`tests/verifier_manifest.json`、`rubrics.xlsx`、`configs/jobs/harbor_job_*.yaml`、三份 `run.json` 与三份 `scores.json` 的版本号必须完全一致；所有 `scores.json.run_id` 非空且与 `run.json.run_id` 及目录名一致。
7. **`review.md` 正式签署与可复现阅卷工具随包交付**：`tasks/<task_id>/review.md` 须针对当前冻结版本及三次试跑正式签署 `PASS` 结论（严禁残留“待执行/待完成/待签署”字样）；凡实跑挂载 `archive_vdr` 受控阅卷 MCP 的任务，交付包必须在 `environments/<env_id>/<version>/runtime/archive_vdr_mcp.py` 与 `tasks/<task_id>/environment/tools/archive_vdr_mcp.py` 随包交付零依赖 Python 3.12 标准库同构服务，并在 `tasks/<task_id>/environment/Dockerfile`、`environments/<env_id>/<version>/runtime/Dockerfile`（均需实际 `COPY` 进 `/workspace/tools/archive_vdr_mcp.py`）、`task.toml`（`[[environment.mcp_servers]]`）、`configs/jobs/harbor_job_*.yaml`、`环境说明.md` 与 `verify_reset_3x.sh` 完成配置与握手自检，确保买方开箱即可构建、复验或干净重跑。
8. **Harbor 0.27.0 官方 Schema 强对齐与 Judge 防静默降级**：
   - `task.toml` 遵循 Harbor 0.27.0 `TaskConfig`：`schema_version = "1.4"`、`artifacts = [...]`、`[task].name`、`[environment].network_mode = "no-network"`（禁用已废弃 `allow_internet`）及 `[[environment.mcp_servers]]`，`[verifier]` 仅声明标准字段（`timeout_sec`、`environment_mode = "shared"`）。
   - `configs/jobs/harbor_job_<task_id>.yaml` 遵循 Harbor 0.27.0 `JobConfig`（`schema_version: 1`、`job_name`、`jobs_dir: jobs`、`n_attempts`、`n_concurrent_trials`、`environment.type: docker`、`tasks`、`agents`），通过官方 `JobConfig.model_validate(..., extra="forbid")` 校验；本地未执行 `harbor run` 时须如实标注“Schema 已校验，容器调度待目标环境执行”。
   - `tests/judge.py` 显式接收 `HARBOR_FROZEN_JUDGE_REPORT` 时，若文件缺失或 `artifacts_sha256` 校验失败**必须非零退出报错**，严禁静默退回纯确定性评分；`tests/checks.py` 读取 Markdown 章节必须兼容业务同义标题，避免参考答案或等价表达误扣分。

## 五道硬性状态边界（严禁越级声称完成）

汇报进度与写入质检记录时，必须严格区分以下五个独立状态，**严禁**用前序成功冒称后续通过：

1. **L1–L3 / Harbor 静态成稿**：`instruction.md`、`task.toml`、`environment/`（含 `model_visible_data_room/` 与 `tools/archive_vdr_mcp.py`）、`tests/`（含 `test.sh`、`checks.py`、`verifier_manifest.json`、`verifier_rubric.json`、`reference/`）、`task.json`、`rubrics.xlsx`、`review.md` 按目标档位齐备，且 `rubrics.xlsx` 与 `verifier_rubric.json` 逐项一致。
2. **四类样本 Verifier 动态校准通过**：用未修改的 `tests/test.sh`（及 `checks.py`）对**正确（Reference，含排版与编号形态变形）、部分正确（Partial）、错误/违规（Wrong）、空输出（Empty）**四类样本实跑核验——`/logs/verifier/reward.txt`（或 `reward.json`）纯数值合法、`scores.json` 逐项得分与理由齐备，且正确样本高分通过、部分正确落在部分分区间、错误与空输出精准拦截。只读源码不算完成校准。
3. **干净环境构建与重置复验通过**（L0 可操作环境 / L4）：容器或沙盒从干净环境成功构建、启动、执行与采集 `task.toml` 顶层 `artifacts`；可操作环境完成至少 **3 次“初始化—操作—重置”**一致性及 `archive_vdr_mcp.py` 握手检查，并发场景通过隔离核验。
4. **L4 三模型独立实跑与买方七项门槛达标**：在冻结版本下，`gpt-6.2-sol`、`gpt-6.3-astra`（medium）、`gpt-6-sol`（或当期订单指定模型）在 `500,000` 上下文窗口下分别独立运行 1 次，由独立第四模型 `gpt-5.6-sol` 完成 3 次评判，完整留存 `runs/<task_id>/<run_id>/` 与 `jobs/<job_name>/<run_id>/`，6 项定量与归档指标全部满足上一节七项红线。
5. **批量组包（`delivery_<batch_id>/`）与买方版本冻结验收**：生成 `delivery.xlsx`、`manifest.json`（含全对象版本、字节数、SHA-256）、`validation/`、`environments/`（含 `runtime/archive_vdr_mcp.py`）、`tasks/`、`jobs/`、`runs/`，无符号链接、宿主路径或凭据残留，经洁净目录解压复验通过。

## 安全与合规红线

- **物理真值隔离**：Agent 镜像、挂载目录及 `environment/model_visible_data_room/` **绝对不得**包含 `tests/`、`solution/`、专家参考成果（`reference/`）、`rubrics.xlsx` 或隐藏评分规则；评测侧不得被答题 Agent 修改。
- **纯数值奖励契约**：`/logs/verifier/reward.txt` 只能写入单个纯数值（`reward.json` 只能为指标名到数值的映射），逐项得分与理由必须另存（如 `scores.json`），严禁把说明文字写进数值奖励文件。
- **真实业务难度**：高难度必须来自真实业务信息处理、跨源核查与工具推理本身；严禁靠环境故障、隐藏义务、错误参考答案、评分偏差或故意拖延时长制造低分。
- **资产与隐私边界**：不提交 `.env`、真实 API 凭据（`configs/env.example` 仅留变量名与注入说明）或未脱敏敏感隐私；不将其他买方排他交付的历史原题直接换壳复投。
