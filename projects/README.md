<!-- 文件职责：说明各期出题项目的目录结构、文件用途与资料边界。 -->
# 出题项目目录与文件说明

跨项目只从基础包未脱敏原文选材，保存组合后再整包化名。加载时按期次固定原文或整包化名结果。完整规则、模板、各主项目 `allow_bundle` 矩阵与当前落地状态见[组合材料包总规则与运行情况说明](../server/material-library/BUNDLES.md)；组包用[分档组合材料手册](../toolSkills/material-bundle-composer/SKILL.md)和 [CLI](../cli/README.md#bundle-compose)，候选放在项目输入树之外。材料目标档位与订单交付等级分别记录。组合建题时 L4+ 与 L4-C+ 对应接口的 L4，材料标注原样保留。Work 法律全场景、ALE 专家出题执行一包一题，其他项目先核对本期规则。本地副本不能绕过加载授权或成员占用。

<a id="gemini-native"></a>

## Gemini 原生 Skill 出题

项目交接页统一放在 `~/.agents/skills/gemini-web-authoring/projects/<主项目>/交接.md`。每个主项目独立记录垂类、输入、返回结构、映射与恢复限制。当前仅 [ALE 专家法律](ALE专家出题/README.md#gemini-native) 接通步骤 4 `gemini-web`；[豆包高经济价值（含返修）](豆包高经济价值/README.md#worker-authoring) 统一走系统 Worker 出题（`privilege_tier: highest` + `solution_anchors: true`）。其他项目仅有交接说明，新增接入须同时登记云端入口、实现项目收件和离线回放。交接页留在操作 Skill，避免改变作者目录指纹。

步骤 4 的新期初始值为 `gpt-6.3-astra medium`。定制评测以项目运行组配置和订单要求为准。

一个主项目可以包含多个期次；主项目级 `materials/` 和 `skill/` 跨期共用，每期单独保存题目来源、更新记录、成果和历史快照，并在数据库中保留独立工作流。推荐目录位于仓库 `projects/` 下。

```text
projects/
├── README.md                           # 项目和期次目录约定
├── 豆包高经济价值-医疗/                # 医疗高经济价主项目；独立规则与出题 skill
│   ├── README.md                      # 项目边界、材料准入与验证状态
│   ├── skill/                         # 医疗材料驱动的出题指引
│   └── scripts/                       # 各期共用归档入口（与法律主项目同构）
├── 豆包高经济价值/                     # 主项目级共享资料与 skill
│   ├── materials/                      # 跨期共用规则资料
│   ├── skill/                          # 跨期共用出题 skill
│   ├── scripts/                        # 本项目脚本，按用途分组
│   │   ├── delivery.ts                 # 逐题归档入口
│   │   ├── ocr/                        # OCR 调查和核对
│   │   └── skill/                      # skill 候选验证
│   └── 第五期/
│       ├── questions/                  # 本期案件材料
│       ├── reports/updates/            # 规则更新分析
│       ├── snapshots/                  # 历史快照
│       └── updates/inbox/               # 更新来源
├── Skill Dependency/                   # 逐题 Skill 依赖项目，第一期使用全局材料库
│   ├── materials/                      # 项目规则输入；当前归档另存执行观察
│   ├── skill/                          # 作者出题 Skill
│   └── scripts/                        # 直交说明及项目转换边界
├── 阿里ALE/                            # 阿里 ALE 跨领域专业工作任务包与 Harbor 双容器环境/评分/轨迹主项目
│   ├── materials/                      # 项目方技术规范原文转换稿（受保护哈希子树，禁放 README）
│   ├── skill/                          # 历史 v1 冻结兼容目录（受保护哈希子树，禁放 README；Order v2 出题请传 skills/legal 或 skills/life_science）
│   ├── skills/                         # Order v2 多垂类主力出题 Skill（legal/、life_science/；受保护哈希子树，禁放 README）
│   ├── custom-steps/                   # 项目隔离定制步骤（出题前置锁、反例硬筛与默认 formal_5=5槽 / 显式 formal_5plus1=6槽 / sample_3plus1=4槽 / sample_3=3槽 单波并发标定）
│   ├── scripts/                        # 单题归档（输出 delivery-package.json）、Order v2 容器标定与批次组包工具
│   └── raw-materials/                  # 本地原件直通多文件材料存放区（供 source_dir 免云端提取直接建题）
├── ALE专家出题/                            # ALE 官方专家众包入库赛道主项目（13 项表单、>=20 项二元 100 分、双模型盲测）
│   ├── materials/                      # 专家出题指南完整提取稿（受保护哈希子树，禁放 README）
│   ├── skill/                          # 专家众包出题总控 Skill（受保护哈希子树，禁放 README）
│   ├── custom-steps/                   # 项目隔离定制步骤（输入材料锁、13 字段/100 分/Office 门禁、3 槽三阶段仿真）
│   └── scripts/                        # 单题归档（delivery-package.json）与 <=5 题整批打包校验工具
├── 初牛/                               # 初牛 L0–L4 跨行业工作场景与 Harbor 任务包主项目
│   ├── materials/                      # 初牛业务需求规范原文转换稿
│   ├── skill/                          # 12 大行业出题、部分分 Rubric 与 Harbor 打包 Skill
│   ├── custom-steps/                   # 项目隔离定制步骤（材料哈希锁、四类样本硬筛与 L4 三模型早停实跑）
│   └── scripts/                        # 单题 Harbor 归档、四类样本校准与 delivery_<batch_id> 组包工具
├── 百度ALE多行业/                      # 百度一言 ID 10566（ALE-多行业工作流，tpl_id: 23307）主项目
│   ├── 来源/                           # 官方 10 页 PDF、11 张 BOS 规范图与线上组件 Schema 原件
│   ├── materials/                      # 官方规范无损转录稿（受保护哈希子树，禁放 README）
│   ├── skills/                         # 多垂类出题 Skill（如 legal/；受保护哈希子树，禁放 README）
│   └── scripts/                        # 确定性门禁、无容器隔离盲测（blind-eval.ts）、归档（delivery.ts）与自动上传（upload-baidu.ts）
├── 百度法律KW/                         # 百度一言 ID 10553（交付｜法律-Knowledge work，tpl_id: 23181）主项目
│   ├── 来源/                           # 官方 7 页 PDF、7 张 BOS 规范/批退红线图与线上组件枚举原件
│   ├── materials/                      # 官方规范与批退红线全文转录稿（受保护哈希子树，禁放 README）
│   ├── skill/                          # 非诉业务 6 组件出题 Skill（受保护哈希子树，禁放 README）
│   └── scripts/                        # 确定性门禁、第 8 步归档（delivery.ts）与自动上传（upload-baidu.ts）
├── LegalWorld/                         # LegalWorld - Litigation Bench（V1.0）中国法诉讼多时点持续工作流评测主项目
│   ├── materials/                      # V1.0 官方需求无损提取稿（受保护哈希子树，禁放 README）
│   ├── skill/                          # 三层正交架构多时点诉讼出题 Skill（受保护哈希子树，禁放 README）
│   └── scripts/                        # 确定性契约校验、7 组件物化打包、草稿检查 CLI 与第 8 步归档（delivery.ts）
├── 法律垂类评测（材料-场景-交付物）参考.md # 跨项目可读的 37 项律师业务方向参考表副本
└── Work法律全场景/                     # Work 主项目
    ├── materials/                      # 共享项目规范
    ├── skill/                          # 共享出题 skill
    ├── scripts/                        # 本项目脚本，按交付用途分组
    │   ├── delivery.ts                 # 归档入口
    │   ├── harbor/                     # Harbor 导出和组包
    │   └── siriser/                    # Siriser 五件套生成
    └── 首批筹备/questions/             # 本批案件材料
```

树中的期次和题目仅为结构示例，不表示已创建目录或案件附件。`questions/`中只放输入材料；成果由工作台写入 `assets/out/附件库/<主项目>/<期数>/<题目>/`，不会进入题目扫描。`material_root` 指向实际来源位置。旧目录模式中子目录直接对应题目；旧项目内材料包模式先登记材料工作流再冻结脱敏结果建题。当前新期次使用全局材料库，通过本期加载关系选择脱敏结果或已提取原文版本建题，不依赖本期案件来源目录。题目快照位于工作台受管理存储，不回写本目录。

`豆包高经济价值-医疗/`是与法律项目隔离的主项目工作区，维护医疗出题 Skill、项目边界及与法律项目同构的归档交付入口。患者原始材料只放在本地忽略的候选来源目录，不进入版本控制；经授权、去标识化并通过全局材料库入库的版本，由对应期次显式加载。工作台期次（含第九期）不另建本地题目来源目录；第九期对应飞书「第九期-医疗」表，两个主项目的交付目标分别冻结，见 [server/publishing/README.md](../server/publishing/README.md)。

[ALE 专家出题](ALE专家出题/README.md) 单独保存专家平台作业指南、完整转录与立项比较。现有 `ALE/` 继续作为买方技术订单项目，两者分别使用各自的交付与验收口径。

[百度ALE多行业](百度ALE多行业/README.md)（百度一言平台 `project_id: 10566`，`tpl_id: 23307`）与 [百度法律KW](百度法律KW/README.md)（百度一言平台 `project_id: 10553`，`tpl_id: 23181`）按项目笼架构接入：`百度法律KW` 采用无额外中间步骤（步骤 4 出题直通步骤 8 归档）产出 6 组件交付包；`百度ALE多行业` 通过 `scripts/blind-eval.ts` 执行本地无容器隔离盲测与三路独立裁判（参考解=100%、负样例 `20%–90%`、盲测 `<60%`）补齐组件 9 轨迹包后由步骤 8 归档，两项目均配备基于 `ego-browser` 的 `scripts/upload-baidu.ts` 自动填报与校验 CLI。

## 豆包高经济价值当前状态

主项目共享规则资料和 skill 的规范路径分别为 `projects/豆包高经济价值/materials/` 与 `projects/豆包高经济价值/skill/`。第五期的题目、更新报告、成果和历史快照位于 `projects/豆包高经济价值/第五期/`。工作流 `material_root` 只指向 `第五期/questions/`；项目规则服务通过共享 skill 路径解析主项目 `materials/`，不会把规则资料当作案件附件扫描。迁移 `030_project_phase_skill_sharing.sql` 负责项目归组和共享 skill 绑定；`031_project_period_root.sql` 将第五期工作流来源路径切换到新题目目录，同时保留附件哈希和步骤状态。

## 本地文件与数据库的职责

| 内容 | 本地保存 | 数据库保存 |
| --- | --- | --- |
| 主项目规则资料 | `<主项目>/materials/`原文，跨期共用 | 当前项目适用说明；新任务按本次清单读取，不登记编号规则版本 |
| 群消息原文 | `<主项目>/<期数>/updates/inbox/`本地来源快照 | 不写入任务输入，不自动作为出题依据；原文默认被 Git 忽略 |
| 更新分析报告 | `<主项目>/<期数>/reports/updates/`逐次报告 | 与来源消息链接和发布时间对应；采纳后才修改主项目共享`materials/`或`skill/` |
| 主项目 skill | `<主项目>/skill/`完整目录，含 references/assets，跨期共用 | 期次工作流所属项目记录该共享路径；任务读取当前内容并记录本次文件指纹 |
| 项目脚本 | `<主项目>/scripts/`，按用途分组；逐题归档入口固定为 `scripts/delivery.ts` | 归档尝试记录入口脚本摘要与执行结果；项目调查工具由主项目 `scripts/README.md` 索引，不放在题目附件或 skill 输入目录 |
| 案件附件 | `<主项目>/<期数>/questions/题目 n/`来源文件，受管理副本单独存储 | 每期独立工作流、材料索引、数据库原文／脱敏文本及状态 |
| 产物与模型答案 | `assets/out/附件库/<主项目>/<期数>/<题目>/`中的可选 DOCX；其他文件按各自接口约定 | 文件索引、题目与 rubric 版本、答案及评分记录 |
| 执行过程 | 必要的执行日志/文件 | 排队、执行、返回结果、错误、尝试、返修历史及时间 |
| 模型设置与密钥 | 密钥只在受保护的凭证配置 | 模型设置及密钥引用；不在project.json、skill或文档写密钥 |

数据库仍是工作台状态的唯一依据。`project.json`是项目登记及来源清单，不承担运行调度，不和数据库同时维护两份任务状态。JSON中的评分标准摘要是草稿配置，发布前须核对相应原文。

`<主项目>/materials/`保存跨期共享的规则资料来源副本，但目录本身不证明每份材料仍然适用或具有同等权威性；按主项目 README 中的来源性质、适用状态和未决事项使用。群消息先进入对应期次的`updates/inbox/`，比对报告写入该期的`reports/updates/`；只有负责人确认的更新才并入共享`materials/`或`skill/`。新任务扫描当前共享`materials/`和`skill/`并记录本次指纹；旧`rule_versions`和各期`snapshots/`仅作历史存档，不作为新任务输入。

## 第一个项目的实际状态

此前创建的`v1`、`v2`、`v3`规则快照保留在第五期目录的`snapshots/`供历史追溯；新任务不会读取它们或要求选择版本。正式提交资格等业务问题仍按项目 README 中的未决项判断。项目运行状态以工作台数据库为准，不依据本文件中的历史记录推定当前题目或任务状态。

当前执行器的受管理原件及工作流产物主要保存在`.storage/`。可选脱敏 DOCX 单独生成到 `assets/out/附件库/<主项目>/<期数>/<题目>/`，不加入 `questions/` 扫描，也不改变步骤、尝试或发布状态。旧目录中的文件和数据库路径由下载／重置兼容逻辑继续处理；代码不自动物理迁移历史文件。

## 当前执行约定

1. **附件**：脱敏读取已提取原文；共享材料题冻结建题时所选的脱敏或原文提取来源，后续出题、作答、评分和交付沿同一快照读取。旧目录题继续使用自己的脱敏附件；不拿当前来源目录替换题目冻结正文。
2. **步骤提示词与项目 Skill**：出题读取步骤设置和有效 Skill（期次覆盖优先，否则主项目路径），记录本次文件指纹。评分只接收同版题面、Rubric、匿名答案、对应来源附件和评分提示词，不读取项目 Skill 或作答思路；仅显式校准政策可提供标答。作答仅接收题面、允许附件、公开成果呈现约定和作答提示词，不读取项目 Skill、Rubric 或标答。
3. **历史兼容**：旧编号规则快照和已保存的执行记录保留用于查看；新任务不创建、选择或校验 vN 规则绑定。

新期次经主项目入口创建；共享材料库模式指定本期工作区并加载全局材料版本，不要求先建上述旧目录结构。旧目录模式按实际需要维护 `<期数>/questions/` 及更新/成果目录。主项目默认 `materials/` 与 `skill/` 共用；有效的期次工作区 `skill/SKILL.md` 可覆盖本期，采用本期候选不修改其他期次。模型阈值、题目数量、人工要求和交付格式仍按每期实际规则设置，不因共享目录自动继承。

## 材料库、使用记录与清理边界

全局材料包不属于某一期；`project_library_packages` 保存本期加载关系，`project_material_uses` 保存主项目跨期永久使用记录，`question_library_sources` 保存题目私有冻结来源。它们与 `project.json`、文件目录和旧材料工作流具有不同职责，不能互相替代。

本项目某期使用的材料不能在同一主项目后续期重复加载；其他主项目可按自己的使用记录加载。移除引用、删题或删期不释放材料占用。提交/退回返修需要真实依据，返修回原期，不通过新题 ID 绕过使用账。

日常删除项目、重置题目和材料引用移除分别遵守当前服务端接口，不从历史一次性清理记录推导日常权限。历史材料同步只导入入库/提取来源，不修改旧题、答案、评分或已提交成果。运行态以当前 API 为准。

---

## 【AI 必读】多项目入笼规范（20+ 项目扩展、参数化能力与三大标准插座）

接入新项目时，所有专属规则、垂类 Skill、定制质检/标定与打包脚本必须**关在 `projects/<主项目名>/` 笼子内**，通过 [`server/project-cage/`](../server/project-cage/README.md) 定义的三大插座对接公共工作台、CLI 与批次调度器。**在能力与约束之间优先保证能力与灵活**：公共层只约束路径防越界、文件指纹与交付回执格式，绝不限制笼内的脚本语言、容器运行器或评分拓扑。

### 1. 受保护哈希子树红线（严禁放 `README.md` 或临时草稿）

| 目录路径 | 扫描机制 | 绝对禁令 |
| --- | --- | --- |
| `<主项目>/materials/` | `scanRuleWorkspace()` 全文件计算 SHA-256 指纹 | **严禁**新建 `README.md`、草稿或缓存文件；目录说明统一写在 `<主项目>/README.md` |
| `<主项目>/skill/` 与 `<主项目>/skills/<垂类>/` | `scanRuleWorkspace()` 与冻结快照逐文件校验 SHA-256 | **严禁**新建目录说明 `README.md`、测试日志或软链接；仅保留作者需读的 `SKILL.md`、`references/`、`assets/`、`domains/` |
| `<主项目>/scripts/` | `resolveProjectDelivery()` 递归计算交付脚本摘要 | 允许放 `scripts/README.md`；**严禁**任何符号链接（归档前强制拦截） |

### 2. 三大参数化能力速查表

| 能力维度 | 支持形态 | API / CLI / 批次清单传参方式 |
| --- | --- | --- |
| **Skill 布局** | ① 单目录 `skill/SKILL.md`<br>② 纯多垂类 `skills/<垂类名>/SKILL.md`（无需根 `skill/`）<br>③ 混合 `skill/` + `skills/*` | • 查可用列表：`GET /api/projects/:id/skills` 或 `bun run ai-distill project skills --project <UUID>`<br>• 单题/批量派发：`skill_path`（传相对路径 `projects/阿里ALE/skills/legal`、绝对路径、Skill `name` 或目录短名 `legal` 均可）<br>• CLI：`step dispatch author_question --project <UUID> --ids <UUID> --skill-path life_science`<br>• 批次清单：`author.input.skill_path` |
| **出题材料输入** | ① **数据库材料包**（`library_v1`：支持 `aliases` 脱敏或 `original` 提取原文）<br>② **指定本地路径直通**（`raw_passthrough`：免云端 OCR、免脱敏，原样保留 `.xlsx`/`.csv`/`.pdf`/`.docx`/`.md`/`.bam`/`.tar.gz`/`.gtf`/`.vcf`/`.h5ad`/`.nrrd`/`.dcm` 等二进制与文本原件） | • 数据库材料包：`project materials onboard --project <UUID> --package <UUID>`<br>• 本地路径直通：`POST /api/projects/:id/direct-raw-questions`（JSON `{"source_dir": "projects/阿里ALE/raw-materials/包01", "title": "...", "skill_path": "life_science", "auto_author": true}` 或 `{"file_paths": [...]}`）<br>• CLI：`project materials direct-question --project <UUID> --source-dir <目录> --title <标题> --request-key <UUID> [--skill-path <名>] [--auto-author]`<br>• 批次清单：`author.input.source_dir`（递归扫描时自动对同名子目录文件按 `subdir__filename` 消歧） |
| **定制步骤与统一交付** | • 多槽位事务运行组（**1 Agent = 1 槽位**：`formal_5`=5 槽、`5+1`=6 槽、`3+1`=4 槽、`3models`=3 槽）<br>• 第 8 步统一交付回执 `delivery-package.json` | • 定制步骤：`projects/<主项目>/custom-steps/index.ts`（配合 `server/run-group/`），前端按 `ui_presets` 自动渲染按钮<br>• 统一交付：`projects/<主项目>/scripts/delivery.ts` 落盘压缩包并写 `delivery-package.json` → 前端详情页自动展示下载按钮，CLI 运行 `workflow delivery-package download --workflow <UUID> --out <新路径.zip>`，批次清单支持 `deliver.input.mode = "archive"` |
| **底层纯工具单源同步（告别多写）** | • 跨项目唯一零业务规则母版：`server/project-cage/python/{office_lint.py, ooxml_verifier_core.py}` + TS `deterministic-materials.ts`<br>• 项目笼内仅维护买方专属尾文件 `scripts/*_tail.py`（约 200 行）与 `scripts/cage-tools.json` | • **严禁直接手改自动生成的 `scripts/*_lib.py` 或 `skill(s)/*/assets/*_lib.py` 副本**；只改 `scripts/*_tail.py` 或公共母版<br>• 出题派发前由 `ensureCageToolsSyncedForAuthoring()` 自动在计算指纹前原子同步全部垂类副本；手动同步/对账运行 `bun scripts/runtime/sync-cage-tools.ts [--project <名>] [--check]`；结项项目设 `"pinned": true` 即可永久冻结 |
