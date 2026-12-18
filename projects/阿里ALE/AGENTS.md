<!-- 文件职责：约束 AI 与维护者在 ALE 项目目录中的出题、双容器环境构建、可执行评分、5 槽标定与交付封包边界。 -->
# ALE 项目：AI 协作与工作事实

适用于 `projects/阿里ALE/`（持久化 `project_key = "ALE"`，双兼容 `parent_name = "阿里ALE" | "ALE"`）主项目及各期工作流。本文件说明本地规则来源、Skill 入口、Harbor 1.0 + ALE 2.0 执行契约与验证边界；项目状态、题目数量及运行结果须查当前工作台 API 或实际交付目录，不能从本文推断。

## 规则与入口导航

- **项目权威需求与格式说明书**：
  - 买方正式订单验收标准基线：[`materials/ALE数据交付标准.md`](materials/ALE数据交付标准.md)（2026-11-27 同步自正式订单版《ALE 数据交付标准》，取代原 2026-10-19 需求沟通 v1 稿）。
  - Harbor 1.0 + ALE 2.0 逐文件交付包格式手册：[`ALE交付包格式说明书.md`](ALE交付包格式说明书.md)（规定双容器架构、`/workspace/data` → `/workspace/submission` 买方原生产物契约、无参 `bash /tests/test.sh`、9 键 camelCase `task_card.json`、9 份 `evidence/*.json`、离线 `reports/recompute_metrics.py` + `tokenizer_cache`、`128K` 可观测轨迹 Token 精确对账、100% 宿主机工具封锁及单题 `<taskId>/` + `<taskId>.zip` / 整批 `batch/` 契约）。
- **Agent 出题与任务包构建方法**：沙盒出题一律优先读取本次任务挂载的 `input/project-context/skill/SKILL.md`（ALE 2.0 统一传 `skill_path` 使用三大主力垂类 [`skills/legal/SKILL.md`](skills/legal/SKILL.md)［法律与商事金融］、[`skills/life_science/SKILL.md`](skills/life_science/SKILL.md)［生命科学与医疗健康双域：`life_science` + `health_medicine`］或 [`skills/manufacturing/SKILL.md`](skills/manufacturing/SKILL.md)［制造与工业工程：`engineering` 等］；根目录 `skill/SKILL.md` 为历史 v1 冻结兼容目录，受规则指纹保护不得改动），严禁跨目录混读其他 Skill。`materials/`、`skill/` 与 `skills/` 参与指纹计算，**禁止**在其内部或题目附件目录放置目录 `README.md`、临时文件、运行日志或无关说明。
- **交付与质检工具链**：见 [`scripts/README.md`](scripts/README.md) 与 [`custom-steps/README.md`](custom-steps/README.md)。
  - 工作台第 8 步归档钩子：`scripts/delivery.ts`（导出自包含单题包 `<taskId>/` + `<taskId>.zip` 与统一回执 `delivery-package.json`）。
  - 单题全量质检与单因子反例核验：`scripts/verify-task.ts`。
  - 多题整批组包与双向哈希签名：`scripts/batch-package.ts`（汇总 `batch/` + `<batch_id>.zip`）。

## Harbor 1.0 + ALE 2.0 双容器架构与核心契约

1. **100% 离线双容器物理隔离架构**：
   - **Agent 执行容器（`environment/Dockerfile`）**：锁死官方固定摘要镜像 `agentslastexam/ale-ubuntu22-docker:v1.1@sha256:0b223c5042bedfa78f37f17881f6b410aa3d745310b667e5dff62637363c5085`；**严禁**任何 `apt-get update`、`apt-get install`、`curl`、在线 `pip install` 或在线 `install.packages()`；优先复用基镜预装软件，确需额外包时必须打包**完整传递 `.deb` 动态库闭包**（零缺失 `libsuitesparseconfig5`、`libltdl7`、`r-cran-*` 等运行时依赖）与**匹配容器 Python ABI 的 `.whl`**（`--no-index --only-binary=:all: --find-links=/tmp/wheels`），确保 `docker build --platform linux/amd64 --network=none --pull=false` 零报错通过；只读拷入 `environment/data` → `/workspace/data`（文件 `chmod 444`、`touch -d @0`），创建可写提交区 `/workspace/submission`（默认采用买方原生结构化与专业软件产物：`audit.sqlite`［或随包 `.duckdb`］+ `GLPK`/`CBC`/`HiGHS`/`R`/生信 CLI 原生输出 + 精确 Schema `CSV`/`TSV`/`JSON`；仅当动态公式联动固有必要时选配 `.xlsx`，禁止强制 `.docx` 自然语言散文正则判分与 PDF 转图 Base64），末尾切回 `USER user` 与 `WORKDIR /workspace`；参考解清洁产物无额外子目录嵌套存放于 `solution/reference_output/`。
   - **独立校验器容器（`tests/Dockerfile` + 无参 `tests/test.sh`）**：`task.toml` 声明 `version = "1.0"`、`[metadata] dataset_version = "2.0"` 与 `[verifier] timeout_sec = 600.0, environment_mode = "separate"`；`tests/Dockerfile` 基于同一固定摘要基础镜像离线构建，无参执行 `bash /tests/test.sh` 驱动清洁 `pytest` 套件或精简 `/tests/grade.py`（按 `instruction.md` 显式表名/列名读取，允许等价列顺序；数值与容差按单位、精度与数值方法集中于单一权威 `ground_truth.json` / `scoring.py` 常量源），向 `/logs/verifier/reward.txt` 写入 `"1.000000"` 或 `"0.000000"` 并写出 `/logs/verifier/metrics.json`。
   - **100% 宿主机工具封锁（Host-Tool Lockdown）**：标定运行期间统一经单容器锁定的 Stdio MCP 桥**仅暴露唯一工具 `ale_container/run_shell`**；宿主机 `apply_patch`、`view_image`、`code_mode_host`、宿主机工作区 `data/` 副本拷贝以及宿主机 `/tmp` 绑定挂载**全部禁用**，全程 `--network=none` 零宿主机逃逸。

## 零记忆 `<30s` 流水线标准 SOP 与满槽单波并发铁律

1. **三步零记忆标准 SOP（推进整期或新建题全链路首选，禁止手写清单或逐题串行等）**：
   ```sh
   # 1) 启动流式持久化流水线（默认跳过已归档与已过门禁项，锁死默认纯 formal_5 = 5 槽单波齐发，串联 ale_verify_gate -> ale_calibrate_8plus1 -> 第 8 步归档 <taskId>/ + <taskId>.zip）
   bun run ai-distill dispatch pipeline --project <UUID> --all --json
   # （本地原件直通新建题全链路：--source-dirs projects/阿里ALE/raw-materials/包01,... --skill-path legal|life_science|manufacturing）

   # 2) 巡检进度或有界等待（最长 24h，默认 6h；超时返回退出码 3 不中断后台运行）
   bun run ai-distill dispatch show --batch <BATCH_UUID> --summary --json
   bun run ai-distill dispatch wait --batch <BATCH_UUID> --timeout 6h --json

   # 3) 买方标准多题整批封包与双向 SHA-256 核验（输出 batch/ + <batch_id>.zip，含内置离线 reports/recompute_metrics.py + tokenizer_cache）
   bun projects/阿里ALE/scripts/batch-package.ts --project <UUID> --batch-id <BATCH_ID> --out <OUT_DIR>
   ```
   - 区分命令职责：`dispatch` 驱动服务端 Worker 持久化有向无环图；`batch create`（`cli/batches.ts`）仅生成本地静态切片文件，不触发后台执行。
2. **纯 `formal_5` 单波全量并发（退役 `formal_5plus1` / `sample_3plus1` 对照路，严禁拆波试探）**：运行 ALE Order v2 标定时（持久化数据库步骤键保留历史名 `ale_calibrate_8plus1`，旧版 v1 本机 `8+1` 与带 `gpt-5.6-sol` 对照路的 `formal_5plus1`/`sample_3plus1` 均已退役）：
   - **`formal_5`（本地默认，`5x gpt-6.3-astra` + `reasoning_effort = "medium"`）必须单波原子齐发全部 `5` 个槽位（`max_parallel_subruns = 5`，`0` 路对照运行）**；历史传入的 `formal_5plus1` 自动归一化为纯 `formal_5`（`0` 路 `gpt-5.6-sol` 对照）；
   - **`sample_3`（快速冒烟抽测）一次原子齐发全部 `3` 个槽位（`max_parallel_subruns = 3`）**。
   - **严禁**先跑 3 个再补跑 2 个、严禁压低 `max_parallel_subruns` 拆波串行等待。成本止损由标定前 0 Token 单飞双容器冒烟预检（`/solution/solve.sh` + `bash /tests/test.sh`）及显式早停策略保障。需要完整五次观测时设 `complete_all_subruns: true`，保留全部五次结果后统一判断；用户取消和真实基建故障仍立即终止保障。
3. **三路故障恢复决策表**：
   - **仅修补 `tests/grade.py` / `scoring.py` 或评分容差（题面与 `/workspace/data` 输入未改）**：运行 `bun run ai-distill dispatch pipeline --project <UUID> --ids <UUID,...> --regrade-only --json`（自动跳过 `ale_verify_gate` 保护已落盘轨迹，0 模型调用秒级重评并衔接第 8 步重新封包 `<taskId>.zip`）。
   - **容器/基建偶发报错、超时熔断或 `sample_3` 抽测升正式 `formal_5`（题包未变）**：运行 `bun run ai-distill dispatch pipeline --project <UUID> --ids <UUID,...> --reset-failed --json`（仅对失败或抽测项传 `reset_failed: true` 单波满槽重跑）。
   - **题面、参考解或难度立意不达标（`0/5` 无解、`4–5/5` 过易、可观测轨迹 Token `< 128K` 或 `ale_verify_gate` 结构阻断）**：修订方向或生成返修建议后重跑步骤 4（`step dispatch author_question --skill-path legal|life_science|manufacturing` 或 `dispatch pipeline --from auto`），自动使旧定制步骤失效并重走全链路。

本地 `formal_5` 的五路完成状态只表示本地标定结果，正式交付前须按订单或买方书面变更核对真实模型及档位。

## 六道硬性状态边界（防止误报完成度）

报进度与写质检记录时，必须严格区分以下六个独立状态，**严禁**用前序成功冒称后续通过：

1. **Harbor 1.0 + ALE 2.0 题包静态成稿**：`task.toml`（`version = "1.0"`、`dataset_version = "2.0"`、`environment_mode = "separate"`）、camelCase `task_card.json`（含 `software[]`/`requiredSystemPackages[]`/`agentMustDo[]` 3–9 项且不入题面）、表达业务目标、必要定义与交付契约的 `instruction.md`（按交付格式要求 `≥500` 字符，行数随内容确定）、`environment/Dockerfile` + `environment/data/`、`tests/Dockerfile` + 无参 `tests/test.sh`、`solution/solve.sh` + `solution/reference_output/` 齐备且通过契约/隔离/相似度（5-gram Jaccard `< 0.60`）静态检查。
2. **锁定双容器离线构建、3/3 参考解与专业软件 4 重门控通过**：在锁定镜像（Linux 容器 `agentslastexam/ale-ubuntu22-docker:v1.1` 指定 digest，Linux VM `ale-ubuntu22-v1.1.qcow2`，Windows `ale-win10-v1.1.qcow2`）中 `--network=none --pull=false` 实跑构建/启动/重置 → 空提交 `/logs/verifier/reward.txt` 恰为 `"0.000000"` → 参考解在 **3/3 全新环境**均恰为 `"1.000000"`（满分）→ 声明的 ≥1 款专业软件（排除纯 Python/NumPy/pandas/SciPy/matplotlib/openpyxl/python-docx）通过声明、离线安装校验、轨迹调用与**移除失败/恢复满分** 4 项检查 → 作弊与错误答案探针全部拒绝、合法等价解精确得 `1.0`。
3. **5 次难度校准与买方 5 项定量指标合格**：最终冻结版本在 100% 宿主机工具封锁下使用固定配置（买方方案 B 的 `formal_5`：`5x gpt-6.1-sol` + `reasoning_effort = "high"` + Codex + 唯一 MCP 工具 `ale_container/run_shell`；兼容 `xhigh` 或方案 A `Fable-5.2` + Claude Code）独立运行**恰为 5 次**（全量保留至 `trajectories/run_001..run_005/{messages.json, metadata.json}`，含全部失败运行与训练字段），成功次数严格落在 **1–3 次（20%–60%）**（成功须恰得奖励 `1` 且硬性标准全过），超时 `< 3/5`，平均每次运行 `≥10` 次工具调用、`≥5` 次专业软件调用、每款声明专业软件在 5 次中至少调用 1 次、至少 1 次满分运行调用全部已声明专业软件，且与买方 `reports/recompute_metrics.py` 1:1 复算一致的 `trajectory_tokens_cl100k_base_observable` 均值 **`≥128,000`**。任何影响结果的修订使旧校准立即失效。
4. **可解性独立验证、9 份逐题证据与第 8 步单题自包含封包完成**：至少 1 条无人工辅助的真实成功运行经同版本独立 Verifier 复验且附科学正确性独立证据，零作弊/泄露/奖励攻击，落盘完整 **9 份 `evidence/*.json`**（`preflight`、`software_gate`、`rubric_map`、`solvability`、`negative_controls`、`calibration`、`env_reproduce`、`configuration_freeze`、`package_format`），并在步骤 8 导出自包含单题 `<taskId>/` + `<taskId>.zip`。
5. **多题整批 `batch/` 组包与离线复算校验完成**：经 `batch-package.ts` 生成 `manifest.json`、`checksums.sha256`、`images.json`、`rights/`、`reports/`（去重/污染/领域覆盖/资源统计 + 内置离线 `reports/recompute_metrics.py` 与 `reports/tokenizer_cache/`），无 LFS 指针、无占位文件、无软链逃逸，ZIP 内外 SHA-256 双向核验一致。
6. **甲方预审（30–50 会话试点批次）与正式复测验收**：签署后 7 日内提交 30–50 会话试点批次待甲方书面确认后方可量产；甲方执行全量静态与运行时审查及分层难度复测，双方书面确认接收（供方自称 `final` 不触发接收）。

## 安全与红线

- 严禁将 `tests/`、`solution/`、`reference_output/` 或私有评分资产挂载/打入 Agent 执行期可见区，严禁向标定智能体开放宿主机工具或绑定挂载宿主机 `/tmp`。
- 严禁修改测试/评分器、通过 Base64 图像/PDF 转储或无过滤 `cat` 灌水刷 Token、伪造轨迹或软件输出、删减失败记录、使用通用脚本替代已声明专业软件，或将非 5 次校准混入正式交付 `trajectories/`（历史 `formal_5plus1` 已自动归一化为纯 `formal_5` 零对照运行）。
- 严禁触碰 P0 级红线（污染、泄漏、奖励攻击、伪造轨迹或软件输出、权利欺诈），触发将导致拒收不付款并暂停同类结算。
- 不在仓库提交 `.env`、API 密钥、私有模型凭据或未授权商业机密。

## 当前规则与证据维护边界

- 双域 Skill 的具体例子不构成跨材料的固定字数、文件数、软件数、算法链或认知岔路配额。任务设计由真实输入、业务决策与所需输出决定；不得故意破坏排版或阻碍正常解析来增加难度。
- 作者不得读取历史题面、答案或旧 `solve.sh`。本次原件、适用买方规范和选定 Skill 是输入依据。
- 正式环境按买方固定摘要运行；其他基础镜像须满足买方事先书面批准条款。实际运行、构建缓存与交付声明必须一致，开发兼容结果不替代正式验收。
- 证据来自同版真实进程与回执。缺失、未运行、失败和通过分别保留，文件存在或模型自述不能生成三次参考通过、软件移除通过或已重评结论。
- 历史 v1 的出题说明继续冻结；自动生成的纯工具副本由现有同步器从唯一母版维护，禁止人工修改生成字节。
