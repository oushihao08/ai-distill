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
  projectId?: string;
  outPath?: string;
  outDir?: string;
  dropEnglishParagraphs?: boolean;
  stripAllFences?: boolean;
  limit?: number;
}

export interface LibraryPurifyItemReport {
  id: string;
  name: string;
  changed: boolean;
  edit_count: number;
  output_file?: string;
  sample_edits: Array<{ source_text: string; replacement_text: string }>;
}

export interface LibraryPurifyReport {
  mode: 'local_file' | 'local_dir' | 'redaction' | 'project';
  options: { drop_english_paragraphs: boolean; strip_all_fences: boolean };
  total_items: number;
  changed_items: number;
  total_edits: number;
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
  return (cleaned || fallback).slice(0, 80);
}

function truncateSample(text: string): string {
  return text.length > MAX_SAMPLE_CHARS ? text.slice(0, MAX_SAMPLE_CHARS) : text;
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

/** 独立执行统一材料纯净化（支持本地单文件/目录、单脱敏版本及期次已加载材料包批量）。 */
export async function runLibraryPurify(params: LibraryPurifyParams): Promise<LibraryPurifyReport> {
  const sources = [
    params.inputPath !== undefined,
    params.redactionId !== undefined,
    params.projectId !== undefined,
  ].filter(Boolean).length;
  if (sources !== 1) {
    throw new CliError('必须且只能指定 --in、--redaction 或 --project 之一');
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
    const item: LibraryPurifyItemReport = {
      id: redactionId,
      name: String(preview?.package_name ?? redactionId),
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
