<!-- 文件职责：作为全仓【组合材料包】（library_bundles）的唯一权威总规则与当前运行情况说明。 -->

# 组合材料包总规则与运行情况说明

> 操作步骤与 CLI 示例见 [`toolSkills/material-bundle-composer/SKILL.md`](../../toolSkills/material-bundle-composer/SKILL.md) 与 [`cli/README.md#bundle-compose`](../../cli/README.md#bundle-compose)；五维材料分级与高经济价值体量参考（`~180–220` 页 / 约 `200` 页）见 **[`GRADING.md`](GRADING.md)**；共享契约源码为 [`shared/material-bundle.ts`](../../shared/material-bundle.ts) 与 [`shared/material-load-policy.ts`](../../shared/material-load-policy.ts)；服务端实现为 [`bundles.ts`](bundles.ts)、[`bundle-source.ts`](bundle-source.ts)、[`bundle-volumes.ts`](bundle-volumes.ts)、[`bundle-delete.ts`](bundle-delete.ts)。

---

## 一、定位与 7 条不可违反红线

组合材料包（`library_bundles`）是独立于基础材料包的一等公民实体，用于在单个基础案卷信息量偏薄或单阶段无法支撑高难度跨卷决策时，将 **`2–12` 个独立完整基础包**按真实业务统筹视角组合成一个新版本，供高难题目（`L3 / L4 / L4+ / L4-C+ / L5`）使用。

> **高经济价值体量参考与自由建模（非机械阈值，详见 [`GRADING.md`](GRADING.md)）**：`2` 卷 `80–115` 页的浅拼组合（约 `50K–85K` tokens）对前沿长上下文推理模型压测余量偏薄。面向高经济价值压测时，**一般以 `170` 有效页以上为参考区间（常见 `170–260` 有效页、`3–6` 卷，约 `100K+` tokens；不卡死窄区间，给 Agent 充分自主空间）**，并留意避开 `>320–350` 页的高扫描噪音堆砌以防触发云电脑单轮超时。**Agent 必须基于未脱敏原文自行分析建模，严禁按固定模板套壳**（6 套内置模板仅作灵感参考，优先 `custom` 自由建模）。实质耦合（D1–D4）永远优先于页数，严禁灌水凑页，严禁编写按页数/字数/Token 拦截的伪智能代码。

1. **只用基础包未脱敏原文选材**：检视、分析、定档与 `create` 全部只读取基础包 `original` 提取正文。基础包已有的化名、遮挡、脱敏摘要或整理推荐均不得参与选材或拼接；即使目标期次采用 `aliases` 化名模式，顺序仍固定为 **「原文选材 → 保存组合 → 整包统一化名」**。
2. **全局创建不占期次**：`POST /api/material-library/bundles`（`library bundle create`）只在全局材料库产生派生组合记录，不绑定或占用任何项目/期次；仅在加载进期次（`load-bundle`）时才按 `package_id ASC` 校验并登记所有成员基础包的 `project_material_uses` 永久占用。
3. **成员数与身份硬校验**：库内每个组合须绑定 **`2–12` 个**完整基础包，每个成员显式绑定 `(package_id, revision_id, extraction_job_id)` 三个 UUID；禁止为凑数把单件拆成多包。
4. **严禁以下非法来源**：禁止嵌套已有组合包（`bundle_id IS NOT NULL`）、禁止含 `declared_redacted` 或与已声明脱敏文件同 SHA-256 及大小的文件、禁止仅含直通导览及其复用链、禁止来源版本/提取任务断链或未提取完成的基础包。
5. **整包脱敏隔离与删组合不伤基础包**：`aliases` 期次必须使用组合包自身的 `source_revision_id` + `source_extraction_job_id` 发起**整包化名脱敏**，严禁用任一成员基础包旧脱敏结果拼凑；归档或永久删除组合仅清理派生包、组合化名/整理与私有产物，**绝不修改或删除任何基础包及其永久占用**。
6. **严禁伪智能代码定档**：代码只检查结构、成员数量、版本、路径、权限、SHA-256 与文件事实；**严禁**按页数、字数、估算 Token、正则或打分脚本自动判定组合档位或质量。
7. **防泄密与防拼盘**：名称、标签、蓝图（`blueprint`）、成员称谓和角色使用中性业务表述，不得在脱敏正文之外暴露原名、映射、参考答案或「这是几个材料包拼起来的」等内部制作话术。

---

## 二、人机协作分工（用户定口径 vs Agent 自动组包）

不需要用户逐个手挑案件。标准协作边界如下：

| 角色 | 负责内容 |
| --- | --- |
| **用户（拍板 4 件事）** | ① 指定候选来源范围（批次/包 ID/目录）；② 指定目标档位（如 `L4`/`L4+`）与目标数量（或默认尽可能不重复全配）；③ 是否先看 10–15 组样板清单再铺开；④ 是否授权随后整包脱敏、开启期次 `allow_bundle` 及加载建题。 |
| **Agent（全自动闭环）** | 逐包通读未脱敏原文定级（`L1–L5`）→ 筛选成员并设计真实跨卷耦合蓝图（`blueprint`）→ 生成候选清单（`library bundle compose`）→ 回读验证“删掉任一成员会影响哪个决定”→ 创建入库（`library bundle create`）→ 按授权吃满槽位整包化名脱敏与同步台账。 |

**真耦合 vs 假拼盘判据**：
- **真业务耦合（合格）**：多个原本独立的案卷在同一统筹岗位、同一决定时点与共享硬约束（受限预算/分配池、统一估值折现、统一红线排雷排期、统一计价口径寻优或合并抵销）下相互牵动——**删去任一成员或算错任一卷，整体分配额、排序或决策结论都会跟着变**。
- **假拼盘（直接退回）**：互不影响的“第 1 问算 A 案、第 2 问算 B 案”，仅因同名、同案由或堆页数拼在一起，或捏造原卷不存在的亲属/借贷关联。

---

## 三、6 套内置参考耦合模板与开放 `blueprint` 契约

参考模板定义在 `shared/material-bundle.ts`（`MATERIAL_BUNDLE_TEMPLATES`，可通过 `GET /api/material-library/bundle-templates` 或 `bun run ai-distill library bundle templates --json` 读取）。`template_key` **非枚举锁死**，允许传入任意自定义标识或 `'custom'`：

| `key` | 模板名称 | 推荐成员数 | 典型统筹岗位 | 耦合机制 | 避坑红线 |
| --- | --- | --- | --- | --- | --- |
| `budget_pool_competition` | 共享预算池 / 执行款顺位竞争 | `2–5` | 集团法务合规总监、专项基金投委会风控负责人、律所管委会高伙、财务资金统筹总监 | 任一子包合规扣减、优先权认定或重算金额变化，都会直接联动改变其余子包可获配额与入选顺位 | 禁拆成互不影响的“第1问算A、第2问算B”拼盘；禁捏造跨包亲属或借贷关系 |
| `asset_pack_valuation` | 资产包收购 / 组合尽调估值定价 | `2–6` | AMC不良资产包收购尽调负责人、并购交易买方财务/法律顾问、私募投后组合审计经理 | 按统一折现率、诉讼时效/瑕疵剔除口径逐笔穿透估值，汇总计算整体收购报价上限与风险准备金 | 禁漏掉某个成员包沦为无分值陪衬；禁在题面泄露“拼包” |
| `handover_audit_triage` | 离职交接清查 / 专项内审排雷分级 | `2–6` | 新任区域合规内审负责人、接手历史积案的主办合伙人、质量与EHS内审组长 | 通过统一内控红线矩阵跨卷筛出隐蔽违约、超期失效与账实差错，并在有限工时/应急额度内排程 | 禁用空泛主观建议代替逐卷精确条款/金额/日期核验 |
| `vendor_bid_comparison` | 多供应商招采比选 / 平行方案寻优 | `2–5` | 集团招采评标委员会技术经济专家、供应链寻源总监、研发架构选型负责人 | 对齐异构计价口径（含税/未税、阶梯返利、违约赔付上限、交付周期），求解最优组合分配 | 禁让单包一眼胜出，须保留真实贸易条件折算与隐性成本权衡 |
| `cross_entity_reconciliation` | 跨主体总分账核销 / 合并口径重编 | `2–6` | 集团合并报表高级经理、工程总包造价审核总监、多中心临床数据核查负责人 | 统一币种、税率、计量单位、截账日等口径差异，重编合并汇总表并定位超容差异常项 | 禁直接修改原包底层数字，口径转换规则须来自自然上层管理规范 |
| `custom` | Agent 自由探索组合模式 | `2–12` | 按候选材料真实行业自主设定 | 由 `blueprint` 自由声明真实上层业务关联与跨卷耦合机制 | 严守不篡改冻结事实、不出现内部组合黑话、全成员包实质参与计分 |

**开放 `blueprint` 核心字段**（供出题作者侧可见，不含私有 `evidence` / `level_basis`）：
`unifying_role`（统筹岗位）、`business_scenario`（业务场景）、`shared_constraint`（共享硬约束）、`cross_pack_coupling`（跨卷联动机制），另可选 `heterogeneous_design`、`ale_software_plan`、`notes` 及任意自定义键值。建题时材料标注 `L4+` / `L4-C+` 自动映射为建题接口的 `L4`（`bundleQuestionLevel()`），原材料标注原样保留。

---

## 四、各主项目准入策略与硬禁矩阵

以 [`shared/material-load-policy.ts`](../../shared/material-load-policy.ts) 的 `defaultMaterialLoadPolicy()` 与 `resolveEffectiveMaterialLoadPolicy()` 为准（`allow_bundle` 仅控制**期次加载与建题**，不影响全局库建组合包与整包脱敏）：

| 主项目（`project_key`） | 默认 `allow_bundle` | 默认 `require_prepared` | 能否通过 `policy-update` 修改 | 约束说明 |
| --- | --- | --- | --- | --- |
| `Work法律全场景` | **`false`** | `false` | **不可改（代码硬锁）** | 固定一包一题，`singlePackageOnly` 硬拦截 |
| `ALE专家出题` | **`false`** | `false` | **不可改（代码硬锁）** | 固定一包一题，`singlePackageOnly` 硬拦截 |
| `初牛` | **`true`** | `false` | 可改 | 默认支持组合包加载与建题 |
| `ALE` / `阿里ALE` | **`true`** | `false` | 可改 | 默认支持组合包加载与建题 |
| `豆包高经济价值` | **`false`** | `false`（`prepare` 暂时废弃） | 可改（需用户显式授权） | 默认禁用组合；脱敏（`redacted`）后直接加载建题，放开组合须调 `project materials policy-update --allow-bundle true` |
| `豆包高经济价值-返修` | **`false`** | `false`（`prepare` 暂时废弃） | 可改（需用户显式授权） | 同上；返修六/七期二次返修已显式放开 `allow_bundle: true` 且 `require_prepared: false` |
| 其他未单独列出的主项目 | `false` | `false` | 可改 | 缺省保守关闭，按项目规则显式放开 |

---

## 五、6 阶段全生命周期与精确入口

| 阶段 | CLI 命令 | 对应 HTTP API | 关键不变量 / 产出 |
| --- | --- | --- | --- |
| 1. 查策略与模板 | `project materials policy --project <UUID>`、`library bundle templates` | `GET /api/projects/:id/material-load-policy`、`GET /api/material-library/bundle-templates` | 明确期次 `allow_bundle` 与处理模式（`aliases`/`original`） |
| 2. 原文检视与通读 | `library bundle inspect --packages <IDs> [--project <UUID>]`、`library documents show --revision <REV> --extraction-job <EXT> --file <FID>` | `POST /api/material-library/bundles/inspect-candidates`、`GET /api/material-library/revisions/:id/documents` | 每批检视 `1–20` 个基础包；强制 `original` 来源 |
| 3. 写方案与生成候选 | `library bundle compose --file plan.json [--project <UUID>] --out-dir <新目录>` | —（本地安全生成） | 输出 `0700`/`0600` 独占目录；库内组产 `001/create.json` 与 `manifest.json` |
| 4. 全局保存与核对 | `library bundle create --file 001/create.json`、`library bundle show --bundle <ID>`、`library bundle list` | `POST /api/material-library/bundles`、`GET /api/material-library/bundles[/:id]` | 创建不占期次、不调模型；前端 `/materials?view=bundles` 可见 |
| 5. 整包化名（`prepare` 暂时废弃） | `library job start --kind redact --template aliases --target local --revision <BUNDLE_REV> --extraction-job <BUNDLE_EXT> --request-key <UUID>` | `POST /api/material-library/revisions/:id/jobs` | 必须取组合自身 `source_revision_id` + `source_extraction_job_id`；脱敏完成直进加载与建题（材料整理 `prepare` 已暂时废弃） |
| 6. 加载、建题与清理 | `project materials load-bundle`、`bundle-question`；`library bundle archive/restore/delete --version <N>` | `POST /api/projects/:id/loaded-bundles`、`DELETE /api/material-library/bundles/:id[/permanent]` | 加载按 `library_bundles(id ASC) -> library_packages(id ASC)` 加锁并登记全成员永久占用；建题冻结 `snapshot_manifest.version = 4`（独立 `附件1..K`）；永久删除需 `If-Match` 且无活动任务/在用期次/冻结题目，`cleanup_pending_job_ids` 非空须同 ID 同版本重放 |

> 本地原件目录选材（`library bundle compose --file plan.json --source-dir <ROOT> --out-dir <OUT>`）仅生成本地候选副本，不会在库内建组合包，亦不能绕过加载授权或永久占用。

---

## 六、当前仓库落地情况说明（严格区分三层状态）

1. **源码与数据库迁移已就绪**：
   - 数据库迁移 `068` / `069`（组合材料包与整包脱敏/删除重放）及 `070_library_package_classification.sql`（基础包 `source_batch`、`material_grade`、`package_profile` 分级筛选）已落地并已迁移至当前本机运行库。
   - HTTP API、Worker、CLI（`library bundle ...` / `project materials load-bundle|bundle-question`）及前端 `/materials?view=bundles` 均已接通。
2. **单元测试覆盖**：
   - 已有 [`bundles.test.ts`](bundles.test.ts)、[`load-policy.test.ts`](load-policy.test.ts) 与 `cli/commands.test.ts` 覆盖主要契约边界（本轮仅补文档与索引，未重跑该组单测）。
3. **当前真实业务状态（2026-12-22 核查）**：
   - 豆包高经济价值六/七期返修 `249` 题已完成逐包强度审定：实际需换包缺口 **`137` 题**（六期 `60` + 七期 `77`；另 `7` 个旧坏包属已过审保护题不动）；详见 [`projects/豆包高经济价值/返修数据/六七期材料包强度逐包审定与组合替换清单.md`](../../projects/豆包高经济价值/返修数据/六七期材料包强度逐包审定与组合替换清单.md)。
   - `wx-20261222-b1` 批次来自 `/Users/jack/Desktop/材料`：已全量提取并分级 **`312`** 个规范基础包（`L5=5 / L4=73 / L3=142 / L2=67 / L1=25`）；剔除 `25` 个 `L1`、`16` 个 `L4` 作六期强单包，其余 **`271`** 个编入 **`122`** 个零复用组合包（全库 `live_bundles = 123`，`REUSE_DUP = 0`，`L1_IN_BUNDLE = 0`）。
   - **当前分布与体量**：第六期已出 `44` 组合包（全部已整包 `aliases` 脱敏，`2卷×36 / 3卷×8`，中位数 `115` 页）；第七期未出 `78` 组合包中 `11` 包已达 `>=170` 页（保留），其余 `67` 包 `<170` 页正在按 [`GRADING.md`](GRADING.md) 由 Agent 自由分析重组成 `>=170` 有效页高强组合包（不借用外期材料）。

---

## 七、省 Token 自动化与定时任务分工原则

| 场景类别 | 是否适合放进 Agent 对话定时任务（cron） | 推荐执行方式与原因 |
| --- | --- | --- |
| **高频空转轮询**（队列满载、单任务耗时 `10–25` 分钟，却每 `3` 分钟唤醒主 Agent） | **不适合（极度费 Token）** | 每次唤醒主 Agent 都会重送完整对话历史。**一律改用 `0`-Token 本机确定性后台脚本 / Worker 持久 DAG**（如 `dispatch pipeline` 或每 `60s` 查队列空槽 → 自动补位 → 同步台账的轻量 Python 守护进程），仅在**全部终态、校验失败或需 LLM 决策时**退出并唤醒主 Agent。 |
| **周期性巡检兜底**（无守护脚本或跨机观察） | 可谨慎使用（**周期 ≥ 真实单任务耗时，如 `10–15` 分钟**） | 第一步用 1 秒轻量探针查队列/终态；若无空槽且无新完成项立即退出，任务清零即撤 cron。 |
| **深度语义工作**（读未脱敏原文定级、自由分析耦合关系、设计组合蓝图、排查失败根因） | **不适合 cron（应单次/事件驱动执行）** | 需要智能体一次性读透材料并产出高质量结构化判断，完成即停，严禁塞进循环定时任务重复消耗。 |
| **不可逆/外部写操作**（永久删包、修改期次策略、飞书同步、启停服务） | **禁止自动化** | 必须先取得用户显式授权后单次执行并留回执对账。 |
