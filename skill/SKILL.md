---
name: ai-distill-workflow
description: Use when inspecting, executing, or scaling ai-distill workflows, zero-memory dispatch pipelines, full-slot parallel scheduling, material onboarding/redaction/preparation, direct local-path authoring, multi-vertical skills, project custom-steps (ALE 5+1 calibration, Chuniu Harbor 3-model rollout), Feishu sync, or delivery packaging.
---

# ai-distill 工作流操作规则

## 1. 优先级与硬边界

- **优先级**：`用户当前要求 > 本次任务约定 > 项目配置与项目 Skill > 本文件默认规则`。
- **调用入口**：默认调 `http://127.0.0.1:3700` API；命令行或持久流水线运行 `bun run ai-distill <前缀> --help`（[CLI](../cli/README.md) | [MAP](MAP.md) | [ARCHITECTURE](ARCHITECTURE.md) | [REMOTE](REMOTE.md)）。
- **禁令**：禁直连 PG/SQLite 改状态；未获明确授权不重启服务、不跑迁移、不改模型/阈值/提示词/规则、不删数据；写请求超时断连**禁换键重发**，先按原 ID / `request-key` 核实。

## 2. 零记忆 `<30s` 流水线 SOP 与满槽并发

1. **三步 SOP（禁手拼清单、禁逐题串行）**：
   ```sh
   # 1) 启动持久 DAG（跳过已归档与已过门禁项，锁死单波满槽：硬筛 -> 标定 -> 归档；新建题用 --source-dirs|--packages|--count|--bundles）
   bun run ai-distill dispatch pipeline --project <UUID> --all --json

   # 2) 巡检或等待（上限 24h，默认 6h；超时退出码 3 不取消后台批次）
   bun run ai-distill dispatch show --batch <BATCH_UUID> --summary --json
   bun run ai-distill dispatch wait --batch <BATCH_UUID> --timeout 6h --json

   # 3) 买方整批封包
   bun projects/初牛/scripts/batch-package.ts --project <UUID> --batch-id <BATCH_ID> --out <OUT_DIR> --require-l4-runs
   bun projects/ALE/scripts/batch-package.ts --project <UUID> --batch-id <BATCH_ID> --out <OUT_DIR>
   ```
   - **区分命令**：`dispatch`（`pipeline/start/wait/show`）驱动 Worker SQLite DAG；`batch create/show/skip`（`cli/batches.ts`）仅写本地静态切片文件，**不派发任务**。
2. **单波满槽锁死（禁拆波）**：ALE（键名保留 `ale_calibrate_8plus1`，旧 v1 8轮已退役）默认 `formal_5plus1`=`6`槽、`formal_5`=`5`槽、`sample_3plus1`=`4`槽、`sample_3`=`3`槽；初牛（`chuniu_l4_rollout_3models`）默认 `formal_3models`=`3`槽、`sample_2models`=`2`槽、`pilot_1model`=`1`槽。禁压低 `max_parallel_subruns` 分波跑；内置 `early_stop_failed` 自动杀在途止损。
3. **零延迟补位与并行只读**：读 `/api/system/execution-queue` `capacity`；0 槽 `verify_gate`（`internal`）出题后立过并接标定。独立只读查询必须同轮并行。
4. **三路恢复决策表**：

| 判定依据 | 命令 | 机制与边界 |
| --- | --- | --- |
| **仅修判分器**（题面/输入未变，修 `grade.py`/`checks.py`） | `dispatch pipeline --project <UUID> --ids <UUID,...> --regrade-only --json` | 跳过 `verify_gate` 保轨迹与补丁，`regrade_only:true` 秒级重评（**0 模型调用**）接归档 |
| **基建/超时偶发或抽测升正式**（题包未变） | `dispatch pipeline --project <UUID> --ids <UUID,...> --reset-failed --json` | 仅对失败或 `sampling_qualified` 项传 `reset_failed:true` 单波重跑；其余不重跑 |
| **题面/参考解/立意缺陷**（全对、无解或硬筛阻断） | 改方向或生成建议后跑 `step dispatch author_question`（或 `dispatch pipeline --from auto`） | 生成新步骤 4 版本，自动使旧定制步骤失效并重走全链路 |

## 3. 通道、材料与轻量分页

- **通道**：`agent`（`redact`/`prepare`/步骤4/`queued_subruns`/评分）；`api`（提取、显式 `api_settings` 脱敏/整理、作答、API评分，槽不互转）；`web`（6槽 `--web`）；`offline`（CLI zip 作业台）；`remote`（旧工作流/无钩子作答）。
- **双源建题与垂类 Skill**：超限 PDF 或 `DOC/WPS/OFD` 先跑 `library files prepare`，再走 `POST /material-library/imports`。查 `/projects/:id/material-processing`（`aliases`/`original`）：① 数据库包/组合包用 `project materials onboard`、`library bundle create` 或 `dispatch pipeline --packages|--count|--bundles`（**Work固定一包一题**）；② 原件直通用 `direct-raw-questions` 或 `dispatch pipeline --source-dirs`；③ 多垂类传 `skill_path`（`projects/ALE/skill/` 为冻结 v1 目录，ALE Order v2 传 `legal` 或 `life_science`）。
- **轻量分页（禁拉全表）**：`/workflow-ids?kind=question&page=1&page_size=500`、`/questions?page=1&limit=200`、`/workflows/:id?view=status`、`/workflow-status?ids=...`（<=100）、`/dispatch-batches/:id?summary=1`、`/attempts/:id?wait_ms=30000&view=status`、`preparations?summary_only=true`、`redactions/:id/preview?metadata_only=true`。

## 4. 主项目交付矩阵与显式恢复

| 主项目 | 门控与单波槽位 | 交付与组包入口 |
| --- | --- | --- |
| 豆包法律/改题/医疗 | 法律/改题 `combined_material:true`；医疗逐份 DOCX | `/feishu-[draft-]sync`（验 `status=succeeded` & `verification.status=passed`）；`workflow delivery show --project <UUID> --all` |
| Work / Skill Dep. | Work 一包一题五件套；Skill Dep. 步骤4组包 | `workflow delivery-package download` / `skill-dependency download` |
| ALE | `skill_path` `legal`/`life_science` → `ale_verify_gate`(0槽) → `ale_calibrate_8plus1`(`formal_5plus1`=6槽) | 第8步归档；整批 `bun projects/ALE/scripts/batch-package.ts --project <UUID> --batch-id <ID> --out <DIR>` |
| 初牛 | `chuniu_harbor_verify_gate`(0槽) → `chuniu_l4_rollout_3models`(`formal_3models`=3槽，>60分早停) | 第8步归档；整批 `bun projects/初牛/scripts/batch-package.ts --project <UUID> --batch-id <ID> --out <DIR> --require-l4-runs` |

- **显式恢复**（[详情](../cli/README.md#显式恢复与交付确认)）：`workflow authoring restore|select`、`answer-score restore`、`library redaction revalidate`、`hook retry`、`attempt resume-hooks`、`workflow archive withdraw`、`workflow deleted-sources|restore-deleted`、`attempt cancel-waiting-score|cancel-stopped-executor`、`queue adopt|abandon-job|abandon-import|reconcile-failed`。
