<!-- 文件职责：说明 ALE 主项目的共享规则资料、跨领域出题 Skill、七步交付流水线与目录边界。 -->
# ALE

本目录是 **ALE（专业工作任务包、可复现环境、可执行评分与真实运行轨迹）** 主项目根目录。设计组织对齐 `projects/豆包高经济价值` 与 `projects/Work法律全场景`，支持跨期共用 `materials/`、`skill/` 与 `scripts/`。

开始处理本项目前，请先阅读 [`AGENTS.md`](AGENTS.md) 了解六道验收状态边界与隔离红线。

## 项目核心指标速览（依据最新正式订单基线 [`materials/ALE数据交付标准.md`](materials/ALE数据交付标准.md)）

| 维度 | 规范硬指标 |
| --- | --- |
| **交付规模与试点节奏** | 总交付 **500 个互不重复会话**；签署后 **7 日内**先交 **30–50 个会话试点批次**供甲方书面预审，确认后再量产其余会话 |
| **任务本体与元数据** | 须同时交 `task.toml`（`[agent].timeout_sec == vm.timeout ≤ 28,800s`）+ `task_card.json`（`software[]`、`requiredSystemPackages[]`、`agentMustDo[]` 3–9 项且禁入题面、`inputFiles[]`/`referenceFiles[]`、`taxonomy`）+ `instruction.md`（≥500 字符）+ `tests/test.sh`（唯一评分入口）+ 离线 `environment/` + 运行时计算 `solution/` |
| **锁定环境与离线要求** | 智能体与校验器均离线无网运行；Linux 容器默认锁死 `agentslastexam/ale-ubuntu22-docker:v1.1`（指定 SHA256），Linux VM 锁死 `ale-ubuntu22-v1.1.qcow2`，Windows 锁死 `ale-win10-v1.1.qcow2`；参考解须在 **3/3 全新环境**均恰得 `1`（满分），空提交恰为 `0` |
| **专业软件 4 重硬门控** | 排除通用 Python / NumPy / pandas / SciPy / matplotlib；每题须声明 ≥1 款专业软件，满足①声明一一对应、②镜像与离线安装校验通过、③轨迹调用且平均每次运行 **≥5 次**、④**移除该软件参考解失败，恢复即满分** |
| **5 次难度校准与量化门槛** | 固定方案 A（`Fable-5.2` `high`/`xhigh` + Claude Code）或方案 B（`GPT-6.1-Sol` `high`/`xhigh` + Codex），**恰为 5 次独立运行**（成功 **1–3 次 / 20%–60%**，成功须奖励恰为 `1`，`≥3/5` 超时算未测得须重跑）；平均每次运行 **≥10 次工具调用**、**≥128,000 `cl100k_base` 去重逻辑轨迹 token**、**≥5 次专业软件调用**；任务间 `instruction` 5-gram Jaccard **< 0.60** |
| **轨迹、证据包与批次交付** | 5 路轨迹交付为 `trajectories/run_<NNN>/messages.json + metadata.json`（含 `reasoning_content`/`tool_calls`/`tool_call_id`/`step_loss_mask`）；逐题交 **7 份证据 JSON**（`preflight`/`software_gate`/`rubric_map`/`solvability`/`negative_controls`/`calibration`/`env_reproduce`）；批次交 `manifest.json`、`checksums.sha256`、`images.json`、`rights/`、`reports/` |
| **缺陷分级与红线** | **P0**（污染/泄漏/奖励攻击/伪造轨迹或软件输出/权利欺诈）拒收不付款并暂停同类结算；**P1** 验收期修复替换；**P2** 终验前更正 |

## 目录结构与文件索引

```text
ALE/
├── AGENTS.md                                      # AI 协作规则与六道状态边界
├── README.md                                      # 主项目总览与导航（本文件）
├── materials/                                     # 跨期共用项目方权威规范（参与规则指纹，不放临时文件）
│   └── ALE数据交付标准.md                          # 正式订单版《ALE 数据交付标准》13 页 PDF 完整转换稿（2026-11-27 同步）
├── skill/                                         # 历史 v1 冻结兼容目录（参与规则指纹，严禁改动或加目录README；Order v2 新题请指定 skills/legal 或 skills/life_science）
│   ├── SKILL.md                                   # 历史 v1 作者入口（冻结留存）
│   ├── references/
│   │   ├── 00-材料筛选与深层线索整理.md            # ALE材料闭环准入、表层vs深层双层结构与2–3处公平破局锚点设计
│   │   ├── 01-领域规划与防同构立意.md              # 7+领域配额、sub_domain均衡、“同核异形”防换皮核减与Canary设计
│   │   ├── 02-高负荷任务设计与黄金难度校准.md      # 完整工作日倒推、四层输入穿透与跨领域加压设计
│   │   ├── 03-环境隔离与原生产物验证.md            # 容器/VM可复现构建、五阶段隔离、五大类原生产物实质检查与故障显式报错
│   │   ├── 04-可执行评分与单因子反例测试.md        # rubric.json七要素、is_key_gate、grade.py实态断言与9类单因子反例≤0.20门控
│   │   └── 05-轨迹完整性防Hack与题包契约.md        # 历史 v1 目录契约、Token/轮次复算与防hack审计（冻结留存）
│   ├── domains/
│   │   └── life_science/                              # 历史生物科学内嵌子模块（已被独立 skills/life_science/ 替代）
│   │       ├── guide.md
│   │       └── scenarios.md
│   └── assets/
│       ├── ale_grader_lib.py                          # 出题沙盒内可直接导入自检的标准公共判分底座库（与 scripts/ 同源）
│       ├── 跨领域高价值场景与原生产物核查库.md      # 7大核心domain+综合领域共36个sub_domain实务工作流、脏数据形态与反捷径检查库
│       ├── 任务包与契约模版.md                     # task_card.json / instruction.md / env.json / rubric.json / grade.py / run.json / review 模版
│       └── 专业交办表达与防同构组件库.md           # 跨领域自然办公交办结构、去模拟/去黑话对照与“同核异形”变体矩阵
├── skills/                                        # Order v2 按领域隔离的主力出题 Skill（出题时通过 skill_path 选择 legal 或 life_science；自包含、无软链、禁放目录README）
│   ├── legal/                                     # ALE 法务垂类专属 Skill（融合中国法务实务穿透＋Order v2 可执行评分与 5+1 标定）
│   └── life_science/                              # ALE 生命科学垂类专属 Skill（纯科研高难范式＋raw_passthrough 多文件直通＋多估计器零误杀评分）
├── custom-steps/                                  # 仅对 ALE 生效的工作台隔离定制步骤（不影响其他项目）
│   ├── README.md                                  # 定制步骤职责、锚点与 Order v2 标定档位说明
│   ├── index.ts                                   # ALE 定制步骤导出与注册入口
│   ├── pre-authoring-lock.ts                      # 出题前输入文件名与 SHA-256 映射锁定（0 槽位）
│   ├── verify-gate.ts                             # 出题后反例硬筛与 Rubric 防误杀门控平衡检查
│   ├── calibrate-8plus1.ts                        # 持久化 step_key 为 ale_calibrate_8plus1：默认 formal_5plus1 (6槽) / formal_5 (5槽) / sample_3plus1 (4槽) / sample_3 (3槽) 容器隔离单槽位标定器
├── scripts/                                       # 项目质检、Order v2 容器运行、单题归档与批次组包工具链
│   ├── README.md                                  # 七步完整交付SOP与CLI使用说明
│   ├── cage-tools.json                            # 声明纯工具同步映射（ooxml_verifier_core.py + ale_grader_tail.py -> ale_grader_lib.py 及多垂类 assets/）
│   ├── ale_grader_tail.py                         # ALE 专属 GradeReporter / SubCheck / verify_frozen_inputs 唯一维护源（~196 行）
│   ├── ale_grader_lib.py                          # [自动组装生成，勿手改] 标准公共判分底座单文件（自动分发至 skill/ 与 skills/*/assets/）
│   ├── office_lint.py                             # [自动同步自母版，勿手改] 零业务知识通用格式/公式重算回显工具（自动打入公开 environment/tools/）
│   ├── archive.ts                                 # 工作台第8步归档准备入口：装填已核验冻结输入附件
│   ├── contracts.ts                               # 第1–7节公共Schema、配额、分位数/Token复算与校验原语
│   ├── verify-task.ts                             # 单题全量质检与单因子反例核验CLI（输出第6节标准 check_id 记录）
│   ├── order-v2-calibrate.ts                      # 正式订单 v2 锁定离线 Docker 容器 5+1 标定、输入预检、轨迹复算与离线重评运行器（统一经 server/agent/runAgent() 调度）
│   ├── batch-package.ts                           # 第7节 batch/ 标准组包、去重净量统计、trajectory_stats.csv 与 SHA256SUMS 生成器
│   └── delivery.ts                                # 对接 ai-distill 第8步归档入口：导出单题 tasks/<task_id>/、delivery_<task_id>.zip 与标准回执 delivery-package.json
├── raw-materials/                                 # 原件直通多文件材料包存放区（不进入 materials/skill 规则指纹，不放外部样题/参考答案）
│   └── B细胞磷酸化流式标志物检出复核与面板补正/    # 8 份 CyTOF 原件包（仅保留原始 input 资料，不含外部出题与参考产物）
└── 执行观察/                                       # Trace 执行追溯记录（非任务输入，不进入扫描）
```

## 维护边界

- `materials/` 保存买方规范原文；注意为保证规则指纹纯粹，`materials/` 下直接存放当前生效的权威规范文件 `ALE数据交付标准.md`（2026-11-27 同步自正式订单版 13 页 PDF；原 2026-10-19 需求沟通 v1 稿已由 git 历史留存，不再保留于 `materials/` 以免规则冲突）。
- `skill/`（冻结 v1 历史兼容）与 `skills/*`（Order v2 主力垂类 `legal`、`life_science`）下的全部文件作为作者上下文参与任务指纹计算，严禁在其内放置目录 `README.md`、测试日志或历史草稿。
- 本地脚本生成预备包或批次 ZIP 成功，仅证明当前已执行的静态/动态检查通过，不替代未运行的容器/VM 实测、真实模型 5 次难度校准（`formal_5plus1` / `formal_5`）或买方书面哈希冻结接收。
