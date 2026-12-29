/**
 * 职责：项目无关、渠道无关的材料 DOCX -> 去留白图像 PDF 渲染、15MB 均衡分册切分与内容寻址缓存底座。
 * 主要公开入口：
 * - `convertDocxFilesToImagePdfs()`：调用共用 `scripts/runtime/docx-to-image-pdf.py`（自动裁除空白页与大片留白），经 `--result-file` 原子读取结果。
 * - `renderMaterialImagePdfAttachments()` / `peekCachedMaterialImagePdfNames()`：生成带真实脱敏/原文文书标题（超 15MB 自动按“第一册、第二册”切分）的图像 PDF 列表并缓存复用。
 * 调用方：交付前通用材料 PDF 导出服务（`server/materials/material-export-service.ts`）、项目笼确定性图像 PDF 锁定器（`server/project-cage/deterministic-materials.ts`）以及飞书交付适配层（`server/publishing/material-pdf.ts`）。
 * 边界：纯文件与子进程转换，不访问数据库、HTTP API 或飞书专用 SDK。
 */
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { materialDeliveryStems } from '../../shared/material-filenames';
import { splitLargePdf } from './pdf-split';

const execFileAsync = promisify(execFile);
const DOCX_TO_IMAGE_PDF_SCRIPT = fileURLToPath(new URL('../../scripts/runtime/docx-to-image-pdf.py', import.meta.url));
const PYENV_PY312 = '/Users/jack/.pyenv/versions/3.12.1/bin/python3';

export type MaterialPdfErrorReason =
  | 'material_pdf_soffice_missing'
  | 'material_pdf_cjk_font_failed'
  | 'material_pdf_conversion_failed';

export class MaterialPdfRenderError extends Error {
  readonly reason_code: MaterialPdfErrorReason;

  constructor(reasonCode: MaterialPdfErrorReason, message?: string, options?: { cause?: unknown }) {
    super(message ?? reasonCode, options);
    this.name = 'MaterialPdfRenderError';
    this.reason_code = reasonCode;
  }
}

export async function resolveLibreOfficeSofficePath(): Promise<string | undefined> {
  if (process.env.LIBREOFFICE_PATH?.trim()) return process.env.LIBREOFFICE_PATH.trim();
  for (const candidate of [
    '/Applications/LibreOffice.app/Contents/MacOS/soffice',
    '/Applications/LibreOfficeDev.app/Contents/MacOS/soffice',
    join(
      homedir(),
      '.cache/codex-runtimes/codex-primary-runtime/dependencies/native/libreoffice-headless/libreoffice/LibreOfficeDev.app/Contents/MacOS/soffice',
    ),
  ]) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch (error) {
      if (
        !(
          error &&
          typeof error === 'object' &&
          'code' in error &&
          ['ENOENT', 'ENOTDIR', 'EACCES'].includes(String(error.code))
        )
      ) {
        throw error;
      }
    }
  }
  return undefined;
}

/** 飞书及外部平台常见单附件上限为 18MB，统一按十进制 15MB 留安全余量，超限无损按连续页切分为“第一册、第二册”。 */
export const MATERIAL_PDF_MAX_BYTES = 15_000_000;
/** 合册模式的固定业务文件名；不含“脱敏”“合并”等内部加工痕迹。 */
export const COMBINED_MATERIAL_PDF_STEM = '案卷材料';
const CHINESE_DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];

/** 1–99 转中文册序（十一、二十三），用于分册文件名。 */
export function chineseVolumeNumber(value: number): string {
  if (!Number.isSafeInteger(value) || value < 1 || value > 99) throw new Error('分册序号超出范围');
  if (value < 10) return CHINESE_DIGITS[value]!;
  const tens = Math.floor(value / 10);
  const ones = value % 10;
  return `${tens === 1 ? '' : CHINESE_DIGITS[tens]}十${ones ? CHINESE_DIGITS[ones] : ''}`;
}

/** 分册文件名：<文书名>（第一册）.pdf；单册保持 <文书名>.pdf。 */
export function materialVolumeName(stem: string, index: number, total: number): string {
  return total <= 1 ? `${stem}.pdf` : `${stem}（第${chineseVolumeNumber(index + 1)}册）.pdf`;
}

export function materialPdfBaseNames(files: ReadonlyArray<{ filename?: string; name?: string }>): string[] {
  return materialDeliveryStems(files);
}

export function materialCleanPdfBaseNames(files: ReadonlyArray<{ filename?: string; name?: string }>): string[] {
  return materialDeliveryStems(
    files.map((file) => ({
      filename: (file.filename?.trim() || file.name?.trim() || '').replace(/^\d{3}-(?=.+)/, ''),
    })),
  );
}

/** 识别远端历史哈希命名附件，供同文本快照复传时原地替换为真实分件文书名。 */
export function isLegacyHashAttachmentList(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (file: any) =>
        typeof file?.name === 'string' &&
        /^材料-[0-9a-f]{16}(?:-页\d{4,}-\d{4,})?\.(?:docx|pdf)$/.test(file.name),
    )
  );
}

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export interface ConvertDocxToImagePdfOptions {
  dpi?: number;
  cacheNamespace?: string;
}

export async function convertDocxFilesToImagePdfs(
  files: ReadonlyArray<{ bytes: Uint8Array }>,
  scopeId: string,
  storageRoot: string,
  options?: ConvertDocxToImagePdfOptions,
): Promise<Buffer[]> {
  if (!files.length) return [];
  const namespace = options?.cacheNamespace ?? 'feishu-material-pdfs';
  const workDir = join(resolve(storageRoot), namespace, scopeId);
  const sourcesDir = join(workDir, 'sources');
  await mkdir(sourcesDir, { recursive: true, mode: 0o700 });

  const sourcePaths: string[] = [];
  for (const [index, file] of files.entries()) {
    const digest = sha256Hex(file.bytes).slice(0, 16);
    const sourcePath = join(sourcesDir, `${index}-${digest}.docx`);
    await writeFile(sourcePath, file.bytes, { mode: 0o600 });
    sourcePaths.push(sourcePath);
  }

  const soffice = await resolveLibreOfficeSofficePath();
  const resultFile = join(workDir, `run-${randomUUID()}.json`);
  const dpiArgs = typeof options?.dpi === 'number' ? ['--dpi', String(options.dpi)] : [];
  const args = [
    DOCX_TO_IMAGE_PDF_SCRIPT,
    '--output',
    workDir,
    '--result-file',
    resultFile,
    ...dpiArgs,
    ...(soffice ? ['--soffice', soffice] : []),
    ...sourcePaths,
  ];
  const pyBin = process.env.PYTHON3_PATH?.trim() || (existsSync(PYENV_PY312) ? PYENV_PY312 : 'python3');

  let stdout = '';
  try {
    ({ stdout } = await execFileAsync(pyBin, args, {
      timeout: 600_000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? ''}` },
    }));
  } catch (error: any) {
    await rm(resultFile, { force: true }).catch(() => {});
    const stderr = typeof error?.stderr === 'string' ? error.stderr : '';
    const errStdout = typeof error?.stdout === 'string' ? error.stdout : '';
    if (stderr.includes('soffice is required') || error?.code === 'ENOENT') {
      throw new MaterialPdfRenderError('material_pdf_soffice_missing', '缺少 LibreOffice soffice 运行时', {
        cause: error,
      });
    }
    if (errStdout.includes('CJK font') || errStdout.includes('Chinese font')) {
      throw new MaterialPdfRenderError('material_pdf_cjk_font_failed', '转换 PDF 缺少中文字体嵌入', {
        cause: error,
      });
    }
    throw new MaterialPdfRenderError('material_pdf_conversion_failed', '材料 DOCX 转图像 PDF 失败', {
      cause: error,
    });
  }

  let rawResultText = stdout;
  if (existsSync(resultFile)) {
    rawResultText = await readFile(resultFile, 'utf8').catch(() => stdout);
    await rm(resultFile, { force: true }).catch(() => {});
  } else if (!rawResultText.trim() && existsSync(join(workDir, 'results.json'))) {
    rawResultText = await readFile(join(workDir, 'results.json'), 'utf8').catch(() => '');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawResultText);
  } catch (error) {
    throw new MaterialPdfRenderError('material_pdf_conversion_failed', '材料图像 PDF 回执 JSON 解析失败', {
      cause: error,
    });
  }
  if (!Array.isArray(parsed) || parsed.length !== sourcePaths.length) {
    throw new MaterialPdfRenderError('material_pdf_conversion_failed', '材料图像 PDF 输出数量与输入不一致');
  }

  const outputs: Buffer[] = [];
  for (const item of parsed) {
    if (
      !item ||
      typeof item !== 'object' ||
      !['ok', 'reused'].includes(String((item as any).status)) ||
      typeof (item as any).output !== 'string'
    ) {
      throw new MaterialPdfRenderError('material_pdf_conversion_failed', '材料图像 PDF 单项状态无效');
    }
    let pdf: Buffer;
    try {
      pdf = await readFile((item as any).output);
    } catch (error) {
      throw new MaterialPdfRenderError('material_pdf_conversion_failed', '无法读取转换后的材料图像 PDF', {
        cause: error,
      });
    }
    if (pdf.byteLength < 5 || pdf.subarray(0, 5).toString('utf8') !== '%PDF-') {
      throw new MaterialPdfRenderError('material_pdf_conversion_failed', '材料图像 PDF 文件头校验失败');
    }
    outputs.push(pdf);
  }
  return outputs;
}

const IMAGE_PDF_CACHE_VERSION = 'feishu-delivery-pdf-cache-v3-qpdf';

function imagePdfCachePath(
  files: ReadonlyArray<{ bytes: Uint8Array }>,
  stems: ReadonlyArray<string>,
  scopeId: string,
  storageRoot: string,
  maxBytes = MATERIAL_PDF_MAX_BYTES,
): string {
  const key = sha256Hex(
    JSON.stringify({
      version: IMAGE_PDF_CACHE_VERSION,
      maxBytes,
      items: files.map((file, index) => ({
        stem: stems[index]!,
        size: file.bytes.byteLength,
        sha256: sha256Hex(file.bytes),
      })),
    }),
  ).slice(0, 24);
  return join(resolve(storageRoot), 'feishu-material-pdfs', scopeId, `delivery-cache-${key}.json`);
}

type CachedPdfManifest = { items: Array<{ name: string; path: string; size: number; sha256: string }> };

async function readVerifiedPdfCache(cachePath: string): Promise<Array<{ name: string; bytes: Buffer }> | null> {
  try {
    const parsed = JSON.parse(await readFile(cachePath, 'utf8')) as CachedPdfManifest;
    if (!Array.isArray(parsed?.items) || !parsed.items.length) return null;
    const loaded: Array<{ name: string; bytes: Buffer }> = [];
    for (const entry of parsed.items) {
      if (
        typeof entry?.name !== 'string' ||
        typeof entry?.path !== 'string' ||
        !Number.isSafeInteger(entry.size) ||
        typeof entry.sha256 !== 'string'
      ) {
        return null;
      }
      const bytes = await readFile(entry.path);
      if (
        bytes.byteLength !== entry.size ||
        bytes.byteLength < 5 ||
        bytes.subarray(0, 5).toString('utf8') !== '%PDF-' ||
        sha256Hex(bytes) !== entry.sha256
      ) {
        return null;
      }
      loaded.push({ name: entry.name, bytes });
    }
    return loaded;
  } catch {
    return null;
  }
}

export async function peekCachedMaterialImagePdfNames(
  files: ReadonlyArray<{ bytes: Uint8Array; filename?: string; name?: string }>,
  scopeId: string,
  storageRoot: string,
): Promise<string[] | undefined> {
  const stems = materialCleanPdfBaseNames(files);
  const cachePath = imagePdfCachePath(files, stems, scopeId, storageRoot);
  const cached = await readVerifiedPdfCache(cachePath);
  return cached?.map((item) => item.name);
}

export async function renderMaterialImagePdfAttachments(
  files: ReadonlyArray<{ bytes: Uint8Array; filename?: string; name?: string }>,
  scopeId: string,
  storageRoot: string,
  options?: {
    maxBytes?: number;
    preserveLeadingIndexPrefix?: boolean;
    converter?: (
      files: ReadonlyArray<{ bytes: Uint8Array }>,
      scopeId: string,
      storageRoot: string,
    ) => Promise<Buffer[]>;
  },
): Promise<{ items: Array<{ name: string; bytes: Buffer; sha256: string }>; reused: boolean }> {
  const maxBytes = options?.maxBytes ?? MATERIAL_PDF_MAX_BYTES;
  const stems = options?.preserveLeadingIndexPrefix ? materialPdfBaseNames(files) : materialCleanPdfBaseNames(files);
  const cachePath = imagePdfCachePath(files, stems, scopeId, storageRoot, maxBytes);
  const cached = await readVerifiedPdfCache(cachePath);
  if (cached) {
    return {
      items: cached.map((c) => ({ ...c, sha256: sha256Hex(new Uint8Array(c.bytes)) })),
      reused: true,
    };
  }

  const runConvert = options?.converter ?? convertDocxFilesToImagePdfs;
  const pdfs = await runConvert(files, scopeId, storageRoot);
  const result: Array<{ name: string; bytes: Buffer; sha256: string }> = [];
  const cacheItems: CachedPdfManifest['items'] = [];
  const directory = join(resolve(storageRoot), 'feishu-material-pdfs', scopeId, 'delivery-sources');
  await mkdir(directory, { recursive: true, mode: 0o700 });

  for (const [index, bytes] of pdfs.entries()) {
    const name = `${stems[index]!}.pdf`;
    const source = join(directory, `${index}-${name}`);
    await writeFile(source, bytes, { mode: 0o600 });
    if (bytes.length <= maxBytes) {
      const sha256 = sha256Hex(new Uint8Array(bytes));
      result.push({ name, bytes, sha256 });
      cacheItems.push({ name, path: source, size: bytes.byteLength, sha256 });
      continue;
    }
    const parts = await splitLargePdf(source, new Uint8Array(bytes), {
      balanced: true,
      maxBytes,
      maxPages: Number.MAX_SAFE_INTEGER,
      cacheRoot: join(resolve(storageRoot), 'feishu-pdf-parts'),
    });
    for (const [partIndex, part] of parts.entries()) {
      const partBytes = await readFile(part.path);
      const volumeName = materialVolumeName(stems[index]!, partIndex, parts.length);
      const sha256 = sha256Hex(new Uint8Array(partBytes));
      result.push({ name: volumeName, bytes: partBytes, sha256 });
      cacheItems.push({ name: volumeName, path: part.path, size: partBytes.byteLength, sha256 });
    }
  }

  const tempPath = `${cachePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, JSON.stringify({ items: cacheItems }, null, 2), { mode: 0o600, flag: 'wx' });
    await rename(tempPath, cachePath);
  } catch {
    // 并发写缓存冲突时忽略写缓存异常，直接返回已验证内存结果
  } finally {
    await rm(tempPath, { force: true }).catch(() => {});
  }
  return { items: result, reused: false };
}
