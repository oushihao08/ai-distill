---
name: material-bundle-composer
description: 从未脱敏的基础材料包原文筛选和组合 L3、L4 或更高规格材料。适用于批量选材、设计跨卷决策、保存和查看组合材料包、组合后整包化名、归档或永久删除组合。支持本地原件候选。
---

# 分档组合材料操作手册

**只用基础材料包的未脱敏原文选材，先保存组合材料包，再按授权对组合整体化名。** 基础包已有的化名、遮挡、脱敏摘要或整理推荐均不得用于筛选、分析、拼接或定档。即使目标期次采用化名，这条顺序也不变。

由 Agent 读原件、选成员、写方案并运行 CLI。用户只需给范围和目标。仅要求候选时交付私有清单；要求在系统中建立组合包时须执行 `create`，核实已保存且页面有独立记录。整包脱敏、加载、建题、模型调用和外发各按[工作流授权](../../skill/SKILL.md)执行。

## 1　确定范围和档位

先核对目录、材料包 ID 或明确的库内筛选范围，目标数量、可否复用、指定项目及可见范围。没有材料位置时只问路径或包 ID。没有指定数量时给出有依据的组合。默认优先互不重复，使用相同来源的替代方案标明互斥。

读[五维材料等级评价标准](../../server/material-library/GRADING.md)与[分档选材与同库存三档实例](references/分档选材.md)。按项目定义优先解释档位。通用口径如下（`L1` 永久剔除零入组，`L2` 仅作组合拼图）。

| 目标 | 选材动作与体量参考（非硬阈值） | 交付前回查 |
|---|---|---|
| L3 | 找到同一职责下可比的独立对象，按统一约束做核对和选择（常见 `40–100` 有效页，高经济价值压测偏轻） | 哪份依据决定了比较口径？删一卷会缺哪一项选择？ |
| L4 | 先由卷内多源凭证、版本或适用条件确定有效输入，再跨卷作取舍（组合包常见 **`3–5` 卷、`170` 有效页以上**） | 哪项证据处理错误会传递到整体结果？如何复算？ |
| L4+ | 找到有依据的时序、不可撤销动作、情景或多重约束，使局部最优与整体可行发生冲突（组合包常见 **`3–6` 卷、`170–260` 有效页**，留足 Agent 自主空间） | 哪些行动必须提前决定？换一个有依据的条件后，哪些方案仍能成立？ |
| L5 | 多程序/多主体/大型资产包全周期协同决策（常见 `4–8` 卷、`200–350+` 有效页，慎控无字废页防超时） | 删去任一卷是否改变全局排序、分配或结论？ |

**自由建模与体量提示**：仅靠 `2` 卷浅拼的 `80–115` 页组合（约 `50K–85K` tokens）压测余量偏薄，面向高难压测一般建议 **`170` 有效页以上（常见 `170–260` 页、`3–6` 卷，不卡死窄区间）**；**必须由 Agent 通读原文自行分析构建统筹视角与跨卷耦合机制，严禁套用固定模板**（6 套内置模板仅供启发，优先 `template_key: "custom"`）。实质耦合（D1–D4）永远优先于页数，严禁堆砌无关/重复材料凑页，严禁代码按页数断言档位。

用户指定 `L4-C+`、`L5` 时按对应要求单独记录目标和缺口。不得把 L4+ 自动等同于任何项目等级。材料目标与后续题目等级、初牛交付档、模型实测分开。材料不足就报告能支持的较低档和缺什么，禁止改标签充数。

## 2　读取未脱敏原文

**基础材料包**。从给定 ID 开始。需要筛库存时用 `library package list` 按指定范围翻页，每批最多检视 20 个基础包。以下为指定期次的示例。全局选材可省去期次查询和 `--project`。`inspect` 和 `compose` 均默认 `original`，仅支持该来源。`--project` 用来核对组合开关和主项目占用，不改变选材来源。

```sh
bun run ai-distill project materials policy --project "$PROJECT" --json
bun run ai-distill library bundle templates --json
bun run ai-distill library bundle inspect --packages "$IDS" --project "$PROJECT" --json
```

按 `candidates[].package_id` 和 `resolved_source` 的 `revision_id`、`extraction_job_id` 锁定当前文件版本与原文提取任务。仅选择完整提取的独立基础包。含 `declared_redacted` 文件、与已声明脱敏文件字节相同、仅有直通导览、提取复用链断裂、已是组合包或无法取得未脱敏原文的来源均排除并说明原因。检查同名文书时核实原始身份，禁止据同名推定实体相同。

先取文档目录，再按 `items[].file_id` 并行读取每件的 `items[].pages`。不传 `--file` 只返回元数据。逐件核对原始主体、适用日期、单位、签章、更正与附件。正文缺失时按授权回查原件，仍无法判断就换包或报告缺证。

```sh
bun run ai-distill library documents show --revision "$REV" --extraction-job "$EXTRACT" --json
bun run ai-distill library documents show --revision "$REV" --extraction-job "$EXTRACT" --file "$FILE_ID" --json
```

**本地原件目录**。仅在指定范围内打开实际文件，确认来源未脱敏，按原始业务归卷。仅有脱敏副本、来源不明或无权使用时排除。该路径支持逐件选择，输出为本地候选副本。若要在系统创建正式组合，须先有获准入库且提取成功的独立基础包，再按库内流程组合。

项目禁止组合或成员已占用时换包或报告原因。Work 法律全场景和 ALE 专家出题固定一包一题。豆包高经济价值及返修默认禁用组合，初牛和阿里 ALE 默认允许。不得改策略、重导入或改走本地目录来规避限制。

## 3　写方案

确认同一岗位、决策时点、可用资源与业务依据。各卷原本独立，只在获准的共同委托下联系。严禁虚构关联、倒填决定条件或拿不同时点的资料替作当时已知事实。对每组试算一次，查清最有可能改变选择的分歧。冲突未决时说明可以成立的条件分支。

把下例改写成私有 `plan.json`。一批多个方案放进同一个 `bundles`。以下采购材料为本地模拟示例。

```json
{
  "bundles": [{
    "name": "到厂报价比较",
    "target_level": "L3",
    "level_basis": "采购单要求按到厂总价择一。两家报价的运费范围不同，统一后才可比较。",
    "blueprint": {
      "unifying_role": "采购负责人",
      "business_scenario": "确定本次交货的供应商",
      "shared_constraint": "采购单要求在满足交期的方案中按到厂总价择一",
      "cross_pack_coupling": "两家供应商占用同一订单，报价范围和交付能力共同决定选择"
    },
    "members": [
      {"member_label":"甲","member_role":"确认报价覆盖范围","evidence":"甲报价第2行及运输条款第3条","files":["甲/报价.pdf","甲/运输条款.pdf"]},
      {"member_label":"乙","member_role":"确认交期和费用","evidence":"乙报价单费用栏和交货日","files":["乙/报价.pdf"]},
      {"member_label":"买方","member_role":"确认决策条件","evidence":"采购单交期与定标条款","files":["采购单.pdf"]}
    ]
  }]
}
```

库内每组引用 2–12 个完整基础包。将上例中每个成员的 `files` 换为该成员的三个实际 UUID，如下。不得传 `redaction_id`、`preparation_id` 或 `alias_overrides`。禁止为凑成员数把一件拆成多包。

```json
{
  "member_label": "甲",
  "member_role": "确认报价覆盖范围",
  "evidence": "甲报价第2行及运输条款第3条",
  "package_id": "基础包 UUID",
  "revision_id": "基础包当前版本 UUID",
  "extraction_job_id": "同版原文提取任务 UUID"
}
```

`evidence` 记录页段、表格位置与证据作用，`level_basis` 记录选档理由、替换或删除成员的影响、未决条件。两者仅存私有清单。名称、标签、蓝图、成员称谓和角色使用中性表述，避免在脱敏正文之外暴露原名、映射、参考答案或内审意见。

## 4　生成候选，按授权保存组合材料包

按来源选一条命令，输出路径须为已存在父目录下的新目录，放在来源根之外。通用选材与命令说明见[CLI](../../cli/README.md#bundle-compose)。

```sh
bun run ai-distill library bundle compose --file "$PLAN" --source-dir "$ROOT" --out-dir "$OUT" --json
bun run ai-distill library bundle compose --file "$PLAN" --project "$PROJECT" --out-dir "$OUT" --json
bun run ai-distill library bundle compose --file "$PLAN" --out-dir "$OUT" --json
```

1. 回读 `index.json` 和逐包 `manifest.json`。本地打开 `materials/附件N/` 中的副本，复核版本、来源、完整性、文件名与可见范围。库内核对 `create.json`、冲突明细与实际选定来源。若来源漂移，重读新版本并重新判断。保留旧版，重组使用新目录。
2. 用实际材料回答“删掉哪一件会让哪个判断失去依据，换一种可信解释会影响什么”。按同一库存做多档备选时标出重复成员和互斥组。只有长篇重复、各写一份摘要或仅靠凑文件数的组合退回。
3. 逐组交付名称、目标、成员、证据定位、共同决定、选档理由、缺口、互斥关系和可点击路径。列明未采用的重要来源及原因。代码只检查结构、路径、版本、权限和文件事实。不得按字数、页数、估算 Token 或打分脚本断言档位。
4. 获准保存时按组运行下列命令。用创建回执的 `data.id` 作为 `BUNDLE`，断连先按原 ID 或原文件中的请求键对账。确认成员顺序、三个来源 ID、目标、蓝图和整包版本。用 `library bundle list` 查询组合，`library package list` 查询基础包。到材料库的「组合材料包」页 `/materials?view=bundles` 核对记录。全局创建不占用期次。

```sh
bun run ai-distill library bundle create --file "$OUT/001/create.json" --json
bun run ai-distill library bundle show --bundle "$BUNDLE" --json
```

只交付候选或仅创建时在此停止。私有清单、组包方案和创建请求禁止混入作答附件。

## 5　组合后整包化名与加载

已获脱敏和相应模型调用授权时，从 `bundle show` 的 `data.source_revision_id` 和 `data.source_extraction_job_id` 取整包身份。两者缺失时停止，历史组合仅按原有记录兼容读取，切勿拿成员版本替代。核对 `data.execution_target`，服务端原件使用 `--target server` 和获准的 API 设置。以下为本机示例，先记录独立的请求键和实时槽位，再按[满槽派发规则](../../skill/SKILL.md)提交。

```sh
bun run ai-distill queue show --json
bun run ai-distill library job start --kind redact --revision "$BUNDLE_REV" --extraction-job "$BUNDLE_EXTRACT" --target local --request-key "$KEY" --json
bun run ai-distill library job wait --job "$JOB" --timeout 1h --json
bun run ai-distill library bundle show --bundle "$BUNDLE" --json
```

`JOB` 取启动回执的 `data.id`。等待超时按原任务继续查询。任务 `succeeded` 后回读 `data.bundle_redaction_id`，用 `library redaction show --redaction "$RED" --metadata-only --json` 对照整包提取、版本和脱敏任务，再取整包正文检查跨卷身份一致性。命中同版已有结果时核对复用身份；版本不一致先对账，禁止用任一基础包的脱敏结果补位。

只有明确要求加载或出题时才按[期次流程](../../cli/README.md)继续。旧组合仅保留既有引用，新增加载须从原文重新组包。`aliases` 期次加载时固定整包化名版本，`original` 期次加载整包原文。**材料整理（`prepare` / `require_prepared`）当前已暂时废弃（全环境默认关闭），整包脱敏后直接加载建题与导出 DOCX/PDF。**加载登记所有基础包永久占用，建题后复核冻结附件。

## 6　归档与永久删除

先按明确指定的组合 ID 运行 `bundle show`，读取当前 `lock_version`。根据用户指令只执行一个动作。

| 动作 | CLI 命令 |
|---|---|
| 可恢复归档 | `bun run ai-distill library bundle archive --bundle "$BUNDLE" --version "$VERSION" --json` |
| 恢复归档 | `bun run ai-distill library bundle restore --bundle "$BUNDLE" --version "$VERSION" --json` |
| 永久删除 | `bun run ai-distill library bundle delete --bundle "$BUNDLE" --version "$VERSION" --json` |

永久删除会清理组合及其独立脱敏、整理成果。活动任务、仍在期次加载或已冻结题目引用会阻止删除。基础包及其脱敏记录、主项目永久占用均保留。核对回执的 `id`、`deleted`、`deleted_redactions`，再核对组合列表。如 `cleanup_pending_job_ids` 非空，记录待清理任务 ID、原组合 ID 和原版本，在任务所属执行端按同一参数重放永久删除。列表为空再报告清理完成。归属缺失、目录被共享或存在软链时，先核实归属，保留异常项。历史组合仅移除组合自身引用。
