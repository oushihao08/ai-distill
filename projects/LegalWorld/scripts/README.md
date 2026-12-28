<!-- 文件职责：索引 LegalWorld 确定性契约校验、7 组件任务包物化打包（含真 Office 渲染与清册）、草稿检查 CLI 与第 8 步归档脚本。 -->
# LegalWorld 脚本索引（`projects/LegalWorld/scripts`）

本目录严禁存放任何符号链接；所有脚本仅执行**确定性外壳与物理事实校验**（JSON/YAML 结构、官方精确枚举、路径防越界、权重与分值精确求和、时间权限必填元数据、Office OOXML `testzip()`、SHA-256、整包 ZIP 完整性），**严禁编写任何用正则、词表或字数阈值评判内容质量的伪智能代码**。

| 文件 | 职责与主要入口 |
| --- | --- |
| [`contracts.ts`](contracts.ts) | 官方精确枚举、`legalworld_litigation.v1` 类型定义（含 `blueprint.stage_scope_note`/`workflow_stages`、`mock_fixtures`（含可选 `available_from`/`effective_date`）、`reference_tool_trace`、`evaluation_manifest.runtime_verification_notes`、`attachment_index`/`doc_index`、`xlsx_sheets`）、`extractLegalWorldPackage()`、`validateLegalWorldPackageContract()`、`serializeYaml()` |
| [`verify-package.ts`](verify-package.ts) | `materializeAndVerifyLegalWorldPackage()`：生成官方 `case_LXX/` 7 组件目录树（真 `.docx`/`.xlsx`/`.pdf` 渲染 + `package_manifest.json`）并打包校验 `<case_id>.zip` 及包内全部 Office 二进制 |
| [`check-author-draft.ts`](check-author-draft.ts) | 只读草稿确定性检查 CLI（支持 `--workspace <dir>` 沙盒模式与 `--draft <result.json>` 模式，同步核验顶层 `header`、`reference_files` 与内嵌 JSON） |
| [`archive.ts`](archive.ts) | 工作台第 8 步归档准备入口（委托 `server/project-cage/archive-helper.ts` 加载核验冻结附件） |
| [`delivery.ts`](delivery.ts) | 工作台第 8 步归档子进程入口与本地 `--from-draft` CLI，写出 `delivery-package.json` |
| [`delivery.test.ts`](delivery.test.ts) | 确定性契约、真 Office 渲染与 `testzip()`、`mock_fixtures`、`attachment_index`、lifecycle 策略与 CLI 退出码单元测试 |

## 常用命令

```bash
# 只读检查作者沙盒或草稿 result.json
bun projects/LegalWorld/scripts/check-author-draft.ts --workspace /abs/path/workspace --json
bun projects/LegalWorld/scripts/check-author-draft.ts --draft /abs/path/output/result.json --json

# 本地直转 7 组件任务包与 ZIP
bun projects/LegalWorld/scripts/delivery.ts --from-draft /abs/path/output/result.json --out /abs/path/out [--task-id case_L01] --json

# 运行单元测试
bun test ./projects/LegalWorld/scripts/delivery.test.ts
```
