/**
 * 文件职责：管理一等公民【材料包组合】（library_bundles）的候选冲突检视、全局创建/更新/归档、期次加载锁账及组合快照建题。
 * 关键入口：`listBundleTemplates()`、`inspectBundleCandidates()`、`createLibraryBundle()`、`loadLibraryBundle()`、`createLibraryBundleQuestion()`。
 * 事务与锁序边界：严格按 `library_bundles(id ASC) -> library_packages(id ASC) -> project_groups -> projects -> project_library_bundles` 加锁，消除多包交叉加载死锁；加载时为每个成员包登记/校验 `project_material_uses` 永久占用；建题冻结为 `snapshot_manifest.version = 4`，按成员生成独立附件 1..K。
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { HTTPException } from 'hono/http-exception';
import { canonicalJson } from '../../shared/workflow-config';
import { STEP_REGISTRY } from '../../shared/step-registry';
import { documentBlocksToText } from '../materials/pdf';
import { preparationUnits } from '../../shared/material-preparation-result';
import {
  MATERIAL_BUNDLE_TEMPLATES,
  applyBundleAliasOverridesToMember,
  validateMaterialBundleBlueprint,
  type BundleAliasOverride,
  type LoadedMaterialBundle,
  type MaterialBundleBlueprint,
  type MaterialBundleMemberSummary,
  type MaterialBundleSummary,
} from '../../shared/material-bundle';
import type { NewMaterialProcessingMode, QuestionMaterialMode } from '../../shared/material-library';
import { projectStepPolicies, resolveStepProjectKey } from '../lifecycle/steps';
import { assertLibraryExtractionUsable } from './jobs';
import { ensureLibraryLoadEligibility } from './load-eligibility';
import {
  assertSelectionMeetsLoadPolicy,
  buildPolicyFromProjectRow,
  readProjectMaterialLoadPolicy,
} from './load-policy';
import { findMatchingPreparation } from './preparation';
import { readBundleVolumes } from './bundle-volumes';
import { materializeBundleSource } from './bundle-source';
import { redactionJobCurrentValidationSql } from './processing-policy';
import { libraryQuestionReplay } from './questions';
import { readLibraryBlob } from './storage';
import { assertMaterialUse, claimMaterialUse, indexLegacyMaterialUse, readPackageSignature } from './uses';

type Db = Pool | PoolClient;

const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const conflict = (message: string) => new HTTPException(409, { message });
const notFound = (message: string) => new HTTPException(404, { message });
const badRequest = (message: string) => new HTTPException(400, { message });

async function withTx<T>(pool: Pool, action: (db: PoolClient) => Promise<T>, beforeCommit?: () => void): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query("SET LOCAL lock_timeout = '3s'");
    const res = await action(db);
    beforeCommit?.();
    await db.query('COMMIT');
    return res;
  } catch (err) {
    try {
      await db.query('ROLLBACK');
    } catch (rbErr) {
      throw new AggregateError([err, rbErr], '材料包组合事务回滚异常');
    }
    throw err;
  } finally {
    db.release();
  }
}

export function listBundleTemplates() {
  return { items: MATERIAL_BUNDLE_TEMPLATES };
}

/** 只列基础包未脱敏原文的文件目录、提取身份和占用，期次模式仅用于后续加载。 */
export async function inspectBundleCandidates(pool: Pool, rawBody: unknown) {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    throw badRequest('候选检视参数须为 JSON 对象');
  }
  const body = rawBody as Record<string, unknown>;
  if (!Array.isArray(body.package_ids) || body.package_ids.length < 1 || body.package_ids.length > 20) {
    throw badRequest('package_ids 须包含 1 至 20 个材料包 UUID');
  }
  const packageIds = [...new Set(body.package_ids.map((id) => String(id ?? '').trim().toLowerCase()))];
  if (packageIds.some((id) => !uuidPattern.test(id))) {
    throw badRequest('package_ids 包含无效 UUID');
  }
  const projectId = body.project_id !== undefined && body.project_id !== null ? String(body.project_id).trim() : undefined;
  if (projectId !== undefined && !uuidPattern.test(projectId)) {
    throw badRequest('project_id 须为有效 UUID');
  }
  if (body.material_mode !== undefined && body.material_mode !== 'original') {
    throw badRequest('组合分析只允许未脱敏的基础包原文');
  }
  let projectGroupId: string | null = null;
  let effectivePolicy: Awaited<ReturnType<typeof readProjectMaterialLoadPolicy>> | undefined;
  if (projectId) {
    effectivePolicy = await readProjectMaterialLoadPolicy(pool, projectId);
    const grp = (
      await pool.query('SELECT project_group_id FROM ai_distill.projects WHERE id = $1 AND deleted_at IS NULL', [
        projectId,
      ])
    ).rows[0];
    projectGroupId = grp?.project_group_id ?? null;
  }

  // 一次取齐原文身份和目录，按请求顺序返回。无可用提取时保留待处理状态。
  const packages = (await pool.query(
    `SELECT p.id,p.name,p.description,p.tags,p.current_revision_id,
            ext.id AS extraction_id,assessment.estimated_page_count,
            u.status AS usage_status,owner.phase_name,owner.name AS project_name,
            (SELECT jsonb_agg(jsonb_build_object('id',f.id,'original_name',f.original_name,
                      'redaction_mode',f.redaction_mode,'size_bytes',b.size_bytes,
                      'declared_elsewhere',ai_distill.has_redacted_declaration(f.blob_id)) ORDER BY f.position)
             FROM ai_distill.library_files f JOIN ai_distill.library_blobs b ON b.id=f.blob_id
             WHERE f.revision_id=p.current_revision_id) AS files
       FROM ai_distill.library_packages p
       LEFT JOIN ai_distill.project_material_uses u ON u.package_id=p.id AND u.project_group_id=$2
       LEFT JOIN ai_distill.projects owner ON owner.id=u.owner_phase_id
       LEFT JOIN LATERAL (
         SELECT j.id FROM ai_distill.library_jobs j
         JOIN ai_distill.library_revisions v ON v.id=j.revision_id AND v.state='ready'
         WHERE j.package_id=p.id AND j.revision_id=p.current_revision_id AND j.kind='extract' AND j.status='succeeded'
           AND ai_distill.is_document_extraction(j.id)
           AND (SELECT count(*) FROM ai_distill.library_documents d
                WHERE d.revision_id=v.id AND d.extraction_job_id=j.id)=v.file_count
         ORDER BY j.finished_at DESC,j.id DESC LIMIT 1
       ) ext ON true
       LEFT JOIN LATERAL (
         SELECT estimated_page_count FROM ai_distill.library_load_eligibility
         WHERE revision_id=p.current_revision_id AND extraction_job_id=ext.id
         ORDER BY measured_at DESC NULLS LAST LIMIT 1
       ) assessment ON true
       WHERE p.id=ANY($1::uuid[]) AND p.bundle_id IS NULL AND p.deleted_at IS NULL`,
    [packageIds, projectGroupId],
  )).rows;
  const byId = new Map(packages.map(row => [row.id, row]));
  const titles = new Map<string, {package_id: string; package_name: string; occurrences: number}[]>();
  const candidates = [];
  for (const pkgId of packageIds) {
    const pkg = byId.get(pkgId);
    if (!pkg) throw notFound(`基础材料包不存在或已归档：${pkgId}`);
    const revId = pkg.current_revision_id as string | null;
    if (!revId) throw conflict(`材料包尚无就绪文件版本：${pkg.name}`);
    const files: Array<{id:string; original_name:string; redaction_mode:string; size_bytes:number; declared_elsewhere:boolean}> = pkg.files ?? [];
    if (files.some(file => file.redaction_mode !== 'model' || file.declared_elsewhere)) {
      throw conflict(`成员 ${pkgId} 含已声明脱敏的文件，不能参与原文组包`);
    }
    const extCounts: Record<string, number> = {};
    let totalSourceBytes = 0;
    for (const f of files) {
      const ext = String(f.original_name ?? '').split('.').pop()?.toLowerCase() || 'unknown';
      extCounts[ext] = (extCounts[ext] ?? 0) + 1;
      totalSourceBytes += Number(f.size_bytes ?? 0);
    }

    const docSummaries = files.map(file => {
      const title = String(file.original_name);
      const hits = titles.get(title) ?? [];
      hits.push({package_id: pkgId, package_name: pkg.name, occurrences: 1});
      titles.set(title, hits);
      return {id: file.id, file_id: file.id, title};
    });

    candidates.push({
      package_id: pkgId,
      name: String(pkg.name),
      description: String(pkg.description ?? ''),
      tags: Array.isArray(pkg.tags) ? pkg.tags : [],
      file_count: files.length,
      file_extensions: extCounts,
      total_source_bytes: totalSourceBytes,
      estimated_docx_pages: pkg.estimated_page_count ?? null,
      used_in_project_group: Boolean(pkg.usage_status),
      ...(pkg.usage_status ? { used_phase_name: pkg.phase_name ?? pkg.project_name, usage_status: pkg.usage_status } : {}),
      resolved_source: {
        revision_id: revId,
        redaction_id: null,
        extraction_job_id: pkg.extraction_id ?? null,
        current_stage: pkg.extraction_id ? 'extracted' : 'not_ready',
      },
      documents: docSummaries,
    });
  }

  const crossPackageCollisions = [...titles.entries()]
    .filter(([, hits]) => hits.length > 1)
    .map(([term, hit_packages]) => ({term, kind: 'document_title', hit_packages}));

  return {
    material_mode: 'original',
    ...(effectivePolicy ? { project_load_policy: effectivePolicy } : {}),
    totals: {
      candidate_count: candidates.length,
      total_files: candidates.reduce((s, c) => s + c.file_count, 0),
      total_estimated_pages: candidates.reduce((s, c) => s + (c.estimated_docx_pages ?? 0), 0),
    },
    candidates,
    cross_package_collisions: crossPackageCollisions,
  };
}

function computeBundleDigest(input: {
  material_mode: QuestionMaterialMode;
  processing_mode: NewMaterialProcessingMode;
  template_key: string;
  blueprint: MaterialBundleBlueprint;
  alias_overrides: BundleAliasOverride[];
  members: Array<{
    position: number;
    package_id: string;
    revision_id: string;
    extraction_job_id?: string;
    redaction_id: string | null;
    preparation_id: string | null;
    member_label: string;
    member_role: string;
  }>;
}): string {
  return hash(canonicalJson({ version: 1, ...input }));
}

export async function createLibraryBundle(pool: Pool, rawBody: unknown): Promise<MaterialBundleSummary & { reused: boolean }> {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    throw badRequest('创建材料包组合参数须为 JSON 对象');
  }
  const body = rawBody as Record<string, unknown>;
  const allowed = [
    'request_key',
    'name',
    'description',
    'tags',
    'material_mode',
    'template_key',
    'blueprint',
    'original_first',
    'members',
  ];
  if (Object.keys(body).some((k) => !allowed.includes(k))) {
    throw badRequest('创建材料包组合包含未知字段');
  }
  const requestKey = body.request_key !== undefined ? String(body.request_key).trim() : undefined;
  if (requestKey !== undefined && !uuidPattern.test(requestKey)) {
    throw badRequest('request_key 须为有效 UUID');
  }
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 180) throw badRequest('组合名称须为 1 至 180 字');
  const description = typeof body.description === 'string' ? body.description.trim() : '';
  if (description.length > 4000) throw badRequest('组合说明最多 4000 字');
  const tags = Array.isArray(body.tags) ? body.tags.map((t) => String(t ?? '').trim()).filter(Boolean) : [];
  if (tags.length > 50 || new Set(tags).size !== tags.length) throw badRequest('组合标签格式无效或存在重复');
  if ((body.original_first !== undefined && body.original_first !== true) ||
      (body.material_mode !== undefined && body.material_mode !== 'original')) {
    throw badRequest('只能使用基础材料包原文组包，保存后再整包脱敏');
  }
  const materialMode = 'original';
  const processingMode = 'original';
  const templateKey = typeof body.template_key === 'string' && body.template_key.trim() ? body.template_key.trim() : 'custom';
  if (templateKey.length > 80) throw badRequest('template_key 最多 80 字符');

  if (!Array.isArray(body.members) || body.members.length < 2 || body.members.length > 12) {
    throw badRequest('【材料包组合】须包含 2 至 12 个独立成员材料包');
  }

  let blueprint: MaterialBundleBlueprint;
  const aliasOverrides: BundleAliasOverride[] = [];
  try {
    blueprint = validateMaterialBundleBlueprint(body.blueprint);
  } catch (err) {
    throw badRequest(err instanceof Error ? err.message : '组合蓝图格式无效');
  }

  const rawMembers = body.members.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw badRequest(`第 ${idx + 1} 个成员配置须为对象`);
    }
    const m = item as Record<string, unknown>;
    if (Object.keys(m).some(key => !['package_id','revision_id','extraction_job_id','member_label','member_role','redaction_id','preparation_id'].includes(key)) ||
        m.redaction_id != null || m.preparation_id != null) {
      throw badRequest(`第 ${idx + 1} 个成员仅允许基础包原文及其提取任务`);
    }
    const package_id = String(m.package_id ?? '').trim().toLowerCase();
    const revision_id = String(m.revision_id ?? '').trim().toLowerCase();
    const extraction_job_id = String(m.extraction_job_id ?? '').trim().toLowerCase();
    if (![package_id,revision_id,extraction_job_id].every(id => uuidPattern.test(id))) {
      throw badRequest(`第 ${idx + 1} 个成员须指定有效的 package_id、revision_id 与 extraction_job_id`);
    }
    const member_label = typeof m.member_label === 'string' ? m.member_label.trim().slice(0, 200) : '';
    const member_role = typeof m.member_role === 'string' ? m.member_role.trim().slice(0, 1000) : '';
    return {
      position: idx + 1,
      package_id,
      revision_id,
      extraction_job_id,
      redaction_id: null,
      preparation_id: null,
      member_label,
      member_role,
    };
  });

  if (new Set(rawMembers.map((m) => m.package_id)).size !== rawMembers.length) {
    throw badRequest('同一【材料包组合】内不能包含重复的成员 package_id');
  }

  const requestDigest = hash(
    canonicalJson({
      name,
      description,
      tags,
      material_mode: materialMode,
      template_key: templateKey,
      blueprint,
      alias_overrides: aliasOverrides,
      members: rawMembers,
    }),
  );

  if (requestKey) {
    const existing = (
      await pool.query('SELECT id, request_digest FROM ai_distill.library_bundles WHERE request_key = $1', [requestKey])
    ).rows[0];
    if (existing) {
      if (existing.request_digest !== requestDigest) {
        throw conflict('同一 request_key 已用于不同内容的材料包组合');
      }
      return { ...(await readLibraryBundle(pool, String(existing.id))), reused: true };
    }
  }

  // 事务外预先确保各成员页数评估就绪，避免持锁期间渲染阻塞
  const assessments = await Promise.all(rawMembers.map(async member => {
    const eligible = await pool.query(
      `SELECT EXISTS (
         SELECT 1 FROM ai_distill.library_files f WHERE f.revision_id=v.id
           AND (f.redaction_mode <> 'model' OR ai_distill.has_redacted_declaration(f.blob_id))
       ) AS declared_redacted
       FROM ai_distill.library_packages p
       JOIN ai_distill.library_revisions v ON v.id=p.current_revision_id AND v.package_id=p.id AND v.state='ready'
       JOIN ai_distill.library_jobs j ON j.package_id=p.id AND j.revision_id=v.id AND j.kind='extract' AND j.status='succeeded'
       WHERE p.id=$1 AND p.bundle_id IS NULL AND p.deleted_at IS NULL AND v.id=$2 AND j.id=$3
         AND ai_distill.is_document_extraction(j.id)`,
      [member.package_id, member.revision_id, member.extraction_job_id],
    );
    if (!eligible.rowCount) throw conflict(`成员 ${member.position} 原文或提取身份无效，请重新检视`);
    if (eligible.rows[0]?.declared_redacted) throw conflict(`成员 ${member.position} 存在同一文件已声明脱敏的记录，请先核实来源`);
    return ensureLibraryLoadEligibility(pool, member.revision_id, member.extraction_job_id);
  }));
  const totalPages = assessments.reduce((sum, assessment) => sum + assessment.estimated_page_count, 0);

  const createdId = await withTx(pool, async (db) => {
    if (requestKey) {
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [requestKey]);
      const replay = (
        await db.query('SELECT id, request_digest FROM ai_distill.library_bundles WHERE request_key = $1', [requestKey])
      ).rows[0];
      if (replay) {
        if (replay.request_digest !== requestDigest) throw conflict('同一 request_key 已用于不同内容的材料包组合');
        return { id: String(replay.id), reused: true };
      }
    }

    // 严格按 package_id 升序加锁，防止并发创建/加载死锁
    const sortedPkgIds = [...rawMembers.map((m) => m.package_id)].sort();
    const lockedPkgs = (
      await db.query(
        'SELECT id, name, deleted_at FROM ai_distill.library_packages WHERE id = ANY($1::uuid[]) AND bundle_id IS NULL ORDER BY id ASC FOR UPDATE',
        [sortedPkgIds],
      )
    ).rows;
    if (lockedPkgs.length !== sortedPkgIds.length || lockedPkgs.some((p) => p.deleted_at)) {
      throw conflict('存在不存在或已归档的成员材料包');
    }

    // 校验各成员材料原件集合签名互不重复，杜绝同源副本包自相冲突
    const signatures = new Set<string>();
    for (const m of rawMembers) {
      const sig = await readPackageSignature(db, m.package_id, m.revision_id);
      if (signatures.has(sig)) {
        throw conflict('组合内存在原件完全相同的重复副本材料包，请剔除重复包');
      }
      signatures.add(sig);
    }

    const bundleDigest = computeBundleDigest({
      material_mode: materialMode,
      processing_mode: processingMode,
      template_key: templateKey,
      blueprint,
      alias_overrides: aliasOverrides,
      members: rawMembers,
    });

    const bundleId = randomUUID();
    await db.query(
      `INSERT INTO ai_distill.library_bundles(
         id, request_key, request_digest, name, description, tags, material_mode, processing_mode,
         template_key, blueprint, member_count, estimated_page_count, bundle_digest
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13)`,
      [
        bundleId,
        requestKey ?? null,
        requestDigest,
        name,
        description,
        tags,
        materialMode,
        processingMode,
        templateKey,
        JSON.stringify(blueprint),
        rawMembers.length,
        totalPages,
        bundleDigest,
      ],
    );

    for (const m of rawMembers) {
      await db.query(
        `INSERT INTO ai_distill.library_bundle_members(
           bundle_id, position, package_id, revision_id, redaction_id, preparation_id,
           member_label, member_role, estimated_page_count, extraction_job_id
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          bundleId,
          m.position,
          m.package_id,
          m.revision_id,
          m.redaction_id,
          m.preparation_id,
          m.member_label,
          m.member_role,
          assessments[m.position - 1]!.estimated_page_count,
          m.extraction_job_id,
        ],
      );
    }
    await materializeBundleSource(db, bundleId, rawMembers);
    return { id: bundleId, reused: false };
  });

  return { ...(await readLibraryBundle(pool, createdId.id)), reused: createdId.reused };
}

// 新版组合恒以原文创建。列表按可供加载的版本筛选，期次在加载时固定一个整包结果。
const usableBundleRedaction = `SELECT red.id FROM ai_distill.library_redactions red
  JOIN ai_distill.library_jobs j ON j.id=red.redaction_job_id AND j.kind='redact' AND j.status='succeeded'
  WHERE red.package_id=lb.id AND red.revision_id=rev.id
    AND red.extraction_job_id=(rev.source_info->>'extraction_job_id')::uuid
    AND red.validation_report->>'usable_for_question'='true'
    AND red.validation_report->>'material_processing_mode'='aliases'
    AND ${redactionJobCurrentValidationSql('j')}`;

const bundleSourceJoin = `LEFT JOIN ai_distill.library_packages own ON own.bundle_id=lb.id
  LEFT JOIN ai_distill.library_revisions rev ON rev.id=own.current_revision_id
  LEFT JOIN LATERAL (${usableBundleRedaction} ORDER BY red.created_at DESC,red.id DESC LIMIT 1) ready ON true`;

const bundleFields = `lb.*, rev.id AS source_revision_id, rev.source_info->>'extraction_job_id' AS source_extraction_job_id,
  (SELECT j.execution_target FROM ai_distill.library_jobs j
    WHERE j.id=(rev.source_info->>'extraction_job_id')::uuid) AS execution_target,
  ready.id AS bundle_redaction_id,
  (SELECT job.status FROM ai_distill.library_jobs job WHERE job.revision_id=rev.id AND job.kind='redact'
    ORDER BY job.created_at DESC, job.id DESC LIMIT 1) AS redaction_status`;

export async function readLibraryBundle(db: Db, bundleId: string): Promise<MaterialBundleSummary> {
  const row = (
    await db.query(`SELECT ${bundleFields} FROM ai_distill.library_bundles lb ${bundleSourceJoin} WHERE lb.id=$1`, [bundleId])
  ).rows[0];
  if (!row) throw notFound('材料包组合不存在');
  const memberRows = (
    await db.query(
      `SELECT bm.*, lp.name AS package_name
       FROM ai_distill.library_bundle_members bm
       JOIN ai_distill.library_packages lp ON lp.id = bm.package_id
       WHERE bm.bundle_id = $1 ORDER BY bm.position ASC`,
      [bundleId],
    )
  ).rows;
  return mapBundleRow(row, memberRows);
}

function mapBundleRow(row: any, memberRows: any[]): MaterialBundleSummary {
  return {
    id: String(row.id),
    source_revision_id: row.source_revision_id ?? null,
    source_extraction_job_id: row.source_extraction_job_id ?? null,
    execution_target: row.execution_target ?? null,
    bundle_redaction_id: row.bundle_redaction_id ?? null,
    redaction_status: row.redaction_status ?? null,
    name: String(row.name),
    description: String(row.description ?? ''),
    tags: Array.isArray(row.tags) ? row.tags : [],
    material_mode: row.material_mode === 'original' ? 'original' : 'redacted',
    processing_mode: row.processing_mode === 'original' ? 'original' : 'aliases',
    template_key: String(row.template_key ?? 'custom'),
    blueprint: (row.blueprint && typeof row.blueprint === 'object' ? row.blueprint : {}) as MaterialBundleBlueprint,
    alias_overrides: Array.isArray(row.alias_overrides) ? row.alias_overrides : [],
    member_count: Number(row.member_count),
    estimated_page_count: row.estimated_page_count != null ? Number(row.estimated_page_count) : null,
    bundle_digest: String(row.bundle_digest),
    lock_version: Number(row.lock_version),
    deleted_at: row.deleted_at ? new Date(row.deleted_at).toISOString() : null,
    created_at: new Date(row.created_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString(),
    members: memberRows.map((m) => ({
      position: Number(m.position),
      package_id: String(m.package_id),
      package_name: String(m.package_name ?? ''),
      revision_id: String(m.revision_id),
      extraction_job_id: m.extraction_job_id ?? null,
      redaction_id: m.redaction_id ? String(m.redaction_id) : null,
      preparation_id: m.preparation_id ? String(m.preparation_id) : null,
      member_label: String(m.member_label ?? ''),
      member_role: String(m.member_role ?? ''),
      estimated_page_count: m.estimated_page_count != null ? Number(m.estimated_page_count) : null,
    })),
  };
}

export async function readLibraryBundles(
  pool: Pool,
  options: { q?: string; page?: number; page_size?: number; archived_only?: boolean; material_mode?: string; usage_project_id?: string } = {},
) {
  const available = (
    await pool.query("SELECT to_regclass('ai_distill.library_bundles') IS NOT NULL AS available").catch(() => ({ rows: [] }))
  ).rows[0]?.available === true;
  if (!available) return { items: [], page: 1, page_size: 30, total_count: 0 };

  const page = Math.max(1, Number(options.page ?? 1) || 1);
  const pageSize = Math.min(200, Math.max(1, Number(options.page_size ?? 30) || 30));
  const q = (options.q ?? '').trim();
  const mode = options.material_mode === 'original' || options.material_mode === 'redacted' ? options.material_mode : '';
  const archivedOnly = options.archived_only === true;

  const filtered = `FROM ai_distill.library_bundles lb ${bundleSourceJoin}
    WHERE ${options.usage_project_id ? 'lb.original_first AND rev.id IS NOT NULL AND' : ''} ($1::boolean AND lb.deleted_at IS NOT NULL OR NOT $1::boolean AND lb.deleted_at IS NULL)
      AND ($2::text='' OR lb.name ILIKE '%'||$2||'%' OR lb.description ILIKE '%'||$2||'%')
      AND ($3::text='' OR lb.material_mode=$3 OR ($3='redacted' AND ready.id IS NOT NULL))`;
  const totalRes = await pool.query(`SELECT count(*)::int AS total_count ${filtered}`, [archivedOnly,q,mode]);
  const rows = (
    await pool.query(
      `SELECT ${bundleFields} ${filtered}
       ORDER BY lb.created_at DESC, lb.id DESC LIMIT $4 OFFSET $5`,
      [archivedOnly, q, mode, pageSize, (page - 1) * pageSize],
    )
  ).rows;

  const bundleIds = rows.map((r) => r.id);
  const membersByBundle = new Map<string, any[]>();
  if (bundleIds.length) {
    const mRows = (
      await pool.query(
        `SELECT bm.*, lp.name AS package_name
         FROM ai_distill.library_bundle_members bm
         JOIN ai_distill.library_packages lp ON lp.id = bm.package_id
         WHERE bm.bundle_id = ANY($1::uuid[]) ORDER BY bm.bundle_id, bm.position ASC`,
        [bundleIds],
      )
    ).rows;
    for (const m of mRows) {
      const list = membersByBundle.get(String(m.bundle_id)) ?? [];
      list.push(m);
      membersByBundle.set(String(m.bundle_id), list);
    }
  }

  let usedPackageIds = new Set<string>();
  if (options.usage_project_id && bundleIds.length) {
    const grp = (
      await pool.query('SELECT project_group_id FROM ai_distill.projects WHERE id = $1 AND deleted_at IS NULL', [
        options.usage_project_id,
      ])
    ).rows[0]?.project_group_id;
    if (grp) {
      const allPkgIds = [...new Set([...membersByBundle.values()].flatMap((list) => list.map((m) => String(m.package_id))))];
      if (allPkgIds.length) {
        const usedRows = (
          await pool.query(
            'SELECT package_id, owner_phase_id FROM ai_distill.project_material_uses WHERE project_group_id = $1 AND package_id = ANY($2::uuid[])',
            [grp, allPkgIds],
          )
        ).rows;
        usedPackageIds = new Set(
          usedRows
            .filter((r) => String(r.owner_phase_id) !== options.usage_project_id)
            .map((r) => String(r.package_id)),
        );
      }
    }
  }

  return {
    items: rows.map((r) => {
      const mapped = mapBundleRow(r, membersByBundle.get(String(r.id)) ?? []);
      const conflictCount = mapped.members.filter((m) => usedPackageIds.has(m.package_id)).length;
      return {
        ...mapped,
        ...(options.usage_project_id ? { used_in_other_phase: conflictCount > 0, conflicting_member_count: conflictCount } : {}),
      };
    }),
    page,
    page_size: pageSize,
    total_count: Number(totalRes.rows[0]?.total_count ?? 0),
  };
}

export async function updateLibraryBundle(
  pool: Pool,
  bundleId: string,
  expectedVersion: number,
  rawBody: unknown,
): Promise<MaterialBundleSummary> {
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) throw badRequest('组合版本无效');
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) throw badRequest('更新参数须为 JSON 对象');
  const body = rawBody as Record<string, unknown>;
  const allowed = ['name', 'description', 'tags', 'template_key', 'blueprint'];
  if (Object.keys(body).some((k) => !allowed.includes(k))) throw badRequest('更新参数包含不支持的字段');

  await withTx(pool, async (db) => {
    const current = (
      await db.query('SELECT * FROM ai_distill.library_bundles WHERE id = $1 FOR UPDATE', [bundleId])
    ).rows[0];
    if (!current || current.deleted_at) throw notFound('材料包组合不存在或已归档');
    if (Number(current.lock_version) !== expectedVersion) throw conflict('材料包组合已更新，请刷新后重试');

    const members = (
      await db.query(
        'SELECT position, package_id, revision_id, extraction_job_id, redaction_id, preparation_id, member_label, member_role FROM ai_distill.library_bundle_members WHERE bundle_id = $1 ORDER BY position ASC',
        [bundleId],
      )
    ).rows;

    const name = body.name !== undefined ? String(body.name).trim() : String(current.name);
    if (!name || name.length > 200) throw badRequest('组合名称须为 1 至 200 字');
    const description = body.description !== undefined ? String(body.description).trim() : String(current.description ?? '');
    if (description.length > 4000) throw badRequest('组合说明最多 4000 字');
    const tags =
      body.tags !== undefined
        ? Array.isArray(body.tags)
          ? body.tags.map((t) => String(t ?? '').trim()).filter(Boolean)
          : (() => {
              throw badRequest('tags 须为数组');
            })()
        : (current.tags ?? []);
    const templateKey =
      body.template_key !== undefined ? String(body.template_key).trim() || 'custom' : String(current.template_key);
    let blueprint: MaterialBundleBlueprint = current.blueprint ?? {};
    const aliasOverrides: BundleAliasOverride[] = current.alias_overrides ?? [];
    try {
      if (body.blueprint !== undefined) blueprint = validateMaterialBundleBlueprint(body.blueprint);
    } catch (err) {
      throw badRequest(err instanceof Error ? err.message : '组合蓝图格式无效');
    }

    const nextDigest = computeBundleDigest({
      material_mode: current.material_mode,
      processing_mode: current.processing_mode,
      template_key: templateKey,
      blueprint,
      alias_overrides: aliasOverrides,
      members: members.map((m) => ({
        position: Number(m.position),
        package_id: String(m.package_id),
        revision_id: String(m.revision_id),
        ...(m.extraction_job_id ? {extraction_job_id: String(m.extraction_job_id)} : {}),
        redaction_id: m.redaction_id ? String(m.redaction_id) : null,
        preparation_id: m.preparation_id ? String(m.preparation_id) : null,
        member_label: String(m.member_label ?? ''),
        member_role: String(m.member_role ?? ''),
      })),
    });

    const updated = await db.query(
      `UPDATE ai_distill.library_bundles
       SET name = $3, description = $4, tags = $5, template_key = $6, blueprint = $7::jsonb,
           bundle_digest = $8, lock_version = lock_version + 1, updated_at = now()
       WHERE id = $1 AND lock_version = $2`,
      [
        bundleId,
        expectedVersion,
        name,
        description,
        tags,
        templateKey,
        JSON.stringify(blueprint),
        nextDigest,
      ],
    );
    if (!updated.rowCount) throw conflict('材料包组合版本冲突');
    if (current.original_first) {
      if (name.length > 180) throw badRequest('组合名称最多 180 字');
      await db.query(`UPDATE ai_distill.library_packages SET name=$2, description=$3, tags=$4,
          lock_version=lock_version+1, updated_at=now() WHERE bundle_id=$1`, [bundleId,name,description,tags]);
    }
  });

  return readLibraryBundle(pool, bundleId);
}

export async function archiveLibraryBundle(pool: Pool, bundleId: string, expectedVersion: number) {
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) throw badRequest('组合版本无效');
  return withTx(pool, async (db) => {
    const row = (await db.query('SELECT id, lock_version, deleted_at FROM ai_distill.library_bundles WHERE id = $1 FOR UPDATE', [bundleId])).rows[0];
    if (!row) throw notFound('材料包组合不存在');
    if (Number(row.lock_version) !== expectedVersion) throw conflict('材料包组合版本已变化');
    const activeLinks = await db.query(
      'SELECT 1 FROM ai_distill.project_library_bundles WHERE bundle_id = $1 AND removed_at IS NULL LIMIT 1',
      [bundleId],
    );
    if (activeLinks.rowCount) throw conflict('该材料包组合仍被期次加载使用中，请先从相关期次移除后再归档');
    await db.query('UPDATE ai_distill.library_packages SET deleted_at=now() WHERE bundle_id=$1', [bundleId]);
    const active = await db.query("SELECT 1 FROM ai_distill.library_jobs WHERE package_id=$1 AND status IN ('queued','running') LIMIT 1", [bundleId]);
    if (active.rowCount) throw conflict('组合仍有活动任务，结束后才能归档');
    const res = await db.query(
      'UPDATE ai_distill.library_bundles SET deleted_at = COALESCE(deleted_at, now()), lock_version = lock_version + 1, updated_at = now() WHERE id = $1 RETURNING id, deleted_at, lock_version',
      [bundleId],
    );
    return res.rows[0];
  });
}

export async function restoreLibraryBundle(pool: Pool, bundleId: string, expectedVersion: number) {
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) throw badRequest('组合版本无效');
  return withTx(pool, async (db) => {
    const row = (await db.query('SELECT id, lock_version FROM ai_distill.library_bundles WHERE id = $1 FOR UPDATE', [bundleId])).rows[0];
    if (!row) throw notFound('材料包组合不存在');
    if (Number(row.lock_version) !== expectedVersion) throw conflict('材料包组合版本已变化');
    await db.query('UPDATE ai_distill.library_packages SET deleted_at=NULL WHERE bundle_id=$1', [bundleId]);
    const res = await db.query(
      'UPDATE ai_distill.library_bundles SET deleted_at = NULL, lock_version = lock_version + 1, updated_at = now() WHERE id = $1 RETURNING id, deleted_at, lock_version',
      [bundleId],
    );
    return res.rows[0];
  });
}

/** 组包蓝图来自原文，只有枚举档位可自动带入化名题。 */
function redactedBundleBlueprint(blueprint: MaterialBundleBlueprint | undefined): MaterialBundleBlueprint {
  const level = blueprint?.target_level;
  return typeof level === 'string' && ['L3', 'L4', 'L4+', 'L4-C+', 'L5'].includes(level)
    ? { target_level: level } : {};
}

/** 读取期次已加载的【材料包组合】列表（含成员永久使用账状态与准入评估）。 */
export async function readLoadedLibraryBundles(
  pool: Pool,
  projectId: string,
  options: { includeRemoved?: boolean } = {},
): Promise<LoadedMaterialBundle[]> {
  const available = (
    await pool.query("SELECT to_regclass('ai_distill.project_library_bundles') IS NOT NULL AS available").catch(() => ({ rows: [] }))
  ).rows[0]?.available === true;
  if (!available) return [];

  const policy = await readProjectMaterialLoadPolicy(pool, projectId);
  const rows = (
    await pool.query(
      `SELECT plb.id, plb.project_id, plb.bundle_id, plb.position, plb.lock_version, plb.removed_at,
              plb.created_at, plb.updated_at,
              lb.name AS bundle_name, lb.description, plb.selected_redaction_id,
              CASE WHEN plb.selected_redaction_id IS NOT NULL THEN 'redacted' ELSE lb.material_mode END AS material_mode,
              CASE WHEN plb.selected_redaction_id IS NOT NULL THEN 'aliases' ELSE lb.processing_mode END AS processing_mode,
              lb.template_key, lb.blueprint, lb.member_count, lb.estimated_page_count, lb.original_first,
              rev.id AS source_revision_id,
              EXISTS (${usableBundleRedaction} AND red.id=plb.selected_redaction_id) AS selected_usable,
              CASE WHEN $3 AND lb.original_first THEN EXISTS (
                SELECT 1 FROM ai_distill.library_preparations prep
                JOIN ai_distill.library_jobs pj ON pj.id=prep.job_id AND pj.status='succeeded'
                WHERE prep.package_id=lb.id AND prep.revision_id=rev.id
                  AND prep.extraction_job_id=(rev.source_info->>'extraction_job_id')::uuid
                  AND prep.redaction_id IS NOT DISTINCT FROM plb.selected_redaction_id
                  AND prep.result->>'format'='material-preparation-v2'
                  AND CASE WHEN $4 THEN pj.input_snapshot->>'full_dossier'='true' OR NOT EXISTS (
                    SELECT 1 FROM jsonb_array_elements(prep.result->'documents') doc WHERE doc->>'visibility'='hidden'
                  ) ELSE prep.project_id=plb.project_id OR prep.project_id IS NULL END
              ) ELSE true END AS prepared
       FROM ai_distill.project_library_bundles plb
       JOIN ai_distill.library_bundles lb ON lb.id = plb.bundle_id
       LEFT JOIN ai_distill.library_packages own ON own.bundle_id=lb.id AND own.deleted_at IS NULL
       LEFT JOIN ai_distill.library_revisions rev ON rev.id=own.current_revision_id AND rev.state='ready'
       WHERE plb.project_id = $1 AND ($2::boolean OR plb.removed_at IS NULL) AND lb.deleted_at IS NULL
       ORDER BY plb.position ASC, plb.id ASC`,
      [projectId, options.includeRemoved === true, policy.require_prepared,
        policy.project_key === '豆包高经济价值' || policy.project_key === '豆包高经济价值-返修'],
    )
  ).rows;
  if (!rows.length) return [];

  const linkIds = rows.map((r) => r.id);
  const mRows = (
    await pool.query(
      `SELECT plbu.project_bundle_id, bm.position, bm.package_id, lp.name AS package_name,
              bm.revision_id, bm.extraction_job_id, bm.redaction_id, bm.preparation_id, bm.member_label, bm.member_role,
              bm.estimated_page_count, plbu.material_use_id, u.status AS usage_status
       FROM ai_distill.project_library_bundle_uses plbu
       JOIN ai_distill.library_bundle_members bm ON bm.bundle_id = plbu.bundle_id AND bm.package_id = plbu.package_id
       JOIN ai_distill.library_packages lp ON lp.id = bm.package_id
       JOIN ai_distill.project_material_uses u ON u.id = plbu.material_use_id
       WHERE plbu.project_bundle_id = ANY($1::uuid[])
       ORDER BY plbu.project_bundle_id, bm.position ASC`,
      [linkIds],
    )
  ).rows;

  const membersByLink = new Map<string, any[]>();
  for (const m of mRows) {
    const list = membersByLink.get(String(m.project_bundle_id)) ?? [];
    list.push(m);
    membersByLink.set(String(m.project_bundle_id), list);
  }

  return rows.map((row) => {
    const members = (membersByLink.get(String(row.id)) ?? []).map((m) => ({
      position: Number(m.position),
      package_id: String(m.package_id),
      package_name: String(m.package_name ?? ''),
      revision_id: String(m.revision_id),
      extraction_job_id: m.extraction_job_id ?? null,
      redaction_id: m.redaction_id ? String(m.redaction_id) : null,
      preparation_id: m.preparation_id ? String(m.preparation_id) : null,
      member_label: String(m.member_label ?? ''),
      member_role: String(m.member_role ?? ''),
      estimated_page_count: m.estimated_page_count != null ? Number(m.estimated_page_count) : null,
      material_use_id: String(m.material_use_id),
      usage_status: (m.usage_status === 'submitted' ? 'submitted' : 'in_use') as 'in_use' | 'submitted',
    }));
    const anySubmitted = members.some((m) => m.usage_status === 'submitted');
    let policyUsable = true;
    let blockReason: string | null = null;
    if (!policy.allow_bundle) {
      policyUsable = false;
      blockReason = 'bundle_disallowed';
    } else if (row.processing_mode !== policy.processing_mode) {
      policyUsable = false;
      blockReason = 'mode_mismatch';
    } else if (row.original_first && !row.source_revision_id) {
      policyUsable = false;
      blockReason = 'version_invalid';
    } else if (row.selected_redaction_id && !row.selected_usable) {
      policyUsable = false;
      blockReason = 'redaction_required';
    } else if (row.prepared === false) {
      policyUsable = false;
      blockReason = 'preparation_required';
    } else if (policy.min_estimated_pages !== null && row.estimated_page_count != null &&
               row.estimated_page_count < policy.min_estimated_pages) {
      policyUsable = false;
      blockReason = 'below_min_pages';
    }
    return {
      id: String(row.id),
      project_id: String(row.project_id),
      bundle_id: String(row.bundle_id),
      selected_redaction_id: row.selected_redaction_id ?? null,
      bundle_name: String(row.bundle_name),
      description: String(row.description ?? ''),
      material_mode: row.material_mode === 'original' ? 'original' : 'redacted',
      processing_mode: row.processing_mode === 'original' ? 'original' : 'aliases',
      template_key: String(row.template_key ?? 'custom'),
      // 建题对话框会预填场景和角色。原文组包时录入的自由文本没有经过整包化名。
      blueprint: row.original_first && row.selected_redaction_id
        ? redactedBundleBlueprint(row.blueprint)
        : (row.blueprint && typeof row.blueprint === 'object' ? row.blueprint : {}) as MaterialBundleBlueprint,
      member_count: Number(row.member_count),
      estimated_page_count: row.estimated_page_count != null ? Number(row.estimated_page_count) : null,
      position: Number(row.position),
      lock_version: Number(row.lock_version),
      removed_at: row.removed_at ? new Date(row.removed_at).toISOString() : null,
      policy_usable: policyUsable,
      policy_block_reason: blockReason,
      usage_status: anySubmitted ? 'submitted' : 'in_use',
      members,
      created_at: new Date(row.created_at).toISOString(),
      updated_at: new Date(row.updated_at).toISOString(),
    };
  });
}

/** 未传选版时加载最新可用整包，已加载时只能复核原选版，失效不得换版。 */
async function resolveBundleSelection(
  db: Pick<PoolClient,'query'>,
  projectId: string,
  bundle: {id:string; estimated_page_count:number|null},
  policy: ReturnType<typeof buildPolicyFromProjectRow>,
  pinned?: string | null,
) {
  if (pinned !== undefined && (policy.material_mode === 'redacted') !== Boolean(pinned)) {
    throw conflict('本期材料设置与加载时的组合版本不一致');
  }
  const row = (await db.query(
    `SELECT rev.id, rev.source_info,
       (${usableBundleRedaction} AND ($2::uuid IS NULL OR red.id=$2)
         ORDER BY red.created_at DESC,red.id DESC LIMIT 1) AS redaction_id
     FROM ai_distill.library_bundles lb
     JOIN ai_distill.library_packages p ON p.bundle_id=lb.id AND p.deleted_at IS NULL
     JOIN ai_distill.library_revisions rev ON rev.id=p.current_revision_id AND rev.state='ready'
     WHERE lb.id=$1`,
    [bundle.id, pinned ?? null],
  )).rows[0];
  if (!row?.source_info?.extraction_job_id) throw conflict('组合材料包原文版本不完整');
  const selection = {
    package_id: bundle.id,
    revision_id: String(row.id),
    extraction_job_id: String(row.source_info.extraction_job_id),
    redaction_id: policy.material_mode === 'redacted' ? row.redaction_id as string | null : null,
    redaction_processing_mode: policy.material_mode === 'redacted' ? 'aliases' : null,
    estimated_page_count: bundle.estimated_page_count,
  };
  if (policy.material_mode === 'redacted' && !selection.redaction_id) {
    throw conflict('缺少可用的整包化名结果，请先对组合材料包脱敏');
  }
  await assertSelectionMeetsLoadPolicy(db, projectId, policy, selection);
  return {...selection, files: row.source_info.files as Array<{file_id:string;source_file_id:string;member_position:number}>};
}

/** 将全局【材料包组合】加载进期次，按确定性锁序为全部成员包锁定 `project_material_uses` 永久占用。 */
export async function loadLibraryBundle(pool: Pool, projectId: string, bundleId: string) {
  const txResult = await withTx(pool, async (db) => {
    const bundle = (
      await db.query('SELECT * FROM ai_distill.library_bundles WHERE id = $1 FOR UPDATE', [bundleId])
    ).rows[0];
    if (!bundle || bundle.deleted_at) throw notFound('材料包组合不存在或已归档');

    const members = (
      await db.query(
        'SELECT * FROM ai_distill.library_bundle_members WHERE bundle_id = $1 ORDER BY position ASC',
        [bundleId],
      )
    ).rows;
    if (members.length < 2) throw conflict('材料包组合缺少有效成员包');

    // 按 package_id ASC 锁全部成员包 -> 锁主项目 -> 锁期次
    const sortedPkgIds = [...members.map((m) => String(m.package_id))].sort();
    const lockedPkgs = (
      await db.query(
        'SELECT id, name, deleted_at FROM ai_distill.library_packages WHERE id = ANY($1::uuid[]) ORDER BY id ASC FOR UPDATE',
        [sortedPkgIds],
      )
    ).rows;
    if (lockedPkgs.length !== sortedPkgIds.length || lockedPkgs.some((p) => p.deleted_at)) {
      throw conflict('组合内包含已归档或不存在的成员材料包');
    }

    await db.query(
      'SELECT g.id FROM ai_distill.project_groups g JOIN ai_distill.projects p ON p.project_group_id = g.id WHERE p.id = $1 FOR UPDATE OF g',
      [projectId],
    );
    const project = (
      await db.query(
        'SELECT id, name, parent_name, material_load_policy, material_backend, deleted_at, project_group_id, phase_name, phase_no FROM ai_distill.projects WHERE id = $1 FOR UPDATE',
        [projectId],
      )
    ).rows[0];
    if (!project || project.deleted_at) throw notFound('项目期次不存在');
    const step4Config = (
      await db.query('SELECT config FROM ai_distill.project_step_configs WHERE project_id = $1 AND ordinal = 4', [
        projectId,
      ])
    ).rows[0]?.config;
    const policy = buildPolicyFromProjectRow(project, step4Config);

    if (!policy.allow_bundle) {
      throw conflict(
        `当前项目（${policy.project_key ?? project.name}）准入规则禁止加载【材料包组合】；如需启用请先修改项目加载准入策略`,
      );
    }
    if (!bundle.original_first && bundle.processing_mode !== policy.processing_mode) {
      throw conflict(
        `组合包处理模式（${bundle.processing_mode}）与本期步骤4设置（${policy.processing_mode}）不一致`,
      );
    }

    // 幂等检查：若本期已有未移除的同 bundle 引用，直接复用返回
    const existingLink = (
      await db.query(
        'SELECT * FROM ai_distill.project_library_bundles WHERE project_id = $1 AND bundle_id = $2 AND removed_at IS NULL FOR UPDATE',
        [projectId, bundleId],
      )
    ).rows[0];
    if (existingLink) {
      if (bundle.original_first) await resolveBundleSelection(db, projectId, bundle, policy, existingLink.selected_redaction_id);
      return { ...existingLink, lock_version: Number(existingLink.lock_version), reused: true };
    }

    const removedLink = (
      await db.query(
        'SELECT id FROM ai_distill.project_library_bundles WHERE project_id = $1 AND bundle_id = $2 AND removed_at IS NOT NULL LIMIT 1',
        [projectId, bundleId],
      )
    ).rows[0];
    if (removedLink) {
      throw conflict('本期曾加载并移除过该材料包组合，请直接恢复原组合引用');
    }

    if (!bundle.original_first) throw conflict('历史组合仅保留既有引用，请从基础包原文重新组包后加载');
    const selection = await resolveBundleSelection(db, projectId, bundle, policy);

    // 按 package_id ASC 顺序逐个登记/核验主项目永久占用
    const membersSortedByPkg = [...members].sort((a, b) => String(a.package_id).localeCompare(String(b.package_id)));
    const useIdByPkg = new Map<string, string>();
    const signatures = new Map<string, string>();
    for (const m of membersSortedByPkg) {
      const pkgId = String(m.package_id);
      if (project.project_group_id) {
        const signature = await readPackageSignature(db, pkgId, String(m.revision_id));
        const historical = await indexLegacyMaterialUse(db, project, pkgId, signature);
        if (historical) {
          return {
            blocked_reason: `组合内的成员包已在${historical.phase_name || '历史期次'}使用，已登记原期占用，不能跨期重复使用`,
          };
        }
        signatures.set(pkgId, signature);
      }
    }
    // 历史补登可能提前返回并提交，核验全部完成后才新增本期占用。
    for (const [pkgId, signature] of signatures) {
      const use = await claimMaterialUse(db, project, pkgId, signature, {
        reason: `通过材料包组合「${bundle.name}」加载占用`,
      });
      useIdByPkg.set(pkgId, String(use.id));
    }

    const nextPos = Number(
      (
        await db.query(
          'SELECT COALESCE(max(position), 0) + 1 AS next_pos FROM ai_distill.project_library_bundles WHERE project_id = $1 AND removed_at IS NULL',
          [projectId],
        )
      ).rows[0]?.next_pos ?? 1,
    );
    const linkId = randomUUID();
    const inserted = (
      await db.query(
        `INSERT INTO ai_distill.project_library_bundles(id, project_id, bundle_id, position, selected_redaction_id)
         VALUES ($1, $2, $3, $4, $5) RETURNING *`,
        [linkId, projectId, bundleId, nextPos, selection.redaction_id],
      )
    ).rows[0];

    for (const m of membersSortedByPkg) {
      const pkgId = String(m.package_id);
      const useId = useIdByPkg.get(pkgId);
      if (useId) {
        await db.query(
          `INSERT INTO ai_distill.project_library_bundle_uses(project_bundle_id, bundle_id, package_id, material_use_id)
           VALUES ($1, $2, $3, $4)`,
          [linkId, bundleId, pkgId, useId],
        );
      }
    }
    return { ...inserted, lock_version: Number(inserted.lock_version), reused: false };
  });

  if ('blocked_reason' in txResult && typeof txResult.blocked_reason === 'string') {
    throw conflict(txResult.blocked_reason);
  }
  return txResult;
}

export async function removeLoadedLibraryBundle(pool: Pool, projectId: string, bundleLinkId: string, expectedVersion: number) {
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) throw badRequest('组合加载版本无效');
  return withTx(pool, async (db) => {
    const link = (
      await db.query(
        'SELECT * FROM ai_distill.project_library_bundles WHERE id = $1 AND project_id = $2 FOR UPDATE',
        [bundleLinkId, projectId],
      )
    ).rows[0];
    if (!link || link.removed_at) throw notFound('本期加载的材料包组合不存在');
    if (Number(link.lock_version) !== expectedVersion) throw conflict('组合加载关系已更新，请刷新后重试');
    const res = await db.query(
      `UPDATE ai_distill.project_library_bundles
       SET removed_at = now(), lock_version = lock_version + 1, updated_at = now()
       WHERE id = $1 AND project_id = $2 AND lock_version = $3 AND removed_at IS NULL
       RETURNING id, project_id, bundle_id, removed_at, lock_version`,
      [bundleLinkId, projectId, expectedVersion],
    );
    if (!res.rowCount) throw conflict('组合加载关系已更新，请刷新后重试');
    return res.rows[0];
  });
}

export async function restoreLoadedLibraryBundle(pool: Pool, projectId: string, bundleLinkId: string, expectedVersion: number) {
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) throw badRequest('组合加载版本无效');
  return withTx(pool, async (db) => {
    const identity = (
      await db.query('SELECT bundle_id FROM ai_distill.project_library_bundles WHERE id = $1 AND project_id = $2', [
        bundleLinkId,
        projectId,
      ])
    ).rows[0];
    if (!identity) throw notFound('原期次组合引用不存在');

    const bundle = (
      await db.query('SELECT * FROM ai_distill.library_bundles WHERE id = $1 FOR UPDATE', [identity.bundle_id])
    ).rows[0];
    if (!bundle || bundle.deleted_at) throw conflict('材料包组合已归档，无法恢复引用');

    const members = (
      await db.query('SELECT * FROM ai_distill.library_bundle_members WHERE bundle_id = $1 ORDER BY package_id ASC', [
        identity.bundle_id,
      ])
    ).rows;
    const sortedPkgIds = members.map((m) => String(m.package_id));
    await db.query('SELECT id FROM ai_distill.library_packages WHERE id = ANY($1::uuid[]) ORDER BY id ASC FOR UPDATE', [
      sortedPkgIds,
    ]);
    await db.query(
      'SELECT g.id FROM ai_distill.project_groups g JOIN ai_distill.projects p ON p.project_group_id = g.id WHERE p.id = $1 FOR UPDATE OF g',
      [projectId],
    );
    const project = (
      await db.query(
        'SELECT id, name, parent_name, material_load_policy, deleted_at, project_group_id FROM ai_distill.projects WHERE id = $1 FOR UPDATE',
        [projectId],
      )
    ).rows[0];
    if (!project || project.deleted_at) throw notFound('项目不存在');
    const step4Config = (
      await db.query('SELECT config FROM ai_distill.project_step_configs WHERE project_id = $1 AND ordinal = 4', [
        projectId,
      ])
    ).rows[0]?.config;
    const policy = buildPolicyFromProjectRow(project, step4Config);
    if (!policy.allow_bundle) throw conflict('当前项目准入策略禁止使用材料包组合');

    const link = (
      await db.query('SELECT * FROM ai_distill.project_library_bundles WHERE id = $1 AND project_id = $2 FOR UPDATE', [
        bundleLinkId,
        projectId,
      ])
    ).rows[0];
    if (Number(link.lock_version) !== expectedVersion) throw conflict('组合引用版本已变化，请刷新后重试');
    if (bundle.original_first) await resolveBundleSelection(db, projectId, bundle, policy, link.selected_redaction_id);

    const uses = (
      await db.query(
        'SELECT package_id, material_use_id FROM ai_distill.project_library_bundle_uses WHERE project_bundle_id = $1 ORDER BY package_id ASC',
        [bundleLinkId],
      )
    ).rows;
    for (const u of uses) {
      await assertMaterialUse(db, projectId, String(u.package_id), String(u.material_use_id));
    }

    const saved = await db.query(
      'UPDATE ai_distill.project_library_bundles SET removed_at = NULL, lock_version = lock_version + 1, updated_at = now() WHERE id = $1 AND project_id = $2 RETURNING *',
      [bundleLinkId, projectId],
    );
    return saved.rows[0];
  });
}

export interface ValidBundleQuestionInput {
  request_key: string;
  expected_link_version: number;
  copy_originals?: boolean;
  title: string;
  scenario?: string;
  role_perspective?: string;
  target_level?: 'L2' | 'L3' | 'L4' | 'L5';
  authoring_direction?: string;
  question_tags: string[];
}

export function validateBundleQuestionInput(raw: unknown, projectTags: unknown): ValidBundleQuestionInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw badRequest('组合建题参数无效');
  const input = raw as Record<string, unknown>;
  const allowed = [
    'request_key',
    'copy_originals',
    'expected_link_version',
    'title',
    'scenario',
    'role_perspective',
    'target_level',
    'authoring_direction',
    'question_tags',
  ];
  if (Object.keys(input).some((k) => !allowed.includes(k))) throw badRequest('组合建题包含未知字段');
  if (typeof input.request_key !== 'string' || !uuidPattern.test(input.request_key)) {
    throw badRequest('建题幂等标识 request_key 无效');
  }
  if (input.copy_originals !== undefined && typeof input.copy_originals !== 'boolean') {
    throw badRequest('copy_originals 须为布尔值');
  }
  if (!Number.isSafeInteger(input.expected_link_version) || Number(input.expected_link_version) < 1) {
    throw badRequest('expected_link_version 无效');
  }
  if (typeof input.title !== 'string' || !input.title.trim() || input.title.trim().length > 180) {
    throw badRequest('题目标题须为 1 至 180 字');
  }
  for (const [k, max, label] of [
    ['scenario', 2000, '场景'],
    ['role_perspective', 1000, '角色视角'],
    ['authoring_direction', 10000, '出题方向'],
  ] as const) {
    if (input[k] !== undefined && (typeof input[k] !== 'string' || String(input[k]).length > max)) {
      throw badRequest(`${label}长度无效`);
    }
  }
  if (input.target_level !== undefined && input.target_level !== null && !['L2', 'L3', 'L4', 'L5'].includes(String(input.target_level))) {
    throw badRequest('题目难度等级无效');
  }
  const tags = input.question_tags ?? [];
  if (!Array.isArray(tags) || tags.length > 50 || tags.some((t) => typeof t !== 'string' || !t.trim()) || new Set(tags).size !== tags.length) {
    throw badRequest('题目标签无效');
  }
  const allowedTags = Array.isArray(projectTags) ? new Set(projectTags.filter((t): t is string => typeof t === 'string')) : new Set<string>();
  if (tags.some((t) => !allowedTags.has(t))) throw badRequest('题目标签须属于当前项目');
  return {
    request_key: input.request_key,
    expected_link_version: Number(input.expected_link_version),
    ...(typeof input.copy_originals === 'boolean' ? { copy_originals: input.copy_originals } : {}),
    title: input.title.trim(),
    question_tags: tags as string[],
    ...(typeof input.scenario === 'string' && input.scenario.trim() ? { scenario: input.scenario } : {}),
    ...(typeof input.role_perspective === 'string' && input.role_perspective.trim() ? { role_perspective: input.role_perspective } : {}),
    ...(typeof input.target_level === 'string' ? { target_level: input.target_level as ValidBundleQuestionInput['target_level'] } : {}),
    ...(typeof input.authoring_direction === 'string' && input.authoring_direction.trim()
      ? { authoring_direction: input.authoring_direction }
      : {}),
  };
}

type BundleMemberSourceFile = {
  id: string;
  original_name: string;
  position: number;
  redaction_mode: 'model' | 'declared_redacted';
  source_sha256: string;
  source_size_bytes: number;
  source_content_type: string;
  source_storage_path: string;
  source_storage_target: string;
  document_content: string;
  document_blob_sha256: string;
  document_sha256: string;
  document_issues: unknown;
};

type FrozenBundleMember = {
  position: number;
  package_id: string;
  package_name: string;
  revision_id: string;
  extraction_job_id: string;
  redaction_id: string | null;
  member_label: string;
  member_role: string;
  estimated_page_count: number | null;
  markdown: string;
  markdown_sha256: string;
  parsed_index: any;
  material_scope?: {
    preparation_id: string;
    result: import('../../shared/material-preparation-result').MaterialPreparationResult;
  };
  files: BundleMemberSourceFile[];
};

async function readAndVerifyBundleSources(
  db: Pick<PoolClient, 'query'>,
  projectId: string,
  bundleLinkId: string,
  bundleId: string,
  input: ValidBundleQuestionInput,
  locked: boolean,
) {
  const bundle = (
    await db.query(`SELECT * FROM ai_distill.library_bundles WHERE id = $1${locked ? ' FOR UPDATE' : ''}`, [bundleId])
  ).rows[0];
  if (!bundle || bundle.deleted_at) throw conflict('材料包组合不存在或已归档，不能建题');

  const memberRows = (
    await db.query(
      'SELECT * FROM ai_distill.library_bundle_members WHERE bundle_id = $1 ORDER BY position ASC',
      [bundleId],
    )
  ).rows;
  if (memberRows.length < 2) throw conflict('材料包组合缺少有效成员');

  const sortedPkgIds = [...memberRows.map((m) => String(m.package_id))].sort();
  const pkgRows = (
    await db.query(
      `SELECT id, name, deleted_at FROM ai_distill.library_packages WHERE id = ANY($1::uuid[]) ORDER BY id ASC${locked ? ' FOR UPDATE' : ''}`,
      [sortedPkgIds],
    )
  ).rows;
  if (pkgRows.length !== sortedPkgIds.length || pkgRows.some((p) => p.deleted_at)) {
    throw conflict('组合内存在已归档的成员材料包，不能建题');
  }
  const pkgNameById = new Map(pkgRows.map((p) => [String(p.id), String(p.name)]));

  if (locked) {
    await db.query(
      'SELECT g.id FROM ai_distill.project_groups g JOIN ai_distill.projects p ON p.project_group_id = g.id WHERE p.id = $1 FOR UPDATE OF g',
      [projectId],
    );
  }
  const project = (
    await db.query(
      `SELECT id, name, parent_name, material_load_policy, material_backend, question_tags, deleted_at, project_group_id
       FROM ai_distill.projects WHERE id = $1${locked ? ' FOR UPDATE' : ''}`,
      [projectId],
    )
  ).rows[0];
  if (!project || project.deleted_at) throw notFound('项目期次不存在');

  const step4Config = (
    await db.query('SELECT config FROM ai_distill.project_step_configs WHERE project_id = $1 AND ordinal = 4', [
      projectId,
    ])
  ).rows[0]?.config;
  const policy = buildPolicyFromProjectRow(project, step4Config);
  if (!policy.allow_bundle) throw conflict('当前项目准入规则禁止使用材料包组合建题');
  if (!bundle.original_first && bundle.processing_mode !== policy.processing_mode) {
    throw conflict('材料包组合处理模式与本期步骤4设置不一致');
  }

  const link = (
    await db.query(
      `SELECT * FROM ai_distill.project_library_bundles WHERE id = $1 AND project_id = $2${locked ? ' FOR UPDATE' : ''}`,
      [bundleLinkId, projectId],
    )
  ).rows[0];
  if (!link || link.removed_at || link.bundle_id !== bundleId) {
    throw conflict('本期材料包组合加载关系已移除或不存在');
  }
  if (Number(link.lock_version) !== input.expected_link_version) {
    throw conflict('材料包组合加载版本已更新，请刷新后重试');
  }

  const selection = bundle.original_first
    ? await resolveBundleSelection(db, projectId, bundle, policy, link.selected_redaction_id)
    : null;
  if (selection) {
    bundle.material_mode = policy.material_mode;
    bundle.processing_mode = policy.processing_mode;
    bundle.bundle_redaction_id = selection.redaction_id;
    bundle.source_revision_id = selection.revision_id;
    bundle.source_extraction_job_id = selection.extraction_job_id;
  }

  // 一包一题策略复核（跨单包与组合包成员统一互查）
  const activeQuestion = (
    await db.query(
      `SELECT q.workflow_id FROM ai_distill.question_library_sources q
       JOIN ai_distill.workflows w ON w.id = q.workflow_id
       WHERE q.project_id = $1 AND w.deleted_at IS NULL
         AND (q.package_id = ANY($2::uuid[])
              OR q.bundle_id = $3
              OR EXISTS (
                SELECT 1 FROM ai_distill.library_bundle_members bm
                WHERE bm.bundle_id = q.bundle_id AND bm.package_id = ANY($2::uuid[])
              ))
       LIMIT 1`,
      [projectId, sortedPkgIds, bundleId],
    )
  ).rows[0];
  const projectIssue = projectStepPolicies.materialQuestion.execute(
    resolveStepProjectKey({ parent_name: project.parent_name, name: project.name }),
    { project, active: Boolean(activeQuestion) },
  );
  if (projectIssue) throw conflict(projectIssue);

  if (locked && project.project_group_id) {
    const uses = (
      await db.query(
        'SELECT package_id, material_use_id FROM ai_distill.project_library_bundle_uses WHERE project_bundle_id = $1 ORDER BY package_id ASC',
        [bundleLinkId],
      )
    ).rows;
    if (uses.length !== sortedPkgIds.length) throw conflict('组合包成员使用账记录不完整');
    for (const u of uses) {
      await assertMaterialUse(db, projectId, String(u.package_id), String(u.material_use_id));
    }
  }

  if (locked) {
    return { bundle, policy, members: [] as FrozenBundleMember[] };
  }

  const overrides: BundleAliasOverride[] = Array.isArray(bundle.alias_overrides) ? bundle.alias_overrides : [];
  const frozenMembers: FrozenBundleMember[] = [];
  const volumes = selection ? await readBundleVolumes(db, selection, projectId) : undefined;

  for (const m of memberRows) {
    const pos = Number(m.position);
    const pkgId = String(m.package_id);
    const revId = String(m.revision_id);
    const redId = m.redaction_id ? String(m.redaction_id) : null;
    const pkgName = pkgNameById.get(pkgId) ?? '';

    if (selection || bundle.material_mode === 'original') {
      const volume = volumes?.get(pos);
      if (selection && !volume) throw conflict('整包索引与成员数量不一致');
      const ext = (
        await db.query(
          `SELECT e.id, r.file_count FROM ai_distill.library_revisions r
           JOIN ai_distill.library_jobs e ON e.revision_id = r.id AND e.kind = 'extract' AND e.status = 'succeeded'
           WHERE r.id = $1 AND r.package_id = $2 AND r.state = 'ready'
             AND ($3::uuid IS NULL OR e.id=$3)
           ORDER BY e.finished_at DESC, e.id DESC LIMIT 1`,
          [revId, pkgId, m.extraction_job_id ?? null],
        )
      ).rows[0];
      if (!ext) throw conflict(`成员包「${pkgName}」缺少成功提取结果`);
      const files = (
        await db.query(
          `SELECT f.id, f.original_name, f.position, f.redaction_mode, source.sha256 AS source_sha256,
                  source.size_bytes AS source_size_bytes, source.content_type AS source_content_type,
                  source.storage_path AS source_storage_path, source.storage_target AS source_storage_target,
                  doc.text_content AS document_content, doc.sha256 AS document_blob_sha256,
                  d.text_sha256 AS document_sha256, d.issues AS document_issues
           FROM ai_distill.library_files f
           JOIN ai_distill.library_blobs source ON source.id = f.blob_id
           JOIN ai_distill.library_documents d ON d.revision_id = f.revision_id AND d.file_id = f.id AND d.extraction_job_id = $2
           JOIN ai_distill.library_blobs doc ON doc.id = d.document_blob_id
           WHERE f.revision_id = $1 ORDER BY f.position`,
          [revId, ext.id],
        )
      ).rows as BundleMemberSourceFile[];
      if (!files.length || files.length !== Number(ext.file_count)) {
        throw conflict(`成员包「${pkgName}」提取文件数不完整`);
      }
      const indexMaterials: any[] = [];
      const mdParts: string[] = [];
      const usableChecks: Array<{ issues: unknown; pages: Array<{ text: string }> }> = [];
      for (const f of files) {
        const doc = JSON.parse(f.document_content);
        usableChecks.push({ issues: f.document_issues, pages: doc.pages });
        const txt = doc.pages.map((p: any) => String(p.text ?? '')).filter(Boolean).join('\n\n');
        mdParts.push(txt.trim() ? `# ${f.original_name}\n\n${txt}` : `# ${f.original_name}`);
        indexMaterials.push({ material_id: f.id, markdown: txt, document: doc });
      }
      assertLibraryExtractionUsable(usableChecks);
      const md = selection?.redaction_id ? volume!.markdown : mdParts.join('\n\n---\n\n');
      const prep = selection ? undefined : await findMatchingPreparation(
        db,
        { package_id: pkgId, revision_id: revId, redaction_id: null, extraction_job_id: String(ext.id) },
        projectId,
      );
      if (policy.require_prepared && !prep && !volume?.material_scope) {
        throw conflict(`本期准入要求完成材料整理，成员包「${pkgName}」尚未整理`);
      }
      frozenMembers.push({
        position: pos,
        package_id: pkgId,
        package_name: pkgName,
        revision_id: revId,
        extraction_job_id: String(ext.id),
        redaction_id: null,
        member_label: String(m.member_label ?? ''),
        member_role: String(m.member_role ?? ''),
        estimated_page_count: m.estimated_page_count != null ? Number(m.estimated_page_count) : null,
        markdown: md,
        markdown_sha256: hash(md),
        parsed_index: selection?.redaction_id ? volume!.parsed_index : { format: 'source-index-v1', materials: indexMaterials },
        ...(volume?.material_scope ? {material_scope: volume.material_scope} : {}),
        ...(prep ? { material_scope: { preparation_id: prep.id, result: prep.result } } : {}),
        files,
      });
    } else {
      const red = (
        await db.query(
          `SELECT r.id, r.extraction_job_id, r.validation_report,
                  m.text_content AS markdown, m.sha256 AS markdown_sha256,
                  i.text_content AS redacted_index, i.sha256 AS index_sha256
           FROM ai_distill.library_redactions r
           JOIN ai_distill.library_blobs m ON m.id = r.markdown_blob_id
           JOIN ai_distill.library_blobs i ON i.id = r.index_blob_id
           JOIN ai_distill.library_jobs j ON j.id = r.redaction_job_id AND j.kind = 'redact' AND j.status = 'succeeded'
           WHERE r.id = $1 AND r.package_id = $2 AND r.revision_id = $3 AND ${redactionJobCurrentValidationSql('j')}`,
          [redId, pkgId, revId],
        )
      ).rows[0];
      if (!red || red.validation_report?.usable_for_question !== true) {
        throw conflict(`成员包「${pkgName}」脱敏结果不可用`);
      }
      const files = (
        await db.query(
          `SELECT f.id, f.original_name, f.position, f.redaction_mode, source.sha256 AS source_sha256,
                  source.size_bytes AS source_size_bytes, source.content_type AS source_content_type,
                  source.storage_path AS source_storage_path, source.storage_target AS source_storage_target,
                  doc.text_content AS document_content, doc.sha256 AS document_blob_sha256,
                  d.text_sha256 AS document_sha256, d.issues AS document_issues
           FROM ai_distill.library_files f
           JOIN ai_distill.library_blobs source ON source.id = f.blob_id
           JOIN ai_distill.library_documents d ON d.revision_id = f.revision_id AND d.file_id = f.id AND d.extraction_job_id = $2
           JOIN ai_distill.library_blobs doc ON doc.id = d.document_blob_id
           WHERE f.revision_id = $1 ORDER BY f.position`,
          [revId, red.extraction_job_id],
        )
      ).rows as BundleMemberSourceFile[];
      const usableChecks = files.map((f) => ({ issues: f.document_issues, pages: JSON.parse(f.document_content).pages }));
      assertLibraryExtractionUsable(usableChecks);

      const prep = await findMatchingPreparation(
        db,
        { package_id: pkgId, revision_id: revId, redaction_id: redId, extraction_job_id: String(red.extraction_job_id) },
        projectId,
      );
      if (policy.require_prepared && !prep) {
        throw conflict(`本期准入要求完成材料整理，成员包「${pkgName}」尚未整理`);
      }

      const memberOverrides = overrides
        .filter((ov) => ov.member_position === pos)
        .map((ov) => ({ before: ov.before, after: ov.after }));
      const rawParsedIndex = JSON.parse(String(red.redacted_index));
      const transformed = memberOverrides.length
        ? applyBundleAliasOverridesToMember({
            redactedIndex: rawParsedIndex,
            preparationResult: prep?.result,
            overrides: memberOverrides,
            sha256Hex: hash,
          })
        : {
            markdown: String(red.markdown),
            redactedIndex: rawParsedIndex,
            ...(prep ? { preparationResult: prep.result } : {}),
          };

      frozenMembers.push({
        position: pos,
        package_id: pkgId,
        package_name: pkgName,
        revision_id: revId,
        extraction_job_id: String(red.extraction_job_id),
        redaction_id: redId,
        member_label: String(m.member_label ?? ''),
        member_role: String(m.member_role ?? ''),
        estimated_page_count: m.estimated_page_count != null ? Number(m.estimated_page_count) : null,
        markdown: transformed.markdown,
        markdown_sha256: hash(transformed.markdown),
        parsed_index: transformed.redactedIndex,
        ...(prep && transformed.preparationResult
          ? { material_scope: { preparation_id: prep.id, result: transformed.preparationResult } }
          : {}),
        files,
      });
    }
  }

  return { bundle, policy, members: frozenMembers };
}

/** 从已加载到本期次的【材料包组合】创建题目（冻结 `version: 4` 多成员独立附件快照）。 */
export async function createLibraryBundleQuestion(
  pool: Pool,
  storageRoot: string,
  projectId: string,
  bundleLinkId: string,
  rawValue: unknown,
) {
  const linkRow = (
    await pool.query('SELECT bundle_id FROM ai_distill.project_library_bundles WHERE id = $1 AND project_id = $2', [
      bundleLinkId,
      projectId,
    ])
  ).rows[0];
  if (!linkRow) throw notFound('本期加载的材料包组合不存在');
  const bundleId = String(linkRow.bundle_id);

  const projectTags = (
    await pool.query('SELECT question_tags FROM ai_distill.projects WHERE id = $1 AND deleted_at IS NULL', [projectId])
  ).rows[0]?.question_tags;
  const input = validateBundleQuestionInput(rawValue, projectTags);
  const requestDigest = hash(
    canonicalJson({
      version: 4,
      project_id: projectId,
      project_bundle_id: bundleLinkId,
      bundle_id: bundleId,
      copy_originals: input.copy_originals ?? null,
      title: input.title,
      scenario: input.scenario ?? null,
      role_perspective: input.role_perspective ?? null,
      target_level: input.target_level ?? null,
      authoring_direction: input.authoring_direction ?? null,
      question_tags: input.question_tags,
    }),
  );

  const prior = (
    await pool.query(
      'SELECT workflow_id, request_digest, source_digest, snapshot_digest FROM ai_distill.question_library_sources WHERE project_id = $1 AND request_key = $2',
      [projectId, input.request_key],
    )
  ).rows[0];
  if (prior) return libraryQuestionReplay(prior, requestDigest);

  const preloaded = await readAndVerifyBundleSources(pool, projectId, bundleLinkId, bundleId, input, false);
  const materialMode: QuestionMaterialMode = preloaded.bundle.material_mode === 'original' ? 'original' : 'redacted';
  const processingMode: NewMaterialProcessingMode =
    preloaded.bundle.processing_mode === 'original' ? 'original' : 'aliases';
  if (input.copy_originals === false && materialMode !== 'redacted') {
    throw conflict('原文来源组合建题须复制原件；仅脱敏组合支持不复制原件');
  }
  const copyOriginals = input.copy_originals ?? (materialMode === 'original');
  const wholeRedaction = materialMode === 'redacted' && preloaded.bundle.original_first;
  const bundleName = wholeRedaction ? '组合材料' : String(preloaded.bundle.name);

  const questionId = randomUUID();
  const overviewMarkdownArtifactId = randomUUID();
  const indexArtifactId = randomUUID();
  const directory = join(resolve(storageRoot), questionId);
  let commitAttempted = false;

  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const copiedFiles: Array<{
      member_position: number;
      package_id: string;
      revision_id: string;
      file: BundleMemberSourceFile;
      materialId: string;
      sourceArtifactId: string | null;
      pagesArtifactId: string;
      sourcePath: string;
      pagesPath: string;
      sourceDocumentBytes: Buffer;
    }> = [];
    const memberMarkdownEntries: Array<{
      position: number;
      artifact_id: string;
      sha256: string;
      size_bytes: number;
      storage_path: string;
      content: string;
      package_id: string;
      revision_id: string;
      redaction_id: string | null;
      member_label: string;
      member_role: string;
      estimated_page_count: number | null;
      source_names: string[];
      document_titles: string[];
      material_scope?: FrozenBundleMember['material_scope'];
    }> = [];

    const combinedMaterials: any[] = [];
    const combinedPages: any[] = [];
    const combinedPreparedDocs: any[] = [];

    let globalFilePos = 0;
    for (const member of preloaded.members) {
      const idMap = new Map<string, string>();
      for (const file of member.files) {
        globalFilePos += 1;
        const materialId = randomUUID();
        const sourceArtifactId = copyOriginals ? randomUUID() : null;
        const pagesArtifactId = randomUUID();
        const sourcePath = `${questionId}/${materialId}.source`;
        const pagesPath = `${questionId}/${materialId}.extracted.json`;
        const sourceDocumentBytes = Buffer.from(file.document_content);
        if (copyOriginals) {
          if (file.source_storage_target !== 'local') {
            throw conflict('成员包原件位于另一节点，当前环境尚未接入跨节点传输');
          }
          const bytes = await readLibraryBlob(storageRoot, file.source_storage_path, file.source_sha256);
          if (bytes.byteLength !== Number(file.source_size_bytes)) {
            throw conflict('成员包原件大小与来源清单不一致');
          }
          await writeFile(join(directory, `${materialId}.source`), bytes, { mode: 0o600, flag: 'wx' });
        }
        await writeFile(join(directory, `${materialId}.extracted.json`), sourceDocumentBytes, {
          mode: 0o600,
          flag: 'wx',
        });
        idMap.set(file.id, materialId);
        copiedFiles.push({
          member_position: member.position,
          package_id: member.package_id,
          revision_id: member.revision_id,
          file: { ...file, position: globalFilePos },
          materialId,
          sourceArtifactId,
          pagesArtifactId,
          sourcePath,
          pagesPath,
          sourceDocumentBytes,
        });
      }

      const memberIdx = structuredClone(member.parsed_index);
      const remapId = (oldId: string) => {
        const next = idMap.get(oldId);
        if (!next) throw conflict('组合包索引引用了不存在的附件');
        return next;
      };
      const docTitles: string[] = [];

      if (materialMode === 'original') {
        for (const item of memberIdx.materials ?? []) {
          item.material_id = remapId(item.material_id);
          item.member_position = member.position;
          combinedMaterials.push(item);
        }
        for (const f of member.files) docTitles.push(f.original_name);
      } else {
        for (const item of memberIdx.materials ?? []) {
          item.material_id = remapId(item.material_id);
          item.member_position = member.position;
          combinedMaterials.push(item);
        }
        for (const p of memberIdx.pages ?? []) {
          p.material_id = remapId(p.material_id);
          p.member_position = member.position;
          combinedPages.push(p);
        }
        const memberUnits = preparationUnits(memberIdx);
        for (const u of memberUnits) docTitles.push(u.title);

        if (Array.isArray(memberIdx.prepared_documents) && memberIdx.prepared_documents.length) {
          for (const doc of memberIdx.prepared_documents) {
            const namespacedId = `m${member.position}_${doc.id}`;
            combinedPreparedDocs.push({
              ...doc,
              id: namespacedId,
              member_position: member.position,
              ...(Array.isArray(doc.segments)
                ? {
                    segments: doc.segments.map((seg: any) => ({
                      ...seg,
                      file_id: remapId(seg.file_id),
                    })),
                  }
                : {}),
            });
          }
          if (member.material_scope) {
            const docIdMap = new Map<string, string>(
              memberIdx.prepared_documents.map((d: any) => [String(d.id), `m${member.position}_${d.id}`]),
            );
            member.material_scope.result = {
              ...member.material_scope.result,
              documents: member.material_scope.result.documents.map((d) => ({
                ...d,
                id: docIdMap.get(d.id) ?? `m${member.position}_${d.id}`,
              })),
              combinations: member.material_scope.result.combinations.map((c) => ({
                ...c,
                document_ids: c.document_ids.map((id) => docIdMap.get(id) ?? `m${member.position}_${id}`),
              })),
            };
          }
        } else {
          // 成员无显式 prepared_documents 时由其独立文书单元补齐，防止跨成员导出时半包短路丢失第 2..K 个成员
          for (const unit of memberUnits) {
            const unitText = unit.pages.map((p) => documentBlocksToText(p.blocks)).join('\n\n');
            combinedPreparedDocs.push({
              id: `m${member.position}_${unit.id}`,
              title: unit.title,
              text: unitText,
              member_position: member.position,
              document: { format: 'redacted-structure-v1' as const, pages: unit.pages },
            });
          }
        }
      }

      const visibleTitles = member.material_scope
        ? member.material_scope.result.documents.filter(doc => doc.visibility !== 'hidden').map(doc => doc.title)
        : docTitles;
      const memberArtId = randomUUID();
      const memberRelPath = `${questionId}/member_${member.position}_${materialMode === 'original' ? 'source' : 'redacted'}.md`;
      await writeFile(join(resolve(storageRoot), memberRelPath), member.markdown, { mode: 0o600, flag: 'wx' });
      memberMarkdownEntries.push({
        position: member.position,
        artifact_id: memberArtId,
        sha256: member.markdown_sha256,
        size_bytes: Buffer.byteLength(member.markdown),
        storage_path: memberRelPath,
        content: member.markdown,
        package_id: member.package_id,
        revision_id: member.revision_id,
        redaction_id: member.redaction_id,
        member_label: wholeRedaction || !member.member_label ? `第${member.position}组独立业务材料` : member.member_label,
        member_role: wholeRedaction ? '' : member.member_role,
        estimated_page_count: member.estimated_page_count,
        source_names: wholeRedaction || member.material_scope
          ? visibleTitles : member.files.map((f) => f.original_name),
        document_titles: visibleTitles,
        ...(member.material_scope ? { material_scope: member.material_scope } : {}),
      });
    }

    const overviewMarkdown = memberMarkdownEntries
      .map((m, idx) => `# 附件${idx + 1}（${m.member_label}）\n\n${m.content}`)
      .join('\n\n===\n\n');
    const overviewMarkdownSha = hash(overviewMarkdown);
    const overviewMarkdownPath = `${questionId}/${materialMode === 'original' ? 'source' : 'redacted'}_markdown.md`;
    await writeFile(join(resolve(storageRoot), overviewMarkdownPath), overviewMarkdown, { mode: 0o600, flag: 'wx' });

    const combinedIndexObj =
      materialMode === 'original'
        ? { format: 'source-index-v1', materials: combinedMaterials }
        : {
            format: 'redacted-index-v2',
            redacted_sha256: overviewMarkdownSha,
            materials: combinedMaterials,
            pages: combinedPages,
            prepared_documents: combinedPreparedDocs,
          };
    const indexText = JSON.stringify(combinedIndexObj);
    const indexSha = hash(indexText);
    const indexPath = `${questionId}/${materialMode === 'original' ? 'source' : 'redacted'}_index.json`;
    await writeFile(join(resolve(storageRoot), indexPath), indexText, { mode: 0o600, flag: 'wx' });

    const markdownKind = materialMode === 'original' ? 'source_markdown' : 'redacted_markdown';
    const indexKind = materialMode === 'original' ? 'source_index' : 'redacted_index';

    const manifest = {
      version: 4,
      origin: {
        kind: 'library_v1',
        material_processing_mode: processingMode,
        material_mode: materialMode,
        bundle_id: bundleId,
        bundle_name: bundleName,
        ...(preloaded.bundle.original_first ? {
          bundle_redaction_id: preloaded.bundle.bundle_redaction_id,
          bundle_revision_id: preloaded.bundle.source_revision_id,
          bundle_extraction_job_id: preloaded.bundle.source_extraction_job_id,
        } : {}),
        package_id: null,
        revision_id: null,
        redaction_id: null,
        source_digest: String(preloaded.bundle.bundle_digest),
      },
      bundle: {
        id: bundleId,
        name: bundleName,
        template_key: wholeRedaction && !MATERIAL_BUNDLE_TEMPLATES.some(t => t.key === preloaded.bundle.template_key)
          ? 'custom' : String(preloaded.bundle.template_key ?? 'custom'),
        estimated_page_count:
          preloaded.bundle.estimated_page_count != null ? Number(preloaded.bundle.estimated_page_count) : null,
        blueprint: wholeRedaction ? redactedBundleBlueprint(preloaded.bundle.blueprint) : preloaded.bundle.blueprint ?? {},
        members: memberMarkdownEntries.map((m) => ({
          position: m.position,
          package_id: m.package_id,
          revision_id: m.revision_id,
          redaction_id: m.redaction_id,
          member_label: m.member_label,
          member_role: m.member_role,
          estimated_page_count: m.estimated_page_count,
          document_titles: m.document_titles,
        })),
      },
      member_markdowns: memberMarkdownEntries.map((m) => ({
        position: m.position,
        artifact_id: m.artifact_id,
        sha256: m.sha256,
        kind: markdownKind,
        package_id: m.package_id,
        revision_id: m.revision_id,
        redaction_id: m.redaction_id,
        source_names: m.source_names,
        ...(m.material_scope ? { material_scope: m.material_scope } : {}),
      })),
      files: copiedFiles.map((item) => ({
        library_file_id: item.file.id,
        package_id: item.package_id,
        revision_id: item.revision_id,
        member_position: item.member_position,
        material_id: item.materialId,
        source_sha256: item.file.source_sha256,
        document_sha256: item.file.document_sha256,
        ...(item.sourceArtifactId ? { source_artifact_id: item.sourceArtifactId } : { original_copy: 'omitted' }),
        pages_artifact_id: item.pagesArtifactId,
        position: item.file.position,
        original_name: item.file.original_name,
      })),
      material_markdown: {
        artifact_id: overviewMarkdownArtifactId,
        sha256: overviewMarkdownSha,
        kind: markdownKind,
      },
      material_index: {
        artifact_id: indexArtifactId,
        sha256: indexSha,
        kind: indexKind,
      },
    };

    const snapshotDigest = hash(canonicalJson(manifest));
    const sourceManifest = memberMarkdownEntries.map((m, idx) => ({
      name: `附件${idx + 1}`,
      path: m.storage_path,
      size: m.size_bytes,
      sha256: m.sha256,
    }));

    const result = await withTx(
      pool,
      async (db) => {
        const verified = await readAndVerifyBundleSources(db, projectId, bundleLinkId, bundleId, input, true);
        if (String(verified.bundle.bundle_digest) !== String(preloaded.bundle.bundle_digest)) {
          throw conflict('材料包组合内容在复制期间发生变化，请重新建题');
        }
        const existing = (
          await db.query(
            'SELECT workflow_id, request_digest, source_digest, snapshot_digest FROM ai_distill.question_library_sources WHERE project_id = $1 AND request_key = $2',
            [projectId, input.request_key],
          )
        ).rows[0];
        if (existing) return libraryQuestionReplay(existing, requestDigest);

        await db.query(
          `INSERT INTO ai_distill.workflows(
             id, project_id, request_id, title, source_manifest, workflow_kind,
             scenario, role_perspective, target_level, question_tags, authoring_direction
           ) VALUES ($1,$2,$3,$4,$5::jsonb,'question',$6,$7,$8,$9,$10)`,
          [
            questionId,
            projectId,
            randomUUID(),
            input.title,
            JSON.stringify(sourceManifest),
            input.scenario ?? null,
            input.role_perspective ?? null,
            input.target_level ?? null,
            input.question_tags,
            input.authoring_direction ?? null,
          ],
        );

        for (const item of copiedFiles) {
          await db.query(
            `INSERT INTO ai_distill.materials(
               id, workflow_id, original_name, storage_path, sha256, size_bytes,
               content_type, processing_status, redaction_mode
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
            [
              item.materialId,
              questionId,
              item.file.original_name,
              item.sourcePath,
              item.file.source_sha256,
              item.file.source_size_bytes,
              item.file.source_content_type,
              materialMode === 'original' ? 'text_extracted' : 'redacted',
              item.file.redaction_mode,
            ],
          );
          await db.query(
            `INSERT INTO ai_distill.artifacts(id, workflow_id, material_id, attempt_id, kind, storage_path, sha256, size_bytes, content)
             VALUES ($1,$2,$3,NULL,'private_extracted_pages',$4,$5,$6,$7)`,
            [
              item.pagesArtifactId,
              questionId,
              item.materialId,
              item.pagesPath,
              item.file.document_blob_sha256,
              item.sourceDocumentBytes.byteLength,
              item.sourceDocumentBytes.toString('utf8'),
            ],
          );
          if (item.sourceArtifactId) {
            await db.query(
              `INSERT INTO ai_distill.artifacts(id, workflow_id, material_id, attempt_id, kind, storage_path, sha256, size_bytes)
               VALUES ($1,$2,$3,NULL,'source_document',$4,$5,$6)`,
              [
                item.sourceArtifactId,
                questionId,
                item.materialId,
                item.sourcePath,
                item.file.source_sha256,
                item.file.source_size_bytes,
              ],
            );
          }
        }

        for (const m of memberMarkdownEntries) {
          await db.query(
            `INSERT INTO ai_distill.artifacts(id, workflow_id, material_id, attempt_id, kind, storage_path, sha256, size_bytes, content)
             VALUES ($1,$2,NULL,NULL,$3,$4,$5,$6,$7)`,
            [m.artifact_id, questionId, markdownKind, m.storage_path, m.sha256, m.size_bytes, m.content],
          );
        }
        await db.query(
          `INSERT INTO ai_distill.artifacts(id, workflow_id, material_id, attempt_id, kind, storage_path, sha256, size_bytes, content)
           VALUES ($1,$2,NULL,NULL,$3,$4,$5,$6,$7)`,
          [
            overviewMarkdownArtifactId,
            questionId,
            markdownKind,
            overviewMarkdownPath,
            overviewMarkdownSha,
            Buffer.byteLength(overviewMarkdown),
            overviewMarkdown,
          ],
        );
        await db.query(
          `INSERT INTO ai_distill.artifacts(id, workflow_id, material_id, attempt_id, kind, storage_path, sha256, size_bytes, content)
           VALUES ($1,$2,NULL,NULL,$3,$4,$5,$6,$7)`,
          [
            indexArtifactId,
            questionId,
            indexKind,
            indexPath,
            indexSha,
            Buffer.byteLength(indexText),
            indexText,
          ],
        );

        await db.query(
          `INSERT INTO ai_distill.question_library_sources(
             workflow_id, project_id, project_material_id, package_id, revision_id, redaction_id,
             bundle_id, project_bundle_id, material_mode, source_digest, snapshot_manifest,
             snapshot_digest, markdown_artifact_id, index_artifact_id, request_key, request_digest
           ) VALUES ($1,$2,NULL,NULL,NULL,NULL,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12)`,
          [
            questionId,
            projectId,
            bundleId,
            bundleLinkId,
            materialMode,
            String(preloaded.bundle.bundle_digest),
            JSON.stringify(manifest),
            snapshotDigest,
            overviewMarkdownArtifactId,
            indexArtifactId,
            input.request_key,
            requestDigest,
          ],
        );

        for (const step of STEP_REGISTRY.filter((s) => s.ordinal >= 4 && s.ordinal <= 8)) {
          await db.query(
            `INSERT INTO ai_distill.steps(workflow_id, ordinal, name, status, implemented, step_key, display_position, enabled)
             VALUES ($1,$2,$3,'waiting',$4,$5,$6,$4)`,
            [questionId, step.ordinal, step.name, step.defaultEnabled, step.key, step.position],
          );
        }

        return {
          id: questionId,
          reused: false,
          source_digest: String(preloaded.bundle.bundle_digest),
          snapshot_digest: snapshotDigest,
        };
      },
      () => {
        commitAttempted = true;
      },
    );
    if (result.reused) await rm(directory, { recursive: true, force: true });
    return result;
  } catch (err) {
    if (!commitAttempted) {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    }
    throw err;
  }
}
