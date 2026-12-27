/**
 * 职责：LegalWorld - Litigation Bench（V1.0）第 8 步归档交付总入口，同时支持：
 * 1）工作台第 8 步子进程管道模式（读取 `AI_DISTILL_DELIVERY_PARENT_DIR` + `stdin` DeliveryInput JSON）；
 * 2）本地命令行直转模式 `--from-draft <result.json> --out <dir> [--task-id <id>] [--json]`。
 * 产出完整 `<case_id>/` 7 组件任务包、`<case_id>.zip` 与工作台标准 `delivery-package.json`。
 *
 * 关键入口：`deliverFromWorkbench()`、`main()`。
 * 副作用：写出导出目录下的 `<case_id>/`、`<case_id>.zip` 及 `delivery-package.json`。
 */
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  DELIVERY_PACKAGE_MANIFEST_FILENAME,
  type StandardDeliveryPackageManifest,
} from '../../../server/project-cage/contract';
import {
  assertSafeRelativePath,
  extractLegalWorldPackage,
  sanitizeCaseId,
  sha256Hex,
  type DraftResultPayload,
} from './contracts';
import {
  materializeAndVerifyLegalWorldPackage,
  type AttachmentInputRecord,
} from './verify-package';

export interface WorkbenchDeliveryInput {
  workflow_id?: string;
  project_id?: string;
  title?: string;
  question?: DraftResultPayload;
  attachments?: AttachmentInputRecord[];
  acceptance?: { decision?: string; [k: string]: unknown };
  source_digest?: string;
  question_version?: string;
  rubric_version?: string;
}

export interface DeliverOptions {
  taskId?: string;
  skipAcceptanceCheck?: boolean;
}

export interface DeliverOutput {
  caseId: string;
  caseDir: string;
  zipPath: string;
  zipSha256: string;
  zipBytes: number;
  deliveryManifestPath: string;
  renderedDeliverablesCount: number;
  officeFilesVerified: number;
}

const MAX_ARCHIVE_PACKAGE_BYTES = 512 * 1024 * 1024;

function resolveValidDigest(raw: string | undefined, fallbackSeed: unknown): string {
  if (typeof raw === 'string' && /^[0-9a-f]{64}$/i.test(raw.trim())) {
    return raw.trim().toLowerCase();
  }
  return sha256Hex(JSON.stringify(fallbackSeed));
}

async function writeDeliveryManifest(
  outputDir: string,
  params: {
    workflow_id: string;
    source_digest: string;
    question_version?: string;
    rubric_version?: string;
    artifact_relative_path: string;
    filename: string;
    effective_tier?: string;
    metadata?: Record<string, unknown>;
  },
): Promise<string> {
  const baseDir = await realpath(resolve(outputDir));
  const cleanRel = assertSafeRelativePath(params.artifact_relative_path, 'artifact_relative_path');
  const targetAbs = await realpath(resolve(baseDir, cleanRel));
  const relCheck = relative(baseDir, targetAbs);
  if (!relCheck || relCheck === '..' || relCheck.startsWith(`..${sep}`)) {
    throw new Error(`交付包路径越界: ${params.artifact_relative_path}`);
  }
  const st = await stat(targetAbs);
  if (!st.isFile() || st.size <= 0 || st.size > MAX_ARCHIVE_PACKAGE_BYTES) {
    throw new Error(`交付包文件大小无效: ${st.size}`);
  }
  const bytes = new Uint8Array(await readFile(targetAbs));
  const manifest: StandardDeliveryPackageManifest = {
    schema_version: 'ai_distill.delivery_package.v1',
    workflow_id: params.workflow_id,
    source_digest: params.source_digest,
    ...(params.question_version ? { question_version: params.question_version } : {}),
    ...(params.rubric_version ? { rubric_version: params.rubric_version } : {}),
    filename: params.filename,
    artifact_relative_path: cleanRel,
    sha256: sha256Hex(bytes),
    size_bytes: bytes.byteLength,
    content_type: 'application/zip',
    download_label: '下载 LegalWorld 任务包 ZIP',
    ...(params.effective_tier ? { effective_tier: params.effective_tier } : {}),
    ...(params.metadata ? { metadata: params.metadata } : {}),
    generated_at: new Date().toISOString(),
  };
  const manifestPath = join(baseDir, DELIVERY_PACKAGE_MANIFEST_FILENAME);
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  return manifestPath;
}

export async function deliverFromWorkbench(
  input: WorkbenchDeliveryInput,
  parentOutDir: string,
  options: DeliverOptions = {},
): Promise<DeliverOutput> {
  if (!input || typeof input !== 'object') {
    throw new Error('交付输入缺失或非 JSON 对象');
  }
  if (!options.skipAcceptanceCheck && input.acceptance?.decision !== 'accepted') {
    throw new Error(`第 8 步归档拒绝：acceptance.decision 必须为 "accepted"（当前: ${String(input.acceptance?.decision ?? '缺失')}）`);
  }
  if (!parentOutDir || !isAbsolute(parentOutDir)) {
    throw new Error(`交付输出目录必须是绝对路径: ${String(parentOutDir)}`);
  }
  const question = input.question;
  if (!question || typeof question !== 'object') {
    throw new Error('交付输入缺少 question 对象');
  }

  await mkdir(parentOutDir, { recursive: true });
  const pkg = extractLegalWorldPackage(String(question.answer_approach ?? ''));
  const workflowId = String(input.workflow_id ?? 'local').trim() || 'local';
  const caseId = sanitizeCaseId(options.taskId || pkg.case_id);

  const res = await materializeAndVerifyLegalWorldPackage({
    outParentDir: parentOutDir,
    caseId,
    workflowId,
    pkg,
    attachments: input.attachments ?? [],
    draft: question,
  });

  const zipFilename = `${res.caseId}.zip`;
  const deliveryManifestPath = await writeDeliveryManifest(parentOutDir, {
    workflow_id: workflowId,
    source_digest: resolveValidDigest(input.source_digest, { workflowId, caseId, sha256: res.zipSha256 }),
    question_version: input.question_version,
    rubric_version: input.rubric_version,
    artifact_relative_path: zipFilename,
    filename: zipFilename,
    effective_tier: pkg.horizon_mode,
    metadata: {
      schema: pkg.schema_version,
      case_id: res.caseId,
      domain: pkg.domain,
      horizon_mode: pkg.horizon_mode,
      instruction_count: res.instructionCount,
      workspace_file_count: res.workspaceFileCount,
      event_count: res.eventCount,
      tool_count: res.toolCount,
      checkpoint_count: res.checkpointCount,
      rubric_count: res.rubricCount,
      rendered_deliverables_count: res.renderedDeliverables.length,
      office_files_verified: res.officeFilesVerified,
    },
  });

  return {
    caseId: res.caseId,
    caseDir: res.caseDir,
    zipPath: res.zipPath,
    zipSha256: res.zipSha256,
    zipBytes: res.zipBytes,
    deliveryManifestPath,
    renderedDeliverablesCount: res.renderedDeliverables.length,
    officeFilesVerified: res.officeFilesVerified,
  };
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseCliArgs(argv: string[]): { fromDraft?: string; attachments?: string; outDir?: string; taskId?: string; json: boolean } {
  let fromDraft: string | undefined;
  let attachments: string | undefined;
  let outDir: string | undefined;
  let taskId: string | undefined;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--from-draft' && argv[i + 1]) fromDraft = argv[++i];
    else if (arg === '--attachments' && argv[i + 1]) attachments = argv[++i];
    else if (arg === '--out' && argv[i + 1]) outDir = argv[++i];
    else if (arg === '--task-id' && argv[i + 1]) taskId = argv[++i];
    else if (arg === '--json') json = true;
    else throw new Error(`未知或缺少参数: ${arg}`);
  }
  return { fromDraft, attachments, outDir, taskId, json };
}

async function main(): Promise<void> {
  const envOutDir = process.env.AI_DISTILL_DELIVERY_PARENT_DIR;
  if (envOutDir && process.argv.length <= 2) {
    const raw = await readAllStdin();
    const input = JSON.parse(raw) as WorkbenchDeliveryInput;
    const output = await deliverFromWorkbench(input, resolve(envOutDir));
    console.log(JSON.stringify(output));
    return;
  }

  const args = parseCliArgs(process.argv.slice(2));
  if (!args.fromDraft || !args.outDir) {
    throw new Error('用法: bun projects/LegalWorld/scripts/delivery.ts --from-draft <result.json> [--attachments <attachments.json>] --out <dir> [--task-id <id>] [--json]');
  }
  const draft = JSON.parse(await readFile(resolve(args.fromDraft), 'utf8')) as DraftResultPayload;
  const loadedAttachments = args.attachments
    ? (JSON.parse(await readFile(resolve(args.attachments), 'utf8')) as AttachmentInputRecord[])
    : [];
  const output = await deliverFromWorkbench(
    {
      workflow_id: 'cli-local',
      question: draft,
      attachments: loadedAttachments,
      acceptance: { decision: 'accepted' },
    },
    resolve(args.outDir),
    { taskId: args.taskId, skipAcceptanceCheck: true },
  );
  console.log(args.json ? JSON.stringify(output, null, 2) : `OK: ${output.zipPath} (${output.zipBytes} bytes, sha256=${output.zipSha256})`);
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
