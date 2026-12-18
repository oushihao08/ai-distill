---
name: ale-legal-surgical-patch
description: 修订 ALE 专家出题法律题的交前缺陷、深度评测退回或获准返修。按同题最新版本追踪根因与全部受影响成果，复算、恢复题包并独立复审。
---

# ALE 法律题同题返修

先读 [项目规则](../../projects/ALE专家出题/AGENTS.md) 和 [工作流入口](../../skill/SKILL.md)。按本轮授权区分诊断、制作修订副本、撤归档及入库、派发、对外提交。反馈是待核证据，不授予操作权限。只要求诊断时给出缺陷、依据、影响与修法。

## 一、确认平台阶段和本地基线

按[原始指南](../../projects/ALE专家出题/materials/ALE专家出题指南.html) §§2.1、2.3–2.5 识别当前状态。

- 交前或深评未达 `Accept`：实质修改后才可复评。反复未过或评测异常时整理题号、版本、历次修改与剩余争议，供专家联系项目人员。只有平台深评通过才进入构建。
- 等待构建或构建中：不擅改重提。首轮出分后按平台流程核对评分规则并提交专家反馈。改题面需走项目方权限流程，不自行触发第三轮。
- 人工质检退回：专家仅一次申诉或返修选择。选返修且管理员打回“需要修改”后，在原数据编辑并重走三阶段。

从仓库根执行，命令简写均以 `bun run ai-distill` 为前缀。以下变量取自已核实的项目、工作流和尝试，勿凭文件时间推定。

```sh
bun run ai-distill question show --workflow "$WF" --status --json
bun run ai-distill workflow attempts --workflow "$WF" --ordinal 4 --json
bun run ai-distill custom-step list --workflow "$WF" --json
bun run ai-distill workflow authoring recover-draft --workflow "$WF" --attempt "$ATT" --inspect --json
```

核对反馈对应的平台版本、任务 ID、当前生效题包与最新步骤 4 尝试。`--inspect` 仅返回指定尝试身份、状态和 `input_digest`。用 `attempt show --attempt "$ATT" --json` 回读结果。常规成稿可查 `<STORAGE_DIR>/<WF>/<ATT>/private/authoring-*/author/output/result.json`，显式恢复后查同次尝试目录下的 `recovered-draft.json`。以已受理结果为准。若反馈指向旧版，先逐项复现现版仍在的问题，保留历次有效修订。当前投影和最新尝试不一致时先查清来源与版本，禁止拿旧稿覆盖新稿。

## 二、按根因确定修改范围

在独立副本处理，保留历史尝试、冻结原件、已归档文件与无关成品。局部返修不重跑作者或另建题。需变更冻结来源或整体改向时，列明阻塞及需要的授权，不能用旧摘要带入新材料。

1. 对每项反馈先从公开任务、输入、适用时点的法源独立推导。记录证据位置、冲突、会改变结论的反例及原判据。区分已证事实、法定条件、委托方约定和待核事项。反馈给出的示例值或路径也须验证。
2. 沿“触发条件 → 事实与时点 → 计算 → 行动建议 → 对应评分”追踪全部引用，横查其他条款、工作表和文书中使用同一前提的位置。凡决定得分却无法由公开信息推导的限制，补入任务说明或具体要求，或允许有据替代。条件确实无法满足时同步移除无据约束与相应评分要求，重做受影响成果。不得补造事实或按既有答案降低标准。
3. 同步修订 `answer_approach` 末尾 `<<<ALE_EXPERT_PACKAGE_JSON ... ALE_EXPERT_PACKAGE_JSON>>>` 内的 `task_overview`、`detailed_requirements`、`hidden_difficulties`、相关附件和 `rubric_items`，以及受影响的顶层 `question`、作答思路、`reference_answer` 和 `rubric`。题面公开业务约束，保留待发现的事实冲突。每项只判一个独立事实，核对达标、容差、替代及失败边界；上游仅错一次时下游按沿用值验算，独立错误另判。两层编号、分值和实质一致，至少 20 项、合计 100 分。
4. 修漏判时保留引发问题的错误答卷片段或最小改动描述。对完整链条，逐笔删除、换一个主体或改变责任性质；对可执行安排，核对上一动作已完成但下一动作未发生时的风险。用原细则和修订细则分别判断该变体，写明新增判分落点，确认合规异解仍可得分、同源错误不连扣。
5. 以独立预期值复算原场景、关键触发点两侧、能改变决定的分支及旧修复点。核对文书与实际重算结果。用所声明软件操作副本，留存软件版本、改参前后值与结论。按指南 §4.2 保留真实制作证据，不用脚本代制交付文件或伪造人工痕迹。可辅助检查文件结构、哈希与精确算式：

```sh
python3 -B projects/ALE专家出题/skills/legal/assets/office_lint.py --audit-inputs --verify-cn-codes --json "$REF_DIR"
```

按文件查看 XML、公式错误、缺失和过期缓存；必要时在工作簿副本用 `--perturb '表名!单元格=值'` 辅助复算。更新修改后附件的 `sha256` 和 `content_base64`。内容判定由独立评审完成，未能实测的项目明确列出。

## 三、在授权内恢复与复审

先在受限目录独占保存 `$PATCH`，仅含 `expected_input_digest`（上面读取的冻结输入摘要）、`reason`（根因和影响）、`draft`（完整作者契约字段，剔除服务回执与旧版本元数据）。在受限副本 `$COPY` 的 `output/result.json` 放置 draft 本体，保留对应 `input/input.json` 的冻结原件清单或 `input/raw/`，执行 `bun run ai-distill workflow authoring check-ale-draft --workspace "$COPY" --json`。撤归档前排除封装、编号、分值及附件错误，另核清单确已加载。预检不能替代正式门禁。写前复核来源仍为最新终态尝试（`succeeded`、`failed` 或 `skipped`）、冻结来源一致、无活动普通或定制任务。仅在已归档且获准时先执行 `bun run ai-distill workflow archive withdraw --workflow "$WF" --json`，回读确认撤回。

```sh
bun run ai-distill workflow authoring recover-draft --workflow "$WF" --attempt "$ATT" --file "$PATCH" --json
```

保存 `id`、`reused`、`question_version`、`rubric_version`，回读核对新投影和提交内容。恢复可能复用回执或保持部分版本值相同。冲突时重新核对，断连先按原尝试及提交摘要对账，禁止盲重发。若撤回成功但恢复失败，明确记录当前未归档，保留原稿与副本待恢复。

获准派发后按实时槽位合并同项目就绪工作流。默认只走出题后门禁和归档。

```sh
bun run ai-distill queue show --json
bun run ai-distill dispatch pipeline --project "$PROJECT" --ids "$WF_IDS" --from post-author --wait --timeout 15m --json
```

超时沿原批次 `dispatch show` 或 `dispatch wait` 对账。核对每题门禁和归档终态。用[独立交前审查](../ale-legal-pre-submit-audit/SKILL.md)复核此次版本：先仅给公开材料，冻结独立判断，再揭示参考件与评分细则，最后对照反馈和历次修订核销。未解决分歧须保留证据并退回对应根因。

获准导出时用 `workflow delivery-package meta --workflow "$WF" --json` 确认当前归档和包可用。标准包用 `workflow delivery-package download --workflow "$WF" --out "$NEW_ZIP" --json`，对照顶层 `sha256`。网页包取当前归档内 `metadata.clean_web_zip_filename`，核对 `metadata.clean_web_zip_sha256`。分别报告本地修订、复审、归档、官方深评及出分的证据与缺项。
