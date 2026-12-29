<!-- 文件职责：说明跨页面复用的工作台组件及子目录边界。 -->
# 业务组件

组件由页面传入项目 ID、工作流 ID 或已读取的数据；操作成功以事件通知父页面刷新，部分组件独立读取自己的接口。

| 组件 | 职责 |
| --- | --- |
| `AppShell`、`UiIcon` | 应用外壳、路由出口与固定图标；材料库桌面端使用视口高度容器，切换材料包时保留页面实例与列表状态 |
| `ProjectForm` | 创建主项目首期或新增期次；分期编辑只维护业务说明和标签、不提交材料目录/后端/工作区或共享 skill 字段；grouped legacy 目录只作为历史来源，未分期旧项目保留目录编辑兼容；项目详情以 `tagsOnly` 只保存本期题目标签 |
| `ProjectLibraryMaterials` | 在期次展示与配置项目级材料加载准入策略（`material-load-policy`），管理全局单包与【材料包组合】（`loaded-bundles`）的加载关系、整包化名选版和组合详情跳转及从单包/组合快照建题；未满足准入门槛的候选提供带 `?projectId=` 跳转处理入口避免操作死锁；同时提供 `DirectRawQuestionDialog` 入口支持原件包免提取/免脱敏直接建题出题 |
| `DirectRawQuestionDialog` | 期次内选择原件文件夹或多份原件文件（支持 XLSX/CSV/TSV/PDF/DOCX/JSON/Parquet 等），通过 `/projects/:id/direct-raw-questions` 免云端提取与脱敏直接创建题目并可选立即加入出题队列 |
| `MaterialUsePanel` | 显示主项目材料使用／提交状态；提交和返修原因在对话框编辑，事件历史通过单条使用记录接口按需读取，不随本期材料首屏加载 |
| `LibraryPackageUseMarker` | 在全局材料包列表展示未使用／已使用项目数；点开后查看每个主项目的所属期次与使用状态，不读取事件历史 |
| `LibraryBundleList` | 全局组合材料包列表。独立分页显示基础包、目标档位和整包脱敏状态，永久删除使用 `If-Match` 和二次确认，回执显示删除版本数；私有文件待清理时列出任务 ID 及可重放命令。 |
| `LibraryBundleDialog` | 按组合 ID 回读成员、蓝图和固定的原文版本，复用 `LibraryPackageWorkspace` 的阅读与整理能力。组合模式只允许以自身提取任务派发整包化名，禁用换版、重新识别和模板切换。 |
| `MaterialBatchProcessDialog` | 对材料库当前全部搜索结果选择处理阶段并确认派发，展示逐包结果；请求和状态仍由材料库页面维护 |
| `ProjectMaterialRecords` | 项目材料包平铺表；逐包显示入库、脱敏状态、附件数和派生题目数，当前页读取状态；单项或按全部搜索结果批量派发入库／脱敏 |
| `ProjectQuestionRecords` | 全部题目平铺表，包含已归档题目；支持按全期真实总页数分页（翻页自动按需补齐后端分页、支持 `20/50/100` 每页条数切换与快捷跳页），筛选期间标明匹配数的范围；项目详情首屏优先复用项目接口返回的轻量工作流状态快照，不再并发请求同一批状态；无快照时按每批最多百题读取轻量步骤状态和出题标记后筛选；支持在“全部字段”或指定字段（`任务名称`、`任务类型`、`prompt / 题面`、`输入附件`、`考点 rubric`、`作答思路`、`标准答案-文本`、`题目 / 材料包`）内调用 `/projects/:id/questions` 全期服务端检索，并支持出题模型筛选（展开时按需全期加载，仅将步骤 4 已成功题目计入对应模型，未成功题目归入「未成功出题」）、出题标签与出题步骤状态组合筛选（成功、等待、就绪、失败）；普通步骤批量操作使用全部匹配题目，读取中禁止批量派发；显示题目名称、任务名称与任务类型摘要、标签、已成功出题的模型与推理强度（未成功显示 —，悬停提示最近派发模型）、共享材料包或旧题目来源及逐步状态；共享材料包题不显示旧入库/脱敏操作 |
| `MaterialPackageQuestions` | 材料包详情的关联题目表；每页读取十道题的出题至归档状态，不显示脱敏指纹及步骤原因；支持查看尝试历史与确认后逻辑删除单题，不删除材料包或源材料 |
| `WorkflowAttemptHistory` | 按工作流与步骤分页查看安全执行元信息；入库记录合并内部 PDF/DOCX 提取尝试 |
| `AcceptedQuestionDetail` | 通用题目详情弹窗；按需展示当前题目包及脱敏附件全文，题目记录和步骤记录均复用该弹窗 |
| `ReferenceFilesPreview` | 豆包高经济普通与返修共用。通过“标准答案-附件”或“完整题目”预览 Word 段落、工作表、公式及已有批注。当前出题未成功时按本题最近成功的出题记录读取并标注历史版本。预览只读，不渲染实体文件。 |
| `CodexConfig`、`ProjectCodexSettings`、`StepSettings` | 全局、项目、步骤 Agent 配置及豆包步骤 8 飞书交付配置（默认目标表与 `docx`/`pdf` 附件格式）；`ProjectCodexSettings` 由 `ProjectDetail.vue` 顶部「默认模型」弹窗挂载（支持 `plain` 形态）；同一主项目的出题提示词共享，模型、材料模式及流程等其他设置仍按期次覆盖；保存携带打开时提示词并在冲突时保留当前草稿 |
| `SystemStepPromptSettings` | 主项目首页维护新主项目首期的出题默认提示词（旧脱敏提示词仅兼容读取）及出题专用默认模型/强度；同一主项目后续新期继承该主项目当前提示词 |
| `WorkerConcurrencyConfig` | 系统级 Agent／API 并发设置；显示安全上限及当前生效值，保存后重启 API 与 worker 生效 |
| `LegacyMaterialOrigin` | 单题详情按需显示旧题与新材料库版本的历史关联；不改变旧题冻结附件或运行来源 |
| `MaterialPackageQuestionForm` | 旧材料包工作流详情读取成功脱敏尝试并提交派生题；选填场景、角色、本期项目标签和方向；不派发脱敏。`library_v1` 新题由 `ProjectLibraryMaterials` 按期次来源设置创建 |
| `MaterialEditor` | 单题附件新增或替换；浏览器接受 PDF、DOCX、TXT、MD |
| `ProjectStepRecords` | 指定步骤的材料包或题目状态、未进入原因、结果及产物表格弹窗；对象清单由项目页按模式过滤；题目详情在当前上下文继续打开弹窗，材料包详情仍进入独立页面 |
| `MaterialRecordsTable` | 当前附件、全文与原 PDF 标签预览，允许在逐题步骤弹窗只读复用 |
| `StepResultTable` | 递归展示结构化步骤结果 |
| `StepTimeline` | 单题通用步骤状态及操作、下载插槽；每个 ordinal 暴露稳定页面锚点，供题目详情快捷跳转到交付步骤 |
| `WorkerMonitor`、`MonitorTaskTable` | `WorkerMonitor` 读取执行器心跳、内存与队列，将项目和材料库任务映射为 `MonitorTaskTable` 的行数据；两组共用表头、状态和可展开的执行详情 |
| `WorkflowCustomSteps` | 按需读取 `/workflows/:id/custom-steps`，对已注册定制步骤的项目（如 ALE、初牛）按 `project_key` 展示专属质检硬筛、多槽运行组预设（ALE `formal_5` 5 槽 / `sample_3` 3 槽、初牛 `formal_3models` 3 槽）、并发窗口及子任务进度；未注册项目零渲染 |
| [rules](rules/README.md) | 规则资料、skill 候选及冻结版本 |

`ProjectStepRecords` 分批读取既有工作流详情，不派发任务；逐题详情返回的 `ready` 与 `ready_reason` 来自服务端统一就绪判断，组件不复制前置条件。该弹窗没有定时轮询，页面刷新或用户操作后更新。`MaterialRecordsTable` 的附件进度由题目步骤推导；全文通过附件接口按需读取，共享材料题按冻结来源显示对应原文或脱敏正文，脱敏视图不返回原始提取页；旧流程附件仍可能标记脱敏却缺少附件级脱敏正文。

`AcceptedQuestionDetail` 延迟读取工作流详情，默认“基础信息” Tab 展示当前工作流和题目版本，以及步骤 4 历史 attempt 的状态、起止时间、耗时与失败原因；附件标签仅请求 `redacted_only=true` 的脱敏正文，不读取或返回原始提取文本；“完整题目”固定展示表头、任务名称、任务类型、prompt、rubric、作答思路和标准答案，豆包高经济法律题的标答附件可独立查看，其余当前题包字段在独立“其他信息” Tab 中递归展示；豆包法律普通与返修项目的考点均按普通数字编号展示。

主项目由 `ProjectGroups.vue` 管理，期次由 `ProjectList.vue` 管理；主项目名称修改复用 group PATCH，期号与期名修改走专用 phase-identity PATCH。普通 `ProjectForm` 的期次编辑不提交身份字段，标签模式仅提交题目标签，避免把未显示的路径/配置一起重置。删除期次的确认会说明其题目数据删除不释放主项目材料使用记录。

上传入口支持的材料格式依组件而异：`MaterialEditor` 和材料包文件夹导入均接受 PDF、DOCX、TXT、MD；`MaterialEditor` 管理单题附件。此处只说明浏览器接受的格式，不代表提取或脱敏任务已运行成功。

`StepSettings.vue` 的「解题锚点」按 `ProjectDetail` 传入的主项目名称显示默认值。`solution_anchors` 为本期布尔覆盖，跟随时省略，明确关闭时保存 `false`。只影响新派发的本地作者，普通网页出题不写私有记事本。

`StepSettings.vue` 的出题设置将固定通用提示词默认折叠，与主项目共享提示词分开显示（弹窗宽度 `760px`）；前者由作者执行器固定附加，后者保存时只同步同一主项目各活动期次配置中的 `prompt` 字段，其他模型、材料和流程设置不联动。弹窗保存携带打开时提示词，外部更新后返回冲突且不关闭弹窗，用户草稿仍保留。任务创建时继续冻结实际提示词，历史快照不随设置更新。脱敏设置可选择独立大模型 API 或本地 Agent；API 模型选项复用 `/api/llm-api/models` 目录。

## 状态读取与刷新

项目详情接口提供轻量工作流状态快照供题目表复用；题目表没有快照时按每批最多 100 个 ID 读取状态。步骤记录弹窗按批读取状态且不自动轮询；题目详情与尝试历史按需读取。项目详情和单题详情由页面打开、操作后或手动刷新更新；任务监控与活动 Skill 生成各自有独立刷新逻辑。

## 数据库模型设置

系统、项目、步骤和 skill 生成配置均保留数据库模型与推理强度，不按本机缓存修正或拒绝；界面允许输入缓存之外的值。缓存只提供建议，实际支持范围由 CLI 执行反馈。步骤覆盖项目默认，项目覆盖系统默认，已入队任务继续使用冻结配置。不改变登录凭证、工具配置、权限或隔离。

## 项目流程扩展

`WorkflowPolicyEditor` 在步骤 4 出题设置中编辑可选 `workflow` JSON（如 `content_contract`、`contract`、计分规则与标答校准声明等结构化扩展字段）；保存模型设置时保留 `workflow`，缺省继续原契约。

`WorkflowHookRecords` 由题目详情按需读取记录，显示同步与异步状态、附加结果、错误和重试历史；支持原尝试钩子续跑与独立异步重试。未知副作用需使用者明确确认，输入失效仍由服务端拒绝；无自动轮询。

`MaterialRecordsTable` 对 DOCX 显示脱敏方式并提供确认弹窗；保存时提交当前附件 SHA-256，成功后刷新工作流。上传与材料编辑控件接受后端已有的 PDF、DOCX、TXT、MD 类型。

材料正文阅读界面不展示提取器生成的非阻断识别问题列表或计数；提取文本和原件仍可分别查看。脱敏可用性校验失败仍明确显示，旧材料流程对可复查空白页/乱码页的处理不变。

`ProjectLibraryMaterials` 的“查看全部脱敏附件”使用本期选定的脱敏版本，`LibraryMaterialPreview` 按该版本绑定的提取任务列出全部文件并逐份读取脱敏正文，不默认替换为最新版本。`ProjectQuestionRecords` 的附件数量是查看入口，按需读取该题的全部附件并复用只读 `MaterialRecordsTable`，材料库题按题目冻结来源查看，不跟随本期后续选版变化。

上述入口不在列表阶段读取正文；题目附件清单复用 `view=status` 轻量详情。文件正文仅在选中时读取，当前已显示文件不重复请求；关闭或切换目标取消未完成请求并释放当前弹窗内容。

`LibraryPackageCreateDialog` 通过文件夹选择器直接导入 PDF/DOCX/TXT/MD/PNG/JPG/JPEG，并提示 DOC/WPS/OFD 须先用 CLI 预处理；用文件夹名称建包；上传失败保留包 ID 及同一上传请求标识供重试。`ProjectLibraryMaterials` 仅列出有可用成功脱敏结果的包，加载按钮要求明确选版，服务端同步校验。

`LibraryJobHistory` 按任务 ID 读取安全进度和错误；支持取消排队/运行任务、对失败或取消任务显式重试。脱敏重试绑定原提取任务，不读取/显示任务输入全文或提示词；不自动轮询。

- `LibraryPackageSettings`：只维护包名称、说明和标签，使用 If-Match 保存；模型和提示词由材料库共用设置维护。
- `LibraryMaterialPreview`：保留旧弹窗兼容组件；材料库主入口已改用逐文件阅读区，不再并排铺开历史提取按钮。
- `LibraryProcessingSettings`：打开时默认选择 Agent 整包代称模板；所有材料包共用 Agent 化名提示词模板，展示共用脱敏设置的模型与强度，不再提供旧字段映射模型控件。保存时比较共用配置版本，系统默认只应用到草稿。脱敏提示词输入框固定八行高度，长内容在框内滚动且不可拖拽调整。
- `LibraryPackageWorkspace`：默认选择 Agent 整包代称模板，仅列 Agent 化名模板，历史字段映射只读兼容；在紧凑工具栏中显示处理状态、操作、文件版本、文件选择（已标记核心图片的文件显示标识）及按需出现的脱敏版本选择；当前结果与历史任务分开，原文提取、脱敏及材料整理按文件版本显示完成、排队、处理中或失败；整理完成需匹配版本、来源和项目上下文，状态读取失败不当作未处理。阅读区不预览原件，仍提供显式下载。
- `LibraryFileReader`：原 PDF/DOCX（本地 PDF 副本）/文本、识别原文、单文件脱敏文本及逐页对照；查看模式和脱敏版本由父级工具栏控制，对照锁定所选脱敏版本实际引用的提取任务，切换文件或版本会取消旧读取；正文自然展开，统一由材料详情容器滚动，避免嵌套纵向滚动条。单包阅读区默认仅显示「原文 / 脱敏 / 对照」三项 Tab，历史整理记录由详情顶栏「材料整理」按钮打开（`showPrepare` 仅在组合包等需要时开启）。
- `LibraryUsageSummary`：材料详情展示主项目跨期使用状态与提交/返修事件、项目加载关系及题目归档/撤回时间线；不把当前状态重复标在每次历史操作上。

材料库共用设置支持编辑多个独立脱敏模板；所选模板的完整提示词在自适应多行编辑框中显示，长内容由设置面板滚动查看。材料包工作区只派发 `codex_plan`；可在化名模式内选择不同提示词模板，省略模板使用 `aliases`。历史 `mask` 设置须先明确调整，不静默换流程。

材料处理当前两种模式由 `StepSettings.vue` 保存到期次步骤 4 的 `material_processing_mode`。`ProjectLibraryMaterials.vue` 按模式过滤结果、允许先加载待处理版本，并把期次上下文传给材料详情；`LibraryPackageWorkspace.vue` 在该上下文锁定处理方式。前端不执行脱敏、不替代后端模式核验；已有题目的来源不随设置改变。

面包屑由 `AppShell` 渲染，三级业务页面通过 `usePageBreadcrumbs` 使用各自已加载的 API 身份；主项目、期次和题目逐层跳转。`StepSettings` 表单使用视口上限，标题与底部操作固定，主体独立滚动；长提示词不应撑出窗口。

`WorkerMonitor.vue` 在 `local` 队列模式显示本机执行器、Agent/API/Web 实际排队和运行数，以及待同步/待核实数量；当前占用明细包含运行中的工作流步骤和项目定制步骤任务；待核实与待同步任务只在默认折叠的恢复列表展示，显示任务 ID、通道及更新时间，匹配到项目步骤时提供题目详情链接，步骤任务可展开日志查询命令，支持滚动；业务历史与执行状态分开。数据契约和切换边界见 `server/execution-queue/README.md`。

本期材料 refresh 使用请求序号及 `AbortSignal` 隔离：旧期次/旧请求不能覆盖当前结果，卸载停止读请求；写后刷新仍执行。建题与材料处理恢复请求键的规则见 [API请求](../api/README.md)。

`PhasePreparation.vue` 以单行紧凑状态条嵌入 `ProjectDetail.vue` 顶部概览卡，只读核对本期规则/Skill、出题配置与材料处理模式，提供各自设置入口；不重复展示材料计数，不整体阻断，不派发任务。`ProjectForm.vue` 首期显式共享 Skill，后续期次回读共享路径；未知创建结果通过服务端只读回执查询（含目录规范化与显式出题参数核对）提供原期入口，不自动重建。

`ProjectQuestionRecords.vue` 对已归档题目不提供普通执行菜单；批量执行显示 `already_archived` 跳过数量并继续其他题目。

`LibraryPreparationPanel.vue` 由材料库详情和期次建题弹窗挂载，展示包总摘要、真实文书/未归类项计数、逐份摘要/标签/可见性及多组支持范围。旧结果缺文书类型时显示整理条目数并说明真实份数未知。人工预览仍保留全文；模型和 DOCX 按可见标记过滤。整理可跳过，独立 busy/error 不禁用建题。HTTP 契约见 [材料库](../../../server/material-library/README.md#材料整理与使用范围)。

`LibraryPreparationPanel`：材料库由顶部“材料整理”按钮打开，期次建题弹窗继续复用；包摘要、文书清单和候选工作分析分区展示。组合表直接展示核心工作、成果与用途、工作关系及核验说明；旧记录空说明显示缺失提示，不冒充新分析。逐份文书说明及人工全文按需展开。组件不固定内容高度，统一使用父级弹窗滚动；刷新或派发后通知父页面更新处理状态。

`LibraryPreparationPanel` 刷新时恢复该版本最近整理任务，展示当前阶段、材料数与截至刷新时的耗时；终态覆盖旧阶段显示。Agent 内部无真实百分比，页面不估算完成比例；成功刷新自动展示该任务结果。

题目记录状态补读绑定组件生命周期：卸载或父级提供新状态投影时取消旧请求，旧响应不覆盖新投影。项目批量派发与筛选批量派发共用 `../api/batch-dispatch.ts` 的分批回执和未知结果停发逻辑。

`LibraryPackageCreateDialog.vue` 通过独立 `imports` 上传任务，不再先建立空包；`submitted` 事件返回任务 ID，成功前不返回正式 `package_id`。失败/未知请求保留原 `request_key`，不自动重发。保留并判断核心图片默认关闭；开启后须逐文件勾选需要核心图片的 PDF/DOCX/图片，提交 `preserve_images` 与按文件顺序对应的 `image_review_files`，切换选项时更新请求标识。

材料库图片候选的后端参数为 `preserve_images` 和逐文件 `image_review_files`；仅标记文件提取图片。图文 DOCX 是原文模式题目完成逐图整理后的独立下载，纯文本 DOCX 仍单独生成。

任务监控：`WorkerMonitor` 接收固定 `source` 与 `label`，按服务读取心跳与队列；项目表显示排队或运行中的任务，材料库表展示材料处理任务、位置与进度。

监控身份：`MonitorTaskTable` 的执行详情展示任务冻结请求后端（Codex/AGY 或 API provider）、模型/推理档位、完整任务 ID、executor ID、代次及领取 worker PID；通道与请求后端分别显示。旧 API 缺字段显示待核实，不猜模型；领取不等于供应商仍在生成。实际防重由后端队列完成，组件不参与领取。

任务监控页将 `WorkerMonitor.vue` 置顶，`DispatchBatches.vue` 置于下方且无活动批次、无 `?batch=` 参数时默认折叠为单行，仅保留历史分项跟踪与停止续派（长错误默认两行截断可展开；调度清单导入统一走 CLI）。接口与文件示例见 [批次调度](../../../server/batch-dispatch/README.md)。

### 批处理组件

- `MaterialPackageBatchTable.vue` 负责表格勾选、分页与阅读入口。
- `MaterialBatchProcessDialog.vue` 负责范围/来源预览、确认、未知回执原 ID 核对及持久批次进度。
- `ProjectQuestionRecords.vue` 负责题目过滤、勾选、全量范围准备和批量出题确认。
- `WorkflowCustomSteps.vue` 展示真实组结果及单次 reward，失败恢复传 reset_failed，正式预设全槽运行。
- `DispatchBatches.vue` 与 `WorkerMonitor.vue` 分别展示持久 DAG 明细及实时容量。

MaterialPackageBatchTable 同列展示提取、脱敏、整理任务状态；整理为当前版本最近一次任务，脱敏历史可用版本单独显示，不覆盖当前任务状态。
