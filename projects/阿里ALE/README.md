<!-- 文件职责：说明 ALE 主项目的共享规则资料、Harbor 1.0 + ALE 2.0 双容器规范、多垂类出题 Skill、交付工具链与目录边界。 -->
# ALE

本目录是 **ALE（专业工作任务包、Harbor 1.0 + ALE 2.0 双容器可复现环境、可执行评分与真实运行轨迹）** 主项目根目录。设计组织对齐 `projects/豆包高经济价值` 与 `projects/Work法律全场景`，支持跨期共用 `materials/`、`skills/` 与 `scripts/`。

开始处理本项目前，请先阅读 [`AGENTS.md`](AGENTS.md) 了解六道验收状态边界与隔离红线，并对照 [`materials/ALE数据交付标准.md`](materials/ALE数据交付标准.md)（买方正式订单验收基线）与 [`ALE交付包格式说明书.md`](ALE交付包格式说明书.md)（Harbor 1.0 + ALE 2.0 逐文件格式说明书）。

工作台和独立脚本本地标定默认 `gpt-6.3-astra medium`。下表为订单要求，交付前须另核客户认可的模型和强度。

## 项目核心指标速览（依据 [`materials/ALE数据交付标准.md`](materials/ALE数据交付标准.md) 与 [`ALE交付包格式说明书.md`](ALE交付包格式说明书.md)）

| 维度 | 规范硬指标 |
| --- | --- |
| **交付规模与试点节奏** | 总交付 **500 个互不重复会话**；签署后 **7 日内**先交 **30–50 个会话试点批次**供甲方书面预审，确认后再量产其余会话 |
| **Harbor 1.0 + ALE 2.0 任务本体与元数据** | 须同时交 `task.toml`（`version = "1.0"`、`artifacts = ["/workspace/submission/..."]`、`[metadata] dataset_version = "2.0"`、`[verifier] timeout_sec = 600.0, environment_mode = "separate"`、`[agent].timeout_sec == vm.timeout ≤ 28,800s`）+ camelCase `task_card.json`（`taskId`、`title`、`software[]`、`requiredSystemPackages[]`、`agentMustDo[]` 3–9 项且禁入题面、`inputFiles[]`、`referenceFiles[]`、`vm`、`taxonomy`）+ `instruction.md`（≥500 字符）+ 双容器 `environment/Dockerfile` & `tests/Dockerfile` + 无参 `tests/test.sh` + 运行时计算 `solution/solve.sh` & 清洁 `solution/reference_output/` |
| **双容器锁定环境与离线路径** | Agent 容器与独立 Verifier 容器均全程 `no-network` 离线运行；Linux 容器锁死 `agentslastexam/ale-ubuntu22-docker:v1.1@sha256:0b223c5042bedfa78f37f17881f6b410aa3d745310b667e5dff62637363c5085`（Linux VM `ale-ubuntu22-v1.1.qcow2`，Windows `ale-win10-v1.1.qcow2`）；只读输入位于 `/workspace/data`（`environment/data/`），交付产物写入 `/workspace/submission`；无参 `bash /tests/test.sh` 向 `/logs/verifier/reward.txt` 写 `"1.000000"` 或 `"0.000000"` 及 `/logs/verifier/metrics.json`；参考解在 **3/3 全新环境**均恰得 `"1.000000"`，空提交恰得 `"0.000000"` |
| **专业软件 4 重硬门控** | 排除通用 Python / uv / NumPy / pandas / SciPy / matplotlib / openpyxl / python-docx；每题须声明 ≥1 款真实专业软件，满足①`software[]` 与 `requiredSystemPackages[]` 1:1 对应、②镜像与离线 `--no-index --require-hashes` 安装校验通过、③轨迹实际调用且平均每次运行 **≥5 次**、④**移除该软件参考解失败，恢复即满分** |
| **5 次难度校准与 MCP 沙盒** | 订单方案 B（`gpt-6.1-sol` + `reasoning_effort = "high"` + Codex + 单容器 MCP 工具 `ale_container/run_shell`；兼容 `xhigh` 及方案 A `Fable-5.2` + Claude Code），`formal_5` 单波 5 槽齐发**恰为 5 次独立运行**（成功 **1–3 次 / 20%–60%**，成功须奖励恰为 `1`，`≥3/5` 超时算 `unmeasured` 须重跑）；平均每次运行 **≥10 次工具调用**、**≥128,000 `cl100k_base` 去重逻辑轨迹 token**、**≥5 次专业软件调用**；跨会话 `instruction` 5-gram Jaccard **< 0.60** |
| **5 路轨迹、9 份证据与单题/批次交付** | 5 路轨迹固定为 `trajectories/run_001..run_005/{messages.json, metadata.json}`（保留 `reasoning_content`/`tool_calls`/`tool_call_id`/`step_loss_mask` 与失败运行）；逐题交完整 **9 份 `evidence/*.json`**（`preflight`/`software_gate`/`rubric_map`/`solvability`/`negative_controls`/`calibration`/`env_reproduce`/`configuration_freeze`/`package_format`）；步骤 8 导出自包含单题 `<taskId>/` + `<taskId>.zip`；整批经 `batch-package.ts` 汇总 `batch/`（`manifest.json`、`checksums.sha256`、`images.json`、`rights/`、含内置离线 `recompute_metrics.py` + `tokenizer_cache` 的 `reports/`） |
| **缺陷分级与红线** | **P0**（污染/泄漏/奖励攻击/伪造轨迹或软件输出/权利欺诈）拒收不付款并暂停同类结算；**P1** 验收期修复替换；**P2** 终验前更正 |

## 目录结构与文件索引

```text
ALE/
├── AGENTS.md                                      # AI 协作规则、双容器契约与六道状态边界
├── README.md                                      # 主项目总览与导航（本文件）
├── ALE交付包格式说明书.md                         # Harbor 1.0 + ALE 2.0 逐文件格式说明书（单题 <taskId>.zip 与整批 batch/ 完整契约）
├── materials/                                     # 跨期共用项目方权威规范（参与规则指纹，不放临时文件）
│   └── ALE数据交付标准.md                          # 正式订单版《ALE 数据交付标准》13 页 PDF 完整转换稿（2026-11-27 同步）
├── skill/                                         # 历史 v1 冻结兼容目录（参与规则指纹，严禁改动或加目录README；ALE 2.0 新题统一指定 skills/legal、skills/life_science 或 skills/manufacturing）
│   ├── SKILL.md                                   # 历史 v1 作者入口（冻结留存）
│   ├── references/                                # 历史 v1 参考分册（冻结留存）
│   ├── domains/life_science/                      # 历史生物科学内嵌子模块（已被独立 skills/life_science/ 替代）
│   └── assets/                                    # 含自动同步的 ale_grader_lib.py 及历史 v1 模版
├── skills/                                        # Harbor 1.0 + ALE 2.0 按领域隔离的三大主力出题 Skill（通过 skill_path 选择 legal、life_science 或 manufacturing；自包含、无软链、禁放目录README）
│   ├── legal/                                     # ALE 法务与商事金融专属 Skill（卷宗多模态守恒纠偏＋SQLite/GLPK 强咬合＋双容器精确满分评分）
│   ├── life_science/                              # ALE 生命科学与医疗健康双域 Skill（覆盖 life_science 与 health_medicine 12 子方向＋多估计器包络与临床/组学原生产物评分）
│   └── manufacturing/                             # ALE 制造与工业工程专属 Skill（覆盖 EDA/SPICE/CAD/CAM/CAE/热工/SPC/排产 MILP 11 子方向＋原生产物重放验真）
├── custom-steps/                                  # 仅对 ALE 生效的工作台隔离定制步骤（不影响其他项目）
│   ├── README.md                                  # 定制步骤职责、锚点与 formal_5 单波并发标定状态机说明
│   ├── index.ts                                   # ALE 定制步骤导出与注册入口
│   ├── pre-authoring-lock.ts                      # 出题前输入文件名与 SHA-256 映射锁定至 environment/data/（0 槽位）
│   ├── verify-gate.ts                             # 出题后确定性外壳/容器物理就绪校验及 B01/B02/反例进程判分验算（严格不审内容语义）
│   └── calibrate-8plus1.ts                        # 持久化 step_key 为 ale_calibrate_8plus1：默认纯 formal_5 (gpt-6.3-astra medium, 5槽单波齐发) / sample_3 (3槽) 双容器隔离标定器（历史 5+1/3+1 自动归一）
├── scripts/                                       # 项目质检、双容器运行、第 8 步自包含单题归档与多题批次组包工具链
│   ├── README.md                                  # 七步完整交付 SOP 与 CLI 使用说明
│   ├── cage-tools.json                            # 声明纯工具同步映射（ooxml_verifier_core.py + ale_grader_tail.py -> ale_grader_lib.py 及多垂类 assets/）
│   ├── ale_grader_tail.py                         # ALE 专属 GradeReporter / SubCheck / verify_frozen_inputs 唯一维护源
│   ├── ale_grader_lib.py                          # [自动组装生成，勿手改] 标准公共判分底座单文件（自动分发至 skill/ 与 skills/*/assets/）
│   ├── office_lint.py                             # [自动同步自母版，勿手改] 零业务知识通用格式/公式重算、docProps清痕、输入格扰动与国标证号校验工具
│   ├── archive.ts                                 # 工作台第 8 步归档准备入口：装填冻结输入附件与 staged 标定绑定
│   ├── contracts.ts                               # 领域配额、质检记录、逻辑轨迹 Token/工具计数与 LFS 指针检测原语
│   ├── container-mcp-bridge.ts                    # 隔离单容器 Stdio MCP 桥（暴露 ale_container/run_shell，流式 UTF-8 安全截断 + 容器 /workspace/tmp 溢出落盘）
│   ├── order-v2.ts                                # Harbor 1.0 + ALE 2.0 契约、双容器冒烟与门禁、买方 5 项定量对账、9 份逐题证据生成、内置离线 recompute_metrics.py + tokenizer_cache 与批次打包核心库
│   ├── verify-task.ts                             # 单题全量质检与单因子反例核验 CLI（强制 B01/B03/B03_AUTO 精确 1.0）
│   ├── order-v2-calibrate.ts                      # 锁定离线 Docker 双容器纯 formal_5 5 槽标定、输入预检、轨迹复算与 regrade_only 离线重评运行器（统一经 server/agent/runAgent() 调度）
│   ├── batch-package.ts                           # 多题整批 batch/ 标准组包、去重/污染/覆盖/资源报告、离线复算脚本与双向 SHA-256 生成器
│   └── delivery.ts                                # 对接 ai-distill 第 8 步归档入口：导出自包含单题 <taskId>/ + <taskId>.zip 与标准回执 delivery-package.json
├── raw-materials/                                 # 原件直通多文件材料包存放区（不进入 materials/skill 规则指纹，不放外部样题/参考答案）
│   └── B细胞磷酸化流式标志物检出复核与面板补正/    # 8 份 CyTOF 原件包（仅保留原始实验资料）
└── 执行观察/                                       # Trace 执行追溯记录（非任务输入，不进入扫描）
```

## 维护边界

- `materials/` 保存买方规范原文 `ALE数据交付标准.md`；根目录 [`ALE交付包格式说明书.md`](ALE交付包格式说明书.md) 维护 Harbor 1.0 + ALE 2.0 逐文件包结构与 Schema 细则。
- `skill/`（冻结 v1 历史兼容）与 `skills/*`（Harbor 1.0 + ALE 2.0 三大主力垂类 `legal`、`life_science`［含医疗健康］、`manufacturing`）下的全部文件作为作者上下文参与任务指纹计算，严禁在其内放置目录 `README.md`、测试日志或历史草稿。
- `skills/{legal,life_science,manufacturing}/assets/offline_pkgs/` 保存官方固定摘要基镜所缺的 SQLite/GLPK CLI 离线包，`manifest.json` 记录 Ubuntu 签名索引、版本及 SHA-256；安装与验证边界见各垂类 Skill 的环境说明。按本题实际需要随包携带，替换底座或包版本后须重新验证依赖闭包，不直接改二进制字节。
- 本地脚本生成预备包或 ZIP 成功，仅证明当前已执行的静态/动态检查通过，不替代未运行的双容器/VM 实测、真实模型 5 次难度校准（纯 `formal_5`）或买方书面哈希冻结接收。
