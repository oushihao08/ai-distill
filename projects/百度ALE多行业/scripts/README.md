# `projects/百度ALE多行业/scripts/` 运行脚本与门禁索引

本目录收拢百度一言 ID `10566` 全部工程化脚本、纯工具母版同步配置与确定性单测；严禁在本目录内创建任何符号链接。

## 文件清单与职责边界

| 文件 | 职责与核心入口 | 外部副作用 / 边界 |
| --- | --- | --- |
| [`contracts.ts`](file:///Users/jack/Documents/codes/lvgou/ai-distill/projects/%E7%99%BE%E5%BA%A6ALE%E5%A4%9A%E8%A1%8C%E4%B8%9A/scripts/contracts.ts) | 12×41 `TASK_TREE` 官方枚举与优先级、`<<<BAIDU_ALE_PACKAGE_JSON>>>` 解析、`validateBaiduAlePackageShell()` 物理算术门禁、同源组件 Markdown/XLSX 渲染 | 纯内存确定性计算，零模型/零数据库 |
| [`verify-package.ts`](file:///Users/jack/Documents/codes/lvgou/ai-distill/projects/%E7%99%BE%E5%BA%A6ALE%E5%A4%9A%E8%A1%8C%E4%B8%9A/scripts/verify-package.ts) | `assembleAndVerifyBaiduAlePackage()` 执行 `CHK-01..CHK-06` 门禁（12×41、1:1 清单与 `>=5` 件/`>=100KB`/非纯文本、三向 SHA-256 隔离、`office_lint.py` 活公式与 `<v>` 缓存校验）、落盘 9 组件文件夹与 `组件3_输入附件包.zip` | 只读输入、写指定输出目录、调用 `python3` 与 `office_lint.py` |
| [`blind-eval.ts`](file:///Users/jack/Documents/codes/lvgou/ai-distill/projects/%E7%99%BE%E5%BA%A6ALE%E5%A4%9A%E8%A1%8C%E4%B8%9A/scripts/blind-eval.ts) | `runBaiduAleBlindEval()` 经工作台 HTTP API 拉取步骤 4 成果与冻结文书 `.docx`，执行零剧透 cleanroom 盲测作答（支持收尾触达时限但已产齐全部交付物且 `turns>=8`、轨迹完整的有效限时评分）+ 3 路独立二元裁判（单裁判 8 分钟超时自动重试一次；盲测 `<60%` / 负样例 `20%-90%` / 参考 `100%`），导出 `组件9_模型盲测轨迹与跑分包.zip` 至受管 `staged/` | 仅访问 `127.0.0.1:3700` HTTP API 与受管 `.storage/.../staged/`，禁直连 DB |
| [`archive.ts`](file:///Users/jack/Documents/codes/lvgou/ai-distill/projects/%E7%99%BE%E5%BA%A6ALE%E5%A4%9A%E8%A1%8C%E4%B8%9A/scripts/archive.ts) | 第 8 步服务器入口（`readConfig()` 返回 `null`，`prepare()` 核验冻结材料与同版本 `.source-digest.json` 下的 `staged/tasks/<task_id>` 并传给交付子进程） | 只读校验 `realpath` 边界与版本号 |
| [`delivery.ts`](file:///Users/jack/Documents/codes/lvgou/ai-distill/projects/%E7%99%BE%E5%BA%A6ALE%E5%A4%9A%E8%A1%8C%E4%B8%9A/scripts/delivery.ts) | `deliverFromWorkbench()` 生成全 9 组件完整文件夹、`submission_manifest.json`、`<task_id>.zip` 及 `delivery-package.json` | 无 DB 权限；未盲测时明确写入 `package_verified_only` |
| [`upload-baidu.ts`](file:///Users/jack/Documents/codes/lvgou/ai-distill/projects/%E7%99%BE%E5%BA%A6ALE%E5%A4%9A%E8%A1%8C%E4%B8%9A/scripts/upload-baidu.ts) | `dry-run` / `verify-page` / `fill-draft` / `submit` 四模式平台填报上传 CLI，仅操作独占 `baidu-10566-init-and-verify` 空间并严格隔离 `.sft-single-shadow` | 通过 `ego-browser nodejs` 控制页面；严禁点击 `下一题(X)`/「去标注」 |
| [`cage-tools.json`](file:///Users/jack/Documents/codes/lvgou/ai-distill/projects/%E7%99%BE%E5%BA%A6ALE%E5%A4%9A%E8%A1%8C%E4%B8%9A/scripts/cage-tools.json) | 声明由平台母版同步的 `office_lint.py` 路径（同步至 `scripts/office_lint.py` 与 `skills/legal/assets/office_lint.py`） | 由 `sync-cage-tools.ts` 自动管理 |
| [`office_lint.py`](file:///Users/jack/Documents/codes/lvgou/ai-distill/projects/%E7%99%BE%E5%BA%A6ALE%E5%A4%9A%E8%A1%8C%E4%B8%9A/scripts/office_lint.py) | OOXML 结构校验、公式重算缓存写入（`--write-cache`）与属性擦除（`--scrub-docprops`）工具 | 受 `sync-cage-tools.ts --check` 校验一致 |
| [`delivery.test.ts`](file:///Users/jack/Documents/codes/lvgou/ai-distill/projects/%E7%99%BE%E5%BA%A6ALE%E5%A4%9A%E8%A1%8C%E4%B8%9A/scripts/delivery.test.ts) | 覆盖 `CHK-01..CHK-06` 门禁、真实 `.xlsx` 公式/缓存拦截、`blind-eval.ts`、`archive.ts` 版本拦截、`delivery.ts` 归档与 `upload-baidu.ts --mode dry-run` 的纯离线回归单测 | 使用隔离 `mkdtemp` 临时目录，不写生产 `.storage/` |

盲测和三路裁判默认使用 `gpt-6.3-astra medium`，分别用 `--solver-model`、`--solver-effort` 和 `--grader-model`、`--grader-effort` 覆盖。使用 `--regrade-only` 重评已保存的输出时，按原评分报告或组件 9 轨迹保留作答模型和档位；原身份缺失或公开输入变更时停止重评。

## 验证命令

```bash
bun test projects/百度ALE多行业/scripts/delivery.test.ts
bun test ./server/project-cage/project-cage.test.ts
bun scripts/runtime/sync-cage-tools.ts --project 百度ALE多行业 --check --json
```
