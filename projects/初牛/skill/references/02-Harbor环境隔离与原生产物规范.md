# Harbor 环境构建、可见范围隔离与原生产物规范

**用途：**指导作者在阶段 3 按《初牛业务需求规范》2.1、2.3 与 3.1 节构建单题 `environment/`、配置 `task.toml`、区分文件型与工具型环境，并落实真值物理隔离与重置校验。

---

## 一、`task.toml` 与 Harbor 运行配置规范（规范 2.3 第 1 条）

> **硬约束**：`task.toml` 负责声明 Harbor 运行环境、计算资源、超时、联网策略、产物采集（顶层 `artifacts`）与 Verifier 配置；`task.json` 仅存采购元数据（编号、版本、档位、行业、环境引用），**严禁用 `task.json` 替代 `task.toml` 运行配置**。

1. **顶层 `artifacts` 精确对齐**：
   - 所有待评分文件、代码变更或导出快照必须在 `task.toml` 顶层 `artifacts` 列表中显式声明；
   - 声明路径必须与 `instruction.md` 要求的交付物路径、`solution/solve.sh` 的实际输出路径以及 `tests/checks.py`（及独立评分环境）的读取路径**四处完全一致**；
   - 使用独立评分镜像（`tests/Dockerfile`）时，确保 `artifacts` 采集机制能将全部待评产物完整传递至评分容器。
2. **资源、超时与联网策略明确声明**：
   - CPU、内存、磁盘及 Agent / Verifier 各自的 `timeout_sec` 根据任务真实计算与步长需求设定，避免因超时过短导致正常推理中断；
   - 默认离线可复现（`allow_internet = false`）；仅当业务任务确需联网核查或访问托管服务时显式开启，并在环境说明中写明调用限制、期限、并发、费用及退出后的导出方式。

---

## 二、`environment/` 装配与两类环境标准（规范 1.2 & 2.3 第 2 条）

### 1. 文件型环境（适用于业务分析、办公协作、静态数据科学等，可直接交 L4）
- **可见材料目录**：所有本题公开输入资料统一装配至 `environment/model_visible_data_room/`（容器构建或启动时挂载至 `/workspace/model_visible_data_room`，默认**只读**；Agent 可写输出目录明确限定为 `/workspace/output/` 等独立路径）。
- **保留原始可编辑格式与元数据**：
  - 文档、表格、演示文件保留原生可编辑格式（`.docx`、`.xlsx`、`.pptx`）、原有公式与必要依赖，严禁把结构化业务表全部压扁成无法计算的截图；
  - 结构化数据（`.csv`、`.parquet`、`.sqlite`、`.json`）须配套字段字典、主键说明、单位及有效取值范围（可置于 `model_visible_data_room/数据说明.md` 或环境 `docs/`）；
  - 音视频、图像或工程原件保留原始文件与必要业务标注。
- **软件依赖锁定**：`Dockerfile` 与 `requirements.lock` 固定基础镜像版本与 Python / LibreOffice / 数据处理库版本，确保离线干净环境一键构建启动。

### 2. 工具型环境（适用于业务系统操作、动态查询分析、Coding、GUI、仿真等）
- 除必要背景资料外，交付完整源码或可用程序、`docker-compose.yaml`（多容器服务如 App + DB 按需提供）、锁定版本的依赖、初始数据库快照/种子数据，以及清晰的**接口/CLI/操作说明**。
- **生命周期脚本完备**：必须提供启动（start）、幂等重置（reset）与健康检查（healthcheck）方法：
  - **3 次重置一致性硬门槛（规范 3.1 节）**：可操作环境交付前必须至少完成 **3 次“初始化 → 执行写入/变更操作 → 重置”** 循环检查，验证每次重置后数据库表、文件目录、服务状态与初始快照 100% 一致；
  - 涉及共享服务或多并发评测时，必须按 `run_id` / 容器实例隔离运行状态，严禁跨 run 串数据。
- **GUI 与仿真专项要求**：
  - GUI 任务固定软件精确版本、界面语言与屏幕分辨率；
  - 游戏 / 仿真任务在说明与配置中写清观察空间（Observation）、可执行动作集（Action）、反馈信号、随机种子（Seed）与回合结束条件。

---

## 三、可见范围与反作弊物理隔离红线（规范 2.3 第 3 条）

| 区域 / 角色 | 允许可见与可写范围 | 绝对禁止事项 |
| --- | --- | --- |
| **Agent 镜像与挂载区**（`environment/`） | 只读输入 `model_visible_data_room/`、授权 CLI/API/GUI 工具、明确指定的可写工作目录（如 `/workspace/output/` 或待修代码目录） | **严禁包含** `tests/`、`solution/`、`tests/reference/`、`verifier_rubric.json`、`rubrics.xlsx`、`review.md` 或任何隐藏评分逻辑；`Dockerfile` 构建上下文不得将评测侧文件 `COPY` 进镜像历史层 |
| **评测侧**（`tests/`） | 在 Agent 停止运行后挂载/接收采集到的 `artifacts/`（及必要的系统状态快照），独立运行 `tests/test.sh` | 评测脚本、评分规则与 `/logs/verifier/` 目录在答题期间对 Agent **完全不可见、不可修改** |
| **系统状态修改类任务** | 仅允许在 `instruction.md` 明确限定的表/接口/目录范围内执行变更 | 超出授权边界的高风险操作（如删库、越权审批、真实外网发信/付款）必须在接口层拦截或纳入违规判据 |

---

## 四、`solution/solve.sh` 与 `tests/reference/` 真实性要求

1. **`tests/reference/`（L3 / L4 必交）**：
   - 存放经专家复核的参考成果（Golden Solution）、完整计算过程及原始证据映射；
   - Golden Solution 不作为唯一死板路径，但必须是一份**实际可用的真实工作成果**（如带活公式且重算无误的 `.xlsx`、结论均有据可查的报告、通过全部测试的代码补丁）。
2. **`solution/solve.sh`（Harbor Oracle 参考解法，L4 推荐提供）**：
   - 必须在干净环境中**实际读取输入/调用工具并真实生成全套合格交付产物**，运行 `tests/test.sh` 取得满分（确定性 `1.0`）或高分基线（含 Judge 项 `≥ 0.90`）；
   - **严禁**仅做 `echo "ok"` 或仅检查网络/服务连通性的假 `solve.sh`（规范 2.1 节明确规定：“仅检查连通性不算参考解法”）。
