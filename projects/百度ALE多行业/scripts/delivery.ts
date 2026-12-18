/**
 * 职责：百度一言平台 ID 10566（`百度ALE多行业`）第 8 步归档交付子进程与离线包生成入口（`scripts/delivery.ts`）：
 * - 通过 `AI_DISTILL_DELIVERY_PARENT_DIR` + 标准输入接收 `archive.ts` 准备的冻结材料与已核验组件 9 盲测目录（零数据库权限）；
 * - 调用 `assembleAndVerifyBaiduAlePackage()` 执行 `CHK-01..CHK-06` 门禁并在 `<outputParentDir>/<task_id>/` 生成全部 9 组件产物、核对表、平台填报核对卡与 `submission_manifest.json`；
 * - 若附带真实有效的 `baidu_ale_staged`（或 `--staged-task-dir`），同步打包 `组件9_模型盲测轨迹与跑分包.zip` 与 `blind_score_report.json`；否则显式标记 `package_verified_only`（绝不伪造轨迹）；
 * - 打包 `<task_id>.zip` 并调用 `writeStandardDeliveryManifest()` 写入标准 `delivery-package.json`。
 * 边界：禁直连 PG/SQLite；禁伪造模型轨迹与跑分；绝不透传任何凭证。
 */
import { existsSync } from 'node:fs';
import { copyFile, lstat, mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DELIVERY_PACKAGE_MANIFEST_FILENAME,
  type StandardDeliveryPackageManifest,
} from '../../../server/project-cage/contract';
import type { CagedMaterialAttachmentInput } from '../../../server/project-cage/deterministic-materials';
import type { BaiduAleDeliveryInput, BaiduAleStagedRef } from './archive';
import {
  BAIDU_ALE_FORBIDDEN_FILENAMES,
  BAIDU_ALE_PROJECT_KEY,
  extractBaiduAlePackage,
  isSafeRelativePath,
  renderOutputContractMd,
  renderPlatformCardMd,
  renderSoftwareEnvMd,
  sha256Hex,
  stripLeadingKnownPrefix,
} from './contracts';
import { assembleAndVerifyBaiduAlePackage, buildZipFromDirectory } from './verify-package';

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

export interface BaiduAleSubmissionManifest {
  schema_version: 'baidu_ale_10566.submission_manifest.v1';
  task_id: string;
  workflow_id: string;
  package_mode: 'full_with_blind_eval' | 'blind_eval_failed_or_partial' | 'package_verified_only';
  public_input_digest: string;
  question_version: string;
  rubric_version: string;
  components: {
    c1_basic_info: { l1: string; l2: string; title: string };
    c2_prompt: string;
    c3_input_files: string[];
    c3_input_dir_files: string[];
    c4_software_env_text: string;
    c5_output_contract_text: string;
    c5_output_contract_files: string[];
    c6_reference_files: string[];
    c7_neg_fixture_files: string[];
    c8_rubrics: Array<{ desc: string; weight: number }>;
    c9_blind_eval_files: string[];
  };
  input_stats: {
    file_count: number;
    total_bytes: number;
  };
  file_sha256: Record<string, string>;
  blind_eval_summary?: Record<string, unknown>;
  generated_at: string;
}

async function copyVerifiedRegularFile(src: string, dst: string): Promise<string> {
  const st = await lstat(src);
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new Error(`禁止复制符号链接或非普通文件: ${src}`);
  }
  const bytes = await readFile(src);
  await writeFile(dst, bytes, { mode: 0o600 });
  return sha256Hex(bytes);
}

async function attachUploadGroup(params: {
  taskDir: string;
  relFiles: string[];
  zipRelName: string;
  alwaysIncludeManifestFile?: string;
  fileHashes: Record<string, string>;
}): Promise<string[]> {
  const items: string[] = [];
  if (params.alwaysIncludeManifestFile) {
    items.push(params.alwaysIncludeManifestFile);
  }
  const candidates = [...params.relFiles];
  // 平台 fileUpload 组件单栏 max_count = 10；<=10 时直传明细，>10 自动打整包 zip 并保留首份说明
  const totalIfFlat = items.length + candidates.length;
  if (totalIfFlat <= 10) {
    for (const rel of candidates) {
      if (!params.fileHashes[rel]) {
        const bytes = await readFile(join(params.taskDir, rel));
        params.fileHashes[rel] = sha256Hex(bytes);
      }
      items.push(rel);
    }
    return items;
  }

  // Pack candidates into zip under a subdirectory matching parent folder
  const firstDir = candidates[0]?.split('/')[0];
  if (!firstDir) return items;
  const zipAbs = join(params.taskDir, params.zipRelName);
  const zipRes = await buildZipFromDirectory(join(params.taskDir, firstDir), zipAbs);
  params.fileHashes[params.zipRelName] = zipRes.zipSha256;
  items.push(params.zipRelName);
  return items;
}

export async function deliverFromWorkbench(
  input: BaiduAleDeliveryInput,
  outputParentDir: string,
): Promise<{
  taskId: string;
  taskDir: string;
  zipPath: string;
  zipSha256: string;
  zipBytes: number;
  packageMode: BaiduAleSubmissionManifest['package_mode'];
  manifestPath: string;
}> {
  const parentDir = resolve(outputParentDir);
  await mkdir(parentDir, { recursive: true, mode: 0o700 });

  const assembled = await assembleAndVerifyBaiduAlePackage({
    draft: input.question,
    attachments: input.attachments ?? [],
    outputParentDir: parentDir,
    workflowId: input.workflow_id,
    placeUnderTaskIdSubdir: true,
  });

  const taskDir = assembled.taskDir;
  const fileHashes: Record<string, string> = {};

  const recordHash = async (rel: string): Promise<string> => {
    const bytes = await readFile(join(taskDir, rel));
    const h = sha256Hex(bytes);
    fileHashes[rel] = h;
    return h;
  };

  await Promise.all([
    recordHash('输入文件清单说明.md'),
    recordHash('组件3_输入附件包.zip'),
    recordHash('组件2_Prompt题目.md'),
    recordHash('组件4_软件环境与算力时限声明.md'),
    recordHash('组件5_输出契约/输出契约.md'),
    recordHash('组件7_错误产物负样例/负样例说明.md'),
    recordHash('组件8_考点清单.json'),
    recordHash('考点清单核对表.xlsx'),
    recordHash('validation_report.json'),
  ]);

  const inputDirFiles = assembled.inputFiles.map((f) => {
    const rel = `组件3_输入附件/${f.name}`;
    fileHashes[rel] = f.sha256;
    return rel;
  });

  const ocExtraFiles = assembled.outputContractFiles.map((f) => {
    const rel = `组件5_输出契约/${f.relInContractDir}`;
    fileHashes[rel] = f.sha256;
    return rel;
  });

  const refExplanationMd = [
    `# 参考产物与计算过程说明 · ${assembled.taskId}`,
    '',
    '## 一、满分成品文件清单',
    ...assembled.referenceFiles.map(
      (f) => `- \`output/${f.relInRefDir}\`（${f.bytes} bytes，SHA-256: \`${f.sha256}\`）`,
    ),
    '',
    '## 二、核心核定结论与计算推导过程',
    String((input.question as any)?.reference_answer ?? '').trim() || '详见同目录参考产物工作簿公式与正式文书。',
    '',
  ].join('\n');
  await writeFile(join(taskDir, '参考产物与计算过程说明.md'), refExplanationMd, {
    encoding: 'utf8',
    mode: 0o600,
  });
  await recordHash('参考产物与计算过程说明.md');

  const refFiles = assembled.referenceFiles.map((f) => {
    const rel = `组件6_参考产物/${f.relInRefDir}`;
    fileHashes[rel] = f.sha256;
    return rel;
  });

  const negFiles = [
    '组件7_错误产物负样例/负样例说明.md',
    ...assembled.negFixtureFiles.map((f) => {
      const rel = `组件7_错误产物负样例/${f.relInNegDir}`;
      fileHashes[rel] = f.sha256;
      return rel;
    }),
  ];

  // 组件 9：处理已核验盲测产物（未盲测时明确标记 package_verified_only，严禁伪造）
  let packageMode: BaiduAleSubmissionManifest['package_mode'] = 'package_verified_only';
  const c9Files: string[] = [];
  let blindSummaryText = '';
  let blindEvalSummary: Record<string, unknown> | undefined;

  const staged = input.baidu_ale_staged;
  if (staged?.has_component9_zip && staged.staged_task_dir) {
    const srcZip = join(staged.staged_task_dir, staged.component9_zip_name || '组件9_模型盲测轨迹与跑分包.zip');
    const dstZipRel = '组件9_模型盲测轨迹与跑分包.zip';
    const dstZipAbs = join(taskDir, dstZipRel);
    const zipSha = await copyVerifiedRegularFile(srcZip, dstZipAbs);
    fileHashes[dstZipRel] = zipSha;
    c9Files.push(dstZipRel);

    const srcRep = join(staged.staged_task_dir, 'blind_score_report.json');
    if (existsSync(srcRep)) {
      const repSha = await copyVerifiedRegularFile(srcRep, join(taskDir, 'blind_score_report.json'));
      fileHashes['blind_score_report.json'] = repSha;
    }

    const rep: any = staged.blind_report;
    const passed = Boolean(rep?.passed ?? staged.blind_passed);
    packageMode = passed ? 'full_with_blind_eval' : 'blind_eval_failed_or_partial';
    if (rep?.scores) {
      const bs = rep.scores.blind_solver;
      const ns = rep.scores.neg_fixture;
      const rs = rep.scores.reference_files;
      blindEvalSummary = {
        passed,
        solver_model: rep.solver?.model,
        solver_exec_status: rep.solver?.exec_status,
        blind_score_100: bs?.score_100,
        neg_fixture_score_100: ns?.score_100,
        reference_score_100: rs?.score_100,
        gates: rep.gates,
      };
      blindSummaryText = [
        `  - **盲测结论**：\`${passed ? 'PASS' : 'FAIL'}\`（模型 \`${rep.solver?.model ?? '-'}\`，状态 \`${rep.solver?.exec_status ?? '-'}\`）`,
        `  - **三路裁判分**：盲测模型 \`${bs?.score_100 ?? '-'}%\` | 负样例 \`${ns?.score_100 ?? '-'}%\` | 参考成品 \`${rs?.score_100 ?? '-'}%\``,
      ].join('\n');
    }
  } else {
    await writeFile(
      join(taskDir, '组件9_盲测状态说明.md'),
      [
        '# 组件 9：模型盲测状态说明',
        '',
        '- **当前状态**：`package_verified_only`（本包已完成 0 槽确定性物理外壳、12×41 枚举、输入附件 100KB/5件、三向 SHA-256 与 OOXML 公式门禁核验，尚未绑定真实模型盲测轨迹）。',
        '- **下一步**：请运行 `bun projects/百度ALE多行业/scripts/blind-eval.ts --workflow ' +
          input.workflow_id +
          '` 完成真实零剧透盲测与三路裁判打分后，再重新执行第 8 步归档。',
        '',
      ].join('\n'),
      { encoding: 'utf8', mode: 0o600 },
    );
    await recordHash('组件9_盲测状态说明.md');
  }

  const c3UploadFiles =
    assembled.inputFiles.length + 1 <= 10
      ? ['输入文件清单说明.md', ...inputDirFiles]
      : ['输入文件清单说明.md', '组件3_输入附件包.zip'];

  const c5UploadFiles = await attachUploadGroup({
    taskDir,
    relFiles: ocExtraFiles,
    zipRelName: '组件5_输出契约模板包.zip',
    fileHashes,
  });

  const c6UploadFiles = await attachUploadGroup({
    taskDir,
    relFiles: refFiles,
    zipRelName: '组件6_参考产物包.zip',
    alwaysIncludeManifestFile: '参考产物与计算过程说明.md',
    fileHashes,
  });

  const c7UploadFiles = await attachUploadGroup({
    taskDir,
    relFiles: negFiles,
    zipRelName: '组件7_错误产物负样例包.zip',
    fileHashes,
  });

  const cardMd = renderPlatformCardMd({
    taskId: assembled.taskId,
    pkg: assembled.pkg,
    inputCount: assembled.inputFiles.length,
    inputTotalBytes: assembled.inputFiles.reduce((s, r) => s + r.bytes, 0),
    refNames: assembled.referenceFiles.map((r) => r.relInRefDir),
    negNames: assembled.negFixtureFiles.map((n) => n.relInNegDir),
    hasBlindEval: c9Files.length > 0,
    blindSummaryText,
  });
  await writeFile(join(taskDir, '平台填报核对卡.md'), cardMd, { encoding: 'utf8', mode: 0o600 });
  await recordHash('平台填报核对卡.md');

  const submissionManifest: BaiduAleSubmissionManifest = {
    schema_version: 'baidu_ale_10566.submission_manifest.v1',
    task_id: assembled.taskId,
    workflow_id: input.workflow_id,
    package_mode: packageMode,
    public_input_digest: assembled.publicInputDigest,
    question_version: String(input.question_version ?? ''),
    rubric_version: String(input.rubric_version ?? ''),
    components: {
      c1_basic_info: {
        l1: assembled.pkg.basic_info.l1.trim(),
        l2: assembled.pkg.basic_info.l2.trim(),
        title: assembled.pkg.basic_info.title.trim(),
      },
      c2_prompt: assembled.pkg.prompt.trim(),
      c3_input_files: c3UploadFiles,
      c3_input_dir_files: inputDirFiles,
      c4_software_env_text: renderSoftwareEnvMd(assembled.pkg),
      c5_output_contract_text: renderOutputContractMd(assembled.pkg),
      c5_output_contract_files: c5UploadFiles,
      c6_reference_files: c6UploadFiles,
      c7_neg_fixture_files: c7UploadFiles,
      c8_rubrics: assembled.pkg.rubrics.map((r) => ({
        desc: r.desc.trim(),
        weight: Number(r.weight),
      })),
      c9_blind_eval_files: c9Files,
    },
    input_stats: {
      file_count: assembled.inputFiles.length,
      total_bytes: assembled.inputFiles.reduce((s, r) => s + r.bytes, 0),
    },
    file_sha256: fileHashes,
    ...(blindEvalSummary ? { blind_eval_summary: blindEvalSummary } : {}),
    generated_at: new Date().toISOString(),
  };

  const manifestPath = join(taskDir, 'submission_manifest.json');
  await writeFile(manifestPath, `${JSON.stringify(submissionManifest, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });

  const zipName = `${assembled.taskId}.zip`;
  const zipPath = join(parentDir, zipName);
  const zipRes = await buildZipFromDirectory(taskDir, zipPath, assembled.taskId);

  const stZip = await stat(zipPath);
  if (stZip.size <= 0) {
    throw new Error(`交付 ZIP 为空: ${zipPath}`);
  }

  await writeStandardDeliveryManifest(parentDir, {
    workflow_id: input.workflow_id,
    source_digest: input.source_digest,
    question_version: input.question_version,
    rubric_version: input.rubric_version,
    artifact_relative_path: zipName,
    filename: zipName,
    content_type: 'application/zip',
    download_label: '百度ALE多行业 9组件交付包',
    effective_tier: packageMode,
    metadata: {
      task_id: assembled.taskId,
      l1: assembled.pkg.basic_info.l1.trim(),
      l2: assembled.pkg.basic_info.l2.trim(),
      title: assembled.pkg.basic_info.title.trim(),
      public_input_digest: assembled.publicInputDigest,
      package_mode: packageMode,
      input_count: assembled.inputFiles.length,
      rubric_count: assembled.pkg.rubrics.length,
      zip_sha256: zipRes.zipSha256,
      zip_bytes: zipRes.zipBytes,
    },
  });

  return {
    taskId: assembled.taskId,
    taskDir,
    zipPath,
    zipSha256: zipRes.zipSha256,
    zipBytes: zipRes.zipBytes,
    packageMode,
    manifestPath,
  };
}

async function readStdinAll(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function loadMaterialsFromDir(materialsDir: string): Promise<CagedMaterialAttachmentInput[]> {
  const absDir = resolve(materialsDir);
  const entries = await readdir(absDir, { withFileTypes: true });
  const origFiles: Array<{ name: string; sha256: string; content_base64: string }> = [];
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    if (!e.isFile() || BAIDU_ALE_FORBIDDEN_FILENAMES.has(e.name) || e.name.startsWith('.') || e.name === '输入文件清单说明.md') {
      continue;
    }
    const bytes = await readFile(join(absDir, e.name));
    origFiles.push({
      name: e.name,
      sha256: sha256Hex(bytes),
      content_base64: Buffer.from(bytes).toString('base64'),
    });
  }
  return [{ id: 'local-dir', name: 'local-materials', original_files: origFiles }];
}

function isSafeSingleSegment(seg: string): boolean {
  return (
    Boolean(seg) &&
    seg !== '.' &&
    seg !== '..' &&
    !seg.includes('/') &&
    !seg.includes('\\') &&
    !/[\x00-\x1f\x7f]/.test(seg)
  );
}

async function assertNoSymlinksRecursive(dir: string, rootBound: string): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const ent of entries) {
    const p = join(dir, ent.name);
    const st = await lstat(p);
    if (st.isSymbolicLink()) {
      throw new Error(`禁止归档包含符号链接的暂存路径: ${p}`);
    }
    const rp = await realpath(p);
    if (!rp.startsWith(`${rootBound}${sep}`)) {
      throw new Error(`暂存路径越出存储根目录: ${p}`);
    }
    if (st.isDirectory()) {
      await assertNoSymlinksRecursive(rp, rootBound);
    }
  }
}

async function tryReadVerifiedExportDirMaterials(
  declaredNames: string[],
  deliveryParentDir: string,
): Promise<CagedMaterialAttachmentInput[] | undefined> {
  if (declaredNames.length === 0 || !existsSync(deliveryParentDir)) return undefined;
  const realParent = await realpath(resolve(deliveryParentDir)).catch(() => null);
  if (!realParent) return undefined;

  let allowedDocxShas: Set<string> | null = null;
  for (const mfName of ['material-docx-manifest.json', 'redacted-docx-manifest.json']) {
    const mfPath = join(realParent, mfName);
    const st = await lstat(mfPath).catch(() => null);
    if (st?.isFile() && !st.isSymbolicLink()) {
      try {
        const parsed = JSON.parse(await readFile(mfPath, 'utf8'));
        if (Array.isArray(parsed?.materials) && parsed.materials.length > 0) {
          allowedDocxShas = new Set(
            parsed.materials
              .map((m: any) => String(m?.docx_sha256 ?? '').trim().toLowerCase())
              .filter((s: string) => /^[a-f0-9]{64}$/.test(s)),
          );
          break;
        }
      } catch {
        allowedDocxShas = null;
      }
    }
  }

  const fromResultDir: Array<{ name: string; sha256: string; content_base64: string }> = [];
  let allMatchedInResultDir = true;
  for (const name of declaredNames) {
    if (!isSafeSingleSegment(name)) {
      allMatchedInResultDir = false;
      break;
    }
    const fp = join(realParent, name);
    const st = await lstat(fp).catch(() => null);
    if (!st?.isFile() || st.isSymbolicLink()) {
      allMatchedInResultDir = false;
      break;
    }
    const rp = await realpath(fp).catch(() => null);
    if (rp !== fp) {
      allMatchedInResultDir = false;
      break;
    }
    const bytes = await readFile(fp);
    const sha = sha256Hex(bytes);
    if (allowedDocxShas && allowedDocxShas.size > 0 && name.toLowerCase().endsWith('.docx') && !allowedDocxShas.has(sha)) {
      allMatchedInResultDir = false;
      break;
    }
    fromResultDir.push({
      name,
      sha256: sha,
      content_base64: Buffer.from(bytes).toString('base64'),
    });
  }
  if (allMatchedInResultDir && fromResultDir.length === declaredNames.length) {
    return [{ id: 'verified-export-dir', name: 'verified-export-dir', original_files: fromResultDir }];
  }

  // Raw passthrough fallback from sibling ../原件 (<8hex>_<original_name>)
  const origDirCandidate = resolve(realParent, '..', '原件');
  const origDirStat = await lstat(origDirCandidate).catch(() => null);
  if (origDirStat?.isDirectory() && !origDirStat.isSymbolicLink()) {
    const realOrigDir = await realpath(origDirCandidate).catch(() => null);
    if (realOrigDir === origDirCandidate) {
      const entries = await readdir(realOrigDir, { withFileTypes: true });
      const byOriginalName = new Map<string, string>();
      for (const ent of entries) {
        if (!ent.isFile() || ent.isSymbolicLink()) continue;
        const stripped = ent.name.replace(/^[0-9a-f]{8}_/i, '');
        if (!byOriginalName.has(stripped)) {
          byOriginalName.set(stripped, join(realOrigDir, ent.name));
        }
      }
      const rawMatched: Array<{ name: string; sha256: string; content_base64: string }> = [];
      let allRawOk = true;
      for (const name of declaredNames) {
        const fp = byOriginalName.get(name);
        if (!fp) {
          allRawOk = false;
          break;
        }
        const st = await lstat(fp).catch(() => null);
        if (!st?.isFile() || st.isSymbolicLink()) {
          allRawOk = false;
          break;
        }
        const bytes = await readFile(fp);
        rawMatched.push({
          name,
          sha256: sha256Hex(bytes),
          content_base64: Buffer.from(bytes).toString('base64'),
        });
      }
      if (allRawOk && rawMatched.length === declaredNames.length) {
        return [{ id: 'verified-original-dir', name: 'verified-original-dir', original_files: rawMatched }];
      }
    }
  }

  return undefined;
}

async function hydrateAttachmentsInDeliverySubprocess(
  input: BaiduAleDeliveryInput,
  deliveryParentDir: string,
): Promise<CagedMaterialAttachmentInput[] | undefined> {
  const { pkg } = extractBaiduAlePackage(input.question, input.workflow_id);
  const declaredNames = pkg.input_manifest
    .map((m) => basename(stripLeadingKnownPrefix(m.filename.trim(), ['input/environment/', '组件3_输入附件/'])))
    .filter(Boolean);
  if (declaredNames.length === 0) return undefined;

  const localFirst = await tryReadVerifiedExportDirMaterials(declaredNames, deliveryParentDir);
  if (localFirst) return localFirst;

  if (isSafeSingleSegment(input.workflow_id)) {
    const apiBase = (process.env.AI_DISTILL_API_BASE || 'http://127.0.0.1:3700').replace(/\/+$/, '');
    await fetch(`${apiBase}/api/workflows/${encodeURIComponent(input.workflow_id)}/material-docx`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ combined: false }),
    }).catch(() => null);
    const afterExport = await tryReadVerifiedExportDirMaterials(declaredNames, deliveryParentDir);
    if (afterExport) return afterExport;
  }

  return undefined;
}

async function hydrateStagedBlindEvalInDeliverySubprocess(
  input: BaiduAleDeliveryInput,
): Promise<BaiduAleStagedRef | undefined> {
  if (!isSafeSingleSegment(input.workflow_id)) return undefined;
  const { taskId } = extractBaiduAlePackage(input.question, input.workflow_id);
  if (!isSafeSingleSegment(taskId)) return undefined;

  const storageCandidate = resolve(dirname(fileURLToPath(import.meta.url)), '../../../.storage');
  const rootStat = await lstat(storageCandidate).catch(() => null);
  if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) return undefined;
  const realStorageRoot = await realpath(storageCandidate).catch(() => null);
  if (!realStorageRoot) return undefined;

  const segments = [input.workflow_id, 'custom-steps', BAIDU_ALE_PROJECT_KEY, 'staged', 'tasks', taskId];
  let cursor = realStorageRoot;
  for (const seg of segments) {
    if (!isSafeSingleSegment(seg)) return undefined;
    const next = join(cursor, seg);
    const st = await lstat(next).catch(() => null);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return undefined;
    cursor = next;
  }
  const realStagedTaskDir = await realpath(cursor).catch(() => null);
  if (!realStagedTaskDir || realStagedTaskDir !== cursor) return undefined;
  const rel = relative(realStorageRoot, realStagedTaskDir);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) || !realStagedTaskDir.startsWith(`${realStorageRoot}${sep}`)) {
    return undefined;
  }

  await assertNoSymlinksRecursive(realStagedTaskDir, realStorageRoot);

  const digestPath = join(
    realStorageRoot,
    input.workflow_id,
    'custom-steps',
    BAIDU_ALE_PROJECT_KEY,
    'staged',
    '.source-digest.json',
  );
  const digestStat = await lstat(digestPath).catch(() => null);
  if (!digestStat?.isFile() || digestStat.isSymbolicLink()) return undefined;

  let parsedDigest: any = null;
  try {
    parsedDigest = JSON.parse(await readFile(digestPath, 'utf8'));
  } catch {
    return undefined;
  }

  const stagedWf = String(parsedDigest?.workflow_id ?? '').trim();
  if (stagedWf && stagedWf !== input.workflow_id) return undefined;

  const curSd = String(input.source_digest ?? '').trim();
  const stagedSd = String(parsedDigest?.source_digest ?? '').trim();
  if (curSd && stagedSd && curSd !== stagedSd) return undefined;

  const curQv = String(input.question_version ?? '').trim();
  const curRv = String(input.rubric_version ?? '').trim();
  const stagedQv = String(parsedDigest?.question_version ?? '').trim();
  const stagedRv = String(parsedDigest?.rubric_version ?? '').trim();
  if ((curQv && stagedQv && curQv !== stagedQv) || (curRv && stagedRv && curRv !== stagedRv)) {
    return undefined;
  }

  const comp9ZipName = '组件9_模型盲测轨迹与跑分包.zip';
  const comp9ZipPath = join(realStagedTaskDir, comp9ZipName);
  const reportPath = join(realStagedTaskDir, 'blind_score_report.json');
  const [zipStat, repStat] = await Promise.all([
    lstat(comp9ZipPath).catch(() => null),
    lstat(reportPath).catch(() => null),
  ]);
  if (!zipStat?.isFile() || zipStat.isSymbolicLink()) return undefined;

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
    staged_task_dir: realStagedTaskDir,
    question_version: stagedQv || curQv,
    rubric_version: stagedRv || curRv,
    public_input_digest: String(parsedDigest?.public_input_digest ?? ''),
    blind_passed: Boolean(blindReport?.passed === true || parsedDigest?.blind_passed === true),
    has_component9_zip: true,
    component9_zip_name: comp9ZipName,
    ...(blindReport ? { blind_report: blindReport } : {}),
  };
}

async function main(): Promise<void> {
  const deliveryParentDir = process.env.AI_DISTILL_DELIVERY_PARENT_DIR?.trim();
  if (deliveryParentDir) {
    const raw = await readStdinAll();
    const input = JSON.parse(raw) as BaiduAleDeliveryInput;
    if (!Array.isArray(input.attachments) || input.attachments.length === 0) {
      const hydrated = await hydrateAttachmentsInDeliverySubprocess(input, deliveryParentDir);
      if (hydrated) {
        input.attachments = hydrated;
      }
    }
    if (!input.baidu_ale_staged) {
      const staged = await hydrateStagedBlindEvalInDeliverySubprocess(input);
      if (staged) {
        input.baidu_ale_staged = staged;
      }
    }
    const out = await deliverFromWorkbench(input, deliveryParentDir);
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  const args = process.argv.slice(2);
  const getOpt = (flag: string): string | undefined => {
    const idx = args.indexOf(flag);
    return idx >= 0 ? args[idx + 1] : undefined;
  };
  const draftPath = getOpt('--from-draft');
  const materialsDir = getOpt('--materials-dir');
  const outDir = getOpt('--out');
  const stagedTaskDir = getOpt('--staged-task-dir');
  if (!draftPath || !materialsDir || !outDir) {
    throw new Error(
      '用法: bun projects/百度ALE多行业/scripts/delivery.ts --from-draft <result.json> --materials-dir <dir> --out <dir> [--staged-task-dir <dir>]',
    );
  }
  const question = JSON.parse(await readFile(resolve(draftPath), 'utf8'));
  const attachments = await loadMaterialsFromDir(materialsDir);

  let stagedRef: BaiduAleStagedRef | undefined;
  if (stagedTaskDir) {
    const absStaged = resolve(stagedTaskDir);
    const zipPath = join(absStaged, '组件9_模型盲测轨迹与跑分包.zip');
    const repPath = join(absStaged, 'blind_score_report.json');
    if (existsSync(zipPath)) {
      const blindReport = existsSync(repPath) ? JSON.parse(await readFile(repPath, 'utf8')) : undefined;
      stagedRef = {
        task_id: basename(absStaged),
        staged_task_dir: absStaged,
        question_version: String(question.question_version ?? 'local'),
        rubric_version: String(question.rubric_version ?? 'local'),
        public_input_digest: String(blindReport?.public_input_digest ?? ''),
        blind_passed: Boolean(blindReport?.passed === true),
        has_component9_zip: true,
        component9_zip_name: '组件9_模型盲测轨迹与跑分包.zip',
        ...(blindReport ? { blind_report: blindReport } : {}),
      };
    }
  }

  const input: BaiduAleDeliveryInput = {
    workflow_id: getOpt('--workflow-id') || '00000000-0000-4000-8000-000000000000',
    project_id: '00000000-0000-4000-8000-000000000001',
    title: String(question?.task_name || '本地测试交付'),
    parent_name: '百度ALE多行业',
    phase_name: '第一期',
    source_key: null,
    question_version: String(question.question_version ?? 'local'),
    rubric_version: String(question.rubric_version ?? 'local'),
    source_digest: getOpt('--source-digest') || 'local-source-digest',
    question,
    attachments,
    ...(stagedRef ? { baidu_ale_staged: stagedRef } : {}),
  };

  const out = await deliverFromWorkbench(input, resolve(outDir));
  console.log(JSON.stringify(out, null, 2));
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`[baidu-ale-delivery] 失败: ${(err as Error).message}`);
    process.exit(1);
  });
}
