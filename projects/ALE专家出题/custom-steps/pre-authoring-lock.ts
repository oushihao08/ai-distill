/**
 * 职责：ALE 专家出题（`ALE专家出题`）出题前钩子（`ale_expert_pre_authoring_lock`，`before:4`，`internal` 通道，0 Agent 槽位）：
 *       校验 `scripts/office_lint.py` 与公共核心 `server/project-cage/python/office_lint.py` 同源零漂移，对结构化入笼材料执行同源未遮蔽邮箱星号兜底脱敏，并委托共用底座 `runCagedPreAuthoringLock()` 锁定挂载进 `输入材料/` 的精确文件名与二进制 SHA-256。
 * 主要公开入口：`runAleExpertPreAuthoringLock()`。
 * 边界：纯本地确定性哈希计算，0 模型调用。
 */
import type { InlineBeforeGateContext, InlineBeforeGateOutput, LockedMaterialProjection } from '../../../server/custom-steps/contract';
import { syncProjectCageTools } from '../../../server/project-cage/cage-tools-sync';
import { runCagedPreAuthoringLock } from '../../../server/project-cage/pre-authoring-lock';
import { ALE_EXPERT_PROJECT_KEY } from '../scripts/contracts';
import {
  ALE_EXPERT_PROJECT_ROOT,
  maskUnredactedEmailsInAttachments,
  sanitizeAleExpertMaterialsInAttachments,
} from '../scripts/verify-package';

export const aleExpertLockedMaterialProjection: LockedMaterialProjection = {
  version: 'ale_expert_clean_materials_v2',
  apply: sanitizeAleExpertMaterialsInAttachments,
  legacyVersions: {
    ale_expert_mask_emails_v1: maskUnredactedEmailsInAttachments,
  },
};

export async function runAleExpertPreAuthoringLock(
  ctx: InlineBeforeGateContext,
): Promise<InlineBeforeGateOutput> {
  const syncCheck = await syncProjectCageTools(ALE_EXPERT_PROJECT_ROOT, { checkOnly: true });
  if (syncCheck.drifted_files.length > 0) {
    throw new Error(
      `ALE专家出题 出题前检查未通过：笼内工具副本与公共核心指纹不一致 (${syncCheck.drifted_files.join(', ')})，请先执行 syncProjectCageTools`,
    );
  }

  const sanitizedCtx: InlineBeforeGateContext = {
    ...ctx,
    materials: aleExpertLockedMaterialProjection.apply(ctx.materials),
    ...(ctx.model_materials
      ? {
          model_materials: aleExpertLockedMaterialProjection.apply(ctx.model_materials),
        }
      : {}),
  };

  const lock = await runCagedPreAuthoringLock(sanitizedCtx, {
    projectRoot: ALE_EXPERT_PROJECT_ROOT,
    projectLabel: ALE_EXPERT_PROJECT_KEY,
    mountDir: '输入材料',
    mountPathField: 'input_material_path',
    lockedArrayKey: 'locked_input_materials',
    includeDocxSourceNames: true,
    includeRedactedInputMode: true,
    defaultInputMode: 'db_text',
    allowedDirectionModes: ['db_text', 'combined_docx', 'prepared_docx', 'prepared_pdf_hybrid', 'image_pdf'],
    emptyDocxErrorLabel: 'ALE专家出题 出题前检查未通过：构建确定性输入材料 DOCX 正文为空',
  });
  if (lock.frozen_metadata && ['db_text', 'prepared_docx', 'prepared_pdf_hybrid', 'image_pdf'].includes(String(lock.frozen_metadata.input_mode))) {
    lock.frozen_metadata.material_projection = aleExpertLockedMaterialProjection.version;
  }
  return lock;
}
