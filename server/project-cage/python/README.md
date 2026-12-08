<!-- 文件职责：说明跨项目共用的零业务规则 Python 纯解析与公式重算母版目录边界。 -->
# 跨项目零业务规则 Python 纯工具母版（`server/project-cage/python`）

面向后端与各业务项目笼维护者。本目录存放**全仓库唯一维护源**的纯 Python 标准库解析与公式求值母版，供 `../cage-tools-sync.ts` 向各项目笼自动拼装和分发。

## 文件清单与严格纯净性红线

| 文件 | 职责与公开原语 | 严禁混入内容 |
| --- | --- | --- |
| [`office_lint.py`](office_lint.py) | 独立命令行工具（`python3 office_lint.py <.xlsx\|.docx\|.md\|dir> [--write-cache] [--scrub-docprops] [--audit-inputs] [--perturb Sheet!Cell=Val] [--verify-cn-codes] [--json]`）：重算并无损回写 `.xlsx` 公式 `<v>` 缓存、回显并清痕 OOXML `docProps`（对齐 `LibreOffice/24.8` 并擦除 `python-docx` `2013-12-23` 模板时间戳与零字数属性）、扫描输入格零扇出死格/恒值假公式与改参扰动差集、数学验算国标 GB 32100/11643 18 位证号校验位；自动同步至声明了 `shared_office_lint` 的项目笼 | 严禁包含任何具体项目名、买方评分字段（如 `is_key_gate`、`reward.txt`、`canary`）或业务真值词汇 |
| [`ooxml_verifier_core.py`](ooxml_verifier_core.py) | 判分底座公共核心：提供 `ExcelEvaluator`（双引擎重算、统计分布函数、跨表区间扫描、微扰动 `probe()`、按显式表头/行主键检索）、`DocxExtractor`、`MarkdownExtractor`、`match_case_id`、`approx_equal`、`sha256_file` | 严禁包含具体买方的只读目录硬编码（如 `model_visible_data_room`）、`SubCheck` 差异字段或报告写出类（各买方专属 Reporter 写在各自项目笼的 `scripts/*_tail.py` 中） |

## 同步与冻结规则

- 修改本目录任一文件后：
  - 下次通过工作台/CLI 派发出题时，`ensureCageToolsSyncedForAuthoring()` 会在计算 Skill 快照指纹前自动拼装并原子同步至未冻结项目；
  - 本地直接跑单测或手动构建时，执行 `bun scripts/runtime/sync-cage-tools.ts`（只读对账加 `--check`）。
- 已结项封版的项目可在其 `projects/<项目>/scripts/cage-tools.json` 中设置 `"pinned": true`，即可永久锁死该项目笼内已生成的 `.py` 字节，不受本目录后续升级影响。

## 显式字段提取边界

`find_metric_by_column_role` 保留入口名，调用方须提供完整 `target_col_aliases` 与表头行（默认第 1 行），只做精确字段映射，未指定、歧义或不存在均返回 `None`。不再内置业务关键词、候选列打分或首列回退。`extract_enum_choice` 只读取键值表/显式列中的完整枚举，散文、否定和勾选上下文交由智能体理解。调用方应按题面契约选择明确字段，不能把未能提取解释为专业结论错误。

### 并存的 Office 缓存校验器

`office_lint.py` 是现有冻结工作流绑定的 v1。`office_lint_v2.py` 单独发布，按指定格式重算 `TEXT` 的数值、百分比、日期和月份。支持的格式以 [物理缓存测试](test_office_lint_v2.py) 和命令的实际结果为准。`--json` 只读核验遇到不支持的格式时，保留原文件并在 `unverified_formula_cells` 中列出已有缓存及来源，退出 2。依赖错误直接向下游公式传播。`--write-cache` 遇到同类情况不回写当前工作簿。多文件命令逐工作簿处理。
