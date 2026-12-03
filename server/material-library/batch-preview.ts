/** 材料批次只读预览入口。按显式包 ID 冻结当前版本与处理来源，返回可直接提交 dispatch-batches 的清单，不创建业务任务。 */
import type { Pool } from 'pg';
import { HTTPException } from 'hono/http-exception';
import { uuid } from '../validation';
import { validateManifest, type Task } from '../batch-dispatch/manifest';
import { preparationAvailable } from './preparation';
import { readProjectMaterialProcessingMode } from './processing-policy';

type Kind = 'intake' | 'extract' | 'redact' | 'prepare';
export type BatchPreviewRequest = {
  id: string;
  kind: Kind;
  package_ids: string[];
  project_id?: string;
  source: 'original' | 'redacted';
};
export function validateBatchPreviewRequest(raw: unknown): BatchPreviewRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new HTTPException(400, { message: '批次预览参数无效' });
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).some(key => !['id', 'kind', 'package_ids', 'project_id', 'source'].includes(key)) ||
      !['intake', 'extract', 'redact', 'prepare'].includes(String(value.kind)) ||
      !['original', 'redacted'].includes(String(value.source)) ||
      !Array.isArray(value.package_ids) || !value.package_ids.length || value.package_ids.length > 10000)
    throw new HTTPException(400, { message: '需要处理阶段、来源和 1 至 10000 个材料包 ID' });
  const ids = value.package_ids.map(id => uuid(id));
  if (new Set(ids).size !== ids.length) throw new HTTPException(400, { message: '材料包 ID 重复' });
  return { id: uuid(String(value.id)), kind: value.kind as Kind, package_ids: ids,
    ...(value.project_id !== undefined ? { project_id: uuid(String(value.project_id)) } : {}), source: value.source as BatchPreviewRequest['source'] };
}

export async function previewMaterialBatch(pool: Pool, raw: unknown) {
  const request = validateBatchPreviewRequest(raw);
  const { kind, source, project_id: project } = request;
  const mode = project ? await readProjectMaterialProcessingMode(pool, project) : undefined;
  if (mode === 'mask') throw new HTTPException(409, { message: '旧遮挡模式已退役，请先更新期次材料设置' });
  if (mode && (mode === 'original' ? 'original' : 'redacted') !== source)
    throw new HTTPException(409, { message: '所选来源与期次材料模式不一致，请刷新后重新预览' });
  const packages = (await pool.query(`SELECT p.id,p.name,p.current_revision_id,r.state AS revision_state,
    EXISTS(SELECT 1 FROM ai_distill.library_files f WHERE f.revision_id=r.id
      AND lower(f.original_name) ~ '\\.(pdf|docx|png|jpg|jpeg)$') AS external_extraction
    FROM ai_distill.library_packages p LEFT JOIN ai_distill.library_revisions r ON r.id=p.current_revision_id
    WHERE p.id=ANY($1::uuid[]) AND p.deleted_at IS NULL`, [request.package_ids])).rows;
  const revisions = packages.map(row => row.current_revision_id).filter(Boolean);
  const available = kind !== 'prepare' || await preparationAvailable(pool);
  const [jobs, redactions, preparations] = await Promise.all([
    pool.query(`SELECT id,revision_id,kind,status FROM ai_distill.library_jobs
      WHERE revision_id=ANY($1::uuid[]) ORDER BY created_at DESC,id DESC`, [revisions]),
    kind === 'prepare' || kind === 'redact' ? pool.query(`SELECT r.id,r.revision_id,r.extraction_job_id
      FROM ai_distill.library_redactions r JOIN ai_distill.library_jobs j ON j.id=r.redaction_job_id
      WHERE r.revision_id=ANY($1::uuid[]) AND j.status='succeeded'
        AND r.validation_report->>'usable_for_question'='true'
        AND r.validation_report->>'material_processing_mode'='aliases'
        AND (j.result_summary->'latest_program_validation'->>'valid') IS DISTINCT FROM 'false'
      ORDER BY r.created_at DESC,r.id DESC`, [revisions]) : Promise.resolve({ rows: [] }),
    kind === 'prepare' && available ? pool.query(`SELECT revision_id,redaction_id,extraction_job_id FROM ai_distill.library_preparations
      WHERE revision_id=ANY($1::uuid[]) AND project_id IS NOT DISTINCT FROM $2::uuid`, [revisions, project ?? null]) : Promise.resolve({ rows: [] })
  ]);
  const byId = new Map(packages.map(row => [row.id, row]));
  const tasks: unknown[] = [];
  const items = request.package_ids.map(id => {
    const pkg = byId.get(id);
    const revision = pkg?.current_revision_id;
    const ownJobs = jobs.rows.filter(job => job.revision_id === revision);
    const extraction = ownJobs.find(job => job.kind === 'extract' && job.status === 'succeeded');
    const redaction = redactions.rows.find(row => row.revision_id === revision && ownJobs.some(job => job.id === row.extraction_job_id && job.status === 'succeeded'));
    let reason = '';
    if (!pkg) reason = '材料包不存在或已归档';
    else if (!revision) reason = '尚无当前版本';
    else if (ownJobs.some(job => ['queued', 'running'].includes(job.status))) reason = '已有活动任务';
    else if (kind === 'intake' && pkg.revision_state === 'ready') reason = '已入库';
    else if (kind !== 'intake' && pkg.revision_state !== 'ready') reason = '尚未入库';
    else if (kind === 'extract' && extraction) reason = '已提取成功';
    else if (['redact', 'prepare'].includes(kind) && !extraction) reason = '尚未提取成功';
    else if (kind === 'redact' && mode === 'original') reason = '期次使用原文';
    else if (kind === 'redact' && redaction) reason = '已有可用脱敏结果';
    else if (kind === 'prepare' && !available) reason = '整理尚未启用';
    else if (kind === 'prepare' && source === 'redacted' && !redaction) reason = '尚无可用脱敏结果';
    const redactionId = source === 'redacted' ? redaction?.id : undefined;
    const extractionId = redactionId ? redaction?.extraction_job_id : extraction?.id;
    if (!reason && kind === 'prepare' && preparations.rows.some(row => row.revision_id === revision &&
      (row.redaction_id ?? null) === (redactionId ?? null) && row.extraction_job_id === extractionId)) reason = '已有同来源整理成果';
    if (!reason) {
      const input: Task['input'] = { package_id: id, revision_id: revision, require_current_revision: true,
        ...(project ? { project_id: project, expected_material_mode: mode } : {}) };
      // intake/extract 没有期次来源语义，只固定版本。
      if (kind === 'intake' || kind === 'extract') delete input.expected_material_mode;
      if (kind === 'extract') input.extraction_lane = pkg.external_extraction ? 'api' : 'internal';
      if (kind === 'redact') input.extraction_job_id = extraction.id;
      if (kind === 'prepare') {
        if (redactionId) input.redaction_id = redactionId;
        else input.extraction_job_id = extractionId;
      }
      tasks.push({ id: 'material-' + id, type: kind, owner: pkg.name, input });
    }
    return { package_id: id, name: pkg?.name ?? id, revision_id: revision ?? null,
      state: reason ? 'skipped' as const : 'ready' as const, ...(reason ? { reason } : {}) };
  });
  return { id: request.id, items, counts: { ready: tasks.length, skipped: items.length - tasks.length },
    manifest: tasks.length ? validateManifest({ version: 1, id: request.id, tasks }) : null };
}
