# 本机与远程工作流 CLI

## 作者与交付副本

按[附件署名与修订流程](../projects/豆包高经济价值/附件署名与修订流程.md)选择 `office-process` 独立处理或 `local-pack` 封包。私有回执的 `documents[].processing_session` 给出实际处理会话、程序、分件开始时间及新增修订。使用 `local-review --metadata-only --office-receipt` 可并列核对清稿与修订稿摘要，`modification_lag_seconds` 为修改与创建时间差。

标答 DOCX 在 `--office-plan` 的 `edits` 有实际正文变化时自动另存私有全文修订稿。替换用 `{"old":"原句","new":"审定新句"}`，追加用 `{"old":"唯一锚点","new":"唯一锚点追加内容"}`，纯删除用 `{"delete":"待删原文"}`。定位限唯一的同一文字运行区，使用源件 SHA-256。回执 `documents[].tracked_copy` 指向带原生插入和删除修订的全文，`comparison` 仍为摘要。仅改属性、批注、无净改动时不生成新修订。修订稿包含已删原文，保留在私有库，交付目录只放清稿。

普通及返修题均以系统题目 UUID（workflow）定位。选定同一个本地 `--office-dir`，父目录须存在，私有库权限 0700，放在所有源件、输出与上传目录之外。命令不访问业务库、模型或飞书。先核实人员归属，出题前后均可绑定。

```sh
bun run ai-distill feishu author-set --office-dir "$store" --workflow "$id" --qid "$qid" --author "$author" --reviewer "$reviewer"
bun run ai-distill feishu author-show --office-dir "$store" --qid "$qid" --json
bun run ai-distill feishu author-set --office-dir "$store" --ledger "$ledger" --ids "$qid1,$qid2"
bun run ai-distill feishu author-set --office-dir "$store" --file bindings.json
bun run ai-distill feishu office-process --office-dir "$store" --workflow "$id" --input-dir ./inputs --answer-dir ./answers --office-plan plan.json --out-dir ./new
bun run ai-distill feishu local-pack --office-dir "$store" --workflow "$id" --attempt "$attempt" --file question.json --input-dir ./inputs --render-answers --out-dir ./snapshot
bun run ai-distill feishu local-check --manifest ./snapshot/manifest.json
```

- 绑定表格式 `{"bindings":[{"workflow":"UUID","author":"经确认的姓名","reviewer":null,"expected_version":0}]}`。批量先全部校验再原子替换。版本从 0 起，修改才递增。省略字段沿用旧值，换作者时未传账号则清空旧账号。可按唯一已登记 `--qid` 修改。相同作者可用 `--ids UUID,UUID --author 姓名`。指定 `--ledger` 时从台账 records 读取 qid、exec_new_workflow_id、static 下的出题人_真实姓名与飞书账号。审核人仅指人员分工，签审结论另记。
- `office-process` 独立模式至少提供一类附件目录。批量使用 `--office-dir 私有库 --file batch.json`，格式为 `{"jobs":[{"workflow":"UUID","input_dir":"./inputs","answer_dir":"./answers","out_dir":"./new","plan":{}}]}`。每题独占新目录，部分失败返回 2，查看每题结果，仅对失败题重试。
- `processed` 为经核验的 Office 件数。`retained` 表示无编辑且无字段的 DOCX 和无属性变动、重算缓存未变的 XLSX 按原字节保留。`reused` 表示复用已验证的处理结果，两项可重叠。派生 PDF 从最终选定的版本生成。
- `local-pack` 使用现有 `--answer-dir` 或指定 `--render-answers` 从审定 JSON 的 reference_answer 与 reference_files 现场生成母版，PDF 取自复核后的文件。未加 `--office-dir` 时走原封包流程。独立调用产出 inputs/answers，封包产出原快照结构。可叠加 `--review-dir` 对实物另做版本复核。
- 默认保留输入原件，标答 DOCX/XLSX 走真实引擎。已有同名 PDF 需明确联动。示例计划 `{"answers/意见.docx":{"pdf":true,"sha256":"原件完整摘要","edits":[{"old":"【撰稿人】","binding":"author"}]},"inputs/授权书.docx":{"pdf":true}}`。标答正文可显式引用 author 或 reviewer，普通修改用 `{"old":"原文","new":"审定新文"}`。文字必须在一个文本运行区内唯一匹配。编辑现有件须绑定源件 SHA-256，现场生成件自动绑定，PDF 开关服从分件声明。
- 豆包法律普通和返修题在出题定稿时给各 `reference_files[]` 添加 `"properties":{"title":"确认函","subject":"付款核对","description":"双方核对已付金额"}`，仅填写该件可公开信息。旧题可补在交付副本，省略时仍支持原导出路径。
- 若已确认本题全部标答附件都可署名，按工作流执行 `author-set`，在上方 `local-pack --render-answers` 示例追加 `--use-bound-author`。生成前汇总缺少绑定、缺少分件属性和计划冲突，修正后重试。独立的 `--office-plan` 可继续提供内部批注或真实编辑指令，不能在该模式重复给出属性。只需更新署名时改私有绑定，换新快照目录再封包。
- 已有文件或逐件不同授权仍用 `--office-plan` 指定全套属性，仅获准件加 `author:"binding"`。已有不同作者需核对来源。原始输入不接受标答属性和内部批注。派生 PDF 继承引擎支持的字段。
- 仅内部 Word 稿按需加 `comments`，锚点必须完整匹配改后唯一文字片段。批注署名为自动交付程序。实际改文的私有差异稿路径见回执 `documents[].comparison`，勿随交付上传。现有件示例：

```json
{
  "answers/内部核对意见.docx": {
    "sha256": "替换为源件完整摘要",
    "properties": {
      "title": "内部核对意见",
      "subject": "履行凭证复核",
      "description": "供承办人员核对转账归属及未清款项。",
      "author": "binding"
    },
    "comments": [{"anchor": "凭证核对", "text": "交付核对：请复核收款凭证的金额。"}]
  }
}
```

- 换作者后重新封包到新目录。私有回执区分作者、审核人、处理引擎及分件前后属性，旧清单保持原版本。分件内容有变按项目规则重新核验下游。仅打包不会修改题目或发布。详见[引擎与核查边界](../server/document-generation/README.md#交付副本)。

## 附件复核

最终封包前，`--office-plan` 中的单件计划除业务字段外，可带 `"source_record":{"evidence":"来源凭据编号"}`，须同时绑定源文件 `sha256`。确有记录时才附 `created`、`modified`（含时区的 ISO 时间）及非负整数 `editing_minutes`。系统检查时间顺序与未来时间，按填报原值存入私有回执，不把间隔推算成工时。标答作者仍走 `properties.author="binding"`。处理时长 `processing_ms` 指生成该回执时的整批程序耗时。仅改来源记录复用分件缓存。

```sh
bun run ai-distill feishu local-review --manifest "$snapshot/manifest.json" --review-dir "$review" --metadata-only --office-receipt "$receipt" --json
bun run ai-distill feishu local-review --manifest "$snapshot/manifest.json" --review-dir "$review" --expert-sheet --json
bun run ai-distill feishu local-review --manifest "$snapshot/manifest.json" --review-dir "$review" --review-file "$returned" --json
```

三种模式互斥。快验可省略 Office 回执，提供时须与工作流、已知题版及全套输入和标答文件摘要一致。读取属性、修订结构和公式缓存存在情况，不取正文作内容评判，不重算、不渲染、不切换复核版本。报告含个人信息，仅供内部核对。空字符串公式缓存单列，未提供属性与零值分开。

审阅单要求完整快照。保留原单，专家另存填写版 DOCX（不超过 15 MB），填写实际姓名、带时区时间、凭据及逐项结论和意见。回收只接受同一私有库的当前复核批号，状态 recorded 表示保存了填报原件，身份和意见真实性仍由经办人核实。修改后用 `local-pack --answer-dir` 打新快照，在同一复核库重新出单。记录及对照稿仅供内部使用。

已有 `feishu local-pack` 快照可离线执行 `bun run ai-distill feishu local-review --manifest 快照目录/manifest.json --review-dir 私有复核库 --json`。新建快照时也可以直接给 `feishu local-pack` 增加 `--review-dir`。父目录需已存在，复核库存放在材料、标答、证明、快照和上传目录之外，权限 0700。复核失败时保留已成功封装的快照，排除原因后对该快照单独执行 `local-review`。

回执含报告路径、是否复用、对照稿路径及表格告警数。按同一工作流、同一复核库的调用顺序比较，依次提交旧版和新版。首次建基线，历史版本须真实存在。报告 v2 的 `files[].office` 记录文件声明的版本、应用和时间，姓名只标是否存在。依赖与检查边界见[生成模块](../server/document-generation/README.md)。

macOS 本地 Codex 作者解释器由 [Worker 选择](../server/codex/README.md)，沿用原派发参数。

`step dispatch author_question` 可加 `--authoring-mode standard|goal|fork`，仅本地 Codex、AGY，传入 `authoring_settings.authoring_mode`。指定 `goal` 时由服务端冻结主项目 `GOAL.md`，缺省沿用 Skill 入口。详见[限制与恢复](../server/authoring/README.md#原生作者会话)。

在 Worker 所在机器运行 `bun run ai-distill workflow authoring usage --workspace <本次author目录> --json`，离线读取 `output/events.jsonl`。查看[明细、合计与缺失值口径](../server/authoring/README.md#本地作者工具)。

<a id="gemini-native"></a>

## Gemini 原生 Skill 出题

`gemini skill list` 和 `sync` 均会启动或复用系统管理窗口。已有独立网页任务时在其原窗口核验。用户要求按历史单卷独立验证 ALE Skill 时，先走[独立网页复现](../projects/ALE专家出题/Agent精简操作与实验指南.md#ale-replay)，沿用原交办、原附件与实件盲测。下方步骤 4 派发会追加系统契约，适用于工作流建题。

原生驱动使用一个 `AI Distill Gemini jac` 窗口。并行任务各占一页，最多 5 页，满时先取件，再补位。回执按 `space + page + url` 定位。单项完成仅回收对应的 Agent 页签，最后一页完成后结束窗口。旧回执仍回原窗口。用户接管或发送状态未明时保留现场。

在本机仓库根执行。API、Worker、CLI 要使用同一存储根和新版代码，Worker 可运行 Ego Browser 与 Python 3。先确认授权、jac 登录、Task · 4 Neon 可选及本机 web 队列。网页标签无法证明 High。普通 `--web gemini` 仍走网页对话。

```sh
bun run ai-distill gemini skill list --json
bun run ai-distill gemini skill sync --project ALE专家出题 --skill legal
bun run ai-distill queue show --json
bun run ai-distill step dispatch author_question --project "$PROJECT_ID" --ids "$WORKFLOW_ID" --provider gemini-web --skill-path legal --json
bun run ai-distill gemini task status --workflow "$WORKFLOW_ID" --attempt "$ATTEMPT_ID" --json
bun run ai-distill gemini task resume --workflow "$WORKFLOW_ID" --attempt "$ATTEMPT_ID" --json
```

仅在授权安装时执行 `sync`。同名默认拒绝，明确授权覆盖才加 `--replace`。先前手动安装的同名项缺本机指纹登记。list 仅核对可见名称。派发使用期次 UUID 和既有工作流 UUID（仅 `ALE专家出题` 支持 `gemini-web`；`豆包高经济价值` 与 `豆包高经济价值-返修` 统一走系统 Worker 出题：`step dispatch author_question` 或 `dispatch pipeline`）。禁止混用 `--model`、`--effort`、`--web`。派发沿用步骤 4 run-batch，取返回的 attempt ID。

status 合并本机回执和 HTTP 原尝试状态。仅原尝试 failed、已有会话且需要回收时执行 resume。每次只取原包或查询原会话一次，仍在生成时稍后再查。收件走 recover-draft 新增尝试，核对返回的新 ID。断线先查原 ID 和当前投影。无回执、发送结果不明或来源变化时先对账，禁止自动重发。详见 [运行边界](../server/web-agent/README.md#gemini-native)。

<a id="gemini-blind"></a>

### ALE 法律题网页文字盲测

只测内容难度时，步骤 4 成功后直接走下列两次导出。出题、盲答、阅卷分别使用全新 jac Task · 4 Neon。有 High 则选，未显示则如实记录。盲答和阅卷不选 Skill，仅用对应 TXT，不读取其他文件、历史或连接器。优先独立工作区，同账号仅验证输入隔离时据实标注，发现串题立即停止。已有题从当前工作流起步。只在本机执行，CLI 不派模型、不写评分或构建状态。

1. 新版 Worker 的 `gemini task status` 回执给出 `data.gemini.author_input_zip`。将它设为 `CASE_ZIP`。旧题使用当时留存的原件 ZIP，根层文件名、SHA-256 须与入库清单一致。出题 ZIP 可含交接单，只读取清单原件。禁止把作者 ZIP、整目录、工作流 JSON 或回执发给答题者。
2. 同批共用一个 Ego 窗口，并行用不同页签，按 space、page、URL 对账。每题指定独立已有父目录 `RUN`。导出后只上传回执 `data.upload` 指向的作答.txt，发送 `data.prompt`。记录账号、模型、空间号、页签和链接。记录 Task 独立 URL，保留原页至取件完成。完整冻结该题最终回复为 UTF-8 答卷.txt，保留原表格、公式和遗漏，不能混入过程消息。拒答或附件不可读单列故障。
3. 确认答卷与会话对应，按同一工作流导出阅卷.txt。在同一窗口复用已收件的空闲页签，开全新 Task，只上传阅卷.txt 和本次回执提示。保留逐项证据、总分和争议。每题就绪就推进，断线先按空间和页签对账。

```sh
bun run ai-distill gemini blind answer --workflow "$WORKFLOW_ID" --file "$CASE_ZIP" --out-dir "$RUN/答题" --json
# 冻结本题实际答卷后执行
bun run ai-distill gemini blind grade --workflow "$WORKFLOW_ID" --input-dir "$RUN/答题" --file "$RUN/答卷.txt" --out-dir "$RUN/评分" --json
```

仅支持无起始工程的法律题及纯文字 TXT、正文和简单表格 DOCX。含图、扫描卷、工程文件、要求原生文件实测时走隔离原件流程。CLI 读取当前步骤 4，核对工作流、题面、题目版本、评分版本、材料清单和作答 TXT 摘要。阅卷只追加冻结八栏及分值、实答。原始分和文件环境影响分列，不能用文字答卷证明原生文件可用、构建成功或正式验收。

`agent config show` 查看通用 Agent，`system prompts show` 查看新期出题的 `authoring_defaults`，二者初始值为 `gpt-6.3-astra medium`。既有期次用 `project settings show --project UUID` 核对步骤覆盖。

所有项目可用 `project update --project <UUID> --skill-path <目录>` 设置主项目共享 Skill（影响同主项目各期）。出题用 `--skill-path` 单次选择目录，本地 Worker 以所选目录作为作者 `cwd`。用 `--provider codex --model gpt-6.3-astra --reasoning-effort medium` 指定本次模型与强度。临时高档用 `--provider codex --model gpt-6.3-astra --reasoning-effort high`，只覆盖本次派发。Codex / AGY 默认最高级注入所选 Skill 的全部文本，二进制列路径与摘要。

现有 Hono HTTP API 的命令行客户端与受限本地文件工具。Agent 默认直接调用本机 `http://127.0.0.1:3700` API；用户明确要求命令行时使用本 CLI。任何命令均不直连 PostgreSQL 或 SQLite 改写状态、不内置第二套评分/达标算法。

### 步骤 4 解题锚点

本地步骤 4 的 `solution_anchors` 缺省关闭，`豆包高经济价值`、`豆包高经济价值-返修`、`ALE专家出题` 默认启用。期次出题设置可选跟随主项目、启用或关闭。只影响新派发的本地 Worker 作者。网页端没有本机工具。运行 `bun run ai-distill project settings show --project <UUID> --json`，`solution_anchors` 返回主项目默认值 `project_default`、本期覆盖 `override`（继承时为 null）和本地生效值 `local_author`。

用 `project settings apply --project <UUID> --file <设置.json>` 提交本期**完整**的 `steps.author_question` 配置。保留已有模型、提示、材料模式和流程字段，在该对象顶层设置 `solution_anchors` 为布尔值，省略此键恢复继承。该接口整体替换步骤配置。`show` 仅展示配置。作者在本次工作区用 `focus ID ...` 取整卡，空选时按 `next` 提示处理。使用 [私有记事本](../server/authoring/README.md) 核对执行，设置回读只说明选择。

## 1. 快速查询与输出契约

```sh
# 全局概览或按命令前缀精确查参数白名单（推荐 Agent 按前缀查询，节省上下文）
bun run ai-distill --help
bun run ai-distill library --help
bun run ai-distill project --help
bun run ai-distill workflow --help
bun run ai-distill custom-step --help
bun run ai-distill dispatch --help
bun run ai-distill feishu --help
bun run ai-distill queue --help
```

- **公共旗标**：所有命令支持 `--json`；本机命令支持 `--api http://127.0.0.1:3700`（或环境变量 `AI_DISTILL_API_URL`，仅限本机回环地址、禁用重定向）。未知或重复旗标直接报错拦截。
- **JSON 信封与退出码**：成功输出 `{ "outcome": "complete" | "partial" | "waiting", "data": ... }`（`library job start` 同时保留顶层任务字段与 `outcome`/`data`）；错误写 `stderr` `{ "outcome": "error", "error": { "kind", "message", "http_status"?, "request_id"?, "outcome_unknown"? } }`。
  - `0`：查询成功、派发已受理或等待到终态（**不代表题目业务达标或飞书已验证**）
  - `1`：参数、文件或 HTTP/网络错误（写请求绝不自动重试；`outcome_unknown=true` 时先查状态）
  - `2`：部分派发未就绪/容量满，或存在失败任务/复核未通过
  - `3`：等待预算到期仍有任务运行（后台任务继续执行，不取消）
  - `130`：`SIGINT`/`SIGTERM` 中断等待（后台任务不取消）
- **下载安全**：所有 `--out` 下载/导出命令要求父目录已存在且目标文件/目录**不存在**（0600 独占创建，绝不覆盖）。

### 模块文件结构

| 文件 | 职责与边界 |
| --- | --- |
| `index.ts` | CLI 进程入口，统一处理 `SIGINT`/`SIGTERM` 中断信号、JSON 输出信封与退出码 |
| `client.ts` | 本机回环 HTTP API 客户端（`json`、`form`、独占 `downloadTo`），禁用重定向与写请求自动重试 |
| `shared.ts` | 共用基础设施：UUID 校验、SHA-256、独占/原子 JSON 落盘（`writeExclusiveJson`/`atomicWriteJson`）、`.lock` 互斥锁、工作流分页拉取（`fetchAllProjectWorkflowItems`）、可中断等待与有界并发映射（`mapWithConcurrency`） |
| `commands.ts` | 命令参数白名单、前缀帮助（`scopedHelp`）、HTTP 路由映射、有界轮询与批量交付对账 |
| `dispatch-pipeline.ts` | 零记忆一键流水线编排（`dispatch pipeline`）与最长 24h 批次有界等待（`dispatch wait`），自动跳过已归档/已过门禁项并锁死单波全并发槽位 |
| `project-onboard.ts` | `project materials load` 自动选版与 `project materials onboard` 一步候选筛选、加载及确定性幂等建题 |
| `batches.ts` | 本地静态切片清单文件维护（`batch create/show/skip`，**不向服务端 Worker 派发任务**；持久化 DAG 调度请使用 `dispatch`） |
| `library-batch.ts` | 全局材料库多条件（AND）分页规划与幂等执行（`library batch plan/run`） |
| `material-export.ts` | 校验提取页 SHA-256 并按 4 并发拉取生成本地材料预览目录（`library documents export`） |
| `feishu.ts`、`feishu-local.ts`、`feishu-reconcile.ts` | 飞书目标校验、4 并发批量同步落盘、脱离 API 的本地快照草稿交付与合册草稿只读远端对账 |
| `offline.ts` | 人工网页交互作业台导出、回复回收校验与对账台生成（`offline export/import/status`，分页早停 + 4 并发拉取） |
| `queue-diagnostics.ts` | 聚合 `/api/system/execution-queue` 与 `/api/monitor` 生成无副作用队列阻塞诊断 |
| `remote-materials.ts` | 经本地回环 SSH 隧道与 Bearer Token 执行旧工作流远程材料操作 |
| `*.test.ts` | 注入 HTTP 替身与临时目录的契约单元测试（不连接真实数据库、模型或飞书） |

## 2. 项目、设置、规则与 Skill

- **项目与期次**：`project list`、`project show --project UUID [--workflow-page N --workflow-page-size N]`、`project create`（默认 `library_v1`，旧目录显式 `--material-backend legacy --material-root`）、`project update`、`project phase-update`、`project delete --project UUID --confirm-name 精确全名`、`project-group list|phases|rename|archive|restore`。
- **项目配置与步骤提示词**：`project settings show | apply --project UUID --file JSON` 支持按顺序写入 `codex`（`null` 恢复系统默认）与 `steps`（`author_question`）；主项目共享步骤 4 提示词同步用 `project prompt update --project UUID --ordinal 4 --file 提示词文件 [--expected-prompt-file 旧文本]`。
- **规则文件、API 模型目录与项目 Skill**：`rules list`、`rules file --path`、`rules update --project UUID --path materials/xxx.md --file 本地文本 [--expected-sha256 SHA|null]`、`rules delete --expected-sha256 SHA`；`models api-catalog`（查询 `/api/llm-api/models` 系统已启用 API 模型清单，供材料脱敏/整理 API 通道选用）；`project skills --project UUID`（列出该项目 `skill/` 与多垂类 `skills/*` 全部可选出题 Skill 及默认路径）；`project skill list|generate|adopt`。
- **系统健康、提示词、并发与 Agent 全局配置**：`system health`、`monitor sources`、`monitor show [--source ID]`、`system prompts show | update --file JSON`、`system concurrency show | update --file JSON`、`agent config show | update --file JSON`、`agent test`。

## 3. 全局材料库、期次加载与分页

1. **原子提取入库与版本**：`library import --name 名称 --request-key UUID --manifest JSON [--description 说明] [--tags 标签1,标签2] [--source-batch 批次] [--material-grade L1|L2|L3|L4|L4+|L4-C+|L5] [--profile-file JSON] [--pdf-provider glm-ocr|mineru-api|mineru-cli] [--preserve-images]`（提取全部成功才生成正式包/版本；`manifest` 为 `{"files":[{"path":"...","redaction_mode":"model"|"declared_redacted","image_review_required"?:true}]}`；`library package list` 与 `library package update` 支持 `--source-batch`/`--material-grade`/`--domain` 检索及 `package_profile` 结构化画像维护）；已有包更新用 `library revision create --package UUID --version N ...`，查看包详情/引用与版本用 `library package show|usage --package UUID`、`library package revisions --package UUID`；均用 `library job wait --job UUID` 等待终态。
2. **提取与脱敏任务**：`library job start --revision UUID --kind intake|extract|redact --target local|server --request-key UUID [--project 期次UUID] [--extraction-job UUID] [--agent-model 模型 --reasoning-effort 等级 | --api-provider 供应商 --api-model 模型 [--api-base-url URL] [--api-thinking on|off] | --api-settings-file JSON]`。`aliases` 默认走本机 Agent 化名，也可显式指定统一 API 模型通道；`original` 期次无需 `redact`。
3. **期次模式查询、高效加载与一键建题（推荐 Agent 优先使用 `onboard`）**：
   - **速查期次处理模式与加载统计**：`project materials mode --project UUID`；`project materials summary --project UUID [--processing-mode aliases|original|mask]`（省略 `--processing-mode` 时自动读取当前期次模式）。
   - **一键选版加载并建题（单包 / 多包 / 按数量自动挑候选 / 清单续跑）**：
     ```sh
     # 自动从本期未使用、>10页（load_eligible!=false）且符合本期 aliases/original 模式的候选中挑 N 个包，一步完成加载与确定性幂等建题，直接返回 workflow_ids：
     bun run ai-distill project materials onboard --project <期次UUID> --count 20 [--q 关键词] [--require-prepared] --out .storage/onboard.json --json

     # 单包或指定包列表一步加载并建题（自动推导标题与包名中的 L2–L5 等级标签；仅加载不建题加 --load-only）：
     bun run ai-distill project materials onboard --project <期次UUID> --package <包UUID> [--title 名称] [--direction 方向] --json
     bun run ai-distill project materials onboard --project <期次UUID> --packages <UUID1,UUID2> [--require-prepared] [--load-only] [--out .storage/onboard.json] --json

     # 逐包定制标题/方向/跨期复用或对中断回执文件幂等续跑：
     bun run ai-distill project materials onboard --project <期次UUID> --file <清单或回执.json> [--out <新回执.json>] --json
     ```
   - **本地文件夹免云端提取直接建题（可选一键派发出题与指定垂类 Skill）**：
     ```sh
     bun run ai-distill project materials direct-question --project <期次UUID> --source-dir projects/阿里ALE/raw-materials/案卷01 --title "CyTOF面板复核" --request-key <UUID> [--skill-path life_science] [--auto-author] --json
     ```
   - **分步精细操作**：`project material candidates` → `project materials load --project UUID --package UUID [--redaction UUID | --revision UUID] [--reuse-workflow UUID --direction 方向] [--allow-short]`（省略 `--redaction/--revision` 时自动按期次模式与准入策略解析最新合格版本；更新/移除/恢复用 `project materials update|remove|restore`）→ `project materials question --project UUID --link UUID --version N (--redaction UUID | --revision UUID) --title 名称 --request-key UUID [...]`。跨期使用记录用 `project material uses` / `use events` / `use update`；旧项目迁移与兼容用 `project legacy-materials list|import|activate`、`material-package list|versions`、`project material-mode --project UUID --clear-existing`。
   - **项目加载准入策略与一等公民【材料包组合】（适用于初牛、ALE 等多包统筹大题）**：
     ```sh
     # 查看/调整/重置期次材料加载准入策略（required_stage: extracted|redacted|prepared, allow_bundle, min_estimated_pages）：
     bun run ai-distill project materials policy --project <期次UUID> --json
     bun run ai-distill project materials policy-update --project <期次UUID> --required-stage prepared --allow-bundle false --json
     bun run ai-distill project materials policy-reset --project <期次UUID> --json

     # 检视基础包原文目录、提取身份、主项目占用和文件同名冲突，创建组合后按下文单独处理整包脱敏：
     bun run ai-distill library bundle templates --json
     bun run ai-distill library bundle inspect --packages <UUID1,UUID2,UUID3> --project <期次UUID> --json
     bun run ai-distill library bundle create --file bundle.json --request-key <UUID> --json
     bun run ai-distill library bundle show --bundle <BUNDLE_UUID> --json
     # 确认组合包已满足期次模式和整理要求后，再执行已授权的加载/移除/恢复/建题：
     bun run ai-distill project materials load-bundle --project <期次UUID> --bundle <BUNDLE_UUID> --json
     bun run ai-distill project materials bundles --project <期次UUID> [--include-removed] --json
     bun run ai-distill project materials remove-bundle --project <期次UUID> --link <BUNDLE_LINK_UUID> --version 1 --json
     bun run ai-distill project materials restore-bundle --project <期次UUID> --link <BUNDLE_LINK_UUID> --version 2 --json
     bun run ai-distill project materials bundle-question --project <期次UUID> --link <BUNDLE_LINK_UUID> --version 1 --title "题目名称" --request-key <UUID> --json
     ```
4. **搜索批处理**：`library batch plan --kind intake|extract|redact|prepare (--project-query 简称 | --project UUID | --q 词) [...] --out 清单.json`（全分页扫描并以 **AND** 冻结范围）→ `library batch run --file 清单.json`（容量不足或未知写入自动停止，同文件可幂等续跑）。
5. **Codex 本地材料计划导出/导入**：`library documents export --plan JSON --out 新目录` 校验原文摘要并机械生成分册预览；`library documents import --plan JSON --request-key UUID` 正式入库脱敏结果。
6. **分页与轻量参数**：`library package list`（默认 30，按 `total_count` 翻页）、`library imports list`（默认 50）、`library package revisions`、`library prepare list [--summary-only]`（默认 20，`--summary-only` 省去完整 JSONB）、`library redaction show [--metadata-only]`、`project materials list`、`project material uses/events`、`question list`（`--page/--limit`，1–1000；支持 `--q` 与 `--field all|title|task_name|task_type|question|attachments|rubric|answer_approach|reference_answer` 按出题内容与附件字段检索）、`material-package list`、`result list`（默认 100，最大 500；支持 `--q` 与 `--field` 多字段检索）、`export list` 均支持服务端分页。

<a id="bundle-compose"></a>

## 按目标规格组合材料

CLI 创建时携带 `original_first: true` 并核对返回的组合原文版本与提取任务。服务端原件使用 `library job start --target server` 配合 API 设置。本机离线任务键按组合自身的 `redact-<原文版本ID>`、`prepare-<化名ID>` 绑定。

由 [material-bundle-composer](../toolSkills/material-bundle-composer/SKILL.md) 读取**未脱敏原文**并写方案。CLI 可批量复制本地选件或核对库内原文版本，入口为 [bundle-compose.ts](bundle-compose.ts) 和 [bundle-local.ts](bundle-local.ts)。三种用法任选其一。

```sh
bun run ai-distill library bundle compose --file plan.json --source-dir ./原始材料 --out-dir ./本地候选 --json
bun run ai-distill library bundle compose --file plan.json --project "$PROJECT" --out-dir ./期次候选 --json
bun run ai-distill library bundle compose --file plan.json --out-dir ./全局候选 --json
```

方案根为 `{"bundles":[... ]}`。完整本地例子见手册第 3 节。每组使用以下字段。

| 字段 | 约定 |
|---|---|
| `name`、`target_level`、`level_basis` | 名称（1–180 字）、目标 L3 / L4 / L4+ / L4-C+ / L5、私有选档依据。档位由操作人或 Agent 按来源指定，不能自动换算为题目级别或验证结果 |
| `blueprint` | 作者可见的四个文本字段 `unifying_role`、`business_scenario`、`shared_constraint`、`cross_pack_coupling`。可选的 `template_key` 放在组合顶层，默认 custom |
| `members` | 按附件顺序列 2–12 个成员。每项包含 `member_label`、`member_role` 和私有 `evidence`，另按来源选下方一种身份 |
| 本地成员 | `"files":["甲卷/合同.pdf","甲卷/结算.xlsx"]`。显式相对路径，拒绝越界、链接、隐藏或临时路径、空文件、成员内同文件名和同组合重复字节。按原文件名复制，不做提取、裁剪、改写或脱敏 |
| 库内成员 | 将 `inspect` 的 `package_id` 和 `resolved_source` 里的 `revision_id`、`extraction_job_id` 平铺在成员中。每个成员须为完整基础包，禁止嵌套组合包。成员不传 `redaction_id`、`preparation_id` 或 `files`，组合不传 `alias_overrides` |

库内先用 `library bundle inspect --packages UUID1,UUID2 --project "$PROJECT" --json` 取身份和目录。按原件逐份运行 `library documents show --revision "$REV" --extraction-job "$EXTRACT" --file "$FILE_ID" --json` 读取正文。只接受完整原文提取，排除声明已脱敏的文件和原件直通导览。库内 `inspect`、`compose` 固定向 `POST /api/material-library/bundles/inspect-candidates` 发送 `material_mode: original`，可显式加 `--source-mode original`。即使期次要求化名或整理，选材也只核对原文身份、组合开关和占用。省略 `--project` 时仅检查全局来源。期次加载另核对准入条件。

**收件与恢复**

- `--out-dir` 必须指向来源外已有父目录下的新目录。目录 0700、文件 0600。按计划顺序生成 `001/`、`002/` 等。每组 `manifest.json` 留存证据与设计依据。整批成功后写 `index.json`，状态为 `candidate`。正常异常退出会清理本次新建目录，进程强杀后缺索引的目录不能视为成功。
- 本地组可取 `001/materials/附件1/` 等文件，清单内 `source` 相对源根，`path` 相对 materials，附大小与 SHA-256。仅复制选定材料，未获得库内 ID。跨组引用相同文件可用于方案对照，登记互斥关系后再决定采用哪组。
- 库内组输出 `001/create.json`，不下载原件。目标写入蓝图、标签和可搜索说明。私有依据与检视冲突仅存本地。确认要保存时用 `library bundle create --file ./期次候选/001/create.json --json`，接 `library bundle show --bundle "$ID" --json`。保持原请求键和原文件，断连按原键对账，不要重新 compose 以重试写入。
- `create` 固定使用 `material_mode: original`，冻结基础包、版本和提取任务，生成独立组合包。创建时不派模型。通过 `library bundle list` 查询组合包，`library package list` 查询基础包。`bundle list --source-mode original` 可查原文创建的组合，`--source-mode redacted` 可查具备整包化名结果的组合及历史化名组合。同一新组合可能同时出现在两种筛选中。指定 `--project` 只返回可供新增加载的新组合。历史组合保留已有引用。

**保存后整包脱敏**

回读 `library bundle show`，取组合自身的 `source_revision_id` 和 `source_extraction_job_id` 作为下方 `REV`、`EXTRACT`。每个脱敏请求使用独立请求键。获得派发授权后，按原件所在执行端发起一次整包化名。下例为本机执行。

```sh
bun run ai-distill library job start --kind redact --template aliases --target local --revision "$REV" --extraction-job "$EXTRACT" --request-key "$REQUEST" --json
bun run ai-distill library job wait --job "$JOB" --timeout 1h --json
bun run ai-distill library bundle show --bundle "$ID" --json
```

超时沿原任务 ID 查询。核对任务终态、`redaction_status` 和 `bundle_redaction_id`。期次要求整理时再按加载模式对组合自身办理整理。成员已有化名结果不参与组合或整包脱敏。

**归档与永久删除**

`library bundle archive` 保留版本和脱敏结果，可用 `restore` 恢复。明确要永久删除时用 `show` 返回的 `lock_version` 作为 `VERSION`。期次仍加载、题目已有冻结引用或存在在途任务时，服务拒绝删除。

```sh
bun run ai-distill library bundle delete --bundle "$ID" --version "$VERSION" --json
```

该命令向 `DELETE /api/material-library/bundles/:id/permanent` 发送 `If-Match`，永久删除组合包及其独立脱敏结果，保留基础包、基础包脱敏结果及永久占用。回执 `deleted_redactions` 为已删除的整包脱敏数。若 `cleanup_pending_job_ids` 非空，CLI 返回 `partial`（退出码 2），记录已删除，到对应任务执行端以原 `--bundle` 和原 `--version` 重放，直至待清理列表为空。断连后使用同一组参数取回删除回执。历史共享目录或归属不明时先核实归属。

`dispatch pipeline --bundles` 为新组合生成中性题名，按 `--level` 或蓝图中的明确档位建题。L4+、L4-C+ 映射到建题接口的 L4，组合自身保留原标注。

## OFD与超限PDF上传前准备

上传或派发提取前若含 `DOC`/`WPS`/`OFD` 或超页数/大小上限 PDF，先执行纯本地转换切割（不写数据库、不调模型，OFD 需已授权安装转换依赖，转换件须人工抽查版面）：

```sh
bun run ai-distill library files prepare --manifest /绝对路径/原件清单.json --out /绝对路径/新输出目录 --json
```

成功后使用输出目录下的 `manifest.json` 执行 `library import` 或 `library revision create`；任一文件失败写 `failed.json` 且不生成 `manifest.json`。

## 材料整理（暂时废弃）

> [!WARNING]
> **当前暂时废弃（2026-12-22 起）**：Agent/API 材料整理（`library prepare start|resume|diagnose|list|show`、`--require-prepared`、`--required-stage prepared` 及 `batch`/`offline` 的 `prepare` 阶段）已在所有环境默认关闭（`require_prepared=false`）。完成脱敏（`redacted`）后直接加载建题与导出 DOCX/PDF（零影响）。仅保留命令与接口用于历史记录只读兼容；`library files prepare` 本地格式预处理**不受影响**。

`step dispatch author_question` 与 `dispatch pipeline` 采用同一项目策略。豆包高经济价值（含返修）与 ALE专家出题（含 B 组）隐藏整理摘要、候选组合及同期已用方向。`workflow material-scope sync` 仍同步来源与可见范围。

- **启动与续作**：`library prepare start --revision UUID (--redaction UUID | --extraction-job UUID) --request-key UUID [--project UUID] [--agent-model 模型 --reasoning-effort 等级 | --api-provider 供应商 --api-model 模型 [--api-base-url URL] [--api-thinking on|off] | --api-settings-file JSON | --web deepseek|gemini [--web-thinking on|off] [--web-model-label 标签]] [--execution-timeout 30m|0 | --no-timeout] [--force]`；失败/取消任务显式恢复用 `library prepare resume --job UUID --request-key UUID [--execution-timeout 30m|0 | --no-timeout]`。同样地，`library job start`、`library batch run`、`step dispatch`、`custom-step run` 与 `dispatch pipeline` 均支持 `--execution-timeout <时长|0|none>`（如 `45m`、`2h`、`0`）或 `--no-timeout` 按单次请求自定义超时或显式关闭超时。
- **查询与诊断**：`library prepare list --package UUID [--revision UUID] [--redaction UUID] [--project UUID] [--page N --page-size N] [--summary-only]`；`library prepare show --preparation UUID [--content]`；`library prepare diagnose --job UUID`（仅返回阶段、停止原因与安全计数，不含正文）。
- **建题绑定与同步**：`project materials question` 由服务端按包、版本、来源摘要与项目自动匹配冻结最近成功整理结果（对出题及材料 DOCX 排除 `hidden` 文书）；未归档且无活动任务的既有题目重跑整理后可用 `workflow material-scope sync --workflow UUID` 同步最新整理范围。
- **Office 版本查询**：`workflow material-docx generate --workflow UUID --json` 查看 `data.artifacts[].office`（此入口会生成或复用材料）；豆包标答归档后 `workflow delivery-package meta --workflow UUID --json` 查看 `data.metadata.office_versions`。`revision`、`created_at`、`modified_at`、`packaged_at` 和 `content_sha256` 随件返回。历史回执可缺省。 当前题版完成、ZIP 封包与各分件来源完成时间分别见 `metadata.authoring_finished_at`、`metadata.packaged_at`、`metadata.office_versions[].office.source_finished_at`，历史缺失视为未知。 `metadata.office_properties_version` 为标答附件属性格式版本，历史可能缺省。版本 3 起通过分件回执查询来源完成时间，Office 文件仅记录自身时间。
- **交付前与交付期通用零空白材料 DOCX / PDF 导出**：题目只要具备可用材料（无需等待出题或第 8 步归档），即可通过 `workflow material-docx generate --workflow UUID [--combined] [--out-dir 新目录]` 或 `workflow material-pdf generate --workflow UUID [--mode hybrid|image] [--combined] [--out-dir 新目录]` 导出至 `附件库/.../成果/` 并可选直出至全新本地目录。PDF 默认按脱敏分类逐份导出 `<文书名>.pdf`（无 15MB 分册、无 `001-` 前缀）；显式 `--combined` 合并为单文件 `案卷材料.pdf`；`--mode image` 分册已废弃，仅保留显式参数兼容（HTTP 服务须重启加载新代码后默认生效，CLI/源码改动即时生效）。

## 4. 零记忆 `<30s` 批次流水线（推荐首选）、单步派发、定制步骤与离线/远程通道

### 零记忆三步标准流水线 SOP（`dispatch pipeline` + `dispatch wait` + `batch-package.ts`）

严禁手拼千行 JSON 清单或逐题串行循环等待。推进整期既有题目或新建题全链路统一使用 `dispatch pipeline`（纯 HTTP 调服务端 SQLite 持久化有向无环图，Worker 自动跨阶段补位）：

```sh
# 1) 启动流式持久化流水线（默认 --from post-author 绝不重出已成稿题目；自动跳过已归档与已过 verify_gate 项，锁死 ALE 默认 formal_5=5槽［快速抽测 --preset sample_3=3槽］ / ALE专家出题默认直出，日常盲测 --preset pilot_platform_2slots，正式双模 --preset formal_platform_3slots / 初牛默认 formal_3models=3槽）
bun run ai-distill dispatch pipeline --project <UUID> --all --json
# 也可一步等待收束（最长支持 24h，默认 6h）：
bun run ai-distill dispatch pipeline --project <UUID> --all --wait --timeout 6h --json
# 新建题四段式全链路（出题 -> 0槽硬筛 -> 单波满槽标定 -> 第8步归档）：
bun run ai-distill dispatch pipeline --project <UUID> --source-dirs <目录1,目录2> [--skill-path legal|life_science] --json
bun run ai-distill dispatch pipeline --project <UUID> (--packages <UUID,...> | --count 10 [--q 词] | --bundles <UUID,...>) --json

# 2) 轻量进度巡检或有界等待（超时返回 outcome="waiting" / 退出码 3，绝不取消后台运行中批次）
bun run ai-distill dispatch show --batch <BATCH_UUID> --summary --json
bun run ai-distill dispatch wait --batch <BATCH_UUID> --timeout 6h --json

# 3) 买方/平台整批封包与哈希核验
bun projects/初牛/scripts/batch-package.ts --project <UUID> --batch-id <BATCH_ID> --out <OUT_DIR> --require-l4-runs
bun projects/阿里ALE/scripts/batch-package.ts --project <UUID> --batch-id <BATCH_ID> --out <OUT_DIR>
bun projects/ALE专家出题/scripts/batch-package.ts --project <UUID> --batch-id <BATCH_ID> --out <OUT_DIR>
```

- **三路故障恢复分流表**：
  1. **仅修补 `grade.py` / `checks.py`（题面与输入未变）**：`bun run ai-distill dispatch pipeline --project <UUID> --ids <UUID,...> --regrade-only --json`（自动跳过 `verify_gate` 保护已存轨迹与补丁，0 模型调用秒级离线重评并衔接归档）。
  2. **基建/超时偶发失败或抽测升正式标定（题包未变）**：`bun run ai-distill dispatch pipeline --project <UUID> --ids <UUID,...> --reset-failed --json`（仅对失败或 `sampling_qualified` 题目传 `options:{reset_failed:true}` 单波重跑，未启动与已通过题绝不重跑）。
  3. **题面/参考解/立意缺陷（全对过易、全错无解或 `verify_gate` 结构阻断）**：修订方向或生成返修建议后执行 `step dispatch author_question`（或 `dispatch pipeline --project <UUID> --ids <UUID,...> --from auto`）生成新步骤 4 版本并自动重走下游。
- **区分 `dispatch` 与 `batch`**：`dispatch pipeline/start/wait/show/limits/stop/events` 驱动服务端 Worker 持久化 DAG；`batch create/show/skip`（`cli/batches.ts`）仅管理本地静态切片 JSON 文件，不会向服务端队列提交任务。

### 单步派发、定制步骤、网页/离线与远程通道

- **单步批量派发流**：`workflow ids --project UUID [--kind question --page 1 --page-size 500]` / `workflow status --project UUID (--ids ... | --all)`（每批 <=100，3 并发）→ `step dispatch STEP_KEY --project UUID (--ids ... | --all)` → `attempt wait --ids UUID,... [--timeout 1h]`（默认 `view=status`，多模型须传入全部返回的 `attempt_ids`）→ `question show --workflow UUID [--status]` 或 `result show --workflow UUID`。单题归档可执行 `workflow publish --workflow UUID [--task-id ID --org ORG] [--pilot-skip-optional]`。
  - `step dispatch author_question` 支持单次指定垂类 Skill `--skill-path <路径/Skill名/目录短名>`、覆盖 `--provider codex|agy --model 模型 --reasoning-effort 等级`，或改走网页通道 `--web deepseek|gemini [--web-thinking on|off] [--web-model-label 标签]`。
- **项目隔离定制步骤单题控制（`custom-step`）**：
  - `custom-step list --workflow UUID` 查看该项目注册的定制步骤、就绪状态与活跃子任务数；
  - `custom-step run --workflow UUID --step KEY [--file JSON]` 入队运行（**必须按所选 `preset` 单波全量并发入队，严禁压低 `max_parallel_subruns` 分波跑**：如 ALE 持久化键 `ale_calibrate_8plus1` 默认传 `{"preset":"formal_5","max_parallel_subruns":5}`［对齐买方恰 5 次校准规范；快速抽测传 `{"preset":"sample_3","max_parallel_subruns":3}`］、ALE专家出题 `ale_expert_platform_eval` 默认关闭红黄牌深审直接跑盲测（`pilot_platform_2slots`=`1`槽 `gpt-6.1-sol / medium` 单模盲答，正式双模传 `{"preset":"formal_platform_3slots","max_parallel_subruns":2}`；显式传 `"enable_stage1_review":true` 或选 `stage1_review_only` / `formal_platform_redteam_5slots` 时才跑红黄牌）、初牛传 `{"preset":"formal_3models","max_parallel_subruns":3}`；仅修判分脚本未改题面时传 `{"regrade_only":true}` 秒级重评）；
  - `custom-step wait --workflow UUID --step KEY [--timeout 1h]` 有界等待至终态（最长支持 `24h`；全部子运行收束且 `status=succeeded` 返回 `complete`）；
  - `custom-step cancel --workflow UUID --step KEY` 取消在途子任务；`custom-step repair-evaluation --workflow UUID --step KEY --file JSON` 保存结构化返修评价 JSON。
- **网页 Agent 通道（`web`）**：独立 6 槽位（需 064 迁移），仅支持 `library prepare start --web` 与 `step dispatch author_question --web`；管理命令：`web status`、`web doctor`、`web login --provider deepseek|gemini`、`web close`。
- **离线作业台（`offline`）**：不自动驱动浏览器，适合人工在网页端交互：`offline export --stage redact|prepare|author --out <目录> [--count N] [--web deepseek|gemini] [--project UUID] [--ids UUID,...]` 导出每任务 zip 与 `对账台.md`；人工将回复放入 `reply/reply-1.md`（续写 `reply-2.md`...）后运行 `offline import --out <目录>` 校验入库（未通过自动生成下一轮修正 zip）；`offline status --out <目录>` 查看汇总。
- **本地批次与统一标准交付包下载**：`batch create|show|skip` 管理本地固定范围 JSON 清单；跨项目统一归档包探测与下载使用 `workflow delivery-package meta --workflow UUID` 与 `workflow delivery-package download --workflow UUID --out 新路径.zip`（优先读取 `delivery-package.json`，自动兼容初牛与 Work 五件套）；单产物与材料读取支持 `artifact download --artifact UUID --out 新路径`、`material text --workflow UUID --material UUID --redacted-only`、`material download --material UUID --out 新路径`；历史及通用导出命令 `siriser download`、`skill-dependency download`、`workflow material-docx generate`、`workflow material-pdf generate`、`workflow redacted-docx generate`、`workflow material-image-docx download`、`workflow archive-xlsx download` 完整可用。
- **远程执行（`remote`）**：仅用于旧材料工作流（`remote material run|start|status|sync`），须先配置 SSH 本地回环隧道与 `.env` 的 `REMOTE_MATERIAL_API_URL` / `REMOTE_MATERIAL_TOKEN`（见 [REMOTE.md](../skill/REMOTE.md)）。

## 显式恢复与交付确认

先通过 `question show --workflow UUID --status`、`workflow library-history --workflow UUID`、`workflow hooks show`、`workflow attempts --workflow UUID --ordinal N`、`queue show [--history]` 或 `queue diagnose` 核实原对象状态，再执行显式恢复（不自动重调模型）：

- **出题检查点恢复 / 历史尝试切换 / 显式题包恢复**：`workflow authoring restore --workflow UUID --attempt UUID`；`workflow authoring select --workflow UUID --attempt UUID --expected-latest-attempt UUID`；`workflow authoring recover-draft --workflow UUID --attempt UUID (--inspect | --file JSON)`
- **题目设计/开头修订/撤回归档/软删对账与恢复**：`workflow design update`、`workflow opening revise --workflow UUID --file JSON`、`workflow archive withdraw --workflow UUID`、`workflow deleted-sources --project UUID --ids UUID,...`、`workflow restore-deleted --project UUID --deleted-after ISO --expected-count N`
- **脱敏复核与坐标级主体名称修订**：`library redaction revalidate --redaction UUID`（`valid` 与 `usable_for_question` 同为 `true` 才返回 `complete`）；`library name-revision source --redaction UUID --project UUID` → `library name-revision review --file JSON` → `library name-revision preview --redaction UUID --project UUID --review-call-id ID` → `library name-revision apply --redaction UUID --file JSON`
- **独立材料纯净化（提取完/脱敏完自动走 + 零重启主动调用）**：`library purify (--in 文件或目录 | --redaction UUID | --package UUID | --project UUID | --all | --source-batch 批次) [--q 关键词] [--limit N] [--out 新文件 | --out-dir 新目录] [--drop-english-paragraphs] [--strip-all-fences]`。统一复用唯一事实源 `shared/scan-noise.ts`：日常流水线在**提取完**（`storeExtractedDocument`，普通/MinerU/GLM-OCR）、**脱敏完**（`compileAgentTextMaterialPlan`，Agent/API/离线三通道）自动执行，并在步骤 4 非 `db_text` 锁定文本挂载与材料 DOCX/PDF 导出时兜底净化；也可**不重启 API/Worker** 随时通过本命令主动排查/净化本地文件、单包/单脱敏版、指定入库批次、全库或期次材料（不直连数据库、不调模型、不改原件或冻结快照；默认干跑只输出报告，传 `--out`/`--out-dir` 才写入）：
  - **五种互斥入口**：
    - `--in <文件或目录>`：本地文本文件（`.md`/`.txt`/`.markdown`）或目录递归处理（跳过符号链接与 `.json` 报告）。
    - `--package <UUID>`：自动通过 `/packages/:id/revisions` 定位当前版本优先的最新可用脱敏版本，支持 `--out` 或 `--out-dir`。
    - `--redaction <UUID>`：指定脱敏版本；优先取预览 `package_name` 并兼容回退查询 `/packages/:id`（适配未重启的旧版服务）。
    - `--source-batch <批次名>` / `--all`：按 `ready_only=true` 分页批量扫描指定入库批次或全库已具备可用脱敏版本的包（未脱敏包由服务端直接过滤不出现；可配合 `--q <关键词>`、`--limit N` 截断；仅允许 `--out-dir`；若 `ready_only=true` 返回的包在 `/revisions` 中仍无可用脱敏版则计入 `skipped_count` 而不中断）。
    - `--project <UUID>`：仅处理期次已加载材料中存在 `selected_redaction_id` 的脱敏版本（原文期次返回 `total_items: 0` 并附 `note` 提示；仅允许 `--out-dir`）。
  - **选项与输出边界**：`--drop-english-paragraphs` 启用整段英文清理；`--strip-all-fences` 为一次性展示剥围栏选项（合法 `<=65536` 字符且 `<=200` 行的单/多行 JSON 对象或数组在剥围栏后仍受保护幂等，但勿对已剥围栏的非 JSON 代码块重复运行）；输出一律 `0600`/`0700` 独占新建（`--out-dir` 同时写 `purify-report.json`，单文件 `--out` 仅写净化后文件）；`--json` 模式的 `stdout` 为纯净 JSON，`$ bun ...` 位于 `stderr`。
  ```sh
  bun run ai-distill library purify --in ./materials --out-dir ./purified --strip-all-fences --json
  bun run ai-distill library purify --package <包UUID> --out ./pkg-clean.md --json
  bun run ai-distill library purify --redaction <脱敏UUID> --out ./clean.md --json
  bun run ai-distill library purify --source-batch "wx-20261222-b1" --limit 20 --out-dir ./batch-clean --json
  bun run ai-distill library purify --all --q "某案" --limit 50 --out-dir ./lib-clean --json
  bun run ai-distill library purify --project <期次UUID> --limit 20 --out-dir ./proj-clean --json
  ```
- **钩子恢复**：新后置增强用 `hook retry --hook UUID [--acknowledge-side-effects]`；旧主尝试钩子失败用 `attempt resume-hooks --attempt UUID [--acknowledge-side-effects]`
- **本机队列对账与任务取消**：`queue cancel --job UUID`、`queue adopt --file JSON`、`queue abandon-job --job UUID --acknowledge-unknown-result`（原子入库专用兼容 `queue abandon-import`）、`queue reconcile-failed --job UUID --event UUID --instance UUID`
- **单题或全期归档与飞书回执核对**：`attempt wait` 仅代表本地归档尝试结束；豆包飞书可用单题 `workflow delivery show --workflow UUID` 或批量 `workflow delivery show --project UUID (--ids ... | --all) [--base-token BASE --table TABLE]` 核对目标表回执 `status=succeeded` 且 `verification.status=passed`（批量模式直接输出 `pending_sync_workflow_ids` 漏传清单）。

## 豆包飞书交付

普通和返修项目用 `workflow publish --workflow UUID` 归档，系统按分件声明生成标答文件，自动同步本期目标。用 `workflow delivery show --workflow UUID` 查远端回执。返修除第六期冻结目标外，须配置本期目标；本地已归档后缺目标或同步失败，核对目标再走 `feishu sync` 补传。指定原行返修另按审批清单办理。

法律普通及返修项目 `draft-sync` / `sync`（含批量）自动按题封一个标准 ZIP。`--attachment-format` 选择包内材料格式，`--combined-material` 控制卷内合册。单卷 PDF 上限 15,000,000 字节，输入 ZIP、标答和证明本次交付总量按 2,000,000,000 字节核对。旧服务须先加载新代码，核回执 `verification.input_archive`。正式操作先核[当期资格与来源](../projects/豆包高经济价值/质检与评分规范/完备性与AI率检查规范.md)。

复用共用飞书交付函数 `server/publishing/feishu-delivery.ts`（豆包各主项目自带冻结期次默认目标，其他主项目可通过 `feishu config set` 配置默认目标或在命令中显式指定 `--base-token` 与 `--table`；需运行服务加载最新代码，安装 `soffice` 方可转图像版 PDF）：

```sh
# 配置/建表
bun run ai-distill feishu config show --project <PROJECT_UUID> --json
bun run ai-distill feishu config set --project <PROJECT_UUID> [--base-token <BASE> --table <TABLE>] [--attachment-format docx|pdf] --json
bun run ai-distill feishu table create --project <PROJECT_UUID> --name <新表名> [--base-token <BASE>] --json

# 草稿同步（步骤4成功且未归档，表内标“未完成”；支持合册PDF/DOCX、开头修订版或精确替换旧rec记录；批量默认 4 并发）
bun run ai-distill feishu draft-sync --workflow <WORKFLOW_UUID> [--base-token <BASE> --table <TABLE>] [--revision-attempt <UUID> | --replace-record-id <recID>] [--attachment-format pdf --combined-material] --json
bun run ai-distill feishu draft-sync-batch --project <PROJECT_UUID> --ids <UUID1,UUID2> --out .storage/draft-sync.json [--base-token <BASE> --table <TABLE>] [--attachment-format pdf --combined-material] [--concurrency 4] --json

# 正式归档补传（已达标且步骤8归档成功，表内标“已完成”；批量默认 4 并发）
bun run ai-distill feishu sync --workflow <WORKFLOW_UUID> [--base-token <BASE> --table <TABLE>] [--attachment-format pdf --combined-material] --json
bun run ai-distill feishu sync-batch --project <PROJECT_UUID> --ids <UUID1,UUID2> --out .storage/sync.json [--base-token <BASE> --table <TABLE>] [--attachment-format pdf --combined-material] [--concurrency 4] --json

# 步骤 4 成功后，送测只取公开题面和交付案卷。将 CLI 回执留在公开目录外
bun run ai-distill workflow public-input export --workflow <UUID> [--combined] --out-dir <新目录> --json

# 步骤 8 成功后，取归档标答，禁止发给答题端
bun run ai-distill workflow delivery-package download --workflow <UUID> --out <标答新文件.zip> --json

# 脱离业务API的本地快照草稿交付（仅用户明确要求时使用；复用同一进程内会话与并发上传）
bun run ai-distill feishu local-sync --manifest <清单.json> --out <新回执.json> --base-token <BASE> --table <TABLE> --json

# V2 单题本地快照。支持原生 .pdf/.docx/.xlsx 与获准图片(.png/.jpg/.jpeg，仅公开案卷，禁作标答；默认单件 <=15MB，不自动拆分)，
# 可选 --proof-dir 隔离在 公开/ 外的 证明材料/，支持 --plain-text-answer 或 --public-only 解耦空标答目录。
# 前两条仅本地读写；最后一条仅兼容纯 PDF + 非空标答的旧版草稿上传，九期原行返修请走 submission-kit。
bun run ai-distill feishu local-pack --workflow <UUID> --attempt <UUID> --file <审定题包.json> --input-dir <公开原生案卷目录> [--answer-dir <标答附件目录> | --plain-text-answer | --public-only] [--proof-dir <证明材料目录>] [--max-input-bytes 15000000] --out-dir <新快照目录> --json
bun run ai-distill feishu local-check --manifest <快照目录/manifest.json> [--max-input-bytes 15000000] --json
bun run ai-distill feishu local-sync --input-zip --manifest <快照目录/manifest.json> --manifest-sha256 <已审清单摘要> --out <新回执.json> --base-token <BASE> --table <TABLE> --json
```

`public-input export` 请求 `POST /api/workflows/:id/public-input`，按有效出题版本、项目布局与默认交付格式导出 `题面.txt`、`案卷/`，返回各件顺序、大小及 SHA-256。豆包法律与返修默认按冻结原附件分卷。完整结构化脱敏卷在分卷和合册时均保留来源卷页定位，长页自动续排，空页跳号。选材题只导出已选正文，单卷超过 15 MB 时按卷续分 PDF。送测 `--combined` 对应 `?combined=true`，同步同样合册需同时指定 `--attachment-format pdf|docx --combined-material`，格式与送测一致。核对送测权限与冻结输入后只给答题端这两项。出题时同步保存标答正文和私有分件声明，交付时生成文件。只有旧题缺少所需声明时才在归档前用 `workflow authoring recover-draft --workflow <UUID> --attempt <最新尝试UUID> --inspect` 核对来源，再将 `--inspect` 换为 `--file <同源恢复请求.json>`。请求须含 `expected_input_digest`、`reason`、完整 `draft`（内含 `reference_answer` 与非空 `reference_files`）。按[制作与核验](../toolSkills/doubao-answer-review/references/标答制作与交付.md)核对新增尝试及新版本，重新核验下游。带 `reference_files` 的豆包题在步骤 8 自动生成可下载标答 ZIP，已归档的 `feishu sync` 从该 ZIP 分件上传，端到端取件不需本地再封包。

V1 沿用 DOCX 输入清单。V2 支持原生案卷 PDF/DOCX/XLSX/PNG/JPG/JPEG（`.docx` 验 `word/document.xml`、`.xlsx` 验 `xl/workbook.xml`、图片验魔数头，单件默认上限 `15,000,000` 字节，超限报错不静默改写）、独立标答 DOCX/XLSX/PDF（禁止图片作标答）及可选隔离的 `证明材料/`（`.png`/`.jpg`/`.jpeg`/`.pdf`，严格置于 `公开/` 外）。`--plain-text-answer` / `--public-only` 允许 `answers: []` 避免提前伪造标答附件；无 `proofs`/`answer_mode` 的历史 V2 清单保持兼容。父目录须存在，快照独占创建。清单含私有答案和判据，仅 `公开/` 用于答题。含非 PDF 原生输入、`证明材料/` 或空标答实件的快照会被 `feishu local-sync` 拒绝（仅限本地核对/试答或九期 `submission-kit` 原行返修）；本地清单 V1、纯 PDF + 非空标答 V2 均可加 `--input-zip` 将 PDF 封为单 ZIP 并核对回执；本地命令没有项目上下文，省略时仍传散件。按[标答核验指引](../toolSkills/doubao-answer-review/references/标答制作与交付.md)另验内容、功能和版式。此路径不写业务库或推进归档。

批次命令仅接受明确 `--ids`（无 `--all`），支持 `--concurrency 1..8`（CLI 默认 `4`），每题发送前落盘 `dispatching`，遇到任一 `failed` / `in_progress` / `unknown` 立即停止领取后续 `pending` 项并等待在途请求正常落盘，**绝不中断或自动重试**（非法律 ZIP 项目的合册 DOCX 草稿异常时仅做一次只读远端字段/token 对账恢复）。补传前必须先核实远端记录与 `workflow delivery show` 回执。

## 5. 定向测试验证

```sh
bun test ./cli/client.test.ts ./cli/commands.test.ts ./cli/project-onboard.test.ts ./cli/feishu.test.ts ./cli/library-batch.test.ts ./cli/remote-materials.test.ts
```

（注意使用 `./cli/...` 完整路径，不要运行 `bun test cli` 以免按子串误匹配其他目录。）

批次流水线与自定义清单入口为 `dispatch`（`dispatch pipeline`、`dispatch wait`、`dispatch preview|start [--wait]`、`dispatch show|limits|stop|events`），底层契约与持久恢复见[批次调度](../server/batch-dispatch/README.md)。

### 材料持久批次

`library batch preview --file 请求.json --manifest-out 新清单.json` 调用共用只读预览接口。请求含 `id`（UUID）、`kind`、`package_ids`、`source`（original/redacted）及可选 `project_id`。新清单独占创建且不覆盖。核对跳过原因后，`dispatch start --file 新清单.json` 启动，`dispatch show/wait --batch UUID` 查进度。没有就绪项时不输出派发清单。旧 `library batch plan/run` 保留文件清单恢复兼容；希望关闭客户端后自动推进时采用新持久入口。

`library list` 的材料列表响应包含 `preparation_status`（当前版本最近一次整理任务），跨期次与来源。需要确认指定来源是否可用时调用 `library batch preview`。

在原作者沙盒修复 ALE 专家题包封装时，执行 `bun run ai-distill workflow authoring check-ale-draft --workspace <沙盒根目录> --json`。命令只读本地 `output/result.json`，复用项目门禁检查字段、目录枚举、评分项编号和精确总分。成功仅表示外壳有效。

`dispatch pipeline --feedback-max-question-mean 40` 用于共同得分反馈，新任务未指定预设时启用正式双模，将含等号的单题观察目标写入 ALE 专家平台评测的 `options.feedback_max_question_mean`，包括 `--from post-author` 的恢复批次。固定四题的整轮目标另行汇总。在由人工或审查模型核验的新版方向取代自动返修提示时，加 `--skip-repair-evaluation` 将其写进作者分项；历史诊断保留。已有题须 `--from auto` 才能传该作者选项。
