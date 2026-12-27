<!-- 文件职责：约束 LegalWorld - Litigation Bench（V1.0）项目笼内的开发、出题、脚本校验与受保护哈希子树边界。 -->
# LegalWorld 项目规则（AGENTS.md）

本文件继承仓库根 [`../../AGENTS.md`](../../AGENTS.md) 全部工程红线，针对本项目补充以下不可违背规则：

1. **受保护哈希子树禁令**：
   - `materials/` 与 `skill/` 参与工作台完整文件集 SHA-256 指纹扫描，**严禁在其中新建 `README.md`、草稿、日志、测试临时文件或软链接**；项目说明统一写在根目录 `README.md`、`AGENTS.md` 与 `scripts/README.md`。
   - `scripts/` 内允许放置普通脚本、测试与 `scripts/README.md`，但**严禁任何符号链接**。
2. **代码与智能职责边界（严禁伪智能检查代码）**：
   - `scripts/contracts.ts`、`scripts/verify-package.ts`、`scripts/check-author-draft.ts` 仅允许校验确定性外壳与物理事实：JSON 语法解析、Schema 字段与类型、官方精确枚举（4 领域 / 3 模式 / 5 类材料 / 4 类事件 / 8 工具 / 3 工具层 / 7 维权重 / 7 指标）、路径防越界与零软链、时间权限元数据必填项、`instructions` 至少 2 个不同时点、7 维权重求和 `=== 100`、`rubric.max_score` 整数求和 `=== 100`、顶层与内层 rubric ID/分值对齐、Critical Failure `scoring_policy` 显式声明、文件大小、SHA-256 与 ZIP `testzip()` 完整性。
   - **严禁用正则、关键词黑名单、词频、n-gram、字数/Token 阈值去审查题面是否自然、是否长时点、有无剧透或法律专业质量**；所有语义与专业判断均交由出题三层机制中的智能体核查与后续真实运行评测裁决。
3. **双契约与可见性隔离**：
   - 步骤 4 `output/result.json` 须满足工作台默认 `defaultAuthoringPlan` 契约（`answer_requirements: {"input_mode":"text","output_mode":"text","tools":[]}`），并在 `answer_approach` 末尾完整嵌附 `<<<LEGALWORLD_PACKAGE_JSON ... LEGALWORLD_PACKAGE_JSON>>>` 供 `scripts/delivery.ts` 无损还原导出官方 `case_LXX/` 7 组件任务包。
   - Agent 可见区（`instructions/day_XX.md`、`workspace/`、`tools/tool_spec.yaml` 公开接口）严禁混入 `blueprint.yaml`、`events/timeline.yaml`、`checkpoints/`、`reference/`、`rubrics/`、`evaluation/`、工具隐藏规则或 `solution_anchors` 私有记事本内容。
4. **私有解题锚点（`solution_anchors`）**：
   - 本主项目缺省启用 `solution_anchors: true`（在 `shared/step-prompts.ts` 注册）；仅对本地 Worker 作者生效。作者按 `brief -> cards -> freeze -> links -> revise` 维护本次尝试私记，严禁写入任何交付字段或 `case_LXX/` 任务包。
5. **状态与验收边界严格分离**：
   - 本地 `scripts/delivery.ts` 生成 `<case_id>.zip` 与 `delivery-package.json` 仅证明 7 组件目录结构、Schema、权重算术与 ZIP 物理完整性通过；
   - **不得冒称已完成外部 `Tool Runtime`（Mock Email / Court Portal Simulator / Secure Evidence Viewer）、虚拟时钟调度器、模型 `Persistent Memory` vs `Full History Baseline` 实跑或项目方试点校准验收**。
6. **授权与工作台边界**：
   - 未获明确授权，不启停服务、不跑数据库迁移、不直连 PG/SQLite、不调用计费模型；项目创建、查询与派发一律经本机 HTTP API / CLI `bun run ai-distill` 执行。
