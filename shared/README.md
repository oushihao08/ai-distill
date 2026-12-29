<!-- 文件职责：说明前后端共用的步骤身份、类型契约及其兼容要求。 -->
# 共享契约与步骤注册表

豆包法律分件可带 `reference_files[].properties`，严格限定 `title`、`subject`、`description` 三个非空单行值。与 `internal_review` 可并存。历史分件省略整个对象时仍可读取。

<a id="gemini-native"></a>

## Gemini 原生 Skill 出题

`web-agent.ts` 的 `mode: 'gemini-native'` 仅配 `provider: 'gemini'`，限定步骤 4。禁止同时指定 thinking、model_label 或离线 task。见 [CLI](../cli/README.md#gemini-native)。

供前后端使用的轻量类型与步骤身份定义，不执行数据库查询或模型调用。

| 文件 | 职责 |
| --- | --- |
| `reference-files.ts` | 项目共用的私有标答 JSON 契约，正文按段复用、工作表按列序保留值和显式公式（`cached_value` 支持实算数值、文本、布尔或 `null` 离线缓存，拦截 Excel 错误字面量），PDF 只存导出选项。`parseReferenceFiles` 校验名称、段号、矩阵和公式边界。`reviewReferenceFilesSchema` 供豆包法律及返修选择内部审改件，校验意见段、定位和印本互斥。 |
| `reference-files.test.ts` | 验证标答工作簿公式数值、文本（`t="str"`）、布尔（`t="b"`）与 `null` 离线缓存生成，以及公式错误码、控制字符与超长缓存拦截。 |
| `agent-defaults.ts` | 服务端、工作台和本机脚本的初始模型与推理档位 |
| `material-filenames.ts` | DOCX导出和飞书DOCX/PDF交付共用名称净化；去掉历史摘要/UUID片段，同名以顺序号消歧，不修改来源摘要与正文 |
| `material-paragraph-filter.ts` | 材料入库与材料DOCX导出共用的整段英文过滤；清理完整纯英文句和至少八词、含小写字母的纯英文OCR截断段（允许词间斜杠如 `figures/diagrams`，排除 `\t` 分隔表头、URL、首尾斜杠路径、末尾缩写如 `Co.`/`Ltd.`/`No.`、连续首字母缩写如 `H.H.`，且优先在句末标点判断前保护公司/机构/国名/官方双语证照术语，以及首词后 Title-Case 占比 ≥40% 的英文抬头）；保留全大写标题、网址、邮箱、编号、单位和中英混排，表格逐单元格处理 |
| `step-prompts.ts` | 步骤 4 的主项目锚点缺省值和单作者私有记事本操作指令，由派发端绑定。`types.ts` 的 `ProjectStage.config.solution_anchors` 为可选布尔值，省略继承，false 显式关闭。 |
| `workflow-config.ts` | 项目阶段扩展配置及旧钩子声明的结构校验（历史 async 兼容读取，新执行统一同步）；缺省不添加字段，不解释业务规则。钩子执行由 server/lifecycle 统一接入，启用所需表仍需按环境核实 |
| `types.ts` | 项目材料模式、材料包／派生题目身份、材料、步骤、执行尝试与 API 返回类型，含跨项目成果库摘要 |
| `material-library.ts` | 独立材料库、项目加载关系、材料任务状态和题目材料来源（兼容单包与 `bundle_id` 组合包）的 DTO；不替代旧材料类型 |
| `material-load-policy.ts` | 项目级材料加载准入策略（`MaterialLoadPolicy`）契约、主项目默认规则（豆包要求 `prepared`，Work 禁组合，初牛/ALE 允许组合）及按实时处理模式推导有效准入阶段的纯函数 |
| `material-bundle.ts` | 基础包原文提取身份、组合包独立版本与整包化名状态、期次固定结果、材料标注到建题档位的映射、作者可见蓝图及历史组合化名覆盖兼容 |
| `material-markup.ts` | 材料文本去HTML/XML标签、多层实体及文字转义的精确编辑；保留标签内正文、法规名称、比较符号、URL 参数（如 `&lt=2`）与未知 `&name;` 实体（如 `Tom&Jerry;`），避开 `\times`/`\tag`/`\text`/`\neq`/`\right` 等 LaTeX 命令、含其他命令的 `$`/`$$` 公式区间（含 `$5\% \sim 10\%$`，仅脱简单百分号/角度壳并单轮还原）与 `\\` 换行，不处理DOCX |
| `material-preparation.ts` | CLI与服务端共用的精确编辑、分册范围和完整覆盖校验；不判断主体或法律内容，不访问数据库 |
| `step-prompts.ts` | 脱敏与出题的系统提示词；出题另提供固定通用规则，作者任务单独冻结该规则与项目可配置提示词 |
| `step-registry.ts` | 步骤 key、持久化 ordinal、可见 position、默认启用项与脱敏默认提示词 |
| `web-agent.ts` | 网页 Agent（DeepSeek/Gemini）通道的提供方枚举、冻结配置校验 `validateWebAgentSettings()` 与独立槽位上限 |
| `step-registry.test.ts` | legacy、library_v1及旧材料包的可见步骤身份兼容 |
| `agent-text-material-plan.test.ts` | 新ID文本字段归属、原ID复用、空行/合并单元格、跨文件隔离及非法返回ID边界；不调用模型/数据库 |

`web/src/types/api.ts` 转出共享类型；后端材料接收、项目步骤汇总和执行器使用注册表。新增步骤应定义独立持久化身份，不重编号历史尝试。ordinal 2 仍用于旧目录流程的 PDF/DOCX 内部提取；3（旧规则绑定）保留历史兼容；可见步骤为 ordinal 1（入库）、9（脱敏）、4（出题）、8（交付归档），界面位置为 1 至 4。

类型声明不代替服务端运行时校验；修改字段须检查 Hono 返回值、前端消费者和已有任务快照。页面状态名、步骤顺序与数据库序号是不同概念。

`CreateLibraryQuestionRequest.copy_originals` 在脱敏来源中缺省为不复制原件，按正文和结构建题并在私有快照标记未复制原件；显式true才保存原始二进制副本。原文来源始终复制原件。HTTP创建入口执行校验。

`types.ts` 共用 `ModelApiProvider` / `ModelApiConfig`（含 SiliconFlow），脱敏步骤配置支持嵌套 `api` 配置；`RedactionProgress` 只包含阶段、字段计数、批次与请求计数、期限和耗时统计，不含正文或模型配置；`Step.ready` 与 `Step.ready_reason` 由服务端统一计算并供逐题步骤表展示；`Project.workflow_count` 保留总数，`material_package_count` 与 `question_count` 分别供项目列表展示；`ProjectDetail.workflow_status` 是项目详情首屏共用的轻量步骤状态与已出题标记快照，供步骤摘要和题目表复用；`Project.question_tags` 是本期可选目录，`Workflow.question_tags` 是题目创建时的标签快照，旧 `target_level` 仍可读；项目 `Workflow` 的出题与发布／导出状态用于已出题题目表；`ResultLibraryItem` 包含跨项目已出题题目的来源材料包 ID 与名称；`WorkflowDetail.material_package_questions` 仅在材料包详情列出未删除派生题目的轻量摘要，`source_material_package` 提供派生题目来源标题；新材料库项目显式携带 `material_backend/workspace_path`，新题私有 artifact 的 `attempt_id` 可空并由类型化 `question_material_origin` 绑定；密钥不得进入这些公开类型或配置。

`material-library.ts` 的 job 状态只描述持久化材料任务；`MaterialLibraryPackageSummary.material_uses` 是列表页当前分页的轻量使用账摘要，含主项目、所属期和状态，不含历史事件。排队资源、worker 租约、取消和来源校验由服务端实现，不能仅凭 DTO 推断任务已执行或结果可用于建题。

共享材料库 DTO 中，`MaterialUseRecord` 只承载单条使用关系的当前状态摘要；历史事件由 `MaterialUseEvent` 单独表示并按需读取。项目工作流列表可带 `library_package_id/name`，用于展示由共享材料包创建的题目来源；这不替代题目私有 `question_library_sources` 快照，也不改变旧 `source_workflow_id` 的兼容读取。

WorkflowDetail 的 artifacts 可带 filename，供逐附件脱敏 DOCX 下载链接显示文件名；不返回存储绝对路径。

workflow 配置的 `input_purpose` 只声明同步前置补充说明用途，不授权更改核心成果。

`Material.redaction_mode` 由服务端附件详情返回，`model` 为默认；DOCX 的 `declared_redacted` 是操作者声明，前端需按当前附件 SHA-256 提交变更。

workflow-config.ts 的可选 `content_contract=work_legal_v1` 供出题阶段显式绑定内容结构；未提供时不增加默认键。

结果读取函数只做关键形状检查，并保留传入对象的其他字段；它们不是敏感字段过滤器，也不证明来源版本或业务验收通过。输入隔离与版本绑定由后端执行器负责。

`redaction-templates.ts`维护模板身份、Agent化名流程和默认代称提示词；`document-structure.ts`是共用结构类型和唯一文字投影，旧server/materials/pdf继续兼容导出；`prepared-structure.ts`通过`documentBlockFields()`唯一枚举段落、列表、表格单元格/表题/脚注的字段路径和精确坐标（含空行分隔符），供脱敏、格式清理和结构回填共用；校验字段内修改、结构分册和投影覆盖，不运行模型或存储。

`material-preparation.ts`提供CLI/HTTP共用计划入口校验与文字编辑/覆盖校验；入口身份校验不能代替数据库里的来源/模板绑定，也不证明模型识别的主体及分册判断正确。

`agent-material-plan.ts`以`AGENT_TEXT_REDACTION_PROTOCOL=id-text-v2`定义材料库新脱敏契约：模型仅收发完整`{id,text}`字段列表，附带分册范围与疑点；`compileAgentTextMaterialPlan()`校验新格式和完整ID集合，先在保留完整 `table`/`list`/`code`/`formula` 结构与前块 `followsTimeLabel` 语境的脱敏后副本上运行最多 3 轮不动点收敛的 `cleanScanNoisePages(..., { englishOnlyParagraphs: false })`，再按冻结字段映射回填原结构并复用精确计划/分册编译与整页/跨页 `findScanNoiseEdits()`。新字段ID沿用带文件/页作用域的原块ID并追加字段路径；缺失/重复块ID仅在定位键中补冻结位置，不修改原结构ID或按文本匹配。`compileAgentMaterialPlan()`继续兼容历史entities/edits计划及v1位置ID重验；原块ID重复的歧义旧映射明确拒绝。确定扫描垃圾与格式残留仍走共用清理规则；ID/结构校验不代替脱敏语义验收。任务冻结、续作及发布说明见[材料库](../server/material-library/README.md#agent材料执行与验收)。





精确编辑重叠仍以`agent_edit_overlap`拒绝；异常的`validation_details`仅包含冲突字段ID、原计划编辑数组的零起始序号及字段内坐标，供Agent私有校验器定位修正，不包含主体原称、号码或正文，不改变发布标准。

文书标题内容由Agent按本次模板生成；编译器不做标题主体原称匹配，也不增加标题号码等敏感信息检查。显示标题不受非空、100字或冒号等文件名限制；空标题使用稳定序号，输出文件名独立净化并以序号防重，结构与覆盖校验保留。


`material-library.ts`区分当前可保存两模式`NewMaterialProcessingMode`与含历史mask的`MaterialProcessingMode`及兼容解析/来源映射/结果分类函数，供后端和页面共用。处理意图与original/redacted快照来源是不同层次：mask和aliases均冻结redacted，原文冻结original；执行后端不写进处理方式枚举。

`scan-noise.ts`通过`findScanNoiseEdits()`、`cleanScanNoisePages()`、`purifyMaterialTextWithReport()`（先在保留围栏边界下最多执行 3 轮不动点收敛确保严格幂等，若启用 `stripAllFenceLines: true` 再于末轮剥离围栏；同时通过 `JSON.parse` 确定性保护独立合法的单/多行 JSON 对象或数组，上限 `65536` 字符 / `200` 行，使其在剥围栏后二次重跑仍不误伤，超限 JSON 或非 JSON 无围栏代码在重复 `stripAllFenceLines: true` 时不保留围栏边界）及`purifyMaterialText()`提供统一确定性清理规则（唯一事实源，支持 `ScanNoiseOptions`：`englishOnlyParagraphs` 与 `stripAllFenceLines`；`purifyMaterialTextWithReport()` 自动识别任意语言成对代码围栏、`$$...$$` 公式与含 `\t` 表行并按页标/`---`切分逻辑页，确保跨页扫描号聚合与非正文保护生效，且在 OCR 提示词泄漏内屏蔽 `/^#\s+/` 伪分页）：覆盖①明确OCR占位标记（含方括号 `NO TEXT*` / `NO LEGIBLE TEXT` / `EMPTY STRING` / `ILLEGIBLE*` / `UNREADABLE*` / `BLANK PAGE` / `QR CODE` / `CODE IMAGE` / `BARCODE` / `IMAGE`，圆括号/全角括号 `NO TEXT TO OUTPUT/EXTRACT` / `无法识别` / `无文字` / `空白页`，及模型终止符 `<|content_end|>` 等；保留 `[Signature]` 签名存在标记与 `(以下内容为空白)` 等业务括号）；②独立整行的典型 VLM OCR 引擎独白/拒答（含 `no legible text` / `should not output` / `output nothing` / `too blurry` / `graphic design and does not contain` / 锚定英文 `There is no text to extract`）及连续 VLM System Prompt 泄漏段（仅续接具明确 Markdown 提示词格式 `#`/`**`/`` ` `` 或 OCR/排版专有词的行，遇英文合同条款、纯数字/金额/日期、常规英文表格或中文正文即停）；③非 `code`/`formula` 块中独占一行的 `[code]`/`[/code]`/`[json]`/`[/json]`/`[xml]`/`[/xml]` 包装标记、任意位置空/孤立 Markdown 代码围栏（`stripAllFenceLines: true` 时清除非 `code`/`formula` 全部独占语言围栏行）、`![]('img_url')` 占位图及非法 ASCII 控制字符（保留 `\t\n\r`）；④数字前缀扫描时间戳（左边界排除小数点；表格单元格内仅认显式下划线或中文扫描/打印时间标签，绝不删空格金额+时间）、分离式银行打印栏保留、以及仅用于非表格/列表/代码/公式块的混合破损分隔符且含完整时分秒的角标时间/机号时间戳（排除 `2020-2022-10-29 10-28` 等年份区间无秒位保全期限与全空格流水时间 `2022 01 24 17 06 48`）；⑤独立整行的扫描全能王水印及常见 OCR 畸变（含 `3亿人[都在要在]{2}`）。普通独立数字行（包括`-22-`）默认保留，保留换行；数字行不作用于表格/列表/公式/代码块。普通正文日期、带单位金额、小数和`1、`条目不匹配。

`findScanNoiseEdits()`复用`materialMarkupEdits()`清除材料文本中的标签外壳（含中文/未知/错配标签）及多层实体残留，保留标签内正文；法规名称尖括号转书名号，数字比较符号保留。标签与实体使用局部精确编辑，不以整字段替换覆盖化名或号码遮盖。它将清理和确定格式还原转为原文精确坐标，供Agent计划编译并验证文书覆盖；`cleanScanNoisePages()`按结构字段生成副本，供新提取正文发布前复用并重建正文/索引。两者不改传入结构或既有发布结果；提取发布的原始OCR与编辑审计由材料库执行器保存。普通数字行保留；C类角码需处于页边界且同文件已有重复扫描签名证据，其他数字需跨页页角证据。条码编号只在“数字+[Barcode]”独占同一字段行时一起清理，业务编号与标记相邻不等于垃圾。文字格式还原覆盖Unicode、星号/下划线/引号等转义、字面换行/制表符及真实材料出现的LaTeX角度/百分号排版；不反推OCR本来应是什么数字。Windows路径只规范分隔符，代码和公式保留其语法转义。实体支持缺分号的常见残留，XML声明、命名空间标签和CDATA外壳清除，内部正文保留。测试覆盖坐标、幂等、单位/日期、表格和映射后编号保留。

API供应商标识唯一枚举为types.ts的MODEL_API_PROVIDERS；钩子配置和安全日志复用此值集合，入口仍独立校验端点、密钥和模型能力。

`project-creation.ts`由服务端只读回执接口复用的创建参数匹配器（目录先由服务端规范化），按主项目/期号查候选后严格比较关键参数，冲突不冒记成功；无网络和写入副作用。

`execution-state.ts`是本机/其他执行端/未归属的轻量步骤投影契约，不携带租约、检查点或凭证。

`Attempt.heartbeat_at`为可选诊断元数据；当前attempt状态HTTP返回数据库最后心跳，旧详情/历史读取可能不提供此字段。它不改变完成/成功判据，也不授权失租重派。

固定噪声清理以单个结构字段为边界；相邻表格单元格或列表项不拼接成扫描时间戳。一个字段内明确的扫描签名仍清理，跨字段的独立编号与普通日期保留，避免生成无法应用的跨单元格编辑。

MaterialLibraryJob可附加execution，复用StepExecution表达归属和本机状态；不替换业务status。

`redaction-templates.ts`的可执行workflow仅有codex_plan；旧mask/field_mapping模板解析与模型执行已删除。material-library.ts保留mask字面量仅识别历史配置/快照，不能据此派发或恢复旧模型任务。

Agent计划中的unresolved仅保存语义疑点，不因blocking标记或缺少身份映射拒绝技术发布。编译器不猜测姓名、号码、地址残留，不以化名风格、原文同词、机构关键词、金额/日期形态或电话字符白名单否决。主体ID、替换字符串、精确原文位置、编辑冲突、完整覆盖及结构投影仍校验；地址前缀必须属于原文，允许保留整个片段。文书可跨文件，来源身份不变。此处通过只证明计划可执行，不证明脱敏无遗漏。

材料整理的 `hidden_texts` 与 `scan-noise.ts` 职责不同：前者由 Agent 判断扫描广告、水印、无关页眉页脚和独立来源页码是否应从显示副本隐藏；`compileFixedPreparation()`只接受本份来源中逐字相同的完整段落和非空理由，未命中则保留并记录警告。`materializePreparation()`和图文DOCX导出复用 `isHiddenPreparationBlock()`，不修改原始结构、提取记录、脱敏结果或旧题冻结来源。含业务编号或正文页码的段落须保留；旧记录无该字段时不发生隐藏。固定扫描噪声清理则按其明确规则产生提取/脱敏阶段的精确编辑，不以整理建议反写来源。

`material-preparation-result.ts`定义真实文书、逐份摘要/可见标记、多个可支持方向—场景—交付组合及正文投影；它含服务端SHA-256实现，不可从浏览器运行时导入。纯计数函数位于`material-preparation-counts.ts`，可由前端安全使用。建题冻结来源保留全文用于校验；含整理结果时出题、作答、评分与材料DOCX均只消费可见文书。最终选择的交付成果保存在出题尝试JSON结果；方向+场景参考索引冲突不拦出题；主组合及`additional_combinations`均由尝试JSON保留，旧单组合兼容。新任务由`compileFixedPreparation()`固定来源ID、标题、顺序及全部正文，Agent只返回描述和现有记录类别，不拆合材料；全空记录不计完整文书。旧块级编译器仅保留兼容。逐份描述补齐后再生成总摘要及候选组合，总摘要不维护处理计数，程序统一统计。旧记录缺文书类型时仅能报告整理条目数，不能推断真实份数。旧`selected-material-index-v1`仅为历史快照只读校验。服务端行为唯一说明见[材料库](../server/material-library/README.md#材料整理与使用范围)。

单次材料整理协议由MATERIAL_PREPARATION_SINGLE_SCHEMA定义，仅允许元数据和候选组合，不返回正文边界或完整文书分类；compileFixedPreparation的inheritKindsOnly用于新任务继承来源类别。visiblePreparationContext保留基于可见材料生成的总摘要、可见文书与全可见候选组合，不向出题端透传`question_support`。

模型正文统一入口为document-structure.ts的documentPagesToModelText：从blocks或structure生成带页码、标题、列表和HTML表格的正文，保留rowspan/colspan、表题与脚注，转义单元格文字；无结构的历史页保留text。材料整理直接内联该正文；question-materials.ts在出题的模型附件投影中共用该方法。documentBlocksToText仍是旧稳定投影，用于摘要指纹、脱敏坐标和结构校验，不改变历史字节；原结构与DOCX排版不变。

`MaterialScopeSelection`兼容保留business_goal/core_work/deliverable_use内部元数据；旧结果可缺失。出题端不生成跨题`batch-context.json`设计摘要。

MaterialLibraryPackageSummary.preparation_status 可选，表示当前 revision 最近一次整理任务。旧响应缺字段显示待核实；具体期次/来源可用性由批次预览判断。
