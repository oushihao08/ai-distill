/**
 * 文件职责：独立材料纯净化 CLI 执行器，供 Agent 或人工直接逐件净化本地文件/目录或材料库脱敏包/期次 loaded-materials。
 * 主要入口：`runLibraryPurify()`。
 * 边界：统一复用 `shared/scan-noise.ts` 的 `purifyMaterialTextWithReport()`；不直连数据库、不调用模型、不改写原件或冻结快照，输出文件/目录一律独占新建（0600/0700）。
 */
import { lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { purifyMaterialTextWithReport, type ScanNoiseOptions } from '../shared/scan-noise';
import { ApiClient, CliError } from './client';
import { assertUuid, mapWithConcurrency } from './shared';

export interface LibraryPurifyParams {
  api?: ApiClient;
  signal?: AbortSignal;
  inputPath?: string;
  redactionId?: string;
  packageId?: string;
  projectId?: string;
  all?: boolean;
  sourceBatch?: string;
  query?: string;
  outPath?: string;
  outDir?: string;
  dropEnglishParagraphs?: boolean;
  stripAllFences?: boolean;
  limit?: number;
}

export interface LibraryPurifyItemReport {
  id: string;
  package_id?: string;
  source_batch?: string | null;
  name: string;
  changed: boolean;
  edit_count: number;
  output_file?: string;
  sample_edits: Array<{ source_text: string; replacement_text: string }>;
}

export interface LibraryPurifyReport {
  mode: 'local_file' | 'local_dir' | 'redaction' | 'package' | 'project' | 'library';
  options: { drop_english_paragraphs: boolean; strip_all_fences: boolean };
  total_items: number;
  changed_items: number;
  total_edits: number;
  skipped_count?: number;
  exported_path?: string;
  exported_directory?: string;
  report_path?: string;
  note?: string;
  items: LibraryPurifyItemReport[];
}

const TEXT_EXTENSIONS = new Set(['.md', '.txt', '.markdown']);
const SKIP_DIRS = new Set(['.git', 'node_modules', '.storage']);
const MAX_SAMPLE_EDITS = 10;
const MAX_SAMPLE_CHARS = 160;
const PROJECT_CONCURRENCY = 6;

function safeStem(value: string, fallback: string): string {
  const cleaned = value
    .normalize('NFKC')
    .replace(/[\\/\u0000-\u001f<>:"|?*]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .trim();
  const base = cleaned || fallback;
  const chars = Array.from(base);
  return chars.length > 80 ? chars.slice(0, 80).join('') : base;
}

function truncateSample(text: string): string {
  const chars = Array.from(text);
  return chars.length > MAX_SAMPLE_CHARS ? chars.slice(0, MAX_SAMPLE_CHARS).join('') : text;
}

function toSampleEdits(edits: Array<{ source_text: string; replacement_text: string }>) {
  return edits.slice(0, MAX_SAMPLE_EDITS).map((edit) => ({
    source_text: truncateSample(edit.source_text),
    replacement_text: truncateSample(edit.replacement_text),
  }));
}

async function collectTextFiles(rootDir: string, currentDir: string, out: string[]): Promise<void> {
  const entries = await readdir(currentDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = join(currentDir, entry.name);
    let info;
    try {
      info = await lstat(full);
    } catch {
      throw new CliError(`无法读取输入路径：${full}`, { kind: 'file_error' });
    }
    if (info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
      await collectTextFiles(rootDir, full, out);
    } else if (info.isFile() && TEXT_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
      out.push(relative(rootDir, full));
    }
  }
}

async function createExclusiveDir(dirPath: string): Promise<string> {
  const resolved = resolve(dirPath);
  try {
    await mkdir(resolved, { mode: 0o700 });
  } catch {
    throw new CliError('输出目录必须不存在，且父目录须已建立', { kind: 'file_error' });
  }
  return resolved;
}

async function writeExclusiveText(filePath: string, content: string): Promise<void> {
  try {
    await writeFile(filePath, content, { flag: 'wx', mode: 0o600 });
  } catch {
    throw new CliError(`输出文件已存在或无法写入：${filePath}`, { kind: 'file_error' });
  }
}

async function resolveLatestRedactionId(
  api: ApiClient,
  packageId: string,
  currentRevisionId: string | null | undefined,
  signal?: AbortSignal,
): Promise<string | null> {
  const revData = await api.json(`/api/material-library/packages/${packageId}/revisions`, 'GET', undefined, signal);
  const revs: any[] = Array.isArray(revData?.items) ? revData.items : [];
  if (!revs.length) return null;
  const ordered = currentRevisionId
    ? [
        ...revs.filter((r) => r?.id === currentRevisionId),
        ...revs.filter((r) => r?.id !== currentRevisionId),
      ]
    : revs;
  for (const rev of ordered) {
    const redactions: any[] = Array.isArray(rev?.redactions) ? rev.redactions : [];
    const usable = redactions.find((r) => r?.usable_for_question && typeof r?.id === 'string' && r.id.trim());
    if (usable) return usable.id;
    const anyRed = redactions.find((r) => typeof r?.id === 'string' && r.id.trim());
    if (anyRed) return anyRed.id;
  }
  return null;
}

/** 独立执行统一材料纯净化（支持本地文件/目录、单脱敏版本、单材料包、期次已加载材料及按批次/全库批量）。 */
export async function runLibraryPurify(params: LibraryPurifyParams): Promise<LibraryPurifyReport> {
  const hasLocal = params.inputPath !== undefined;
  const hasRedaction = params.redactionId !== undefined;
  const hasPackage = params.packageId !== undefined;
  const hasProject = params.projectId !== undefined;
  const hasLibraryBatch = Boolean(params.all) || params.sourceBatch !== undefined;
  const sources = [hasLocal, hasRedaction, hasPackage, hasProject, hasLibraryBatch].filter(Boolean).length;
  if (sources !== 1) {
    throw new CliError('必须且只能指定 --in、--redaction、--package、--project 或 --all/--source-batch 之一');
  }
  if (params.query !== undefined && !hasLibraryBatch) {
    throw new CliError('--q 仅可与 --all 或 --source-batch 配合使用');
  }
  if (params.sourceBatch !== undefined && !params.sourceBatch.trim()) {
    throw new CliError('--source-batch 不能为空');
  }
  if (params.outPath !== undefined && params.outDir !== undefined) {
    throw new CliError('--out 与 --out-dir 不能同时使用');
  }
  if (params.limit !== undefined && (!Number.isSafeInteger(params.limit) || params.limit < 1 || params.limit > 2000)) {
    throw new CliError('--limit 须为 1 至 2000 的正整数');
  }

  const options: ScanNoiseOptions = {
    englishOnlyParagraphs: Boolean(params.dropEnglishParagraphs),
    stripAllFenceLines: Boolean(params.stripAllFences),
  };
  const reportOptions = {
    drop_english_paragraphs: Boolean(params.dropEnglishParagraphs),
    strip_all_fences: Boolean(params.stripAllFences),
  };

  if (params.inputPath !== undefined) {
    const resolvedInput = resolve(params.inputPath);
    let info;
    try {
      info = await lstat(resolvedInput);
    } catch {
      throw new CliError('输入文件或目录不存在', { kind: 'file_error' });
    }
    if (info.isSymbolicLink()) {
      throw new CliError('输入路径不能是符号链接', { kind: 'file_error' });
    }
    if (info.isFile()) {
      let raw: string;
      try {
        raw = await readFile(resolvedInput, 'utf8');
      } catch {
        throw new CliError('输入文件无法读取', { kind: 'file_error' });
      }
      const res = purifyMaterialTextWithReport(raw, options);
      const item: LibraryPurifyItemReport = {
        id: resolvedInput,
        name: resolvedInput.split(/[\\/]/).at(-1) || resolvedInput,
        changed: res.changed,
        edit_count: res.edit_count,
        sample_edits: toSampleEdits(res.edits),
      };
      let exportedPath: string | undefined;
      let exportedDir: string | undefined;
      let reportPath: string | undefined;
      if (params.outPath !== undefined) {
        exportedPath = resolve(params.outPath);
        await writeExclusiveText(exportedPath, res.text);
        item.output_file = exportedPath;
      } else if (params.outDir !== undefined) {
        exportedDir = await createExclusiveDir(params.outDir);
        try {
          const dest = join(exportedDir, item.name);
          await writeExclusiveText(dest, res.text);
          item.output_file = dest;
          reportPath = join(exportedDir, 'purify-report.json');
          const report: LibraryPurifyReport = {
            mode: 'local_file',
            options: reportOptions,
            total_items: 1,
            changed_items: res.changed ? 1 : 0,
            total_edits: res.edit_count,
            exported_directory: exportedDir,
            report_path: reportPath,
            items: [item],
          };
          await writeExclusiveText(reportPath, JSON.stringify(report, null, 2) + '\n');
          return report;
        } catch (err) {
          await rm(exportedDir, { recursive: true, force: true }).catch(() => {});
          throw err;
        }
      }
      return {
        mode: 'local_file',
        options: reportOptions,
        total_items: 1,
        changed_items: res.changed ? 1 : 0,
        total_edits: res.edit_count,
        ...(exportedPath ? { exported_path: exportedPath } : {}),
        items: [item],
      };
    }
    if (!info.isDirectory()) {
      throw new CliError('输入路径须为普通文件或目录', { kind: 'file_error' });
    }
    if (params.outPath !== undefined) {
      throw new CliError('目录模式请使用 --out-dir，不能使用 --out');
    }
    const relPaths: string[] = [];
    await collectTextFiles(resolvedInput, resolvedInput, relPaths);
    relPaths.sort((a, b) => a.localeCompare(b));
    const selected = params.limit !== undefined ? relPaths.slice(0, params.limit) : relPaths;
    const exportedDir = params.outDir !== undefined ? await createExclusiveDir(params.outDir) : undefined;
    try {
      const items: LibraryPurifyItemReport[] = [];
      let changedItems = 0;
      let totalEdits = 0;
      for (const rel of selected) {
        const raw = await readFile(join(resolvedInput, rel), 'utf8');
        const res = purifyMaterialTextWithReport(raw, options);
        const item: LibraryPurifyItemReport = {
          id: rel,
          name: rel,
          changed: res.changed,
          edit_count: res.edit_count,
          sample_edits: toSampleEdits(res.edits),
        };
        if (exportedDir) {
          const dest = join(exportedDir, rel);
          await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
          await writeExclusiveText(dest, res.text);
          item.output_file = dest;
        }
        if (res.changed) changedItems++;
        totalEdits += res.edit_count;
        items.push(item);
      }
      const report: LibraryPurifyReport = {
        mode: 'local_dir',
        options: reportOptions,
        total_items: items.length,
        changed_items: changedItems,
        total_edits: totalEdits,
        ...(exportedDir ? { exported_directory: exportedDir, report_path: join(exportedDir, 'purify-report.json') } : {}),
        items,
      };
      if (exportedDir) {
        await writeExclusiveText(report.report_path!, JSON.stringify(report, null, 2) + '\n');
      }
      return report;
    } catch (err) {
      if (exportedDir) await rm(exportedDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  const api = params.api;
  if (!api) {
    throw new CliError('远端材料库模式缺少 API 客户端');
  }

  if (params.redactionId !== undefined) {
    const redactionId = assertUuid(params.redactionId, 'redaction');
    const preview = await api.json(`/api/material-library/redactions/${redactionId}/preview`, 'GET', undefined, params.signal);
    if (typeof preview?.markdown !== 'string') {
      throw new CliError('脱敏预览响应缺少 markdown 字段', { kind: 'invalid_response' });
    }
    const raw = preview.markdown;
    const res = purifyMaterialTextWithReport(raw, options);
    let packageName = typeof preview?.package_name === 'string' && preview.package_name.trim()
      ? preview.package_name.trim()
      : '';
    if (!packageName && typeof preview?.package_id === 'string' && preview.package_id.trim()) {
      try {
        const pkg = await api.json(`/api/material-library/packages/${assertUuid(preview.package_id, 'package_id')}`, 'GET', undefined, params.signal);
        if (typeof pkg?.name === 'string' && pkg.name.trim()) packageName = pkg.name.trim();
      } catch {
        // 旧版预览或元数据读取失败时回退到 UUID，不阻断净化。
      }
    }
    const item: LibraryPurifyItemReport = {
      id: redactionId,
      name: packageName || redactionId,
      changed: res.changed,
      edit_count: res.edit_count,
      sample_edits: toSampleEdits(res.edits),
    };
    if (params.outPath !== undefined) {
      const exportedPath = resolve(params.outPath);
      await writeExclusiveText(exportedPath, res.text);
      item.output_file = exportedPath;
      return {
        mode: 'redaction',
        options: reportOptions,
        total_items: 1,
        changed_items: res.changed ? 1 : 0,
        total_edits: res.edit_count,
        exported_path: exportedPath,
        items: [item],
      };
    }
    if (params.outDir !== undefined) {
      const exportedDir = await createExclusiveDir(params.outDir);
      try {
        const dest = join(exportedDir, `${redactionId}.md`);
        await writeExclusiveText(dest, res.text);
        item.output_file = dest;
        const reportPath = join(exportedDir, 'purify-report.json');
        const report: LibraryPurifyReport = {
          mode: 'redaction',
          options: reportOptions,
          total_items: 1,
          changed_items: res.changed ? 1 : 0,
          total_edits: res.edit_count,
          exported_directory: exportedDir,
          report_path: reportPath,
          items: [item],
        };
        await writeExclusiveText(reportPath, JSON.stringify(report, null, 2) + '\n');
        return report;
      } catch (err) {
        await rm(exportedDir, { recursive: true, force: true }).catch(() => {});
        throw err;
      }
    }
    return {
      mode: 'redaction',
      options: reportOptions,
      total_items: 1,
      changed_items: res.changed ? 1 : 0,
      total_edits: res.edit_count,
      items: [item],
    };
  }

  if (params.packageId !== undefined) {
    const packageId = assertUuid(params.packageId, 'package');
    const pkg = await api.json(`/api/material-library/packages/${packageId}`, 'GET', undefined, params.signal);
    const packageName = typeof pkg?.name === 'string' && pkg.name.trim() ? pkg.name.trim() : packageId;
    const redactionId = await resolveLatestRedactionId(
      api,
      packageId,
      typeof pkg?.current_revision_id === 'string' ? pkg.current_revision_id : null,
      params.signal,
    );
    if (!redactionId) {
      throw new CliError('该材料包暂无可用脱敏版本，无法纯净化');
    }
    const preview = await api.json(`/api/material-library/redactions/${redactionId}/preview`, 'GET', undefined, params.signal);
    if (typeof preview?.markdown !== 'string') {
      throw new CliError('脱敏预览响应缺少 markdown 字段', { kind: 'invalid_response' });
    }
    const res = purifyMaterialTextWithReport(preview.markdown, options);
    const item: LibraryPurifyItemReport = {
      id: redactionId,
      package_id: packageId,
      source_batch: typeof pkg?.source_batch === 'string' ? pkg.source_batch : null,
      name: packageName,
      changed: res.changed,
      edit_count: res.edit_count,
      sample_edits: toSampleEdits(res.edits),
    };
    if (params.outPath !== undefined) {
      const exportedPath = resolve(params.outPath);
      await writeExclusiveText(exportedPath, res.text);
      item.output_file = exportedPath;
      return {
        mode: 'package',
        options: reportOptions,
        total_items: 1,
        changed_items: res.changed ? 1 : 0,
        total_edits: res.edit_count,
        exported_path: exportedPath,
        items: [item],
      };
    }
    if (params.outDir !== undefined) {
      const exportedDir = await createExclusiveDir(params.outDir);
      try {
        const dest = join(exportedDir, `${safeStem(packageName, packageId)}.md`);
        await writeExclusiveText(dest, res.text);
        item.output_file = dest;
        const reportPath = join(exportedDir, 'purify-report.json');
        const report: LibraryPurifyReport = {
          mode: 'package',
          options: reportOptions,
          total_items: 1,
          changed_items: res.changed ? 1 : 0,
          total_edits: res.edit_count,
          exported_directory: exportedDir,
          report_path: reportPath,
          items: [item],
        };
        await writeExclusiveText(reportPath, JSON.stringify(report, null, 2) + '\n');
        return report;
      } catch (err) {
        await rm(exportedDir, { recursive: true, force: true }).catch(() => {});
        throw err;
      }
    }
    return {
      mode: 'package',
      options: reportOptions,
      total_items: 1,
      changed_items: res.changed ? 1 : 0,
      total_edits: res.edit_count,
      items: [item],
    };
  }

  if (hasLibraryBatch) {
    if (params.outPath !== undefined) {
      throw new CliError('材料库批量模式请使用 --out-dir，不能使用 --out');
    }
    const pageSize = 200;
    const targets: Array<{ id: string; name: string; current_revision_id: string | null; source_batch: string | null }> = [];
    for (let page = 1; ; page++) {
      const qs = new URLSearchParams({
        ready_only: 'true',
        page: String(page),
        page_size: String(pageSize),
      });
      if (params.sourceBatch !== undefined) qs.set('source_batch', params.sourceBatch.trim());
      if (params.query !== undefined && params.query.trim()) qs.set('q', params.query.trim());
      const data = await api.json(`/api/material-library/packages?${qs.toString()}`, 'GET', undefined, params.signal);
      const rows = Array.isArray(data?.items) ? data.items : [];
      for (const row of rows) {
        if (typeof row?.id === 'string' && row.id.trim()) {
          targets.push({
            id: row.id,
            name: typeof row?.name === 'string' && row.name.trim() ? row.name.trim() : row.id,
            current_revision_id: typeof row?.current_revision_id === 'string' ? row.current_revision_id : null,
            source_batch: typeof row?.source_batch === 'string' ? row.source_batch : null,
          });
          if (params.limit !== undefined && targets.length >= params.limit) break;
        }
      }
      const totalCount = typeof data?.total_count === 'number' ? data.total_count : undefined;
      const doneByTotal = totalCount !== undefined && page * pageSize >= totalCount;
      const doneByHasMore = data?.has_more === false;
      if ((params.limit !== undefined && targets.length >= params.limit) || !rows.length || doneByTotal || doneByHasMore) {
        break;
      }
    }

    const exportedDir = params.outDir !== undefined ? await createExclusiveDir(params.outDir) : undefined;
    try {
      let skippedCount = 0;
      const processedRaw = await mapWithConcurrency(targets, PROJECT_CONCURRENCY, async (target, idx) => {
        const rid = await resolveLatestRedactionId(api, target.id, target.current_revision_id, params.signal);
        if (!rid) {
          skippedCount++;
          return null;
        }
        const preview = await api.json(`/api/material-library/redactions/${rid}/preview`, 'GET', undefined, params.signal);
        if (typeof preview?.markdown !== 'string') {
          throw new CliError(`脱敏预览响应缺少 markdown 字段（${rid}）`, { kind: 'invalid_response' });
        }
        const res = purifyMaterialTextWithReport(preview.markdown, options);
        const item: LibraryPurifyItemReport = {
          id: rid,
          package_id: target.id,
          source_batch: target.source_batch,
          name: target.name,
          changed: res.changed,
          edit_count: res.edit_count,
          sample_edits: toSampleEdits(res.edits),
        };
        if (exportedDir) {
          const filename = `${String(idx + 1).padStart(3, '0')}-${safeStem(target.name, target.id)}.md`;
          const dest = join(exportedDir, filename);
          await writeExclusiveText(dest, res.text);
          item.output_file = dest;
        }
        return item;
      });
      const processed = processedRaw.filter((item): item is LibraryPurifyItemReport => item !== null);
      const note = processed.length === 0
        ? '未找到匹配当前筛选条件的可用脱敏材料包'
        : undefined;
      const report: LibraryPurifyReport = {
        mode: 'library',
        options: reportOptions,
        total_items: processed.length,
        changed_items: processed.filter((it) => it.changed).length,
        total_edits: processed.reduce((sum, it) => sum + it.edit_count, 0),
        ...(skippedCount > 0 ? { skipped_count: skippedCount } : {}),
        ...(exportedDir ? { exported_directory: exportedDir, report_path: join(exportedDir, 'purify-report.json') } : {}),
        ...(note ? { note } : {}),
        items: processed,
      };
      if (exportedDir) {
        await writeExclusiveText(report.report_path!, JSON.stringify(report, null, 2) + '\n');
      }
      return report;
    } catch (err) {
      if (exportedDir) await rm(exportedDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  // project batch mode
  if (params.outPath !== undefined) {
    throw new CliError('期次批量模式请使用 --out-dir，不能使用 --out');
  }
  const projectId = assertUuid(params.projectId, 'project');
  const seen = new Set<string>();
  const targets: Array<{ rid: string; name: string }> = [];
  let loadedRowCount = 0;
  for (let page = 1; ; page++) {
    const data = await api.json(
      `/api/projects/${projectId}/loaded-materials?page=${page}&page_size=200`,
      'GET',
      undefined,
      params.signal,
    );
    const rows = Array.isArray(data?.items) ? data.items : [];
    loadedRowCount += rows.length;
    for (const row of rows) {
      const rid = typeof row?.selected_redaction_id === 'string' ? row.selected_redaction_id : '';
      if (rid && !seen.has(rid)) {
        seen.add(rid);
        targets.push({ rid, name: String(row?.package_name ?? rid) });
        if (params.limit !== undefined && targets.length >= params.limit) break;
      }
    }
    if ((params.limit !== undefined && targets.length >= params.limit) || !data?.has_more || !rows.length) break;
  }

  const exportedDir = params.outDir !== undefined ? await createExclusiveDir(params.outDir) : undefined;
  try {
    const processed = await mapWithConcurrency(targets, PROJECT_CONCURRENCY, async (target, idx) => {
      const preview = await api.json(`/api/material-library/redactions/${target.rid}/preview`, 'GET', undefined, params.signal);
      if (typeof preview?.markdown !== 'string') {
        throw new CliError(`脱敏预览响应缺少 markdown 字段（${target.rid}）`, { kind: 'invalid_response' });
      }
      const raw = preview.markdown;
      const res = purifyMaterialTextWithReport(raw, options);
      const item: LibraryPurifyItemReport = {
        id: target.rid,
        name: target.name,
        changed: res.changed,
        edit_count: res.edit_count,
        sample_edits: toSampleEdits(res.edits),
      };
      if (exportedDir) {
        const filename = `${String(idx + 1).padStart(3, '0')}-${safeStem(target.name, target.rid)}.md`;
        const dest = join(exportedDir, filename);
        await writeExclusiveText(dest, res.text);
        item.output_file = dest;
      }
      return item;
    });
    const note = loadedRowCount > 0 && targets.length === 0
      ? '该期次已加载材料均无已选脱敏版本（如原文模式期次），本次仅处理已选脱敏预览'
      : undefined;
    const report: LibraryPurifyReport = {
      mode: 'project',
      options: reportOptions,
      total_items: processed.length,
      changed_items: processed.filter((it) => it.changed).length,
      total_edits: processed.reduce((sum, it) => sum + it.edit_count, 0),
      ...(exportedDir ? { exported_directory: exportedDir, report_path: join(exportedDir, 'purify-report.json') } : {}),
      ...(note ? { note } : {}),
      items: processed,
    };
    if (exportedDir) {
      await writeExclusiveText(report.report_path!, JSON.stringify(report, null, 2) + '\n');
    }
    return report;
  } catch (err) {
    if (exportedDir) await rm(exportedDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}
