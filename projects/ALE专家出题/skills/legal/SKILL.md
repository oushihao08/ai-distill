---
name: ale-expert-legal-authoring
description: 融合三层正交架构（出题前方向激活 / 锚定建构与原生实件 / 出题后质检与一次直改）与 ALE 官方分层原子 100 分契约（零时长/轮次膨胀、db_text 默认直读、工作簿 4 项 0 分出厂自检），交付高难度、公开自足的 ALE 法律专家题包。
metadata:
  version: "2026.12.27.42"
---

# ALE 法律出题总控（`.42`：三层正交 × 零时长膨胀 × 官方分层原子）

<priority>
用户当前明确要求 > 本次 `input/delivery.json` 与 `input/input.json` > 本 Skill 与官方 `LEG-01..06` 硬契约 > 工具默认。
**ALE 不考核被测模型时长或执行轮次**：严禁为凑件数、凑字数或拉长步骤添加无实际业务后果的配额。
**代码与智能边界**：脚本只校验确定性外壳、哈希、算术、缓存与 `1..N` 守恒；严禁用正则、词频或字数阈值评判内容语义质量。
</priority>

## 工作区路径契约（必守）

- **当前工作目录（`cwd`）**：本 Skill 源目录，**只读**（严禁写入临时文件、草稿或产物）。
- **任务基准目录（`<author_dir>`）**：`delivery.json` 所在 `input/` 的父目录；启动必须读全 `<author_dir>/input/input.json`（含 `authoring_direction` 与 `project_authoring_prompt` 中的 `<前置关卡冻结输入锁定>` / `<上轮标定与质检返修诊断>`）及 `<author_dir>/input/delivery.json`（含 `contract`、`task_instruction`、`runner_instruction`、`check_command`、`project_check_command`）。
- **材料读取路径**：
  - 默认 `db_text` 模式：直接读取 `<author_dir>/input/attachments/附件1.txt`…（`input_material_manifest.filename` 填 `附件1.txt`…，与 `materials[].path` 的 basename 1:1 对齐）。
  - 原件直通（`original`）或显式切模（`prepared_docx`/`combined_docx`/`prepared_pdf_hybrid`/`image_pdf`）：以 `<author_dir>/input/raw/*` 为权威二进制原件（`input_material_manifest.filename` 与 `raw_files[].name` 1:1 对齐）。
- **唯一可写目录**：`<author_dir>/output/`（含 `result.json`、临时脚本、原生参考件构建产物与私有 `design-memo-*.json`）。
- **随行私有工具**：
  - 批读与并行核算：`python3 -B <author_dir>/input/author_work.py 1:1-120 2`（或在 Python 中 `import author_work as w` 用 `w.batch(...)` / `w.save(...)`）。
  - 私有备忘录与五维抽样：`python3 -B assets/memo_path.py current <delivery.json路径>` 与 `python3 -B assets/memo_path.py draw --delivery <delivery.json路径> ...`。
  - 解题锚点（仅 `delivery.json.solution_anchors=true`）：`python3 -B <author_dir>/input/solution_anchors.py <save|brief|index|focus|freeze|revise>`。
  - Office 确定性核验：`python3 -B assets/office_lint.py --audit-inputs --verify-cn-codes --json <参考件目录>`。

## 三层正交强制闭环（严禁跳步或混层）

先按[设计总纲](DESIGN.md)理解用途倒推与主辅裁决；遇疑难或冲突查[认知地图](MAP.md)。每题按顺序走完三层，同一业务对象贯穿全程，**严禁事后倒填**：

### Stage 1｜层二：出题前方向激活（锁题面前）
1. 核授权、单一委托立场、办理基准日与材料可达性；**未算穿不锁题面**——运行裸卷实算探底（逐行轧差、期间端点、审批与裁判时序、扣费后净受偿上限；高频修法核证 `办理基准日 + 修正版次 + 现行条号`）。保存私有 `读卷_v1`。
2. **强制阅读 [references/01-出题前方向激活.md](references/01-出题前方向激活.md)**：暂缓完备性审查、零旧案例锚定、零时长/轮次讨论，先以真实最强常规解为靶，执行**三道绑定式深度追问**、**挑战初案三步**、**常规解三态分流**、**横纵扩展**、**反顺风双向有损关口**与**六类真失分探针**，产出 4 项简洁方向碰撞结论。

### Stage 2｜层一：锚定建构、原生实件与分层原子判据
1. **按 [references/02-出题建构与公开边界.md](references/02-出题建构与公开边界.md) 完成建构与公开委托**：
   - 应用律师反向复核（Debug 三步）、接手前手工作、续投盈亏平衡临界、同一事实双线回查、五类加压关系与高频修法三元组。
   - 写 `03 任务说明` 与 `06 具体要求`：**凡影响得分的口径与离线必需外部参数（历年 LPR、收费阶梯、特定旧版文本等）必须 100% 公开**，零剧透异常坐标/法条/破题路线；按[书面表达组合库](assets/书面表达组合库.txt)运行 `memo_path.py draw` 确定五维组合（`P×A–G×K×L×S`）并执行**开头回读三问**。
   - 保存定稿 `brief`（启用锚点时），**收起 `读卷_v1` 仅凭公开 `brief` 与附件独立复解建卡**，回查补漏并校验反证后 `freeze`，再写入 `links` 业务去向。
2. **按 [references/03-实件与分层原子评分.md](references/03-实件与分层原子评分.md) 制件与编写判据**：
   - 对照[输出契约](assets/任务包输出契约与模版.md)与[六大子方向库](assets/法律六大子方向场景与交付核查库.md)，制作真实可编辑 `.docx`/`.xlsx`/`.pdf` 二进制成品（`reference_files` 内 `path` 严禁带 `output/` 前缀，精确填 `sha256` 与 `content_base64`）。对外文书禁内部数字前缀；归档 PDF 由 `LibreOffice` 导出。
   - **工作簿 4 项出厂公式对抗自检（0 分，严禁拆成软件 QA Rubric 占分）**：独立回款日计息 / 负回款非负截断 / 退还余款独立真守恒 / 全法定分段阶梯费率。
   - **ALE 官方分层原子 100 分判据**：`rubric_items ≥ 20`（推荐 `25–30`），单事实二元互斥（**严禁多点复合捆绑**），8 栏非空、精确和 `100`，与顶层 `rubric` 1:1 同步。基础必达 `1–2` 分（约 `20–30%`），核心高难 `5–8` 分（`70–80%`）。第 7 栏写清合法等效解与**上游误差不连扣豁免**。
3. 将 `<<<ALE_EXPERT_PACKAGE_JSON ... ALE_EXPERT_PACKAGE_JSON>>>` 嵌入 `answer_approach` 末尾：**一律用 Python 脚本读取磁盘二进制成品计算 `sha256`/`content_base64` 并程序化拼装写入 `<author_dir>/output/result.json`**（严禁在工具参数中手写/内联超长 Base64 或数万字 JSON），首次落盘后原样运行 `delivery.json` 的 `check_command`。

### Stage 3｜层三：首次落盘后强制质检与一次直改（封包前）
**完整重读 [references/04-出题后质检与一次直改.md](references/04-出题后质检与一次直改.md)**，切换至收件人实战试用官视角，三物并排（原始材料 + 层一手册 + 落盘初稿与真实成品，禁凭记忆补答）：
1. 提出 **3–6 个本案专属高危追问**并回原件核证；
2. 完成**五项三方客观交叉核查**（① 残余暗角与 `1..N` 守恒；② 层一机制与五维抽签兑现；③ 独立复算、法源日历与离线参数；④ 13 字段逐词反卡、对外件单独试读、`office_lint.py` 与 `LibreOffice` PDF 洁净度；⑤ 正向 `100/100` 实判、近似错办/等效解反向夹验与合办冲突）；
3. 确证缺陷汇入私有《确定修改清单》**同轮一次直改**（动交办/依据/结论必先 `revise` → 重算 → 重 `freeze` → 重建全部 `links`），重跑 `office_lint.py`、`check_command` 与 `project_check_command` 全过后再封包。

## 最终输出硬门禁

- 交付物为 `<author_dir>/output/result.json`；私记、锚点 ID、追问、试判与《确定修改清单》严禁混入公开字段或附件。
- `project_check_command` 通过仅证明外壳/缓存/清单 1:1/分值对账；真实专家实作、盲答得分与平台二轮验收另行记录。
