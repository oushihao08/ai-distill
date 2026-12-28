<!-- 文件职责：说明 ALE专家出题 主项目的立项来源、权威文档索引、出题 Skill、本地三阶段预演定制步骤与交付打包目录结构。 -->
# ALE 专家出题

<a id="gemini-native"></a>

## Gemini 原生 Skill 出题

用户要求按历史单卷独立验证 ALE Skill 时，先走[独立网页复现](Agent精简操作与实验指南.md#ale-replay)，沿用原交办、原附件与实件盲测。下方步骤 4 派发会追加系统契约，适用于工作流建题。

ALE 法律题入库后如需网页文字盲测，按 [分角色导出](../../cli/README.md#gemini-blind) 运行 `gemini blind answer`，冻结答卷后在同一窗口另起 Task 用 `gemini blind grade`。只上传各自回执的 `upload` 文件。

法律垂类 `skills/legal` 对应 `da-ale-expert-legal-authoring`，B 组按同一主项目解析。按 [CLI](../../cli/README.md#gemini-native) 指定 `--skill-path legal`。返回 result.zip 根层 result.json，answer_approach 内嵌 ale_expert_v1。逐件核对输入名和哈希、参考文件、评分表。兼容分目录 `04_package_manifest/ale_expert_package.json` 及对应实件。手动历史包缺原尝试绑定时只做离线回放。步骤 8、构建和评分各自验收。

本目录按 2026-12-03 收到的《副本ALE专家出题指南》立项并完成工程入笼，面向 **ALE（Agents’ Last Exam）专家端任务征集与本地全链路预检交付**（指南总规模为 15 个一级领域、88 个二级子方向、2,000 条任务；此处指官方项目总盘，不代表本仓承接量）。

操作本项目前请先阅读 [`AGENTS.md`](AGENTS.md)、[`官方要求说明书.md`](官方要求说明书.md) 与 [`达标与验收标准.md`](达标与验收标准.md)。

## 核心文档与规则导航

| 文件 / 目录 | 用途与边界 |
| --- | --- |
| [`AGENTS.md`](AGENTS.md) | 本项目 AI 协作规则：一包一题锁、最高禁令代码边界、工作区路径与 Goal 模式、`<30s` 流水线 SOP 与五道状态边界 |
| [`GOAL.md`](GOAL.md) | 步骤 4 `--authoring-mode goal` 冻结目标入口（`<4000` Unicode 字符，兼容 Codex 与 AGY，串联三阶段闭环与终稿验收标准） |
| [`Agent精简操作与实验指南.md`](Agent精简操作与实验指南.md) | **执行 Agent 首读速查**：当前官方分工边界、四档 Token/耗时实测预算、省流直出命令及 Skill 强化专用作答评分实验闭环 |
| [`官方要求说明书.md`](官方要求说明书.md) | 《ALE专家出题指南》100% 结构化全量要求：15 领域 × 88 子方向、9 大项 13 表单字段、8 字段原子二元 100 分细则、三阶段 9 状态、8 红牌 / 11 黄牌 / 6 重合公式及 3 处原文冲突对照 |
| [`达标与验收标准.md`](达标与验收标准.md) | 本地五道达标门禁判据、官方结算线（`<80`）与本地高档内控线（`0 < S₁,S₂`、`Δ ≤ 45`、`x < 60`）及单题/整批交付包清单 |
| [`法律垂类真人质检与红黄牌判定标准.md`](法律垂类真人质检与红黄牌判定标准.md) | **仅限法律垂类（`LEG-01..LEG-06`）**指南与实退对照、历史隔离回放、交前独立核查方法及专家实作边界 |
| [`生命科学垂类真人质检与红黄牌判定标准.md`](生命科学垂类真人质检与红黄牌判定标准.md) | **仅限生命科学垂类（`Biology BIO-01..06` & `Life LIFE-01..06`）**专属真人科学家质检标准：8 条红牌与五大科研免误判白名单、11 类黄牌裁量线、科研载体分流（`.tsv/.csv` 扁平表 + 活公式 `.xlsx`）、反伪重复自由度、三级证据边界、先过红黄牌再盲测准入门禁与跨题异构核查 |
| [`项目对比与难度报告.md`](项目对比与难度报告.md) | 与既有 `豆包高经济价值`、`ALE`、`初牛`、`Work法律全场景`、`Skill Dependency` 的深度同源及防踩坑对比 |
| [`指南全文`](materials/ALE专家出题指南.html) | 原件 100% 全文 HTML 提取稿（按 Word 原序保留全部非空段落、59 张表、255 行、1,022 单元格及跨行合并关系；参与规则指纹，目录内禁放其他文件） |
| [`原始 Word 副本`](来源/副本ALE专家出题指南.docx) · [`完整 OOXML`](来源/OOXML/) | 立项溯源存档：原件 123,886 字节，SHA-256 `db28921976ce05259e0dfd2d6b10073557823fda623d4f84117c9dd2b6378b0c`，包内 15 个内部部件逐字节一致（原文附记由 `1.png–57.png` 及补图整理，未内嵌原图；`来源/` 仅供溯源，不进入任务包） |
| `skills/{legal,life_science,life_health,manufacturing}/` | 步骤 4 四大行业专属出题 Skill：`legal`（法律 `LEG-01..06`）、`life_science`（生命科学科研 `Biology BIO-01..06` & `Life LIFE-01..06` 12 子方向，适配流式/转录组/空间单细胞/3′UTR APA/MPRA 原件直通）、`life_health`（医疗健康与生命全栈 19 子方向）、`manufacturing`（制造与工业工程跨 `Robotics / Electronic Engineering / Chemistry / 芯片 / Math / 金融 / Life` 精确目录映射）；参与完整文件集指纹，内部禁放目录 `README.md` |
| [`custom-steps/`](custom-steps/README.md) | 仅对主项目 `ALE专家出题` 生效的三道隔离定制步骤：`ale_expert_pre_authoring_lock`（0 槽前置锁，默认 `db_text` 直读数据库材料包与豆包一致，原件走 `raw_passthrough`，支持 `[input_mode=...]` 按题切换）→ `ale_expert_package_gate`（0 槽物理/公式核验，唯一阻断第 8 步归档的门禁）→ `ale_expert_platform_eval`（可选本地预演，不阻断第 8 步归档，**默认关闭 Stage1 红黄牌深审**直接运行盲测：默认 `pilot_platform_2slots` 1 槽单模摸底，显式可选 `formal_platform_3slots` 2 槽直跑双模；仅显式传 `enable_stage1_review: true` 或选 `stage1_review_only` / `formal_platform_redteam_5slots` 时启用红黄牌） |
| [`scripts/`](scripts/README.md) | 单题组装核验、工作台第 8 步归档钩子（`archive.ts` + `delivery.ts` → `<task_id>.zip` + `<task_id>_网页直交包.zip` + `delivery-package.json`）、Stage-1 最新磁盘独立复核 CLI（`platform-runner.ts --stage1-dir`）与多题批次组包工具（`batch-package.ts`） |

## 目录结构

```text
ALE专家出题/
├── AGENTS.md                                      # 项目协作规则、一包一题与五道状态边界
├── GOAL.md                                        # --authoring-mode goal 冻结目标（<4000 Unicode 字符）
├── Agent精简操作与实验指南.md                     # 执行 Agent 速查：分工边界、Token/耗时预算、直出与 Skill 实验命令
├── README.md                                      # 主项目总览与导航（本文件）
├── 官方要求说明书.md                              # 指南全条款、88子方向、13表单项、红黄牌与冲突对照
├── 达标与验收标准.md                              # 本地五道硬门禁、双模型难度阈值与交付验收清单
├── 法律垂类真人质检与红黄牌判定标准.md            # 仅限法律垂类：反Agent/代码痕迹、去模板化与红黄牌判据
├── 生命科学垂类真人质检与红黄牌判定标准.md        # 仅限生命科学垂类：科研载体分流、反伪重复与可识别边界
├── 项目对比与难度报告.md                          # 与仓库既有五大项目的深度机制对比与难度分析
├── 来源/                                          # 立项原件溯源存档（不参与出题输入或交付打包）
│   ├── 副本ALE专家出题指南.docx                   # 原始 Word（SHA-256: db289219...）
│   └── OOXML/                                     # 原始 15 个解包 XML 部件
├── materials/                                     # 受保护规范目录（参与指纹，禁放目录 README 或草稿）
│   └── ALE专家出题指南.html                       # 完整段落与 59 张表合并关系还原稿
├── skills/                                        # 分行业受保护作者出题 Skill 容器（不设跨行业根 skill/，禁放目录 README）
│   ├── legal/                                     # 法律垂类专属 Skill（v2026.12.27.42 三层正交架构，传 --skill-path legal）
│   │   ├── SKILL.md                               # 总控入口、工作区路径契约与三阶段强制门禁
│   │   ├── DESIGN.md                              # 用途倒推、主辅裁决、四种相互影响与原子计分边界
│   │   ├── MAP.md                                 # 按阶段路线与依据冲突裁决速查
│   │   ├── references/                            # 01 方向激活（层二） / 02 建构与公开边界（层一A） / 03 实件与分层原子评分（层一B） / 04 质检与一次直改（层三）
│   │   └── assets/                                # memo_path.py（含五维 draw）、office_lint.py、书面表达组合库.txt、任务包输出契约与模版.md、六大子方向库
│   ├── life_science/                              # 生命科学科研专属 Skill（Biology BIO-01..06 & Life LIFE-01..06，传 --skill-path life_science）
│   │   ├── SKILL.md                               # 生命科学总控：实验与组学穿透、可识别性边界、纯Python读档、T1-T3与四机制验真
│   │   ├── references/                            # 00..04 实验穿透、协议锁定、原生矩阵与活公式、原子二元判据、科研去同构
│   │   └── assets/                                # memo_path.py, office_lint.py, 书面表达组合库.txt, 契约模版与十二子方向核查库
│   ├── life_health/                               # 生命科学与医疗健康全栈 Skill（HEA-01..07 / LIFE-01..06 / BIO-01..06，传 --skill-path life_health）
│   │   ├── SKILL.md                               # 临床药研生信总控：多模态实读、Estimand 公开锁定、PHI/生物安全与五层参考解
│   │   ├── references/                            # 00..04 多模态证据链、估计目标与反噬设计、缓存回写与矩阵分流、科学容差细则、防塌缩路由
│   │   └── assets/                                # memo_path.py, office_lint.py, 书面表达组合库.txt, 契约模版与十九子方向核查库
│   └── manufacturing/                             # 制造与工业工程专属 Skill（映射 Robotics/EE/Chemistry/芯片/Math/金融/Life，传 --skill-path manufacturing）
│       ├── SKILL.md                               # 制造工程总控：图纸谱图回看、守恒与公差耦合、离线常数完备与单批同域隔离
│       ├── references/                            # 00..04 工程包穿透、直觉反噬交办、缓存回写与格式分流、并列最优兼容细则、防塌缩路由
│       └── assets/                                # memo_path.py, office_lint.py, 书面表达组合库.txt, 契约模版与制造业跨领域核查库
├── custom-steps/                                  # 工作台与 dispatch pipeline 专属定制步骤
│   ├── README.md                                  # 定制步骤职责、盲答缓存重评与槽位说明
│   ├── index.ts                                   # ALE_EXPERT_PROJECT_KEY 与三道定制步骤注册入口
│   ├── pre-authoring-lock.ts                      # 出题前洁净输入锁定与 office_lint 同步核验
│   ├── package-gate.ts                            # 0槽确定性外壳、100分算术、哈希隔离与公式零错误门禁
│   ├── platform-eval.ts                           # 深审后默认单模盲答，显式双模对照
│   └── custom-steps.test.ts                       # 定制步骤、盲答缓存、一包一题与打包闭环单元测试
└── scripts/                                       # 组装、校验、第 8 步归档与批次打包脚本
    ├── README.md                                  # 脚本入口与 CLI 参数说明
    ├── cage-tools.json                            # 声明 office_lint.py 母版自动同步映射
    ├── contracts.ts                               # 15领域/88子方向常量、ale_expert_v1 契约解析与同源渲染器
    ├── verify-package.ts                          # 单题目录物理完整性、ZIP/txt 1:1 对账与 office_lint 校验器
    ├── platform-runner.ts                         # 阶段1深度评测与阶段2 cleanroom 盲答+独立二元裁判执行引擎
    ├── archive.ts                                 # 第 8 步归档前置准备（冻结附件与暂存评测回执绑定）
    ├── delivery.ts                                # 第 8 步单题直交包生成（<task_id>/ + <task_id>.zip + delivery-package.json）
    └── batch-package.ts                           # 多题整批组包（1..5题、单领域、跨题SHA重合<50%核验 + 批次总览表）
```

作者交付契约中的 `project_check_command` 在沙盒根目录只读检查 `output/result.json`。现有沙盒也可从仓库调用 `bun run ai-distill workflow authoring check-ale-draft --workspace <沙盒根目录> --json`。复用正式门禁的题包字段与评分项编号/分值对账，完整物理门禁和独立评测继续按原阶段执行。

### 法律新题的选材与交接

后续 ALE 法律新题（含改版试题）统一在 [ALE专家出题-B组对照 - 第一期](http://127.0.0.1:3800/projects/491a8b10-3ee5-473f-9dcc-480561e3b702) 建题、出题并回读。按[工作台归属与交付](Agent精简操作与实验指南.md#法律新题的工作台归属与交付)核实期次、题目身份和版本。

按[加载前选材](../../toolSkills/ale-legal-pre-submit-audit/SKILL.md#加载前选材)和[指定版本操作](Agent精简操作与实验指南.md#法律新题先选材再占用)先读实际委托。高难度实验要能举证一味暂缓会耽搁什么、全部推进会越过什么，以及熟练经办人分项保留后仍须处理什么。无据则在占用前记录原因并退出本轮筛选。业务适配由操作 Agent 判断，直接调接口不会自动执行。写入前复核版本，明确传递工作边界，隔离私有判断。

### 单作者解题锚点

本地步骤 4 的 `solution_anchors` 缺省关闭，`豆包高经济价值`、`ALE专家出题` 两个主项目默认启用。期次出题设置可选跟随主项目、启用或关闭。只影响新派发的本地作者。题面写定后由同一作者把可核实的解题结果分组存入本次私有记事本，冻结后据同一版提炼考点、制作标答和判据。长检索后和切换阶段用 `focus` 只回读当前卡与待核便签。交办或依据变动时另开版本，清空去向后重核。各垂类按原有业务要求组织交付，关闭后沿用普通私有笔记。命令、存储位置和回读示例见[步骤 4 记事本](../../server/authoring/README.md)。

法律题步骤 4 选 `--skill-path legal`（可加 `--authoring-mode goal` 冻结 [GOAL.md](GOAL.md)），使用 [legal v2026.12.27.42](skills/legal/SKILL.md)。本版采用三层正交精简架构（总计 12 文件，较 `.41` 大幅瘦身消除注意力稀释），移植豆包 V6 的核心激活与质检机制并 100% 保留 ALE 官方契约：

- **层二（[01-出题前方向激活](skills/legal/references/01-出题前方向激活.md)）**：裸卷实算探底后、锁题面前运行；先攻难度暂缓完备性、零旧案例锚定、零时长/轮次配额，含三道绑定式深度追问、反顺风双向有损关口、六类失分探针、挑战初案三步、三态分流与横纵扩展。
- **层一（[02-出题建构与公开边界](skills/legal/references/02-出题建构与公开边界.md) + [03-实件与分层原子评分](skills/legal/references/03-实件与分层原子评分.md)）**：承载律师反向复核（Debug 三步）、前手工作接续与续投盈亏临界、五类加压关系、高频修法三元组、五维 `memo_path.py draw` 与开头回读三问、离线外部参数 100% 公开、`solution_anchors.py` 全生命周期、原生二进制 `.docx/.xlsx/.pdf` 实件、工作簿 4 项 `0` 分出厂公式对抗自检（严禁占 Rubric）、合伙人审稿双尺与四道实质错办归零底线、以及官方 `≥20`（推荐 `25–30`）条八栏单事实二元原子 100 分哑铃分层判据（基础 `1–2` 分 + 核心 `5–8` 分占 `70–80%`、第 7 栏上游误差不连扣）。
- **层三（[04-出题后质检与一次直改](skills/legal/references/04-出题后质检与一次直改.md)）**：首次写入 `output/result.json` 后强制停笔，切换收件人视角三物并排核证，提 3–6 个本案专属高危追问，完成五项三方客观交叉核查（残余清点 `1..N`、层一与五维兑现、独立复算与法源日历、13 字段逐词反卡与对外件独立试读、正向 `100/100` 实判与反向夹验），汇入私有《确定修改清单》同轮一次直改（动交办或结论必先 `revise` → 重算 → 重 `freeze` → 重建 `links`），重跑 `office_lint.py`、`check_command`、`project_check_command` 全过再封包。

[认知地图](skills/legal/MAP.md)提供按阶段路线与依据冲突裁决速查，[任务包输出契约与模版](skills/legal/assets/任务包输出契约与模版.md)统一 `cwd` 只读 Skill 目录、`<author_dir>` 输入/输出边界、`db_text`/`input/raw` 清单 1:1 规则及 13 字段契约。改版前须核对旧版并按[版本库](法律Skill版本/README.md)封存；历史 `.38` / `.39` / `.40` / `.41` 均保留可回退归档。

### 法律基础验收的保留依据

[.6 档口退费](执行观察/ale-legal-v9-20261213/法律出题架构交接与证据.md)与[.11 装修款原题](执行观察/法律出题26-装修款官方二轮与跨卷得失.md)表明业务边界清楚、输入可得、结论可回查与成果有明确用途是基础底线；[法律实退汇编](法律垂类真人质检与红黄牌判定标准.md)总结的常见退回点（隐藏客户口径、参考件冲突、同错连扣）已收拢入[02-出题建构与公开边界](skills/legal/references/02-出题建构与公开边界.md)、[03-实件与分层原子评分](skills/legal/references/03-实件与分层原子评分.md)与[04-出题后质检与一次直改](skills/legal/references/04-出题后质检与一次直改.md)。历史题分数、平台回执与研究备忘留在作者输入之外。

封分后按[实验指南](Agent精简操作与实验指南.md#法律新题先选材再占用)复核；多题提交前由操作方按官方 §4.3 另核实质同构与材料/结果重合。

### 本地预演与历史配置

其他垂类的业务要求和版本见各入口。历史法律版的固定四列状态和参数配额不用于当前法律出题。

[platform-runner.ts](scripts/platform-runner.ts) 与 [platform-eval.ts](custom-steps/platform-eval.ts) 提供[可选本地预演](Agent精简操作与实验指南.md)，日常盲测默认 `pilot_platform_2slots`（`gpt-6.1-sol / medium` 一份答卷），`stage1_review_only` 用于单槽深审，`formal_platform_3slots` 加双盲，`formal_platform_redteam_5slots` 显式启用多路审查。预演不阻断第 8 步归档，默认作者路径不含封包前自动返修。
