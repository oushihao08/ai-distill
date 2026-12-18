<!-- 文件职责：说明 ALE 项目从单题出题、Harbor 1.0 + ALE 2.0 双容器动态验证、默认纯 formal_5 容器隔离标定、第 8 步单题自包含封包到多题 batch/ 交付的工具入口与零记忆流水线。 -->
# ALE Harbor 1.0 + ALE 2.0 标准交付流水线与工具说明

本目录实现《ALE 数据交付标准》（[`../materials/ALE数据交付标准.md`](../materials/ALE数据交付标准.md)）与 Harbor 1.0 + ALE 2.0 交付包契约（逐文件结构详见 [`../ALE交付包格式说明书.md`](../ALE交付包格式说明书.md)）的单题展开、确定性质检、单因子反例验证、离线双容器纯 `formal_5`（`gpt-6.3-astra` + `reasoning_effort = "medium"`，`5` 槽单波齐发；历史 `formal_5plus1` 自动归一为 `formal_5`）难度标定、第 8 步自包含单题 `<taskId>/` + `<taskId>.zip` 归档与多题 `batch/` 标准打包。

本地标定默认 `gpt-6.3-astra medium`。订单方案 B 指定 `gpt-6.1-sol high/xhigh`，交付前按买方确认配置另核。旧轨迹重评须显式提供原模型和档位，保持冻结输入一致。

## 零记忆 `<30s` 整期流水线标准 SOP（推荐 Agent 首选）

```sh
# 1) 一键启动流式持久化流水线（自动跳过已归档与已过门禁题，锁死默认纯 formal_5=5槽 单波齐发，串联 硬筛 -> 双容器标定 -> 第 8 步导出 <taskId>/ + <taskId>.zip）
bun run ai-distill dispatch pipeline --project <UUID> --all --json

# 2) 巡检状态摘要或有界等待至终态（最长支持 24h，默认 6h）
bun run ai-distill dispatch show --batch <BATCH_UUID> --summary --json
bun run ai-distill dispatch wait --batch <BATCH_UUID> --timeout 6h --json

# 3) 多题自动归集已归档产物并生成买方整批 batch/（含内置离线 reports/recompute_metrics.py + tokenizer_cache）与双向 SHA-256 压缩包
bun projects/阿里ALE/scripts/batch-package.ts --project <UUID> --batch-id <BATCH_ID> --out <OUT_DIR>
```

## 一、脚本职责一览

| 文件 | 公开入口与用途 | 副作用与边界 |
| --- | --- | --- |
| [`contracts.ts`](contracts.ts) | 7 大领域配额常量、9 字段 `AleCheckRecord`、原始轨迹 `model_turns`/`tool_calls`/Token 精确复算、线性插值分位数（P50/P90）与 LFS 指针检测 | 纯计算函数库，零 I/O |
| [`cage-tools.json`](cage-tools.json)、[`ale_grader_tail.py`](ale_grader_tail.py) | `ale_grader_tail.py` 为 ALE 专属 `verify_frozen_inputs`、`SubCheck(critical)`、`GradeReporter` 的唯一维护源；由 `cage-tools.json` 关联公共 `server/project-cage/python/ooxml_verifier_core.py` 自动拼装并分发至 `skill/assets/` 与 `skills/*/assets/` | 修改判分底座时只改 `ale_grader_tail.py`（或公共核心），运行 `bun scripts/runtime/sync-cage-tools.ts --project ALE`（出题前亦自动同步） |
| [`ale_grader_lib.py`](ale_grader_lib.py) | **[自动生成单文件，勿直接手改]** 标准公共判分底座库（含 `ExcelEvaluator` 双引擎重算、`DocxExtractor`、`MarkdownExtractor`、`match_case_id` 及 `GradeReporter`） | 由 `delivery.ts` 自动打入独立 Verifier 专用的 `tests/ale_grader_lib.py`，Agent 执行期不可见 |
| [`office_lint.py`](office_lint.py) | **[自动同步自 `server/project-cage/python/office_lint.py`]** 零业务知识通用格式/公式语法与重算回显工具 | 兼容历史 v1 工具挂载需求，自动同步维护 |
| [`docx-material.ts`](docx-material.ts) | 确定性输入材料构建与解析入口（委托 `server/project-cage/deterministic-materials.ts`）：支持原件二进制直通、分册 `001-<整理标题>.docx`、合册混合 PDF（`案卷材料_第XX册.pdf`）、去留白图像 PDF 及兼容合册 `附件N.docx` 装配至 `environment/data/` | 纯计算与受控本地转换，零数据库或网络访问 |
| [`archive.ts`](archive.ts) | 工作台第 8 步归档准备入口（委托共用 `server/project-cage/archive-helper.ts`）：校验并读取本题冻结来源附件装填 `input.attachments`；经 `realpath` 防越界与零软链校验定位 `.storage/<workflow_id>/custom-steps/ALE/staged/tasks/<taskId>/`（兼容 `staged/<taskId>/`），存在 `trajectories/`、`evidence/` 或同契约复评 `tests/grade.py` 时写入 `input.ale_staged`，`readConfig()` 返回 `null` 不占 Agent 槽位 | 由 `project-delivery.ts` 动态加载，绝不向子进程传递任何凭证 |
| [`delivery.ts`](delivery.ts) | 工作台第 8 步自动归档子进程入口与 `--from-draft` CLI：按 Harbor 1.0 + ALE 2.0 展开自包含单题目录 `<taskId>/`（`README.md`、`manifest.json`、`checksums.sha256`、`images.json`、`task.toml`、camelCase `task_card.json`、`instruction.md`、`environment/{Dockerfile,README.md,data/,requirements.lock}`［可选 `wheels/`、`offline_pkgs/`］、`tests/{Dockerfile,test.sh,grade.py,ale_grader_lib.py,rubric.json,runtime/data/,reference/}`、`solution/{solve.sh,reference_output/}`、`trajectories/run_001..run_005/`、**9 份 `evidence/*.json`**、`reports/`、`rights/`），实跑动态反例与轨迹产物离线重评，导出 `<taskId>.zip` 与统一交付回执 `delivery-package.json` | 仅写指定输出目录；拒绝任何符号链接；输出的 `<taskId>/` 可直接作为单题交付包或 `batch-package.ts` 输入，`<taskId>.zip` 支持工作台与 CLI `workflow delivery-package download` 一键下载 |
| [`container-mcp-bridge.ts`](container-mcp-bridge.ts) | 隔离单容器 Stdio MCP 桥（向被测 Agent 暴露工具 `ale_container/run_shell`）：采用 `48KiB` 固定头部 + 环形真尾部 `Buffer` 流式收集与 UTF-8 多字节字符边界安全截断，超长输出自动将完整缓冲（`<=8MiB`）落盘至容器 `/tmp/.ale_cmd_<seq>_<stream>.log`（支持 `/workspace/tmp` 回退） | 进程内存锁死单一离线 `ale-run-<uuid>` 容器，零宿主机逃逸 |
| [`docker-build.ts`](docker-build.ts) | Agent、Verifier 和软件移除对照共用构建入口。macOS 且宿主缺 Buildx 时，按本次 Docker endpoint 定位 Colima profile，核对宿主与 VM 的 daemon ID 后，以 VM 内默认 BuildKit 构建并加载回同一 daemon；上下文须位于 VM 可读的共享家目录。 | 保留原构建标签、离线参数、取消和总超时；无 daemon 身份凭据或上下文不可见时报告错误。 |
| [`order-v2.ts`](order-v2.ts) | Harbor 1.0 + ALE 2.0 核心契约、`auditOrderV2DeliveryReadiness()` 静态就绪审计、双容器冒烟（Agent `environment/Dockerfile` + Verifier `tests/Dockerfile`，无参 `bash /tests/test.sh` → `/logs/verifier/reward.txt`）、`evaluateOrderV2BuyerMetrics()` 买方 5 项定量对账、**9 份 `evidence/*.json`**（含 `configuration_freeze.json`、`package_format.json`）合成、内置离线 `reports/recompute_metrics.py` + `tokenizer_cache` 注入与批次组包 | Docker 构建上下文严格限定对应子目录且拒收软链 |
| [`order-v2-calibrate.ts`](order-v2-calibrate.ts) | Harbor 1.0 + ALE 2.0 双容器隔离标定运行器（唯一标定执行入口）：提供 `preflightTask()` 输入预检、在锁定离线 Agent 容器（`--network none`，`/workspace/data` → `/workspace/submission`）内经 `server/agent/runAgent()` + MCP `ale_container/run_shell`（默认 `gpt-6.3-astra` + `reasoning_effort = "medium"`）执行单槽标定/对照子运行，落盘 `trajectories/run_001..run_005/{messages.json, metadata.json}` 并启动独立 Verifier 容器执行无参 `bash /tests/test.sh` 判分；同时导出 `regradeOrderV2SavedRun()` 供 `regrade_only` 零 Token 秒级重评已有产物 | 仅在目标暂存题包 `trajectories/`（及可选 `control_trajectories/`）写入当前 `run_id` 结果 |
| [`verify-task.ts`](verify-task.ts) | 单题全量质检器：检查文件齐备/UTF-8/LF/可执行权限/零 LFS、Harbor 1.0 + ALE 2.0 契约与 `agentMustDo` 隔离、双容器真值隔离、`rubric.json` 七要素与 `pass_threshold: 1.0`、动态基线与单因子反例（`--execute`，强制 `B01`/`B03`/`B03_AUTO` 精确 `1.0`）及轨迹防 hack 审查（`--require-runs`） | 默认只读；`--execute` 对 v2 调用固定镜像内无参 `/tests/test.sh`，v1 沿用宿主临时沙盒。 |
| [`batch-package.ts`](batch-package.ts) | 多题整批 `batch/` 组包器：逐题强校验已归档 `<taskId>/`、拦截重复/同构题（5-gram Jaccard `< 0.60`）与超配额领域、归集 `batch/tasks/<taskId>/`、生成 `manifest.json`、`checksums.sha256`、`images.json`、`rights/`（`sources.json`、`LICENSE.txt`）、`reports/`（`deduplication.json`、`contamination.json`、`domain_coverage.json`、`resource_statistics.json`、`review.md` + 内置离线 `recompute_metrics.py` 与 `tokenizer_cache/`）及 `<batch_id>.zip` | 目标已存在时拒绝覆盖；自动执行 ZIP 内外 SHA-256 双向一致性核验 |
| [`grader-and-lint.test.ts`](grader-and-lint.test.ts)、[`delivery-closure.test.ts`](delivery-closure.test.ts) | 公共判分库、`delivery.ts` 第 8 步单题封包、`order-v2-calibrate.ts` 预检与 `batch-package.ts` 整批双向哈希闭环测试 | 临时沙盒运行，自动清理 |

---

## 二、ALE 七步全链路交付 SOP

### 步骤 1：领域配额核查与异构立意
1. 使用三大主力垂类 Skill（`skills/legal/`、`skills/life_science/`［生命科学与医疗健康双域］或 `skills/manufacturing/`［制造与工业工程］；根 `skill/` 为冻结 v1 兼容目录）确定 `taxonomy`（`domain_code` / `subdomain_code`），确保域内子方向均衡且不超单域上限。
2. 生成本题私有 `canary`（写入 `tests/rubric.json`）与 `# harbor-canary GUID <uuid>`（写入 `task.toml`、双 `Dockerfile`、`solve.sh`、`test.sh`、`grade.py`），确认 `instruction.md` 5-gram Jaccard `< 0.60`。

### 步骤 2：Harbor 1.0 + ALE 2.0 双容器任务包与参考原生产物构建
1. 按所选垂类 `skills/<domain>/SKILL.md` 完成 `/workspace/data/` 全卷穿透、真实专业软件 1:1 声明（排除 `numpy`/`scipy`/`pandas`/`openpyxl`/`python-docx`）与双向追溯矩阵核查（零隐藏义务、零剧透、`agentMustDo` 3–9 项禁入题面）。
2. 从工作台草稿 `result.json` 展开单题包：
   ```sh
   bun projects/阿里ALE/scripts/delivery.ts \
     --from-draft /绝对路径/result.json \
     --materials-dir /绝对路径/输入材料目录 \
     --out /绝对路径/输出目录 \
     --execute
   ```

### 步骤 3：动态基线、`no-op` 与单因子反例验证
运行 `verify-task.ts --execute` 核验 `solution/reference_output/` 与 `tests/reference/variants/`：
```sh
bun projects/阿里ALE/scripts/verify-task.ts /绝对路径/<taskId> --execute --out check_records.json
```
必须同时满足：
- `B01` 参考成品基线：精确 `normalized_score == 1.00`、`key_gates_passed == true`、`success == true`（Verifier `reward.txt == "1.000000"`）；
- `B02` 空提交 `no-op`：v2 要求评分容器正常退出、`reward.txt` 数值恰为 0 且 `success == false`。诊断项可保留部分分。v1 仍要求 `normalized_score == 0.0`。
- `B03` 合法等价解与 `B03_AUTO` 多列备注扰动：精确 `normalized_score == 1.00` 且 `success == true`（零误罚）；
- 变体按 manifest 的 `expect_pass` / `expect_task_fail` 声明核对实际二值结果，两者同时存在时必须互为否定。历史未声明记录仅按 `kind` 恢复预期，变体编号不决定验收规则，错误解的中间部分分不设额外上限。
- 所有变体若声明 `target_criterion_id`，该项须实际失分；`must_remain_passed_ids` 各项须保留满分通过。`equivalent_pass` 须实际通过且产物与参考基线存在字节差异，原封不动复制基线不能充当等价变体验证。

同一 Worker 内，v2 动态 QA、预检和归档只在基础镜像、规范化构建上下文与冻结题包均相同时复用已构建的 Verifier。B01、空答和逐变体按探针名、实际投影后的提交字节与权限、同一不可变 Verifier ID/题包哈希复用进程内实测结果。重启后重新实测。三次从头运行参考解、软件移除与恢复、五份独立作答及重评从不使用这些探针的结果。测试文件从 Verifier 自身容器层读取，宿主仅提供只读提交数据及可写日志；v2 缺少冻结评分镜像时禁止退回宿主 Python。

### 步骤 4 & 5：离线双容器纯 `formal_5` 单波并发难度标定与定量对账
1. 冻结题面、`environment/Dockerfile`、`tests/Dockerfile`、参考解与 `tests/`；工作台定制步骤（持久化 `step_key: "ale_calibrate_8plus1"`）默认采用纯 **`formal_5`（`gpt-6.3-astra` + `reasoning_effort = "medium"`，`5 路标定 = 5 槽` 单波原子齐发；快速抽测 `sample_3` = `3` 槽；历史 `formal_5plus1`/`sample_3plus1` 自动归一）**；构建双镜像后单飞执行 0 Token 冒烟预检（Agent 容器运行 `/solution/solve.sh` 产出 `/workspace/submission/*` → 独立 Verifier 容器运行无参 `bash /tests/test.sh` 验证 `/logs/verifier/reward.txt == "1.000000"`）。
2. 每路子运行在独立干净离线容器内经 `order-v2-calibrate.ts` + `server/agent/runAgent()` + MCP `ale_container/run_shell` 无共享状态运行，落盘 `trajectories/run_001..run_005/{messages.json, metadata.json}` 并经隔离 Verifier 容器执行 `bash /tests/test.sh` 判分；默认早停策略在数学必败态（`4/4` 过易或 `≥3/5` 超时）取消剩余运行。需要收齐本批全部五次实际观测时，派发明确设置 `complete_all_subruns: true`，等待五次终态后按同一买方门槛裁决；用户取消、单路时限与基建错误照常处理。
3. 核验买方定量门控：5 次独立运行中成功 **1–3 次（20%–60%，`reward === 1`）**、超时 `< 3/5`、`avg_tool_calls >= 10`、`avg_trajectory_tokens >= 128,000`、`avg_professional_software_calls >= 5`、每款声明专业软件在 5 次中至少调用 1 次、至少 1 次满分运行调用全部已声明专业软件。若仅修补 `tests/grade.py` 而题面未变，运行 `dispatch pipeline --project <UUID> --ids <UUID> --regrade-only` 秒级离线重评；若题面或环境需调整，回退步骤 4 生成新版本后整组重跑。

### 步骤 6：9 份逐题证据合成与第 8 步单题自包含归档（`<taskId>/` + `<taskId>.zip`）
1. 自动合成并校验全部 **9 份 `evidence/*.json`**：`preflight.json`、`software_gate.json`、`rubric_map.json`、`solvability.json`、`negative_controls.json`、`calibration.json`、`env_reproduce.json`、`configuration_freeze.json`、`package_format.json`。
2. 工作台第 8 步归档由 `archive.ts` → `delivery.ts` 自动同步已验证的 `trajectories/run_001..run_005/`、`evidence/*.json` 与同契约 `tests/grade.py`，复验无误后输出自包含单题目录 `<taskId>/`、单题压缩包 `<taskId>.zip` 及 `delivery-package.json` 回执。

### 步骤 7：多题 `batch/` 标准组包、内置离线复算与买方冻结接收
1. 按期次自动归集全部已归档 `<taskId>/` 执行组包器：
   ```sh
   bun projects/阿里ALE/scripts/batch-package.ts --project <UUID> --batch-id <BATCH_ID> --out <OUT_DIR>
   ```
2. 组包器输出完整 Harbor 1.0 + ALE 2.0 批次结构（详见 [`../ALE交付包格式说明书.md`](../ALE交付包格式说明书.md)）：
   - `batch/manifest.json`（`schema_version: "ale.order_v2.manifest.v2"`）、`batch/checksums.sha256`、`batch/images.json`、`batch/rights/{sources.json, LICENSE.txt}`
   - `batch/reports/{deduplication.json, contamination.json, domain_coverage.json, resource_statistics.json, review.md, recompute_metrics.py, tokenizer_cache/}`（支持零外网离线一键复算 Token、5-gram Jaccard 与各项汇总指标）
   - `batch/tasks/<taskId>/...` 与 `<batch_id>.zip`（自动通过 ZIP CRC 与内外 SHA-256 双向核验）
3. 提交买方执行技术复核与分层难度复测，**双方书面确认并冻结哈希后方为正式接收**。

## 运行身份与证据边界

正式环境使用买方指定基础镜像及摘要；本地兼容镜像的历史运行仅证明其当时运行结果。双镜像身份、题包文件哈希与实际回执共同绑定证据，缺失或不匹配时记录 `unrun/null`。出题、静态检查、单测成功均不生成参考解、软件门禁或真实模型成功记录。

`rights_files` 接收作者提供的 `sources.json` 与 `LICENSE.txt` 并原样归档。未提供来源或授权依据时保持 `unknown/not_provided`，授权内容由人工或 Agent 对原始依据核对。已验证暂存题包归档时保留冻结输入字节，禁止重生成附件后沿用旧轨迹。
