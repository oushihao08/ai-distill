# 百度一言标注平台 ID 10566（`百度ALE多行业`）项目笼

本项目承接百度一言标注平台（`wenxinexpert.baidu.com`）项目 **ID `10566`（外显名：`ALE-多行业工作流项目` / 内部名：`交付｜【ALE】项目`，线上模板 `tpl_id: 23307`）** 的全链路自动化出题、确定性物理校验、无容器隔离盲测、第 8 步标准化归档与 `/ego-browser` 自动填报交付。

## 1. 工作台与平台核心标识

| 维度 | 当前值 |
| --- | --- |
| 工作台项目组 UUID | `60f45cc1-8a04-409b-9d75-1cb2ad35feff`（`百度ALE多行业`） |
| 工作台一期项目 UUID | `1ba7a45d-82d3-4af1-aa4e-54a833334504`（`百度ALE多行业 - 第一期`） |
| 百度平台项目 / 任务 / 批次 / 流程 | `project_id: 10566` \| `task_id: 161669` \| `batch_id: 22878` \| `flow_id: 442846` |
| 在途测试与填报目标题 ID | `question_id: 7678301`（`mark_type: 1`，首轮截止估算 `2026-12-10 15:02:49`） |
| 独立答题指南 URL | `https://wenxinexpert.baidu.com/mark/answerGuide?question_id=7678301&task_id=161669&flow_id=442846&project_id=10566&batch_id=22878&mark_type=1` |
| 详情直达 URL | `https://wenxinexpert.baidu.com/questionDetail?behavior=indicia&type=marked&question_id=7678301&batch_id=22878&flow_id=442846&project_id=10566&task_id=161669&mark_type=1` |

## 2. 目录结构与文档索引

| 路径 | 职责说明 |
| --- | --- |
| [`AGENTS.md`](file:///Users/jack/Documents/codes/lvgou/ai-distill/projects/%E7%99%BE%E5%BA%A6ALE%E5%A4%9A%E8%A1%8C%E4%B8%9A/AGENTS.md) | 项目协作、数据契约、盲测存证与平台防误触红线 |
| [`来源/`](file:///Users/jack/Documents/codes/lvgou/ai-distill/projects/%E7%99%BE%E5%BA%A6ALE%E5%A4%9A%E8%A1%8C%E4%B8%9A/%E6%9D%A5%E6%BA%90/) | 10 页官方 PDF 原件、11 张规范长图 `std_01..11.png`、`tpl_23307_question_view.json` 及考试参考快照 |
| [`materials/百度ALE多行业官方规范全文.md`](file:///Users/jack/Documents/codes/lvgou/ai-distill/projects/%E7%99%BE%E5%BA%A6ALE%E5%A4%9A%E8%A1%8C%E4%B8%9A/materials/%E7%99%BE%E5%BA%A6ALE%E5%A4%9A%E8%A1%8C%E4%B8%9A%E5%AE%98%E6%96%B9%E8%A7%84%E8%8C%83%E5%85%A8%E6%96%87.md) | PDF + 11 张规范图 + `tpl_23307` 全部 9 组件逐字无损规范（受保护规则目录，禁放杂件） |
| [`官方要求说明书.md`](file:///Users/jack/Documents/codes/lvgou/ai-distill/projects/%E7%99%BE%E5%BA%A6ALE%E5%A4%9A%E8%A1%8C%E4%B8%9A/%E5%AE%98%E6%96%B9%E8%A6%81%E6%B1%82%E8%AF%B4%E6%98%8E%E4%B9%A6.md) | 工程向与出题向全条款结构化说明书 |
| [`达标与验收标准.md`](file:///Users/jack/Documents/codes/lvgou/ai-distill/projects/%E7%99%BE%E5%BA%A6ALE%E5%A4%9A%E8%A1%8C%E4%B8%9A/%E8%BE%BE%E6%A0%87%E4%B8%8E%E9%AA%8C%E6%94%B6%E6%A0%87%E5%87%86.md) | 物理门禁、无容器盲测过关线（`<60%` / 负样例 `20%-90%` / 参考 `100%`）与结算阶梯 |
| [`skills/legal/`](file:///Users/jack/Documents/codes/lvgou/ai-distill/projects/%E7%99%BE%E5%BA%A6ALE%E5%A4%9A%E8%A1%8C%E4%B8%9A/skills/legal/SKILL.md) | 法律主力垂类（`诉讼支持与证据开示` / `法理学/法律研究` [P0]）出题 Skill 与参考模版 |
| [`scripts/`](file:///Users/jack/Documents/codes/lvgou/ai-distill/projects/%E7%99%BE%E5%BA%A6ALE%E5%A4%9A%E8%A1%8C%E4%B8%9A/scripts/README.md) | 0 槽确定性核验、HTTP 无容器盲测、第 8 步归档交付与 `ego-browser` 上传脚本 |
| [`平台自动上传与操作手册.md`](file:///Users/jack/Documents/codes/lvgou/ai-distill/projects/%E7%99%BE%E5%BA%A6ALE%E5%A4%9A%E8%A1%8C%E4%B8%9A/%E5%B9%B3%E5%8F%B0%E8%87%AA%E5%8A%A8%E4%B8%8A%E4%BC%A0%E4%B8%8E%E6%93%8D%E4%BD%9C%E6%89%8B%E5%86%8C.md) | `submission_manifest.json` 自动填报 CLI 操作手册与排障指南 |

## 3. 端到端标准生产流水线

```bash
# 1. 材料入库并挂载进一期项目（一包一题）
bun run ai-distill project materials onboard \
  --project 1ba7a45d-82d3-4af1-aa4e-54a833334504 \
  --package <PACKAGE_UUID> \
  --request-key <IDEMPOTENT_UUID> --json

# 2. 派发步骤 4（指定法律垂类 Skill）并等待完成
bun run ai-distill step dispatch author_question \
  --project 1ba7a45d-82d3-4af1-aa4e-54a833334504 \
  --ids <WORKFLOW_UUID> --skill-path legal --json
bun run ai-distill attempt wait --ids <ATTEMPT_UUID> --timeout 2h --json

# 3. 执行 0 槽物理校验 + 真实无容器盲测 + 三路裁判打分（作答和裁判默认 gpt-6.3-astra medium）
bun projects/百度ALE多行业/scripts/blind-eval.ts --workflow <WORKFLOW_UUID>

# 4. 派发第 8 步归档并导出统一交付 ZIP
bun run ai-distill step dispatch publish_export \
  --project 1ba7a45d-82d3-4af1-aa4e-54a833334504 \
  --ids <WORKFLOW_UUID> --json
bun run ai-distill attempt wait --ids <ARCHIVE_ATTEMPT_UUID> --json
bun run ai-distill workflow delivery-package download \
  --workflow <WORKFLOW_UUID> --out /abs/path/<TASK_ID>.zip --json

# 5. 解压后执行离线校验 / 实页核验 / 暂存草稿（绝不盲目点击下一题或提交）
bun projects/百度ALE多行业/scripts/upload-baidu.ts \
  --manifest /abs/path/<TASK_ID>/submission_manifest.json --mode dry-run
bun projects/百度ALE多行业/scripts/upload-baidu.ts \
  --manifest /abs/path/<TASK_ID>/submission_manifest.json --question-id 7678301 --mode verify-page
```
