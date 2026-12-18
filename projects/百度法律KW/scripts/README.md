<!-- 文件职责：索引百度法律KW/scripts 目录下所有运行脚本、验证模块、测试与共享工具同步说明。 -->
# `projects/百度法律KW/scripts/` 模块索引

本目录严禁存在任何符号链接；除 `scripts/office_lint.py` 经 [`cage-tools.json`](cage-tools.json) 从系统母版自动同步外，其余文件均保持原生独立维护。

| 文件 | 职责与核心导出 |
| --- | --- |
| [`contracts.ts`](contracts.ts) | 官方 `22` 业务领域 × `20` 行业枚举、四分类 `answer_points` 契约、定界 JSON 提取、`validateBaiduLegalKwPackageContract()` 确定性校验（零语义正则）、`答复要点核对表.xlsx` 与 `平台填报核对卡.md` 序列化 |
| [`verify-package.ts`](verify-package.ts) | `materializeAndVerifyTaskPackage()`：还原环境 `.docx` 并对齐 `map_attachment_names.py`、生成 `组件3` 清单、打包并 `testzip()` 验证环境 ZIP、检出 `组件5` 与输入材料 SHA-256 零重合、调 `office_lint.py --write-cache --scrub-docprops` 验算、产出 `<task_id>/` 与 `<task_id>.zip` |
| [`archive.ts`](archive.ts) | 第 8 步前序准备 `readConfig()` 与 `prepare()`，委托 `server/project-cage/archive-helper.ts` 校验冻结来源并填充 `input.attachments` |
| [`delivery.ts`](delivery.ts) | 第 8 步服务端独立子进程管道入口 `deliverFromWorkbench()` + `--from-draft` 本地转换 CLI + 标准 `delivery-package.json` 写出 |
| [`optional-blind-check.ts`](optional-blind-check.ts) | 独立可选洁净室盲测工具（仅向临时沙盒暴露 Prompt + `组件4_任务附件/`），用于按需预估强模型步数与难点分布 |
| [`upload-baidu.ts`](upload-baidu.ts) | 基于 `ego-browser` 专属空间 `baidu-10553-init-and-verify` 的自动填报/校验 CLI（默认 `--mode dry-run`，`verify-page` 严格只读，`fill-draft`/`submit` 受控上传与防误触） |
| [`delivery.test.ts`](delivery.test.ts) | 覆盖枚举拦截、Prompt 非空白 `<300`/`>=300` 字、环境 `<10`/`>=10` 文件、要点 `10..20` 与权重 `1..20` 求和 `===100`、`office_lint.py` 报错拦截、全量 `<task_id>.zip` + `delivery-package.json` 生成及 `upload-baidu.ts --mode dry-run` |
| [`cage-tools.json`](cage-tools.json) | 声明共享工具映射，同步命令：`bun scripts/runtime/sync-cage-tools.ts --project 百度法律KW --json` |
| [`office_lint.py`](office_lint.py) | 共享同步母版的 OOXML/Excel 纯确定性重算与清痕检测脚本（禁止手改副本） |
