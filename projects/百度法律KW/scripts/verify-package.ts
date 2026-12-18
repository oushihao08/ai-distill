/**
 * 职责：把已提取且通过静态契约校验的 `BAIDU_LEGAL_KW_PACKAGE_JSON` 与工作台冻结材料
 * 落地物化为百度 `tpl_id=23181` 全 6 组件实体交付包目录 `<task_id>/` 与 `<task_id>.zip`，
 * 并执行全量确定性物理核查（ZIP central directory / `testzip()`、环境文件 >=10 计数、
 * 输入/参考产物 SHA-256 零重合、`office_lint.py` 活公式与 XML 校验、`答复要点` 权重闭合）。
 *
 * 关键入口：`materializeAndVerifyTaskPackage()`。
 * 副作用：写入 `<outParentDir>/<task_id>/` 全部文件与 `<outParentDir>/<task_id>.zip`，
 * 调用 Python `zipfile` 与本项目 `scripts/office_lint.py`。
 */
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildDeterministicPreparedDocxFiles,
  type CagedMaterialSourceDoc,
} from '../../../server/project-cage/deterministic-materials';
import {
  BAIDU_PLATFORM_PROJECT_ID,
  BAIDU_PLATFORM_TEMPLATE_ID,
  BAIDU_SUBMISSION_SCHEMA_VERSION,
  PLATFORM_CONSTRAINTS,
  assertSafeRelativePath,
  buildAnswerPointsChecklistXlsx,
  buildSubmissionCardMarkdown,
  countNonWhitespaceChars,
  decodePackageFileBytes,
  inferMimeTypeFromFilename,
  sanitizeTaskId,
  sha256Hex,
  validateBaiduLegalKwPackageContract,
  type BaiduLegalKwAuthorPackage,
  type DraftResultPayload,
  type OfficeLintReportItem,
  type SubmissionFileEntry,
  type SubmissionManifest,
} from './contracts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
export const PROJECT_ROOT = resolve(__dirname, '..');
export const OFFICE_LINT_SCRIPT = join(__dirname, 'office_lint.py');

export interface AttachmentInputRecord {
  id?: string;
  sha256?: string;
  content?: string;
  source_names?: string[];
  prepared_documents?: ReadonlyArray<CagedMaterialSourceDoc>;
}

export interface MaterializeVerifyOptions {
  outParentDir: string;
  taskId: string;
  workflowId: string;
  pkg: BaiduLegalKwAuthorPackage;
  attachments: ReadonlyArray<AttachmentInputRecord>;
  draft?: DraftResultPayload;
}

/**
 * 若某附件暂缺 `prepared_documents`（例如未经分册提取的回退包），确定性按 `# 标题` / `---`
 * 分割段落构造等价分册对象，与 `skill/assets/map_attachment_names.py` 完全一致。
 */
export function normalizeAttachmentsForDocx(
  attachments: ReadonlyArray<AttachmentInputRecord>,
): Array<{ id?: string; prepared_documents: CagedMaterialSourceDoc[] }> {
  const normalized: Array<{ id?: string; prepared_documents: CagedMaterialSourceDoc[] }> = [];
  let seq = 0;

  for (const [attIdx, att] of attachments.entries()) {
    if (Array.isArray(att?.prepared_documents) && att.prepared_documents.length > 0) {
      normalized.push({
        ...(att.id ? { id: att.id } : {}),
        prepared_documents: [...att.prepared_documents],
      });
      seq += att.prepared_documents.length;
      continue;
    }
    const content = typeof att?.content === 'string' ? att.content.trim() : '';
    if (!content) continue;
    const blocks = content.split(/\n\n---\n\n/).map((b) => b.trim()).filter(Boolean);
    const syntheticDocs: CagedMaterialSourceDoc[] = blocks.map((block, bIdx) => {
      const lines = block
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const firstLine = lines[0] ?? '';
      const title = firstLine.startsWith('#')
        ? firstLine.replace(/^#+\s*/, '').trim() || `材料${seq + bIdx + 1}`
        : firstLine.slice(0, 120) || att.source_names?.[bIdx] || `材料${attIdx + 1}-${bIdx + 1}`;
      return {
        id: `synthetic-${attIdx + 1}-${bIdx + 1}`,
        title,
        text: block,
      };
    });
    normalized.push({
      ...(att.id ? { id: att.id } : {}),
      prepared_documents: syntheticDocs,
    });
    seq += syntheticDocs.length;
  }

  return normalized;
}

function buildDeterministicZipArchive(sourceDir: string, zipOutPath: string, wrapRootName?: string): string[] {
  const pyCode = [
    'import json, os, sys, zipfile',
    'from pathlib import Path',
    'src = Path(sys.argv[1]).resolve()',
    'out = Path(sys.argv[2]).resolve()',
    'wrap = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] else ""',
    'out.parent.mkdir(parents=True, exist_ok=True)',
    'entries = []',
    'files = sorted(p for p in src.rglob("*") if p.is_file())',
    'if not files:',
    '    raise RuntimeError(f"ZIP source directory has zero files: {src}")',
    'with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED, allowZip64=True) as zf:',
    '    for p in files:',
    '        rel = p.relative_to(src).as_posix()',
    '        if any(part.startswith(".") or part == "__MACOSX" for part in p.relative_to(src).parts):',
    '            continue',
    '        arcname = f"{wrap}/{rel}" if wrap else rel',
    '        zi = zipfile.ZipInfo(arcname, date_time=(2026, 12, 1, 0, 0, 0))',
    '        zi.compress_type = zipfile.ZIP_DEFLATED',
    '        zf.writestr(zi, p.read_bytes())',
    '        entries.append(arcname)',
    'with zipfile.ZipFile(out, "r") as zf:',
    '    bad = zf.testzip()',
    '    if bad is not None:',
    '        raise RuntimeError(f"ZIP testzip() failed at entry: {bad}")',
    '    names = zf.namelist()',
    '    if sorted(names) != sorted(entries):',
    '        raise RuntimeError("ZIP entry verification mismatch")',
    'print(json.dumps(entries, ensure_ascii=False))',
  ].join('\n');

  const proc = Bun.spawnSync(['python3', '-B', '-c', pyCode, sourceDir, zipOutPath, wrapRootName ?? ''], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const stdoutText = proc.stdout.toString('utf8').trim();
  const stderrText = proc.stderr.toString('utf8').trim();
  if (proc.exitCode !== 0) {
    throw new Error(`ZIP 构建/校验失败 (exit=${proc.exitCode}): ${stderrText || stdoutText}`);
  }
  if (!stdoutText) {
    throw new Error(`ZIP 构建未返回条目清单 (exit=${proc.exitCode}, src=${sourceDir}, stderr=${stderrText})`);
  }
  return JSON.parse(stdoutText) as string[];
}

function runOfficeLint(targets: string[], writeCache: boolean): OfficeLintReportItem[] {
  if (!targets.length) return [];
  const args = ['python3', '-B', OFFICE_LINT_SCRIPT, ...targets, '--json'];
  if (writeCache) {
    args.push('--write-cache', '--scrub-docprops');
  }
  const proc = Bun.spawnSync(args, {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const stdoutText = proc.stdout.toString('utf8').trim();
  const stderrText = proc.stderr.toString('utf8').trim();
  if (!stdoutText) {
    throw new Error(`office_lint.py 执行失败且无 JSON 输出 (exit=${proc.exitCode}): ${stderrText}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdoutText);
  } catch (err) {
    throw new Error(
      `office_lint.py JSON 解析失败 (exit=${proc.exitCode}): ${(err as Error).message}; stderr=${stderrText}`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new Error('office_lint.py 输出不是 JSON 数组');
  }
  if (proc.exitCode !== 0 && proc.exitCode !== 1) {
    throw new Error(`office_lint.py 返回严重错误 (exit=${proc.exitCode}): ${stderrText}`);
  }
  return parsed as OfficeLintReportItem[];
}

async function listRegularFilesSorted(dir: string, prefix = ''): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    if (entry.name.startsWith('.') || entry.name === '__MACOSX' || entry.name === 'Thumbs.db') {
      continue;
    }
    if (entry.isSymbolicLink()) {
      throw new Error(`交付目录禁止软链接: ${join(dir, entry.name)}`);
    }
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await listRegularFilesSorted(full, rel)));
    } else if (entry.isFile()) {
      results.push(rel);
    }
  }
  return results;
}

export async function materializeAndVerifyTaskPackage(
  options: MaterializeVerifyOptions,
): Promise<{
  taskDir: string;
  zipPath: string;
  zipSha256: string;
  manifestPath: string;
  manifest: SubmissionManifest;
}> {
  const { outParentDir, workflowId, pkg, attachments, draft } = options;
  const taskId = sanitizeTaskId(options.taskId);

  // 1. 平台结构化硬契约校验
  validateBaiduLegalKwPackageContract(pkg, draft);

  // 2. 生成确定性环境 .docx（保持与 map_attachment_names.py / buildDeterministicPreparedDocxFiles 100% 同名）
  const normalizedAtts = normalizeAttachmentsForDocx(attachments);
  const preparedDocxItems = await buildDeterministicPreparedDocxFiles(
    normalizedAtts,
    '百度法律KW 环境目录构建失败：无可用结构化文书或正文',
  );

  const taskDir = resolve(outParentDir, taskId);
  const tempTaskDir = resolve(outParentDir, `.${taskId}.staging-${process.pid}-${Date.now()}`);
  await rm(tempTaskDir, { recursive: true, force: true });
  await mkdir(tempTaskDir, { recursive: true, mode: 0o700 });

  try {
    const envDir = join(tempTaskDir, '组件4_任务附件');
    const refDir = join(tempTaskDir, '组件5_标准答案成品文件');
    await mkdir(envDir, { recursive: true, mode: 0o700 });
    await mkdir(refDir, { recursive: true, mode: 0o700 });

    const preparedNameSet = new Set(preparedDocxItems.map((d) => d.name));
    if (pkg.attachment_subdirs) {
      const unknownSubdirKeys = Object.keys(pkg.attachment_subdirs).filter(
        (fname) => !preparedNameSet.has(fname),
      );
      if (unknownSubdirKeys.length > 0) {
        throw new Error(
          `attachment_subdirs 包含 ${unknownSubdirKeys.length} 个不存在的确定性文书文件名（如: ${unknownSubdirKeys.slice(0, 3).join(', ')}）`,
        );
      }
    }

    const writtenEnvPaths = new Set<string>();
    const envEntries: SubmissionFileEntry[] = [];

    for (const item of preparedDocxItems) {
      const customSubdir = pkg.attachment_subdirs?.[item.name]?.trim() ?? '';
      const relPath = customSubdir
        ? `${assertSafeRelativePath(customSubdir, `attachment_subdirs[${item.name}]`)}/${item.name}`
        : item.name;
      if (writtenEnvPaths.has(relPath.toLowerCase())) {
        throw new Error(`工作环境文件路径冲突: ${relPath}`);
      }
      writtenEnvPaths.add(relPath.toLowerCase());
      const absTarget = join(envDir, relPath);
      await mkdir(dirname(absTarget), { recursive: true, mode: 0o700 });
      await writeFile(absTarget, item.bytes, { mode: 0o600 });
      envEntries.push({
        filename: item.name,
        relative_path: relPath,
        sha256: item.sha256,
        size_bytes: item.bytes.byteLength,
        mime_type: inferMimeTypeFromFilename(item.name),
      });
    }

    for (const [idx, sup] of (pkg.supplemental_environment_files ?? []).entries()) {
      const relPath = assertSafeRelativePath(
        sup.relative_path,
        `supplemental_environment_files[${idx}].relative_path`,
      );
      if (writtenEnvPaths.has(relPath.toLowerCase())) {
        throw new Error(`supplemental_environment_files 与原附件重名冲突: ${relPath}`);
      }
      writtenEnvPaths.add(relPath.toLowerCase());
      const bytes = decodePackageFileBytes(sup, `supplemental_environment_files[${idx}] (${relPath})`);
      const absTarget = join(envDir, relPath);
      await mkdir(dirname(absTarget), { recursive: true, mode: 0o700 });
      await writeFile(absTarget, bytes, { mode: 0o600 });
      const fileNameOnly = relPath.split('/').pop()!;
      envEntries.push({
        filename: fileNameOnly,
        relative_path: relPath,
        sha256: sha256Hex(bytes),
        size_bytes: bytes.byteLength,
        mime_type: inferMimeTypeFromFilename(fileNameOnly),
      });
    }

    // 对环境目录做真实物理枚举，确保组件 3 与组件 4 实体文件 1:1 完全对齐
    const actualEnvFiles = await listRegularFilesSorted(envDir);
    if (actualEnvFiles.length < PLATFORM_CONSTRAINTS.ENV_MIN_FILE_COUNT) {
      throw new Error(
        `组件4 工作环境文件数不足平台最低要求（需要 >=${PLATFORM_CONSTRAINTS.ENV_MIN_FILE_COUNT} 个，当前仅 ${actualEnvFiles.length} 个）`,
      );
    }

    const envEntryMap = new Map(envEntries.map((e) => [e.relative_path, e]));
    const manifestLines: string[] = [
      `工作环境文件清单（共 ${actualEnvFiles.length} 个文件）`,
      '====================================================================',
      ...actualEnvFiles.map((rel, i) => {
        const meta = envEntryMap.get(rel);
        const bytesText = meta ? `${meta.size_bytes} bytes` : '';
        return `${String(i + 1).padStart(3, '0')}. ${rel}${bytesText ? ` (${bytesText})` : ''}`;
      }),
      '',
    ];
    const attachmentManifestText = manifestLines.join('\n');

    // 打包并 testzip 验证 组件4_任务附件环境包.zip
    const envZipName = '组件4_任务附件环境包.zip';
    const envZipAbs = join(tempTaskDir, envZipName);
    buildDeterministicZipArchive(envDir, envZipAbs);
    const envZipBytes = await readFile(envZipAbs);
    const envZipSha256 = sha256Hex(envZipBytes);

    // 3. 写入组件 5 参考成品并核查零 SHA-256 重叠
    const envHashSet = new Set(envEntries.map((e) => e.sha256));
    const officeTargets: string[] = [];
    for (const [idx, ref] of pkg.reference_files.entries()) {
      const safeName = assertSafeRelativePath(ref.filename, `reference_files[${idx}].filename`);
      const bytes = decodePackageFileBytes(ref, `reference_files[${idx}] (${safeName})`);
      const fileHash = sha256Hex(bytes);
      if (envHashSet.has(fileHash)) {
        throw new Error(`组件5参考成品 ${safeName} 与输入环境材料二进制 SHA-256 完全相同（严禁原材冒充成品）`);
      }
      const absTarget = join(refDir, safeName);
      await writeFile(absTarget, bytes, { mode: 0o600 });
      const ext = extname(safeName).toLowerCase();
      if (ext === '.xlsx' || ext === '.docx') {
        officeTargets.push(absTarget);
      }
    }

    // 4. 写入组件 1、2、3、5说明、6（JSON + 核对表 .xlsx）
    await writeFile(
      join(tempTaskDir, '组件1_基本信息.json'),
      JSON.stringify(pkg.meta, null, 2) + '\n',
      { mode: 0o600 },
    );
    await writeFile(join(tempTaskDir, '组件2_Prompt.txt'), pkg.prompt.trim() + '\n', { mode: 0o600 });
    await writeFile(join(tempTaskDir, '组件3_任务附件清单.txt'), attachmentManifestText, { mode: 0o600 });
    await writeFile(join(tempTaskDir, '组件5_标准答案说明.txt'), pkg.explanation.trim() + '\n', {
      mode: 0o600,
    });
    await writeFile(
      join(tempTaskDir, '组件6_答复要点.json'),
      JSON.stringify(
        {
          total_points: pkg.answer_points.length,
          total_weight: pkg.answer_points.reduce((a, b) => a + b.weight, 0),
          points: pkg.answer_points,
        },
        null,
        2,
      ) + '\n',
      { mode: 0o600 },
    );
    const checklistXlsxName = '答复要点核对表.xlsx';
    const checklistXlsxPath = join(tempTaskDir, checklistXlsxName);
    await writeFile(checklistXlsxPath, buildAnswerPointsChecklistXlsx(pkg.answer_points), { mode: 0o600 });

    // 5. 运行 office_lint.py --write-cache --scrub-docprops 对组件 5 与核对表进行公式缓存写入 + 报错拦截
    const lintReports = runOfficeLint([...officeTargets, checklistXlsxPath], true);
    for (const report of lintReports) {
      if (report.type === 'xlsx') {
        if ((report.total_formula_errors ?? 0) > 0) {
          throw new Error(
            `Excel 参考件存在 ${report.total_formula_errors} 个公式计算错误 (${report.file}, status=${report.status})`,
          );
        }
        if (report.status !== 'OK') {
          throw new Error(`Office 文件校验未通过 (${report.file}): status=${report.status}`);
        }
        const staleCount = Array.isArray((report as unknown as { sheets?: Array<{ stale_cache_cells?: unknown[] }> }).sheets)
          ? (report as unknown as { sheets: Array<{ stale_cache_cells?: unknown[] }> }).sheets.reduce(
              (acc, sh) => acc + (sh.stale_cache_cells?.length ?? 0),
              0,
            )
          : 0;
        if (staleCount > 0) {
          throw new Error(`Excel 存在未同步的公式缓存差异 (${report.file})`);
        }
        const formulaCells = Array.isArray((report as unknown as { sheets?: Array<{ formula_cells?: number }> }).sheets)
          ? (report as unknown as { sheets: Array<{ formula_cells?: number }> }).sheets.reduce(
              (acc, sh) => acc + (sh.formula_cells ?? 0),
              0,
            )
          : 0;
        if (formulaCells <= 0) {
          throw new Error(`Excel 必须包含至少 1 个真实动态计算公式 (${report.file})`);
        }
      } else if (report.type === 'docx') {
        if (report.status !== 'OK') {
          throw new Error(`Office 文件校验未通过 (${report.file}): status=${report.status}`);
        }
        if ((report.paragraph_count ?? 0) <= 0 && (report.table_count ?? 0) <= 0) {
          throw new Error(`Word 文档正文段落与表格均为空 (${report.file})`);
        }
      } else if (report.status !== 'OK') {
        throw new Error(`Office 文件校验未通过 (${report.file}): status=${report.status}`);
      }
    }

    // 刷新 office_lint 处理后的参考成品真实字节信息
    const finalRefEntries: SubmissionFileEntry[] = [];
    for (const [idx, ref] of pkg.reference_files.entries()) {
      const safeName = assertSafeRelativePath(ref.filename, `reference_files[${idx}].filename`);
      const absTarget = join(refDir, safeName);
      const finalBytes = await readFile(absTarget);
      finalRefEntries.push({
        filename: safeName,
        relative_path: `组件5_标准答案成品文件/${safeName}`,
        sha256: sha256Hex(finalBytes),
        size_bytes: finalBytes.byteLength,
        mime_type: ref.mime_type || inferMimeTypeFromFilename(safeName),
      });
    }

    const totalWeight = pkg.answer_points.reduce((a, b) => a + b.weight, 0);
    const manifest: SubmissionManifest = {
      schema_version: BAIDU_SUBMISSION_SCHEMA_VERSION,
      platform_project_id: BAIDU_PLATFORM_PROJECT_ID,
      tpl_id: BAIDU_PLATFORM_TEMPLATE_ID,
      task_id: taskId,
      workflow_id: workflowId,
      meta: pkg.meta,
      prompt: pkg.prompt.trim(),
      prompt_non_whitespace_chars: countNonWhitespaceChars(pkg.prompt),
      attachment_manifest_text: attachmentManifestText,
      environment_files_dir: '组件4_任务附件',
      environment_zip_relative_path: envZipName,
      environment_zip_sha256: envZipSha256,
      environment_zip_size_bytes: envZipBytes.byteLength,
      environment_file_count: actualEnvFiles.length,
      environment_files: actualEnvFiles.map((rel) => envEntryMap.get(rel)!).filter(Boolean),
      explanation_text: pkg.explanation.trim(),
      reference_files_dir: '组件5_标准答案成品文件',
      reference_files: finalRefEntries,
      answer_points: pkg.answer_points,
      answer_points_count: pkg.answer_points.length,
      answer_points_weight_sum: totalWeight,
      checklist_xlsx_relative_path: checklistXlsxName,
      office_lint_reports: lintReports.map((r) => ({
        file: r.file.split('/').pop() || r.file,
        type: r.type,
        size_bytes: r.size_bytes,
        status: r.status,
        ...(typeof r.total_formula_errors === 'number'
          ? { total_formula_errors: r.total_formula_errors }
          : {}),
        ...(typeof r.paragraph_count === 'number' ? { paragraph_count: r.paragraph_count } : {}),
        ...(typeof r.table_count === 'number' ? { table_count: r.table_count } : {}),
      })),
      checks_passed: true,
      generated_at: new Date().toISOString(),
    };

    const manifestPathInStaging = join(tempTaskDir, 'submission_manifest.json');
    await writeFile(manifestPathInStaging, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
    await writeFile(join(tempTaskDir, '平台填报核对卡.md'), buildSubmissionCardMarkdown(manifest), {
      mode: 0o600,
    });

    // 6. 原子切换目录并生成整包 <task_id>.zip
    await rm(taskDir, { recursive: true, force: true });
    await mkdir(outParentDir, { recursive: true, mode: 0o700 });
    await rename(tempTaskDir, taskDir);

    const zipPath = resolve(outParentDir, `${taskId}.zip`);
    await rm(zipPath, { force: true });
    buildDeterministicZipArchive(taskDir, zipPath, taskId);
    const outerZipBytes = await readFile(zipPath);
    const outerZipSha256 = sha256Hex(outerZipBytes);
    const finalManifestPath = join(taskDir, 'submission_manifest.json');

    // 验证写入结果字节数
    const zipStat = await stat(zipPath);
    if (zipStat.size <= 0) {
      throw new Error(`最终直交 ZIP 字节大小无效: ${zipPath}`);
    }

    return {
      taskDir,
      zipPath,
      zipSha256: outerZipSha256,
      manifestPath: finalManifestPath,
      manifest,
    };
  } catch (err) {
    await rm(tempTaskDir, { recursive: true, force: true });
    throw err;
  }
}

export function sha256CanonicalJson(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
