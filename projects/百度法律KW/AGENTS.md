<!-- 文件职责：约束百度法律KW项目笼内开发、出题迭代与工具同步的专用规则。 -->
# 百度法律KW 项目规则（AGENTS.md）

本文件继承仓库根 [`../../AGENTS.md`](../../AGENTS.md) 全部工程红线，针对本项目补充以下不可违背规则：

1. **受保护哈希子树禁令**：
   - `materials/` 与 `skill/` 参与工作台材料与技能 SHA-256 指纹扫描，**严禁在其中放置任何 `README.md`、草稿、日志、测试临时文件或软链接**；项目说明统一写在根目录 `README.md`、`官方要求说明书.md`、`达标与验收标准.md` 与 `scripts/README.md`。
   - `scripts/` 内允许放置普通脚本、测试、`cage-tools.json` 与 `scripts/README.md`，但**严禁任何软链接**。
2. **代码只检验确定性外壳，严禁内容语义正则**：
   - `contracts.ts` / `verify-package.ts` 仅允许检查 JSON 结构、22×20+1 官方精确枚举、一句话概括 `<=20` 字符、Prompt 非空白字符数 `>=300`、环境实体文件数 `>=10`、`reference_files` 非 `.zip` 且 `<=20MB` 且与输入 SHA-256 零重合、`office_lint.py` 状态与零公式报错、`answer_points` `10..20` 条且至少 1 条 `答复的核心依据`、整数权重 `1..20` 求和严格 `=== 100`、ZIP `testzip()` 完整性。
   - **严禁用正则、关键词黑名单或词频统计去判别题面是否为自然段、是否包含 AI 腔或法律结论对错**——这些能力统一由 `skill/` 中的可机制化引导流程与人工/智能体自审负责。
3. **单一真源与第 8 步双契约透传**：
   - 所有出题材料经工作台 `library_v1` 冻结快照（一包一题机制，禁止删题跨用）。
   - 步骤 4 `output/result.json` 必须满足默认工作台契约（`answer_requirements: {"input_mode":"text","output_mode":"text","tools":[]}`），并在 `answer_approach` 末尾完整嵌附 `<<<BAIDU_LEGAL_KW_PACKAGE_JSON ... BAIDU_LEGAL_KW_PACKAGE_JSON>>>` 供第 8 步 `scripts/delivery.ts` 无损还原导出。
4. **共享工具同步闭环**：
   - 本项目 `scripts/office_lint.py` 与 `skill/assets/office_lint.py` 通过 [`scripts/cage-tools.json`](scripts/cage-tools.json) 从仓库母版统一同步；禁止手动私改副本导致校验漂移，修改母版后须运行 `bun scripts/runtime/sync-cage-tools.ts --project 百度法律KW --json`。
5. **平台安全底线**：
   - 严禁未经 PMO 白倩（如流 `bzuozuo`）确认就在 `wenxinexpert.baidu.com` 点击“去标注”或向线上题目执行填报/提交；`scripts/upload-baidu.ts` 默认为 `--mode dry-run`，`--mode verify-page` 为严格只读探查。
6. **互不越界**：
   - `执行观察/` 目录由外部调度监督台账单独维护，开发/出题流程不得篡改其中记录。
