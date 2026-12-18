# 百度一言 ID 10566（`百度ALE多行业`）项目入笼协作规则

适用于 [`projects/百度ALE多行业/`](file:///Users/jack/Documents/codes/lvgou/ai-distill/projects/百度ALE多行业/) 内全部工作流执行、盲测校准、第 8 步归档及平台上传操作。

## 1. 核心数据流与唯一入口

1. **受保护哈希输入区（严禁放入说明或杂件）**：
   - [`materials/`](file:///Users/jack/Documents/codes/lvgou/ai-distill/projects/百度ALE多行业/materials/) 仅存放无损官方规范 [`百度ALE多行业官方规范全文.md`](file:///Users/jack/Documents/codes/lvgou/ai-distill/projects/百度ALE多行业/materials/%E7%99%BE%E5%BA%A6ALE%E5%A4%9A%E8%A1%8C%E4%B8%9A%E5%AE%98%E6%96%B9%E8%A7%84%E8%8C%83%E5%85%A8%E6%96%87.md)；
   - [`skills/<vertical>/`](file:///Users/jack/Documents/codes/lvgou/ai-distill/projects/百度ALE多行业/skills/legal/) 按垂类放置专业出题 Skill（禁止创建 `README.md`、日志或软链接）。
2. **一包一题与步骤 4 出题**：
   - 工作台主项目为 `百度ALE多行业`（一期 UUID：`1ba7a45d-82d3-4af1-aa4e-54a833334504`）；
   - 步骤 4 产出的 `result.json` 必须将全部 9 组件结构化负载（含经 `office_lint.py --write-cache --scrub-docprops` 校验的无损 Base64 二进制文件）嵌入 `answer_approach` 末尾 `<<<BAIDU_ALE_PACKAGE_JSON ... BAIDU_ALE_PACKAGE_JSON>>>`，且顶层 `rubric` 与组件 8 `rubrics` 1:1 对齐。
3. **无容器盲测与三路裁判**：
   - 使用 [`scripts/blind-eval.ts`](file:///Users/jack/Documents/codes/lvgou/ai-distill/projects/百度ALE多行业/scripts/blind-eval.ts) 执行真实 cleanroom 盲测作答 + 三路独立裁判（盲测产物 `< 60%` 且不同时命中全核心项过且 `>= 80%`、负样例 `20%–90%`、参考成品 `=== 100%`），结果存证于受管 `.storage/<workflow_id>/custom-steps/百度ALE多行业/staged/tasks/<task_id>/`。
4. **第 8 步归档与统一交付**：
   - [`scripts/archive.ts`](file:///Users/jack/Documents/codes/lvgou/ai-distill/projects/百度ALE多行业/scripts/archive.ts) 只读校验冻结材料与当前 `question_version`/`rubric_version` 一致的 `staged` 目录；
   - [`scripts/delivery.ts`](file:///Users/jack/Documents/codes/lvgou/ai-distill/projects/百度ALE多行业/scripts/delivery.ts) 打包 `<task_id>.zip`（含 `submission_manifest.json`、`平台填报核对卡.md` 及全 9 组件文件）并写入标准 `delivery-package.json`。
   - **绝不伪造轨迹**：未完成真实盲测时，`delivery.ts` 显式写入 `package_verified_only` 与 `组件9_盲测状态说明.md`，且 `upload-baidu.ts --mode submit` 强制拒绝缺失真实组件 9 轨迹的交付包。

## 2. 确定性职责红线与平台操作红线

- **代码与智能边界**：[`contracts.ts`](file:///Users/jack/Documents/codes/lvgou/ai-distill/projects/百度ALE多行业/scripts/contracts.ts) 与 [`verify-package.ts`](file:///Users/jack/Documents/codes/lvgou/ai-distill/projects/百度ALE多行业/scripts/verify-package.ts) 只检验确定性物理/算术/OOXML 事实（12×41 官方枚举与 `暂不收集` 拦截、标题 `<=20` 字、输入 `>=5` 份且 `>=100KB` 含非纯文本、考点 `>=10` 条权重为 `2..10` 整数和为 `100` 且核心项 `<=5`、SHA-256 三向零重复、`office_lint.py` 零公式报错），**严禁编写正则/词频/字数比例代码审查语义质量**。
- **平台安全红线**：
  - 全程仅通过 `https://wenxinexpert.baidu.com/questionDetail?behavior=indicia&type=marked&question_id=...&batch_id=22878&flow_id=442846&project_id=10566&task_id=161669&mark_type=1` 直达在途题目；
  - 严禁点击列表页「去标注」（会误领新题触发 72 小时倒计时）、「放弃题目」、「提交审核」以及详情页右下角 `下一题(X)` 按钮；严禁向非焦点区域发送裸键 `x`/`X`/`w`/`W`；
  - `ego-browser` 仅允许使用独占空间 `taskSpace("baidu-10566-init-and-verify")`，每次执行完毕必在独立收尾脚本调用 `await task.finish({ keep: [] })`。
- **执行观察目录禁区**：不要擅自修改 [`执行观察/`](file:///Users/jack/Documents/codes/lvgou/ai-distill/projects/%E7%99%BE%E5%BA%A6ALE%E5%A4%9A%E8%A1%8C%E4%B8%9A/) 下的 Trace 台账文件。
