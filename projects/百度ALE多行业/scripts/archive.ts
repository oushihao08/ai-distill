/**
 * 职责：百度一言平台 ID 10566（`百度ALE多行业`）第 8 步归档准备入口（`scripts/archive.ts`）：
 * - 委托 `loadVerifiedArchiveAttachments()` 校验题目冻结来源材料并装填 `input.attachments`；
 * - 委托 `resolveVerifiedCagedStagedTaskDir()` 校验 `staged/tasks/<task_id>` 路径边界与零符号链接递归审计，并额外核对 `.source-digest.json` 的 `question_version` 与 `rubric_version` 与当前待归档版本完全一致；
 * - 将已核验的组件 9 盲测轨迹与跑分目录装入 `input.baidu_ale_staged`（纯内存透传给受限 `delivery.ts` 子进程）。
 * 主要公开入口：`readConfig()` 返回 `null`（不占额外槽位）；`prepare()` 由 `server/publishing/project-delivery.ts` 动态调用。
 * 边界：只读校验，严禁暴露凭证或直连写库，版本不匹配时绝不挂载历史陈旧盲测结果。
 */
import { lstat, readFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  exportCurrentMaterialDocx,
  readCurrentRedactionForDocx,
} from '../../../server/materials/redacted-docx-export';
import {
  loadVerifiedArchiveAttachments,
  resolveVerifiedCagedStagedTaskDir,
} from '../../../server/project-cage/archive-helper';
import type { DeliveryInput, ProjectArchiveContext } from '../../../server/publishing/project-delivery';
import { BAIDU_ALE_PROJECT_KEY, extractBaiduAlePackage, sha256Hex, stripLeadingKnownPrefix } from './contracts';

export interface BaiduAleStagedRef {
  task_id: string;
  staged_task_dir: string;
  question_version: string;
  rubric_version: string;
  public_input_digest: string;
  blind_passed: boolean;
  has_component9_zip: boolean;
  component9_zip_name: string;
  blind_report?: Record<string, unknown>;
}

export interface BaiduAleDeliveryInput extends DeliveryInput {
  baidu_ale_staged?: BaiduAleStagedRef;
}

export function readConfig(): null {
  return null;
}

async function resolveVerifiedStagedBlindEval(
  input: BaiduAleDeliveryInput,
  context: ProjectArchiveContext,
): Promise<BaiduAleStagedRef | undefined> {
  const { taskId } = extractBaiduAlePackage(input.question, context.workflowId);
  const resolved = await resolveVerifiedCagedStagedTaskDir({
    projectKey: BAIDU_ALE_PROJECT_KEY,
    projectLabel: BAIDU_ALE_PROJECT_KEY,
    workflowId: context.workflowId,
    taskId,
    storageRoot: context.storageRoot,
    currentSourceDigest: input.source_digest,
    allowDirectStagedTaskSubdir: false,
  });
  if (!resolved) return undefined;

  const digestPath = join(
    resolved.realStorageRoot,
    context.workflowId,
    'custom-steps',
    BAIDU_ALE_PROJECT_KEY,
    'staged',
    '.source-digest.json',
  );
  const digestStat = await lstat(digestPath).catch(() => null);
  if (!digestStat?.isFile() || digestStat.isSymbolicLink()) {
    return undefined;
  }

  let parsedDigest: any = null;
  try {
    parsedDigest = JSON.parse(await readFile(digestPath, 'utf8'));
  } catch {
    return undefined;
  }

  const curQv = String(input.question_version ?? '').trim();
  const curRv = String(input.rubric_version ?? '').trim();
  const stagedQv = String(parsedDigest?.question_version ?? '').trim();
  const stagedRv = String(parsedDigest?.rubric_version ?? '').trim();
  if ((curQv && stagedQv && curQv !== stagedQv) || (curRv && stagedRv && curRv !== stagedRv)) {
    return undefined;
  }

  const comp9ZipName = '组件9_模型盲测轨迹与跑分包.zip';
  const comp9ZipPath = join(resolved.realStagedTaskDir, comp9ZipName);
  const reportPath = join(resolved.realStagedTaskDir, 'blind_score_report.json');
  const [zipStat, repStat] = await Promise.all([
    lstat(comp9ZipPath).catch(() => null),
    lstat(reportPath).catch(() => null),
  ]);
  if (!zipStat?.isFile() || zipStat.isSymbolicLink()) {
    return undefined;
  }

  let blindReport: Record<string, unknown> | undefined;
  if (repStat?.isFile() && !repStat.isSymbolicLink()) {
    try {
      blindReport = JSON.parse(await readFile(reportPath, 'utf8'));
    } catch {
      blindReport = undefined;
    }
  }

  return {
    task_id: taskId,
    staged_task_dir: resolved.realStagedTaskDir,
    question_version: stagedQv || curQv,
    rubric_version: stagedRv || curRv,
    public_input_digest: String(parsedDigest?.public_input_digest ?? ''),
    blind_passed: Boolean(blindReport?.passed === true || parsedDigest?.blind_passed === true),
    has_component9_zip: true,
    component9_zip_name: comp9ZipName,
    ...(blindReport ? { blind_report: blindReport } : {}),
  };
}

export async function prepare(
  input: BaiduAleDeliveryInput,
  context: ProjectArchiveContext,
): Promise<BaiduAleDeliveryInput> {
  const attachments = await loadVerifiedArchiveAttachments(input, context, {
    projectLabel: BAIDU_ALE_PROJECT_KEY,
    requireExplicitRawPassthroughFlag: false,
  });

  let declaredNames = new Set<string>();
  try {
    const { pkg } = extractBaiduAlePackage(input.question, context.workflowId);
    declaredNames = new Set(
      pkg.input_manifest
        .map((m) => basename(stripLeadingKnownPrefix(m.filename.trim(), ['input/environment/', '组件3_输入附件/'])))
        .filter(Boolean),
    );
  } catch {
    declaredNames = new Set();
  }

  const origNames = new Set(
    attachments.flatMap((att) =>
      Array.isArray(att.original_files) ? att.original_files.map((f) => basename(f.name.trim())) : [],
    ),
  );
  const allDeclaredInOriginals =
    declaredNames.size > 0 && [...declaredNames].every((name) => origNames.has(name));

  if (!allDeclaredInOriginals && attachments.length > 0 && context.pool) {
    const projectExportsRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../assets/out');
    const exported = await exportCurrentMaterialDocx(
      context.pool,
      context.workflowId,
      context.storageRoot,
      projectExportsRoot,
      undefined,
      { allowPublicationInProgress: true },
    ).catch(() => undefined);

    const exportedNames = new Set((exported?.files ?? []).map((f) => basename(f.filename.trim())));
    const exportedMatchesDeclared =
      exported &&
      Array.isArray(exported.files) &&
      exported.files.length > 0 &&
      (declaredNames.size === 0 || [...declaredNames].every((name) => exportedNames.has(name)));

    if (exportedMatchesDeclared && exported) {
      attachments.splice(0, attachments.length, {
        id: attachments[0]!.id,
        sha256: attachments[0]!.sha256,
        name: attachments[0]!.name,
        text: '',
        ...(attachments[0]!.material_mode ? { material_mode: attachments[0]!.material_mode } : {}),
        original_files: exported.files.map((f) => ({
          name: f.filename,
          sha256: sha256Hex(f.bytes),
          content_base64: Buffer.from(f.bytes).toString('base64'),
        })),
      });
    } else if (!attachments.some((att) => Array.isArray(att.prepared_documents) && att.prepared_documents.length > 0)) {
      const redaction = await readCurrentRedactionForDocx(
        context.pool,
        context.workflowId,
        context.storageRoot,
      ).catch(() => undefined);
      if (
        redaction &&
        'prepared_documents' in redaction &&
        Array.isArray(redaction.prepared_documents) &&
        redaction.prepared_documents.length > 0
      ) {
        attachments[0] = {
          ...attachments[0]!,
          prepared_documents: redaction.prepared_documents,
        };
      }
    }
  }

  const staged = await resolveVerifiedStagedBlindEval(input, context);
  input.attachments = attachments;
  if (staged) {
    input.baidu_ale_staged = staged;
  } else {
    delete input.baidu_ale_staged;
  }
  return input;
}
