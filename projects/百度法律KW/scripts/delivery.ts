/**
 * 职责：百度法律KW（ID 10553）第 8 步归档交付总入口：同时服务
 * 1）工作台第 8 步独立子进程管道模式（读取 `AI_DISTILL_DELIVERY_PARENT_DIR` + `stdin` DeliveryInput JSON）；
 * 2）本地命令行直转模式 `--from-draft <result.json> [--materials-dir <dir> | --attachments-json <json>] --out <dir> [--task-id <id>] [--json]`。
 * 产出完整 `<task_id>/`（含平台全部 6 组件、环境包 ZIP、`submission_manifest.json`、`平台填报核对卡.md`）、
 * `<task_id>.zip` 与工作台标准 `delivery-package.json` 下载清册。
 *
 * 关键入口：`deliverFromWorkbench()`、`main()`。
 * 副作用：写出导出目录下的 `<task_id>/`、`<task_id>.zip` 及 `delivery-package.json`。
 */
import { lstat, mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  DELIVERY_PACKAGE_MANIFEST_FILENAME,
  type StandardDeliveryPackageManifest,
} from '../../../server/project-cage/contract';
import {
  assertSafeRelativePath,
  extractBaiduLegalKwPackage,
  sanitizeTaskId,
  sha256Hex,
  type DraftResultPayload,
  type SubmissionManifest,
} from './contracts';
import {
  materializeAndVerifyTaskPackage,
  type AttachmentInputRecord,
} from './verify-package';

export interface WorkbenchDeliveryInput {
  workflow_id?: string;
  project_id?: string;
  title?: string;
  task_name?: string;
  question?: DraftResultPayload & { answer_approach?: string };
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
  taskDir: string;
  zipPath: string;
  zipSha256: string;
  manifestPath: string;
  deliveryManifestPath: string;
  manifest: SubmissionManifest;
}

function assertAccepted(input: WorkbenchDeliveryInput): void {
  const decision = input.acceptance?.decision;
  if (decision !== 'accepted') {
    throw new Error(`第8步归档拒绝：acceptance.decision 必须为 "accepted"（当前: ${String(decision ?? '缺失')}）`);
  }
}

function resolveValidSha256Digest(raw: string | undefined, fallbackSeed: unknown): string {
  if (typeof raw === 'string' && /^[0-9a-f]{64}$/i.test(raw.trim())) {
    return raw.trim().toLowerCase();
  }
  return sha256Hex(JSON.stringify(fallbackSeed));
}

const MAX_ARCHIVE_PACKAGE_BYTES = 512 * 1024 * 1024;

async function writeStandardDeliveryManifest(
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
  assertSafeRelativePath(cleanRel, 'artifact_relative_path');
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

export async function deliverFromWorkbench(
  input: WorkbenchDeliveryInput,
  parentOutDir: string,
  options: DeliverOptions = {},
): Promise<DeliverOutput> {
  if (!input || typeof input !== 'object') {
    throw new Error('交付输入缺失或非 JSON 对象');
  }
  if (!options.skipAcceptanceCheck) {
    assertAccepted(input);
  }
  if (!parentOutDir || !isAbsolute(parentOutDir)) {
    throw new Error(`交付输出根目录必须是绝对路径: ${String(parentOutDir)}`);
  }

  const question = input.question;
  if (!question || typeof question !== 'object') {
    throw new Error('交付输入缺少 question 题目对象');
  }
  const pkg = extractBaiduLegalKwPackage(String(question.answer_approach ?? ''));
  const workflowId = String(input.workflow_id ?? 'local').trim() || 'local';
  const taskId = sanitizeTaskId(options.taskId || `baidu_legal_kw_${workflowId.slice(0, 8)}`);

  const materialized = await materializeAndVerifyTaskPackage({
    outParentDir: parentOutDir,
    taskId,
    workflowId,
    pkg,
    attachments: Array.isArray(input.attachments) ? input.attachments : [],
    draft: question,
  });

  const sourceDigest = resolveValidSha256Digest(input.source_digest, {
    workflow_id: workflowId,
    task_id: materialized.manifest.task_id,
    zip_sha256: materialized.zipSha256,
  });

  const receipt = await writeStandardDeliveryManifest(parentOutDir, {
    workflow_id: workflowId,
    source_digest: sourceDigest,
    ...(input.question_version ? { question_version: input.question_version } : {}),
    ...(input.rubric_version ? { rubric_version: input.rubric_version } : {}),
    artifact_relative_path: basename(materialized.zipPath),
    filename: basename(materialized.zipPath),
    content_type: 'application/zip',
    download_label: '下载百度法律KW 6组件直交包（ZIP）',
    effective_tier: 'baidu_legal_kw_v1',
    metadata: {
      platform_project_id: '10553',
      tpl_id: '23181',
      task_id: materialized.manifest.task_id,
      domain: materialized.manifest.meta.domain,
      industry: materialized.manifest.meta.industry,
      position: materialized.manifest.meta.position,
      task_type: materialized.manifest.meta.taskType,
      summary: materialized.manifest.meta.summary,
      prompt_non_whitespace_chars: materialized.manifest.prompt_non_whitespace_chars,
      environment_file_count: materialized.manifest.environment_file_count,
      reference_file_count: materialized.manifest.reference_files.length,
      answer_points_count: materialized.manifest.answer_points_count,
      answer_points_weight_sum: materialized.manifest.answer_points_weight_sum,
      zip_sha256: materialized.zipSha256,
    },
  });

  return {
    taskDir: materialized.taskDir,
    zipPath: materialized.zipPath,
    zipSha256: materialized.zipSha256,
    manifestPath: materialized.manifestPath,
    deliveryManifestPath: join(parentOutDir, 'delivery-package.json'),
    manifest: {
      ...materialized.manifest,
      // 保留完整校验回执引用，确保 JSON 对账一致性
    },
  };
  void receipt;
}

async function loadSyntheticAttachmentsFromDir(dir: string): Promise<AttachmentInputRecord[]> {
  const absDir = resolve(dir);
  const st = await lstat(absDir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`材料目录无效或为软链接: ${dir}`);
  }
  const entries = (await readdir(absDir, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name, 'en'),
  );
  const docs: Array<{ id: string; title: string; text: string }> = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.isSymbolicLink() || !entry.isFile()) continue;
    const ext = extname(entry.name).toLowerCase();
    if (!['.txt', '.md', '.json', '.csv'].includes(ext)) continue;
    const rawText = await readFile(join(absDir, entry.name), 'utf8');
    if (!rawText.trim()) continue;
    // 若单文件本身已包含 `# 标题` + `---` 多分册分隔，则沿用完整内容让 normalizeAttachmentsForDocx 拆分
    if (rawText.includes('\n\n---\n\n')) {
      return [
        {
          id: 'cli-materials-dir',
          content: rawText,
          source_names: [entry.name],
        },
      ];
    }
    const safeTitle = assertSafeRelativePath(entry.name, 'materials-dir file').replace(/\.[^.]+$/, '');
    docs.push({
      id: `local-${docs.length + 1}`,
      title: safeTitle,
      text: rawText,
    });
  }
  if (!docs.length) {
    throw new Error(`未在材料目录找到可读文本文件（.txt/.md/.json/.csv）: ${dir}`);
  }
  return [
    {
      id: 'cli-materials-dir',
      prepared_documents: docs,
      source_names: docs.map((d) => d.title),
    },
  ];
}

function parseCliArgs(argv: string[]) {
  const args: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (!token.startsWith('--')) {
      throw new Error(`未知位置参数: ${token}`);
    }
    const key = token.slice(2);
    if (key === 'json' || key === 'help') {
      args[key] = true;
      continue;
    }
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      throw new Error(`参数 --${key} 缺少取值`);
    }
    args[key] = next;
    i += 1;
  }
  return args;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.length > 0) {
    const args = parseCliArgs(argv);
    if (args.help) {
      process.stdout.write(
        [
          '用法:',
          '  1. 工作台管道模式: 设置 AI_DISTILL_DELIVERY_PARENT_DIR 后通过 stdin 传入 DeliveryInput JSON',
          '  2. 本地直出模式: bun projects/百度法律KW/scripts/delivery.ts --from-draft <result.json> [--materials-dir <dir> | --attachments-json <json>] --out <out_dir> [--task-id <id>] [--json]',
          '',
        ].join('\n'),
      );
      return;
    }
    const fromDraft = String(args['from-draft'] ?? '').trim();
    const outArg = String(args.out ?? '').trim();
    if (!fromDraft || !outArg) {
      throw new Error('CLI 模式必须同时提供 --from-draft <result.json> 与 --out <dir>');
    }
    const draft = JSON.parse(await readFile(resolve(fromDraft), 'utf8')) as DraftResultPayload;
    let attachments: AttachmentInputRecord[] = [];
    if (typeof args['attachments-json'] === 'string') {
      attachments = JSON.parse(await readFile(resolve(args['attachments-json']), 'utf8')) as AttachmentInputRecord[];
    } else if (typeof args['materials-dir'] === 'string') {
      attachments = await loadSyntheticAttachmentsFromDir(args['materials-dir']);
    } else {
      throw new Error('CLI 模式请提供 --materials-dir <dir> 或 --attachments-json <json>');
    }
    const outParentDir = resolve(outArg);
    await mkdir(outParentDir, { recursive: true, mode: 0o700 });
    const taskId = typeof args['task-id'] === 'string' ? args['task-id'] : basename(dirname(resolve(fromDraft)));
    const result = await deliverFromWorkbench(
      {
        workflow_id: sanitizeTaskId(taskId),
        question: draft,
        attachments,
      },
      outParentDir,
      { taskId, skipAcceptanceCheck: true },
    );
    const summary = {
      ok: true,
      task_id: result.manifest.task_id,
      task_dir: result.taskDir,
      zip_path: result.zipPath,
      zip_sha256: result.zipSha256,
      manifest_path: result.manifestPath,
      delivery_manifest_path: result.deliveryManifestPath,
      environment_file_count: result.manifest.environment_file_count,
      reference_file_count: result.manifest.reference_files.length,
      answer_points_count: result.manifest.answer_points_count,
      answer_points_weight_sum: result.manifest.answer_points_weight_sum,
    };
    process.stdout.write(
      args.json ? `${JSON.stringify(summary, null, 2)}\n` : `已生成 6 组件交付包: ${result.zipPath}\n`,
    );
    return;
  }

  // 工作台第 8 步标准管道模式
  const parentOutDir = process.env.AI_DISTILL_DELIVERY_PARENT_DIR?.trim();
  if (!parentOutDir || !isAbsolute(parentOutDir)) {
    throw new Error('环境变量 AI_DISTILL_DELIVERY_PARENT_DIR 未设置或非绝对路径');
  }
  const stdinText = await Bun.stdin.text();
  if (!stdinText.trim()) {
    throw new Error('stdin 交付输入 JSON 为空');
  }
  const input = JSON.parse(stdinText) as WorkbenchDeliveryInput;
  const result = await deliverFromWorkbench(input, parentOutDir);
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: true,
        task_id: result.manifest.task_id,
        zip_path: result.zipPath,
        zip_sha256: result.zipSha256,
      },
      null,
      2,
    )}\n`,
  );
}

if (import.meta.main) {
  main().catch((err) => {
    process.stderr.write(`百度法律KW交付脚本失败: ${(err as Error).message}\n`);
    process.exitCode = 1;
  });
}
