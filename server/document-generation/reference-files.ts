/**
 * 职责：步骤 8 调用 renderReferenceFiles()，从标答数据生成 Office 字节和可选的同版 PDF。
 * PDF 仅在隔离临时目录调用 LibreOffice 与 pdffonts，完成或失败均清理；不落库、不发布。
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { parseReferenceFiles, referenceParagraphs } from '../../shared/reference-files';
import { createLibreOfficeEnvironment } from '../materials/libreoffice';
import { resolveLibreOfficeSofficePath } from '../materials/material-pdf-render';
import { buildDocx, preparedTextDocument } from './docx';
import { buildXlsx } from './xlsx';

type RenderedFile = { name: string; bytes: Uint8Array };
const run = promisify(execFile);

// Wait for every temporary-file user before cleanup, even if another operation fails.
function unwrap<T>(result: PromiseSettledResult<T>): T {
  if (result.status === 'rejected') throw result.reason;
  return result.value;
}

async function prepareFonts(profile: string) {
  if (process.platform !== 'darwin') return;
  // The bundled headless build may ignore fontconfig but scans its private user/fonts.
  const fonts = join(profile, 'user', 'fonts');
  await mkdir(fonts, { recursive: true, mode: 0o700 });
  const links = await Promise.allSettled(['STHeiti Light.ttc', 'STHeiti Medium.ttc'].map(name =>
    symlink(join('/System/Library/Fonts', name), join(fonts, name)),
  ));
  links.forEach(unwrap);
}

async function readPdf(path: string): Promise<Uint8Array> {
  const [file, fonts] = await Promise.allSettled([
    readFile(path),
    run('pdffonts', [path], { timeout: 30_000 }),
  ]);
  const bytes = unwrap(file);
  const report = unwrap(fonts);
  if (bytes.subarray(0, 5).toString() !== '%PDF-' || !bytes.subarray(-1024).includes('%%EOF')) {
    throw new Error('LibreOffice 生成的标答 PDF 不完整');
  }
  if (report.stdout.includes('NotoSansLisu') || report.stdout.includes('LastResort')) {
    throw new Error('标答 PDF 出现错误的中文字体回退，请检查本机字体');
  }
  return bytes;
}

async function convertPdfs(files: RenderedFile[]): Promise<Map<string, RenderedFile>> {
  const temporary = await mkdtemp(join(tmpdir(), 'reference-files-'));
  try {
    const profile = join(temporary, 'profile');
    // Never pass user-provided stems to LibreOffice. Convert this group in one process.
    const sources = files.map((file, index) => join(temporary, index + extname(file.name).toLowerCase()));
    const [soffice, env, ...writes] = await Promise.allSettled([
      resolveLibreOfficeSofficePath(),
      createLibreOfficeEnvironment(temporary),
      prepareFonts(profile),
      ...files.map((file, index) => writeFile(sources[index], file.bytes, { mode: 0o600, flag: 'wx' })),
    ]);
    writes.forEach(unwrap);
    await run(unwrap(soffice) ?? 'soffice', [
      `-env:UserInstallation=${pathToFileURL(profile).href}`,
      '--headless', '--convert-to', 'pdf', '--outdir', temporary, ...sources,
    ], { env: unwrap(env), timeout: 180_000 });
    const results = await Promise.allSettled(files.map(async (file, index) => {
      const bytes = await readPdf(join(temporary, `${index}.pdf`));
      const name = file.name.slice(0, -extname(file.name).length) + '.pdf';
      return [file.name, { name, bytes }] as const;
    }));
    return new Map(results.map(unwrap));
  } catch (error) {
    throw new Error('标答 PDF 转换失败，请检查 LibreOffice、pdffonts 和中文字体', { cause: error });
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export async function renderReferenceFiles(referenceAnswer: string, raw: unknown): Promise<RenderedFile[]> {
  const files = parseReferenceFiles(raw, referenceAnswer);
  if (!files.length) return [];
  const paragraphs = referenceParagraphs(referenceAnswer);
  const office = await Promise.all(files.map(async file => {
    if ('paragraphs' in file) {
      const selected = file.paragraphs.length ? file.paragraphs.map(index => paragraphs[index - 1]) : paragraphs;
      const source = preparedTextDocument(selected.join('\n\n'), 'reference');
      return { name: file.name, bytes: await buildDocx(source) };
    }
    const bytes = buildXlsx(file.sheets.map(({ name, columns, rows }) => ({
      name,
      columns,
      rows: rows.map(row => Object.fromEntries(columns.map((column, index) => [column, row[index]]))),
      fitOnePageWide: true,
    })));
    return { name: file.name, bytes };
  }));
  const requested = office.filter((_, index) => files[index].pdf);
  if (!requested.length) return office;
  const pdfs = await convertPdfs(requested);
  return office.flatMap(file => {
    const pdf = pdfs.get(file.name);
    return pdf ? [file, pdf] : [file];
  });
}
