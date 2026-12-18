---
name: ale-legal-task-authoring
description: Author offline Harbor 1.0 + ALE 2.0 legal tasks from frozen materials with multi-modal PDF/OCR + SQLite/GLPK coupling and zero-trap grading.
metadata:
  version: "2026.12.07.1"
---

# ALE 法律与商事金融任务构建

构建离线可复现、可追溯、零暗桩的 Harbor 1.0 + ALE 2.0 任务包。

<priority_and_boundaries>
- **优先级**：`用户当前要求 > 任务提示词与前置锁定输入 > 买方标准 > 本 Skill > 默认判断`。
- **固定边界**：
  - 只读本题 `locked_environment_inputs`、当前 Skill 与获授权规范；禁读他题题面、`solve.sh`、答案或轨迹。
  - 逐字节保持 `locked_environment_inputs` 路径与 SHA-256，禁删改、重命名或私换模式。
  - 作答容器（`USER user`、`--network=none`、`/workspace`）只读 `/workspace/data`、只写 `/workspace/submission`；禁暴露 `tests/`、`solution/`、参考输出或 `canary`。
- **动态条件（按本题解析，禁套固定模板）**：
  - **输入载体**：由 `locked_environment_inputs` 决定（合册混合 PDF `*.pdf`、分册 `.docx` 或 `raw_passthrough`）。
  - **法源与分层**：按行为/裁判/基准日核定；区分生效认定、主张、附条件、`NULL` 未知与明示模拟参数。
  - **软件与产物**：仅声明承担不可替代职责的工具（版式/扫描卷宗用 `Poppler` + `Tesseract OCR`，核查库用 `SQLite`，规划用 `GLPK`，动态重算用 `.xlsx`）。
</priority_and_boundaries>

<execution_workflow>
1. **全卷解析与载体证明力验真**（[00-卷宗筛查](references/00-卷宗筛查与深水法务线索.md)）：合册/混合 `.pdf` 全页跑 `pdfinfo`、`pdftotext -layout`、`pdfimages -list` 切分文书与续表；无文本或嵌扫描图像的页面跑 `pdftoppm` + `tesseract -l chi_sim`，**须经行列守恒及跨卷印证纠偏后写入真值，禁直采原始 OCR 错字**；对 `embedded_images = 0` 的脱敏转写重排页，严禁据空白栏、仅列单人姓名或重排页差断言“原档漏签/缺印/缺页”，同页混排重复片段时须局部剥离并保留同页独立报表/证明。其他格式遍历全部正文与表，禁按文件名跳读。
2. **高咬合立意与时际法核定**（[01-立意与梯度](references/01-法律实务立意与高耦合难度设计.md)）：跨阶段核查及扫描页/续表核定值须**直接决定**下游金额、顺位或规划可行域与目标；严格核对基准日对应的新旧《公司法》（2024-07-01 施行第 75/84/86/232/233 条与历史责任回溯）、《外商投资法》五年过渡期届满（2024-12-31）章程补正及执行和解恢复期间（法定二年）。**禁喂饭**：禁点名文件/页码、预排重复或未生效件、或写成封闭抄表题；仅抄汇总表或漏检扫描页须致偏差。
3. **公开题面与假设明示**（`instruction.md` ≥ 500 字符）：写清目标、路径、字段量纲（求解器金额优先整数分 `*_fen` 或明示截断）、非唯一商业/计费假设、`NULL`/待核保留状态语义、截止日及判据（新增未遮蔽 18 位国标证号须满足 GB 32100/11643 校验位）。`agentMustDo` 3–9 项禁入题面。
4. **参考解与评分**（[03-评分与反例](references/03-可执行评分与单因子反例测试.md)）：`solve.sh` 断网读 `/workspace/data` 调用全部声明软件生成产物（含 `.xlsx` 交付物时须确保活公式零死格、改参零撕裂且 `docProps` 清痕），禁硬编码或复制输出；`grade.py` 严守 `<grading_contract>`，禁写语义启发式代码。
5. **基镜验证**（[02-环境与软件](references/02-环境隔离与法律办公原生产物验真.md)）：在 `0b223c50…`（`linux/amd64`、`USER user`、断网）实测空提交 `= 0`、`solve.sh` `3/3 = 1`、`B03 = 1`、负控失败、声明软件移除 `= 0` / 恢复 `= 1`。未跑标 `not_run`/`unknown`，兼容镜标 `development_only`。
6. **封装输出**（[04-契约与封包](references/04-正式订单契约与证据封包规范.md)、[契约模版](assets/法律任务包与契约模版.md)）：同版对齐写入 `output/result.json`。
</execution_workflow>

<grading_contract>
1. **禁考全文比对**：禁对提取正文做哈希、逐字相等或段落/表格顺序断言；解析质量只由结构化账表、冲突簇召回与下游计算检验。
2. **单列来源与消极事实免绑死**：定位用单列 `sources`，禁拆双列只计其一；正额事实检验含至少一组核心来源且允许附引关联/冲突页；金额为 `0`、未发生或 `NULL` 的消极事实**禁硬编码必选背景文书组合**。
3. **高召回 + 宽精确冲突核查**：命中某真值簇任一核心锚点即计捕获；设高簇召回门槛（如 `0.85–0.90`）配防乱标的宽松精确底线（如 `0.25–0.50`，禁设苛刻精确率误杀关联发现）。
4. **求解器精度同源与等价兼容**：业务表与 `GLPK` 共享输入精度（禁拿 `1e-4` 卡 `1e-2` 舍入值）；重放 `.lp` 对账 `.glp/.sol` 兼容变量名/列序、`min`/`max` 符号及比例/常数偏置，接受全部并列最优可行解。
</grading_contract>

<acceptance_gates>
由外层实跑与 `reports/recompute_metrics.py` 裁决，**禁抄指标入题面或靠休眠、拆命令、灌水造假**：
- `formal_5` 5 次独立运行：成功 `1–3` 次，超时 `≤ 2` 次；
- 均工具 `≥ 10`，均专业软件调用 `≥ 5`（每款 `≥ 1/5` 调用，至少 1 次成功覆盖全部声明软件）；
- 均可观测去重轨迹 Token（`cl100k_base`）`≥ 128,000`；
- 空提交 `= 0`，参考解 `3/3 = 1`，移除 `= 0` / 恢复 `= 1`，`B03 = 1`，5-gram `< 0.60`，零作弊泄漏。
</acceptance_gates>
