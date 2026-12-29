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
import { parseReferenceFiles, referenceParagraphs, type ReferenceFile } from '../../shared/reference-files';
import { createLibreOfficeEnvironment } from '../materials/libreoffice';
import { resolveLibreOfficeSofficePath } from '../materials/material-pdf-render';
import { buildDocx, preparedTextDocument, type DocumentStructure } from './docx';
import { buildXlsx, type WorkbookSheet } from './xlsx';

import {nextOfficeVersion,officeContentHash,type OfficeVersion} from './office-properties';
import {priorSystemVersion,verifyOfficeCore} from './office-evidence';

export type RenderedFile = { name: string; bytes: Uint8Array; office?:OfficeVersion };
export type PreviousReference = {
  read:(name:string)=>Buffer|undefined;
  sameRenderer:boolean;
  propertiesVersion:number;
  versions:ReadonlyMap<string,OfficeVersion>;
};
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

// Resolve note text before hashing. The same paragraph can also appear in a clean file.
function referenceSource(file:ReferenceFile, paragraphs:string[]):DocumentStructure|WorkbookSheet[] {
  if ('paragraphs' in file) {
    const selected=file.paragraphs.length ? file.paragraphs : paragraphs.map((_,i)=>i+1);
    if (!file.internal_review) {
      return preparedTextDocument(selected.map(i=>paragraphs[i-1]).join('\n\n'),'reference');
    }
    const page:DocumentStructure['pages'][number]={page:1,blocks:[]};
    const review={trackChanges:file.internal_review.track_changes,comments:[] as {blockIndex:number;text:string}[]};
    const notes=new Map(file.internal_review.comments.map(c=>[c.paragraph,paragraphs[c.note_paragraph-1]]));
    for (const i of selected) {
      const blocks=preparedTextDocument(paragraphs[i-1],'reference-'+i).pages[0].blocks;
      const text=notes.get(i);
      if (text) {
        const start=blocks.findIndex(b=>b.kind==='table'||(b.kind==='paragraph'&&b.text.trim()));
        if(start<0)throw new Error('批注目标无可用正文');
        review.comments.push({blockIndex:page.blocks.length+start,text});
      }
      page.blocks.push(...blocks);
    }
    return {format:'redacted-structure-v1',pages:[page],review};
  }
  return file.sheets.map(({name,columns,rows})=>{
    const notes=file.internal_review?.comments.filter(c=>c.sheet===name)
      .map(c=>({row:c.row,column:c.column,text:paragraphs[c.note_paragraph-1]}));
    return {name,columns,fitOnePageWide:true,
      rows:rows.map(row=>Object.fromEntries(columns.map((column,index)=>[column,row[index]]))),
      ...(notes?.length?{notes}:{}),
    };
  });
}

export async function renderReferenceFiles(referenceAnswer: string, raw: unknown, previous?:PreviousReference, sourceFinishedAt?:string, nativeMaster=false): Promise<RenderedFile[]> {
  const files = parseReferenceFiles(raw, referenceAnswer);
  if (!files.length) return [];
  const paragraphs = referenceParagraphs(referenceAnswer);
  const pdfs = new Map<string,RenderedFile>();
  const office = await Promise.all(files.map(async file => {
    const name=file.name;
    const source=referenceSource(file,paragraphs);
    const hash=officeContentHash(source,undefined,file.properties);
    const priorBytes=previous?.read(name);
    const prior=priorBytes && priorSystemVersion(priorBytes);
    const saved=previous?.versions.get(name);
    if (priorBytes && saved && !verifyOfficeCore(priorBytes,saved,previous?.propertiesVersion)) {
      throw new Error('标答文件与上次版本回执不一致');
    }
    if (prior && saved && (saved.content_sha256!==prior.content_sha256 || saved.revision!==prior.revision ||
        saved.created_at!==prior.created_at || saved.modified_at!==prior.modified_at)) {
      throw new Error('标答文件与上次版本回执不一致');
    }
    const baseline=saved??prior;
    if (previous?.sameRenderer && priorBytes && baseline?.content_sha256===hash) {
      if (file.pdf) {
        const pdfName=name.slice(0,-5)+'.pdf';
        const pdf=previous.read(pdfName);
        if (pdf) pdfs.set(name,{name:pdfName, bytes:pdf});
      }
      return {name,bytes:priorBytes,office:baseline};
    }
    const now=new Date().toISOString();
    const version=nativeMaster
      ? {content_sha256:hash,created_at:now,modified_at:now,packaged_at:now,revision:1}
      : nextOfficeVersion(hash,baseline,sourceFinishedAt);
    const attachment={name,role:'标准答案-附件',version,properties:file.properties} as const;
    const bytes=Array.isArray(source)?buildXlsx(source,attachment):await buildDocx(source,{attachment});
    return {name,bytes,office:version};
  }));
  const requested = office.filter((file,index) => files[index].pdf && !pdfs.has(file.name));
  if (requested.length) {
    for (const [name,pdf] of await convertPdfs(requested)) pdfs.set(name,pdf);
  }
  return office.flatMap(file => {
    const pdf = pdfs.get(file.name);
    return pdf ? [file, pdf] : [file];
  });
}
