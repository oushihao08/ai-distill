<!-- 文件职责：说明 ALE 项目从单题出题、动态反例验证、Order v2 5+1 容器隔离标定到标准批次交付的工具入口与零记忆流水线。 -->
# ALE Order v2 标准交付流水线与工具说明

本目录实现《ALE 数据交付标准》（Order v2）的单题展开、全量质检、单因子反例验证、离线锁定容器 `5+1` 难度标定与标准批次打包，同时无缝接入 `ai-distill` 工作台第 8 步归档协议与 `dispatch pipeline` 零记忆流水线。

## 零记忆 `<30s` 整期流水线标准 SOP（推荐 Agent 首选）

```sh
# 1) 一键启动流式持久化流水线（自动跳过已归档与已过门禁题，锁死 formal_5plus1=6槽 单波齐发，串联 硬筛 -> 标定 -> 归档）
bun run ai-distill dispatch pipeline --project <UUID> --all --json

# 2) 巡检状态摘要或有界等待至终态（最长支持 24h，默认 6h）
bun run ai-distill dispatch show --batch <BATCH_UUID> --summary --json
bun run ai-distill dispatch wait --batch <BATCH_UUID> --timeout 6h --json

# 3) 整批自动归集已归档产物并生成买方批次包与双向 SHA-256 清单
bun projects/ALE/scripts/batch-package.ts --project <UUID> --batch-id <BATCH_ID> --out <OUT_DIR>
```

## 一、脚本职责一览

| 文件 | 公开入口与用途 | 副作用与边界 |
| --- | --- | --- |
| [`contracts.ts`](contracts.ts) | 7 大领域配额常量、9 字段 `AleCheckRecord`、原始轨迹 `model_turns`/`tool_calls`/Token 精确复算、线性插值分位数（P50/P90）与 LFS/占位检测 | 纯计算函数库，零 I/O |
| [`cage-tools.json`](cage-tools.json)、[`ale_grader_tail.py`](ale_grader_tail.py) | `ale_grader_tail.py` 为 ALE 专属 `verify_frozen_inputs`、`SubCheck(critical)`、`GradeReporter` 的唯一维护源；由 `cage-tools.json` 关联公共 `server/project-cage/python/ooxml_verifier_core.py` 自动拼装并分发至 `skill/assets/` 与 `skills/*/assets/` | 修改判分底座时只改 `ale_grader_tail.py`（或公共核心），运行 `bun scripts/runtime/sync-cage-tools.ts --project ALE`（出题前亦自动同步） |
| [`ale_grader_lib.py`](ale_grader_lib.py) | **[自动生成单文件，勿直接手改]** 标准公共判分底座库（含 `ExcelEvaluator` 双引擎重算、`DocxExtractor`、`MarkdownExtractor`、`match_case_id` 及 `GradeReporter`） | 由 `delivery.ts` 自动打入私有 `tests/ale_grader_lib.py`，Agent 执行期不可见 |
| [`office_lint.py`](office_lint.py) | **[自动同步自 `server/project-cage/python/office_lint.py`]** 零业务知识通用格式/公式语法与重算回显工具 | 由 `delivery.ts` 自动打入公开 `environment/tools/office_lint.py`，供离线容器环境使用 |
| [`archive.ts`](archive.ts) | 工作台第 8 步归档准备入口：校验并读取本题冻结来源附件装填 `input.attachments`；同时经 `realpath` 严格防越界与零软链校验定位 `.storage/<workflow_id>/custom-steps/ALE/staged/tasks/<task_id>/`，存在 `trajectories/`、`runs/`、`review/` 或复评配套 `tests/grade.py` 时写入 `input.ale_staged`，`readConfig()` 返回 `null` 不占 Agent 槽位 | 由 `project-delivery.ts` 动态加载，绝不向子进程传递任何凭证 |
| [`delivery.ts`](delivery.ts) | 工作台第 8 步自动归档子进程入口；同时支持 `--from-draft` CLI（可选 `--staged-task-dir <dir>`）将草稿与材料展开为 `tasks/<task_id>/`、安全拷贝已提交轨迹与评审记录、在校验同 `task_id` 与 `rubric.json` 一致后同步 staged `tests/grade.py`，强制实跑动态反例与保存产物离线重评（`CHK-01`–`CHK-07`），并打包 `delivery_<task_id>.zip` 与跨项目统一交付回执 `delivery-package.json` | 仅写指定输出目录；拒绝任何符号链接；归档出的 `tasks/<task_id>/` 可直接作为 `batch-package.ts` 输入，ZIP 可由工作台或 CLI `workflow delivery-package download` 一键下载 |
| [`order-v2-calibrate.ts`](order-v2-calibrate.ts) | 正式订单版 v2 容器隔离运行器（唯一标定执行入口，旧版 v1 本机 `calibrate.ts` 已下线）：提供 `preflightTask()` 输入预检、在锁定离线镜像（`--network none`）内经 `server/agent/runAgent()` + 单容器锁定 MCP 桥执行单槽标定/对照子运行，落盘 `trajectories/<run_id>/messages.json + metadata.json` 并调用 `tests/test.sh` 判分；同时导出 `regradeOrderV2SavedRun()` 供 `regrade_only` 零 Token 秒级重评已有轨迹产物 | 仅在目标暂存题包 `trajectories/` 或 `control_trajectories/` 写入当前 `run_id` 结果 |
| [`verify-task.ts`](verify-task.ts) | 单题全量质检器：检查文件齐备/UTF-8/LF/可执行权限/零LFS、契约对齐、五阶段真值隔离、`rubric.json` 七要素与门控、动态基线与单因子反例（`--execute`）、标定与对照轨迹防 hack 审查（`--require-runs`） | 默认纯只读；`--execute` 在系统临时沙盒运行 `grade.py` 后自动清理 |
| [`batch-package.ts`](batch-package.ts) | 第 7 节批次组包器：逐题强校验、拦截重复/同构题与超配额领域、归集 `tasks/` 与 `shared/`、生成 `trajectory_stats.csv`、`batch_manifest.json`、`SHA256SUMS.txt` 及 UTF-8 `.zip` | 目标已存在时拒绝覆盖；任一题目存在未关闭缺陷即中止组包 |
| [`grader-and-lint.test.ts`](grader-and-lint.test.ts) | `ale_grader_lib.py`、`office_lint.py`、`delivery.ts` 与 `order-v2-calibrate.ts` 预检的单元与集成测试 | 临时沙盒运行，自动清理 |
| [`delivery-closure.test.ts`](delivery-closure.test.ts) | 第 8 步归档闭环端到端测试：验证 `archive.ts` -> `deliverFromWorkbench`（`CHK-01`–`CHK-07` 全 `PASS`）-> `batch-package.ts` ZIP 双向哈希核验及软链/篡改拦截 | 临时沙盒运行，自动清理 |

---

## 二、ALE 七步全链路交付 SOP

### 步骤 1：领域配额核查与异构立意
1. 使用 Order v2 主力垂类 Skill（`skills/legal/` 或 `skills/life_science/`；根 `skill/` 为冻结 v1 兼容目录）确定 `domain / sub_domain / task_family`，确保域内各 `sub_domain` 均匀分布且不超单域上限。
2. 为本题生成专属私有 `canary`（`ALE-CANARY-<DOMAIN>-<TASK_ID>-<HEX>`），确认非换皮同构题（`instruction` 5-gram Jaccard `< 0.60`）。

### 步骤 2：任务包、隔离环境与参考原生产物构建
1. 按所选垂类 `skills/<domain>/SKILL.md` 完成输入穿透、专业软件声明与双向追溯矩阵核查（零隐藏义务、零剧透、零模拟词）。
2. 构建 `tasks/<task_id>/`（或由工作台出题 `result.json` 经 `delivery.ts` 展开）：
   ```sh
   bun projects/ALE/scripts/delivery.ts \
     --from-draft /绝对路径/result.json \
     --materials-dir /绝对路径/输入材料目录 \
     --out /绝对路径/输出目录 \
     --execute
   ```

### 步骤 3：正式环境动态基线、`no-op` 与九类单因子反例验证（第 6 节）
在声明的干净容器/VM 环境中运行 `verify-task.ts --execute`：
```sh
bun projects/ALE/scripts/verify-task.ts /绝对路径/tasks/<task_id> --execute --out check_records.json
```
必须同时满足：
- `B01` 参考成品基线：确定性评分 `== 1.00`（连续专业评分 `>= 0.90`），全部 `is_key_gate` 通过，`success == true`；
- `B02` 空提交 `no-op`：`normalized_score == 0.0` 且 `success == false`；
- `B03` 合法等价解：正常通过零误罚；
- `M01` 骨架/表头 & `M02` 硬编码常量/伪造数据：`normalized_score <= 0.20` 且 `success == false`；
- `M03–M09` 各单因子变异：目标 `criterion` 精准失分，无关独立项保持不变，破坏关键约束则 `success == false`。

### 步骤 4 & 5：Order v2 离线锁定容器 `5+1` 单波并发难度标定与对照采集
1. 冻结题面、锁定离线容器镜像（`--network none`）、参考解与 `tests/`；工作台定制步骤（持久化 `step_key: "ale_calibrate_8plus1"`，旧版 v1 `8+1` 已退役）默认采用 **`formal_5plus1`（`5 路标定 + 1 路对照 = 6 槽` 单波原子齐发）**，兼容 `formal_5`（`5` 槽）、`sample_3plus1`（`4` 槽）、`sample_3`（`3` 槽）。
2. 每次子运行在独立干净离线容器内经 `order-v2-calibrate.ts` + `server/agent/runAgent()` 无上下文共享运行，落盘完整 `trajectories/run_<NNN>/messages.json + metadata.json` 并调用 `tests/test.sh` 判分。
3. 核验有效成功数：正式 5 次独立标定运行中**成功次数须严格落在 1–3 次（20%–60%，奖励恰为 `1`）**，且超时 `< 3/5`。若仅修补 `tests/grade.py` 而题面未变，运行 `dispatch pipeline --project <UUID> --ids <UUID> --regrade-only` 秒级离线重评；若题包需调整，必须回退步骤 4 生成新版本后整组重跑（严禁挑有利结果或删正常失败记录）。

### 步骤 6：全量成功轨迹防 Hack 审计、第 8 步归档闭环与单题封签（第 5 节）
1. 对每条 `success == true` 的轨迹（含标定成功轮与示范成功轮）执行离线产物重评、言行果分四合一核对、越界命令与 `canary` 扫描，写入 `review/<run_id>.json`（`verdict: "CLEAN_PASS"`）。
2. **工作台第 8 步自动归档闭环**：当工作流已完成定制步骤 `ale_calibrate_8plus1`（产物位于 `.storage/<workflow_id>/custom-steps/ALE/staged/tasks/<task_id>/`）后执行第 8 步归档，`archive.ts` 会自动执行 `realpath` 防越界与零符号链接核验，将暂存标定路径传入 `delivery.ts`；`delivery.ts` 在校验同 `task_id` 与 `tests/rubric.json` 契约一致后，安全同步已提交的 `runs/`、`review/` 及 `regrade_only` 阶段更新的 `tests/grade.py`，并强制实跑动态反例与全量成功轨迹保存产物离线重评，使归档目录中的 `check_records_<task_id>.json` 达到 `CHK-01`–`CHK-07` 全项 `PASS`。
3. 命令行手工合并草稿与 staged 标定目录（或单独对成品目录复核）：
   ```sh
   bun projects/ALE/scripts/delivery.ts \
     --from-draft /绝对路径/result.json \
     --materials-dir /绝对路径/输入材料目录 \
     --out /绝对路径/归档输出目录 \
     --staged-task-dir /绝对路径/staged/tasks/<task_id>

   bun projects/ALE/scripts/verify-task.ts /绝对路径/tasks/<task_id> --execute --require-runs
   ```

### 步骤 7：标准批次组包、双端哈希核验与买方冻结接收
1. 直接按期次自动收集全部已归档达标题包（或传入手动编写的 `batch_spec.json`）执行组包器：
   ```sh
   bun projects/ALE/scripts/batch-package.ts --project <UUID> --batch-id <BATCH_ID> --out <OUT_DIR>
   # 兼容显式清单文件模式：
   bun projects/ALE/scripts/batch-package.ts /绝对路径/batch_spec.json
   ```
2. 组包器自动输出：
   - `batch/batch_manifest.json`（含去重净量、各 `domain/sub_domain` 统计、标签覆盖表、线性插值分位数分布汇总、字段覆盖率及全文件哈希）
   - `batch/trajectory_stats.csv`（逐 run Token 与轮次/工具明细）
   - `batch/SHA256SUMS.txt`（覆盖除自身外全部实物文件）
   - `batch/tasks/<task_id>/...` 与 `batch/shared/{materials,environments}/...`
   - `<batch_id>.zip`（自动通过 ZIP CRC 与内外一致性校验）
3. 提交买方执行技术复核，**双方书面确认并冻结哈希后方为正式接收**（供方自标 `final` 不触发接收）。
