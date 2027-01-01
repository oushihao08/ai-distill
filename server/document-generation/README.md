# 公共Office文件生成

## 交付副本

每次实际处理的分件共享同一个 `processing_session.id`，按件保存开始时间、处理程序与已回读验证的增删编号、类型、操作者和时间。完成时间用 `processed_at`。会话记录留在私有回执，命中缓存时沿用原记录。元数据快验同时列出 `tracked_sha256` 和创建至修改的秒差，旧回执缺会话时标明未记录。Word 原生会话标记另查 `rsid_present`。

结构化标答的三项业务属性随分件进入内容摘要及 Office 原件，省略时沿用原摘要算法。显式按题署名时，`stageReferenceAnswers` 先检查绑定与各件声明，再由交付引擎按绑定写入并回读。身份改变仅影响处理副本及联动 PDF。

标答 DOCX 正文实际改动时，`office_verify.py` 在文档对象中按编辑范围生成 `tracked.docx`。修订署名为实际自动处理程序，记录当前时间。不设置会话 ID，不改变原稿的后续修订开关。回读时只处理本次新增的修订，分别核对接受后的正文和拒绝后的原文。此件与段落摘要 `changes.docx` 分别纳入缓存摘要校验。清稿继续由 Writer 保存、回读和转换。原始输入不生成此全文副本。

`office_delivery.py` 将带出处的 `source_record` 逐件写入私有回执，程序总耗时由单调时钟实测。变更出处仅改变回执版本。保留旧回执的缺项。`attachment_metadata.py` 在复核锁内只读固定属性和文档结构，快验报告含姓名，独立存放且不更新 latest。`expert_review.py` 在当前版本目录生成内部审阅单和题文，另存回收原件并按文件摘要去重。两条路线均由 [local-review](../../cli/README.md#附件复核) 显式调用。

入口见[交付 CLI](../../cli/README.md#作者与交付副本)。`office-delivery.ts` 复用原生分件生成器，`office_delivery.py` 负责文件锁、作者绑定、隔离引擎和逐件缓存，`office_verify.py` 核对保存前后的文件。仅对本地已授权、可信附件使用。环境为 macOS/Linux、Python 3.11+（python-docx、openpyxl、pypdfium2）、pdffonts 和 LibreOffice。沿用 `PYTHON3_PATH` 与 `LIBREOFFICE_PATH`。

每题单独的临时用户目录、字体环境和数字文件名。无正文、属性、批注变动且无字段指令的 DOCX 直接使用来源副本，保留原生编辑记录。其他 DOCX 经 python-docx 准备后由 Writer 更新保存。XLSX 始终通过 Calc 重算并与原工作簿核对，若缓存和属性均无需修改则选用来源副本。`retained` 记录保留来源字节的文件。对照预期后重新打开生成 PDF，逐页试渲染并比对前后页数。按原生文件实际属性记录变更。核查正文、表格结构、批注和锚点、修订开关、嵌图、工作表顺序、合并区、常量、公式和错误缓存。允许等价的工作表引号、单地址同起止区域、空字符串空格位与空单元格表示以及页码字段刷新。批注时间按秒对比，前后原值保留在私有回执。复杂版式仍需目视复核。

分件属性用 python-docx 和 openpyxl 的文档属性接口处理，已在 python-docx 1.2.0 验证原生批注。最后修改人（`lastModifiedBy`）与批注人统一使用作者（显式署名 → 既有原作者 → 绑定作者，无作者时兜底处理程序）；`renderBoundReferences()` 不再补造出题流水线标签（默认省略 `subject: "标准答案附件"` 与 `description: <文件名>`，仅保留业务 `title` 及明确有效的业务字段）；处理后由 `apply_ooxml_metadata()` 原子写入逻辑自洽且按工作流/文件错峰分布的随机创建时间（`created < modified`）、修改时间（无同秒聚簇）、编辑时长（`TotalTime`，`18–165` 分钟且不超过 `modified - created`）、修订次数（`2–12`）、ZIP 条目时间、按作者稳定映射的桌面套件 `app.xml`（`Application`/`AppVersion`，清除 `LibreOfficeDev` 构建指纹），同步将 DOCX `word/comments.xml` 批注时间落在 `created ~ modified` 区间并补齐 `w:rsid` 会话标记与真实 `Words`/`Paragraphs`/`Characters`/`Lines` 统计，清除 XLSX `xl/workbook.xml` 中的 `Calc`/`loext` 扩展及空 `docProps/custom.xml` 并补齐 `HeadingPairs`/`TitlesOfParts` 与 `xl/calcChain.xml`（同步登记 `[Content_Types].xml` 与 `xl/_rels/workbook.xml.rels`）。派生 PDF 在落盘前经 `qpdf` 重写 `/Info`（统一作者/标题/套件与错峰时间、无 `/Subject = 标准答案附件`）并移除 LibreOffice XMP `/Metadata` 流与 `/DocChecksum`。Writer/Calc 保存后回读属性；标题、获准署名、统一修改人及未提供属性清理结果不匹配则中止。处理计划和实际引用的作者参与分件缓存。Word 回执记录原有插入、删除、批注及会话标记。正文发生指定修改时复用 `attachment_review.compare_body` 生成独立的私有系统对照稿，仅包含变更段落，不回填人工签审或历史版本。

原件及先前快照只读。无法验证、页数改变或缓存损坏时拒绝本次输出，保留原版，核实后另选新目录重试。处理器缓存隔离到工作流，键含引擎版本、脚本、角色、文件名、源件 SHA-256 与实际替换值，命中时重验附件及派生 PDF 摘要。绑定版本与源、成品摘要进入交付版本。未使用人员字段的文件可复用。私有库存在敏感数据，应独立保管，不能上传或用作专家审核证明。

[附件复核](../../cli/README.md#附件复核)由 `attachment-review.ts` 调用 `attachment_review.py`，需要支持目录锁的 macOS/Linux、Python 3.11+ 和读取 PDF 时的 pdfinfo。复核库按工作流加锁，通过 latest.json 原子指向本次 report.json。同一版本和相同有序文件摘要重复执行复用最新结果。仅留存 DOCX 副本、报告及系统生成的对照稿，按敏感材料保管。

按角色和原文件名匹配上次快照。DOCX 对照稿只摘录主文档正文段落差异（含表格内段落），不比较页眉、图形、版式。XLSX 用已有 ExcelEvaluator 对支持的公式重算并核对缓存，异常在报告按单元格列出。PDF 取页数，图片仅记录摘要及大小。复核不代替目视校对或人工签审。

`report_version: 2` 参与复用判断，首次升级重新读取文件，保留旧报告。DOCX/XLSX 的 `office` 字段读取标准路径下的 core.xml 和 app.xml。创建、修改、修订号、编辑分钟和应用保留声明文本，缺值为 null。作者和最后修改人仅记录是否填值。`word` 里的批注和增删标记取自文件，`redline` 为系统对两份快照生成的独立对照稿。

供所有项目的材料导出、正式交付脚本和报表调用。只接收调用方已核验的数据并生成文件字节，不读取数据库、不调用模型、不判断达标或平台提交成功。

| 文件 | 公开入口及职责 |
| --- | --- |
| `office-properties.ts` | 材料 DOCX、标答 DOCX/XLSX 指定 `attachment` 后写入安全标题、实际导出服务身份、修订号、时间及结构属性。内容版 SHA-256 保存在私有清单。 |
| `docx.ts` | `buildDocx(textOrStructure, options)`生成DOCX；`preparedTextDocument()`将制表符文本转成结构。默认连续排版；`pagination: source`显式保留源页分页。结构化输入可传 `sourcePageLabels`，按结构页对应插入带分页的定位行，空页省略且不挪用其页标。调用方通过 `docxContentSource` 计算含页标的版本输入。渲染版本参与材料导出缓存；章节标题或版式改变时递增版本。 |
| `material-math-docx.ts` | `materialMathRuns()`在材料DOCX显式启用`materialMath`时转换OCR圈号与可解析公式为Word原生内容；解析失败时将已知命令转成可读文本，无法判断的指数显示“指数待核对”，调用方仍须核对原件。 |
| `table-layout.ts` | `planTableLayout()`设置确定列宽；异常超宽或越界OCR跨度按原行及单元格顺序保留非空文字，不猜测原表格几何，不改冻结数据。 |
| `xlsx.ts` | `buildXlsx(sheets)`返回XLSX字节，`writeXlsx(path,sheets)`写文件；支持多表、列宽、换行、超长文字分列、数值/布尔、链接及显式 `{formula,cached_value}` 公式对象（`cached_value` 支持数值、文本 `t="str"`、布尔 `t="b"` 与 `null` 离线缓存直显）。普通字符串保留文本；公式工作簿禁止自动改表名或拆列，打开时要求重算，生成器本身不计算公式。`buildZip(files)` 将相对文件名和文本或字节打包为内存 ZIP32，供归档复用。 |
| `reference-files.ts` | `renderReferenceFiles(referenceAnswer, raw, previous?, sourceFinishedAt?)` 在步骤 8 读取标答正文和 `reference_files`，按声明顺序返回 `{name,bytes}[]`，同版 PDF 紧随对应 Office 文件。 |

## 逐件版本

属性版本 3 的自动导出件将“文档导出服务”写入 `Application`。直接导出未绑定作者时作者及最后修改者留空，传 `author` 时统一写入作者及批注人；绑定作者交付（`renderBoundReferences` + `office_delivery.py`）则统一将 `creator`、`lastModifiedBy` 及 DOCX/XLSX 批注作者（含原“审校”批注）设为绑定作者，并在 LibreOffice 转 PDF 前完成随机元数据写入，与材料纯净化（`v17`）在交付链路同步生效。DOCX `Paragraphs` 记录主文档实际段落，含表格单元格、分页段和图片段，不含批注。XLSX `HeadingPairs` 与 `TitlesOfParts` 记录最终工作表数和有序表名。无编辑会话时不填 `rsid`，页数也不从来源页数推算。已核准原件走字节直通。

标答所属题版的完成时间（UTC）仅保存在私有回执 `office.source_finished_at` 中，按件复用时保留原值，缺失时不补猜。旧版含此自定义属性的 Office 文件仍按旧回执校验。升级后重封装不增加内容修订号，文件的创建与修改时间仍在 `core.xml`。

`office-properties.ts` 将当前分件的生成数据摘要与上版清单回执比对。首次生成写入逻辑自洽的随机 `created_at < modified_at`（保留独立毫秒尾数）、随机 `revision`（`2–12`）与随机 `editing_minutes`（`18–165`，写入 `docProps/app.xml` `<TotalTime>`）；内容变化保留首次创建时间并递增修订号及编辑分钟数，改回旧值也算一次。仅重新封装时保留内容版本，另记 `packaged_at`。`savedOfficeVersion()` 同步读取 `TotalTime`，供 `renderBoundReferences()` 写入清单回执并通过 `verifyOfficeCore()` 核验。

`office-evidence.ts` 读取已核对字节的 OOXML 固定属性：`verifyOfficeCore()` 校验归档字节 `core.xml` 的修订号与时间同清单 `office_versions` 一致；`priorSystemVersion()` 仅用于兼容未带 `office_versions` 的历史旧系统生成件。输入原件只将能解析的声明时间保存在私有材料清单，依原始文件 SHA-256 追溯，未复制或不可读时保持未知。新文件不继承原作者姓名或原件修订号。

## 标答文件

步骤 4 保存文本标答，需导出文件时另存[结构化声明](../../shared/reference-files.ts)。步骤 8 复核文件名、段号、工作表及单元格结构，按空行分段，从 1 开始按 `paragraphs` 所列顺序取用正文，空数组取全文。DOCX 沿用下述连续排版与制表符表格规则。XLSX 按列名与行内位置一一对应写入工作表，启用 `fitOnePageWide`，按 A4 横向一页宽、纵向自然分页打印，未指定行高时由 Office 自动排高。其他调用方默认沿用固定行高。

豆包法律及返修允许内部标答件声明 `internal_review` 并设 `pdf:false`。标答按空行分节，`note_paragraph` 指向独立意见段。DOCX 的 `paragraph` 指向本件唯一选入的原段号，批注锚定该节首个可见块。`track_changes` 仅控制后续编辑是否开启修订。XLSX 按表名和从 1 起的行列写入传统单元格批注，第 1 行是表头。批注采用中性角色名 `审校`（不暴露内部工具名，也不伪造人员姓名），所引用的意见参与对应分件版本。清稿省略审改字段并明确选择可发段号，`paragraphs: []` 会取整篇。

只有 `pdf: true` 的项会把本次生成的原始 Office 字节写入私有临时目录，同批调用一次 LibreOffice 导出可选取文本的 PDF。沿用材料模块的 `LIBREOFFICE_PATH`、本机应用及 PATH 中的 `soffice` 查找顺序，macOS 另向临时用户配置链接 STHeiti 字体。需有 `pdffonts` 检查已知错误字体回退。转换超时、文件缺失或校验失败时整组报错并清理临时目录，修复运行环境后可用原数据重新生成。字体检查不能证明所有版面都可读，宽表缩放和超长单元格换行仍需查看实际印本。

## 材料与项目交付复用

材料模块的`redacted-docx.ts`及报表模块的`xlsx.ts`只保留兼容导出。新增项目应直接使用本目录的公开方法，不能复制Office包生成实现。项目交付脚本仍负责自身字段、文件名和目录；公共生成器不能保证某个项目尚未实现的交付契约。

DOCX只隐藏独立段落“（此页无正文）”“（本页空白）”“（以下无正文）”等扫描分页空白提示，保留句内引用及来源记录；标题后紧跟超过 4 行的长表格或已连续出现两级标题时自动解除 `keepNext` 链，避免 Word/LibreOffice 将整表推入下一页造成当前页大片留白；不自行添加任何空页说明。正常表格保留文本、合并关系和行序；异常表格采用保守显示降级，不声称复原原表。无法从OCR确定的内容需要回查原件。生成字节及类型检查不等于WPS/Word视觉验收。

`buildDocx()` 的可选 `imagesByPage` 由调用方传入已经筛选和核验的 PNG/JPEG 字节，键为输入结构的页号；生成器在该页正文后按原图比例缩入页面，不自行提图、识别、脱敏或判断图片价值。缺省不嵌图片。`pagination` 缺省为连续排版，只有显式传 `source` 才按来源页硬分页；图文和纯文本材料共用这一生成器及段落/表格样式。图文来源绑定和图片决定见[材料库说明](../material-library/README.md#可选图片候选与逐图整理)，PDF 转换见[运行脚本](../../scripts/runtime/README.md)。

图片显示尺寸上限为宽 380、高 300 磅，保持原比例；同一来源页连续影像可在常用 A4 正文高度内排版，减少 LibreOffice 转 PDF 时因单张图过高而产生的大块留白。源图片字节、像素和筛选决定不变；较长正文仍按 Word 自然分页，不能保证所有阅读器分页完全相同。
