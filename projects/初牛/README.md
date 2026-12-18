<!-- 文件职责：说明初牛（Chuniu）主项目的共享规则资料、L0–L4 分档契约、Harbor 出题 Skill 与批量交付工具链边界。 -->
# 初牛（Chuniu）

本目录是 **初牛（真实工作场景 L0–L4 任务包、可复用业务沙盒与 Harbor 评测交付）** 主项目根目录。设计组织对齐 [`projects/ALE`](../ALE/README.md) 与 [`projects/Work法律全场景`](../Work法律全场景/README.md)，支持跨期共用 `materials/`、`skill/` 与 `scripts/`，并通过工作台第 8 步自动归档钩子（`scripts/archive.ts` + `scripts/delivery.ts`）导出标准 Harbor 任务包。

开始处理本项目前，请先阅读 [`AGENTS.md`](AGENTS.md) 了解五道验收状态边界与真值隔离红线。

## 项目核心指标速览（依据《初牛业务需求规范 · 2026-11-26》）

| 维度 | 规范要求与边界 |
| --- | --- |
| **行业与任务类型** | **12 大行业**（零售电商、金融投研、增长投放、工业制造与化工、医疗健康与生物医药、交通运输物流仓储、能源电力公用事业、信息技术与互联网、建筑工程与房地产、专业服务、传媒文娱与游戏、教育与科研）× **5 类任务**（业务分析与专业判断、办公与协作、软件开发 Coding、业务系统操作、仿真/游戏与策略优化） |
| **交付档位（L0–L4）** | **L0** 为独立可复用环境（文件型或工具型，同一环境可支撑多道任务）；**L1** 纯任务定义；**L2** 任务 + 完整输入材料；**L3** 可评审任务包（含 Golden Solution、Rubric、解题依据与专家复核）；**L4** 完整可运行 Harbor 任务包（文件型任务亦可交 L4） |
| **Harbor 单题契约** | 核心入口为 `instruction.md`、`task.toml`（顶层 `artifacts` 声明采集产物）、`environment/`（含只读可见材料 `model_visible_data_room/`）、`tests/test.sh`（按需调 `checks.py` 与 `judge.py`），配套 `verifier_manifest.json`、`verifier_rubric.json`、`tests/reference/`、`task.json`、`rubrics.xlsx`、`review.md` 及可选 `solution/solve.sh` |
| **评分与自检准则** | **确定性结果优先用程序检查（`checks.py`）**，开放专业分析由 Judge 评审；条目独立判断、**支持满分/部分分/零分与业务等价解**、不重复扣分；Linux 下在 `/logs/verifier/` 输出纯数值 `reward.txt` 或 `reward.json`（逐项得分与理由另存 `scores.json`）；交付前必过 **正确、部分正确、错误、空输出** 4 类样本校准 |
| **环境重置与工具随包** | 输入默认只读，产物写入明确可写目录；Agent 可见区严禁混入 `tests/`、`solution/`、专家答案或隐藏规则；实跑使用的 `archive_vdr` 阅卷 MCP 服务以零依赖 Python 3.12 标准库版 `archive_vdr_mcp.py` 随 `environments/<env_id>/<version>/runtime/` 与 `tasks/<task_id>/environment/tools/` 交付，并通过 **3 次“初始化—操作—重置”**及协议握手自检 |
| **L4 买方七项验收红线** | ① 当前本机默认 3 路模型（`gpt-6.2-sol / gpt-6.3-astra medium / gpt-6-sol`）单次均满足 `0 < 得分 ≤ 60.0`（零误杀）且 `model_turns ≥ 30` 轮或时长 `≥ 30 min`；② 一次 LLM 请求+返回算 1 轮（`model_response`），工具返回标 `tool_result` 不计轮；③ 累计未缓存输入 `≥ 262,144` 且 `model_context_window = 500,000`（原始会话 `475,000`）、单次实际输入峰值 `peak_call_input_tokens ≥ 262,144`（附 `context_usage.json`）；④ `jobs/<job>/<run_id>/` 原生归档及全行 ISO 时间戳齐全；⑤ 独立第四模型 `gpt-5.6-sol` 任 Judge（`judge_enabled: true`，附 `judge.py/toml/prompt` 与最新 `judge_session.jsonl`）；⑥ 全包版本号与 `scores.json.run_id` 完全一致；⑦ `review.md` 正式签署 `PASS` 零草稿占位 |
| **材料库双轨产能标尺** | 全库约 1,575 份材料包中约 `1,473` 份（占已脱敏库 `98.6%`）可投产（预计可产 `220–260` 道 L4 题）：头部大包（脱敏 Markdown `≥ 500 KB` / `≥ 350 页`）走单包直出；腰部中小包（`30 KB–500 KB`）按 **`4–8` 包一组、合计 `0.95 MB–1.55 MB`（`550–950 页`）** 走 `library_bundles` 组合出题并轮换 8 类上层岗位决策母题防同质化 |
| **批量交付包格式** | `delivery_<batch_id>/`：`README.md` + `启动指南.md` + `delivery.xlsx` + `manifest.json`（含版本、路径、字节数、SHA-256）+ `requirements.lock` + `environments/<env_id>/<version>/` + `tasks/<task_id>/` + `configs/` + `tools/` + `validation/` + `jobs/` + `runs/<task_id>/<run_id>/` |

## 目录结构与受保护子树文件索引

`materials/` 与 `skill/` 完整文件集合参与任务规则指纹计算，内部不放置目录 `README.md`，统一由本表逐路径登记：

```text
初牛/
├── AGENTS.md                                      # AI 协作规则、L0–L4 边界与五道验收状态红线
├── README.md                                      # 主项目总览与全文件导航索引（本文件）
├── materials/                                     # 跨期共用项目方权威规范（参与规则指纹，禁放临时文件）
│   └── 初牛业务需求规范.md                         # 《业务需求-chuniu(1).pdf》（2026-11-26, 7页）100%逐字转换稿
├── skill/                                         # 跨行业 L0–L4 与 Harbor 任务包设计总控 Skill（参与指纹，禁放目录README）
│   ├── SKILL.md                                   # 作者总控入口：权重倒金字塔、零剧透契约消歧、垂类路由与八条红线
│   ├── domains/
│   │   ├── legal_audit_consulting/guide.md        # 专业服务（法律/审计/咨询/人力）全卷五维穿透与零套话计分垂类指南
│   │   ├── commerce_finance_ops/guide.md          # 零售电商/金融投研/增长投放/物流供应链多表冲销与资源寻优垂类指南
│   │   ├── engineering_industrial_energy/guide.md # 建工地产/工业制造/能源电力结算核减与排程约束垂类指南
│   │   └── tech_bio_simulation/guide.md           # Coding/有状态系统操作/生物医药多估计器白名单/策略仿真垂类指南
│   ├── references/
│   │   ├── 00-材料筛查与环境复用立意.md            # L0–L4 档位定位、双层证据闭环准入、一环境多题异构演化与防换皮
│   │   ├── 01-十二大行业与五类任务设计.md          # 12 大行业 × 5 类任务、完整关系四要素、压 ≤60 分且拉长有效步长机制
│   │   ├── 02-Harbor环境隔离与原生产物规范.md      # model_visible_data_room 装配、文件型/工具型环境、3次重置与可见边界
│   │   ├── 03-可执行Verifier与部分分Rubric.md      # test.sh + checks.py + Judge 协同、部分分/等价解、reward.txt 与四类样本自检
│   │   └── 04-批量交付包与L4实跑契约.md            # Harbor 2.1 单题包、2.2 delivery_<batch_id>/、2.4 runs/ 与工作台桥接契约
│   └── assets/
│       ├── chuniu_verifier_lib.py                 # 出题沙盒可直接导入自检的 Harbor Verifier 底座库（与 scripts/ 逐字节同源）
│       ├── 十二大行业高价值场景与核验库.md          # 12 大行业真实输入形态、多跳业务冲突链、原生产物与 checks.py 核验索引
│       ├── Harbor任务包与契约模版.md               # instruction.md / task.toml / verifier_manifest.json / verifier_rubric.json / task.json / <<<CHUNIU_PACKAGE_JSON>>> 模版
│       └── 自然岗位交办与去AI味组件库.md            # 六种非同构交办结构、去模拟/去评测黑话对照与防剧透终检
├── custom-steps/                                  # 仅对主项目“初牛”生效的隔离定制步骤（不影响其他项目）
│   ├── README.md                                  # 定制步骤职责、锚点、本机 Codex 三档弹性并发、同值全灭熔断与 L3/L4 双轨门控说明
│   ├── index.ts                                   # 初牛定制步骤导出与注册入口
│   ├── pre-authoring-lock.ts                      # 出题前 chuniu_verifier_lib.py 双副本 SHA-256 同步强锁与可见数据室输入锁定（0 槽位）
│   ├── verify-gate.ts                             # 出题后 Harbor 组装、防剧透/反引号键名审计与四类样本动态硬筛（0 Agent 槽）
│   └── rollout-3models.ts                         # 经 server/agent/runAgent() 统一调度的 L4 多模型隔离实跑（codex/agy）、第四模型异步独立 Judge、>60分早停、同值全灭熔断与秒级离线重评
└── scripts/                                       # 单题 Harbor 组装、四类样本校准与 2.2 节批量组包工具链
    ├── README.md                                  # 脚本职责、工作台第 8 步归档钩子与 CLI 操作说明
    ├── delivery-dependencies.json                 # 外部交付规则依赖清单（供 project-delivery.ts 纳入版本摘要）
    ├── contracts.ts                               # 12 行业常量、L0–L4 档位契约、Harbor 配置/路径/SHA-256 校验原语
    ├── chuniu_verifier_lib.py                     # 标准 Verifier 底座库（Excel 双引擎重算、Docx/MarkdownExtractor 提取、match_case_id 脱敏单号匹配、部分分汇总、reward.txt + scores.json 输出）
    ├── chuniu_judge.py                            # 标准 Harbor 独立第四模型评判器（tests/judge.py 同源底座：支持平台预计算报告单向事实封顶合成、买方容器 HTTP API 在线调用与防篡改离线复核）
    ├── office_lint.py                             # 零业务知识通用 Office 结构与公式语法回显工具（可选装入公开环境）
    ├── vdr-mcp-server.ts                          # 本机实跑受控电子阅卷（archive_vdr）Stdio MCP 服务（分段+HMAC游标）
    ├── archive_vdr_mcp.py                         # 随包交付零依赖 Python 3.12 同构 archive_vdr MCP 服务（供买方复验重跑）
    ├── docx-material.ts                           # 冻结材料解析器：将脱敏/原文材料确定性装配至 environment/model_visible_data_room/
    ├── rollout-runner.ts                          # 经 server/agent/runAgent() 统一调度的隔离沙盒多模型实跑、第四模型异步独立 Judge、防 Hack 审计与产物采集运行器
    ├── verify-task.ts                             # 单题 Harbor 质检器：检查 2.1 目录隔离并实跑正确/部分正确/错误/空输出 4 类样本及可选 Oracle
    ├── archive.ts                                 # 工作台第 8 步归档准备入口：核验冻结附件并安全绑定暂存实跑记录
    ├── delivery.ts                                # 工作台第 8 步归档导出子进程与 CLI 单题组装器（同步生成 rubrics.xlsx、task.json、review.md 及 delivery_<task_id>.zip）
    └── batch-package.ts                           # 2.2 节 delivery_<batch_id>/ 批量包生成器（自动生成 delivery.xlsx、manifest.json、L0 3次重置脚本等并打包 ZIP）
```

## 维护边界

- `materials/` 保存买方权威规范原文；`skill/` 保存作者出题与打包规则，两者均参与出题指纹，不混入运行缓存或草稿文件。
- `scripts/chuniu_verifier_tail.py` 为初牛专属 Harbor 计分报告逻辑的唯一维护源，与公共纯核心 `server/project-cage/python/ooxml_verifier_core.py` 由 `cage-tools-sync.ts`（出题前自动触发，或手动运行 `bun scripts/runtime/sync-cage-tools.ts --project 初牛`）自动拼装生成 `scripts/chuniu_verifier_lib.py` 并同步至 `skill/assets/chuniu_verifier_lib.py`（及 `scripts/office_lint.py`），**禁止手工双改生成副本**。
- 工作台与本地 CLI 默认使用本机 ChatGPT 套餐 Codex（`distill_role` 全盘禁读内核沙盒，`500,000` 上下文窗口）执行三档 L4 实跑难度标定（`formal_3models`：`gpt-6.2-sol` + `gpt-6.3-astra`（medium） + `gpt-6-sol`，并由独立第四模型 `gpt-5.6-sol` 执行协同评判），无需外部私有 API Key；本地生成单题包或 `delivery_<batch_id>.zip` 成功仅证明已执行的契约、校准或实跑范围通过，不夸大未执行的真实在线跑分。
