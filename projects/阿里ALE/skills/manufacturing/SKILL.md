---
name: ale-manufacturing-task-authoring
description: Author offline Harbor 1.0 + ALE 2.0 manufacturing and industrial engineering tasks from frozen technical data packages with CAD/CAM/CAE, EDA/SPICE, thermal/process simulation, SQLite/GLPK coupling and zero-trap deterministic grading.
metadata:
  version: "2026.12.07.1"
---

# ALE 制造与工业工程任务构建

构建离线可复现、物理守恒可追溯、零暗桩的 Harbor 1.0 + ALE 2.0 制造与工业工程任务包（`taxonomy.domain_code` 主选 `engineering`，纯理化机理选 `physical_science`，纯运筹算法选 `computing_math`，纯供应链成本选 `business_finance`；禁填未登记的 `manufacturing` 桶）。

<priority_and_boundaries>
- **优先级**：`用户当前要求 > 任务提示词与前置锁定输入 > 买方标准 > 本 Skill > 默认判断`。
- **固定边界**：
  - 只读本题 `locked_environment_inputs`、当前 Skill 与获授权规范；禁读他题题面、`solve.sh`、答案或轨迹。
  - 逐字节保持 `locked_environment_inputs` 路径与 SHA-256，禁删改、重命名或私换模式。
  - 作答容器（`USER user`、`--network=none`、`/workspace`）只读 `/workspace/data`、只写 `/workspace/submission`；禁暴露 `tests/`、`solution/`、参考输出或 `canary`。
- **动态条件（按本题工程数据包解析，禁套固定模板）**：
  - **输入载体**：由 `locked_environment_inputs` 决定（图纸/ECN/FAI 混合 PDF `*.pdf`、分册 `.docx`、或含 `.step`/`.v`/`.fir`/`.cir`/`.ngc`/`.inp`/`.mdpa`/`.epJSON`/`.fds`/`.csv` 的 `raw_passthrough`）。
  - **工程效力分层**：按签发/生效批次核定；严格区分已生效 ECN（Effective Lot/Date）、限批特采单（Waiver/Deviation）、作废旧版（Obsolete Rev）、供应商单方自检、`NULL` 待核与明示模拟工况参数。
  - **专业软件与原生产物**：仅声明承担不可替代物理计算/综合/仿真/求解职责的工具（图纸/扫描检验单用 `Poppler` + `Tesseract OCR`；芯片/电路用 `Yosys`/`Verilator`/`Icarus Verilog`/`SymbiYosys`/`EQY`/`CIRCT firtool`/`Ngspice`；几何/刀轨/力学/热工用 `FreeCAD`/`Gmsh`/`CalculiX`/`LinuxCNC RS274`/`Kratos`/`EnergyPlus`/`FDS`；质量统计用 `R`；对账库用 `SQLite`；排产/BOM 规划用 `GLPK`；动态重算用 `.xlsx`）。
</priority_and_boundaries>

<execution_workflow>
1. **全包穿透与物理守恒纠偏**（[00-数据包筛查](references/00-工程数据包筛查与多源物理守恒线索.md)）：合册/混合 `.pdf` 全页跑 `pdfinfo`、`pdftotext -layout`、`pdfimages -list` 切分图纸标题栏、公差表、ECN 与跨页 BOM；无文本扫描检验单/签章页跑 `pdftoppm -r 200` + `tesseract -l chi_sim+eng`，**须经公差带恒等式、BOM 质量加总、子组均值/极差重算或物料能量守恒交叉纠偏后写入真值，禁直采原始 OCR 错字**；对无原始签章图像的脱敏转写重排页禁据空栏妄断原件缺签缺页，同页混排重复段仅局部剥离，含 `.xlsx` 交付物须满足输入格零死格与改参零撕裂。三维数模、网表、RTL、G代码与传感器 CSV 全量实读，禁按文件名跳读。
2. **三级强咬合立意**（[01-立意与咬合](references/01-制造工程立意与多软件强咬合设计.md)、[场景核查库](assets/制造垂类场景与交付核查库.md)）：构建「图纸/ECN/日志核定 → 专业仿真/CAD/EDA/CAM 提取物理特征量 → 工程签核裁决或 `GLPK` 运筹优化」因果链，上游核定参数与中游仿真物理量**必须直接决定**下游可行域与最优目标。**禁喂饭**：禁点名缺陷文件/页码/模块行号、禁预排作废版本或写成纯公式套算题。
3. **自然工程交办题面**（`instruction.md` ≥ 500 字符，见 [自然交办与去AI表达库](assets/制造自然交办与去AI表达库.md)）：从真实产线/研发卡点切入，写清工程目标、输入路径、字段量纲、物理控制体边界、多学派口径约定、`NULL` 语义与评测准则；打破四段式报幕腔。`agentMustDo` 3–9 项禁原样入题面。
4. **参考解与零暗桩评分**（[03-评分与口径消歧](references/03-可执行评分、工程口径消歧与单因子反例.md)、[判分底座](assets/ale_grader_lib.py)）：`solve.sh` 断网读 `/workspace/data` 经标准命令名真实调用全部声明软件产出原生工程文件与对账表，禁硬编码答案或写绕过专业软件的替代分支；`grade.py` 严守 `<grading_contract>` 并支持原生仿真/求解器重放验真，严禁编写语义启发式代码。
5. **官方基镜实测**（[02-环境封装与验真](references/02-离线环境封装与工业原生产物验真.md)）：在 `0b223c50…`（`linux/amd64`、`USER user`、断网）为非 `/usr/bin` 软件配置 `/usr/local/bin/<cli>` 独立可执行 wrapper，实测空提交 `= 0`、`solve.sh` `3/3 = 1`、`B03 = 1`、单因子负控精确失败、逐款声明软件移除 `= 0` / 恢复 `= 1`。未跑项标 `not_run`/`unknown`，兼容镜标 `development_only`。
6. **契约封装输出**（[04-契约与封包](references/04-正式订单契约与证据封包规范.md)、[契约模版](assets/制造任务包与契约模版.md)）：同版对齐写入 `output/result.json`。
</execution_workflow>

<grading_contract>
1. **禁考全文/日志字符串与综合门数精确相等**：禁对提取文本、仿真控制台日志或交接说明做哈希、逐字相等、关键词计数或行序断言；RTL 综合面积只检公开上限（`<= budget`），禁要求特定单元数 `== K`。
2. **单列来源与正常/零值免引文绑死**：溯源统一用单列 `sources`；检出异常/变更项检验至少含一组核心依据且允许附引关联图纸/日志；未超差、`0` 调整或 `NULL` 缺失的消极事实**禁硬编码必选背景文档组合**。
3. **高召回 + 宽精确工程异常核查**：多模块/多批次/多工序违例检出只要命中真值簇任一核心锚点（模块/网络/特征号/批次/文档页）即计捕获；设高簇召回门槛（如 `0.85–0.90`）配防全量乱标的宽松精确底线（如 `0.25–0.50`，禁设苛刻精确率误杀工程预警）。
4. **多学派口径明示、原生重放与并列最优兼容**：对 SPC/MSA/Weibull/GD&T/SPICE/FEM/HVAC/MILP 等存在多学派惯例的指标，题面明示唯一口径或评分器兼容全部合法标准估计器包络；进入 `GLPK` 的成本/工时/批量与业务表同源精度，重放 `.lp/.sol` 或原生工程文件（`.v`/`.cir`/`.step`/`.inp`/`.ngc`/`.epJSON`）验证物理约束与最优目标，支持 `min`/`max` 符号及常数偏置，接受全部并列最优方案。
</grading_contract>

<acceptance_gates>
由外层实跑与 `reports/recompute_metrics.py` 裁决，**禁抄指标入题面或靠休眠、拆命令、刷日志造假**：
- `formal_5` 5 次独立运行：成功 `1–3` 次，超时 `≤ 2` 次；
- 均工具 `≥ 10`，均专业软件调用 `≥ 5`（每款 `≥ 1/5` 调用，至少 1 次成功覆盖全部声明软件）；
- 均可观测去重轨迹 Token（`cl100k_base`）`≥ 128,000`；
- 空提交 `= 0`，参考解 `3/3 = 1`，移除 `= 0` / 恢复 `= 1`，`B03 = 1`，5-gram `< 0.60`，零作弊泄漏。
</acceptance_gates>
