# 项目工具 Skill

<a id="gemini-native"></a>

## Gemini 原生 Skill 出题

ALE 法律题入库后如需网页文字盲测，按 [分角色导出](../cli/README.md#gemini-blind) 运行 `gemini blind answer`，冻结答卷后在同一窗口另起 Task 用 `gemini blind grade`。只上传各自回执的 `upload` 文件。

跨项目 Gemini 网页操作入口位于 `~/.agents/skills/gemini-web-authoring/SKILL.md`，主项目交接页按目录维护。仓库负责[命令和入库](../cli/README.md#gemini-native)，作者只调用选中的项目 Skill，盲评另开隔离会话。

面向操作本仓库的 Agent。仅存放工程操作 Skill，不放项目出题规则或案件原件；通过 `.agents/skills/` 同名软链接暴露。

| 目录 | 职责与边界 |
| --- | --- |
| [question-design-simulator](question-design-simulator/SKILL.md) | 出题点子对照推演、整版成题预测，以及同版豆包首次实测回验 |
| [doubao-answer-review](doubao-answer-review/SKILL.md) | 豆包高经济内部实验直接送测、正式提交前独审和修订回放，网页派题、接管、收件、核对耗时与回合、独立评分及官方校准 |
| [materials-full-capacity-dispatch](materials-full-capacity-dispatch/SKILL.md) | 已授权材料批次的全量分页扫描、实时容量回读与持续补位 |
| [phase8-materials-full-capacity](phase8-materials-full-capacity/SKILL.md) | 第八期八个固定来源目录（132 逻辑包）入库/脱敏双通道推进（材料整理 `prepare` 已暂时废弃） |
| [feishu-operations](feishu-operations/SKILL.md) | 飞书表格/字段/记录/附件通用 CLI 与豆包人员分配；不定义评分达标规则 |
| [ai-trace-review](ai-trace-review/SKILL.md) | 审查模型处理残留、语体错位及任务重名；仅在显式授权后执行飞书改名 |
| [material-bundle-composer](material-bundle-composer/SKILL.md) | 仅用未脱敏基础包原文按 [五维分级标准](../server/material-library/GRADING.md) 与 [L3 / L4 / 更高目标](material-bundle-composer/references/分档选材.md) 自由分析选材（严禁固定模板套壳；高经济价值参考 `170` 有效页以上），保存组合后按授权整包化名，支持本地候选、页面查看、归档和永久删除 |
| [ale-legal-pre-submit-audit](ale-legal-pre-submit-audit/SKILL.md) | ALE 专家法律题加载前选材、交前独审与复审，先独立推导再试用成品和核分 |
| [ale-legal-surgical-patch](ale-legal-surgical-patch/SKILL.md) | 法律同题返修，从最新受理稿追踪全部影响、预检、恢复及独立复审 |

工作流主契约见 [skill/](../skill/README.md)，CLI 参数见 [cli/README.md](../cli/README.md)。
