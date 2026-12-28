<!-- 文件职责：说明豆包高经济价值项目脚本入口和维护边界。 -->
# 豆包高经济价值项目脚本

此目录集中管理主项目各期共用的脚本。

| 文件 | 用途 | 调用方式 |
| --- | --- | --- |
| `delivery.ts` | 从已接受的题目快照按需生成标准答案附件 ZIP 和下载回执。未声明时只记录附件状况 | 服务端步骤 8 通过标准输入调用 |
| `delivery.test.ts` | 核对 ZIP 条目、回执 SHA-256、重复调用、版本冲突及历史兼容 | 运行授权遵循仓库 `AGENTS.md` |
| `ocr/` | 固定第五期样本的 OCR 试跑、抽查、缓存对比及两道真实题目的工作流轮询 | 逐个阅读脚本顶部的影响说明；会调用模型或读取真实案件；`verify-real-question-folders.ts` 会 POST `/load-rules` 并持续轮询，可能改变工作流；多份脚本还会写 `docs/evidence/` |
| `skill/` | 使用固定规则和外部模板生成 skill 候选并记录检查结果 | 会调用真实 Codex；候选写入 `.storage/`，摘要写入 `docs/evidence/`；不自动采用 |
| `name-revision/` | 将私有原件与冻结脱敏结构按坐标对齐，生成第七期逐包主体名称差异候选 | 只读输入、写入调用方指定的 `.storage/` 私有文件；不调用模型或写业务库 |

普通与返修共用此脚本和归档后同步，按工作流及期次隔离产物和目标。服务端由 `server/publishing/project-delivery.ts` 解析 `delivery.ts`，传入已验收的题目快照并在独立进程中运行；脚本文件及整个 `scripts/` 内容会参与归档指纹。项目专用脚本统一放在主项目的 `scripts/`，再按用途归入 `ocr/`、`skill/` 等目录；不放进某一期的 `questions/`、`materials/` 或 `skill/`，避免扫描成附件或规则输入。OCR 子目录中的脚本含固定历史题目、样本和任务标识，只用于对应调查，不是通用命令。

OCR 抽查脚本的若干汇总会写入仓库内 `docs/evidence/`；其中审查记录可能包含源文书短摘、OCR 摘录、材料名或工作流标识。该目录不能当作私有存储，脚本也不会统一脱敏这些汇总。`.storage/` 中的原始 OCR 样本同样可能是未脱敏正文。运行任何固定脚本前，先确认目标输入、外发模型和输出位置符合当前的数据处理授权；不能只因文件名含 `audit`、`review` 或 `quality` 就当作人工验收或安全审计。

## 步骤 8 标准答案附件

当 `question.reference_files` 为非空数组，子进程将冻结的 `reference_answer` 与文件声明交给 [renderReferenceFiles](../../../server/document-generation/reference-files.ts)。DOCX 使用指定段号或全文，XLSX 使用工作表数据，`pdf:true` 另转同版 PDF。内部审改件的 `internal_review` 引用正文意见段，使用原生批注且不直接转 PDF。标答文件只写进 ZIP 内的 `标准答案附件/<文件名>`。作答者使用独立导出的公开题面与材料。这个 ZIP 仅供标答交付，禁止作为作答端输入。

飞书「输入附件」由[发布层](../../../server/publishing/input-archives.ts)在上传时独立封装，只取该题公开材料。归档标答 ZIP、含题面的送测 ZIP 和来源证明均不得放进输入包。

成果目录先独占写入 `标准答案附件-<ZIP SHA-256>.zip`，再发布 `delivery-package.json`。回执绑定工作流、来源、题面与评分版本，`metadata` 保存项目、脚本摘要、结构化标答摘要及每件文件的名称、大小、SHA-256。原输入重试时校验已有 ZIP 后复用。变更来源时只切换同一项目、同一工作流的自有回执，保留原 ZIP。遇到回执归属冲突、同来源不同输入或文件损坏，先核对归档身份与文件，再重试。渲染失败直接报错。

`metadata.office_properties_version` 标识 Office 属性格式，版本 3 仅在应用字段标明导出服务，署名留空，分件来源时间只保存在回执里。旧回执缺此字段或属性版本较早时，下次归档重建文件，内容未变时保留原首建、修改时间和修订号。

同题、同名 Office 分件用 `metadata.office_versions` 记录内容版本；文件名变化视作新件。渲染器与本件内容一致才复用校验过的旧文件及对应 PDF。旧 ZIP 损坏时停止，禁止将同名文件直接认作有效。并发归档通过 `.标答回执发布中` 独占最后切换；发生冲突需回读当前回执。若进程被强杀后有残留，核对无在途发布且已保存现有回执后再处理残留。

归档回执的 `metadata.authoring_finished_at` 对应当前有效步骤 4 尝试，`metadata.packaged_at` 对应这次生成的 ZIP。每件 `office.source_finished_at` 标识该份内容所用的题版，跨题版复用时可能早于当前题版时间。旧件缺少来源时保持未知。

归档完成后用 `bun run ai-distill workflow delivery-package meta --workflow <UUID> --json` 查询，再用 `bun run ai-distill workflow delivery-package download --workflow <UUID> --out <新文件.zip> --json` 下载。

出题时保存完整正文与分件声明。旧题缺少所需声明时，在归档和自动同步前[补入同源分件](../../../toolSkills/doubao-answer-review/references/标答制作与交付.md#出题时声明分件)。`reference_files` 缺省或为空数组时只写 `交付缺口.md` 提示本版没有标答 ZIP，且仅清理指定身份摘要形状的 `交付成果.json`。声明格式错误或转换失败会停止归档。同目录材料 DOCX 独立保留。成功生成标答包时，只清理内容与新旧固定模板完全一致的附件说明。

## 按期次提交飞书

通用表格/字段/记录/附件操作复用[feishu-operations](../../../toolSkills/feishu-operations/SKILL.md)的CLI。归档脚本不直接持有凭证或启动CLI，服务端归档后交付入口负责调用和保存回执。临时管理其他表用通用工具；正式补传仍走原工作流入口，以保留版本核对和业务回执。

飞书同步由服务端[`publishing/feishu.ts`](../../../server/publishing/feishu.ts)在归档提交后执行，不由无凭证的交付子进程调用。达标且归档成功才可提交，按期次写入对应数据表；同步失败可独立补传，不重做题目。项目`delivery.ts`的其他交付物要求保持原约定；其成功不等于飞书提交成功。以归档结果`feishu_sync`中的远端record_id及链接为提交回执。
