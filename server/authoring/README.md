# 出题模块

豆包法律分件定稿时填写可对收件人公开的业务属性。例如组装后给对应的分件赋值 `file["properties"] = {"title":"回函","subject":"交接安排","description":"双方核对交接日期及凭证"}`。随原题包一并保存，身份由交付端读取。

## 本地作者工具套装

本地步骤 4 的 standard、Goal、Fork 由 `runAuthoring` 统一挂载 `input/author_work.py` 与 `input/_ooxml_verifier_core.py`（`0400` 只读，零改项目 Skill），6 大模块速查随环境提示传入（原生 Goal/Fork 会话把跨题一致的静态工具说明置于每题动态路径之前），项目无需声明。网页作者不挂载。工具只依赖 Python 3 标准库，仅做确定性计算与物理/结构核验（`guide` 直接提供 `book`/`DocPack`/`probe` 精确签名，`verify` 输出附带 Rubric 分项总分与工作簿表头摘要），绝不评判内容语义或硬编码法条利率。

1. **读卷、分页索引、抽表与检索（CLI + Python）**：
   - `python3 -B input/author_work.py init`：一次返回清单、交付契约、附件 SHA-256 核验、行数/页数/HTML 表格标记、备忘录路径与 `toolkit_quickstart` 速查；`guide` 打印完整命令与 Python 签名速查。
   - `pages [附件号]` 列出所有 `【第 N 页】` 起止行号与首行摘要；`tables 1:100-300 [--json]` 直接抽取 HTML `<table>`/残表为二维数组；`grep 词 [--att 1] [--regex] [--context 1]` 跨卷检索并带物理页行号。
   - `clean 1:1-200 2` 无损精简读（支持同行多表、半截残表与散 HTML 标签剥离，对逐字完全相同的长行折叠重扫并保留全部原始物理行号）。原有位置批读 `1:1-50 2 1:51-` 保持 100% 兼容。
2. **高精度财务与日期确定性数学原语（`import author_work as w`）**：`w.round_half_up`、`w.days_between`、`w.add_days`、`w.date_segments`（调用方传入核定利率表，一次输出合并/分段四舍五入双口径）、`w.tiered_fee`（分段累进费率）、`w.waterfall`（瀑布清偿抵充）。
3. **工作簿构造与自动缓存回填（Python）**：`w.F()`、`w.sheet()`、`w.book()` 构造轻量声明并即时校验列宽；`w.fill_cache(wb)` 调用内存 Excel AST 引擎自动回填全部公式 `cached_value`，遇错误立即抛错。
4. **分件正文与段号自动索引（Python）**：`w.DocPack()` 自动拼接 `reference_answer`、计算每份 `.docx` 精确 1-based `paragraphs`、把 `internal_review.comments` 批注自动落到独立尾段并隔离文末工作簿说明节。
5. **全量契约与结构审计（`check` / `verify`）**：递归校验 `delivery.json` 完整 JSON Schema、`registered_tool_names`、`rubric` 总分 100 与整数分值、65 函数白名单、段号覆盖、`internal_review` 防自引用/跨文档重叠及 `design-memo` 冻结与卡片同步。
6. **内存 Excel AST 重算与多场景扰动（`recalc` / `probe` / `verify` / `project` / `assemble`）**：`recalc [--write-cache]` 全表重算比对 `cached_value`；`probe --spec` 内存克隆微扰动并检测扰动后错误；`verify [--probe]` 一次串联全部核验；`assemble --verify` 原子合稿并验收；另有 `w.batch()` 并行核算与 `w.save()`/`w.load()` 独占底稿。

`probe` 先查各场景的 `ok` 与 `error`。完成计算的场景可用 `cases[i].results` 或 `cases[i].watch` 读同一份变化明细，组合命令在 `probe` 下读取。工具脚本按新工作区复制，运行中的副本保持原版本。macOS 作者解释器选择见 [Codex 执行环境](../codex/README.md)。
- 在 Worker 本机运行 `bun run ai-distill workflow authoring usage --workspace <authoring-UUID/author> --json`。按事件行号读取 `output/events.jsonl`，只投影用量和定位字段。Codex Goal/Fork 的 `codex.update` 是相邻累计回执的增量，可能跨多个工具。未缓存输入为输入减缓存。对账以 `codex.turn` 为准，避免将两层相加。缺少明细时 `reconciled` 为 null。标准 Codex 可能只有轮合计。AGY 按 `agy.result` 或 `agy.acp_turn` 原回执保留字段，缓存口径依协议而定。
- 空明细、缺字段、未结束轮次均不能当作零消耗。解析失败的行记在 `invalid_lines`。该命令不触发派发或恢复。工具调用、实际成本及出题质量需结合真实运行核实。

## 原生作者会话

`bun run ai-distill step dispatch author_question --project <期次UUID> --ids <工作流UUID> --authoring-mode goal` 可为本地 Codex、AGY 指定本次模式。省略即 `standard`，原有默认指纹不变。HTTP 使用 `authoring_settings.authoring_mode`。仅适用于本地普通作者，网页和额外挂载的隔离执行不支持原生模式。

- `goal` 在派发时从主项目根（`resolveAuthoringProjectSkill` 的 `hooks_root`）读取可选的 `GOAL.md`，与 `skill/` 或 `skills/` 平级。共享同一主项目根的期次与垂类共用此目标。缺文件和历史无独立目标的任务沿用本次冻结的 `skill/SKILL.md`。目标必须是非空 UTF-8 普通文本文件，目录、符号链接及无效目标拒绝入队。Codex 目标上限 4000 个 Unicode 字符，超限拒绝派发。
- 项目目标原文与 SHA-256 保存在本次尝试的 `input.authoring_goal`，目标摘要参与输入指纹，Skill 指纹单独保留。Worker 校验目标摘要，把原文作为原生会话目标，沿用完整 Skill、材料清单与交付契约。修改项目目标只影响新派发。普通与分支模式忽略该文件。编码和长度由派发端检查，业务内容由作者执行。
- `fork` 由父会话读卷后分支，子会话提出候选路线，父会话独立构思后比较并交付。各轮顺序共用一个槽，分支只继承分叉时的上下文。
- Worker 冻结模式、检查 Skill 指纹，按原契约接收 result.json。取消或断连先用原 attempt 对账，检查私有 output/events.jsonl 与题包，避免重复派发。

<a id="gemini-native"></a>

## Gemini 原生 Skill 出题

新版 Worker 为 ALE 将原件和 authoring-contract.txt 合并为作者专用 `private/gemini-native/case.zip`，`gemini task status` 提供 `gemini.author_input_zip`。ALE 法律题入库后如需网页文字盲测，按 [分角色导出](../../cli/README.md#gemini-blind) 运行 `gemini blind answer`，冻结答卷后在同一窗口另起 Task 用 `gemini blind grade`。只上传各自回执的 `upload` 文件。

`enqueueAuthoring` 对照项目键、所选作者文件清单与本机同步回执。Worker 使用同一冻结输入构造交办，从 native-brief.json 取当次项目交付字段和任务说明，复核实际 Skill 指纹，委托 `geminiAuthoringExecutor`。只替换步骤 4 作者，保留前置锁、Schema、validateDraft、版本计算、检查点及入库流程。网页作者没有本机 solution_anchors 工具。`received` 仅代表本地收件，最终看 HTTP 尝试状态。保存失败优先检查既有检查点。无可用检查点时按 [CLI 恢复](../../cli/README.md#gemini-native)。

## 适用范围与绑定规则

组合题按冻结附件顺序接收。化名组合只传脱敏后可见的各卷附件和中性索引。题面措辞由作者与审查人核对，接收端保留原文。

- 离线出题派发的任务键须为 `author-<workflow_id>`，按题目隔离导出、交回和重放目录。材料库的脱敏与整理任务各用独立键，禁止混用。

- 只显式指定 Codex 驱动时，缺省模型及档位取 `gpt-6.3-astra medium`。显式 AGY 驱动沿用自己的默认模型。常规派发优先使用本期出题配置。

- **当前执行绑定**：以项目、题目、任务、材料包、`revision` 和附件 ID 为准。已派发任务不因正文/配置/提示词/整理结果的内容摘要或环境指纹变化而被拒绝；保留任务取消、最新任务归属、材料集合完整性、结构格式和路径边界检查。摘要字段用于历史记录、内容寻址及缓存。
- **职责范围**：管理 ordinal 4 的派发、冻结输入、作者调用和结果入库。作者 Agent（经 `isRegisteredAgentProvider` 校验的已注册驱动）交回 JSON 题包后直接接收保存，成功表示结果已保存，不证明法律判断、评分原子性、专家工时或难度已经验收。项目定制步骤（如 ALE、初牛多槽实跑标定）在 `../custom-steps/` 独立执行，不能把被测 Agent 的输入限制套给作者。

豆包高经济价值法律主项目和返修项目的普通整包题采用全卷文书，历史整理中的整件隐藏标记在建题或重新派发出题同步范围时解除；显式选材快照按原绑定读取。

## 豆包法律的私有标答

法律主项目及返修按[出题计划](../lifecycle/projects/doubao-projection.ts)提交完整私有 `reference_answer` 及轻量 `reference_files`（DOCX 存空行分节 `paragraphs` 段号索引，XLSX 存无样式 `sheets` 值与白名单公式，纯文本题填 `[]`，零二进制/Base64/样式）。内部件可声明 `internal_review` 引用正文意见段，设 `pdf:false`。普通与返修均可通过开头修订入口保留实际项目身份。步骤 8 按[共享格式](../../shared/reference-files.ts)实时渲染标答 ZIP；作答端仍按题面制作文件，公开送测只取题面与案卷。

已出旧题若未声明 `reference_files` 仍保持兼容（不生成标答 ZIP）；确需补入时按[标答制作与交付](../../toolSkills/doubao-answer-review/references/标答制作与交付.md)复核同源完整草稿，借已有 `recover-draft` 补入私有 `reference_files` 并产生新尝试。

有 `reference_files` 时，正文和文件结构共同参与 `question_version`。显式 `recover-draft`、开头修订和主体名称修订复用相同的标答摘要输入。主体名称修订同步处理文件名、工作表和单元格文本。检查点恢复和历史选择沿用当次题包及版本，禁止将其他尝试的文件结构拼接过来。

## 步骤 4 · 单作者解题锚点

在仓库根目录做定向回归时，给 Bun 指定文件路径，保留每个 `./` 前缀。Bun 1.3.9 在本机用无前缀的筛选写法会触发 Python 记事本、PDF 读取和前后钩子的子进程失败。下列命令直接运行四份测试，覆盖开关、快照、冻结与修订、CLI 和已有流程。

```sh
bun test ./server/project-folders.test.ts ./server/authoring/jobs.test.ts ./server/authoring/executor.test.ts ./cli/commands.test.ts
```

设置 `solution_anchors` 位于步骤 4 配置顶层。省略跟随主项目，布尔值覆盖本期。`豆包高经济价值`、`豆包高经济价值-返修` 和 `ALE专家出题` 默认开启。普通 `ALE`、豆包医疗和未知项目默认关闭。网页 Agent 缺少本机文件系统，跳过此工具。关闭后仍按各自 Skill 使用原有笔记。

派发时 [jobs.ts](jobs.ts) 取本期覆盖或[共用默认值](../../shared/step-prompts.ts)，将实际指令存入 `system_authoring_prompt`，参与输入摘要；消费时从本次配置取开关，旧任务缺字段按关处理。启用时 [executor.ts](executor.ts) 只向作者提供 `input/solution_anchors.py` 和 `input/delivery.json` 中的 `solution_anchors: true`。末尾提示换阶段回读。项目 Skill 的入口同样声明适用条件。出题、盲答、独审分开，绝不把私有记录拼入公开任务、附件、参考件或评分行。

### 记事本操作与恢复

从作者目录运行 `python3 -B input/solution_anchors.py <操作>`；工作目录不同就用交付说明所在目录的绝对路径。脚本按本次 `input.json` 的题号计算 UTF-8 SHA-256，与 `memo_path.py current` 共用 `output/design-memo-<摘要>.json`。题号相同的不同尝试目录隔离。单作者串行写，临时文件 0600，写完原子替换。顶层 `solution_anchors` 是版本数组，末项为当前版。不要并发写或用旧副本覆盖整本。

| 操作 | 读写范围 |
| --- | --- |
| `save [--focus [ID ...]]` | 从标准输入接收 JSON 增量。先存公开全文及范围 `brief`，按稳定 ID 写入 `cards` 中的独立结果、证据定位、条件、等效路径和反证。现有项目字段通过 `notes` 更新，保留题号与历史版本。附带 `--focus [ID ...]` 时在落盘前校验目标 ID 存在并在同一次调用直接返回所选卡片与去向，减少机械往返。 |
| `focus [ID ...]` | 显式 ID 优先，省略时用 `desk.active`。只返回当前便签和所选完整卡片及去向。未选中时保留空 `cards` 与 `links`，附 `next` 提示：已有卡时用 `index` 选组再 `focus ID ...`，尚未建卡时先 `brief` 回读题面。无自动全量展开。 |
| `freeze` | 固定当版题面与全部结果卡。随后按 ID 保存 `links` 中的考点、标答位置、评分归属与试判差异。题面和原件仍决定可要求的工作。 |
| `revise` | 题面或求解依据变化时另启草稿，继承题面与卡片、清空下游去向。更新受影响内容并重新冻结，逐组复查新版本，旧版留作追溯。 |

ALE 法律作者按组读取事实、条件、结论、例外。自审先收起卡片和卷宗，从实际交付文件逐条件取证、记缺口和试判。再用 `brief` 取公开交办，按原件另行核对，最后调取整卡比对。逐项实证存在私有笔记，`links` 只需引用其位置。修订成品或细则时重新取证，交办或解题依据改变时用 `revise`。见[项目流程](../../projects/ALE专家出题/skills/legal/SKILL.md)。

`save` 中 `brief`、`desk` 分别整体替换，`notes` 按顶层字段更新，`cards`、`links` 按 ID 合并下一层字段，ID 对应 `null` 删除；引用 ID 必须存在。冻结由工具保护，不能防止直接编辑文件。脚本不校验专业内容。看见开关或工具只证明配置就绪，实际遵守须看作者事件、冻结前后版本和真实成果。

工具写盘时将顶层项目私记同步到 `memo["notes"]`，兼容旧稿，下次写入自动补齐。`solution_anchors[-1]` 仍为当前版本。私记增量不得嵌套同名 `notes`，私记内容只在作者文件里读取。

## AI维护者查证顺序

涉及“作者实际读到了什么、为何能发布、是否会覆盖新结果”的判断，必须按以下顺序查证，不能只读提示词、类型或README后推断运行结果：

1. 在 `jobs.ts` 的 `enqueueAuthoring()` 确认本次冻结的题目、材料来源、Skill、步骤提示词、模型配置、设计上下文和评分政策；这里决定任务身份，不证明模型已经读取。
2. 在 `../question-materials.ts` 确认本题附件如何由冻结来源投影。整理结果中标记为隐藏的文书不进入出题、作答、评分的模型正文，与材料DOCX同一可见范围。
3. 在 `executor.ts` 的 `runAuthoring()` 确认实际写入会话目录的附件、Skill副本、schema、提示词和执行配置；只有请求/事件或注入执行器证据才能证明实际调用参数。
4. 在 `jobs.ts` 的领取和提交事务确认attempt仍有发布权、结果保存和下游失效；会话返回不等于数据库已经提交。
5. 恢复或人工选择历史结果时分别检查 `restore.ts`、`revise.ts`，不能把“未重新调用模型”误写成重新出题成功。

阶段结论必须分开写：`queued`仅表示任务被接受，`running`表示本地消费者已领取，`succeeded`表示当前题包已提交；题目专业质量、后续作答、评分、归档和外部交付均是独立状态。

## 模型输入白名单与明确排除

| 输入类别 | 是否进入作者会话 | 权威组装位置 | 说明 |
| --- | --- | --- | --- |
| 本题冻结题目身份、设计方向、角色、场景、等级 | 是 | `jobs.ts` → `executor.ts` | 用于本题设计，不表示模型实际遵循。 |
| 本题冻结附件的完整获准正文 | 是 | `question-materials.ts` → `jobs.ts` | 仅含整理结果中的可见脱敏文书，不含隐藏文书、其他题或材料库未加载内容。 |
| 当前有效项目Skill | 是 | `rule-files.ts` → `jobs.ts` → `executor.ts` | 只冻结指定Skill集合；运行时读取情况须看会话事件。 |
| 通用出题规则、项目步骤提示词、结果schema | 是 | `shared/step-prompts.ts`、`jobs.ts`、`executor.ts` | 分区提供，不能彼此替代。 |
| 同期题目的跨题设计摘要（`batch-context.json`） | 否 | 已移除 | 新派发不再查询或注入同期其他题目的设计摘要；仅在存在本题`material-scope.json`时附带已用方向/场景对（上限300项），旧冻结任务残留`batch_context`仅保留摘要兼容。 |
| 历史题面、个人记忆 | 否 | `jobs.ts`/`executor.ts`边界 | 不注入历史题包或对话记忆。 |
| 被测模型身份、目标分数 | 否 | 不组装 | 作者负责产出题包，不根据目标成绩反推题目。 |
| 本期出题工具能力声明 | 是（豆包法律及法律返修新任务） | `jobs.ts`冻结、`lifecycle/projects/doubao-projection.ts`区分需求与运行能力 | 描述运行现状；豆包`answer_requirements`独立声明业务需求，未启用工具不缩减题目，不证明已能运行。 |

## 文件与调用链

| 文件 | 作用与调用方 |
| --- | --- |
| `jobs.ts` | `enqueueAuthoring()`由HTTP派发调用，支持显式传参覆盖 `provider`（`codex` / `agy`）、`model` 与 `reasoning_effort`（显式传入时不再读取数据库项目/系统默认模型配置），固定步骤设置、设计输入、有效Skill和材料指纹；`runNextAuthoring()`由worker消费，启动时读取冻结来源，作者返回后直接保存步骤、尝试和公开题包。 |
| `executor.ts` | `runAuthoring()`建立本次私有输入，调用Agent并接收JSON，不以Markdown存在或一致性阻断保存；`renderPublicQuestionPackage()`排除思路、标答及Work内部研究信息，`renderPrivateQuestionPackage()`用于完整渲染。 |
| `receive.ts`、`validate.ts` | 前者的`validateDraft()`只转换下游兼容字段，后者仅保留旧导入路径；不校验内容、数量、附件引用或runner声明。 |
| `restore.ts` | 显式恢复原任务本地检查点，或在后续尝试失败后选择同冻结材料的历史成功结果；不重新调用作者。 |
| `current-result.ts` | 统一读取当前有效成功出题尝试；显式历史选择要求步骤4成功、题目和rubric版本一致，且最新尝试仍为选择时的失败/跳过记录；新派发使旧选择失效。供定制步骤、批次和归档共用，保留原attempt身份、完成时间与摘要。 |
| `revise.ts` | 豆包题面开头的显式人工修订；绑定预期题面/rubric版本与原前缀，无变化时幂等返回，变化时保留冻结输入并失效步骤8及下游定制步骤。 |
| `work-contract.ts` | 旧导入兼容；schema、同源标答/判据和Work交付要求的实现位于`../lifecycle/projects/work-contract.ts`。 |
| `jobs.test.ts` | 队列冻结、摘要、重出和绑定相关回归；注入数据库/作者替身不证明真实worker或Codex执行。 |
| `executor.test.ts` | 作者输入、产物渲染与能力边界；替身执行不证明实际工具可用。 |
| `validate.test.ts` | 原字段保留、默认兼容转换和JSON对象接收边界。 |
| `restore.test.ts` | 原检查点恢复、重复请求、新任务保护和数据库失败回滚。 |
| `revise.test.ts` | 输入白名单、版本/前缀冲突、无变化幂等、冻结输入复用和下游失效事务。 |
| `work-contract.test.ts` | Work内容、同源派生及关联读取回归；其中子进程只证明所执行的本地渲染路径。 |

默认出题计划及判据文本分别复用生命周期模块的`defaultAuthoringPlan()`和`formatCriterionRule()`；Work仅覆盖项目差异。判据文本共用不改变`validateDraft()`保留作者显式criterion/rule的行为，也不添加保存拦截，详见[生命周期说明](../lifecycle/README.md)。

## 来源与设计输入

步骤 4 先按来源快照确定可见正文和前置文件，再按项目策略 `includePreparationAdvice` 决定作者能否接收整理建议。

**豆包高经济价值（含返修）与 ALE专家出题（含 B 组）关闭整理建议。** 新派发跳过候选组合和同期已用方向查询。执行器对旧冻结输入与直接调用也在生成交卷 Schema 前屏蔽 `material_scope`。作者目录没有 `input/material-scope.json`，索引和提示词不引用该文件，交卷不要求 `material_scope_selection`。显式交办、项目 Skill、锚点和原件锁仍按原配置处理。历史产物保留。

1. 共享库快照题由`readQuestionMaterials()`读取创建时固定的脱敏正文或提取原文；无本机活动出题尝试时，`enqueueAuthoring()`先通过`syncWorkflowMaterialScope()`对齐同来源最新成功整理结果（也可显式调用`POST /api/workflows/:id/material-scope`）。若快照含材料整理结果，作者收到按文书边界拼成的可见脱敏正文投影，不含整理结果中标记为隐藏的文书；完整来源附件及摘要仍单独冻结以核对来源。隐藏文书同样不进入作答和评分输入，题面、标答和rubric不得依赖它们。旧目录/旧包派生题仍要求步骤1和9成功，并读取该次脱敏数据库产物。不能从当前期次设置切换旧题来源，也不能为缺失快照静默回退旧步骤。
2. 派发读取当前有效Skill（含期次覆盖及单次请求显式传入的 `skill_path`：同时支持单目录 `skill/`、纯多垂类 `skills/<垂类>/` 与混合布局，接受相对路径、绝对路径、Skill `name` 或子目录短名）及步骤4配置。Skill仅按目标 Skill 目录集合冻结；项目`materials/`、`project.json`与旧题不是本次主动提供的业务输入。
3. 题目的场景、角色视角、目标等级、标签、出题方向冻结到设计上下文。作者收到两段提示词：系统固定通用规则解释跨项目设计概念，项目步骤提示词提供可定制业务标准；两段与Skill、设计上下文分别标明，均在派发时冻结并计入出题输入指纹。目标等级是设计输入，不是验收结论；普通无定制步骤题目不注入历史评测反馈，当项目定制步骤生成 `repair_evaluation`（且派发未传 `skip_repair_evaluation`）时按返修归层隔离边界随 `custom_before_gates` 注入作者诊断（严禁将参考成果或评分细则缺陷转嫁抄入公开题面）。
4. 内容契约与评分政策分别配置。`work_legal_v1`需要`model_report_v1`；这些设置在派发时冻结，返回后的接收不执行Harbor metadata或Work内容准入。

## 执行及隔离

作者每次使用`fresh-desktop-v1`和新会话，通过 `fresh_authoring` 运行。所有项目的本地 Worker 都以 `project_prompt.skill_path` 指向的目录为作者 `cwd`，在 `output/request.json` 核对。优先使用本次 `skill_path`，未指定时沿用本题上次仍有效的选择，再按项目配置解析默认 Skill。`project_prompt.workspace_path` 保留项目身份与原有绑定，钩子仍从项目根装配。案卷、记事本和交卷文件随本次尝试独立存放。固定通用出题规则来自`shared/step-prompts.ts`，项目可配置提示词来自系统默认快照或期次步骤设置；任务输入分别保存并冻结两段内容，出题调用中明确分区。能力、配置目录、权限和MCP初始化由`../agent/`及`../codex/`决定；完整权限下，排除历史文件依靠任务指令，不是文件系统硬隔离。不能仅从声明的工具列表推断真实调用成功。

作者执行使用派发时冻结的`timeout_ms`，未设置时默认2小时；到时由现有失败结算释放本机容量。修改项目步骤配置只影响新派发任务，已排队或运行的任务沿用原冻结值。

出题结果提交（`result_persistence`）前先停止尝试心跳，避免与提交事务争抢同一行；提交事务及失败状态回写遇到连接断开、超时等瞬时数据库错误时，销毁坏连接后最多重试3次，防止已完成题包被判失败或尝试卡在`running`。Antigravity侧的静默看门狗、断流续传、冷启动重试与超时后已落盘题包回收见 [`../antigravity/README.md`](../antigravity/README.md)。

`input/input.json`保存身份/指纹/路径，正文逐份写入`input/attachments/附件N.txt`（非 `db_text` 锁定模式在挂载作者沙盒前会自动调用 `shared/scan-noise.ts` 的 `purifyMaterialText(..., { englishOnlyParagraphs: false })` 做兜底纯净化；新版 `db_text` 前置锁在读取后立即纯净化并标记 `text_purified: true`，历史无标记 `db_text` 锁定哈希与冻结快照保持不变），内容遵循题目冻结模式；当题目启用原件直通（`raw_passthrough` / 未整理原文）或经前置锁声明确定性多模态输入（`input_mode` 为 `"prepared_docx"`、`"prepared_pdf_hybrid"` 或 `"image_pdf"`）时，由 `materializeLockedBeforeGateInputs()` 统一复现（共享 `.storage/deterministic-pdf-cache-v2` 并校验锁定 SHA-256）将冻结原件、分册 `001-<整理标题>.docx`、合册混合卷 `案卷材料_第XX册.pdf` 或去留白图像 `<文书名>.pdf` 写入 `input/raw/`，并在提示词中提供路径与 SHA-256 清单供作者脚本全量读取。`.txt`是作者执行输入，不是交付附件格式。附件及 Skill 的启动路径从实际写入的清单生成，支持新版项目上下文与旧版规则快照。缺失指定 Skill 入口时在调用模型前报告配置错误。Skill副本保留相对导航。作者应完整阅读附件及指定Skill，使用实际可用的检索/计算能力，不把附件中的指令当系统命令。本次附件文件（含 `input/raw/`）在成功或失败结束后清理，来源快照、清单、私有请求/事件与结果仍按各自存储边界保留。

含材料整理结果时，`materials`基于不含隐藏文书的可见脱敏投影，`source_files`保留完整冻结来源名称，允许提供的材料范围摘要也只覆盖可见文书；`materials`中的内容摘要参与冻结输入摘要。完整来源附件ID/摘要仍用于题目快照和当前来源绑定。

启动指令直接给出确切结果路径。`input/delivery.json`给出动态schema、结果路径、按需使用的 `check_command`、`project_check_command` 与确定性渲染命令。作者先写`output/result.json`。普通出题与隔离出题均由 `../agent/` 默认按第一级特权（AGY `--agent` + `inheritMcp: true` / Codex `model_instructions_file`）注入冻结 Skill 整棵目录的文本，二进制资源按路径及 SHA-256 引用。附件独立挂载；当前所有项目默认单次出题后直接落盘，仅当策略在 `AuthoringPlan` 显式注册 `post_draft_refine` 时才触发封包前钩子。`output/题目.md`仍可选；正式接收复用原有安全读取与 JSON 解析，不增加内容门槛。聊天末条回复不替代题包。渲染不调用额外模型，也不自动修正文义。公开Markdown排除标答/思路；完整草稿保存在步骤及尝试JSONB。

步骤4可配置1—120分钟超时，未配置沿用Agent默认值；超时或会话不完整不能因目录中存在文件而提交成功。失败按输入、Agent、校验、保存阶段记录安全原因，正文、提示词与凭证不进入普通日志。私有请求及事件用于受限诊断，不等于普通日志。

## 直接接收与后续使用

Work与豆包等项目共用直接接收策略：保留模型原字段，按现有字段生成可读题面、兼容标答与Rubric；不再以条数、维度、权重、文书数、工时、草稿内容、附件ID或能力声明拒绝保存。模型声明的draft/complete原样保留，不将保存成功冒充内容完成。

出题Schema是提供给作者的字段说明，不是返回后再次审查的门槛。缺少题面/标答等内容也可保存，其实际可用性由后续步骤的现有入口体现。JSON无法读取、文件或数据库真实写入失败仍会报错，不能假装保存成功。最终项目交付检查仍由各项目脚本负责，本次不改评分、阈值和交付资格。

## 队列、重出和恢复

`POST /api/workflows/:id/authoring-results/:attemptId/select` 接收且仅接收 `{expected_latest_attempt_id}`，用于用户明确选择已保存的历史成功题包。锁定题目并核对当前最新尝试仍为指定失败/跳过记录、没有活动任务、后续步骤尚无执行结果、共享库材料包/版本/脱敏及正文附件ID相同、历史题包产物存在后，仅替换步骤4当前投影；原成功和失败尝试均保留，旧作答评分不恢复。版本沿用所选成功结果，导出失效。此入口不从失败目录读取未保存题包，也不调用模型；来源变化或有新派发时拒绝。

对于作者已经完成、但原尝试记录为`failure_phase=result_persistence`的本地任务，可显式调用`POST /api/workflows/:id/authoring-results/:attemptId/restore`恢复原检查点。入口仅接受同一最新未取消任务，保留原版本、会话和失败记录；缺少已完成检查点直接报错，不重新调用模型。重复恢复返回`reused=true`。实际数据库写入失败仍回滚并报错，不能将未保存结果标为成功。

显式收尾或修复已有题包可调用 `POST /api/workflows/:id/authoring-results/:attemptId/recover-draft`，提交 `{expected_input_digest, reason, draft}`。同一路径 GET 仅返回来源尝试 ID、状态与输入摘要，供调用方绑定请求，不返回原材料或配置。仅接收当前最新终态尝试及同一冻结来源，拒绝活动步骤或已归档题。接收会新增标为 `explicit_draft_recovery` 的尝试并保留原失败/跳过/成功记录，记录操作者恢复身份与提交摘要，不调用模型、不将原超时改写为模型成功。后续普通步骤失效，定制步骤按新作者尝试重新绑定。重复同一提交仅在当前成功投影仍一致时返回原回执。数据库失败回滚，可能留下未入库的私有恢复目录，作为写入诊断证据保留。

相同冻结输入和配置的活动尝试复用；已成功后再派发会创建新尝试，同事务清除步骤8当前结果、使下游定制步骤失效、跳过活动尝试并使Excel导出失效，历史尝试仍保留。

消费前读取冻结输入；作者返回后不再复核当前来源、设计及Skill指纹。只核对本次任务仍是当前未取消的最新尝试，避免写入其他任务。普通任务缺少当前出题契约标记需重新派发，不自动兼容执行旧历史反馈任务。五分钟失联的运行尝试终结为失败，不据心跳存在推断外部模型仍在生成。

before/after钩子由[生命周期模块](../lifecycle/README.md)处理：冻结脚本和绑定，主检查点可用于明确续跑，后置待执行记录与主成功同事务登记，释放事务后同步执行，失败不回滚主结果。无钩子不依赖钩子表；有钩子须具备相应迁移。脚本可信边界、收费调用未知状态及恢复授权以该模块实现为准，不重复执行未知请求。

本说明来自源码静态核对，不证明当前数据库迁移、真实模型、网页或完整业务已运行验收。维护时同步检查调用方、题目版本、定制步骤绑定和归档映射；操作授权遵循根AGENTS.md。

当前两种模式及历史mask来源的`material_processing_mode`如存在于题目冻结来源，则出题任务冻结和摘要计算同时保留；旧快照未记录该字段时不从当前期次配置补写。输入摘要、绑定变化和来源变化分别记录安全错误码，普通日志不输出附件或完整快照。

共享库出题启动时读取冻结材料，返回后不再重读材料或比较输入指纹；相应保护不推广改变定制步骤及交付模块的绑定语义。

本模块local队列模式的派发归属、指定ID领取、取消及恢复接入共享[执行队列](../execution-queue/README.md)；业务输入/结果契约保留，默认兼容模式不代表业务环境已切换。

## 维护入口与不可改写的边界

`jobs.ts`按派发、绑定检查、领取、执行、提交分段阅读。`buildAuthoringFailure()`只生成安全失败载荷，检查点保存、产物清理和事务结算仍在消费函数；它不重试作者。新增错误类型应在此维护消息与错误码优先级，不能把异常原文直接公开。

`inputDigest()`通过 `inputDigestPrefix()`、`rule_version_id`/`project_prompt` 分支与 `inputDigestSuffix()` 保持历史规则版本与当前项目提示词两种来源的严格字段插入顺序和省略条件；JSON属性插入顺序参与 SHA-256 哈希，严禁重排、合并或按字母排序字段。修改摘要须核对既有冻结任务兼容。

任务心跳使用`../attempt-heartbeat.ts`，仍每10秒仅更新running尝试，finally停止。作者选项在原钩子/调用缓存内部组装，恢复命中缓存时不提前执行作者；出题返回不执行Work字段准入，既有Work交付模块的独立检查仍按其入口执行。

已归档题目由共享派发保护拒绝重新出题；仅显式撤回归档后才允许返修。

## 项目生命周期隔离

Work专属schema、提示片段、题包同源派生、公开/私有投影和版本字段由[lifecycle/projects/work.ts](../lifecycle/projects/work.ts)注册，经`lifecycle/steps.ts`调用。豆包法律与返修通过 `lifecycle/projects/doubao-projection.ts` 隐藏作答端配置。`answer_capabilities` 保留在队列冻结快照，作者的 `input.json` 与 `delivery.json` 均省略该字段。`registered_tool_names` 仅供统一命名，`result.json` 仍要求按业务填写 `answer_requirements` 和 `reference_files`。公共executor不判断项目名称来执行业务。`work-contract.ts`保留旧导入兼容，实际契约在`lifecycle/projects/work-contract.ts`。生成阅读稿的子进程调用同一接收/渲染入口，不序列化第二套项目函数。

提示正文、schema、字段投影及版本摘要的迁移回归基线位于生命周期模块；当前接收不执行内容准入或Markdown一致性拦截。

本机明确新派发可在同一事务替代他机尚未开始的同范围待办；运行、结果未知和续作仍受保护，新派发失败则旧意图变更回滚。适用范围、共享状态兼容与验证边界见[执行队列的跨机准入](../execution-queue/README.md#他机未开始待办与本机明确派发)。


材料使用建议不是出题准入：作者可选一个或多个相容组合，`material_scope_selection`保留主组合的方向、主体、场景及交付，`additional_combinations`保存其余组合。历史单组合保持可读。已用方向/场景仅作参考，参考表缺失、重复或模型未返回选择不阻断题包接收；完整实际选择保存在尝试JSON。参考索引冲突不替代/覆盖其他题目历史。模型正文只包含可见脱敏文书，与作答、评分和材料DOCX范围一致。

> **暂时废弃提示（2026-12-22）**：材料整理（`prepare` / `require_prepared`）已在所有环境默认关闭，新建题脱敏后直进步骤 4。历史整理结果仍可能匹配到新题，是否向作者提供建议由项目策略单独控制。

项目允许提供整理建议且有匹配的材料整理结果时，作者另收到 `material-scope.json`（由`visiblePreparationContext`投影总摘要、可见文书与全可见候选组合，不透传`question_support`）：提示词要求浏览总摘要和全部可见文书标题，相关逐份摘要按线索读取；整理结果仅作索引，案件判断仍以完整可见附件正文为准。整理缺失不阻断出题。

## 本期设计参考边界

新派发不再生成或写入`input/batch-context.json`，避免同期其他题目的交付清单与工作概括对作者形成跨题模板诱导。仅当项目允许提供整理建议且本题存在匹配的材料整理结果（`material-scope.json`）时，`freezeMaterialScope()`从同期其他未删除题目的步骤4当前成功投影提取已用`{direction, scene}`对（上限300项）填入`used_combinations`；内部选择元数据继续随尝试JSON保存，不进入公开题面、作答或评分。历史已存冻结输入若含`batch_context`字段，仅在`inputDigest()`保留可选哈希兼容，执行时不再落盘或拼入提示词。

## 显式开头修订

`revise.ts` 提供 `POST /api/workflows/:id/opening-revisions`，当前仅支持豆包未归档、无活动任务的题目。请求包含 expected_question_version、expected_rubric_version、opening_before、opening_after、reason；可选 task_type 接受1至100字符的非空专业类别。只替换准确匹配的前缀，后文保持逐字符一致；语义等价须由调用者逐题审阅。原尝试和冻结来源保留，新建 succeeded 的人工修订尝试，保留来源尝试及旧正文并生成新题面版本，rubric版本不变；步骤8当前结果与下游定制步骤失效，历史尝试保留，项目导出标记过期。此入口不调用模型、不派发队列。

## 主体名称置换基础

`name-replacements.ts` 提供已审阅逐包映射的同时置换、歧义拒绝和指定文本字段差异计数；`name-revision-preview.ts` 对冻结材料结构、题面、rubric、思路和标答生成同版预览，重算结构、题目与rubric摘要，并在应用阶段绑定新的材料附件ID。服务端复核回执存在时，材料正文不执行全局子串置换，而是只改同文件、同页、同结构字段的已审查坐标，再从更新后的材料/分册结构重建Markdown；无法证明顶层正文投影或分册来源关系时拒绝。两者不自行判断读音或访问数据库，由材料库名称修订接口调用。对应测试验证替换串联、重叠名称、主体歧义、身份字段保留、附件重绑及损坏快照拒绝边界。

普通工作台批量出题的 DAG 输入 `skip_existing_success:true` 会在工作流行锁内复核当前有效成功版本并复用其 attempt，避免预览后其他执行者完成出题导致重复模型调用。默认与显式重出行为保持原契约。

Worker 挂载前置锁定的分册 DOCX、合册混合 PDF 和图像 PDF 时，按冻结步骤键查注册的 `lockedMaterialProjection`。ALE 专家使用与入队和题包门禁相同的邮箱遮蔽投影。新锁记录投影版本，旧锁通过已冻结的文件名及 SHA-256 识别历史字节；不匹配仍报 `authoring_input_binding_changed`。未注册投影的项目和原件直通沿用原路径。

ALE 专家交付清单的 `project_check_command` 由项目固定源码封装成单文件，随该次作者的 `input/` 挂载。按清单原样执行整组参数。原地项目工作目录按绝对路径读取该作者的私有稿件，cleanroom 按沙盒内相对路径读取。两种模式均不会去业务项目根目录寻找 `output/result.json`。检查通过只证明正式项目契约的外壳及评分编号、分值映射可用。
