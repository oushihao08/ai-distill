<!-- 文件职责：百度法律KW（平台 ID 10553）项目笼总览文档，索引全部规范、工作流入口、CLI 用法与验收范围。 -->
# 百度法律KW（平台 ID `10553`｜模板 `tpl_id=23181`）

本目录为百度一言标注平台 **项目 ID `10553`（外显名：`交付｜法律-Knowledge work项目` / 内部名：`交付｜Knowledge work 项目-法律`）** 在 `ai-distill` 中的完整入笼工程。对接真实法律案卷（`library_v1` 冻结来源）、纯原生第 4 步隔离出题与第 8 步一步归档，直接产出可同时满足**线上 6 组件自动上传**与 **PMO 线下打包交包**的全套高质量直交包。

---

## 一、目录结构与职责索引

| 路径 | 职责与说明 |
| --- | --- |
| [`来源/`](来源/) | 原始官方 PDF（`法律（非诉业务）任务书.pdf`）、7 张后台/批退原图、线上模板 `tpl_id=23181` 源码快照、招募与 `[474]` 考试档案（仅溯源，不进工作台材料指纹） |
| [`materials/`](materials/) | 官方全部规范文本、图档内容及线上模板校验源码的无损转录合集（受哈希保护，严禁新增说明文件或杂项） |
| [`skill/`](skill/) | 步骤 4 隔离出题专用 Skill（`SKILL.md`、三份深度规范、任务包契约模版、`map_attachment_names.py` 及自动同步的 `assets/office_lint.py`；受哈希保护，严禁建 `README.md`） |
| [`scripts/`](scripts/) | 第 8 步归档底座（[`archive.ts`](scripts/archive.ts)）、交付包生成与双模式 CLI（[`delivery.ts`](scripts/delivery.ts)、[`verify-package.ts`](scripts/verify-package.ts)、[`contracts.ts`](scripts/contracts.ts)）、可选盲测（[`optional-blind-check.ts`](scripts/optional-blind-check.ts)）、`ego-browser` 平台上传器（[`upload-baidu.ts`](scripts/upload-baidu.ts)）、[`delivery.test.ts`](scripts/delivery.test.ts) 与 [`office_lint.py`](scripts/office_lint.py) |
| [`官方要求说明书.md`](官方要求说明书.md) | 全 6 组件开发/出题硬约束 + `2026-12-01` `kw_legal_001~091` 12 类批退红线总表 |
| [`达标与验收标准.md`](达标与验收标准.md) | 本地门禁、官方四阶质审、PMO `bzuozuo` 前置制度、3 题上限处理与 6 组件直交产物清单 |
| [`平台自动上传与操作手册.md`](平台自动上传与操作手册.md) | 如流对接话术、`ego-browser` 四模式操作指南与提交前复核清单 |
| [`AGENTS.md`](AGENTS.md) | 本项目开发、指纹保护、代码语义边界与平台操作红线 |

---

## 二、标准端到端工作流（两步直达，零多余中间步骤）

工作台期次：**`百度法律KW - 第一期`**（工作空间：`projects/百度法律KW`，Skill：`projects/百度法律KW/skill`）

1. **材料入库绑定（一包一题）**：
   ```bash
   bun run ai-distill project materials onboard --project <PROJECT_UUID> --package <PACKAGE_UUID> --request-key <UUID> --json
   ```
2. **步骤 4：独立出题（`author_question`）**：
   - 出题模型精读冻结卷宗并运行 `assets/map_attachment_names.py`，生成全套原生 `.docx`/`.xlsx` 参考成品并经 `assets/office_lint.py --write-cache --scrub-docprops` 刷实缓存与清痕，最终写入符合 `defaultAuthoringPlan`（`tools: []`）且末尾嵌附 `<<<BAIDU_LEGAL_KW_PACKAGE_JSON ... BAIDU_LEGAL_KW_PACKAGE_JSON>>>` 的 `output/result.json`。
   ```bash
   bun run ai-distill step dispatch author_question --project <PROJECT_UUID> --ids <WORKFLOW_UUID> --json
   bun run ai-distill attempt wait --attempt <ATTEMPT_UUID> --timeout 2h --json
   ```
3. **步骤 8：确定性物化验收与归档（`publish_export`）**：
   - 自动还原 `组件4_任务附件/`（`>=10` 份确定性 `.docx` + 可选合法补充环境件）、同步生成 `组件3_任务附件清单.txt`、`组件4_任务附件环境包.zip`（`testzip()` 校验）、物化 `组件5_标准答案成品文件/`（零 SHA-256 重合 + `office_lint.py` 重算无误）、生成 `答复要点核对表.xlsx`、`submission_manifest.json`、`平台填报核对卡.md`、整包 `<task_id>.zip` 及 `delivery-package.json`。
   ```bash
   bun run ai-distill step dispatch publish_export --project <PROJECT_UUID> --ids <WORKFLOW_UUID> --json
   bun run ai-distill attempt wait --attempt <ATTEMPT_UUID> --timeout 10m --json
   bun run ai-distill workflow delivery-package download --workflow <WORKFLOW_UUID> --out-dir <DIR> --json
   ```
4. **本地核验与线上上传**：
   ```bash
   # 默认只做本地全量确定性检查
   bun projects/百度法律KW/scripts/upload-baidu.ts --manifest <DIR>/<task_id>/submission_manifest.json --question-id 7677956

   # 只读校验平台当前页面契约（不写入、不提交）
   bun projects/百度法律KW/scripts/upload-baidu.ts --manifest <DIR>/<task_id>/submission_manifest.json --question-id 7677956 --mode verify-page --json
   ```

---

## 三、开发测试与工具同步命令

```bash
# 校验共享 office_lint.py 工具未漂移
bun scripts/runtime/sync-cage-tools.ts --project 百度法律KW --check --json

# 运行本项目确定性交付与契约单测
bun test ./projects/百度法律KW/scripts/delivery.test.ts
```

> 说明：单测通过表示本地 6 组件序列化、ZIP/Office 物理校验与上传计划预览正确；**最终商业结算准入仍须经 PMO 白倩确认选题并由官方四阶质审（同业盲审 + 强模型 30+ 步/<60% 门槛）验收通过。**
