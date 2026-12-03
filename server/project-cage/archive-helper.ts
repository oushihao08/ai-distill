/**
 * 职责：跨项目笼（ALE / 初牛等）第 8 步归档准备共用底座：
 * - `loadVerifiedArchiveAttachments()`：校验题目冻结附件快照（支持共享材料库 `library_v1` 原文/脱敏/整理分册/原件二进制直通与历史 `artifacts` 模式），安全装填 `DeliveryInput['attachments']`。
 * - `resolveVerifiedCagedStagedTaskDir()`：逐段执行路径安全校验、`lstat` 符号链接拦截、`realpath` 存储根越界拦截、`.source-digest.json` 题目版本摘要核对及整棵暂存目录树零符号链接递归审计。
 * 边界：只读核验已冻结的业务快照与沙盒内受管目录，不修改数据库，不暴露任何供应商或数据库凭证。
 */
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { HTTPException } from 'hono/http-exception';
import { canonicalJson } from '../../shared/workflow-config';
import { readCurrentRedactionForDocx, readOriginalFilesForDelivery } from '../materials/redacted-docx-export';
import type { DeliveryInput, ProjectArchiveContext } from '../publishing/project-delivery';
import { readQuestionMaterials } from '../question-materials';

const sha256Hex = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

export function archiveConflict(reason_code: string, message: string): HTTPException & { reason_code: string } {
  return Object.assign(new HTTPException(409, { message }), { reason_code });
}

export function assertSafeArchivePathSegment(segment: string, label: string, projectLabel: string): void {
  if (
    !segment ||
    segment === '.' ||
    segment === '..' ||
    segment.includes('/') ||
    segment.includes('\\') ||
    /[\x00-\x1f\x7f]/.test(segment)
  ) {
    throw archiveConflict('publication_staged_path_invalid', `${projectLabel} 暂存路径段不安全(${label})`);
  }
}

export async function assertNoSymlinksUnderStagedTree(
  dirPath: string,
  realStorageRoot: string,
  realStagedTaskDir: string,
  projectLabel: string,
): Promise<void> {
  const entries = await readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const abs = join(dirPath, entry.name);
    const st = await lstat(abs);
    if (st.isSymbolicLink()) {
      throw archiveConflict('publication_staged_symlink_forbidden', `${projectLabel} 暂存目录内禁止包含符号链接`);
    }
    const actual = await realpath(abs);
    if (
      !actual.startsWith(`${realStorageRoot}${sep}`) ||
      (actual !== realStagedTaskDir && !actual.startsWith(`${realStagedTaskDir}${sep}`))
    ) {
      throw archiveConflict('publication_staged_path_escape', `${projectLabel} 暂存目录内存在越界路径`);
    }
    if (st.isDirectory()) {
      await assertNoSymlinksUnderStagedTree(abs, realStorageRoot, realStagedTaskDir, projectLabel);
    } else if (!st.isFile()) {
      throw archiveConflict('publication_staged_path_invalid', `${projectLabel} 暂存目录内包含非常规文件`);
    }
  }
}

export interface LoadVerifiedArchiveAttachmentsOptions {
  projectLabel: string;
  /** 初牛仅在 `manifest?.origin?.raw_passthrough === true` 时透传原件二进制；ALE 在原文未整理模式下亦支持原件透传 */
  requireExplicitRawPassthroughFlag?: boolean;
}

export async function loadVerifiedArchiveAttachments(
  input: DeliveryInput,
  context: ProjectArchiveContext,
  options: LoadVerifiedArchiveAttachmentsOptions,
): Promise<DeliveryInput['attachments']> {
  const { pool, workflowId, storageRoot: root, frozen } = context;
  const { projectLabel } = options;
  const ids = input.question.attachment_ids;
  if (!Array.isArray(ids) || !ids.length || !Array.isArray(frozen?.materials)) {
    throw archiveConflict('publication_attachment_snapshot_incomplete', `${projectLabel} 出题附件快照不完整`);
  }

  if (frozen.material_origin?.kind === 'library_v1') {
    const source = await readQuestionMaterials(pool, workflowId).catch(() => {
      throw archiveConflict('publication_library_source_invalid', `${projectLabel} 材料库来源快照或正文校验失败`);
    });
    if (
      canonicalJson(source.origin) !== canonicalJson(frozen.material_origin) ||
      JSON.stringify(ids) !== JSON.stringify(source.attachments.map((item) => item.id))
    ) {
      throw archiveConflict('publication_library_attachment_mismatch', `${projectLabel} 冻结附件与当前题目版本不一致`);
    }

    const materialMode = frozen.material_origin.material_mode ?? 'redacted';
    const modelAttachments = source.model_attachments?.length ? source.model_attachments : source.attachments;
    const fallbackStructured =
      source.attachments.length === 1 && !modelAttachments[0]?.prepared_documents
        ? await readCurrentRedactionForDocx(pool, workflowId).catch(() => undefined)
        : undefined;
    const fallbackPreparedDocs =
      fallbackStructured && 'prepared_documents' in fallbackStructured && Array.isArray(fallbackStructured.prepared_documents)
        ? fallbackStructured.prepared_documents
        : undefined;
    const hasOrganizedDocs = Boolean(
      source.material_scope ||
        materialMode === 'redacted' ||
        source.attachments.some((a) => a.prepared_documents?.length) ||
        fallbackPreparedDocs?.length,
    );
    let originalFiles: DeliveryInput['attachments'][number]['original_files'];

    const canCheckOriginals = options.requireExplicitRawPassthroughFlag
      ? materialMode === 'original' && !fallbackStructured?.selected_materials
      : materialMode === 'original' && !hasOrganizedDocs && !fallbackStructured?.selected_materials;

    if (canCheckOriginals) {
      const manifest = (
        await pool.query('SELECT snapshot_manifest FROM ai_distill.question_library_sources WHERE workflow_id=$1', [
          workflowId,
        ])
      ).rows[0]?.snapshot_manifest;
      const manifestAllowed = options.requireExplicitRawPassthroughFlag
        ? manifest?.origin?.raw_passthrough === true && Array.isArray(manifest?.files)
        : Array.isArray(manifest?.files);
      const expected = manifestAllowed
        ? manifest.files.map((file: any) => ({
            material_id: String(file.material_id),
            original_name: String(file.original_name),
            sha256: String(file.source_sha256),
          }))
        : [];
      if (expected.length) {
        const originals = await readOriginalFilesForDelivery(pool, workflowId, root, expected).catch(() => undefined);
        if (originals?.length) {
          originalFiles = originals.map((file) => ({
            name: file.name,
            sha256: file.sha256,
            content_base64: Buffer.from(file.bytes).toString('base64'),
          }));
        }
      }
    }

    return source.attachments.map((att, idx) => {
      const perAttDocs = modelAttachments[idx]?.prepared_documents ?? att.prepared_documents ?? fallbackPreparedDocs;
      const includePrepared = options.requireExplicitRawPassthroughFlag
        ? Boolean(perAttDocs)
        : Boolean(hasOrganizedDocs && perAttDocs);
      return {
        id: att.id,
        sha256: att.sha256,
        name: `材料-${String(idx + 1).padStart(3, '0')}.md`,
        text: att.content,
        ...(modelAttachments[idx]
          ? {
              model_name: `附件${idx + 1}.docx`,
              model_sha256: modelAttachments[idx]!.sha256,
              model_text: modelAttachments[idx]!.content,
            }
          : {}),
        material_mode: materialMode,
        ...(includePrepared && perAttDocs ? { prepared_documents: perAttDocs } : {}),
        ...(idx === 0 && originalFiles ? { original_files: originalFiles } : {}),
      };
    });
  }

  const rows = (
    await pool.query(
      'SELECT ar.id,ar.storage_path,ar.sha256,ar.content FROM ai_distill.artifacts ar WHERE ar.workflow_id=$1 AND ar.id=ANY($2::uuid[])',
      [workflowId, ids],
    )
  ).rows;
  const base = await realpath(resolve(root));
  return Promise.all(
    ids.map(async (id: string, idx: number) => {
      const row = rows.find((r: any) => r.id === id);
      if (!row) throw archiveConflict('publication_attachment_missing', `${projectLabel} 归档缺少对应附件`);
      let bytes: Uint8Array;
      if (typeof row.content === 'string') bytes = new TextEncoder().encode(row.content);
      else {
        if (isAbsolute(row.storage_path) || String(row.storage_path).includes('\\')) {
          throw archiveConflict('publication_material_path_invalid', `${projectLabel} 材料路径无效`);
        }
        const p = await realpath(join(base, row.storage_path));
        if (!p.startsWith(`${base}/`)) throw archiveConflict('publication_material_path_invalid', `${projectLabel} 材料路径越界`);
        bytes = new Uint8Array(await readFile(p));
      }
      if (sha256Hex(bytes) !== row.sha256) {
        throw archiveConflict('publication_material_hash_mismatch', `${projectLabel} 材料摘要不匹配`);
      }
      return {
        id,
        sha256: row.sha256,
        name: `材料-${String(idx + 1).padStart(3, '0')}.md`,
        text: new TextDecoder('utf-8', { fatal: true }).decode(bytes),
        material_mode: 'redacted' as const,
      };
    }),
  );
}

export interface VerifiedCagedStagedTaskDir {
  taskId: string;
  realStorageRoot: string;
  realStagedTaskDir: string;
  verifiedSourceDigest?: string;
}

export async function resolveVerifiedCagedStagedTaskDir(params: {
  projectKey: string;
  projectLabel: string;
  workflowId: string;
  taskId: string;
  storageRoot: string;
  currentSourceDigest?: string;
  /** 是否同时兼容旧版 `staged/<taskId>` 路径（ALE 保留兼容，默认仅匹配 `staged/tasks/<taskId>`） */
  allowDirectStagedTaskSubdir?: boolean;
}): Promise<VerifiedCagedStagedTaskDir | null> {
  const { projectKey, projectLabel, workflowId, taskId, storageRoot, currentSourceDigest } = params;
  assertSafeArchivePathSegment(String(workflowId || ''), 'workflow_id', projectLabel);
  assertSafeArchivePathSegment(taskId, 'task_id', projectLabel);
  assertSafeArchivePathSegment(projectKey, 'project_key', projectLabel);

  let realStorageRoot: string;
  try {
    realStorageRoot = await realpath(resolve(storageRoot));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }

  const candidateSegmentLists: string[][] = [[workflowId, 'custom-steps', projectKey, 'staged', 'tasks', taskId]];
  if (params.allowDirectStagedTaskSubdir) {
    candidateSegmentLists.push([workflowId, 'custom-steps', projectKey, 'staged', taskId]);
  }

  let current: string | null = null;
  for (const segments of candidateSegmentLists) {
    let cursor = realStorageRoot;
    let matchedAll = true;
    for (const [idx, seg] of segments.entries()) {
      assertSafeArchivePathSegment(seg, `segment_${idx}`, projectLabel);
      const next = join(cursor, seg);
      let st: Awaited<ReturnType<typeof lstat>>;
      try {
        st = await lstat(next);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          matchedAll = false;
          break;
        }
        throw err;
      }
      if (st.isSymbolicLink()) {
        throw archiveConflict('publication_staged_symlink_forbidden', `${projectLabel} 暂存路径禁止包含符号链接`);
      }
      if (!st.isDirectory()) {
        if (idx === segments.length - 1) {
          throw archiveConflict('publication_staged_path_invalid', `${projectLabel} 暂存任务路径不是有效目录`);
        }
        matchedAll = false;
        break;
      }
      cursor = next;
    }
    if (matchedAll) {
      current = cursor;
      break;
    }
  }
  if (!current) return null;

  const realStagedTaskDir = await realpath(current);
  const relToStorage = relative(realStorageRoot, realStagedTaskDir);
  if (
    !relToStorage ||
    relToStorage === '..' ||
    relToStorage.startsWith(`..${sep}`) ||
    isAbsolute(relToStorage) ||
    !realStagedTaskDir.startsWith(`${realStorageRoot}${sep}`) ||
    realStagedTaskDir !== current
  ) {
    throw archiveConflict('publication_staged_path_escape', `${projectLabel} 暂存目录越出存储根目录`);
  }

  let verifiedSourceDigest: string | undefined;
  const stagedDigestPath = join(realStorageRoot, workflowId, 'custom-steps', projectKey, 'staged', '.source-digest.json');
  const stDigest = await lstat(stagedDigestPath).catch(() => null);
  if (stDigest) {
    if (stDigest.isSymbolicLink()) {
      throw archiveConflict('publication_staged_symlink_forbidden', `${projectLabel} 暂存摘要文件禁止为符号链接`);
    }
    if (stDigest.isFile()) {
      try {
        const parsedDigest = JSON.parse(await readFile(stagedDigestPath, 'utf8'));
        const recordedDigest = typeof parsedDigest?.source_digest === 'string' ? parsedDigest.source_digest.trim() : '';
        const expectedDigest = typeof currentSourceDigest === 'string' ? currentSourceDigest.trim() : '';
        if (recordedDigest && expectedDigest && recordedDigest !== expectedDigest) {
          return null;
        }
        if (recordedDigest && recordedDigest === expectedDigest) {
          verifiedSourceDigest = recordedDigest;
        }
      } catch {
        return null;
      }
    }
  }

  await assertNoSymlinksUnderStagedTree(realStagedTaskDir, realStorageRoot, realStagedTaskDir, projectLabel);
  return {
    taskId,
    realStorageRoot,
    realStagedTaskDir,
    verifiedSourceDigest,
  };
}
