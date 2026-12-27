/**
 * 职责：materializeBundleSource 在组包事务内冻结各卷原文，建立独立的整包脱敏来源。
 * 调用方已锁定成员包并插入组合和成员。本模块复用不可变原件、提取正文，不读成员脱敏、不复制文件或派任务。
 */
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { HTTPException } from 'hono/http-exception';
import { hash } from './execution-shared';
import { assertLibraryExtractionUsable } from './jobs';
import { buildDefaultProcessingSettings, buildLibraryManifest } from './service';

interface BundleSourceMember {
  position: number;
  package_id: string;
  revision_id: string;
  extraction_job_id: string;
}

interface SourceFile {
  member_position: number;
  file_count: number;
  source_file_id: string;
  source_document_id: string;
  original_name: string;
  position: number;
  redaction_mode: 'model' | 'declared_redacted';
  declared_elsewhere: boolean;
  sha256: string;
  size_bytes: string;
  storage_target: 'local' | 'server';
  page_count: number;
  issues: unknown;
}

const conflict = (message: string) => new HTTPException(409, { message });

export async function materializeBundleSource(
  db: PoolClient,
  bundleId: string,
  members: readonly BundleSourceMember[],
) {
  // 只投影原文身份。按组合及包内顺序一次读清单，完整性以每个冻结版本的 file_count 对账。
  const sources = members.map(({ position, package_id, revision_id, extraction_job_id }) =>
    ({ position, package_id, revision_id, extraction_job_id }));
  const { rows } = await db.query<SourceFile>(
    `SELECT m.position AS member_position, r.file_count, f.id AS source_file_id, d.id AS source_document_id,
            f.original_name, f.position, f.redaction_mode, b.sha256, b.size_bytes, b.storage_target,
            d.page_count, d.issues, ai_distill.has_redacted_declaration(f.blob_id) AS declared_elsewhere
       FROM jsonb_to_recordset($1::jsonb) AS m(position integer, package_id uuid, revision_id uuid, extraction_job_id uuid)
       JOIN ai_distill.library_bundle_members bm ON bm.bundle_id=$2 AND bm.position=m.position
         AND bm.package_id=m.package_id AND bm.revision_id=m.revision_id AND bm.extraction_job_id=m.extraction_job_id
         AND bm.redaction_id IS NULL AND bm.preparation_id IS NULL
       JOIN ai_distill.library_packages p ON p.id=m.package_id AND p.deleted_at IS NULL AND p.bundle_id IS NULL
       JOIN ai_distill.library_revisions r ON r.id=m.revision_id AND r.id=p.current_revision_id AND r.package_id=p.id AND r.state='ready'
       JOIN ai_distill.library_jobs j ON j.id=m.extraction_job_id AND j.revision_id=r.id AND j.package_id=p.id
         AND j.kind='extract' AND j.status='succeeded'
         AND ai_distill.is_document_extraction(j.id)
       JOIN ai_distill.library_files f ON f.revision_id=r.id
       JOIN ai_distill.library_blobs b ON b.id=f.blob_id AND b.storage_kind='file'
       JOIN ai_distill.library_documents d ON d.file_id=f.id AND d.revision_id=r.id
         AND d.extraction_job_id=j.id AND d.source_sha256=b.sha256
       ORDER BY m.position, f.position`,
    [JSON.stringify(sources), bundleId],
  );
  for (const member of sources) {
    const files = rows.filter(row => row.member_position === member.position);
    if (!files.length || files.length !== files[0]!.file_count) {
      throw conflict(`第 ${member.position} 卷须使用基础包的完整成功提取版本，原件直通导览不能组包`);
    }
    if (files.some(file => file.redaction_mode !== 'model' || file.declared_elsewhere)) {
      throw conflict(`第 ${member.position} 卷含声明已脱敏的原件，不能用于原文组包`);
    }
  }
  assertLibraryExtractionUsable(rows);
  const target = rows[0]!.storage_target;
  if (rows.some(row => row.storage_target !== target)) throw conflict('组合包原件须位于同一执行端');

  const revisionId = randomUUID();
  const extractionId = randomUUID();
  const files = rows.map((row, i) => ({
    member_position: row.member_position,
    source_file_id: row.source_file_id,
    source_document_id: row.source_document_id,
    file_id: randomUUID(),
    position: i + 1,
    original_name: `附件${row.member_position}-${row.position}-${row.original_name.split('/').at(-1)}`,
    sha256: row.sha256,
    size_bytes: Number(row.size_bytes),
    redaction_mode: row.redaction_mode,
  }));
  const manifest = buildLibraryManifest(files);
  const sourceInfo = {
    kind: 'bundle', bundle_id: bundleId, extraction_job_id: extractionId, members: sources,
    files: files.map(({ member_position, source_file_id, file_id }) => ({ member_position, source_file_id, file_id })),
  };
  const settings = await buildDefaultProcessingSettings(db);
  await db.query(
    `INSERT INTO ai_distill.library_packages(id,bundle_id,name,description,tags,processing_settings)
     SELECT id,id,left(name,180),description,tags,$2::jsonb FROM ai_distill.library_bundles WHERE id=$1`,
    [bundleId, JSON.stringify(settings)],
  );
  await db.query(
    `INSERT INTO ai_distill.library_revisions(id,package_id,manifest_sha256,file_count,source_info,request_key,request_digest)
     VALUES($1,$2,$3,$4,$5::jsonb,$6,$7)`,
    [revisionId, bundleId, manifest.sha256, files.length, JSON.stringify(sourceInfo), randomUUID(), hash(sourceInfo)],
  );
  const fileData = JSON.stringify(files);
  await db.query(
    `INSERT INTO ai_distill.library_files(id,revision_id,blob_id,original_name,position,redaction_mode,image_review_required)
     SELECT x.file_id,$1,f.blob_id,x.original_name,x.position,f.redaction_mode,f.image_review_required
       FROM jsonb_to_recordset($2::jsonb) AS x(file_id uuid,source_file_id uuid,original_name text,position integer)
       JOIN ai_distill.library_files f ON f.id=x.source_file_id ORDER BY x.position`,
    [revisionId, fileData],
  );

  // 与导入流程共用封版、完整提取约束。这两个内部任务只登记已实际复用的成果。
  const config = { protocol: 'bundle-source-v1' };
  const snapshot = { manifest_sha256: manifest.sha256, members: sources, files };
  const summary = { file_count: files.length, page_count: rows.reduce((sum, row) => sum + row.page_count, 0) };
  await db.query(
    `INSERT INTO ai_distill.library_jobs(id,package_id,revision_id,kind,status,request_key,input_digest,
       input_snapshot,config_digest,config_snapshot,executor_kind,execution_target,result_summary,finished_at)
     SELECT j.id,$1,$2,j.kind,'succeeded',gen_random_uuid(),$3,$4::jsonb,$5,$6::jsonb,'internal',$7,$8::jsonb,now()
       FROM (VALUES (gen_random_uuid(),'intake'), ($9::uuid,'extract')) AS j(id,kind)`,
    [bundleId, revisionId, hash(snapshot), JSON.stringify(snapshot), hash(config), JSON.stringify(config),
      target, JSON.stringify(summary), extractionId],
  );
  await db.query(
    `INSERT INTO ai_distill.library_documents(id,revision_id,file_id,extraction_job_id,document_blob_id,
       source_sha256,text_sha256,page_count,issues)
     SELECT gen_random_uuid(),$1,x.file_id,$2,d.document_blob_id,d.source_sha256,d.text_sha256,d.page_count,d.issues
       FROM jsonb_to_recordset($3::jsonb) AS x(file_id uuid,source_document_id uuid)
       JOIN ai_distill.library_documents d ON d.id=x.source_document_id`,
    [revisionId, extractionId, fileData],
  );
  await db.query("UPDATE ai_distill.library_revisions SET state='ready',sealed_at=now() WHERE id=$1", [revisionId]);
  await db.query('UPDATE ai_distill.library_packages SET current_revision_id=$2 WHERE id=$1', [bundleId, revisionId]);
  return { package_id: bundleId, revision_id: revisionId, extraction_job_id: extractionId };
}
