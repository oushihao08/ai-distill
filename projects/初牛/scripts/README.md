<!-- 文件职责：说明初牛（Chuniu）项目从单题 Harbor 组装、四类样本校准到 2.2 节标准批量交付包的工具链与操作规范。 -->
# 初牛（Chuniu）Harbor 交付流水线与工具说明

本目录实现《初牛业务需求规范》2.1–2.4 节与 3.1–3.2 节的单题 Harbor 任务包组装、人工可读 `rubrics.xlsx` 同源生成、四类样本（正确/部分正确/错误/空输出）评分器动态校准以及 `delivery_<batch_id>/` 批量交付包组包，并直接对接 `ai-distill` 工作台第 8 步归档钩子。

工作台和单题 CLI 的正式三路默认依次为 `gpt-6.2-sol high`、`gpt-6.3-astra medium`、`gpt-6-sol high`。Harbor Job 模板对第二路显式写入 `kwargs.reasoning_effort: medium`。历史实跑的模型与档位以各次 `run.json` 为准，采购指定的组合须另核。

## 一、脚本职责一览

| 文件 | 公开入口与用途 | 副作用与边界 |
| --- | --- | --- |
| [`delivery-dependencies.json`](delivery-dependencies.json) | 声明外部交付规则文件依赖（`materials/初牛业务需求规范.md`），由 `server/publishing/project-delivery.ts` 纳入脚本版本摘要 | 只读 JSON 配置 |
| [`contracts.ts`](contracts.ts) | L0–L4 档位与检查记录类型、Harbor `task.toml` 顶层 `artifacts` 解析、`reward.txt` 纯数值校验、安全路径/SHA-256 原语及 `runAsyncCmd()` | 仅显式调用命令执行器时启动受超时与取消约束的子进程，其余为确定性格式/物理事实处理 |
| [`cage-tools.json`](cage-tools.json)、[`chuniu_verifier_tail.py`](chuniu_verifier_tail.py) | `chuniu_verifier_tail.py` 为初牛专属 `verify_frozen_inputs`、`SubCheck(deduction_reason)`、`VerifierReporter` 的唯一维护源；关联公共 `ooxml_verifier_core.py` 自动拼装并同步 `skill/assets/chuniu_verifier_lib.py` 与 `office_lint.py` | 修改时只改 `chuniu_verifier_tail.py` 或公共核心，运行 `bun scripts/runtime/sync-cage-tools.ts --project 初牛`（出题前亦自动同步） |
| [`chuniu_verifier_lib.py`](chuniu_verifier_lib.py) | **[自动生成单文件，勿直接手改]** 标准 Harbor Verifier 公共底座库（含 `ExcelEvaluator` 完整统计函数、跨表扫描、`DocxExtractor`、`MarkdownExtractor`、`match_case_id` 与 `VerifierReporter`） | 随每题自动装入私有 `tests/chuniu_verifier_lib.py`，与 `skill/assets/chuniu_verifier_lib.py` 自动保持逐字节同源 |
| [`chuniu_judge.py`](chuniu_judge.py) | 标准 Harbor 独立模型评判器（`tests/judge.py` 同源底座）：平台实跑时接收 `rollout-runner.ts` 经 `server/agent/runAgent()` 异步产出的 `judge_report.json`（`CHUNIU_JUDGE_LIVE_PRECOMPUTED=1`），校验 `artifacts_sha256` 并施加 `apply_factual_ceiling_to_judge_score` 客观事实上限；在买方外部纯 Linux 容器在线模式（`CHUNIU_RUN_LIVE_JUDGE=1`）下保留零第三方依赖标准 HTTP API 与桌面沙盒双后端兼容，同时支持 `HARBOR_FROZEN_JUDGE_REPORT` 零模型调用防篡改复核 | 由 `../custom-steps/verify-gate.ts` 对 L4 题包自动装入 `tests/judge.py` |
| [`vdr-mcp-server.ts`](vdr-mcp-server.ts)、[`archive_vdr_mcp.py`](archive_vdr_mcp.py) | 受控电子阅卷室（VDR）Stdio MCP 服务（v3）：本机 `rollout-runner.ts` 挂载 `vdr-mcp-server.ts`，交付包内同步打入零第三方依赖 Python 3.12 标准库同构实现 `archive_vdr_mcp.py`（位于 `environments/<env_id>/<version>/runtime/` 与 `tasks/<task_id>/environment/tools/`），自适应重排为约 34 段无损文本流（`6,000–22,000` 字/段，零截断），通过 HMAC `next_cursor` 逐段递增推进 `maxUnlockedSegment` 并提供已读段 `recheck_segment` 回查，确保买方复验环境与实跑轨迹 100% 同构 | 只读无副作用，零联网、零写盘 |
| [`office_lint.py`](office_lint.py) | **[自动同步自 `server/project-cage/python/office_lint.py`]** 零业务知识通用 Office 结构与公式重算回显工具 | 仅当题包显式开启 `include_office_lint` 时打入公开 `environment/tools/` |
| [`docx-material.ts`](docx-material.ts) | 将工作台冻结材料（支持原件二进制直通、按整理标题拆分的 `001-<标题>.docx`、无大片留白合册混合 PDF、去留白图像 PDF 及兼容合册 `附件N.docx`）装配至 `environment/model_visible_data_room/` | 无数据库或网络访问 |
| [`rollout-runner.ts`](rollout-runner.ts) | 统一基于 `server/agent/runAgent()` 的 Harbor 隔离实跑与异步第四模型独立 Judge 运行器（支持 `codex` 与 `agy` 双驱动、`workspace_mode='direct'` + `archive_vdr` MCP 注入、动态生成 `direct_models.json` 切换 `direct` 工具模式、独立 `CODEX_HOME` 原生会话归档、`cleanroom` 独立 Judge 盲评与 `AbortSignal` 在途毫秒级早停、`auditHarborTrajectoryIntegrity()` 防 Hack 审计、`jobs/<job>/<run_id>/` 原生试跑归档及离线同步重评 `regradeSavedHarborRun()`） | 由 `../custom-steps/rollout-3models.ts` 或本地 CLI（支持 `--dry-run`）调用，临时工作区与临时凭证副本自动清理 |
| [`verify-task.ts`](verify-task.ts) | 单题 Harbor 全量质检器：核验档位结构（`CHK-01`）、真值物理隔离与 `artifacts` 一致性（`CHK-02`）、`verifier_rubric.json` 与 `rubrics.xlsx` 双向条目/权重对齐及 Office 公式检查（`CHK-03`）、可选 Oracle `solution/solve.sh` 与四类样本动态实跑校准（`CHK-04`，传 `--execute`）及 L4 三模型 `≤60分`、单次轮次/时长/256K 上下文、版本/`run_id`/`judge_enabled` 一致性与离线重评核验（`CHK-05`，传 `--require-runs` / `--strict-buyer-audit`） | 默认只读；`--execute` 在系统临时沙盒运行 `solve.sh` 与 `tests/test.sh` 后自动清理 |
| [`archive.ts`](archive.ts) | 工作台第 8 步归档准备入口（委托共用 `server/project-cage/archive-helper.ts`）：`readConfig()` 返回 `null` 不占 Agent 槽位；`prepare()` 核验冻结附件并经 `realpath` 零软链校验绑定暂存任务目录与 `runs/` 状态 | 由服务端归档流程动态加载，不向子进程传递任何凭证 |
| [`delivery.ts`](delivery.ts) | 工作台第 8 步归档导出子进程入口 + CLI 独立导出器：解析 `<<<CHUNIU_PACKAGE_JSON>>>`（自动剔除仅打印连通性的占位 `solve.sh`），展开 `<task_id>/` Harbor 目录、组装 2.2 节标准 `delivery_<task_id>/` 与 `delivery_<task_id>.zip`、同时写出统一标准回执 `delivery-package.json` 与兼容签名索引 `初牛交付包.json` 及诚实分档的 `交付审查与评价报告_<task_id>.md` | 仅写指定输出目录，禁止符号链接 |
| [`batch-package.ts`](batch-package.ts) | 规范 2.2 节 `delivery_<batch_id>/` 批量包组装器：逐题质检后生成 `README.md`、`启动指南.md`、`delivery.xlsx`、`manifest.json`、`requirements.lock`、`environments/`（自动装填只读 `data/`、数据字典、构建定义及 `verify_reset_3x.sh` 实跑 3 次重置核验）、`tasks/`、`configs/`、`tools/`（含 `verify_manifest.py` 与 `verify_isolation.py` 双脚本闭环自检）、`validation/`、`jobs/`、`runs/` 及可选无损 `.zip` | 目标目录已存在时拒绝覆盖；绝不包含真实密钥 |

---

## 二、命令行操作参考（非自动运行授权）

### 1. 从出题草稿与本地材料目录组装单题 Harbor 包并实跑四类校准

```sh
bun projects/初牛/scripts/delivery.ts \
  --from-draft /绝对路径/result.json \
  --materials-dir /绝对路径/输入材料目录 \
  --out /绝对路径/输出目录 \
  --execute
```

### 2. 对已有单题 Harbor 目录执行静态质检、四类样本校准与 L4 实跑审查

```sh
bun projects/初牛/scripts/verify-task.ts /绝对路径/tasks/<task_id> \
  --execute \
  --require-runs \
  --min-avg-minutes 20 \
  --min-avg-steps 30 \
  --out /绝对路径/validation_report.json
```

### 3. 零记忆整期流水线与规范 2.2 节 `delivery_<batch_id>/` 批量交付包组装

```sh
# 1) 启动并等待期次全自动流水线（硬筛 -> formal_3models 3槽并发实跑 -> 第8步归档）
bun run ai-distill dispatch pipeline --project <UUID> --all --wait --timeout 6h --json

# 2) 直接按期次已归档产物一键组装买方批量包（自动执行三重置与物理隔离核验）
bun projects/初牛/scripts/batch-package.ts --project <UUID> --batch-id <BATCH_ID> --out /绝对路径/输出父目录 --require-l4-runs
# 兼容显式清单文件模式：
bun projects/初牛/scripts/batch-package.ts /绝对路径/batch_spec.json
```

## 三、维护边界

- `scripts/` 目录内严禁包含任何符号链接（`server/publishing/project-delivery.ts` 会在归档前拦截符号链接）；更新 `chuniu_verifier_lib.py` 时须同步更新 `../skill/assets/chuniu_verifier_lib.py`。
- 工作台主项目名称创建为 `初牛` 时，服务端第 8 步归档会自动匹配本目录的 `archive.ts` 与 `delivery.ts`，无需修改公共服务端路由代码。
