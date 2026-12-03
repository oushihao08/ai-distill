/** 材料批次预览与 HTTP 契约测试。使用内存业务夹具，验证范围、来源冻结、跳过和同清单幂等，无真实业务写入或模型调用。 */
import { expect, test } from 'bun:test';
import type { Pool } from 'pg';
import { previewMaterialBatch, validateBatchPreviewRequest } from './batch-preview';
import { validateManifest, channel } from '../batch-dispatch/manifest';
const pkg = crypto.randomUUID(), revision = crypto.randomUUID(), extract = crypto.randomUUID(), red = crypto.randomUUID(), project = crypto.randomUUID();
function fixture(options: { active?: boolean; redacted?: boolean; prepared?: boolean; mode?: string; noExtract?: boolean; external?: boolean } = {}) {
  const queries: string[] = [];
  const pool = { query: async (sql: string) => {
    queries.push(sql);
    if (sql.includes('project_step_configs')) return { rows: [{ id: project, config: { material_processing_mode: options.mode ?? 'aliases' } }] };
    if (sql.includes('to_regclass')) return { rows: [{ available: true }] };
    if (sql.includes('library_packages p')) return { rows: [{ id: pkg, name: '测试包', current_revision_id: revision, revision_state: 'ready', external_extraction: options.external !== false }] };
    if (sql.includes('FROM ai_distill.library_jobs')) return { rows: options.noExtract ? [] : [{ id: extract, revision_id: revision, kind: 'extract', status: 'succeeded' }, ...(options.active ? [{ id: 'active', revision_id: revision, kind: 'prepare', status: 'running' }] : [])] };
    if (sql.includes('FROM ai_distill.library_redactions')) return { rows: options.redacted ? [{ id: red, revision_id: revision, extraction_job_id: extract }] : [] };
    if (sql.includes('FROM ai_distill.library_preparations')) return { rows: options.prepared ? [{ revision_id: revision, extraction_job_id: extract, redaction_id: options.redacted ? red : null }] : [] };
    throw new Error('未预期的查询 ' + sql);
  } } as unknown as Pool;
  return { pool, queries };
}
const request = (overrides = {}) => ({ id: crypto.randomUUID(), kind: 'prepare', package_ids: [pkg], source: 'original', ...overrides });

test('无期次明确原文整理可运行并冻结提取来源', async () => {
  const f = fixture(); const result = await previewMaterialBatch(f.pool, request());
  expect(result.counts).toEqual({ ready: 1, skipped: 0 });
  expect(result.manifest?.tasks[0]?.input).toEqual({ package_id: pkg, revision_id: revision, require_current_revision: true, extraction_job_id: extract });
});
test('脱敏整理只使用可用脱敏结果，同来源成果和活动任务明确跳过', async () => {
  const result = await previewMaterialBatch(fixture({ redacted: true }).pool, request({ source: 'redacted' }));
  expect(result.manifest?.tasks[0]?.input.redaction_id).toBe(red);
  expect((await previewMaterialBatch(fixture({ redacted: true, prepared: true }).pool, request({ source: 'redacted' }))).items[0]?.reason).toBe('已有同来源整理成果');
  expect((await previewMaterialBatch(fixture({ active: true }).pool, request())).items[0]?.reason).toBe('已有活动任务');
  expect((await previewMaterialBatch(fixture().pool, request({ source: 'redacted' }))).manifest).toBeNull();
});
test('期次模式与显式来源冲突拒绝，原文期次不派脱敏', async () => {
  await expect(previewMaterialBatch(fixture({ mode: 'original' }).pool, request({ project_id: project, source: 'redacted' }))).rejects.toThrow('期次材料模式不一致');
  const result = await previewMaterialBatch(fixture({ mode: 'original' }).pool, request({ kind: 'redact', project_id: project }));
  expect(result.items[0]?.reason).toBe('期次使用原文');
});
test('范围顺序保持、缺包明确跳过、禁止重复ID和未知字段', async () => {
  const missing = crypto.randomUUID();
  const result = await previewMaterialBatch(fixture().pool, request({ package_ids: [missing, pkg] }));
  expect(result.items.map(row => row.package_id)).toEqual([missing, pkg]);
  expect(result.counts).toEqual({ ready: 1, skipped: 1 });
  expect(() => validateBatchPreviewRequest(request({ package_ids: [pkg, pkg] }))).toThrow('重复');
  expect(() => validateBatchPreviewRequest(request({ foo: true }))).toThrow();
});
test('提取复用成功结果，未提取任务走API通道且无需期次', async () => {
  expect((await previewMaterialBatch(fixture().pool, request({ kind: 'extract' }))).items[0]?.reason).toBe('已提取成功');
  const result = await previewMaterialBatch(fixture({ noExtract: true }).pool, request({ kind: 'extract' }));
  expect(channel(result.manifest!.tasks[0]!)).toBe('api');
  expect(() => validateManifest({ version: 1, id: crypto.randomUUID(), tasks: [{ id: 'a', type: 'author', input: { workflow_id: pkg } }] })).toThrow('project_id');
});

test('纯文本提取按internal通道预览，API满载不改变来源', async () => {
  const result=await previewMaterialBatch(fixture({noExtract:true,external:false}).pool,request({kind:'extract'}));
  expect(channel(result.manifest!.tasks[0]!)).toBe('internal');
});
