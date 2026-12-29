<!-- 文件职责：说明全局材料库的存储、处理配置、API、任务、项目加载与文件阅读。 -->

# 独立材料库

> **权威总规则**：全仓组合材料包的 7 条红线、人机协作分工、自由建模原则、各主项目 `allow_bundle` 矩阵、省 Token 自动化分工与当前运行状态统一见 **[组合材料包总规则与运行情况说明](BUNDLES.md)**；五维材料等级评价与高经济价值组合体量参考（`170` 有效页以上，不卡死窄区间）见 **[材料等级评价标准](GRADING.md)**。

[CLI 组包](../../cli/README.md#bundle-compose) 的检视、分析、保存都用基础包原文。每个成员绑定包、版本和成功提取 ID，拒绝组合嵌套、已声明脱敏或同 SHA-256 及大小的文件、直通导览及其复用链、来源断链。创建时共享不可变原件和提取文本，生成独立原文版本。基础列表排除派生包，组合列表提供自己的整包化名和处理状态。化名期次加载时固定可用的整包结果，之后按卷投影到题目。旧组合仅兼容既有引用，新加载仅接受已冻结独立原文版本的组合。

`DELETE /api/material-library/bundles/:id` 归档，`DELETE /api/material-library/bundles/:id/permanent` 按 If-Match 永久删除。有活动任务、在用期次或题目冻结时拒绝。永久删除只清理本组合的派生包、整理、化名、未共享文本和私有任务数据，基础包、原件、成员化名和永久占用保留。非本机或私有文件未清完的任务列入 `cleanup_pending_job_ids`，在原执行端重放同 ID、同版本的永久删除，按事务内登记的回执补清。硬盘路径异常或历史共享键须查明归属。需迁移 068、069 并同步 API 与 Worker。

基础包元数据额外支持克制的结构化分级筛选（需迁移 `070_library_package_classification.sql`）：`source_batch`（来源批次）、`material_grade`（`L1`..`L5`/`L4+`/`L4-C+`）与 `package_profile`（至多含 `domain`、`procedure_stage`、`evidence_shape`、`complexity_traits`、`source_quality`、`grade_note` 6 项字段），均在 `/api/material-library/imports`、`/api/material-library/packages` 列表筛选及 `PATCH /api/material-library/packages/:id` 中透传校验。五维语义评价标准与高经济价值组合体量参考（`170` 有效页以上，不卡死窄区间）详见 **[`GRADING.md`](GRADING.md)**。

## 适用范围与绑定规则

- **当前执行绑定**：以项目、题目、任务、材料包、`revision` 和附件 ID 为准。已派发任务不因正文/配置/提示词/整理结果的内容摘要或环境指纹变化而被拒绝；保留任务取消、最新任务归属、材料集合完整性、结构格式和路径边界检查。摘要字段用于历史记录、内容寻址及缓存。

豆包高经济价值法律主项目及返修期的项目级整理保留全部业务文书。新建普通整包题或重新派发出题同步整理范围时，历史整理中的整件隐藏标记也按可见采用。精确命中的独立排版噪声继续按原规则处理，显式选材快照仍按所选范围冻结。

材料整理未显式选模型时优先使用本机材料库设置的脱敏 Agent 模型与推理强度；材料库保存 API 配置时回退系统 Agent 默认值。显式 Agent、API 或网页设置仍按请求冻结。

这两个项目用逐份 `summary` 保留会影响材料用途的原文事实，用候选组合的 `notes` 说明材料间的联系、可回查的位置及对办理决定的影响，依据写入同组 `document_ids`。超百份文书的本机 Agent 汇总目录同时提供 `descriptions.json` 和本次来源的 `materials.json` 与正文，可定向回读跨分段的依据。结果随 `library_preparations.result` 入库并冻结到题目材料快照。只有项目允许时才投影到作者的 `input/material-scope.json`。复用旧整理沿用旧内容；需要重新分析时使用既有强制整理入口。

## 新材料处理顺序与可跳过步骤

本节供材料操作与维护人员使用。正式包和revision须由完整原件集合原子提取成功后发布；脱敏和材料整理是可选步骤。任务排队、运行或供应商`pending`都不能作为成功依据，以HTTP任务详情和正式结果回读为准。

| 阶段 | 成功依据 | 可跳过路径与失败处理 |
| --- | --- | --- |
| 原子提取入库 | 提取任务`succeeded`，回读正式`package_id`、`revision_id`及完整文件集合 | 入库不可跳过；运行或回执未知只对账。终态失败且无正式版本时，可核对原件后以新请求键重传；失败不发布半包 |
| aliases整包脱敏 | 同版脱敏任务`succeeded`并取得`redaction_id` | 可选择原文来源跳过脱敏；选择aliases来源时必须先有可用脱敏结果。失败不能冒充成功 |
| Agent材料整理（**暂时废弃**） | **2026-12-22 起全环境默认关闭 `require_prepared=false`**，历史接口保留只读兼容 | 无需执行，脱敏后直接加载建题与导出 DOCX/PDF |
| 加载期次 | 按期次来源模式选择同版提取结果或脱敏结果，先快速评估该版完整提取正文合并DOCX是否超过10页，再保存加载关系和`lock_version` | 估算10页及以下的版本禁止加载任何期次；不要求整理结果；已有加载及题目冻结来源不因后续处理自动变化 |

默认aliases流程可依次执行提取、脱敏、整理、加载；原文模式直接从提取结果加载，也可在加载前整理原文。整理也可以在加载后显式执行，但已冻结题目不会因此自动更新。

提取路径有两层身份：`request_key`用于同一请求的幂等对账，任务ID用于查询执行状态；正式包和revision只在整包提取发布成功后出现。PDF/DOCX/PNG/JPG/JPEG由MinerU处理，TXT/MD走本地解析；DOC/WPS/OFD先按可追溯映射生成受管输入，保留原件SHA与输出摘要。每个逻辑包必须一次提交完整原件集合；技术切片属于包内输入，不应分别发布正式包。供应商任务`pending`只说明远端尚无终态，本地任务`running`也不能证明远端已经产生正文。已有正式版本的显式`previous_job_id`续作可在逐文件身份和产物校验通过后复用检查点；独立原子导入失败后的新上传不能假定继承旧任务的文件ID或检查点，最终仍须整包原子发布。

提取的实际顺序是：①上传入口校验文件名、格式/签名、单文件及整包大小，冻结原件字节、来源摘要、处理设置和请求键；②返回独立job ID及`queued`，worker领取后才进入`running`；③每份外部格式原件由MinerU申请上传地址、上传、轮询、下载结果ZIP并转换页/块结构，TXT/MD走本地解析；④核验每份正文、结构、原件摘要及整包文件数，全部通过后在事务中发布正式包、revision、文件和正文。任一文件失败、截止或取消时，不能把已完成的部分发布成正式包。供应商`task_failed`、`provider_timeout`、HTTP拒绝与本地队列/事务失败须按各自阶段查任务详情及安全诊断，不能一律当成OCR质量问题；具体MinerU轮询、诊断及回退边界见[PDF provider 契约](../materials/pdf-extraction/README.md)。

脱敏与整理不构成全局加载门槛。通用库允许无期次上下文的显式原文整理；显式原文期次不执行aliases脱敏。旧加载关系及其已建题目保持原冻结来源，不自动补做整理或重建题目。OCR结构和任务成功不等于文字质量验收，issues、原件及provenance须保留。

### SHA-256 成功结果复用

提取以单份原件的 SHA-256 和字节数查找成功正文，跨材料包、版本、文件名及供应商复用；部分文件重合时只复用命中文件，剩余文件正常提取。同一版本已有覆盖全部原件的成功提取，普通派发直接返回原任务。显式失败续作的检查点仍校验原件和正文对象摘要、页结构及路径，不再以模型、provider、转换版本或文件扩展名阻断复用；损坏检查点降级为正常读取成功结果或提取。复用发布继续绑定当前版本与文件ID，`reused_files`记录命中文件数。

脱敏按完整原件集合匹配成功可用 aliases 结果，忽略包名、文件名、顺序、模型及提示词指纹；原件集合有增减时不复用整包，不因部分文件相同拦截任务。跨包结果按 SHA-256 重绑文件ID，发布当前包独立的脱敏结果与提取来源；不会将他包的任务身份直接冒充本包结果。同版普通派发优先返回既有成功脱敏任务；显式指定 `previous_job_id` 的脱敏续作保留原行为。

整理在完整原件集合相同的基础上，还核对实际读取的全部正文及结构、原文/脱敏模式、项目上下文和逐图审核输入；UUID、标题、排列、模型、提示词及规则指纹不是重复整理理由。不同化名正文或不同项目专属结果不混用。命中结果重绑当前文书ID并重新编译可见性和组合引用，保存本次来源；显式 `force:true` 或续作仍可重做。脱敏和整理的新发布任务在 `result_summary.reused_from_job_id` 保留来源。仅复用已成功的结果，不接管运行或回执未知任务；所有发布仍检查取消、租约及结果归属。

上述为源码契约，不代表运行中的 API/worker 已加载或真实业务验收完成；不自动重派既有任务，不修改历史题目快照。

### 拼接DOCX页数加载门槛

本门槛适用于新建加载关系、已加载关系切换版本，以及移除后恢复，覆盖所有项目期次。以所选revision的**完整成功提取任务**为来源，在内存中复用材料DOCX的文书合并和包装清理；按当前11磅正文、约42个中文全宽字/行和46行/页估算连续排版，表格按最宽单元格及行高计入。**估算1–10页标记`load_eligible=false`，11页及以上标记`true`；当前允许加载10页及以下材料包，但在材料包（全局库、本期已加载列表）与由其创建的题目（项目题目列表、达标列表、题目详情、成果库）上返回`load_estimated_docx_pages`和`load_eligible=false`以作醒目标识。**评估不生成DOCX/PDF、不启动LibreOffice，避免加载请求长时间等待。它不等于真实Word分页，不用原件PDF页数、OCR页码或文件数替代。脱敏与整理可跳过，且不改变这个包版本的基础页数门槛；整理的可见性筛选也不用于评估。

结果按`revision_id + extraction_job_id + 评估算法版本`记录于`library_load_eligibility`，保存`source_digest`、`estimated_page_count`、`load_eligible`和评估时间。列表、已加载材料及题目接口返回`load_estimated_docx_pages`和`load_eligible`；`null`表示尚未评估或算法版本变化。首次加载前快速计算并持久化，写事务复核评估记录存在；来源结构缺失或评估失败时保持未知并拒绝加载。新revision和新成功提取任务须分别判定。页数靠近10页时可能受字体、表格和Word实际换行影响，结果仅为快速规则评估，**不是OCR准确度、材料实质质量或题目可用性的验收**（五维语义难度分级与高经济价值 `170` 有效页以上组合体量参考详见 [`GRADING.md`](GRADING.md)，两者严禁混淆）；已加载的历史关系及题目保留原状态。

提取发布（含MinerU桌面结果和GLM-OCR结构结果导入）通过`storeExtractedDocument()`显式启用`cleanScanNoisePages(..., {englishOnlyParagraphs: true})`（覆盖词间斜杠英文独白、中英占位符、VLM 提示词泄漏、扫描水印畸变、空/孤立代码围栏、`img_url` 占位图、ASCII 控制字符与破损角标时间戳）；全大写标题、数字、网址、邮箱、编号、单位、业务括号（如`(以下内容为空白)`）、分离式银行回单打印栏（如 `打印日期: YYYYMMDD 打印时间: HH:MM:SS`）及中英混排保留（含合并日期时间的 `打印时间：YYYY-MM-DD HH:MM:SS` 按既有水印契约清理）；表格逐单元格、列表逐项处理，ID、页序及合并关系保留。删除沿用原始OCR副本和精确坐标审计；结构与正文投影同步发布。历史结果不回写，已有成功任务不自动重跑。材料DOCX导出亦统一复用同一规则源。

`POST /api/material-library/revisions/:id/glm-extractions`接收`request_key`及同版完整`files:[{file_id,source_sha256,pages}]`；DOCX文件另须提供`rendered_sha256`。PDF直接核对原件页数；DOCX复用只读PDF预览转换，核对原件摘要、渲染副本摘要和页数，保留DOCX原件身份。接口还校验页级结构与正文投影，在单事务写入成功提取任务和材料正文；任务来源标记为`glm-ocr`、`model_invoked:true`，不冒记为MinerU结果。重复请求键只复用完全相同的已保存结果。该入口只导入已取得的结构化结果，本身不发起模型调用；运行服务需加载新路由后才能使用。

本模块管理不属于任何项目的材料包和不可变文件集合。同一包可加载到多个项目（包括既有 legacy 项目）。期次出题设置默认选择成功脱敏版本，也可选择已完成 MinerU 提取的原文版本；题目级 `question_library_sources` 冻结来源模式、版本与正文/索引，后续出题、作答、评分和交付均按该快照读取。原文模式只发送已提取文本与结构，不发送原始二进制。未绑定共享库快照的旧题继续走原步骤 1/9，旧目录建题流程仍只支持脱敏；共享材料快照题可用于新旧项目，项目 `material_backend` 不因此改变。入库/提取/脱敏不创建旧材料包工作流，也不向 legacy 材料表写库级原件。

## 模块与存储

共享库成功脱敏来源建题默认只冻结脱敏正文、结构、整理上下文和来源ID，不再读取或复制原始二进制文件，也不登记虚假的原件产物；快照逐文件标记 `original_copy:'omitted'`。调用方只有显式提交 `copy_originals:true` 才额外保存原件副本。原文模式始终复制原件，不允许省略。此类脱敏题可正常出题、作答、评分和生成脱敏材料DOCX；原件下载及确实需要原始二进制的导出仍由相应入口据实检查。

### 显式主体名称修订

`name-mapping-review.ts` 接收由原件与冻结结构同坐标对齐生成的逐包候选，使用请求中明确冻结的Agent模型和推理强度逐项分成唯一映射、歧义和非主体；每个候选必须恰好分流一次，人名程序检查保留姓氏。调用复用API进程的Agent并发门，不写业务表；私有请求与结果保存在`<STORAGE_DIR>/name-revision-reviews/<call-id>/`，不得作为公开附件。模型返回及程序结构校验不证明同音判断正确，应用前仍须查看逐包预览。

`name-revisions.ts`支持豆包法律普通与返修项目，按实际期次 ID 隔离。提供同一项目已加载结果的原件/冻结来源读取、预览和原子应用。preview与apply只接受服务端私有复核回执的`call_id`，重新校验请求摘要、指定模型与推理强度、材料包/题目身份、全部候选分流和精确坐标命中数；任一未决项、同一旧名的多候选或坐标未完整覆盖时拒绝，不接受调用方直接提交映射。材料修订只在回执绑定的同文件、同页、同结构文本字段执行置换，并从更新结构重建材料、分册与顶层Markdown；同一旧名称在其他未审查字段出现不会被连带替换，冻结正文无法证明其结构投影时拒绝。未决项续审必须在请求中绑定`parent_review_call_id`，且候选逐项等于父回执当前未决集合；读取最终回执时沿受限父链合并父回执已确认映射与续审决定，跨包、摘要错绑、循环或仍有未决均拒绝。应用锁定材料包、期次加载关系和关联题目，核对预览摘要、当前脱敏、题目快照和成功出题尝试；新增不可变库级脱敏结果、题目材料artifact和人工步骤4尝试，保留全部历史，并将步骤5—8当前投影与项目导出失效。题面、rubric、思路、标答和材料同步使用同一逐包唯一映射。新题包的`attachment_ids`绑定新正文artifact；人工修订记录同时冻结修订前后的飞书题目字段、材料绑定及已有材料DOCX真实产物文件名（兼容远端历史哈希名），供草稿同步执行精确旧值迁移。后续必须重新作答、评分、达标和归档。

HTTP入口为`GET /api/material-library/redactions/:id/name-revision-source?project_id=...`、`POST /api/material-library/name-revisions/review-mappings`、`POST /api/material-library/redactions/:id/name-revisions/preview`和`POST /api/material-library/redactions/:id/name-revisions/apply`。复核只生成私有判断；preview要求`project_id + review_call_id`且不写业务数据；apply要求UUID请求键、同一`review_call_id`、同版`preview_digest`和修订原因，重复请求只在内容相同且已有回执时复用。已归档题目、活动步骤4—8任务、未决映射、来源或版本变化均拒绝应用。源码和替身测试不证明运行服务已经加载、真实数据库约束成功或54包业务修订完成。

| 文件 | 职责 |
| --- | --- |
| `storage.ts` | 原件内容寻址安装、同摘要事务锁、确认回滚后的本次无引用文件回收及受管路径/摘要校验；文本入口共用`insertLibraryTextBlob()`核对正文/MIME/UTF8字节数 |
| `service.ts` | 包资料、不可变文件集合、上传幂等、逻辑归档/恢复、历史与使用查询；复用原件时核验字节摘要与大小，只修复不可变文件对象的受管存储路径 |
| `settings.ts` | 共用SQLite配置数据库；首次读取初始化并持久化默认模板，每次派发重新读取；乐观版本控制、事务保存，不保存密钥 |
| `templates.ts` | `resolveLibraryTemplate()`：从处理配置解析指定或默认脱敏模板并计算规范化 JSON SHA-256 摘要，供任务派发、Codex 计划导入与只读 CLI 共用 |
| `jobs.ts` | 入队时读取共用设置及 OCR 池当前活跃引擎并冻结；支持通过请求参数 `execution_timeout_ms`（`1000..2147483647` 或 `0`/`null` 不超时）与 `no_timeout: true` 覆盖单次任务预算（不超时任务在领取时写入远期哨兵 `deadline_at='9999-12-31T23:59:59.000Z'` 以满足非空约束并豁免总超时定时器）；`assertLibraryExtractionUsable()` 按整包至少含一份非空正文校验，允许同包内附带无字照片/空白扫描件；请求重放、执行lane、租约、取消、失租和终态事务前瞬时DB重试 |
| `runner.ts` | 领取后的调度、心跳、取消与截止；local队列模式及有效租约期内不因瞬时远端数据库抖动误杀在途入库/提取，提交前续期有效租约；未显式锁定 provider 的提取任务接入双 OCR 池（连续失败 5 次自动切换）与 `ChunkedPdfExtractor` 大PDF自动分片提取 |
| `extraction-checkpoint.ts` | 私有单文件检查点读写；按原件与正文摘要及结构复用，不以provider/格式指纹拦截；异常降级继续，不发布或派发任务 |
| `result-reuse.ts` | 成功提取正文、整包原件集合及整理正文的复用查询和ID映射；跨包复制结果前核对完整集合，不把部分重合当完全重复 |
| `redaction-runner.ts` | 仅按冻结Agent模板执行整包化名并事务发布；旧字段映射快照在读取正文前拒绝 |
| `execution-shared.ts` | 执行器共用摘要、私有目录、提取结构校验及正文发布前保守清理；有改动时同时保留原始OCR对象与精确编辑审计 |
| `processing-policy.ts` | 从期次配置读取当前两模式及历史mask身份并约束派发模板；不调用模型 |
| `agent-redaction.ts` | 单次限时Agent/API调用及最终程序编译；CLI Agent执行接口约束按`source.json`原顺序脚本合并变更落盘以防单次大JSON断流或转义报错，API模式优先复用内存已解析计划`parsed_plan`避免重复磁盘解析，仍保留私有产物落盘；不入队、不自动重试 |
| `api-redaction.ts` | 将同源私有文件内联至`llm-api`，宿主运行同一编译器反馈修正，落盘`output/material-plan.json`并向调用方透传`parsed_plan` |
| `agent-redaction-artifacts.ts` | 私有输入、同源检查点、固定结果文件及本地校验工具准备 |
| `agent-redaction-validator.ts` | 打包到任务内的只读校验CLI，供Agent在同次调用内修正错误；不写库 |
| `redaction-review.ts` | 显式复核Agent已发布产物，将当前结论及历史追加到job.result_summary，不改不可变产物或任务成功历史 |
| `preparation.ts` | 可跳过的材料整理任务：Agent写`output/preparation.json`并运行本地`validate-preparation.mjs`自检，超100份文书分段后经`hidden_documents`汇总统一判定隐藏文书，API通道带2轮校验修正；不自动补调 |
| `preparation-support.ts` | 材料整理共用系统提示词`PREPARATION_PROMPT`、文件输入与`validate-preparation.mjs`生成（文书较多时约束先写纯文本/JSONL分片再由本地脚本合并落盘）、响应检查点`runPreparationCheckpoint`与逐图审核检查点`imageDecisionCheckpoint` |
| `image-candidates.ts` | 从受管原件提取稳定坐标与 SHA-256 的候选插图字节，仅供可选保图整理审核使用，不传给脱敏任务 |
| `worker-once.ts` | 验收入口，只消费HTTP已创建的指定本机Agent材料job UUID，复用共享Agent槽位与正式事务，不领取其他任务 |
| `prepared-import.ts` | 导入Codex已审阅的原文编辑/分册计划：校验完整提取来源、精确编辑、范围覆盖与请求幂等，在同一事务保存新任务及脱敏结果；不OCR、不调用模型、不改旧结果 |
| `mineru-import.ts` | 导入MinerU桌面端content_list：核对完整版本原件摘要与PDF页数，复用结构转换，事务保存提取文档与来源摘要；不重跑OCR、不脱敏 |
| `glm-import.ts` | 导入已完成的GLM-OCR页级结构：核对同版完整PDF/DOCX集合、原件及DOCX渲染副本摘要、页数和结构投影，事务保存并保留真实provider来源；不再次调用模型 |
| `preview.ts` | 按文件/成功提取任务/成功脱敏结果身份按需读取正文，校验摘要；单文件脱敏通过索引定位，拒绝任意blob读取 |
| `original-preview.ts` | PDF/TXT等原件直接查看，DOCX由隔离LibreOffice生成只读PDF副本；串行转换、60秒时限、按源摘要和渲染版本缓存 |
| `load-eligibility.ts` | 按完整提取结构快速估算合并DOCX页数并记录版本级加载资格；不生成DOCX/PDF，所有期次加载写入口复核 |
| `load-policy.ts` | 项目级材料加载准入策略（`GET/PUT/DELETE /api/projects/:id/material-load-policy`）读取、持久化覆盖与加载/换版/恢复/建题硬拦截（支持 `extracted`/`redacted`/`prepared` 有效门槛、`allow_bundle` 开关与可选最小页数） |
| `bundle-source.ts`、`bundle-volumes.ts`、`bundle-delete.ts` | 组合原文封版、整包结果分卷、永久删除及私有副本清理 |
| `bundles.ts` | 一等公民【材料包组合】（`library_bundles`）候选冲突轻量检视、全局创建/更新/归档、期次加载锁账（按 `package_id ASC` 锁定全部成员包永久占用）及 `version: 4` 多成员独立附件（`附件1..K`）建题快照 |
| `projects.ts`、`questions.ts` | 项目加载与选版/移除（接入 `load-policy.ts` 准入校验与 `policy_usable` 评估）；按期次所选模式从脱敏结果或 MinerU 提取版本建立完整题目私有快照 |
| `direct-raw-question.ts` | `POST /api/projects/:id/direct-raw-questions` 期次内原件包免云端提取、免脱敏直接建题（同时支持 `multipart/form-data` 上传字节流与 `application/json` 指定本地 `source_dir` 目录或 `file_paths` 文件列表，递归扫描时拦截符号链接并对子目录同名文件自动按 `subdir__filename` 消歧；可选 `auto_author` + `skill_path` 一键派发出题）：原子安装原件对象、登记本地导览正文、校验主项目永久占用并冻结 `origin.raw_passthrough=true` 的 `original` 题目快照，不影响同期次 `aliases` 配置 |
| `projects-routes.ts`、`uses.ts` | 本期材料候选分页、加载引用/恢复、题目创建入口及本期使用状态/单条事件读取 |
| `atomic-import.ts` | 独立上传任务、暂存文件及整包提取后的原子发布；成功前不建立正式包/版本，复用现有执行队列和槽位 |
| `routes.ts` | `/api/material-library` 的资料、版本、任务、配置、预览和使用关系接口 |
| `legacy-import.test.ts` | 旧包原件/成功提取导入的页序、摘要、状态与原期使用关系校验；不测试脱敏或修改旧题 |
| `projects-routes.test.ts` | 候选分页与并行读取、已移除引用恢复及单条使用事件路由边界 |
| `uses.test.ts` | 原件集合身份、跨期占用、原期返修、提交证据和事件摘要边界 |

原件位于`<STORAGE_DIR>/material-library/blobs/`；共用处理设置位于同目录下私有`processing-settings.sqlite3`；DOCX预览缓存位于`previews/`，转换临时目录和用户profile使用后删除。所有SQLite配置供同一STORAGE_DIR的本机API实例共用；未承诺多台独立API自动同步本地配置。worker读取已冻结的PostgreSQL任务快照，不在执行中重新读取本地共用配置。

普通提取和MinerU桌面导入在发布`library_documents`前共同调用`storeExtractedDocument()`，复用脱敏后的`cleanScanNoisePages()`。只处理确定扫描水印、OCR占位标记、有跨页证据的页角码及确定的格式转义；不自动删除普通数字、业务日期、含义不明的符号或“乱码”。页、块、表格和列表结构不删除。发生修改时，原始OCR以不可变文本对象保存，正文对象的`cleanup`记录原始对象ID、摘要及每处原文坐标/替换；无改动不增加原始副本。发布正文和`text_sha256`按清理结果一致计算，原文件字节、摘要及OCR issues保留。此行为只作用于新提取发布，不回写旧结果；原文模式的新题也使用该确定清理后的提取正文。

Agent只须提交`output/material-plan.json`，包含主体、编辑、文书和未决项；分项进度文件可选。程序生成私有对应表和精确坐标，恢复时复用同源计划。语义编辑`credential`用于验证码/密码全遮；地址`keep_prefix`可为空，表示无法确认行政区划而全遮地址片段。业务提示词来自本次冻结模板；运行器仅追加文件位置、Schema及校验命令，不再次复制业务规则。模板更新不改变已冻结任务，源码修改须由重新启动的服务加载。

文件对象的摘要、大小、MIME、存储目标和类型保持不可变；在上传端已核验完全相同的字节并写入受管路径后，允许修复该文件对象的`storage_path`定位值。数据库迁移`049_allow_verified_library_blob_path_repair.sql`仅开放此单字段更新，不开放文件对象删除或其他字段修改。

Agent本地校验器打包为Node兼容ESM；Windows使用`node --preserve-symlinks-main --preserve-symlinks validate-plan.mjs`，避免MXC默认拒绝读取父目录时运行时真实路径探测失败。其他平台继续使用`bun validate-plan.mjs`。调用命令由程序提供，不修改数据库中的业务脱敏规则。

包名称/说明/标签与处理设置分开。历史`library_packages.processing_settings`保留兼容初始快照，不再作为新任务执行配置，也不从包详情返回；包创建/更新接口拒绝单包处理配置写入。未保存共用配置时，从数据库系统提示词与当前系统模型/提取默认组合完整配置。保存后的共用设置只影响之后派发的新任务，历史任务与题目快照不回写。

新默认`extraction.provider_config`为空兼容对象；既有旧Vision配置可读，不自动删除已保存设置。新导入或单次extract可显式指定`mineru-api`、`glm-ocr`或`mineru-cli`（置顶`pdf_provider_explicit=true`）；省略时接入`<STORAGE_DIR>/material-library/ocr-pool.sqlite3`持久化的双OCR池（`mineru-api` ↔ `glm-ocr`），任一引擎连续真实失败达5次且备选引擎凭证已配置时原子切换活跃引擎，当场用备选引擎重试第5次文件并使后续排队与新入队任务同步跟随新活跃引擎。PDF提取统一经`ChunkedPdfExtractor`复用`splitLargePdf()`按40页/25MiB阈值自动拆片提取并还原原页码与原件SHA-256。原子导入显式启用`preserve_images`时，PDF另向GLM-OCR请求`return_crop_images`并下载版面图片裁块；有裁块时以裁块作为逐图候选，无裁块时沿用PDF嵌入对象提取。此路径需要`ZHIPU_API_KEY`，默认导入不调用智谱裁图。图片候选只供已标记文件的材料整理逐图判断，脱敏输入不读取图片；图文DOCX仅使用通过判断的候选。既有已提取版本不会自动补图，须新建提取任务。

PNG/JPG/JPEG原件按所选或OCR池当前活跃引擎直传（`mineru-api`或`glm-ocr`）并解析为单页文档，无文字纯照片保留`empty_page`提示；DOCX在`glm-ocr`激活时经隔离LibreOffice转为临时PDF后提取并投影为单逻辑页、保留DOCX原件SHA-256。图片检查点绑定原件SHA-256、PNG/JPG/JPEG格式、provider及OCR版本，不能跨文件或格式复用。

PDF/DOCX/图片外部提取按需逐文件执行，每份冻结30分钟预算，整包预算按外部文件数累计并封顶24小时；到期以技术失败终结并释放本地执行槽，不自动重试。上传成功后若供应商持续返回等待状态，到期也不会继续刷新任务寿命或改走CLI重复提交。纯文本提取和脱敏任务仍按共用设置执行，Agent整包脱敏沿用冻结执行预算。

## 期次两种处理模式

设置权威字段是出题步骤（ordinal 4）JSON配置中的`material_processing_mode`；由现有步骤设置API持久化，UI/CLI共用，不由Skill或提示词决定。`GET /api/projects/:id/material-processing`读取实际模式。旧`material_source_mode=original`兼容原文；无设置默认`aliases`。

| 值 | 处理入口 | 建题及后续来源 |
| --- | --- | --- |
| `original` | 成功入库/提取后不派发脱敏 | 冻结提取原文与结构；出题、作答、评分、交付共用该快照 |
历史`mask`只保留读取和既有冻结来源；新保存、新任务拒绝旧遮挡，不自动解释为aliases。
| `aliases`（默认） | 带`project_id`派发任务，程序选择整包化名模板，当前由本机Agent执行 | 仅选择化名整理结果，冻结为redacted |

材料任务请求可带`project_id`：服务端从该期次配置选流程，拒绝不一致的客户端模板，原文模式不派脱敏；新任务冻结模式及处理配置，历史任务不切换。未带项目上下文的全局库操作仍可显式选择模板，供不同项目共享已处理版本。旧字段映射模型配置不再用于派发或执行。化名方法与执行适配器分离：当前接`runAgent`，未来API Agent后端可实现同一任务/结果接口，尚未宣称该后端已实现。

本期可先加载已提取、尚待脱敏的材料，点击“处理材料”进入带期次上下文的材料页；选择aliases来源时须取得整包脱敏结果，整理可选。改变本期模式只影响新题；既有题目依然按题目快照执行，禁止作答/评分临时重读当前模式并切换材料。成功消息或阶段文件不等于发布成功：以library_jobs.succeeded和对应正式结果可读为准。

## 页面与接口

化名脱敏的`POST /revisions/:id/jobs`请求可显式提供`agent_settings:{model,reasoning_effort}`，仅覆盖该次任务并参与幂等摘要及配置冻结；省略时读取共用处理设置中`redaction`的Agent模型和强度，所有项目使用同一默认，不读取项目Agent默认。仅历史共用配置仍为API格式、缺少Agent模型时回退系统Agent默认。单次覆盖不保存回共用、系统或项目设置。只允许用于redact任务，模型真实可用性以本机Codex调用为准。模型和强度仅作当次执行配置，不作为续作计划的准入指纹。

`POST /revisions/:id/mineru-extractions` 导入本机已入库PDF的MinerU桌面端提取结果，不重新OCR。JSON为`{request_key,files:[{file_id,source_sha256,page_count,content_list}]}`，必须完整覆盖版本所有文件；`content_list`使用带`page_idx`的`*_content_list.json`或逐页数组，不能传`layout.json`。程序复用MinerU结构转换器，验证原件摘要、大小、PDF真实页数和可处理正文，在同一事务保存成功extract任务和全部library_documents；保留OCR issues并标明`mineru-desktop`及`model_invoked:false`。相同请求键和内容返回原任务，内容改变需新键；活动任务期间拒绝导入。来源对应是用户提供的桌面结果与原件配对声明，摘要/页数校验不证明OCR逐字准确。导入后复用现有Codex化名、分册、建题和DOCX链路，不更改期次来源设置或旧题。

`POST /revisions/:id/prepared-redactions` 接收 `{request_key,plan}`，由 CLI `library documents import` 调用。协议与坐标见 `cli/README.md`；原文编辑/代称计划私有保存在任务配置，不由普通任务详情返回。安全分册正文和范围进入不可变脱敏索引 `prepared_documents`，随题目来源冻结。带 `codex_plan` 模板摘要的计划按MinerU已提取结构保存分册文书；旧版不带模板的计划继续按提取页文本兼容导入，标记 `structure_mode=extracted-page-text`，不宣称保留表格合并结构。`usable_for_question` 表示机械校验可处理，不能证明主体归并、脱敏或OCR内容人工验收通过。

材料库从本机文件夹直接导入PDF/DOCX/TXT/MD/PNG/JPG/JPEG；DOC/WPS/OFD须先用CLI `library files prepare`预处理。页面默认以文件为中心：原文件、识别原文、单文件脱敏文本、对应版本对照；历史任务放在“处理记录”，按题目汇总使用状态，展开才显示归档/撤回时间线。更新文件创建新集合，不修改旧文件。

- `GET/PUT /processing-settings`：读取/保存全库共用处理配置；PUT必传If-Match版本，首次保存版本为0，冲突409。
- `GET /processing-defaults`：当前系统默认，仅显式应用到共用设置草稿。
- `GET /files/:id/content`：下载原件；`GET /files/:id/preview`：原文件内嵌预览。先核对file→revision→package、执行端、路径、摘要和大小。DOCX预览依赖已安装的LibreOffice（可通过LIBREOFFICE_PATH指定）；不上传第三方，不调用模型。生成副本的分页可能受可用字体和渲染器影响，原件始终保留。
- `GET /revisions/:id/documents?extraction_job_id=...`：成功同集合提取任务的文件摘要/识别问题；加file_id按需读取单文件正文。
- `GET /redactions/:id/preview`：成功脱敏全文（一并返回 `package_name`）；加file_id返回该文件页文本，并返回实际extraction_job_id，前端对照读取这个提取来源。
- `GET /packages?ready_only=true`：在分页前按全部历史可用脱敏结果过滤；`archived_only=true` 列出已逻辑归档包，默认仅返回使用中的包。`page_size`上限500，普通页面仍按需读取30条；每页的包资料、总数和材料使用轻量摘要（主项目、所属期、使用中/已提交）由同一条SQL返回，不带事件详情；新文件版本失败不隐藏旧成功版；POST加载/PATCH选版在包/项目事务锁内再次验证非空且有效的选择。
- `DELETE /packages/:id`：按 `If-Match` 版本逻辑归档；若仍有运行中或排队的材料处理任务则拒绝。不会删除原件、历史、项目加载关系、题目私有快照或归档事件。`POST /packages/:id/restore` 可恢复已归档包。
- `GET /packages/:id/usage`：加载项目与归档/撤回事件。界面按题目汇总当前状态，事件历史保留；移除引用和删除项目不改变全局库包。
- `GET /projects/:id/material-candidates?q=...&page=...&page_size=...&source_mode=any|redacted|original&preparation_state=all|ready|not_ready`：本期材料加载弹窗与CLI建题候选的搜索和分页接口；支持按来源模式与材料整理完成状态在单条SQL内下推过滤，项目占用状态在同一候选查询中投影，避免目录结果后再发N+1查询。
- `GET /projects/:id/loaded-materials/summary?processing_mode=aliases` 返回本期有效引用的材料包数、匹配处理模式且可用数、使用中数和已提交数，供期次详情折叠视图读取。
- `GET /projects/:id/loaded-materials?include_removed=true`：返回本期当前和已移除的材料引用；已移除关系可由 `POST /projects/:id/loaded-materials/:linkId/restore` 恢复。
- `GET /projects/:id/material-uses/:useId/events`：读取单条使用关系的提交/返修事件。`GET /projects/:id/material-uses` 只返回状态摘要，不把全期事件历史放进首屏响应。
- `POST /projects/:id/loaded-materials/:linkId/questions`：按本期出题材料模式从指定脱敏结果或 MinerU 提取版本创建题目；题目名称、场景、角色视角、出题方向、等级和本期标签随请求传入，并进入题目快照及摘要防重键。
- 项目工作流列表只投影页面使用的题目字段及共享材料包来源 ID/名称，不返回 `source_manifest`；单题详情仍按既有接口读取题目材料来源清单。

正文预览上限4MiB，超过时明确拒绝而不是截断。脱敏预览的`metadata_only=true`只返回来源和校验信息，供按绑定提取任务列出全部文件；带`file_id`时按单文件返回正文并限制大小，内部整包索引只做摘要校验，不按其大小误拒单文件预览。原件PDF按原字节返回；DOCX缓存最大32MiB，缺转换器、超时或转换失败显示可操作错误。macOS的部分headless发行版遗漏当前系统字体资源路径，会出现可复制但不可见的中文；转换只在私有临时fontconfig中补入系统字体目录，不安装或修改全局字体。

任务详情只投影身份、状态、计数、安全错误、previous_job_id、extraction_job_id、cancel_requested_at；不返回input/config快照。取消排队任务同步终止，运行任务等待执行器结束；失租不退回排队。重试新建任务并保留来源，使用新的共用配置。旧缺少冻结PDF供应商的任务不能默默改用新环境，需新尝试。

## 验证与维护边界

脱敏派发、执行、导入及建题来源复制前共用 `assertLibraryExtractionUsable()` 检查文件、页数和正文可处理性；整包所有文件均无正文（含单文件全空）时在模型调用前明确拒绝，整包已有非空业务正文时保留同包内的空白页或无文字纯图附件（标记 `empty_page`）而不连坐整包。OCR issues 是识别提示，不能等同于脱敏丢失内容，不再仅凭提示数量阻断脱敏或建题。提示保留在提取文档、脱敏索引及 validation_report.extraction_issues 中，原件摘要、页/字段覆盖及原文定位仍校验。脱敏验收比较已提取原文与脱敏正文的实质内容，允许正常遮盖及无实质影响的格式差异；usable_for_question 表示输入和脱敏产物可用于建题，不证明原PDF逐字OCR准确。此政策不回写历史任务/产物。

以下文件是源码级替身测试，不连接真实 OCR、脱敏模型或外部平台；具体检查边界如下：`storage.test.ts`验证原件内容寻址、字节重校验和文件名边界；`service.test.ts`验证资料过滤/版本、逻辑归档恢复及使用历史投影；`jobs.test.ts`验证提取/脱敏来源校验、执行lane、取消、失租和晚到结果；`projects.test.ts`验证加载关系和选版；`projects-routes.test.ts`验证候选分页、恢复和按单条读取事件；`questions.test.ts`验证题目字段、摘要和脱敏/原文快照；`preview.test.ts`验证正文摘要与文件身份限制；`legacy-import.test.ts`验证旧数据导入不伪装提取/脱敏结果并保留原期关系；`uses.test.ts`验证材料使用签名和跨期/返修状态边界。测试文件存在不代表本轮已运行，也不证明真实 OCR/脱敏质量。

数据库是否具备所需迁移必须查询目标环境，不能由本说明推断。历史检查只证明其记录的时间、输入和范围，不代表当前环境或真实模型质量已验收。

文件系统与PostgreSQL不是同一原子事务；提交未知时保留对象并按幂等key核对，不因单请求失败清理可能已被引用的blob。旧流程保留，不迁移或清理旧业务数据。

原件安装器的临时硬链接清理失败只记录安全告警，不覆盖安装异常；安装成功时仍执行正式文件路径/内容校验并返回installed_new回执，使后续回滚能够核查回收。遗留临时链接不代表原件已登记，本流程不自动扫描删除它们。

普通上传和历史导入在安装前按摘要排序取得同一组事务锁，持有到登记/提交结束。仅当ROLLBACK成功后，回收器重新取得相同锁并查询是否存在任一执行目标的file blob登记；只对本次installed_new=true、查证无登记且路径/类型/摘要/大小一致的原件删除。复用文件、已有登记、回滚未知、核查失败或锁等待超限均保留；回收事务锁等待2秒、语句10秒，不自动重试，也不覆盖原上传错误。COMMIT回执丢失但实际已提交时，登记存在会保留文件。installed_new是临时安装回执，不持久化到blob身份；本轮没有目录扫描、历史回收或业务数据删除。所有共享同一存储的原件写入口须一起加载新代码；SQL替身验证不等于真实PG锁竞争或实体多进程验收。

材料包列表支持 `q`、重复的 `project_id`、`redaction_state=all|ready|not_ready`、`preparation_state=all|ready|not_ready` 组合筛选，筛选在分页之前执行。项目多选取当前有效加载关系的并集，忽略移除关系及已删除项目；脱敏状态按是否存在成功且可用于建题的版本判断，兼容原 `ready_only` 参数。整理筛选只统计当前文件版本已发布且任务成功的整理结果，不把旧文件版本、排队或失败任务计为已整理；整理表尚未启用时已整理为空、未整理为全部。`GET /api/material-library/project-options` 提供未删除项目的轻量选项。


## 主项目期次与历史入库衔接

`uses.ts`维护独立于题目生命周期的材料使用账：普通加载仍禁止同主项目跨期重复使用，同原期允许返修；submitted回到in_use必须填写原因并保留事件。显式跨期复用可在`POST /api/projects/:id/loaded-materials`同时提交`reuse_source_workflow_id`和`reuse_direction`，原题须属于同主项目原期、使用同包且步骤4成功，新方向不能为空且不得与原题已记录的方向相同。复用关系只引用原期永久占用，不转移、释放或新建使用账；来源和方向写入加载关系后不可更改。随后建题请求须使用完全相同的`authoring_direction`，按当前期次冻结附件和配置；模型不读取原题内容，实际任务差异仍须人工复核。此入口未提供页面或CLI快捷选项。`legacy-import.ts`提供旧材料预检、入库原件/提取结果导入及原期关系激活，不导入旧脱敏成功状态，不修改题目私有快照。来源映射保存在legacy_material_imports，不能替代question_library_sources。

历史同步通过HTTP的legacy-material-imports接口执行；预检摘要用于apply时重验。上传平台事实只能按真实回执另行登记，归档成功不等于提交成功。

## 使用账与执行位置的准确边界

- 主项目内的占用按同一 `package_id` 或完整原件集合签名判断。签名对原件 SHA/大小去重排序，不受文件名和顺序影响；它不是任意部分重叠检测。同一期每个活动材料包只能创建一道活动题；软删除旧题后可创建替代题，历史仍保留。包名明确标注L2–L5时，建题目标等级必须一致。同一主项目其他期普通加载不能重新占用；显式跨期复用须记录原题及新出题方向，仍以原期为占用者。返修回到原所属期，事件账独立于题目保留。
- 使用状态更新必须带原因和乐观版本。登记 `submitted` 时，`evidence` 必须包含非空的 `platform`、`project_id`、`task_id`、可解析的 `submitted_at`、`receipt`；字段完整性校验不等于系统已向外部平台验证真实性。
- 普通上传当前将原件安装为 `storage_target=local`。任务要求所有原件目标与 `execution_target` 一致，服务器执行并不自动搬运原件；题目来源私有复制当前也要求本机可读来源。旧 remote-material 同步接口处理旧工作流，不负责搬运全局材料库 blob。
- 建题请求用 `request_key` 防重，同时校验 `expected_link_version`；来源字段为 `redaction_id` 或 `revision_id` 二选一，并与本期出题模式一致。成功后冻结快照，后改期次设置不切换旧题来源。

旧材料导入默认 `dry_run=true`，apply 必须显式传 `dry_run=false` 和预检的 `expected_source_digest`。只有所有文件均有校验通过的旧提取结果，才登记完整成功的导入提取任务；部分提取不冒充完整成功。激活仅衔接原期材料引用/使用账，可能保留未选版本，仍需选取可用来源才能新建题目。


## 脱敏模板

当前执行分支按来源和操作选择，不是依次运行两套脱敏：

| 操作/来源 | 实际执行入口 | 结果及后续 |
| --- | --- | --- |
| 上传文件集合 → 入库 | `createLibraryRevision()` → `intake`内部任务 | 校验原件和清单；不自动提取或脱敏 |
| PDF/DOCX/图片提取 | `extract`任务的API执行通道 → PDF使用冻结provider，DOCX与PNG/JPG/JPEG使用MinerU API | 冻结提取文档；图片为单页结构；不冒记为已脱敏 |
| TXT/MD提取 | `extract`内部任务 → 本地解析 | 同一提取文档契约，不调用OCR模型 |
| 整包化名模板（默认） | Agent消费池 → 语义计划编译 → 既有结果事务 | 人名保留姓氏、名字同音或近音换字；单位字号谐音替换，类型/行业/组织形式保留；法院保留、精确编辑与结构分册；按冻结执行预算，私有进度保留 |
| 原文建题 | 成功提取版本 → `createLibraryQuestion()` | 冻结`original`来源；可不脱敏 |
| 脱敏建题 | 与本期处理模式一致的成功脱敏结果 → `createLibraryQuestion()` | 冻结`redacted`来源；下游不再选择模板 |

CLI与HTTP的计划入口共用`shared/material-preparation.ts`的`validateMaterialPreparationPlan()`；随后按具体来源校验精确编辑、结构和全文覆盖。没有模板字段的旧计划继续兼容；显式模板的`template_id/template_digest`作为审计记录保留，导入不再因当前模板摘要变化而拒绝。

旧文本计划只产出编辑后文字，由导入入口构建明确的段落结构；不沿用编辑前的表格/段落对象。整包模板计划才通过结构编辑器生成编辑后结构，避免正文与旧结构不一致，也避免把旧文本计划冒记成保留原结构。

模板与材料包、项目身份分开。`GET /redaction-templates`读取模板提示词、workflow及digest；目录仅列当前Agent模板；旧mask模板解析和字段映射执行已删除，显式mask不再存在于模板目录；读取旧共用设置时只读过滤旧模板，不回写SQLite，显式保存仅接受Agent模板。省略模板时使用aliases。共用设置可保存最多20项`redaction_templates`，每项id/name/prompt独立，workflow固定codex_plan；新安装或已保存空数组时提供内置Codex整包模板；不保存密钥。

旧`mask/field_mapping`冻结任务也不再执行或复用模型结果，执行入口明确拒绝，需重新创建Agent化名任务；数据库历史结果只读展示及其原身份保留，不删除业务数据。
- `codex_plan`：默认aliases模板，省略template_id也选择它。每次入队读取共用SQLite配置数据库中的提示词并冻结模板及系统Agent模型；默认由既有Agent消费池整包执行；显式api_settings使用API消费池，均不调用旧字段映射引擎。`shared/agent-material-plan.ts`将完整ID/文本结果与结构块范围编译为既有精确计划，再做无重叠/全文覆盖/结构校验。冻结原结构、ID文本结果和阶段进度保留在`jobs/<job-id>/private/`（700/600），不进入题目或交付。任务领取后沿用冻结预算生成deadline，截止停止子进程并以agent_redaction_timeout终结，不自动重试。显式重试仅要求同包、同revision、同提取任务和同任务类型；模板、模型、规则或后端变化不拒绝续作。宿主仍用当前编译器校验ID、覆盖及结构。人工CLI精确计划的模板ID与摘要只作审计记录，不作导入准入门槛。

模板计划沿原提取structure应用字段内编辑，保留行列和rowSpan/columnSpan。跨字段编辑、切断表格或列表、正文覆盖/结构投影不一致均拒绝；原始结构缺失不得静默回退。CLI原文单文件返回structure和field_ranges供定位。索引prepared_documents包含分册document，供通用材料DOCX和Work五件套共用；旧文本型分册仍走兼容渲染。结构保留不等于原始OCR结构准确，须渲染核查异常表格。

新结果不自动选入项目或修改旧题；新题按已有来源快照机制冻结具体结果。无需新增表迁移；模板提示词保存在本机SQLite，期次处理模式保存在PostgreSQL的project_step_configs.config.material_processing_mode；题目、答案、评分与归档不自行选择模板。

历史导入曾将 PDF 的识别类别 `scanned`／`text` 写入原件 MIME。再次上传相同 PDF 时，入口在文件签名、SHA、大小和受管路径一致后，仅兼容这两种历史类别并复用不可变对象；其他类型冲突仍拒绝，不改原件字节或题目快照。

同字节的TXT/MD可以复用一个原件对象，文件集合仍保留各自文件名、位置与脱敏声明；复用不改旧对象MIME，也不放宽PDF/DOCX等二进制类型冲突。提取时以本次文件名确定TXT/MD解析路径。

## Agent材料执行与验收

### 可选API执行后端

`aliases/codex_plan`表示化名方法和计划协议，不等于固定模型后端。默认读取共用脱敏Agent设置，优先级及历史回退见上文；新建redact任务可显式传`api_settings: ModelApiConfig`，与`agent_settings`互斥，完整非敏感配置进入请求幂等摘要和冻结快照，使用现有API消费池。未指定时不使用通用API默认值替代Agent。不修改共用默认设置或历史结果。

材料整理（`prepare`）可显式传`web_settings:{provider:'deepseek'|'gemini',thinking?,model_label?}`（`shared/web-agent.ts`校验），与`agent_settings`、`api_settings`互斥；冻结到`config_snapshot.web`，`executor_kind='web'`、lane=`web`，仅允许本机目标且需要`EXECUTION_QUEUE_MODE=local`，legacy队列模式或需要逐图判断的材料（`image_review_required`）返回409。材料脱敏（`redact`）只接受离线作业台设置 `web_settings:{provider,mode:'offline',task}`（本机目标；冻结为 `settings.redaction={provider:'web',web,prompt}`，`redaction-runner.ts` 改用 `web-executors/redaction.ts` 的 `offlineMaterialExecutor`，外部调用operation为`library_preparation_offline`），自动网页设置返回400；提取（`extract`）与入库（`intake`）不接受`web_settings`。迁移见`064_web_agent_lane.sql`；浏览器传输与站点交互见`server/web-agent/`与`server/web-executors/`。

`agent-redaction.ts`维护共用输入准备、预算、续作私有产物和最终编译。`api-redaction.ts`只适配模型调用：将同一source/schema/提示词和可用续作计划内联给`llm-api`；宿主执行同一`compileAgentTextMaterialPlan()`，反馈校验错误供模型在剩余预算内修正。API没有本地shell/读文件能力，不把工具脚本作为可执行提示发给模型；供应商失败不自动重试，相同无效计划停止。Agent与API的已有计划可在同一稳定来源上续作；后端或配置变化不作为拒绝条件。结果沿原redaction-runner事务发布，不新增一套脱敏处理链。

此能力当前通过HTTP任务参数选择，未增加页面选择器或CLI快捷参数。源码和单元测试不代表已运行服务加载；八包真实对照只在本地生成产物，不验收业务库发布，见`执行观察/api-aliases-20261027/对比报告.md`。

文本协议固定为`id-text-v2`，常量、schema和编译器以`shared/agent-material-plan.ts`为准。`source.json`的texts按阅读顺序只包含`{id,text}`：每个段落、列表项、表格单元格、表题或脚注分别定位。文本ID为“文件/页作用域＋原块ID#字段路径”，例如`f1p1/b0-1#text`；单元格使用`#rows/0/cells/0/text`，列表项使用`#items/0`。有效原块ID不再重编号；原ID缺失或重复时，仅定位键使用冻结块位置补充区分，原结构ID不改写。字段坐标由当前块直接枚举，不按原块ID反查，也不以正文作为身份键。同文不同ID仍是不同位置。模型返回完整同ID文本列表、文书首尾块范围及疑点；未修改字段原样返回，明确删除返回空字符串，原空字段保持空字符串。模型结合整包上下文统一化名和处理敏感片段，程序保留原页、标题层级及表格合并关系，按ID回填并生成实际变化区间的精确坐标，避免把整个字段均标成变化。分册范围通过块索引定位，坐标偏移按页累计并二分查询。

Codex、API、本地校验器与宿主发布前统一调用`compileAgentTextMaterialPlan()`，拒绝旧entities/edits结果、混合格式、未知/重复/缺失ID。旧entities/edits计划和v1位置ID结果通过`compileAgentMaterialPlan()`只读重验，不能冒充新任务结果；历史结构若原块ID重复且无法证明旧映射无歧义，明确拒绝重验。旧协议或未冻结协议的待执行任务须显式新建，不自动调用模型转换。重复扫描按冻结模板保留并关联。成功结果继续进入`library_redactions`及`prepared_documents`/题目快照链路，不增加表迁移或改变DOCX结构契约。

新派发的`config_snapshot.text_protocol`、私有校验上下文、正文索引和验证报告仍作审计记录，不作为续作准入指纹。续作只按同包、同revision、同提取任务和同任务类型复制`material-plan.json`与`progress.json`；当前编译器仍拒绝未知/重复/缺失ID、覆盖不全和结构冲突。新契约不再要求模型返回主体映射表，`entity_count`为null表示未统计，不作为零主体。结构/ID通过不代表脱敏零遗漏，也不改变现有unresolved的技术发布语义。

边界不清的连续附件可完整保留为组合文书；身份归并不明时不强行合并，分别处理对应字段文本并记录疑点。未确认的归并或精确分册写私有非阻断疑点；隐私处理仍由本次冻结模板指导Agent；unresolved保留原始语义标记，不作为技术发布否决。正文无法完整覆盖仍阻断。

Agent完整语义计划交付到固定私有文件`output/material-plan.json`（结构见任务内`plan-schema.json`），最终消息仅声明`plan_file`；执行器在Agent正常完成后读取该文件并编译发布。阶段文件或成功消息本身不等于发布完成；最终路径声明错误以`agent_plan_file_declaration_invalid`记录，声明正确但文件不存在以`agent_plan_file_missing`记录，空计划和源文覆盖缺失仍分别报告对应校验错误。不从聊天摘要补造正文，也不要求模型再在最终消息重复整份大JSON。

私有`validate-plan.mjs`在编辑重叠时同时输出`validation_details`，包含冲突字段ID、零起始计划编辑或主体/变体序号及字段内坐标，帮助Agent修正具体条目；不输出原文，不自动删除冲突编辑或放宽校验。标题内容由Agent按本次模板生成，工具及宿主共用的编译器不检查标题是否包含主体原称或敏感号码；显示标题与安全文件名分离，结构及覆盖校验保留。

编译器不再按标签/正则猜测姓名、号码及地址残留并否决发布。续作仅复制同源计划和进度，不再复制已停用的残留匹配反馈；旧私有记录保留原样。精确编辑、来源、结构和覆盖仍验证。

`agent-redaction.test.ts`和`api-redaction.test.ts`以注入执行器验证新ID文本输入、生成校验器、同源续作、API修正及正常发布事务；不调用真实模型或业务数据库。`shared/agent-text-material-plan.test.ts`覆盖重复/缺失原块ID、跨文件隔离、空表格行、合并单元格、长度变化和非法返回ID；`shared/agent-material-plan.test.ts`保留历史主体/编辑计划基线。真实模型语义质量与服务运行情况须单独核实。

### 已发布结果的程序复核

`POST /api/material-library/redactions/:id/revalidate`仅适用于程序Agent产物。它按当前编译器读取同一私有输入/计划，将复核追加到处理job的`result_summary.latest_program_validation`与历史数组；`library_redactions`产物行保持不可变，原任务status不改。读取可用版本、加载及新建题目同时排除显式复核失败的结果；旧题冻结快照不切换。缺少私有证据时不能宣称重新验证成功。显式续作可引用同包、同revision、同提取任务的redact任务，经当前编译器验证后生成新结果，不覆盖旧版。

身份和边界疑点作为私有说明保存，blocking标记、说明定位或缺少化名映射不单独阻止技术发布。真正的编辑和分册仍须定位有效原文字段/结构块。review-hints.json仅作阅读导航。

材料文本的HTML/XML、实体及文字转义残留统一由`shared/material-markup.ts`生成局部编辑，并由`scan-noise`在提取发布与脱敏计划编译中应用：标签外壳移除，标签内文字保留，多层实体还原；法规名称与比较符号保留。它不改DOCX、不整字段覆盖已应用的化名/号码遮盖，原始OCR及清理审计沿原发布机制保存。

Agent返回计划后，编译器（`compileAgentTextMaterialPlan()`）自动在保留完整 `table`/`list`/`code`/`formula` 结构与前块 `followsTimeLabel` 语境的脱敏后副本上，执行最多 3 轮不动点收敛的 `cleanScanNoisePages(..., { englishOnlyParagraphs: false })`（覆盖 Agent、API、离线三通道，连同模型改写相邻或新引入的 `[code]`/`[Code Image]`/`(No text to output)` 及嵌套实体占位符一并清理），再调用 `shared/scan-noise.ts` 的 `findScanNoiseEdits()` 将整页/跨页确定性 OCR 占位符、扫描时间戳及有扫描/跨页证据的页角码清理合并入精确原文编辑，随后重新计算分册范围并校验完整覆盖。普通独立数字行保留；前一非空块明确为金额、数量、编号等短业务标签时，扫描号或跨页证据也不能据此删除其数值。此保护不覆盖全部业务语义。表格/列表不参与页角数字推断，已提交编辑覆盖的纯数字候选不重复清理。技术校验不证明所有业务数字均已语义核验。规则与边界唯一说明见`shared/README.md`。清理可能使分册片段只剩换行，prepared-structure保留其精确覆盖，DOCX渲染跳过空段。旧API字段映射执行已删除。既有发布结果和题目快照不追溯改写；存量材料可主动运行 `bun run ai-distill library purify` 逐件核查/净化，或重新生成新版本。


## 停止、原因与提取续作

库runner将同一个本任务AbortSignal绑定到withTaskSignal上下文，网络、Poppler及解压共用取消；已领取但尚未开始的job在worker停止后不调用供应商。任务截止以领取时冻结的deadline为准，不自动续期。finishLibraryJob在发布事务的关键边界检查本任务取消，仍保留取消标记、租约和截止的数据库条件，未完整发布的结果不能进入加载/脱敏/出题。

新任务停止原因写入`result_summary.execution_stop`，保留其他摘要；用户取消和worker停机仍为cancelled，超时、心跳不可用与失租按失败/提交权处理。cancelled.error_code继续为null，数据库cancel_requested_at在终态竞争时优先；历史没有该元数据时不推断取消原因。更新未命中当前租约时只报告终态未写入，不覆盖新owner，也不宣称已经改成失败。提交回执出错后若按同job确认已经succeeded，不再次补写失败。

新库提取每个文件完成后在`<STORAGE_DIR>/material-library/jobs/<job UUID>/extraction/<file UUID>.json`原子保存私有检查点（目录0700/文件0600），记录完整文档、产物SHA和实际provider。显式`previous_job_id`重试只按文件ID、原件SHA、检查点产物SHA及页结构复用；供应商、转换版本、配置、模型和调度预算不作为准入条件。旧检查点中的身份字段忽略，但仍校验文档与原件完整性。request-key变化本身不影响复用。损坏、不匹配、缺失、不可读或不可写检查点都降级为正常提取/继续，不为辅助缓存阻断任务。

每次命中的检查点写成本job进度，仍由原事务整包发布；单个PDF尚在供应商处理中时不支持页级续算或接管远端batch。成功清理本job私有临时目录，失败检查点保留到显式续作；人工清理须先确认job无活动执行，只清理指定job目录，不删除原件或其他尝试。检查点可能含未脱敏正文，不作为公开产物和日志字段。

`extraction-recovery.test.ts`使用临时存储、假提取器和SQL替身覆盖多文件恢复、缓存降级、权限/来源不匹配和停止分类；不证明真实PostgreSQL事务或MinerU质量。本轮变更不自动启动服务或恢复业务批次。

本模块local队列模式的派发归属、指定ID领取、取消及恢复接入共享[执行队列](../execution-queue/README.md)；业务输入/结果契约保留，默认兼容模式不代表业务环境已切换。

材料失败结算的local恢复：处理器判明失败后先持久化安全终态与原租约，再写PG。暂时写入失败保留result_pending_commit；恢复仅调用原失败结算，不再读取原件或调用处理器。仍核对原租约及取消优先级；未知失败不按日志猜测重放，详见[执行队列](../execution-queue/README.md)。

任务详情在local模式为queued/running结果附加execution投影，按PG归属及代次核对本机队列；业务status原值保留。待核实不伪造失败、不自动重试；终态不附加旧执行投影。

### 取消语义门禁后的成功边界

Agent自检、宿主发布及显式复核共用同一编译器。成功表示原件与来源、精确编辑、结构及全文覆盖满足执行契约，不表示独立隐私审查通过。既有失败/复核记录不自动改写；新结果按新编译器生成，旧结果需显式复核或新尝试。标题可包含冒号或较长文字，文件输出使用净化并带序号的名称，不以标题格式否决整包。跨文件文书仍逐块保留来源和完整覆盖。

任务入队冻结共用execution.task_timeout_ms（可配置上限35分钟）；单次request_timeout_ms仍以30分钟为上限。领取生成deadline，runner和Agent按剩余预算执行，不再多层夹断到固定10分钟。修改共用配置仅影响之后新建任务，不延长已经冻结或开始执行的任务。取消、心跳、租约和发布期限保持。单任务worker复用此期限，不另起固定10分钟终止器；排队等待仍服从并发槽位。

生命周期回调由[同步增强层](../lifecycle/README.md)统一注册，事件接入现有执行/保存边界；无注册时保持原流程。

## 项目生命周期隔离

全局入库、提取、脱敏保持通用处理，无项目上下文时不套用某个项目规则。建题事务取得原锁后调用`lifecycle/steps.ts`的materialQuestion策略；Work一包一题由`lifecycle/projects/work.ts`注册，其他项目默认无此限制。原singleQuestionPerPackage导出保留为策略兼容门面，不再自行判断项目名称。材料占用账、快照、版本及事务约束不迁入项目策略。

本机明确新派发可在同一事务替代他机尚未开始的同范围待办；运行、结果未知和续作仍受保护，新派发失败则旧意图变更回滚。适用范围、共享状态兼容与验证边界见[执行队列的跨机准入](../execution-queue/README.md#他机未开始待办与本机明确派发)。

## 材料整理与使用范围

候选工作分析复用组合的 `core_work`、`deliverables`、`notes`：分别记录待处理工作、成果接收人与用途、实际依赖及适用核验。材料整理页在“候选工作分析与任务组合”直接展示工作、成果用途及说明；旧记录无说明时显示缺失提示。整理结果随建题冻结。豆包高经济价值（含返修）与 ALE专家出题（含 B 组）步骤 4 只沿用可见范围和文书结构，不向作者传入 `material-scope.json`。旧整理结果不自动补分析；新提示词须由运行进程加载后用于新整理调用，已保存结果及完整检查点仍按既有复用规则处理。

`preparation.ts`复用`library_jobs(kind=prepare)`读取成功提取或脱敏结构，一次返回逐份描述、可见性、总摘要、组合及整包出题支持度。逐份描述可附 `hidden_texts`：Agent 指出完整独立段落的广告、水印、无关页眉页脚及仅用于原件分页的页码行，编译器要求原文精确命中并附理由；未命中则保留。病例编号、检查编号和正文引用页码仍作为材料内容保留。整理投影和图文导出只在显示副本隐藏，原始提取和旧题快照不变。默认走本机Agent；单次请求显式传`api_settings`时改走API槽位，`api_settings`与`agent_settings`互斥，来源绑定、输出schema、编译和发布共用原路径。API配置不保存密钥，执行时从服务进程环境读取；失败不自动切回Agent或重复调用。整理不作默认选择、不裁剪材料，也不增加步骤编号或前置审批；原文整理绑定成功提取任务，脱敏整理绑定成功脱敏结果；缺失、失败或摘要不完整时，建题仍可使用完整材料。prepare不参与提取/脱敏的revision互斥，默认不自动派发。

HTTP：`POST /api/material-library/revisions/:id/prepare`接收`request_key`、`redaction_id`或`extraction_job_id`，可选`project_id`、`agent_settings`或`api_settings`；`GET /api/material-library/packages/:id/preparations`列出最近结果，表存在时直接查询一次，缺表返回`available:false`，其他数据库错误继续报错；`GET /api/material-library/preparations/:id?include_content=true`读取完整文书。状态和取消沿用jobs接口。同请求键恢复原ID；同来源/项目/模型及规则的成功结果或本机在途整理复用；成功结果可只读复用，不认领他机在途任务。新任务按来源目录固定材料ID、标题、顺序及全部结构块，模型只返回描述信息，不接收重分册的块ID或标题。已有脱敏分册直接沿用；未分册原文按原文件保留，不在整理阶段拆合。摘要缺失不自动补调或新增材料，保持空值并生成技术提示；边界疑点记入notes，交回上游处理。未知或重复描述不替换来源正文，不阻断建题；模型结果未知不自动重调。

总摘要由Agent根据最终目录、逐份描述及原文概括法律关系、材料构成、主要事实和程序状态，不写整理数量或处理进度；数量由程序计算。单次调用使用本次deadline及完整响应检查点。组合须明确主体、工作、信息时点、交付用途及可见依据；分别处理事件、凭证申请、取得及送达时间，时间不明时注明阶段或适用条件，不猜精确时点。多组选用须同一服务主体、案件与工作关联、场景相容；程序只核验字段和可见引用，不将结构校验冒充语义审查或增加整包准入门槛。

建题POST不接受候选或文书筛选参数。服务端按材料包、revision、脱敏/提取来源摘要及项目自动匹配成功整理；匹配后将摘要、支持范围和可见性冻结到题目来源快照。人工材料预览仍可读取全文；标为隐藏的文书不发送给出题和作答模型，评分使用本轮作答冻结的同一可见脱敏材料输入，材料DOCX同样只纳入可见文书，四个环节范围一致，题面、标答和rubric不得依赖隐藏文书。该规则默认作用于新建出题与作答；材料包重新整理成功后，未归档且无活动任务的既有题目可通过`POST /api/workflows/:id/material-scope`或在重新派发出题（`enqueueAuthoring()`）时将题目来源快照的`material_scope`同步为同来源最新成功整理结果，已归档或运行中的题目仍保持原冻结快照不变。

隐藏须绑定明确候选组合，只用于该组合要求生成的同类现成成果，或形成于组合信息截止时点之后且会直接给出待考结果的材料；隐藏后必要案件信息仍须由可见材料支持。没有有效候选组合时程序将全部文书恢复为可见。判决、裁定和执行记录不按文书类型机械判断；混有不可拆分必要案件事实的材料保持可见，并放弃会被其直接泄露的候选。重复文书应采用一致可见性。实际OCR疑点或材料冲突记入逐份`notes`；`warnings`仅由编译器记录摘要缺失、结构/组合引用无效及无候选隐藏回退等实际问题，不采纳模型的正常过程或功能说明作为警告。新规则不回写历史整理结果或题目快照。

`question_support`独立评价可见材料能否支撑单方法律实务题，仅供材料库查看与候选准入，不与文书`visibility`混用，也不经`visiblePreparationContext`写入作者的`material-scope.json`。Agent只返回五个0至2分维度及理由、允许题型和不能确定的结论；程序计算总分和状态：8至10为`usable`，6至7为`limited`，0至5为`dangerous`。危险结果不保留候选组合；8至10却没有有效候选标记为`preparation_error`。历史结果缺少该字段时继续按原结构读取，不反推分数，不把材料数量或候选数量作为得分依据。

新整理结果的`document_count`只数完整文书；未归类分组及其结构块单独计数。来源已有类别时沿用，否则Agent只判断现有整条记录的类别，不改变边界；空白、残片、无法确认完整文书或未分册合订文件按未归类保留，全空记录由程序排除完整文书计数。旧结果没有`unit_kind`，其`documents.length`只是整理记录条数，不能当作真实文书份数；详情会显示记录条数、摘要非空数和真实份数未知。出题Agent实际采用的方向、主体、场景及`deliverables`保存在`step_attempts.result.material_scope_selection`（步骤投影也返回该字段）；主组合与`additional_combinations`附加组合均保存在该JSON中；历史单组合仍兼容。`question_material_scope_uses`只保留方向+场景参考索引，冲突不阻断题目保存；每题实际交付以尝试JSON为准。无需新增数据库列或迁移。无法可靠解析的历史题不自动回填；整理结果需要051；053参考索引缺失不阻断整理上下文冻结或出题保存。旧题快照不追溯改变。

`preparation.test.ts`以SQL/Agent替身和临时文件验证摘要编译、材料完整性、作者输入和组合重复登记；不证明真实Agent分析质量或业务环境已经迁移。CLI语法见[CLI说明](../../cli/README.md#材料整理)。

### 整理显式恢复与预算

prepare请求可带`execution_timeout_ms`（1000至86400000毫秒）。未显式指定时，文件型 Agent 超过100个整理单元按实际分段数计算，上限24小时，每段预留4分钟，另留30分钟用于全卷汇总。单次整理、API 和网页通道默认30分钟。该值是截止上限，完成即释放槽位。入队时冻结本次预算，prepare 领取任务时使用该值。`POST /api/material-library/jobs/:id/prepare-resume`接收新`request_key`和可选预算，只允许失败/取消的prepare，继承来源、项目和模型，创建新job并保留`previous_job_id`；活动/成功任务不续作。续作只校验同材料包、同revision、同提取/脱敏/项目来源；规则、模型、引擎和提示词变化不作为拒绝条件。相同request-key仍查回原回执。

单次完整响应在私有preparation目录原子保存`checkpoint.json`。显式续作在稳定来源相同时复用具有完整`response`的检查点，不再比对引擎、规则、模型、提示词或schema指纹；当前结果编译仍校验字段、ID及结构。未完成调用或残缺文件不复用。每次复用复制到本次私有目录；不自动重试、不启动worker、不延长原任务deadline。

CLI的start/resume/diagnose使用同一HTTP契约；diagnose只返回状态、停止原因及结果计数，不输出正文、摘要、备注或模型私有事件。CLI语法唯一来源见[CLI说明](../../cli/README.md#材料整理)。隔离测试证明检查点身份和调用次数，不能证明正在运行的服务已加载新代码。

### 心跳瞬时故障边界

库任务每15秒更新心跳。单次心跳SQL使用驱动10秒读取时限；查询超时按写入未确认处理，连接退出连接池，避免一条悬挂心跳长期占槽。数据库写入异常时仅在最后确认的租约有效期内继续等待下一轮心跳；成功后按请求发起时刻加120秒保守更新本地租约期限。独立租约计时器覆盖数据库查询悬挂；到期停止并记录`heartbeat_unavailable`。明确取消、失租和任务总期限继续立即生效；发布事务仍检查数据库租约。该机制不重新派发任务、不延长任务总预算。连接池获取等待另受数据库连接配置约束，驱动超时不证明服务端写入未发生。

当前整理输入由`readPreparationSource()`查库，并通过与出题/作答共用的`documentPagesToModelText()`转换为保留页码/表格关系的完整正文。Agent通道将每份正文写入私有任务目录的`material-NNNNNN.txt`，`materials.json`保存固定ID、标题、文件名及字符数；现有执行沙箱完整复制这些文件，请求只包含固定任务指令，不内联材料正文。要求按清单逐份读完，长文分段读至末尾，保持化名、数字、日期及未知信息边界；不截断或预摘要来源。API仍内联正文，网页通道仍按原材料JSON标记上传，不假定其支持本地文件读取。新Agent响应及显式续作检查点在发布前检查ID集合一一对应、逐份及总摘要非空，失败保留诊断且不自动补调；轻微警告沿用原编译规则。超过100份记录的整包改为按最多40份及约9万字符分段阅读，保存逐段完整响应检查点，再用全部逐份描述生成全包总摘要、组合和支持度；执行预算仍从同一个job截止时间扣减，不自动延长或无限重试。分段无法可靠确定隐藏时保守保持可见。明确返回“未完成核验”的占位摘要或全部标签为空时拒绝发布。历史成功结果读取不追溯拦截，结构覆盖通过不代表事实忠实度已验收。程序继续持有原结构并绑定返回元数据。页面重新整理以`force`显式跳过成功结果复用（在途仍复用）；列表按稳定来源和项目过滤，建题按同包、同revision、同提取/脱敏来源且项目专属优先匹配，不校验整理引擎指纹。旧任务检查点和题目快照不改写。

默认执行预算为30分钟；耗时观察不作为主动停止门槛。已领取任务使用冻结预算，终态后只能通过显式`prepare-resume`指定新预算续作，不自动重发未知调用。


材料整理进度复用library_jobs.progress：prepare_input准备输入、agent_analyzing等待Agent完整返回、parse_result核对JSON、publish_result入库。phase_started_at记录阶段开始，附带材料条数等计数，不记录正文或伪造分析百分比。终态以job.status为准；进度写入失败只记录安全告警，不使有效结果失败或重调Agent。旧在途任务不会补造阶段。


## 原子提取入库（054，源码已接入；应用迁移并加载新版API/worker后生效）

独立材料 API 可设 `ATOMIC_IMPORT_EXECUTION_TARGET=server`，新原子导入任务归属 `server`，由同一存储目录上 `WORKER_MODE=materials`、`MATERIAL_EXECUTION_TARGET=server` 的 worker 领取。默认仍为 `local`；执行目标参与新请求的幂等摘要，切换目标不复用旧 request-key。该设置仅影响新提交任务，不迁移已有任务或对象，且要求 API 与 worker 共享本机 `STORAGE_DIR`。

新上传不再先创建包或文件集合。`POST /api/material-library/imports`接收multipart的`name`、UUID `request_key`和1–100份`files`，返回独立提取任务ID及202；原件只放私有任务暂存目录，正式`library_packages/revisions/files/blobs/documents`尚无新增数据。共用设置及供应商冻结后复用原API/internal槽位，不另建worker、不超额执行。

整包全部文件完成提取并有可用正文后，原发布事务内创建包（或锁定既有包并检查If-Match）、版本、原件与提取正文，绑定任务到版本并标记成功；任一校验或数据库写入失败则整个事务回滚。新版本不会先替换已有成功版本。更新入口`POST /packages/:id/revisions`也返回独立任务，正式版本仅成功后产生。旧空包创建`POST /packages`返回410，客户端应改用imports；上传成功不是入库成功。

`GET /imports`只列最近50条独立任务摘要，失败只在这里/任务详情显示错误；成功后返回正式package_id/revision_id。相同键与内容恢复原任务，包括失败终态，不自动重提取；失败后重新选择文件提交新任务。临时文件在成功或已确认的失败后清理；进程中断/提交回执未知时先对账，不为清理删除可能已成功登记的原件。

迁移054允许独立任务在尚未发布时不绑定正式包/版本，仅允许发布事务一次性绑定冻结身份；延迟约束阻止新包、版本和原件在没有完整成功提取时提交。迁移不清理或回写历史失败数据，也不取消在途作业。原API、worker和旧客户端需协调更新，不能只部署前端或只重启单个旧消费者；未迁移时新imports明确503，禁止回退到先建记录。

## 可选图片候选与逐图整理

新原子导入的 multipart 请求可传 `preserve_images=true`，默认 `false`。可选 `image_review_files` 是与上传文件一一对应的布尔 JSON 数组；标记为 `true` 的文件必须同时开启保图，TXT/MD 不可标记。上传任务冻结这两个参数，只有标记文件执行图片提取；开启保图但未标记文件的旧客户端请求仍可入库，按纯文本处理。标记PDF优先保存GLM-OCR版面图片裁块，页眉页脚标签作为重复页饰自动排除，其余裁块逐图判断；若无裁块，回退到嵌入图像对象，不支持的编码按对应原页渲染为PNG候选。DOCX提取 `word/media` 中的 PNG/JPEG；独立 PNG/JPG/JPEG 原件作为单张候选。回退的PDF对象按物理页覆盖范围识别整页扫描底图及跨页重复页饰，不作为交付插图。图片内容寻址保存，候选 ID、页码、顺序、类别和摘要写入该文件的提取文档。图片对象与正文在同一成功事务登记，失败不发布半包。TXT/MD 仍走纯文本路径。

脱敏执行器只投影页码、文字、结构和识别方式，不把候选图片或存储路径传给脱敏 Agent。材料整理从数据库读取 `library_files.image_review_required`，仅将可交付插图交给Agent逐张判断（相同摘要图片复用一次判断）；整页扫描底图及重复页饰自动排除，每张决定保存原因和来源。选择 API 整理且存在标记文件时明确拒绝。原文来源题目可通过 `GET /api/workflows/:id/material-image-docx` 下载按冻结逐图决定嵌入图片的图文 DOCX；显式传 `preview_preparation_id` 可在来源、revision 和项目均匹配时预览新整理结果，不修改题目冻结快照。旧PDF候选没有图片类别时一律不嵌入，避免旧快照再次带入整页扫描图。图文版与纯文本版共用 DOCX 渲染器，按正文连续排版并在对应原件页正文后嵌图，不按原 PDF 页硬分页。现有 `POST /api/workflows/:id/material-docx` 保持纯文本输出。此图文版不自动成为投稿附件，也不对脱敏来源拼接未脱敏图像。嵌入对象及页面顺序可核对，但不承诺还原 PDF 的逐像素版式。应用 `063_library_image_review.sql` 并更新 API/worker 前，新参数不能用于业务环境。

### 建题并发与连接占用

建题完整正文预读不加行锁，附件复制仍在事务外；提交时保留原有锁序及来源校验。同一API进程内，同一期次已有建题请求时，新请求在获取数据库连接前返回409；应先按原请求键核对结果，不连续新建请求键重传。此准入不跨进程，正式建题事务使用2秒锁等待上限，跨进程竞争超时回滚；不增加连接池容量、不删除历史结果。源码变更需API进程重新加载才生效。

发布事务在有效租约下取得任务行锁后，runner停止同一行的后台心跳及租约计时器，由事务锁保障独占提交权，避免长事务阻塞自身心跳后被误判失联。任务总deadline与worker停止信号仍生效，取得锁前仍要求有效租约；提交失败仍整体回滚。

## 人工批量处理

`POST /api/material-library/batches/preview` 接收 `{id,kind,package_ids,source,project_id?}`。`kind` 为 intake/extract/redact/prepare，`source` 为 original/redacted。ID 列表固定本次范围，来源与期次模式冲突时拒绝。全局整理允许明确选择原文。预览返回 `items`、`counts.ready/skipped` 和 `manifest`，无可执行项时 manifest=null。结果列明活动任务、已完成、前置不足与归档等跳过原因。

将同一 manifest 提交 `POST /api/dispatch-batches` 后，由 Worker 按容量持久推进。任务冻结 revision、提取或 aliases 脱敏来源；新建派发前版本或期次模式变化会失败并要求重新预览，已落库原请求优先回读，不能因此重复派发。默认复用现有成功结果及既有业务入口的活动任务保护。此入口不自动衔接下一材料阶段。

材料页面支持跨页勾选、全部筛选预览、进度刷新及 URL `batch` 恢复。列表“使用项目”筛选与操作 `projectId` 是独立概念。只读预览不创建任务，正式启动需用户确认范围。

列表的 preparation_status 为当前 revision 最近一次 prepare 任务状态（跨期次与原文/脱敏来源），不等同于所选来源已有可用整理结果。批处理预览仍逐项核对冻结来源。材料表分别显示最新脱敏任务与历史可用版本数，避免历史成功覆盖本轮失败或运行中。
