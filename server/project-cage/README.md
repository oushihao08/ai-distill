<!-- 文件职责：说明多项目入笼契约（Project Cage）、三大标准插座、统一交付包回执（delivery-package.json）与 20+ 项目扩展规范。 -->
# 项目笼契约与统一交付底座（`server/project-cage`）

面向后端与各业务项目（`ALE`、`ALE专家出题`、`初牛`、`Work法律全场景`、`豆包高经济价值` 及后续新增项目）的 AI 与人类维护者。

设计原则：**在能力与约束之间优先保证能力与灵活**。底座仅约束**目录边界、路径防越界、版本/哈希一致性、槽位计量（1 Agent = 1 槽位）与最终交付回执格式**；笼子内部允许各项目自由编写任意 Python/Node 脚本、Docker/VM 容器运行器、领域专属 Schema 或多模型标定拓扑，绝不用死板框架限制业务能力。

---

## 1. 模块文件与公开入口

| 文件 | 主要公开入口 | 职责与调用方 |
| --- | --- | --- |
| [`contract.ts`](contract.ts) | `ProjectCage`、`defineProjectCage()`、`DELIVERY_PACKAGE_MANIFEST_FILENAME`、`StandardDeliveryPackageManifest` | 声明单项目入笼身份、三大插座描述符与跨项目标准交付回执 `delivery-package.json` 类型；校验 `project_key` 安全路径字符（禁斜杠、`..`、控制字符） |
| [`deterministic-materials.ts`](deterministic-materials.ts) | `normalizeDocxZipDeterministic()`、`buildDeterministicMaterialDocx()`、`buildDeterministicPreparedDocxFiles()`、`buildDeterministicPreparedDocumentPdfs()`、`buildDeterministicPreparedHybridPdfVolumes()`、`buildDeterministicPreparedImagePdfs()`、`resolveCagedInputMaterials()` | 零业务规则确定性 `.docx` 时间戳归一化（保证同内容多次渲染 SHA-256 逐字节一致）、合册与纯 Markdown 回退均先经 `filterMaterialDocxSource()` 净化再建 DOCX、按整理标题拆分 `001-<整理标题>.docx` 构建器、按脱敏分类文书逐份导出 `<文书名>.pdf` 构建器（`buildDeterministicPreparedDocumentPdfs`，无分册无 `001-` 前缀）、无大片留白合册混合 PDF（传 `singleVolume: true` 固定输出单文件不分册 `案卷材料.pdf`；历史项目笼冻结卷宗默认 `false` 保留 `案卷材料_第XX册.pdf` 与 `deterministic-pdf-cache-v2` 兼容）、确定性去留白图像 PDF 构建器与多模式冻结输入解析器 |
| [`pre-authoring-lock.ts`](pre-authoring-lock.ts) | `CagedInputMode`、`resolveEffectiveInputMode()`、`assertProjectSkillAssetCopiesSynced()`、`runCagedPreAuthoringLock()`、`materializeLockedBeforeGateInputs()`、`resolveRegisteredBeforeGateTextMaterials()` | 统一声明式出题前（`before:4`）材料策略锁（默认 `defaultInputMode` + 白名单 `allowedDirectionModes`）：支持 `db_text`（读取后立即纯净化并标记 `text_purified: true`，同时兼容历史无标记冻结锁按原哈希核验，不渲染 `input/raw/`）、`combined_docx`（合册 `附件N.docx`）、`prepared_docx`（分件 `001-<标题>.docx`）、`prepared_pdf_hybrid`、`image_pdf` 及原件 `raw_passthrough`；支持 `[input_mode=...]` 按题切换 |
| [`staged-lifecycle.ts`](staged-lifecycle.ts) | `extractDelimitedPackageJson()`、`runCagedVerifyGateLifecycle()`、`createCagedStagedDirResolver()`、`createInFlightGroupAbortCoordinator()` | ALE 与初牛等项目共用的 `verify_gate` 生命周期（失败清场与 `.source-digest.json` 原子签发）、多槽并发单飞 `staged/tasks/<id>` 解析器及同组在途 `AbortController` 联动早停协调器 |
| [`archive-helper.ts`](archive-helper.ts) | `loadVerifiedArchiveAttachments()`、`resolveVerifiedCagedStagedTaskDir()` | 第 8 步 `scripts/archive.ts` 共用的冻结材料加载校验（`library_v1` + 旧 `artifacts`）与 `realpath` 零符号链接越界暂存目录绑定校验 |
| [`cage-tools-sync.ts`](cage-tools-sync.ts) | `assembleSingleFileVerifierBundle()`、`syncProjectCageTools()`、`syncAllWorkspaceCageTools()`、`ensureCageToolsSyncedForAuthoring()` | 读取 `projects/<名>/scripts/cage-tools.json`，将 [`python/`](python/README.md) 下的零业务规则母版与笼内 `*_tail.py` 确定性组装为单文件 `scripts/<lib>.py`，并自动原子同步至 `skill/assets/` 与全部 `skills/<垂类>/assets/`（支持 `pinned: true` 冻结封版） |
| [`python/`](python/README.md) | `office_lint.py`、`ooxml_verifier_core.py` | **全仓唯一维护源**的零业务规则 Python 纯标准库公式求值、`.xlsx`/`.docx`/`.md` 提取与尾号匹配核心 |
| 标答交付包 | 按步骤 4 当前有效尝试（含显式历史选择）验证回执。`readStandardDeliveryArchive` 可传 `expectedSourceDigest` 进一步绑定同步端快照。 |
| [`delivery-receipt.ts`](delivery-receipt.ts) | `writeStandardDeliveryManifest()`、`readStandardDeliveryArchive()`、`inspectDeliveryPackageMeta()` | ① 供各项目 `scripts/delivery.ts` 落盘后写出 `delivery-package.json`；② 供全局路由 `GET /api/workflows/:id/delivery-package` 校验版本与 SHA-256 后流式下载（优先读 `delivery-package.json`，自动向下兼容 `初牛交付包.json` 与 `Siriser五件套.json`）；③ 供 `GET /api/workflows/:id/delivery-package/meta` 返回下载按钮文案与试归档豁免能力，消除前端项目 `if/else` 硬编码 |
| [`index.ts`](index.ts) | 模块公共导出门面 | 统一导出契约常量、类型、纯工具同步与交付回执读写函数 |
| [`project-cage.test.ts`](project-cage.test.ts)、[`cage-tools.test.ts`](cage-tools.test.ts) | 契约、纯工具同步与多项目合规扫描单测 | 验证 `defineProjectCage`、Python 纯底座零业务词与双向能力并集、多垂类自动同步、确定性 DOCX 兼容及在库项目合规性 |

---

## 2. 项目笼三大标准插座（Three Cage Sockets）

所有项目代码与资料统一关在 `projects/<Project>/` 笼子内，仅通过以下三个标准插座接入公共工作台、CLI 与批次调度器：

| 插座 | 标准位置与传参入口 | 笼子约束（底线） | 笼内自由度（不设限） |
| --- | --- | --- | --- |
| **插座 1：出题输入（Skill + 材料）** | • Skill：`projects/<Project>/skill/`（单目录）或 `projects/<Project>/skills/<vertical>/`（纯多垂类或混合），派发传 `skill_path`（支持相对路径、绝对路径、Skill `name` 或子目录名如 `legal` / `life_science`）<br>• 材料：全局材料库包（`library_v1`）**或**指定本地目录/文件路径（`POST /api/projects/:id/direct-raw-questions` / CLI `project materials direct-question --source-dir` / 批次 `author.input.source_dir`） | • `lstat` + `realpath` 严禁符号链接越界<br>• 同名子目录文件自动按 `subdir__filename` 消歧并锁死 SHA-256<br>• **`materials/`、`skill/`、`skills/<name>/` 参与完整文件集指纹，严禁在内部放置说明 `README.md` 或临时草稿** | • 可只有 `skill/`、只有 `skills/*` 或两者并存<br>• 可用脱敏文书（`aliases`）、提取原文（`original`）或免云端 OCR 原件二进制直通（`raw_passthrough`） |
| **插座 2：定制步骤与多路并发组（可选）** | • 目录：`projects/<Project>/custom-steps/index.ts`<br>• 底座：[`server/custom-steps/`](../custom-steps/README.md) + [`server/run-group/`](../run-group/README.md)<br>• 触发：网页 `WorkflowCustomSteps.vue`（按 `ui_presets` 自动渲染按钮）、CLI `custom-step run`、批次清单 `type: "custom_step"` | • 运行时只写 `.storage/<workflow_id>/custom-steps/<project_key>/`<br>• **严格 1 Agent = 1 槽位**（`5+1` = 6 槽，`3+1` = 4 槽，`4 模型` = 4 槽），经 `registerLocalGroupJobs()` 整组原子入队<br>• 全组屏障收束后才放行下游，早停自动撤单 | • 自由定义静态/动态反例门禁（0 Agent 槽）、Docker/VM 离线容器标定、本机隔离沙盒或异构模型裁判矩阵<br>• 支持 `regrade_only: true` 零 Token 秒级重评已有轨迹 |
| **插座 3：第 8 步统一交付归档** | • 目录：`projects/<Project>/scripts/archive.ts`（可选准备）+ `projects/<Project>/scripts/delivery.ts`（子进程交付）<br>• 下载：`GET /api/workflows/:id/delivery-package` 与 CLI `workflow delivery-package download` | • 核对当前出题/达标版本 `source_digest` 未变<br>• `scripts/` 内禁止符号链接，子进程不接收数据库或模型密钥<br>• 落盘后写出标准 `delivery-package.json`（含 `sha256` 与 `size_bytes`） | • 自由生成任意买方目录结构（如 ALE `tasks/<id>/`、初牛 Harbor `delivery_<id>.zip`、Work Siriser 五件套）或接飞书多维表格同步 |

---

## 3. `delivery-package.json` 标准回执格式

任意项目的 `scripts/delivery.ts` 在 `AI_DISTILL_DELIVERY_PARENT_DIR` 生成最终 ZIP 或单文件产物后，调用 `writeStandardDeliveryManifest()`（或按同结构直接写出 JSON）生成 `delivery-package.json`：

```json
{
  "schema_version": "ai_distill.delivery_package.v1",
  "workflow_id": "<workflow_uuid>",
  "source_digest": "<frozen_source_digest>",
  "question_version": "v1",
  "rubric_version": "v1",
  "filename": "delivery_TASK-001.zip",
  "artifact_relative_path": "delivery_TASK-001.zip",
  "sha256": "<64-hex-sha256>",
  "size_bytes": 1048576,
  "content_type": "application/zip",
  "download_label": "下载标准交付包 ZIP",
  "effective_tier": "L4",
  "metadata": {
    "task_id": "TASK-001"
  },
  "generated_at": "2026-11-27T12:00:00.000Z"
}
```

一旦写出该文件：
1. 前端单题详情页第 8 步自动出现 `download_label` 按钮，点击即走 `/api/workflows/:id/delivery-package` 校验 SHA-256 并下载；
2. 本地 CLI 可直接通过 `bun run ai-distill workflow delivery-package download --workflow <UUID> --out <新路径.zip>` 下载；
3. 批次调度清单支持 `{"type": "deliver", "input": {"project_id": "...", "step_from": "...", "mode": "archive"}}` 自动归档落盘。

---

## 4. 新项目 5 步入笼清单（接入第 N 个项目无需改公共路由或前端视图）

1. **建笼目录**：创建 `projects/<新项目名>/`，编写 `README.md` 与 `AGENTS.md` 说明业务规则（受保护目录 `materials/`、`skill/`、`skills/<name>/` 内严禁放 `README.md`）。
2. **放 Skill**：单垂类放 `skill/SKILL.md`；多垂类放 `skills/<垂类名>/SKILL.md`（无需强造根 `skill/`）。创建主项目时传 `--workspace-path projects/<新项目名> --skill-path projects/<新项目名>/skills`（或 `/skill`）。
3. **接定制步骤（如需 `5+1` / `3+1` / 反例门禁）**：在 `projects/<新项目名>/custom-steps/index.ts` 用 `defineProjectCustomSteps()` + `defineRunGroupCustomStep()` 声明步骤与 `ui_presets`，并在 [`server/custom-steps/index.ts`](../custom-steps/index.ts) 注册一行。
4. **接交付脚本**：在 `projects/<新项目名>/scripts/delivery.ts` 实现 `deliverFromWorkbench(input, outputParentDir)`，生成交付压缩包并写出 `delivery-package.json`（如需暂存轨迹传入，配套 `scripts/archive.ts`）。
5. **跑单测验证**：运行 `bun test ./server/project-cage/project-cage.test.ts` 与项目自身脚本单测，确认零越界、零软链、回执哈希闭环。

Office 校验器支持按发布文件名并存。自愿接入的项目在 `scripts/cage-tools.json` 的 `office_lint_v2` 声明固定 SHA-256 与 `skill_directories`。同步检查只涉及该项目的 `scripts/office_lint_v2.py` 和显式列出的 Skill 资产。旧版本仍使用同名 v1 文件。受管 v2 是不可变发布文件，后续不兼容修订应单独发布，确保历史冻结输入能重放。
