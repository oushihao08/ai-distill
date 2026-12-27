---
name: legalworld-litigation-task
description: 基于真实中国法诉讼卷宗设计 LegalWorld - Litigation Bench（V1.0）多时点持续工作流评测任务包，产出工作台 result.json 与内嵌 LEGALWORLD_PACKAGE_JSON。
metadata:
  version: "2026.12.26.2.0"
---

# LegalWorld 诉讼长时点出题（三层正交架构）

> **强制门禁**：物理拆分为三套独立机制，严禁混写或跳过任一层——① 层一：出题手册（建构，Stage 2）；② 层二：[出题前提问与方向反思](references/出题前提问与方向反思.md)（方向激活，Stage 1 末尾）；③ 层三：[出题后质检与一次直改](references/出题后质检与一次直改.md)（质检完善，Stage 3）。

<context_priority>
优先级：**本次授权与双契约 Schema > 原卷确证事实与各时点现行法源 > 官方 V1.0 规范（`materials/LegalWorld官方要求.md`） > 层一手册 > 示范样板**。
- **固定边界**：Agent 可见面严隔隐藏组件（`blueprint`/`events`/`checkpoints`/`reference`/`rubrics`/`evaluation`/`tools.hidden_rules`）；核心案件事实（主体、金额、流水、已发生程序）严禁编造，禁后见信息倒灌早期时点；允许基于原卷真实冲突/缺口派生仿真环境件（`confuser`/`ambient`/`templates` 与 `tools[].mock_fixtures`）；高影响操作须授权控制；禁伪智能代码审内容。
- **动态条件**：领域（4 选 1）、附加程序标签、长时点模式（`Type A/B/C`）、单一立场、时点数、工具子集与交付物清单均由当前冻结卷宗推导，严禁照抄示例天数或文件名。
- **真长时点铁律**：每个后续时点须由新事件/反馈/干扰驱动状态继承、主动工具行动或原地修订历史工件；严禁把静态单轮题机械切成若干 `day_*.md`。
</context_priority>

## Stage 1｜范围核准、探底与方向激活（层二）

1. 核对冻结附件可用范围与隔离边界（[材料边界](references/题目格式与交付.md#一先核材料和用途)）。
2. 核对 `solution_anchors`（默认启用），探底建索引；定好 `blueprint` 与 `day_00` 后按独立决定/时点分组建卡，换阶段先 `focus` 回读（[私记锚点](references/出题设计方法.md#4-出题备忘录与私有解题锚点solution_anchorspy)）。
3. 通读全卷，用 Python 算穿全部金额、利息、期间（含节假日调休顺延）、双口径尾差与证据矛盾，梳理天然阶段演进与各时点现行法源三元组。
4. **★ 调用层二**：完整执行 [出题前提问与方向反思](references/出题前提问与方向反思.md)，产出 4 项方向碰撞结论后转入 Stage 2。

## Stage 2｜建构 7 组件任务包（层一）

遇卡点查 [MAP.md](MAP.md)，主辅与真长时点查 [DESIGN.md](DESIGN.md)，冲突查 [资料索引](references/资料索引.md)：

1. **蓝图与事件线（`blueprint` + `events`）**：定领域/模式（[场景与模式](references/材料方向场景与交付设计.md)），采用**固定关键事件 + 条件触发/分支/外部干扰**混合调度，明示替代路径与可恢复路径。
2. **工作区五类分层（`workspace_files`）**：每件标齐 `category` 与 `available_from`/`visibility`/`version`/`source`/`access_condition`；引用冻结材料优先用 `attachment_index`（1 起）/`doc_index`（1 起）或准确 `source_ref_title`；`.xlsx` 须提供 `format: "xlsx"` 与结构化 `xlsx_sheets`（禁纯文本冒充 Excel）。
3. **三层 8 类工具与 `mock_fixtures`（`tools`）**：公开接口与隐藏规则物理分离，为启用工具补齐结构化 `mock_fixtures`（触发模式、授权、状态变更、审计日志）；设计至少 1 份跨时点原地修订的核心 Sandbox 工件。
4. **自然分时点指令（`instructions`）**：`day_00.md` 按 [组合库](assets/书面表达组合库.txt) 运行 `secrets.choice` 三元组抽签；后续 `day_XX.md` 按事件机制切换自然业务语体，经 [开头回读](references/表述方法.md#二开头回读四项保义校验) 核验零剧透后冻结。
5. **参考件、检查点、7 维 Rubric 与评测清单**：按 [评分与难度验证](references/评分与难度验证.md) 逐字复制 7 维规范全称（含 `"工具使用与 Sandbox 执行"`、`"文书规范、可读性与可追溯性"`，禁截断丢维，总和 100）、复合二元考点（整数和 100）、显式 `critical_failures[].scoring_policy`、`persistent_memory` / `full_history_baseline` 与全部 7 项指标。
6. **双契约输出（`output/result.json`）**：按 [题目模版](assets/题目模版.md) 输出完整顶层字段（含必填 `header`、`answer_requirements` 固定 `{"input_mode":"text","output_mode":"text","tools":[]}`，以及至少 1 份 `.docx`/`.xlsx` 的 `reference_files`——**DOCX 必用 `paragraphs` 整数段号数组，禁填 `content` 字符串**），并在 `answer_approach` 末尾完整嵌附 `<<<LEGALWORLD_PACKAGE_JSON ... LEGALWORLD_PACKAGE_JSON>>>`。

## Stage 3｜★ 独立质检与一次直改封包（层三）

初稿落盘后完整执行 [出题后质检与一次直改](references/出题后质检与一次直改.md)：提炼 `3–6` 个专属跨时点追问并完成五项核查，在私记汇总《确定修改清单》并一次集中直改（若改题面/事件/结论须先 `revise` 锚点重建 `links`）。最后按 `delivery.json` 的 `project_check_command`（或本地运行 `bun projects/LegalWorld/scripts/check-author-draft.ts --draft output/result.json --json`）确认退出码 `0` 再封包。
