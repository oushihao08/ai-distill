<!-- 文件职责：说明跨项目共用的零业务规则 Python 纯解析与公式重算母版目录边界。 -->
# 跨项目零业务规则 Python 纯工具母版（`server/project-cage/python`）

面向后端与各业务项目笼维护者。本目录存放**全仓库唯一维护源**的纯 Python 标准库解析与公式求值母版，供 `../cage-tools-sync.ts` 向各项目笼自动拼装和分发。

## 文件清单与严格纯净性红线

| 文件 | 职责与公开原语 | 严禁混入内容 |
| --- | --- | --- |
| [`office_lint.py`](office_lint.py) | 独立命令行工具（`python3 office_lint.py <.xlsx\|.docx\|dir> [--max-rows 25] [--json]`）：重算并回显 `.xlsx` 公式值、检出 `#REF!/#DIV/0!/#VALUE!/#NAME?/循环引用` 错误及 `.docx` 表格预览；自动同步至声明了 `shared_office_lint` 的项目笼 | 严禁包含任何具体项目名、买方评分字段（如 `is_key_gate`、`reward.txt`、`canary`）或业务真值词汇 |
| [`ooxml_verifier_core.py`](ooxml_verifier_core.py) | 判分底座公共核心：提供 `ExcelEvaluator`（双引擎重算、统计分布函数、跨表区间扫描、微扰动 `probe()`、按显式表头/行主键检索）、`DocxExtractor`、`MarkdownExtractor`、`match_case_id`、`approx_equal`、`sha256_file` | 严禁包含具体买方的只读目录硬编码（如 `model_visible_data_room`）、`SubCheck` 差异字段或报告写出类（各买方专属 Reporter 写在各自项目笼的 `scripts/*_tail.py` 中） |

## 同步与冻结规则

- 修改本目录任一文件后：
  - 下次通过工作台/CLI 派发出题时，`ensureCageToolsSyncedForAuthoring()` 会在计算 Skill 快照指纹前自动拼装并原子同步至未冻结项目；
  - 本地直接跑单测或手动构建时，执行 `bun scripts/runtime/sync-cage-tools.ts`（只读对账加 `--check`）。
- 已结项封版的项目可在其 `projects/<项目>/scripts/cage-tools.json` 中设置 `"pinned": true`，即可永久锁死该项目笼内已生成的 `.py` 字节，不受本目录后续升级影响。

## 显式字段提取边界

`find_metric_by_column_role` 保留入口名，调用方须提供完整 `target_col_aliases` 与表头行（默认第 1 行），只做精确字段映射，未指定、歧义或不存在均返回 `None`。不再内置业务关键词、候选列打分或首列回退。`extract_enum_choice` 只读取键值表/显式列中的完整枚举，散文、否定和勾选上下文交由智能体理解。调用方应按题面契约选择明确字段，不能把未能提取解释为专业结论错误。
