/**
 * 文件职责：解析、保存与强制执行项目级材料加载准入策略（MaterialLoadPolicy）。
 * 关键入口：`readProjectMaterialLoadPolicy()`、`saveProjectMaterialLoadPolicy()`、`resetProjectMaterialLoadPolicy()`、`assertSelectionMeetsLoadPolicy()`、`evaluateLoadedPackagePolicy()`。
 * 边界：准入拦截在加载、切换版本、恢复引用与建题入口一致生效；纯顺序调整（`position`）与软移除不阻断；兼容尚未应用 066 迁移列的测试或过渡库。
 */

import type { Pool, PoolClient } from 'pg';
import { HTTPException } from 'hono/http-exception';
import { resolveStepProjectKey } from '../lifecycle/steps';
import {
  resolveMaterialProcessingMode,
  redactionProcessingMode,
  type MaterialProcessingMode,
} from '../../shared/material-library';
import {
  resolveEffectiveMaterialLoadPolicy,
  validateMaterialLoadPolicyInput,
  formatMaterialLoadStageLabel,
  type EffectiveMaterialLoadPolicy,
  type MaterialLoadPolicyBlockReason,
  type PersistedMaterialLoadPolicy,
} from '../../shared/material-load-policy';
import { findMatchingPreparation } from './preparation';

type Db = Pick<PoolClient, 'query'>;

const conflict = (message: string) => new HTTPException(409, { message });
const notFound = (message: string) => new HTTPException(404, { message });

function isUndefinedColumnError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: string }).code === '42703');
}

export async function readProjectMaterialLoadPolicy(
  db: Db,
  projectId: string,
): Promise<EffectiveMaterialLoadPolicy> {
  let row: any;
  try {
    row = (
      await db.query(
        `SELECT p.id, p.name, p.parent_name, p.material_load_policy, c.config
         FROM ai_distill.projects p
         LEFT JOIN ai_distill.project_step_configs c ON c.project_id = p.id AND c.ordinal = 4
         WHERE p.id = $1 AND p.deleted_at IS NULL`,
        [projectId],
      )
    ).rows[0];
  } catch (err) {
    if (!isUndefinedColumnError(err)) throw err;
    row = (
      await db.query(
        `SELECT p.id, p.name, p.parent_name, c.config
         FROM ai_distill.projects p
         LEFT JOIN ai_distill.project_step_configs c ON c.project_id = p.id AND c.ordinal = 4
         WHERE p.id = $1 AND p.deleted_at IS NULL`,
        [projectId],
      )
    ).rows[0];
  }
  if (!row) throw notFound('期次不存在');
  return buildPolicyFromProjectRow(row, row.config);
}

export function buildPolicyFromProjectRow(
  project: { name?: string; parent_name?: string | null; material_load_policy?: unknown },
  step4Config?: unknown,
): EffectiveMaterialLoadPolicy {
  const projectKey = resolveStepProjectKey({
    parent_name: project.parent_name,
    name: project.name,
    project_name: project.name,
  });
  let processingMode: MaterialProcessingMode = 'aliases';
  try {
    processingMode = resolveMaterialProcessingMode(
      step4Config && typeof step4Config === 'object' ? (step4Config as any) : undefined,
    );
  } catch {
    processingMode = 'aliases';
  }
  return resolveEffectiveMaterialLoadPolicy({
    project_key: projectKey,
    processing_mode: processingMode,
    stored_policy: project.material_load_policy,
  });
}

export async function saveProjectMaterialLoadPolicy(
  pool: Pool,
  projectId: string,
  rawInput: unknown,
): Promise<EffectiveMaterialLoadPolicy> {
  const current = await readProjectMaterialLoadPolicy(pool, projectId);
  let validated: PersistedMaterialLoadPolicy;
  try {
    validated = validateMaterialLoadPolicyInput(rawInput, current.processing_mode);
  } catch (err) {
    throw new HTTPException(400, { message: err instanceof Error ? err.message : '加载准入策略无效' });
  }
  const existingRow = (
    await pool.query('SELECT material_load_policy FROM ai_distill.projects WHERE id = $1 AND deleted_at IS NULL', [
      projectId,
    ])
  ).rows[0];
  if (!existingRow) throw notFound('期次不存在');
  const prev =
    existingRow.material_load_policy && typeof existingRow.material_load_policy === 'object'
      ? (existingRow.material_load_policy as PersistedMaterialLoadPolicy)
      : {};
  const merged: PersistedMaterialLoadPolicy = {
    ...prev,
    ...validated,
  };
  await pool.query('UPDATE ai_distill.projects SET material_load_policy = $2::jsonb WHERE id = $1 AND deleted_at IS NULL', [
    projectId,
    JSON.stringify(merged),
  ]);
  return readProjectMaterialLoadPolicy(pool, projectId);
}

export async function resetProjectMaterialLoadPolicy(
  pool: Pool,
  projectId: string,
): Promise<EffectiveMaterialLoadPolicy> {
  const updated = await pool.query(
    'UPDATE ai_distill.projects SET material_load_policy = NULL WHERE id = $1 AND deleted_at IS NULL RETURNING id',
    [projectId],
  );
  if (!updated.rowCount) throw notFound('期次不存在');
  return readProjectMaterialLoadPolicy(pool, projectId);
}

/** 校验待加载或切换的单包选版是否满足项目准入策略。 */
export async function assertSelectionMeetsLoadPolicy(
  db: Db,
  projectId: string,
  policy: EffectiveMaterialLoadPolicy,
  selection: {
    package_id: string;
    revision_id: string;
    redaction_id: string | null;
    extraction_job_id: string;
    redaction_processing_mode?: string | null;
    estimated_page_count?: number | null;
  },
  options: { allow_short?: boolean } = {},
): Promise<{ preparation_id: string | null }> {
  if (policy.processing_mode === 'mask') {
    throw conflict('本期处于已退役的遮挡脱敏模式，请先在步骤4切换为 Agent 化名或提取原文');
  }
  if (policy.material_mode === 'original') {
    if (selection.redaction_id !== null) {
      throw conflict('本期使用原文模式，不能加载脱敏结果；请选择已完成提取的原文版本');
    }
  } else {
    if (!selection.redaction_id) {
      throw conflict(
        `本期准入要求「${formatMaterialLoadStageLabel(policy.effective_required_stage)}」，不允许加载仅提取未脱敏的材料版本`,
      );
    }
    if (selection.redaction_processing_mode && selection.redaction_processing_mode !== policy.processing_mode) {
      throw conflict('所选脱敏结果的处理方式与本期设置不一致，请选择匹配的 Agent 化名版本');
    }
  }

  if (policy.min_estimated_pages !== null && !options.allow_short) {
    let pages = selection.estimated_page_count;
    if (pages === undefined) {
      const eligRow = (
        await db
          .query(
            `SELECT estimated_page_count FROM ai_distill.library_load_eligibility
             WHERE revision_id = $1 ORDER BY measured_at DESC NULLS LAST LIMIT 1`,
            [selection.revision_id],
          )
          .catch(() => ({ rows: [] }))
      ).rows[0];
      pages = eligRow?.estimated_page_count != null ? Number(eligRow.estimated_page_count) : null;
    }
    if (typeof pages === 'number' && pages < policy.min_estimated_pages) {
      throw conflict(
        `本期准入要求单包估算不少于 ${policy.min_estimated_pages} 页，当前仅约 ${pages} 页（如确需合包请使用【材料包组合】，或显式传 allow_short 豁免）`,
      );
    }
  }

  let preparationId: string | null = null;
  if (policy.require_prepared) {
    const prep = await findMatchingPreparation(
      db,
      {
        package_id: selection.package_id,
        revision_id: selection.revision_id,
        redaction_id: selection.redaction_id,
        extraction_job_id: selection.extraction_job_id,
      },
      projectId,
    );
    if (!prep) {
      throw conflict(
        `本期准入要求完成「材料整理（prepare）」后才能加载出题（当前项目：${policy.project_key ?? '当前期次'}）；请先完成该材料版本的整理`,
      );
    }
    preparationId = prep.id;
  }
  return { preparation_id: preparationId };
}

/** 评估存量已加载行在当前项目准入策略下的可用状态，供列表与汇总准确展示而不阻断移除操作。 */
export function evaluateLoadedPackagePolicy(
  policy: EffectiveMaterialLoadPolicy,
  row: {
    selected_processing_mode?: string | null;
    selected_version_usable?: boolean | null;
    selected_redaction_id?: string | null;
    has_compatible_preparation?: boolean | null;
    load_estimated_docx_pages?: number | null;
    raw_passthrough?: boolean | null;
  },
): { policy_usable: boolean; policy_block_reason: MaterialLoadPolicyBlockReason | null } {
  if (row.raw_passthrough) {
    return { policy_usable: true, policy_block_reason: null };
  }
  if (policy.material_mode === 'redacted' && !row.selected_redaction_id) {
    return { policy_usable: false, policy_block_reason: 'redaction_required' };
  }
  if (row.selected_processing_mode && row.selected_processing_mode !== policy.processing_mode) {
    return { policy_usable: false, policy_block_reason: 'mode_mismatch' };
  }
  if (row.selected_version_usable === false) {
    return { policy_usable: false, policy_block_reason: 'version_invalid' };
  }
  if (policy.require_prepared && row.has_compatible_preparation === false) {
    return { policy_usable: false, policy_block_reason: 'preparation_required' };
  }
  if (
    policy.min_estimated_pages !== null &&
    typeof row.load_estimated_docx_pages === 'number' &&
    row.load_estimated_docx_pages < policy.min_estimated_pages
  ) {
    return { policy_usable: false, policy_block_reason: 'below_min_pages' };
  }
  return { policy_usable: true, policy_block_reason: null };
}

export { redactionProcessingMode };
