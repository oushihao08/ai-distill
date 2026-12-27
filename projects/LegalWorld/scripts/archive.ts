/**
 * 职责：LegalWorld 第 8 步归档准备入口：委托共用底座 `server/project-cage/archive-helper.ts`
 * 校验题目冻结来源快照并装填 `input.attachments`，确保后续 `delivery.ts` 可解析 `source_ref_title`
 * 并生成完整 7 组件任务包与 ZIP。
 *
 * 关键入口：`readConfig()` 返回 null（不占用 Agent 槽位）；`prepare()` 由 `server/publishing/project-delivery.ts` 调用。
 * 副作用：只读工作台受管快照与材料，不修改数据库，不改动原始材料。
 */
import { loadVerifiedArchiveAttachments } from '../../../server/project-cage/archive-helper';
import type { DeliveryInput, ProjectArchiveContext } from '../../../server/publishing/project-delivery';

export async function readConfig() {
  return null;
}

export async function prepare(input: DeliveryInput, context: ProjectArchiveContext): Promise<void> {
  input.attachments = await loadVerifiedArchiveAttachments(input, context, {
    projectLabel: 'LegalWorld',
    requireExplicitRawPassthroughFlag: false,
  });
}
