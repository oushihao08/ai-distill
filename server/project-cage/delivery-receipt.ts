/**
 * 职责：跨 20+ 项目通用的归档交付包标准回执写入、版本一致性校验、下载读取与前端能力元数据探测。
 * 主要公开入口：
 * - `writeStandardDeliveryManifest()`：供任意 `projects/<Project>/scripts/delivery.ts` 在落盘 ZIP/产物后一行调用写出 `delivery-package.json`。
 * - `readStandardDeliveryArchive()`：供全局唯一路由 `GET /api/workflows/:id/delivery-package` 调用；优先读取 `delivery-package.json`，并自动向下兼容 `初牛交付包.json` 与 `Siriser五件套.json`。
 * - `inspectDeliveryPackageMeta()`：供工作台动态渲染“下载标准交付包”“按豁免试归档”等按钮，消除前端项目名称硬编码。
 */
import { createHash } from 'node:crypto';
import { readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { HTTPException } from 'hono/http-exception';
import type { Pool } from 'pg';
import { isEvaluationPipelineSealed } from '../../shared/step-registry';
import { answerModelSetDigest } from '../answer-models/model-set';
import { readWorkflowModelSet } from '../answer-models/workflow-models';
import type { CustomStepRegistry } from '../custom-steps/registry';
import { decideAcceptance } from '../decisions/acceptance';
import {
  acceptanceSourceDigest,
  buildAcceptanceInput,
  buildConfiguredAcceptanceConfig,
  readAcceptanceSnapshot,
} from '../decisions/jobs';
import { resolveStepProjectKey } from '../lifecycle/steps';
import { questionResultDirectory, resolveWorkflowExportQuestionLabel } from '../materials/redacted-docx-export';
import { authorOnlySourceDigest } from '../publishing/tasks';
import {
  DELIVERY_PACKAGE_MANIFEST_FILENAME,
  type StandardDeliveryPackageManifest,
} from './contract';

const sha256Hex = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const MAX_ARCHIVE_PACKAGE_BYTES = 512 * 1024 * 1024;

function isSafeRelativePath(rel: string): boolean {
  if (!rel || isAbsolute(rel) || rel.includes('\\') || /[\x00-\x1f]/.test(rel)) return false;
  const parts = rel.split('/');
  return parts.every((p) => p.length > 0 && p !== '.' && p !== '..');
}

/**
 * 供各项目 `scripts/delivery.ts` 调用的标准交付回执写入函数：
 * 自动计算/复核目标产物文件的字节大小与 SHA-256，校验相对路径不越界，并写出 `delivery-package.json`。
 */
export async function writeStandardDeliveryManifest(
  outputDir: string,
  params: {
    workflow_id: string;
    source_digest: string;
    question_version?: string;
    rubric_version?: string;
    artifact_relative_path: string;
    filename?: string;
    content_type?: string;
    download_label?: string;
    effective_tier?: string;
    metadata?: Record<string, unknown>;
  },
): Promise<StandardDeliveryPackageManifest> {
  const baseDir = await realpath(resolve(outputDir));
  const cleanRel = params.artifact_relative_path.replaceAll('\\', '/');
  if (!isSafeRelativePath(cleanRel)) {
    throw new Error(`交付包相对路径不安全: ${params.artifact_relative_path}`);
  }
  const targetAbs = await realpath(resolve(baseDir, cleanRel));
  const relCheck = relative(baseDir, targetAbs);
  if (!relCheck || relCheck === '..' || relCheck.startsWith(`..${sep}`)) {
    throw new Error(`交付包文件路径越界: ${params.artifact_relative_path}`);
  }
  const st = await stat(targetAbs);
  if (!st.isFile() || st.size <= 0 || st.size > MAX_ARCHIVE_PACKAGE_BYTES) {
    throw new Error(`交付包文件大小无效: ${st.size}`);
  }
  const bytes = new Uint8Array(await readFile(targetAbs));
  const digest = sha256Hex(bytes);
  const filename = params.filename?.trim() || cleanRel.split('/').at(-1)!;

  const manifest: StandardDeliveryPackageManifest = {
    schema_version: 'ai_distill.delivery_package.v1',
    workflow_id: params.workflow_id,
    source_digest: params.source_digest,
    ...(params.question_version ? { question_version: params.question_version } : {}),
    ...(params.rubric_version ? { rubric_version: params.rubric_version } : {}),
    filename,
    artifact_relative_path: cleanRel,
    sha256: digest,
    size_bytes: bytes.byteLength,
    content_type: params.content_type ?? 'application/zip',
    download_label: params.download_label ?? '下载标准交付包 ZIP',
    ...(params.effective_tier ? { effective_tier: params.effective_tier } : {}),
    ...(params.metadata ? { metadata: params.metadata } : {}),
    generated_at: new Date().toISOString(),
  };

  await writeFile(join(baseDir, DELIVERY_PACKAGE_MANIFEST_FILENAME), `${JSON.stringify(manifest, null, 2)}\n`, {
    mode: 0o600,
  });
  return manifest;
}

async function resolveArchivedDirectoryAndExpectedBinding(
  pool: Pool,
  workflowId: string,
  assetRoot: string,
): Promise<{
  directory: string;
  archivePath: string;
  digest: string;
  currentQuestionVersion?: string;
  currentRubricVersion?: string;
  parentName: string | null;
  projectName: string;
}> {
  const db = await pool.connect();
  try {
    const row = (
      await db.query(
        `SELECT w.project_id, w.title, w.source_key, p.name AS project_name, p.parent_name, p.phase_name, s.result
         FROM ai_distill.workflows w
         JOIN ai_distill.projects p ON p.id = w.project_id AND p.deleted_at IS NULL
         JOIN ai_distill.steps s ON s.workflow_id = w.id AND s.ordinal = 8 AND s.status = 'succeeded'
         WHERE w.id = $1 AND w.deleted_at IS NULL`,
        [workflowId],
      )
    ).rows[0];
    if (!row) throw new HTTPException(404, { message: '该题目尚未完成归档交付' });

    let digest: string;
    let currentQuestionVersion: string | undefined;
    let currentRubricVersion: string | undefined;

    if (isEvaluationPipelineSealed()) {
      const step4 = (await db.query('SELECT status FROM ai_distill.steps WHERE workflow_id=$1 AND ordinal=4', [workflowId])).rows[0];
      const author = (
        await db.query(
          'SELECT id, status, input, result FROM ai_distill.step_attempts WHERE workflow_id=$1 AND ordinal=4 ORDER BY attempt DESC LIMIT 1',
          [workflowId],
        )
      ).rows[0];
      if (step4?.status !== 'succeeded' || author?.status !== 'succeeded') {
        throw new HTTPException(409, { message: '归档已不对应当前出题版本，请重新归档' });
      }
      digest = authorOnlySourceDigest(author);
      currentQuestionVersion = author.result?.question_version;
      currentRubricVersion = author.result?.rubric_version;
    } else {
      const models = await readWorkflowModelSet(db, row.project_id, workflowId);
      const policy = (
        await db.query('SELECT config FROM ai_distill.project_step_configs WHERE project_id=$1 AND ordinal=7', [row.project_id])
      ).rows[0]?.config;
      const snapshot = await readAcceptanceSnapshot(
        db,
        workflowId,
        buildConfiguredAcceptanceConfig(models, policy),
        answerModelSetDigest(models),
      );
      digest = acceptanceSourceDigest(snapshot);
      currentQuestionVersion = snapshot.question?.result?.question_version;
      currentRubricVersion = snapshot.question?.result?.rubric_version;
      if (decideAcceptance(buildAcceptanceInput(snapshot)).decision !== 'accepted') {
        throw new HTTPException(409, { message: '归档已不对应当前达标版本，请重新归档' });
      }
    }

    const archivedWorkbook = row.result?.archive_workbook?.archive_path;
    const archivedOutput = row.result?.delivery?.output_path;
    let directory: string;
    let archivePath: string;
    if (typeof archivedOutput === 'string' || typeof archivedWorkbook === 'string') {
      const indexed = typeof archivedOutput === 'string' ? archivedOutput : archivedWorkbook;
      const parts = indexed.split('/');
      if (
        isAbsolute(indexed) ||
        parts.some((part: string) => !part || part === '.' || part === '..' || part.includes('\\')) ||
        parts[0] !== '附件库' ||
        (typeof archivedOutput !== 'string' && parts.at(-1) !== '题目归档数据.xlsx')
      ) {
        throw new HTTPException(409, { message: '归档目录索引无效' });
      }
      directory = typeof archivedOutput === 'string' ? resolve(assetRoot, indexed) : dirname(resolve(assetRoot, indexed));
      const root = await realpath(assetRoot);
      const actual = await realpath(directory).catch(() => null);
      if (!actual || !actual.startsWith(`${root}${sep}`)) {
        throw new HTTPException(409, { message: '归档目录缺失或越界' });
      }
      archivePath = typeof archivedOutput === 'string' ? archivedOutput : relative(root, actual).split(sep).join('/');
    } else {
      const questionLabel = await resolveWorkflowExportQuestionLabel(db, {
        id: workflowId,
        project_id: String(row.project_id),
        phase_name: row.phase_name ?? null,
        source_key: row.source_key ?? null,
        title: String(row.title),
      });
      directory = await questionResultDirectory(
        assetRoot,
        row.parent_name || row.project_name,
        row.phase_name ?? '',
        questionLabel,
      );
      const root = await realpath(resolve(assetRoot));
      archivePath = relative(root, await realpath(directory)).split(sep).join('/');
    }

    return {
      directory,
      archivePath,
      digest,
      currentQuestionVersion,
      currentRubricVersion,
      parentName: row.parent_name ?? null,
      projectName: String(row.project_name),
    };
  } finally {
    db.release();
  }
}

interface ParsedReceiptCandidate {
  workflow_id: string;
  source_digest: string;
  question_version?: string;
  rubric_version?: string;
  filename: string;
  relPath: string;
  sha256: string;
  sizeBytes: number;
  contentType: string;
  downloadLabel: string;
  effectiveTier?: string;
  metadata: Record<string, unknown> | null;
}

async function loadAnyValidReceipt(directory: string): Promise<ParsedReceiptCandidate | null> {
  // 1. 优先读取统一标准回执 delivery-package.json
  try {
    const raw = JSON.parse(await readFile(join(directory, DELIVERY_PACKAGE_MANIFEST_FILENAME), 'utf8'));
    if (raw && typeof raw === 'object' && typeof raw.artifact_relative_path === 'string') {
      return {
        workflow_id: String(raw.workflow_id ?? ''),
        source_digest: String(raw.source_digest ?? ''),
        question_version: typeof raw.question_version === 'string' ? raw.question_version : undefined,
        rubric_version: typeof raw.rubric_version === 'string' ? raw.rubric_version : undefined,
        filename: String(raw.filename || raw.artifact_relative_path.split('/').at(-1)),
        relPath: String(raw.artifact_relative_path),
        sha256: String(raw.sha256 ?? ''),
        sizeBytes: Number(raw.size_bytes ?? 0),
        contentType: typeof raw.content_type === 'string' && raw.content_type ? raw.content_type : 'application/zip',
        downloadLabel: typeof raw.download_label === 'string' && raw.download_label ? raw.download_label : '下载标准交付包 ZIP',
        effectiveTier: typeof raw.effective_tier === 'string' ? raw.effective_tier : undefined,
        metadata:
          raw.metadata && typeof raw.metadata === 'object' && !Array.isArray(raw.metadata)
            ? (raw.metadata as Record<string, unknown>)
            : null,
      };
    }
  } catch {
    // fallback to legacy project receipts
  }

  // 2. 兼容初牛历史回执 初牛交付包.json
  try {
    const chuniu = JSON.parse(await readFile(join(directory, '初牛交付包.json'), 'utf8'));
    if (chuniu && typeof chuniu.zip_relative_path === 'string') {
      return {
        workflow_id: String(chuniu.workflow_id ?? ''),
        source_digest: String(chuniu.source_digest ?? ''),
        question_version: typeof chuniu.question_version === 'string' ? chuniu.question_version : undefined,
        rubric_version: typeof chuniu.rubric_version === 'string' ? chuniu.rubric_version : undefined,
        filename: String(chuniu.filename || chuniu.zip_relative_path),
        relPath: String(chuniu.zip_relative_path),
        sha256: String(chuniu.zip_sha256 ?? ''),
        sizeBytes: Number(chuniu.zip_bytes ?? 0),
        contentType: 'application/zip',
        downloadLabel: '下载初牛交付包 ZIP',
        effectiveTier: typeof chuniu.effective_delivery_tier === 'string' ? chuniu.effective_delivery_tier : undefined,
        metadata:
          chuniu.metadata && typeof chuniu.metadata === 'object' && !Array.isArray(chuniu.metadata)
            ? (chuniu.metadata as Record<string, unknown>)
            : null,
      };
    }
  } catch {
    // fallback
  }

  // 3. 兼容 Work 历史回执 Siriser五件套.json
  try {
    const siriser = JSON.parse(await readFile(join(directory, 'Siriser五件套.json'), 'utf8'));
    if (siriser && typeof siriser.zip_relative_path === 'string') {
      return {
        workflow_id: String(siriser.workflow_id ?? ''),
        source_digest: String(siriser.source_digest ?? ''),
        question_version: typeof siriser.question_version === 'string' ? siriser.question_version : undefined,
        rubric_version: typeof siriser.rubric_version === 'string' ? siriser.rubric_version : undefined,
        filename: String(siriser.filename || 'Siriser五件套.zip'),
        relPath: String(siriser.zip_relative_path),
        sha256: String(siriser.zip_sha256 ?? ''),
        sizeBytes: Number(siriser.zip_bytes ?? 0),
        contentType: 'application/zip',
        downloadLabel: '下载五件套 ZIP',
        metadata:
          siriser.metadata && typeof siriser.metadata === 'object' && !Array.isArray(siriser.metadata)
            ? (siriser.metadata as Record<string, unknown>)
            : null,
      };
    }
  } catch {
    // none
  }

  return null;
}

/** 校验并读取任意项目的标准归档交付包字节流（统一支撑 `/api/workflows/:id/delivery-package`）。 */
export async function readStandardDeliveryArchive(
  pool: Pool,
  workflowId: string,
  assetRoot: string,
): Promise<{
  bytes: Uint8Array;
  filename: string;
  contentType: string;
  sha256: string;
  effectiveTier?: string;
}> {
  const ctx = await resolveArchivedDirectoryAndExpectedBinding(pool, workflowId, assetRoot);
  const receipt = await loadAnyValidReceipt(ctx.directory);
  if (!receipt) {
    throw new HTTPException(404, { message: '当前归档目录未声明可下载的标准交付包（delivery-package.json）' });
  }
  if (
    receipt.workflow_id !== workflowId ||
    receipt.source_digest !== ctx.digest ||
    (ctx.currentQuestionVersion && receipt.question_version && receipt.question_version !== ctx.currentQuestionVersion) ||
    (ctx.currentRubricVersion && receipt.rubric_version && receipt.rubric_version !== ctx.currentRubricVersion) ||
    !isSafeRelativePath(receipt.relPath)
  ) {
    throw new HTTPException(409, { message: '交付包版本绑定与当前题目不一致，请重新归档交付' });
  }

  try {
    const base = await realpath(ctx.directory);
    const targetPath = await realpath(resolve(ctx.directory, receipt.relPath));
    if (!targetPath.startsWith(`${base}${sep}`)) throw new Error('unsafe path');
    const info = await stat(targetPath);
    if (!info.isFile() || info.size > MAX_ARCHIVE_PACKAGE_BYTES) throw new Error('invalid size');
    const bytes = new Uint8Array(await readFile(targetPath));
    if (sha256Hex(bytes) !== receipt.sha256 || bytes.byteLength !== receipt.sizeBytes) {
      throw new Error('hash mismatch');
    }
    return {
      bytes,
      filename: receipt.filename,
      contentType: receipt.contentType,
      sha256: receipt.sha256,
      ...(receipt.effectiveTier ? { effectiveTier: receipt.effectiveTier } : {}),
    };
  } catch {
    throw new HTTPException(409, { message: '交付包文件缺失、损坏或哈希校验未通过，请重新执行归档交付' });
  }
}

/** 探测指定工作流的通用交付能力与包状态（供前端动态展示按钮，避免硬编码项目分支）。 */
export async function inspectDeliveryPackageMeta(
  pool: Pool,
  workflowId: string,
  assetRoot: string,
  customSteps: CustomStepRegistry,
): Promise<{
  project_key: string | null;
  archived: boolean;
  has_package: boolean;
  archive_path: string | null;
  download_label: string;
  filename: string | null;
  sha256: string | null;
  effective_tier: string | null;
  metadata: Record<string, unknown> | null;
  allow_pilot_skip_publish: boolean;
}> {
  const wfRow = (
    await pool.query(
      `SELECT w.id, p.name AS project_name, p.parent_name, s8.status AS step8_status, s8.result AS step8_result
       FROM ai_distill.workflows w
       JOIN ai_distill.projects p ON p.id = w.project_id AND p.deleted_at IS NULL
       LEFT JOIN ai_distill.steps s8 ON s8.workflow_id = w.id AND s8.ordinal = 8
       WHERE w.id = $1 AND w.deleted_at IS NULL`,
      [workflowId],
    )
  ).rows[0];
  if (!wfRow) throw new HTTPException(404, { message: '工作流不存在' });

  const projectKey = resolveStepProjectKey({
    parent_name: wfRow.parent_name,
    project_name: wfRow.project_name,
  });
  const blockers = customSteps
    .listForProject(projectKey, { queuedOnly: true })
    .filter((d) => d.blocks_downstream_ordinal === 8);
  const allowPilotSkip = blockers.length > 0 && blockers.some((d) => Boolean(d.allow_explicit_pilot_skip));
  const archived = wfRow.step8_status === 'succeeded';

  const rawStoredArchivePath =
    wfRow.step8_result?.delivery?.output_path ??
    wfRow.step8_result?.material_docx?.archive_path ??
    (typeof wfRow.step8_result?.archive_workbook?.archive_path === 'string'
      ? wfRow.step8_result.archive_workbook.archive_path.replace(/\/[^/]+$/, '')
      : null);
  const storedArchivePath =
    typeof rawStoredArchivePath === 'string' && isSafeRelativePath(rawStoredArchivePath) ? rawStoredArchivePath : null;

  if (!archived) {
    return {
      project_key: projectKey,
      archived: false,
      has_package: false,
      archive_path: null,
      download_label: '下载标准交付包 ZIP',
      filename: null,
      sha256: null,
      effective_tier: null,
      metadata: null,
      allow_pilot_skip_publish: allowPilotSkip,
    };
  }

  try {
    const ctx = await resolveArchivedDirectoryAndExpectedBinding(pool, workflowId, assetRoot);
    const archivePath = ctx.archivePath || storedArchivePath;
    const receipt = await loadAnyValidReceipt(ctx.directory);
    if (
      !receipt ||
      receipt.workflow_id !== workflowId ||
      receipt.source_digest !== ctx.digest
    ) {
      return {
        project_key: projectKey,
        archived: true,
        has_package: false,
        archive_path: archivePath,
        download_label: '下载标准交付包 ZIP',
        filename: null,
        sha256: null,
        effective_tier: null,
        metadata: null,
        allow_pilot_skip_publish: allowPilotSkip,
      };
    }
    return {
      project_key: projectKey,
      archived: true,
      has_package: true,
      archive_path: archivePath,
      download_label: receipt.downloadLabel,
      filename: receipt.filename,
      sha256: receipt.sha256,
      effective_tier: receipt.effectiveTier ?? null,
      metadata: receipt.metadata ?? null,
      allow_pilot_skip_publish: allowPilotSkip,
    };
  } catch {
    return {
      project_key: projectKey,
      archived: true,
      has_package: false,
      archive_path: storedArchivePath,
      download_label: '下载标准交付包 ZIP',
      filename: null,
      sha256: null,
      effective_tier: null,
      metadata: null,
      allow_pilot_skip_publish: allowPilotSkip,
    };
  }
}

export const readWorkflowDeliveryPackageMeta = inspectDeliveryPackageMeta;
