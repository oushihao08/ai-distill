/**
 * 职责：通用交付前/交付期工作流材料 PDF 导出服务（默认按脱敏分类文书逐份导出 `<文书名>.pdf`，无 15MB 分册；显式 `combined: true` 合并为单文件 `案卷材料.pdf`；`image` 分册已废弃，仅保留显式参数兼容）。
 * 主要公开入口：`exportCurrentMaterialPdf()`。
 * 使用场景：工作流只要具备已核验的可用材料（共享材料库原文/脱敏/整理或传统第 9 步脱敏完成），无需等待出题、评分、达标或第 8 步归档即可调用，供交付前审阅、容器/数据室前置验证、CLI 导出及交付复用。不修改工作流步骤状态。
 */
import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { HTTPException } from 'hono/http-exception';
import type { Pool } from 'pg';
import { materialDocxLayout } from '../lifecycle/material-docx';
import {
  buildDeterministicPreparedDocumentPdfs,
  buildDeterministicPreparedHybridPdfVolumes,
} from '../project-cage/deterministic-materials';
import {
  COMBINED_MATERIAL_PDF_STEM,
  MaterialPdfRenderError,
  renderMaterialImagePdfAttachments,
} from './material-pdf-render';
import {
  exportCurrentMaterialDocx,
  questionResultDirectory,
  readCurrentRedactionForDocx,
  sourceVolumeSections,
  resolveWorkflowExportQuestionLabel,
} from './redacted-docx-export';

export type MaterialPdfExportMode = 'image' | 'hybrid';

export interface MaterialPdfExportArtifact {
  filename: string;
  sha256: string;
  size_bytes: number;
  page_count?: number;
  scan_pages?: number[];
}

export interface ExportCurrentMaterialPdfResult {
  mode: MaterialPdfExportMode;
  combined: boolean;
  reused: boolean;
  archive_path: string;
  manifest_filename: string;
  artifacts: MaterialPdfExportArtifact[];
  files: Array<{ filename: string; bytes: Buffer; sha256: string }>;
}

const sha256Hex = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex');
const u8 = (buf: Uint8Array | Buffer): Uint8Array => new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);

function isBeneath(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function atomicWriteVerifiedFile(targetPath: string, bytes: Uint8Array, expectedSha256: string): Promise<boolean> {
  try {
    const st = await lstat(targetPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new HTTPException(409, { message: '附件库 PDF 目标不是普通文件' });
    }
    const prev = await readFile(targetPath);
    if (sha256Hex(u8(prev)) === expectedSha256) {
      return true;
    }
  } catch (err) {
    if (!(err && typeof err === 'object' && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT')) {
      throw err;
    }
  }
  const tmp = join(dirname(targetPath), `.${basename(targetPath)}.${randomUUID()}.tmp`);
  try {
    await writeFile(tmp, bytes, { mode: 0o600, flag: 'wx' });
    await rename(tmp, targetPath);
    return false;
  } finally {
    await rm(tmp, { force: true }).catch(() => {});
  }
}

export interface ExportCurrentMaterialPdfOptions {
  mode?: MaterialPdfExportMode;
  combined?: boolean;
  /** 仅供测试替身覆盖底层图像 PDF 转换器 */
  imagePdfConverter?: (
    files: ReadonlyArray<{ bytes: Uint8Array }>,
    scopeId: string,
    storageRoot: string,
  ) => Promise<Buffer[]>;
  /** 仅供测试替身覆盖合册混合 PDF 缓存目录 */
  hybridCacheDir?: string;
}

export async function exportCurrentMaterialPdf(
  pool: Pool,
  workflowId: string,
  storageRoot: string,
  projectExportsRoot: string,
  options: ExportCurrentMaterialPdfOptions = {},
): Promise<ExportCurrentMaterialPdfResult> {
  const mode: MaterialPdfExportMode = options.mode ?? 'hybrid';
  const combined = options.combined === true;

  if (mode === 'image') {
    const docxExport = await exportCurrentMaterialDocx(
      pool,
      workflowId,
      storageRoot,
      projectExportsRoot,
      undefined,
      combined ? { deliveryLayout: 'combined' } : {},
    );
    const docxInputs = docxExport.files.map((file) => ({
      bytes: u8(file.bytes),
      filename: combined ? `${COMBINED_MATERIAL_PDF_STEM}.docx` : file.filename,
    }));

    let rendered: Awaited<ReturnType<typeof renderMaterialImagePdfAttachments>>;
    try {
      rendered = await renderMaterialImagePdfAttachments(docxInputs, workflowId, storageRoot, {
        ...(options.imagePdfConverter ? { converter: options.imagePdfConverter } : {}),
      });
    } catch (err) {
      if (err instanceof MaterialPdfRenderError) {
        throw Object.assign(new HTTPException(502, { message: err.message }), { reason_code: err.reason_code });
      }
      throw err;
    }

    const exportRootReal = await realpath(resolve(projectExportsRoot));
    const resultDir = resolve(exportRootReal, docxExport.archive_path, '成果');
    if (!isBeneath(exportRootReal, resultDir)) {
      throw new HTTPException(409, { message: '附件库 PDF 导出目录越界' });
    }

    let allDiskReused = rendered.reused;
    const artifacts: MaterialPdfExportArtifact[] = [];
    const files: Array<{ filename: string; bytes: Buffer; sha256: string }> = [];

    for (const item of rendered.items) {
      const targetPath = join(resultDir, item.name);
      if (!isBeneath(resultDir, targetPath)) {
        throw new HTTPException(409, { message: '附件库 PDF 文件名越界' });
      }
      const diskReused = await atomicWriteVerifiedFile(targetPath, u8(item.bytes), item.sha256);
      if (!diskReused) allDiskReused = false;
      artifacts.push({
        filename: item.name,
        sha256: item.sha256,
        size_bytes: item.bytes.byteLength,
      });
      files.push({
        filename: item.name,
        bytes: item.bytes,
        sha256: item.sha256,
      });
    }

    const manifestFilename = combined ? 'material-combined-pdf-manifest.json' : 'material-pdf-manifest.json';
    const manifestObj = {
      format: 'material-pdf-manifest-v1',
      mode: 'image',
      combined,
      source_docx_hashes: docxExport.files.map((f) => ({ filename: f.filename, sha256: sha256Hex(u8(f.bytes)) })),
      artifacts,
    };
    const manifestBytes = new TextEncoder().encode(`${JSON.stringify(manifestObj, null, 2)}\n`);
    await atomicWriteVerifiedFile(join(resultDir, manifestFilename), manifestBytes, sha256Hex(manifestBytes));

    return {
      mode: 'image',
      combined,
      reused: allDiskReused,
      archive_path: docxExport.archive_path,
      manifest_filename: manifestFilename,
      artifacts,
      files,
    };
  }

  // mode === 'hybrid'：基于冻结分册或正文构建零空白流式矢量 + 扫描凭证合册混合 PDF
  const wfRow = (
    await pool.query(
      `SELECT w.id, w.project_id, w.title, w.source_key, p.name AS project_name, p.parent_name, p.phase_name
       FROM ai_distill.workflows w
       JOIN ai_distill.projects p ON p.id = w.project_id AND p.deleted_at IS NULL
       WHERE w.id = $1 AND w.deleted_at IS NULL`,
      [workflowId],
    )
  ).rows[0];
  if (!wfRow) {
    throw new HTTPException(404, { message: '工作流不存在' });
  }

  const redaction = await readCurrentRedactionForDocx(pool, workflowId, storageRoot);
  const questionLabel = await resolveWorkflowExportQuestionLabel(pool, {
    id: workflowId,
    project_id: String(wfRow.project_id),
    phase_name: wfRow.phase_name ?? null,
    source_key: wfRow.source_key ?? null,
    title: String(wfRow.title),
  });
  const resultDir = await questionResultDirectory(
    projectExportsRoot,
    String(wfRow.parent_name || wfRow.project_name),
    String(wfRow.phase_name ?? ''),
    questionLabel,
  );
  const exportRootReal = await realpath(resolve(projectExportsRoot));
  const questionDir = dirname(resultDir);
  const archivePath = relative(exportRootReal, questionDir).split(sep).join('/');

  if (redaction.preparation_applied && !redaction.prepared_documents?.length) {
    throw new HTTPException(409, { message: '材料整理结果没有可见文书，不能生成混合 PDF' });
  }
  const bySource = materialDocxLayout(wfRow) === 'source';
  const hasPreparedDocs = Array.isArray(redaction.prepared_documents) && redaction.prepared_documents.length > 0;
  const preparedDocs = hasPreparedDocs
    ? redaction.prepared_documents!
    : bySource
      ? sourceVolumeSections(redaction)
      : [
          {
            id: `doc-${workflowId.slice(0, 8)}`,
            title: redaction.material_mode === 'original' ? '原文材料' : '案卷材料',
            text: redaction.markdown,
          },
        ];

  const volumes = combined
    ? await buildDeterministicPreparedHybridPdfVolumes(
        [{ id: workflowId, prepared_documents: preparedDocs }],
        {
          emptyErrorLabel: '导出合册混合 PDF 失败：可用材料正文为空',
          singleVolume: true,
          ...(bySource && !hasPreparedDocs ? { includeSectionHeadings: false } : {}),
          ...(options.hybridCacheDir ? { cacheDir: options.hybridCacheDir } : {}),
        },
      )
    : await buildDeterministicPreparedDocumentPdfs(
        [{ id: workflowId, prepared_documents: preparedDocs }],
        {
          emptyErrorLabel: '导出分类文书 PDF 失败：可用材料正文为空',
          ...(options.hybridCacheDir ? { cacheDir: options.hybridCacheDir } : {}),
        },
      );
  if (!volumes.length) {
    throw new HTTPException(409, { message: '当前题目没有可导出的有效材料正文' });
  }

  let allDiskReused = true;
  const artifacts: MaterialPdfExportArtifact[] = [];
  const files: Array<{ filename: string; bytes: Buffer; sha256: string }> = [];

  for (const vol of volumes) {
    const targetPath = join(resultDir, vol.name);
    if (!isBeneath(resultDir, targetPath)) {
      throw new HTTPException(409, { message: '材料 PDF 文件名越界' });
    }
    const buf = Buffer.from(vol.bytes);
    const diskReused = await atomicWriteVerifiedFile(targetPath, vol.bytes, vol.sha256);
    if (!diskReused) allDiskReused = false;
    artifacts.push({
      filename: vol.name,
      sha256: vol.sha256,
      size_bytes: buf.byteLength,
      page_count: vol.page_count,
      scan_pages: vol.scan_pages,
    });
    files.push({
      filename: vol.name,
      bytes: buf,
      sha256: vol.sha256,
    });
  }

  const manifestFilename = combined ? 'material-hybrid-pdf-manifest.json' : 'material-classified-pdf-manifest.json';
  const manifestObj = {
    format: 'material-pdf-manifest-v1',
    mode: 'hybrid',
    combined,
    source_sha256: redaction.redacted_sha256,
    artifacts,
  };
  const manifestBytes = new TextEncoder().encode(`${JSON.stringify(manifestObj, null, 2)}\n`);
  await atomicWriteVerifiedFile(join(resultDir, manifestFilename), manifestBytes, sha256Hex(manifestBytes));

  return {
    mode: 'hybrid',
    combined,
    reused: allDiskReused,
    archive_path: archivePath,
    manifest_filename: manifestFilename,
    artifacts,
    files,
  };
}

/** 安全读取工作流 `附件库/.../成果/` 目录内已导出的 `.docx` 或 `.pdf` 单个材料文件，拒绝路径穿越与符号链接。 */
export async function readWorkflowExportedMaterialFile(
  pool: Pool,
  workflowId: string,
  projectExportsRoot: string,
  filename: string,
): Promise<{ filename: string; bytes: Buffer; contentType: string }> {
  const cleanName = String(filename ?? '').trim();
  if (
    !cleanName ||
    cleanName !== basename(cleanName) ||
    cleanName.includes('/') ||
    cleanName.includes('\\') ||
    cleanName === '.' ||
    cleanName === '..' ||
    !/\.(?:docx|pdf)$/i.test(cleanName)
  ) {
    throw new HTTPException(400, { message: '材料导出文件名无效，仅允许单个 .docx 或 .pdf 文件名' });
  }

  const wfRow = (
    await pool.query(
      `SELECT w.id, w.project_id, w.title, w.source_key, p.name AS project_name, p.parent_name, p.phase_name
       FROM ai_distill.workflows w
       JOIN ai_distill.projects p ON p.id = w.project_id AND p.deleted_at IS NULL
       WHERE w.id = $1 AND w.deleted_at IS NULL`,
      [workflowId],
    )
  ).rows[0];
  if (!wfRow) {
    throw new HTTPException(404, { message: '工作流不存在' });
  }

  const questionLabel = await resolveWorkflowExportQuestionLabel(pool, {
    id: workflowId,
    project_id: String(wfRow.project_id),
    phase_name: wfRow.phase_name ?? null,
    source_key: wfRow.source_key ?? null,
    title: String(wfRow.title),
  });
  const resultDir = await questionResultDirectory(
    projectExportsRoot,
    String(wfRow.parent_name || wfRow.project_name),
    String(wfRow.phase_name ?? ''),
    questionLabel,
  );
  const exportRootReal = await realpath(resolve(projectExportsRoot));
  const targetPath = join(resultDir, cleanName);
  if (!isBeneath(exportRootReal, targetPath) || !isBeneath(resultDir, targetPath)) {
    throw new HTTPException(409, { message: '材料导出文件路径越界' });
  }

  let actualPath: string;
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    actualPath = await realpath(targetPath);
    info = await lstat(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new HTTPException(404, { message: '指定的已导出材料文件不存在，请先执行导出' });
    }
    throw err;
  }
  if (actualPath !== targetPath || info.isSymbolicLink() || !info.isFile()) {
    throw new HTTPException(409, { message: '材料导出文件禁止为符号链接' });
  }

  const bytes = await readFile(targetPath);
  const contentType = cleanName.toLowerCase().endsWith('.pdf')
    ? 'application/pdf'
    : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  return { filename: cleanName, bytes, contentType };
}
