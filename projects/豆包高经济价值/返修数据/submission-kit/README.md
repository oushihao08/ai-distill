# 飞书多维表返修提交流程套件（`submission-kit`）

> 沉淀自多期 C/B 端全量返修实测复盘（第六、七期已提交部分：C 端 `71/71` 题、B 端 `142/142` 题均闭环），并按 `[CODEX-R21]` 加固九期核准单源链路（`--approved-manifests`）、显式表坐标（`B9`/`C9C1`/`C9C2`）、精确枚举保护、写前保护列与证明附件防覆盖、先核后标、`manifest_sha256` 续跑绑定与分表逐行回账。

## 新导出按题封装输入 ZIP

`preflight_export.ts` 的核准清单和传统台账导出均可选 `--review-dir 私有复核库`。实际导出时复核输入分件和标答附件，跳过证明件。与 `--skip-pdf` 互斥，`--dry-run` 不写复核库。复核失败按导出错误处理，修复后换新导出目录，沿用原私有库。目录与依赖见 [CLI](../../../../cli/README.md#附件复核)。

- [八、九期项目口径](../../README.md)允许 AI 出题和 AI 脱敏。写入或续传前按[逐题对账](../八九期题量与交付对账.md)核对表号、题号、题版、材料授权及原件与脱敏附件的对应关系。证明策略 `skip` 会保留远端旧证明，须核对旧件是否仍与本版对应。发现不对应时，按项目方补正指示处置。
- 两条导出路径都用**新输出目录**。传统台账默认按脱敏分类逐份输出 `<文书名>.pdf`（无 15MB 分册、无 `001-` 前缀），显式 `--combined` 合并为单文件 `案卷材料.pdf`（`image` 分册流程已废弃），核准模式按原清单保留原生输入。每题 `input/` 继续保存分件，只有 `upload/输入附件-<ZIP SHA-256 前 16 位>.zip` 进入飞书输入列。ZIP 根目录平铺原文件，`ref/` 标答和 `proof/` 证明分别交到对应列。三列本次发送的附件合计按 2,000,000,000 字节封顶。单件 15 MB 约束仅用于核准输入默认值。
- 私有账号清单的 `source_manifest_sha256` 是核准快照原摘要，传统路径取本次导出源配置摘要并保留工作流返回的 `question_material_origin`（缺失时为空）。`input_archive` 记录来源类型、按序成员及 ZIP 的名、字节数、SHA-256。`workflow_pdf` 可能是重排导出件，`approved_inputs` 表示核准快照提供的输入。来源类型和核准索引的 `source_type` 仅标识输入来源，脱敏方式查实际执行记录。
- 逐题 `manifest_sha256` 绑定来源、ZIP 及标答和证明文件摘要，供提交、盲审、回账一致使用。旧账号清单仍按原分件与旧键续跑，不自动补传或覆盖已完成行。ZIP 上传等待最多约 10 分钟，超时后按原记录核对。网页核验范围仍限附件名。
- 提交与回账各自重算 ZIP 交付摘要并核本地附件。ZIP 回账一律提供非空对象 `--receipt`，包括六七期旧台账。逐题 `marked_done` 要匹配表、题号、交付摘要及目标状态，整表 `verified_accounts` 要匹配账号、表、账号清单文件 SHA-256 和目标状态。仅有改状态记录或跳过部分行时，须先完成同版整表刷新核验再回账。
- 实际重入同账号、同表、同版清单时，先撤销该表这一版的旧终核记录。仅完整刷新通过后恢复终核，失败时保留逐题标记供续核。整表已验证且直接跳过的续跑保留原回执。
- 离线测试使用独立 ZIP 解压器检查成员顺序、大小及字节摘要，并在模拟页面核对分列上传与完成状态。真实飞书大文件接收、评测端解压与质检结果需单独核验。

## v2.6 红队复审全闭环加固（`2026-12-31`）

- **P0-1 多租户/跨 Profile 命名空间隔离**：`pack_direct_delivery_manifests.ts` 的 `qDir` 与 manifest 文件名（`account_<profile>_<name>_<title>.json`）纳入 `account_title`；`feishu_submit.mjs` 与 `sync_account_ledger.py` 的 `verified_accounts` / `verified_filled` 按 `profile_id::account_name::account_title` 主键隔离（仅在无冲突时镜像兼容旧 `account_name` 键）；`feishu_roster_scan.mjs` 的 `doneKey` 纳入 `profile_id` 与 `login`。
- **P0-2 严格租户校验（拒绝空 `cur.title`）**：`feishu_submit.mjs`、`feishu_blind_audit.mjs`、`feishu_roster_scan.mjs` 对真实 DOM `{ name, title }` 返回值，在目标 `account_title` 非空时强制 `cur.title === targetTitle`；盲审补齐切号 3 次 hover 重试与 `ti > 0` 会话漂移复核，并输出 `account_title` / `verified_title`；`sync_account_ledger.py` 校验单账号 `--audit` 的 `verified_account` / `profile_id` / `verified_title`。
- **P0-3 `fill_and_selfcheck` 表级跳过与按模式清核**：`fill_and_selfcheck` 全初态命中同版 `verified_filled` 时直接跳过；`validateInputArchive` 后移至表级跳过之后；重入时 `fill_and_selfcheck` 仅清 `verified_filled`，`mark_done` 仅清 `verified_accounts`，`fill_and_mark` 清两者。
- **P0-4 回退门控**：`getAllowedInitialStatuses` 仅在显式 `job.allowRevertStatus === true` 或单题缺失 `expected_initial_status` 时采用 `job.expectedCurrentStatus` 覆盖；`.active_submit.json` 重置为无回退选项的安全 `fill_and_selfcheck` 模板。
- **P0-5 适配器实扫与绑定强门禁**：`pack_direct_delivery_manifests.ts` 默认在非 `--dry-run` 时强制 `--live-roster`（仅显式 `--no-live-roster` 可豁免）；校验池题绑定 `profile_id`/`account_name`/`account_title` 非空且与实扫一致（不一致抛 `POOL_BINDING_LIVE_MISMATCH` 绝不静默覆盖）；非 `--dry-run` 下若存在 `pendingProof` / `missingPoolBinding` / `unmatchedLiveRoster` 返回退出码 `2`。
- **P1/P2 加固**：`attOverflow` 改为仅检测可见非 `.attach-item-title` 的展开按钮（修复文件名误报）；`replaceAttachments` 删空检查前自动再展开折叠区一次；`saveState()` / `saveOut()` / 台账落盘均改用 tmp + `rename`/`os.replace` 原子写；`feishu_submit.mjs` 顶层 `catch` 落盘 `FATAL_ERROR`；`feishu_blind_audit.mjs` 支持 `expectedCompletion: "initial"`；`sync_account_ledger.py` 拒绝旧台账 `--stage filled`；`pack_direct_delivery_manifests.ts` 补查 `cp:lastModifiedBy`（`re.DOTALL` + `html.unescape`）、缺失/空作者与 PDF `/Author`（`pypdf` 可用时），将 `expected_fields` 摘要、`ref_digests`、`expected_protected_fields` 与 `expected_initial_status` 纳入 `bundleSha`，`sameAccountSimilarCases` 仅扫描 `prompt` 并覆盖常见案号前缀。

## v2.5 `fill_and_selfcheck` 两阶段默认模式（`2026-12-31`）

- **默认不点击 `返修完成`**：批量上传默认走 `mode: "fill_and_selfcheck"`（写完 6 文本 + `输入附件` ZIP + `标准答案-附件` + `AI证明材料` ZIP → 整页重载自检 → 落盘 `state.verified_filled` → 零心智盲审 `expectedCompletion: "待返修"` → `sync_account_ledger.py --stage filled` 记为 `已上传待改完成`）。仅获明确指令后，再执行 `mode: "mark_done"` + 终态盲审 + `--stage marked_done` 转为 `已提交飞书`。
- **回退修复**：`getAllowedInitialStatuses` 改为显式 `job.expectedCurrentStatus` 优先（支持从 `返修完成` 安全回退为 `待返修`）。
- **适配器修复**：`pack_direct_delivery_manifests.ts` 显式覆盖每张表的 `tables[].profile_id` 为账号真实 Profile，新增 `sameAccountSimilarCases` 同账号同源案号尾号告警，并输出 `anchor_check.json` 锚点核对表。

## v2.4 全量加固与零重渲直接交付适配（`2026-12-31`）

- **补齐 `B8` 表坐标（线上 DOM 探针实测）**：`XPKxbZ2o2aidWesCWf7cAuuOnHh / tblnmosQGIls2pCm`（侧栏 `1226一次质检结果表`，下拉允许 `未完成 / 已完成 / 待返修 / 返修完成 / 放弃返修`，默认 `返修完成`，证明列长名 `AI证明材料（返修时可提供对应数据原始资料截图）`）。
- **零重渲直接交付包适配器 `pack_direct_delivery_manifests.ts`**：直接校验并解包已验收 `*-直接交付包.zip` + `*-AI证明材料.zip` → `submission-kit` v3 manifest（不重跑 LibreOffice/PDF）；强制全题必带 AI 证明（缺件进 `pendingProof` 绝不静默跳过）；池题强制 1:1 `pool_binding_plan.json` 与 `core.xml` `dc:creator` 署名一致；产出普通单链接文件并对齐 `input-zip-v1` 摘要契约。
- **P0/P1 全链路加固（4 个浏览器脚本 + `sync_account_ledger.py`）**：
  - 严格精确匹配 `name + title + status===0`（删除静默无租户降级），实测读取 `._pp-panel-name` / `._pp-panel-tenant-name`；升级盲审/终验头像选择器并删除 `feishu_submit.mjs` 点击「切换账号」；跨 Profile 混跑硬拦截；多表每表复核会话；
  - `feishu_roster_scan.mjs` 补采保护列、证明列名与既有附件、子表名、`NO_PERMISSION` vs `EMPTY_TABLE` 及首行下拉枚举，`drawer_scan` 撞上限抛 `DRAWER_SCAN_TRUNCATED`；
  - `feishu_submit.mjs` 贯通 5 处 `expected_initial_status` + 写前/改态前质检列硬拦截；附件区先展开折叠 → 删旧 → 硬断言 `0` 残留 → 精准点 `.b-collapsed-attach-editor__plus/.btn` → `/\.zip$/i` 600s 超时 → 可见 loading → NFC 比对 → 逐列断点不重传；流式写日志、默认 `finishSpace: true`；盲审 `attOverflow` 展开后仍溢出必判 `FAIL`；
  - 最优提速：`fastMode: true` 默认 `chunkSize=12000`，`fill_and_mark` 合并为「1 次重载内先全量核对通过再当场改态 + 第 2 次重载终核」；
  - `sync_account_ledger.py` 纳入 `B8` 至独立台账表集合，允许起始状态补入 `已上传飞书_状态回退待返修` 与 `阻塞待处理`，并校验 `verified_accounts` 中的 `profile_id` / `account_title`。

## v2.3 九期核准单源与安全加固增量（`2026-12-27`）

- **显式表坐标与精确状态枚举（`preflight_export.ts` + `feishu_roster_scan.mjs`）**：移除“非六期 B 落 B7、C 落 C7”猜测；显式支持 `C8C1`（`FzedbFHhQaUqrVsK084c3BVpnqe / tbl0DnIxWB64hSx6`，实测侧栏 `1216一次质检结果表`，允许 `返修完成`）、`C8C2`（`BHjAb6XnGaN8E1sR2ahcw6fJnUc / tblT4meB61Cqh1ox`，实测侧栏 `1226一次质检结果表`，允许 `返修完成`）、`B9`（`JVsNbPbOCaH458sQMS7cWw6anih / tbl3BE5WVTTqIeDT`，实测侧栏 `1226一次质检结果表`，默认 `返修完成`）、`C9C1`（`AtinbATzGaq2CMs3swicBUK3nQc / tblSzrRIaZ8ruBDQ`）、`C9C2`（`MXyxbnGBZawZBqs6vh0c6Wxvnnf / tblXDBeWz9CjXQ3F`，实测侧栏 `1226一次质检结果表`）。`feishu_roster_scan.mjs` 补读 `1226题目状态` / `1226质检结果` / `题目通过状态` / `1226一次质检结果`；`preflight_export.ts` 将 `includes("通过")` 改为精确枚举（`题目通过`/`一次通过`/`通过`），未匹配、空状态、申诉、`done !== "待返修"` 或未授权行一律拦出可写清单。
- **`--approved-manifests` 核准单源模式（禁与 `--skip-pdf` 混用）**：直接复用 `cli/feishu-local-pack.ts` 原子绑定同一核准版的 6 项正文 + `rubric` + 原生 `inputs`（`<=15MB`）+ `answers` + 可选隔离 `proofs`，绝不从 DB 步骤 4 混拼旧文本，纯人工包不虚造步骤 4；核准后超格/拆卷/改名一律拦截。强制独占版本化 `outDir`（`.preflight_version.json` + SHA-256），拒绝复用无版本或不同版本的旧目录。
- **写前保护、证明列接入与先核后标（`feishu_submit.mjs` + `feishu_blind_audit.mjs`）**：
  - 将 `二级行业`/`L1职业簇`/`L2职业`（含空值相等检查）与 `题目是否完成 === "待返修"` 核对前移到写第一格之前，写前预检全部本地附件路径/非空/权限/SHA-256；`replaceAttachments` 删前将既有远端附件名写入 `state.recovery` 恢复记录，任一步失败停在 `待返修`，**默认拒绝覆盖既有证明附件**。
  - 续跑跳过键与整表完成键均绑定 `manifest_sha256`，防跨版本误跳。
  - `fill_and_mark` 改为先完成整表写入并保持 `待返修` → 重载完整回读 PASS → 复核保护列后才改目标状态 → 再次重载全核；`mark_done` 改状态前强制核对同版 6 文本 + 附件 + 保护列，不再跳过内容核查。
  - 接入三表统一长名 `AI证明材料（返修时可提供对应数据原始资料截图）`（`B9 fld7vOsGx3` / `C9_1 fldqZq4Uc3` / `C9_2 fldGTx9gox`，短名 `'AI证明材料'` 仅作实表兼容）；`feishu_blind_audit.mjs` 区分 `expect_empty`（远端冲突旧件计入 `diffs`）与 `skip`（本次不改）；回执如实标注 `verification_scope: "browser_attachment_names_only_not_remote_bytes_sha256"`（网页端仅比对附件名而非远端字节 SHA-256）。`feishu_fast_verify.mjs` 保持 3 字段快查职责不变。
- **独立台账与逐行回执核对（`sync_account_ledger.py`）**：禁止把九期 manifest 回写进六/七期 `返修材料包执行台账.json`；支持 `--ledger`、`--done-status-map`、`--receipt`（非旧台账必填）与 `--audit`，按 `(table_id, qid, manifest_sha256, target_status)` 逐行核对，跳过/失败项绝不将整账号标为已提交（存在失败返回退出码 `2`）。
- **验证边界**：本地单测与沙盒回归已覆盖逻辑分支（`submission-kit.test.ts`、`test_sync_account_ledger.py`），**未连线上飞书表实测**。

## v2.2 高速批跑与加固增量（`2026-12-23`）

- **`fastMode: true`**：取消每列强制 `2.15–2.90s` 人工等待（失焦缓冲 `120–160ms`），文本块扩至 `6000`（保留 `safeChunks` 非 `\n` 切分），附件上传 `12` 个/批、`350ms` 轮询；**逐格 `sq(actual) === sq(expected)` 核对与精确文件名集合核对零删减**。
- **`mode: "fill_and_mark"`**：同一抽屉内填完 6 文本 + 附件并读回通过后当场变更 `题目是否完成`（按 `doneStatusByTable` 映射：B7=`返修完成`，B6=`已完成`），每账号结束仍执行整页重载 `selfCheckTable(..., true)` 校验落盘后写入 `verified_accounts`。
- **`accountManifestPaths` 单空间连跑**：提交与盲审脚本均支持单 TaskSpace 顺序切换多个账号并按 `qid` 升序排列（最大化命中 B6 `FAST-NAV`）；`statePath` 按题/按账号实时落盘支持断点续跑。
- **三处时序与身份加固**：B6（`search_jump`）重载等待提至 `5.5s` 且 `Cmd+F` 命中 `0/0` 自动等 `4s` 重试 1 次；`FAST-NAV` 与 `drawer_scan` 切行补 `waitDrawerFieldsReady()`；写前新增 `getDrawerQid() === it.qid` 硬断言。
- **实测耗时**：B7（6 题含附件）`~3m 19s/人`，B6（5–6 题）`~2m 18s–2m 47s/人`（`FAST-NAV` 重载全核 `~21s`），11 人 62 题单批零心智 `flash` 盲审 `~5m 50s`。

## 一、核心设计原则

1. **先全员只读摸底，再一次预检冻结**：用 `feishu_roster_scan.mjs` 一次性摸清线上 `已完成` / `申诉` / `NO_ROWS` / 缺失记录与 B7 真实 `BGJ7xpert*` 题号，传入 `preflight_export.ts --live-roster` 自动剔除保护行并绑定题号。
2. **全程按人头一次闭环（先定人头 → 聚合该人全部期次题目 → 切一次号一并跑完）**：严禁“先找题再找人”或按表反复切换同一账号。同一名律师名下所有期次子表（如 C8+C9、C6+C7 或 B6+B7）全部归集到同一账号条目，在同一已核验登录会话内一次切换账号顺序跑完其全部子表：`按人头摸底 → 预检导出 → 切一次号一并填完该人全部期次并改目标状态+刷新核实 → 零心智盲审 → 回账`。
3. **开跑前一次全量预检**：先把 `\t` 扩容、超 `58k` 字无损拆附件、非法文件名清洗、`task_type` 泛化校验和 B6/B7 账号租户映射全部拦在开跑前，并支持 `--concurrency` 并发导出输入 PDF。
4. **双层独立核查 + 拟人底线**：每列与状态变更严格 `2.15–2.90s`（底线 `>= 2.0s`）；盲审子 Agent 仅审查并执行只读脚本 [feishu_blind_audit.mjs](feishu_blind_audit.mjs)（`Model: "flash"`，实测 ~45–73s/账号），零先验结论污染。
5. **最高红线**：严禁删行删列、严禁动保护列与保护行（`已完成` / `申诉`）、严禁改共享筛选器、抽屉内严禁按 `Escape`、绝不关闭用户原有 `(user)` 标签页。

## 二、文件清单

| 文件 | 职责 | 副作用边界 |
| --- | --- | --- |
| [feishu_roster_scan.mjs](feishu_roster_scan.mjs) | 严格只读全员在线状态摸底（`drawer_scan` / `search_jump`），增量落盘支持续扫 | 零写入飞书；仅写 `cfg.outPath`；`finally` 必关自身空间 |
| [preflight_export.ts](preflight_export.ts) | 全量预检 + `--live-roster` 实扫联动 + 有界并发按脱敏分类逐份导出 `<文书名>.pdf`（无分册；`--combined` 单文件 `案卷材料.pdf`；`image` 分册已废弃）+ `reference_files` 渲染 + 超长文本无损导出 `完整标准答案文本.docx` + 生成单账号中性 manifest (`account_<slug>.json`) | 只写 `--out-dir`；绝不改 PG/SQLite/原件 |
| [feishu_submit.mjs](feishu_submit.mjs) | 单账号多表统一执行器（`fill_and_selfcheck` / `mark_done` / `fill_and_mark`），写前校验保护列与附件防覆盖、删前留存首次远端附件名、先核后标、`manifest_sha256`+`target_status` 续跑键 | 仅改 9 白名单字段（6 文本 + 输入/标答/AI证明材料）+ 批准后的 `题目是否完成` |
| [feishu_blind_audit.mjs](feishu_blind_audit.mjs) | 严格只读盲审引擎（供零心智 `feishu-blind-auditor` 审阅直跑），同步内置相邻行快通道与 `cfg.expectedCompletion` 校验 | 零写入；`finally` 必关自身 TaskSpace |
| [feishu_fast_verify.mjs](feishu_fast_verify.mjs) | 跨期通用只读「3 字段」极速终验引擎：配置驱动，统一支持混表免切号连扫（`shared_tables`）与隔离表按人「切一次扫多表」（`isolated_accounts`），仅抓 `{ qid, feishuAcct, title, done }` | 零写入；仅写 `cfg.outPath`；`finally` 必关自身空间 |
| [sync_account_ledger.py](sync_account_ledger.py) | 单账号幂等回账（v2.3：防九期误写旧台账、支持 `--ledger`/`--done-status-map`/`--receipt`/`--audit` 逐行核对清单摘要与状态） | 仅更新目标台账 JSON（旧默认台账自动重建双端报表） |

## 三、标准 5 步闭环命令

### 0. 全员只读摸底（B6 / B7 各跑 1 次）

写 `.active_scan.json`（或通过 `FEISHU_SCAN_CONFIG` 指定路径），支持 `locate_mode: "drawer_scan"`（B7）或 `"search_jump"`（B6 混表 + 账号 `target_qids`）：

```json
{
  "profile_id": "Profile 3",
  "spaceName": "roster-scan-b6",
  "table_id": "B6",
  "target_url": "https://bytedance.larkoffice.com/base/XQQrby4nNaD8IusCyjOcV920nWb?table=tblTQmffBokxPSBt&view=vewerxGufK",
  "locate_mode": "search_jump",
  "resume": true,
  "outPath": "<输出目录>/roster_b6.json",
  "accounts": [
    { "real": "刘中兵", "login": "EGW-九盈-刘中兵", "title": "豆包账号", "target_qids": ["BGJ6xpert3385", "BGJ6xpert3400"] }
  ]
}
```

```sh
ego-browser nodejs < projects/豆包高经济价值/返修数据/submission-kit/feishu_roster_scan.mjs
```

### 1. 开跑前全量预检与导出（仅跑 1 次）

传统台账同版本重试时，按题目录的 `.reference-files.json` 核对标答名称、顺序和 SHA-256，输入 PDF 按当前 CLI 回执校验；缺件、错件或旧包冲突时改用全新输出目录并重新预检。私有回执不进入附件列。核准原件模式按核准清单原样复制。

新导出使用 `reference-export-v2` 私有回执。每份 Office（含超长补件）保存渲染内容摘要、创建、修改、封装时间及版本号，配套 PDF 绑定生成源件名和文件摘要。来源时间只取与成功记录对齐的步骤 4 完成时间，与 Office 属性版本共同参与缓存身份。续跑核对分件属性和 PDF 来源绑定。旧回执沿用原校验范围，需要新版回执时用新目录重新导出。

```sh
# 先干跑预检（0 文件写入，联动实扫结果检查保护行排除、B7 题号绑定、异常账号阻断与超长题）
bun projects/豆包高经济价值/返修数据/submission-kit/preflight_export.ts \
  --track B --live-roster <roster_b7.json>[,<roster_b6.json>] --dry-run

# 核准清单导出（--dry-run 只核来源和字段，实际导出时才封 ZIP 并核最终总量）
bun projects/豆包高经济价值/返修数据/submission-kit/preflight_export.ts \
  --track B --approved-manifests <核准索引.json> --out-dir <新导出目录>

# 传统台账默认按脱敏分类逐份输出 <文书名>.pdf（无分册、无 001- 前缀）。显式 --combined 合并为单文件 案卷材料.pdf，不能与 --skip-pdf 或 --approved-manifests 同用。
# 正式导出单账号中性 manifest 与附件（--concurrency 默认 4 并发导出输入 PDF）
bun projects/豆包高经济价值/返修数据/submission-kit/preflight_export.ts \
  --track B --live-roster <roster_b7.json>[,<roster_b6.json>] \
  --concurrency 4 --out-dir <导出目录> [--accounts 刘中兵,赵华容]
```

### 2. 填表 + 刷新自查（配置 `.active_submit.json`）

```json
{
  "accountManifestPath": "<导出目录>/account_刘中兵.json",
  "mode": "fill_and_selfcheck",
  "spaceName": "b-submit-lzb",
  "createSpace": true,
  "finishSpace": true,
  "resume": true,
  "statePath": "<导出目录>/state_刘中兵.json",
  "logPath": "<导出目录>/log_刘中兵_fill.txt",
  "chunkSize": 3200
}
```

```sh
ego-browser nodejs < projects/豆包高经济价值/返修数据/submission-kit/feishu_submit.mjs
```

### 3. 零心智独立盲审（`Model: "flash"`，~45–73 秒）

写 `.active_audit.json`：

```json
{
  "accountManifestPath": "<导出目录>/account_刘中兵.json",
  "spaceName": "audit-b-lzb",
  "expectedCompletion": "待返修",
  "outPath": "<导出目录>/audit_刘中兵.json"
}
```

派发全新 `feishu-blind-auditor`（`Model: "flash"`），prompt **严禁含任何“已填好/已通过”暗示**，仅指示：
1. 阅读 `feishu_blind_audit.mjs` 确认严格只读、校验全 6 文本/附件/保护列/`题目是否完成` 并关闭自身空间；
2. 执行 `ego-browser nodejs < projects/豆包高经济价值/返修数据/submission-kit/feishu_blind_audit.mjs`；
3. 读取 `outPath` 输出逐表逐题 PASS/FAIL 与非 manifest 保护行清单。

### 4. 按表目标状态改完成 + 刷新核实 + 回账

将 `.active_submit.json` 改为 `"mode": "mark_done"`（保留相同 `statePath`）。**B7、B9 默认 `done_status: "返修完成"`；B6 因无 `返修完成` 选项，manifest 中 `done_status: ""`，必须显式设置 `"doneStatus"`（如 `"已完成"`）才会执行，防止误写。** 重跑 `feishu_submit.mjs`，确认 `ALL PASS` 后执行：

```sh
# 六/七期旧台账（ZIP 必须传 --receipt，旧分件保留原用法）
python3 projects/豆包高经济价值/返修数据/submission-kit/sync_account_ledger.py \
  --manifest <导出目录>/account_刘中兵.json \
  --receipt <导出目录>/state_刘中兵.json \
  --auditor-id <盲审子Agent_conversationId> \
  --done-status <返修完成|已完成>

# 九期独立台账（强制显式 --ledger、--receipt 与分表 --done-status-map，推荐附 --audit）
python3 projects/豆包高经济价值/返修数据/submission-kit/sync_account_ledger.py \
  --manifest <导出目录>/account_刘中兵.json \
  --ledger <九期独立台账.json> \
  --receipt <导出目录>/state_刘中兵.json \
  --audit <导出目录>/audit_刘中兵.json \
  --auditor-id <盲审子Agent_conversationId> \
  --done-status-map B9=返修完成,C9C1=返修完成
```

## 四、B6 / B7 / B9 与 C 端关键差异备忘

- **浏览器 Profile 硬隔离**：C 端 → `Profile 1 (jack)`；B 端 → `Profile 3 (jac)`。操作期间避免在同 Profile 手动切飞书账号（共享 Cookie 会串号）。
- **`题目是否完成` 下拉选项差异（实测）**：
  - **B9**：`未完成 / 已完成 / 待返修 / 返修完成`。仅对获准的 `待返修` 行核验后标记 `返修完成`，保护原 `已完成` 行。回账时目标状态须与同版回执一致。见[提交配置](preflight_export.ts#L162)和[九期对账记录](../B端/B端_九期提交对账记录.md)。
  - **B7**：`未完成 / 已完成 / 待返修 / 返修完成 / 修改中`（支持 `返修完成`）。
  - **B6**：`未完成 / 已完成 / 待返修 / 废弃 / 放弃返修`（**无 `返修完成`**；`preflight_export.ts` 将 B6 `done_status` 留空，须确认后显式传 `doneStatus`）。
- **B6（`1219质检结果`，2,224 行全机构混表）**：已设为 `locate_mode: "search_jump"`：
  - 同前缀相邻行（`1 <= |delta| <= 5`）直接走**抽屉顶部翻页快通道**（跳过关抽屉、`Cmd+F` 与 Canvas 扫描，从 `~6.5s` 降至 `~0.6s`）；
  - 其余行走 `Cmd+F` → 第 1 次 `Enter` 轮询计数（`0/0` 快速失败）→ 第 2 次 `Enter` 轮询 Canvas 蓝框坐标 → `Escape` 关查找框 → 右键「查看详情」，零修改共享筛选器。
- **B7（`第一次质检结果`）**：与 C 端一致按登录账号自动隔离，使用 `drawer_scan`。传入 `--live-roster <b7_live_roster.json>` 即可自动排除 `已完成` 保护行并 1 对 1 自动绑定全部 `BGJ7xpert*` 题号。
- **特殊登录映射（`preflight_export.ts` 已内置，新期次先只读采集 `optionList` 核准）**：`杨梦然 → 然也`、`黄途 → 途途show`、`唐桂英 → 九盈-唐桂英`、`李娜 → 85后李律师在重庆`、`梁丽婷 → EGW-九盈-梁丽婷(豆包账号)`、`唐龙 → EGW-九盈-唐龙(用户845197的组织)`、`唐纯长 → EGW-九盈-唐纯长(飞书用户1782RB的组织)`。

## 五、跨期通用「3 字段」浏览器极速终验（`feishu_fast_verify.mjs`）

> 适用于**任意期次、任意端别**的交付前全量快验、合表终验或随时状态抽复核。实测 2–4 分钟覆盖百余题。

### 1. 核验口径与定位边界

- **每行仅核 3 项核心信息**（全部来自实时浏览器页面 + 实时本机 HTTP API，不读历史缓存）：
  1. **账号归属 + `题目ID`**（防串号、漏行、重号）；
  2. **`任务名称`** 与本机 `GET /api/workflows/<workflow_id>` 实时拉取的 `task_name` 经 `sq()` 归一逐字比对（证伪错行或未覆盖新题）；
  3. **`题目是否完成`** 与该表约定目标状态逐行匹配（返修题、原通过保护行、申诉行分口径校验）。
- **边界**：本流程**不替代**首次提交时的全字段/附件零心智盲审（`feishu_blind_audit.mjs`）；用于提交闭环后的快速全局复核与实时状态确认。

### 2. 抽象配置模板与启动命令

写 `.active_fast_verify.json`（或通过 `FEISHU_FAST_VERIFY_CONFIG` 指定路径）：

```json
{
  "profile_id": "<Profile 1 或 Profile 3>",
  "spaceName": "fast-verify",
  "outPath": "<输出目录>/live_verify.json",
  "resume": true,
  "shared_tables": [
    {
      "table_id": "<任意混表ID>",
      "target_url": "https://bytedance.larkoffice.com/base/...",
      "target_qids": ["QID_1", "QID_2"]
    }
  ],
  "isolated_accounts": [
    {
      "real": "<真实姓名>",
      "login": "<飞书显示名>",
      "title": "<租户名，如 豆包账号>",
      "tables": [
        { "table_id": "<任意子表ID>", "target_url": "https://bytedance.larkoffice.com/base/..." }
      ]
    }
  ]
}
```

```sh
ego-browser nodejs < projects/豆包高经济价值/返修数据/submission-kit/feishu_fast_verify.mjs
```

### 3. 通用 5 条避坑经验（跨期适用）

1. **混表免切号连扫**：全机构未隔离的混表直接配置到 `shared_tables`，单次打开按 `qid` 升序排列，最大化命中 `FAST-NAV` 相邻翻页快通道，彻底省掉逐人切号耗时。
2. **隔离表「切一次扫多表」**：同一账号跨多张子表时归入同一个 `isolated_accounts` 条目，切换一次账号后顺序扫完其全部子表，避免重复切号。
3. **不同 Profile 串行执行，禁抢 OS hover 焦点**：同时开两个 Chromium Profile 窗口跑切号会互相抢焦点导致 `切换账号` 悬浮子菜单 `empty items timeout`。单窗口顺序跑，切号仅用 `mouse.move` 抖动 + 合成 `mouseenter`/`mouseover`，**禁止点击「切换账号」**（点击可能收起菜单）；遇偶发超时由外层 3 次重载重试兜底。
4. **新期次开工前先读 `optionList` 核清显示名/租户**：微信/个人昵称账号（如显示名与台账真实姓名不同）或同名多租户账号（个人租户往往空表/无权限），须先只读拉取一次 React `optionList` 确认精确 `name | title`。
5. **比对基准实时拉取 + 增量断点续扫**：先用并发脚本从本机 `GET /api/workflows/<id>` 实时拉取 `expected_titles.json`；严格从台账证据的固定结构位（如 `已提交=...(Profile X/.../<QID>)`）提取目标题号，避免备注中引用其他题号导致正则误匹配；`outPath` 逐行/逐账号增量落盘，中断重跑自动续扫。
