/**
 * 职责：跨项目共用的零业务规则确定性 OOXML `.docx` 材料构建器与冻结输入附件解析器。
 * 主要公开入口：
 * - `normalizeDocxZipDeterministic()`：将 `.docx` ZIP 包内所有文件条目的 DOS 时间戳与 `docProps/core.xml` 创建/修改时间固定为常量，确保同正文多次渲染产出逐字节一致的 SHA-256。
 * - `buildDeterministicMaterialDocx()`：优先合并结构化 `prepared_documents`（保留原生 Word 表格与标题层级），否则按 Markdown 文本构建确定性 `.docx`。
 * - `buildDeterministicPreparedDocxFiles()`：按提取、脱敏、整理的文书顺序与标题逐份构建确定性 `001-<整理标题>.docx`。
 * - `resolveCagedInputMaterials()`：将工作台冻结附件按声明路径前缀匹配还原为原件二进制、按整理标题拆分的独立 `.docx` 或确定性合册 `附件N.docx`。
 * 边界：100% 纯工具函数，零具体项目规则、零数据库或网络副作用。
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

const execFileAsync = promisify(execFile);
const HYBRID_PDF_SCRIPT = fileURLToPath(new URL('../../scripts/runtime/build-hybrid-pdf-volumes.py', import.meta.url));
const PYENV_PY312 = '/Users/jack/.pyenv/versions/3.12.1/bin/python3';
import { materialDeliveryStems } from '../../shared/material-filenames';
import { buildDocx, preparedTextDocument, type RedactedDocumentStructure } from '../document-generation/docx';
import { COMBINED_MATERIAL_PDF_STEM, renderMaterialImagePdfAttachments } from '../materials/material-pdf-render';
import { storageDirectory } from '../paths';
import {
  combineMaterialSections,
  filterMaterialDocxSource,
  preparedDocxFilename,
} from '../materials/redacted-docx-export';

export const DEFAULT_DETERMINISTIC_PDF_CACHE_SUBDIR = 'deterministic-pdf-cache-v2';

export function defaultDeterministicPdfCacheDir(storageRoot = storageDirectory()): string {
  return join(resolve(storageRoot), DEFAULT_DETERMINISTIC_PDF_CACHE_SUBDIR);
}

const FIXED_DOS_TIME = 0;
const FIXED_DOS_DATE = 0x0021; // 1980-01-01
const FIXED_OOXML_TIMESTAMP = '2026-01-01T00:00:00Z';

const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function sha256HexBytes(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function toU8(bytes: Uint8Array | Buffer): Uint8Array {
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function concatUint8Arrays(chunks: ReadonlyArray<Uint8Array | Buffer>): Uint8Array {
  let total = 0;
  for (const ch of chunks) total += ch.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const ch of chunks) {
    out.set(toU8(ch), offset);
    offset += ch.byteLength;
  }
  return out;
}

export interface CagedMaterialSourceDoc {
  id?: string;
  title?: string;
  duplicate_of?: string | null;
  text?: string;
  document?: RedactedDocumentStructure;
}

export interface CagedMaterialAttachmentInput {
  id?: string;
  name?: string;
  sha256?: string;
  text?: string;
  model_sha256?: string;
  model_text?: string;
  prepared_documents?: ReadonlyArray<CagedMaterialSourceDoc>;
  original_files?: ReadonlyArray<{ name: string; sha256: string; content_base64: string }>;
}

export interface ResolvedCagedMaterialItem {
  name: string;
  bytes?: Uint8Array;
  text?: string;
  sha256: string;
}

/**
 * 规范化 `.docx` ZIP 容器的非业务时间戳，使相同内容在不同时间渲染得到完全相同的 SHA-256。
 */
export function normalizeDocxZipDeterministic(zipBytes: Uint8Array): Uint8Array {
  const buf = Buffer.from(zipBytes);
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('无效 DOCX ZIP：未找到 End of Central Directory');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let cursor = cdOffset;
  let newOffset = 0;

  for (let idx = 0; idx < totalEntries; idx++) {
    if (buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`无效 DOCX ZIP：Central Directory 条目 #${idx} 签名不匹配`);
    }
    const versionMadeBy = buf.readUInt16LE(cursor + 4);
    const versionNeeded = buf.readUInt16LE(cursor + 6);
    const flags = buf.readUInt16LE(cursor + 8) & ~0x0008;
    const method = buf.readUInt16LE(cursor + 10);
    let crc = buf.readUInt32LE(cursor + 16);
    let compSize = buf.readUInt32LE(cursor + 20);
    let uncompSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const cdExtraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const diskStart = buf.readUInt16LE(cursor + 34);
    const intAttr = buf.readUInt16LE(cursor + 36);
    const extAttr = buf.readUInt32LE(cursor + 38);
    const origLocalOffset = buf.readUInt32LE(cursor + 42);

    const nameBytes = buf.subarray(cursor + 46, cursor + 46 + nameLen);
    const entryName = nameBytes.toString('utf8');
    const cdExtraBytes = buf.subarray(cursor + 46 + nameLen, cursor + 46 + nameLen + cdExtraLen);
    const commentBytes = buf.subarray(
      cursor + 46 + nameLen + cdExtraLen,
      cursor + 46 + nameLen + cdExtraLen + commentLen,
    );
    cursor += 46 + nameLen + cdExtraLen + commentLen;

    if (buf.readUInt32LE(origLocalOffset) !== 0x04034b50) {
      throw new Error(`无效 DOCX ZIP：Local Header 签名不匹配 (${entryName})`);
    }
    const lfNameLen = buf.readUInt16LE(origLocalOffset + 26);
    const lfExtraLen = buf.readUInt16LE(origLocalOffset + 28);
    const lfExtraBytes = toU8(buf.subarray(origLocalOffset + 30 + lfNameLen, origLocalOffset + 30 + lfNameLen + lfExtraLen));
    const dataStart = origLocalOffset + 30 + lfNameLen + lfExtraLen;
    let payload: Uint8Array = toU8(buf.subarray(dataStart, dataStart + compSize));

    if (entryName === 'docProps/core.xml') {
      const inflated = method === 8 ? inflateRawSync(payload) : Buffer.from(payload);
      const rawXml = inflated.toString('utf8');
      const fixedXml = rawXml
        .replace(
          /<dcterms:created([^>]*)>[^<]*<\/dcterms:created>/g,
          `<dcterms:created$1>${FIXED_OOXML_TIMESTAMP}</dcterms:created>`,
        )
        .replace(
          /<dcterms:modified([^>]*)>[^<]*<\/dcterms:modified>/g,
          `<dcterms:modified$1>${FIXED_OOXML_TIMESTAMP}</dcterms:modified>`,
        );
      const xmlBytes = new TextEncoder().encode(fixedXml);
      uncompSize = xmlBytes.byteLength;
      crc = crc32(xmlBytes);
      payload = method === 8 ? toU8(deflateRawSync(xmlBytes)) : xmlBytes;
      compSize = payload.byteLength;
    }

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(versionNeeded, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(FIXED_DOS_TIME, 10);
    localHeader.writeUInt16LE(FIXED_DOS_DATE, 12);
    localHeader.writeUInt32LE(crc >>> 0, 14);
    localHeader.writeUInt32LE(compSize >>> 0, 18);
    localHeader.writeUInt32LE(uncompSize >>> 0, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(lfExtraBytes.length, 28);

    localParts.push(toU8(localHeader), toU8(nameBytes), lfExtraBytes, payload);

    const cdEntry = Buffer.alloc(46);
    cdEntry.writeUInt32LE(0x02014b50, 0);
    cdEntry.writeUInt16LE(versionMadeBy, 4);
    cdEntry.writeUInt16LE(versionNeeded, 6);
    cdEntry.writeUInt16LE(flags, 8);
    cdEntry.writeUInt16LE(method, 10);
    cdEntry.writeUInt16LE(FIXED_DOS_TIME, 12);
    cdEntry.writeUInt16LE(FIXED_DOS_DATE, 14);
    cdEntry.writeUInt32LE(crc >>> 0, 16);
    cdEntry.writeUInt32LE(compSize >>> 0, 20);
    cdEntry.writeUInt32LE(uncompSize >>> 0, 24);
    cdEntry.writeUInt16LE(nameBytes.length, 28);
    cdEntry.writeUInt16LE(cdExtraBytes.length, 30);
    cdEntry.writeUInt16LE(commentBytes.length, 32);
    cdEntry.writeUInt16LE(diskStart, 34);
    cdEntry.writeUInt16LE(intAttr, 36);
    cdEntry.writeUInt32LE(extAttr, 38);
    cdEntry.writeUInt32LE(newOffset >>> 0, 42);

    cdParts.push(toU8(cdEntry), toU8(nameBytes), toU8(cdExtraBytes), toU8(commentBytes));
    newOffset += localHeader.length + nameBytes.length + lfExtraBytes.length + payload.byteLength;
  }

  const cdBuf = concatUint8Arrays(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(totalEntries, 8);
  eocd.writeUInt16LE(totalEntries, 10);
  eocd.writeUInt32LE(cdBuf.byteLength >>> 0, 12);
  eocd.writeUInt32LE(newOffset >>> 0, 16);
  eocd.writeUInt16LE(0, 20);

  return concatUint8Arrays([...localParts, cdBuf, toU8(eocd)]);
}

export async function buildDeterministicMaterialDocx(
  source: {
    prepared_documents?: ReadonlyArray<CagedMaterialSourceDoc>;
    text?: string;
  },
  emptyErrorLabel = '构建确定性输入 DOCX 失败：材料正文为空',
): Promise<Uint8Array> {
  const structuredDocs = Array.isArray(source.prepared_documents)
    ? source.prepared_documents.filter(
        (doc): doc is CagedMaterialSourceDoc & { title: string; document: RedactedDocumentStructure } =>
          Boolean(
            doc &&
              typeof doc.title === 'string' &&
              doc.title.trim() &&
              doc.document?.format === 'redacted-structure-v1',
          ),
      )
    : [];

  if (structuredDocs.length > 0) {
    const combined = combineMaterialSections(
      structuredDocs.map((doc) => ({
        title: doc.title,
        duplicate_of: doc.duplicate_of ?? null,
        document: filterMaterialDocxSource(doc.document) as RedactedDocumentStructure,
      })),
    );
    const rawDocx = await buildDocx(combined, { pagination: 'flow', materialMath: true });
    return normalizeDocxZipDeterministic(rawDocx);
  }

  const preparedTextOnly = Array.isArray(source.prepared_documents)
    ? source.prepared_documents.filter((doc) => typeof doc?.text === 'string' && doc.text.trim())
    : [];
  const markdownText = preparedTextOnly.length
    ? preparedTextOnly
        .map((doc, i) => `## ${doc.title?.trim() || `文书${i + 1}`}\n\n${doc.text!.trim()}`)
        .join('\n\n')
    : String(source.text ?? '').trim();

  if (!markdownText) {
    throw new Error(emptyErrorLabel);
  }
  const filteredMarkdown = (filterMaterialDocxSource(markdownText) as string).trim() || markdownText;
  const rawDocx = await buildDocx(filteredMarkdown, { pagination: 'flow', materialMath: true });
  return normalizeDocxZipDeterministic(rawDocx);
}

export interface PreparedDeterministicDocxItem {
  index: number;
  attachment_index: number;
  material_id?: string;
  doc_id?: string;
  title: string;
  name: string;
  bytes: Uint8Array;
  sha256: string;
}

/**
 * 按提取、脱敏、整理的文书顺序与标题逐份构建确定性 `001-<整理标题>.docx`（与归档成果目录 `preparedDocxFilename` 逐字对齐）。
 */
export async function buildDeterministicPreparedDocxFiles(
  attachments: ReadonlyArray<{
    id?: string;
    prepared_documents?: ReadonlyArray<CagedMaterialSourceDoc>;
  }>,
  emptyErrorLabel = '构建确定性分册 DOCX 失败：文书正文为空',
): Promise<PreparedDeterministicDocxItem[]> {
  const entries: Array<{
    attachmentIndex: number;
    materialId?: string;
    doc: CagedMaterialSourceDoc & { title: string };
  }> = [];

  for (const [attIdx, att] of attachments.entries()) {
    if (!Array.isArray(att?.prepared_documents)) continue;
    for (const doc of att.prepared_documents) {
      if (!doc || typeof doc.title !== 'string' || !doc.title.trim()) continue;
      const hasStruct =
        doc.document?.format === 'redacted-structure-v1' &&
        Array.isArray(doc.document.pages) &&
        doc.document.pages.length > 0;
      const hasText = typeof doc.text === 'string' && doc.text.trim().length > 0;
      if (!hasStruct && !hasText) continue;
      entries.push({
        attachmentIndex: attIdx,
        materialId: att.id,
        doc: doc as CagedMaterialSourceDoc & { title: string },
      });
    }
  }

  const out: PreparedDeterministicDocxItem[] = [];
  for (const [globalIdx, entry] of entries.entries()) {
    const cleanTitle = entry.doc.title.trim();
    const filename = preparedDocxFilename({ title: cleanTitle }, globalIdx);
    const baseStructure: RedactedDocumentStructure =
      entry.doc.document?.format === 'redacted-structure-v1'
        ? entry.doc.document
        : preparedTextDocument(String(entry.doc.text ?? ''), entry.doc.id ?? `doc-${globalIdx + 1}`);
    const filteredStructure = filterMaterialDocxSource(baseStructure);
    let rawDocx: Uint8Array;
    try {
      rawDocx = await buildDocx(filteredStructure, { pagination: 'flow', materialMath: true });
    } catch {
      rawDocx = await buildDocx(baseStructure, { pagination: 'flow', materialMath: true });
    }
    if (!rawDocx.byteLength) {
      throw new Error(emptyErrorLabel);
    }
    const bytes = normalizeDocxZipDeterministic(rawDocx);
    out.push({
      index: globalIdx + 1,
      attachment_index: entry.attachmentIndex,
      ...(entry.materialId ? { material_id: entry.materialId } : {}),
      ...(entry.doc.id ? { doc_id: entry.doc.id } : {}),
      title: cleanTitle,
      name: filename,
      bytes,
      sha256: sha256HexBytes(bytes),
    });
  }
  return out;
}

export interface PreparedHybridPdfVolumeItem {
  volume_index: number;
  name: string;
  bytes: Uint8Array;
  sha256: string;
  page_count: number;
  doc_count: number;
  scan_pages: number[];
}

const HYBRID_MAX_SCAN_DOCS = 4;
const HYBRID_MAX_SCAN_DOC_BYTES = 16500;
const HYBRID_FALLBACK_SCAN_DOCS = 2;
const HYBRID_SKIP_SCAN_RE =
  /(空表|封面|卷内目录|证据目录|廉政监督卡|送达回证|权利义务告知书|举证通知书|应诉通知书|传票|公告)/i;
const HYBRID_TIER1_VOUCHER_RE =
  /(决算单|结算单|对账单|付款回单|暂存款管理明细表|网络资金冻结反馈表|面积确认单|诉讼收费票据|往来结算票据)/i;
const HYBRID_TIER2_VOUCHER_RE = /(授权委托书|事实确认表)/i;
const HYBRID_TIER3_FALLBACK_RE =
  /(回执|验资|批准证书|营业执照|核准通知书|年检报告|迁移证明|权属证明|资质证书|资产负债表|损益表|利润表|检验报告|处方|校准)/i;

export type HybridScanSelectionVersion = 'v2' | 'v3';

export function selectHybridScanDocIndices(
  docs: ReadonlyArray<{ index: number; title: string; name: string; sizeBytes: number }>,
  selectionVersion: HybridScanSelectionVersion = 'v2',
): Set<number> {
  const tier1: Array<{ stem: string; sizeBytes: number; index: number }> = [];
  const tier2: Array<{ stem: string; sizeBytes: number; index: number }> = [];
  const tier3: Array<{ stem: string; sizeBytes: number; index: number }> = [];
  const eligibleShort: Array<{ stem: string; sizeBytes: number; index: number }> = [];
  for (const item of docs) {
    if (item.sizeBytes > HYBRID_MAX_SCAN_DOC_BYTES || HYBRID_SKIP_SCAN_RE.test(item.title)) continue;
    const stem = item.title.replace(/^\d+-|\([一二三四五六七八九十\d]+\)|\.docx$/g, '');
    eligibleShort.push({ stem, sizeBytes: item.sizeBytes, index: item.index });
    if (HYBRID_TIER1_VOUCHER_RE.test(item.title)) {
      tier1.push({ stem, sizeBytes: item.sizeBytes, index: item.index });
    } else if (HYBRID_TIER2_VOUCHER_RE.test(item.title)) {
      tier2.push({ stem, sizeBytes: item.sizeBytes, index: item.index });
    } else if (selectionVersion === 'v3' && HYBRID_TIER3_FALLBACK_RE.test(item.title)) {
      tier3.push({ stem, sizeBytes: item.sizeBytes, index: item.index });
    }
  }
  const chosen: number[] = [];
  const seenStems = new Set<string>();
  for (const pool of [tier1, tier2]) {
    for (const entry of pool) {
      if (chosen.length >= HYBRID_MAX_SCAN_DOCS) break;
      if (!seenStems.has(entry.stem)) {
        seenStems.add(entry.stem);
        chosen.push(entry.index);
      }
    }
  }
  for (const entry of tier1) {
    if (chosen.length >= HYBRID_MAX_SCAN_DOCS) break;
    if (!chosen.includes(entry.index)) chosen.push(entry.index);
  }
  if (selectionVersion === 'v3' && chosen.length === 0) {
    for (const pool of [tier3, eligibleShort]) {
      for (const entry of pool) {
        if (chosen.length >= HYBRID_FALLBACK_SCAN_DOCS) break;
        if (!seenStems.has(entry.stem)) {
          seenStems.add(entry.stem);
          chosen.push(entry.index);
        }
      }
      if (chosen.length > 0) break;
    }
  }
  return new Set(chosen);
}

function chooseHybridVolumeCount(totalDocs: number): number {
  if (totalDocs <= 12) return Math.max(1, Math.min(3, totalDocs));
  if (totalDocs <= 80) return 5;
  if (totalDocs <= 160) return 6;
  return 8;
}

async function readLegacyCachedHybridPdfVolumeBySha256(
  expectedSha256: string,
  expectedName?: string,
): Promise<{ name: string; bytes: Uint8Array; sha256: string } | null> {
  if (!expectedSha256) return null;
  const legacyVolumesRoot = join(resolve(storageDirectory()), 'deterministic-pdf-cache-v1', 'volumes');
  if (!existsSync(legacyVolumesRoot)) return null;
  try {
    const dirs = await readdir(legacyVolumesRoot, { withFileTypes: true });
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const manifestFile = join(legacyVolumesRoot, d.name, 'manifest.json');
      if (!existsSync(manifestFile)) continue;
      const manifest = JSON.parse(await readFile(manifestFile, 'utf8')) as {
        volumes?: Array<{ name?: string; sha256?: string }>;
      };
      for (const v of manifest?.volumes ?? []) {
        if (v?.sha256 === expectedSha256 && typeof v.name === 'string') {
          const pdfPath = join(legacyVolumesRoot, d.name, v.name);
          if (!existsSync(pdfPath)) continue;
          const bytes = new Uint8Array(await readFile(pdfPath));
          if (sha256HexBytes(bytes) === expectedSha256) {
            return { name: expectedName || v.name, bytes, sha256: expectedSha256 };
          }
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * 将确定性脱敏分册合并编译为无单文件标题索引剧透、无大片留白的合册混合 PDF（同册连续矢量流式段 + 裁剪留白的扫描凭证页），并通过持久化内容寻址缓存保证跨阶段 SHA-256 恒定。
 */
export async function buildDeterministicPreparedHybridPdfVolumes(
  attachments: ReadonlyArray<{
    id?: string;
    prepared_documents?: ReadonlyArray<CagedMaterialSourceDoc>;
  }>,
  options?: {
    emptyErrorLabel?: string;
    cacheDir?: string;
    selectionVersion?: HybridScanSelectionVersion;
    includeSectionHeadings?: boolean;
    /** 固定输出单文件不分册 `案卷材料.pdf`（交付导出默认开启；项目笼历史冻结卷宗保持 `false` 以兼容既有 SHA-256）。 */
    singleVolume?: boolean;
  },
): Promise<PreparedHybridPdfVolumeItem[]> {
  const errLabel = options?.emptyErrorLabel ?? '构建合册混合 PDF 失败：文书正文为空';
  const preparedDocs = await buildDeterministicPreparedDocxFiles(attachments, errLabel);
  if (!preparedDocs.length) return [];

  // 同步提取每份可见文书的过滤后结构，供同册连续矢量段（pagination: 'flow'）合流排版，消除单短文书独占整页 A4 的留白
  const structuredByIndex = new Map<
    number,
    { title: string; duplicate_of: string | null; document: RedactedDocumentStructure }
  >();
  let seq = 0;
  for (const att of attachments) {
    if (!Array.isArray(att?.prepared_documents)) continue;
    for (const doc of att.prepared_documents) {
      if (!doc || typeof doc.title !== 'string' || !doc.title.trim()) continue;
      const hasStruct =
        doc.document?.format === 'redacted-structure-v1' &&
        Array.isArray(doc.document.pages) &&
        doc.document.pages.length > 0;
      const hasText = typeof doc.text === 'string' && doc.text.trim().length > 0;
      if (!hasStruct && !hasText) continue;
      seq += 1;
      const baseStructure: RedactedDocumentStructure = hasStruct
        ? doc.document!
        : preparedTextDocument(String(doc.text ?? ''), doc.id ?? `doc-${seq}`);
      structuredByIndex.set(seq, {
        title: doc.title.trim(),
        duplicate_of: doc.duplicate_of ?? null,
        document: filterMaterialDocxSource(baseStructure) as RedactedDocumentStructure,
      });
    }
  }

  const cacheDir = resolve(options?.cacheDir ?? defaultDeterministicPdfCacheDir());
  await mkdir(cacheDir, { recursive: true, mode: 0o700 });

  const scanIndices = selectHybridScanDocIndices(
    preparedDocs.map((d) => ({
      index: d.index,
      title: d.title,
      name: d.name,
      sizeBytes: d.bytes.byteLength,
    })),
    options?.selectionVersion ?? 'v2',
  );
  const volCount = options?.singleVolume ? 1 : chooseHybridVolumeCount(preparedDocs.length);
  const totalN = preparedDocs.length;

  const workDir = await mkdtemp(join(tmpdir(), 'caged-hybrid-pdf-'));
  try {
    const docxDir = join(workDir, 'docx');
    const outDir = join(workDir, 'out');
    await mkdir(docxDir, { recursive: true, mode: 0o700 });
    await mkdir(outDir, { recursive: true, mode: 0o700 });

    const volumeManifestSpecs: Array<{
      volume_index: number;
      doc_count: number;
      segments: Array<{
        segment_index: number;
        mode: 'vector' | 'scan';
        sha256: string;
        docx_path: string;
        doc_count: number;
      }>;
    }> = [];

    for (let vPos = 0; vPos < volCount; vPos++) {
      const start = Math.round((vPos * totalN) / volCount);
      const end = Math.round(((vPos + 1) * totalN) / volCount);
      const slice = preparedDocs.slice(start, end);
      if (!slice.length) continue;

      const vIdx = vPos + 1;
      const segments: Array<{
        segment_index: number;
        mode: 'vector' | 'scan';
        sha256: string;
        docx_path: string;
        doc_count: number;
      }> = [];

      let cursor = 0;
      let segSeq = 0;
      while (cursor < slice.length) {
        const curDoc = slice[cursor]!;
        if (scanIndices.has(curDoc.index)) {
          segSeq += 1;
          const segPath = join(
            docxDir,
            `vol_${String(vIdx).padStart(2, '0')}_seg_${String(segSeq).padStart(3, '0')}_scan.docx`,
          );
          await writeFile(segPath, curDoc.bytes, { mode: 0o600 });
          segments.push({
            segment_index: segSeq,
            mode: 'scan',
            sha256: curDoc.sha256,
            docx_path: segPath,
            doc_count: 1,
          });
          cursor += 1;
          continue;
        }

        const vectorRun: PreparedDeterministicDocxItem[] = [];
        while (cursor < slice.length && !scanIndices.has(slice[cursor]!.index)) {
          vectorRun.push(slice[cursor]!);
          cursor += 1;
        }
        segSeq += 1;
        let segBytes: Uint8Array;
        if (vectorRun.length === 1) {
          segBytes = vectorRun[0]!.bytes;
        } else {
          const combinedStruct = combineMaterialSections(
            vectorRun.map((item) => {
              const s = structuredByIndex.get(item.index);
              if (!s) {
                throw new Error(`合册矢量段缺少结构化文书索引: #${item.index}`);
              }
              return s;
            }),
            options?.includeSectionHeadings,
          );
          const rawFlowDocx = await buildDocx(combinedStruct, { pagination: 'flow', materialMath: true });
          segBytes = normalizeDocxZipDeterministic(rawFlowDocx);
        }
        const segSha = sha256HexBytes(segBytes);
        const segPath = join(
          docxDir,
          `vol_${String(vIdx).padStart(2, '0')}_seg_${String(segSeq).padStart(3, '0')}_vec.docx`,
        );
        await writeFile(segPath, segBytes, { mode: 0o600 });
        segments.push({
          segment_index: segSeq,
          mode: 'vector',
          sha256: segSha,
          docx_path: segPath,
          doc_count: vectorRun.length,
        });
      }

      volumeManifestSpecs.push({
        volume_index: vIdx,
        doc_count: slice.length,
        segments,
      });
    }

    const manifestPath = join(workDir, 'manifest.json');
    await writeFile(
      manifestPath,
      JSON.stringify({
        cache_dir: cacheDir,
        output_dir: outDir,
        ...(options?.singleVolume ? { single_volume: true } : {}),
        volumes: volumeManifestSpecs,
      }),
      { mode: 0o600 },
    );

    const resultPath = join(workDir, 'result.json');
    const pyBin =
      process.env.PYTHON3_PATH?.trim() || (existsSync(PYENV_PY312) ? PYENV_PY312 : 'python3');
    const { stdout } = await execFileAsync(
      pyBin,
      [HYBRID_PDF_SCRIPT, '--manifest', manifestPath, '--result-file', resultPath],
      {
        timeout: 600_000,
        maxBuffer: 16 * 1024 * 1024,
        env: {
          ...process.env,
          PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? ''}`,
        },
      },
    );
    const rawResultText = existsSync(resultPath) ? await readFile(resultPath, 'utf8') : stdout;
    const parsed = JSON.parse(rawResultText) as {
      volumes?: Array<{
        volume_index: number;
        name: string;
        sha256: string;
        bytes: number;
        page_count: number;
        doc_count: number;
        scan_pages: number[];
      }>;
    };
    if (!Array.isArray(parsed?.volumes) || !parsed.volumes.length) {
      throw new Error('构建合册混合 PDF 失败：返回卷册列表为空');
    }

    const results: PreparedHybridPdfVolumeItem[] = [];
    for (const vol of parsed.volumes) {
      const bytes = new Uint8Array(await readFile(join(outDir, vol.name)));
      const actualSha = sha256HexBytes(bytes);
      if (actualSha !== vol.sha256) {
        throw new Error(`合册混合 PDF SHA-256 校验不一致: ${vol.name}`);
      }
      results.push({
        volume_index: vol.volume_index,
        name: vol.name,
        bytes,
        sha256: actualSha,
        page_count: vol.page_count,
        doc_count: vol.doc_count,
        scan_pages: Array.isArray(vol.scan_pages) ? vol.scan_pages : [],
      });
    }
    return results;
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * 按脱敏/整理分类文书逐份编译为无大片留白、嵌入中文字体的独立 `<文书名>.pdf`（同名自动消歧为 `（2）`、`（3）`，无 `001-` 前缀、无 15MB 分册），内容寻址缓存于 `segments-v2`。
 */
export async function buildDeterministicPreparedDocumentPdfs(
  attachments: ReadonlyArray<{
    id?: string;
    prepared_documents?: ReadonlyArray<CagedMaterialSourceDoc>;
  }>,
  options?: {
    emptyErrorLabel?: string;
    cacheDir?: string;
  },
): Promise<PreparedHybridPdfVolumeItem[]> {
  const errLabel = options?.emptyErrorLabel ?? '构建分类文书 PDF 失败：文书正文为空';
  const preparedDocs = await buildDeterministicPreparedDocxFiles(attachments, errLabel);
  if (!preparedDocs.length) return [];

  const stems = materialDeliveryStems(preparedDocs.map((d) => ({ name: d.title })));
  const cacheDir = resolve(options?.cacheDir ?? defaultDeterministicPdfCacheDir());
  await mkdir(cacheDir, { recursive: true, mode: 0o700 });

  const workDir = await mkdtemp(join(tmpdir(), 'caged-doc-pdfs-'));
  try {
    const docxDir = join(workDir, 'docx');
    const outDir = join(workDir, 'out');
    await mkdir(docxDir, { recursive: true, mode: 0o700 });
    await mkdir(outDir, { recursive: true, mode: 0o700 });

    const docSpecs: Array<{
      index: number;
      name: string;
      mode: 'vector';
      sha256: string;
      docx_path: string;
    }> = [];

    for (let i = 0; i < preparedDocs.length; i++) {
      const doc = preparedDocs[i]!;
      const name = `${stems[i]!}.pdf`;
      const docxPath = join(docxDir, `doc_${String(i + 1).padStart(4, '0')}.docx`);
      await writeFile(docxPath, doc.bytes, { mode: 0o600 });
      docSpecs.push({
        index: doc.index,
        name,
        mode: 'vector',
        sha256: doc.sha256,
        docx_path: docxPath,
      });
    }

    const manifestPath = join(workDir, 'manifest.json');
    await writeFile(
      manifestPath,
      JSON.stringify({
        cache_dir: cacheDir,
        output_dir: outDir,
        per_document: true,
        documents: docSpecs,
      }),
      { mode: 0o600 },
    );

    const resultPath = join(workDir, 'result.json');
    const pyBin =
      process.env.PYTHON3_PATH?.trim() || (existsSync(PYENV_PY312) ? PYENV_PY312 : 'python3');
    const { stdout } = await execFileAsync(
      pyBin,
      [HYBRID_PDF_SCRIPT, '--manifest', manifestPath, '--result-file', resultPath],
      {
        timeout: 600_000,
        maxBuffer: 16 * 1024 * 1024,
        env: {
          ...process.env,
          PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? ''}`,
        },
      },
    );
    const rawResultText = existsSync(resultPath) ? await readFile(resultPath, 'utf8') : stdout;
    const parsed = JSON.parse(rawResultText) as {
      volumes?: Array<{
        volume_index: number;
        name: string;
        sha256: string;
        bytes: number;
        page_count: number;
        doc_count: number;
        scan_pages: number[];
      }>;
    };
    if (!Array.isArray(parsed?.volumes) || parsed.volumes.length !== docSpecs.length) {
      throw new Error('构建分类文书 PDF 失败：输出数量与输入不一致');
    }

    const results: PreparedHybridPdfVolumeItem[] = [];
    for (const vol of parsed.volumes) {
      const bytes = new Uint8Array(await readFile(join(outDir, vol.name)));
      const actualSha = sha256HexBytes(bytes);
      if (actualSha !== vol.sha256) {
        throw new Error(`分类文书 PDF SHA-256 校验不一致: ${vol.name}`);
      }
      results.push({
        volume_index: vol.volume_index,
        name: vol.name,
        bytes,
        sha256: actualSha,
        page_count: vol.page_count,
        doc_count: vol.doc_count,
        scan_pages: Array.isArray(vol.scan_pages) ? vol.scan_pages : [],
      });
    }
    return results;
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

export interface PreparedDeterministicImagePdfItem {
  index: number;
  name: string;
  bytes: Uint8Array;
  sha256: string;
}

/**
 * 构建确定性去留白图像 PDF 集合：存在整理分册时按整理文书标题输出 `<文书名>.pdf`（超 15MB 自动切分册序），否则按附件输出 `案卷材料.pdf` / `案卷材料_N.pdf`。
 */
export async function buildDeterministicPreparedImagePdfs(
  attachments: ReadonlyArray<{
    id?: string;
    text?: string;
    model_text?: string;
    prepared_documents?: ReadonlyArray<CagedMaterialSourceDoc>;
  }>,
  options?: {
    emptyErrorLabel?: string;
    cacheDir?: string;
    combined?: boolean;
    converter?: (
      files: ReadonlyArray<{ bytes: Uint8Array }>,
      scopeId: string,
      storageRoot: string,
    ) => Promise<Buffer[]>;
  },
): Promise<PreparedDeterministicImagePdfItem[]> {
  const errLabel = options?.emptyErrorLabel ?? '构建确定性图像 PDF 失败：材料正文为空';
  const cacheBase = resolve(options?.cacheDir ?? defaultDeterministicPdfCacheDir());
  await mkdir(cacheBase, { recursive: true, mode: 0o700 });

  let docxInputs: Array<{ bytes: Uint8Array; filename: string }> = [];
  if (!options?.combined) {
    const splitItems = await buildDeterministicPreparedDocxFiles(attachments, errLabel);
    if (splitItems.length > 0) {
      docxInputs = splitItems.map((item) => ({ bytes: item.bytes, filename: item.name }));
    }
  }
  if (!docxInputs.length) {
    for (const [idx, att] of attachments.entries()) {
      const text = att.model_text ?? att.text ?? '';
      const hasDocs = Array.isArray(att.prepared_documents) && att.prepared_documents.length > 0;
      if (!hasDocs && !String(text).trim()) continue;
      const built = await buildDeterministicMaterialDocx(
        { prepared_documents: att.prepared_documents, text: String(text) },
        errLabel,
      );
      const stem =
        attachments.length <= 1 ? COMBINED_MATERIAL_PDF_STEM : `${COMBINED_MATERIAL_PDF_STEM}_${idx + 1}`;
      docxInputs.push({ bytes: built, filename: `${stem}.docx` });
    }
  }
  if (!docxInputs.length) return [];

  const scopeKey = sha256HexBytes(
    docxInputs.map((d) => `${d.filename}:${sha256HexBytes(d.bytes)}`).join('|'),
  ).slice(0, 24);
  const rendered = await renderMaterialImagePdfAttachments(docxInputs, `caged-${scopeKey}`, cacheBase, {
    ...(options?.converter ? { converter: options.converter } : {}),
  });
  return rendered.items.map((item, idx) => ({
    index: idx + 1,
    name: item.name,
    bytes: new Uint8Array(item.bytes),
    sha256: item.sha256,
  }));
}

export async function resolveCagedInputMaterials(
  declaredInputs: ReadonlyArray<{ path?: string; sha256?: string }> | undefined,
  attachments: ReadonlyArray<CagedMaterialAttachmentInput>,
  options: {
    allowedPathPrefixes: ReadonlyArray<string>;
    allowUnhashedDocxFallback?: boolean;
    allowUnhashedTextFallback?: boolean;
    defaultFallbackMode?: 'db_text' | 'docx';
    splitPreparedDocumentsByTitle?: boolean;
    emptyErrorLabel?: string;
    cacheDir?: string;
    imagePdfConverter?: (
      files: ReadonlyArray<{ bytes: Uint8Array }>,
      scopeId: string,
      storageRoot: string,
    ) => Promise<Buffer[]>;
  },
): Promise<ResolvedCagedMaterialItem[]> {
  const materials: ResolvedCagedMaterialItem[] = [];
  const matchedCombinedByIndex = new Set<number>();
  const matchedOriginalKeys = new Set<string>();
  const matchedPreparedGlobalIndices = new Set<number>();
  const matchedHybridPdfVolumes = new Set<number>();
  const matchedImagePdfIndices = new Set<number>();
  const cachedDocxBytes = new Map<number, Uint8Array>();
  let cachedPreparedItems: PreparedDeterministicDocxItem[] | null = null;
  let cachedHybridPdfVolumes: PreparedHybridPdfVolumeItem[] | null = null;
  let cachedHybridPdfVolumesV3: PreparedHybridPdfVolumeItem[] | null = null;
  let cachedImagePdfItems: PreparedDeterministicImagePdfItem[] | null = null;

  const getPreparedItems = async (): Promise<PreparedDeterministicDocxItem[]> => {
    if (!options.splitPreparedDocumentsByTitle) return [];
    if (cachedPreparedItems) return cachedPreparedItems;
    const eligible = attachments.map((att) =>
      Array.isArray(att.original_files) && att.original_files.length
        ? { id: att.id, prepared_documents: undefined }
        : { id: att.id, prepared_documents: att.prepared_documents },
    );
    cachedPreparedItems = await buildDeterministicPreparedDocxFiles(eligible, options.emptyErrorLabel);
    return cachedPreparedItems;
  };

  const getHybridPdfVolumes = async (
    version: HybridScanSelectionVersion = 'v2',
  ): Promise<PreparedHybridPdfVolumeItem[]> => {
    if (!options.splitPreparedDocumentsByTitle) return [];
    if (version === 'v3' && cachedHybridPdfVolumesV3) return cachedHybridPdfVolumesV3;
    if (version !== 'v3' && cachedHybridPdfVolumes) return cachedHybridPdfVolumes;
    const eligible = attachments.map((att) =>
      Array.isArray(att.original_files) && att.original_files.length
        ? { id: att.id, prepared_documents: undefined }
        : { id: att.id, prepared_documents: att.prepared_documents },
    );
    const built = await buildDeterministicPreparedHybridPdfVolumes(eligible, {
      emptyErrorLabel: options.emptyErrorLabel,
      selectionVersion: version,
      ...(options.cacheDir ? { cacheDir: options.cacheDir } : {}),
    });
    if (version === 'v3') cachedHybridPdfVolumesV3 = built;
    else cachedHybridPdfVolumes = built;
    return built;
  };

  const getImagePdfItems = async (): Promise<PreparedDeterministicImagePdfItem[]> => {
    if (cachedImagePdfItems) return cachedImagePdfItems;
    const eligible = attachments.map((att) =>
      Array.isArray(att.original_files) && att.original_files.length
        ? { id: att.id, prepared_documents: undefined, text: undefined }
        : {
            id: att.id,
            text: att.model_text ?? att.text,
            prepared_documents: options.splitPreparedDocumentsByTitle ? att.prepared_documents : undefined,
          },
    );
    cachedImagePdfItems = await buildDeterministicPreparedImagePdfs(eligible, {
      emptyErrorLabel: options.emptyErrorLabel,
      ...(options.cacheDir ? { cacheDir: options.cacheDir } : {}),
      ...(options.imagePdfConverter ? { converter: options.imagePdfConverter } : {}),
    });
    return cachedImagePdfItems;
  };

  const getDocxBytes = async (idx: number): Promise<Uint8Array | null> => {
    if (cachedDocxBytes.has(idx)) return cachedDocxBytes.get(idx)!;
    const att = attachments[idx];
    if (!att) return null;
    const text = att.model_text ?? att.text;
    const hasDocs = Array.isArray(att.prepared_documents) && att.prepared_documents.length > 0;
    if (!hasDocs && (typeof text !== 'string' || !text.trim())) return null;
    const built = await buildDeterministicMaterialDocx(
      {
        prepared_documents: att.prepared_documents,
        text: text ?? '',
      },
      options.emptyErrorLabel,
    );
    cachedDocxBytes.set(idx, built);
    return built;
  };

  for (const decl of declaredInputs ?? []) {
    const relPath = String(decl?.path ?? '');
    const matchedPrefix = options.allowedPathPrefixes.some((prefix) => relPath.startsWith(prefix));
    const targetName = matchedPrefix ? basename(relPath) : '';
    if (!targetName) continue;
    const expectsDocx = targetName.toLowerCase().endsWith('.docx');

    // 1. 优先匹配原件二进制文件
    let matchedOriginal = false;
    for (const [idx, att] of attachments.entries()) {
      if (!Array.isArray(att.original_files)) continue;
      for (const orig of att.original_files) {
        const bytes = new Uint8Array(Buffer.from(orig.content_base64, 'base64'));
        const calcSha = sha256HexBytes(bytes);
        if (calcSha !== orig.sha256) {
          throw new Error(`原件 SHA-256 校验不匹配: ${orig.name}`);
        }
        if (
          orig.sha256 === decl.sha256 ||
          (!decl.sha256 && orig.name === targetName) ||
          (attachments.length === 1 && orig.name === targetName)
        ) {
          materials.push({ name: targetName, bytes, sha256: calcSha });
          matchedOriginalKeys.add(`${idx}:${orig.name}:${orig.sha256}`);
          matchedOriginal = true;
          break;
        }
      }
      if (matchedOriginal) break;
    }
    if (matchedOriginal) continue;

    // 1.5 按整理标题拆分的独立 DOCX 匹配（保留历史合册 `附件N.docx` 兼容分支在步骤 3）
    if (options.splitPreparedDocumentsByTitle && expectsDocx) {
      const preparedList = await getPreparedItems();
      const isGenericAttachmentName = /^附件\d+\.docx$/i.test(targetName);
      const hit = preparedList.find(
        (item) =>
          !matchedPreparedGlobalIndices.has(item.index) &&
          !matchedCombinedByIndex.has(item.attachment_index) &&
          ((item.name === targetName && (!decl.sha256 || item.sha256 === decl.sha256)) ||
            (!isGenericAttachmentName && Boolean(decl.sha256) && item.sha256 === decl.sha256)),
      );
      if (hit) {
        materials.push({ name: hit.name, bytes: hit.bytes, sha256: hit.sha256 });
        matchedPreparedGlobalIndices.add(hit.index);
        continue;
      }
    }

    // 1.6 合册混合 PDF 卷宗（`案卷材料_第XX册.pdf`）与确定性去留白图像 PDF（`<文书名>.pdf`）匹配
    if (targetName.toLowerCase().endsWith('.pdf')) {
      const looksLikeHybridVolume = /^案卷材料_第\d+册\.pdf$/i.test(targetName);
      if (options.splitPreparedDocumentsByTitle && looksLikeHybridVolume) {
        const hybridVolumes = await getHybridPdfVolumes('v2');
        let volHit = hybridVolumes.find(
          (v) =>
            !matchedHybridPdfVolumes.has(v.volume_index) &&
            ((v.name === targetName && (!decl.sha256 || v.sha256 === decl.sha256)) ||
              (Boolean(decl.sha256) && v.sha256 === decl.sha256)),
        );
        if (!volHit && decl.sha256) {
          const hybridVolumesV3 = await getHybridPdfVolumes('v3');
          volHit = hybridVolumesV3.find(
            (v) =>
              !matchedHybridPdfVolumes.has(v.volume_index) &&
              ((v.name === targetName && v.sha256 === decl.sha256) || v.sha256 === decl.sha256),
          );
        }
        if (volHit) {
          materials.push({ name: volHit.name, bytes: volHit.bytes, sha256: volHit.sha256 });
          matchedHybridPdfVolumes.add(volHit.volume_index);
          continue;
        }
        if (decl.sha256) {
          const legacyHit = await readLegacyCachedHybridPdfVolumeBySha256(decl.sha256, targetName);
          if (legacyHit) {
            materials.push(legacyHit);
            const parsedIdx = /^案卷材料_第(\d+)册\.pdf$/i.exec(targetName);
            matchedHybridPdfVolumes.add(parsedIdx ? Number(parsedIdx[1]) : materials.length + 1000);
            continue;
          }
        }
      }

      const imagePdfs = await getImagePdfItems();
      const imgHit = imagePdfs.find(
        (item) =>
          !matchedImagePdfIndices.has(item.index) &&
          ((item.name === targetName && (!decl.sha256 || item.sha256 === decl.sha256)) ||
            (Boolean(decl.sha256) && item.sha256 === decl.sha256)),
      );
      if (imgHit) {
        materials.push({ name: imgHit.name, bytes: imgHit.bytes, sha256: imgHit.sha256 });
        matchedImagePdfIndices.add(imgHit.index);
        continue;
      }

      if (options.splitPreparedDocumentsByTitle && !looksLikeHybridVolume && decl.sha256) {
        const hybridVolumes = await getHybridPdfVolumes('v2');
        let shaVolHit = hybridVolumes.find(
          (v) => !matchedHybridPdfVolumes.has(v.volume_index) && v.sha256 === decl.sha256,
        );
        if (!shaVolHit) {
          const hybridVolumesV3 = await getHybridPdfVolumes('v3');
          shaVolHit = hybridVolumesV3.find(
            (v) => !matchedHybridPdfVolumes.has(v.volume_index) && v.sha256 === decl.sha256,
          );
        }
        if (shaVolHit) {
          materials.push({ name: shaVolHit.name, bytes: shaVolHit.bytes, sha256: shaVolHit.sha256 });
          matchedHybridPdfVolumes.add(shaVolHit.volume_index);
          continue;
        }
      }
    }

    // 2. 匹配文本摘要（model_sha256 / sha256 / 正文实算哈希）及未带哈希的 附件N.txt 直读回退
    let textIdx = attachments.findIndex((att, idx) => {
      if (matchedCombinedByIndex.has(idx)) return false;
      if (decl.sha256) {
        if (typeof att?.model_sha256 === 'string' && att.model_sha256 === decl.sha256 && typeof att?.model_text === 'string') {
          return true;
        }
        if (typeof att?.sha256 === 'string' && att.sha256 === decl.sha256 && typeof att?.text === 'string') {
          return true;
        }
        const candidateText = typeof att?.model_text === 'string' ? att.model_text : att?.text;
        if (typeof candidateText === 'string' && candidateText.trim() && sha256HexBytes(candidateText) === decl.sha256) {
          return true;
        }
      }
      return false;
    });
    if (textIdx < 0 && !expectsDocx && targetName.toLowerCase().endsWith('.txt') && options.allowUnhashedTextFallback && !decl.sha256) {
      const m = /^附件(\d+)\.txt$/i.exec(targetName);
      if (m) {
        const candIdx = Number(m[1]) - 1;
        const att = attachments[candIdx];
        const candidateText = typeof att?.model_text === 'string' ? att.model_text : att?.text;
        if (att && !matchedCombinedByIndex.has(candIdx) && typeof candidateText === 'string' && candidateText.trim()) {
          textIdx = candIdx;
        }
      } else if (attachments.length === 1 && !matchedCombinedByIndex.has(0)) {
        const candidateText = typeof attachments[0]?.model_text === 'string' ? attachments[0].model_text : attachments[0]?.text;
        if (typeof candidateText === 'string' && candidateText.trim()) {
          textIdx = 0;
        }
      }
    }
    if (textIdx >= 0) {
      const att = attachments[textIdx]!;
      const exactText =
        (decl.sha256 && att.model_sha256 === decl.sha256 && typeof att.model_text === 'string')
          ? att.model_text
          : (decl.sha256 && att.sha256 === decl.sha256 && typeof att.text === 'string')
            ? att.text
            : (typeof att.model_text === 'string' ? att.model_text : att.text!);
      if (expectsDocx) {
        const bytes = await buildDeterministicMaterialDocx(
          {
            prepared_documents: att.prepared_documents,
            text: exactText,
          },
          options.emptyErrorLabel,
        );
        materials.push({ name: targetName, bytes, sha256: sha256HexBytes(bytes) });
      } else {
        materials.push({ name: targetName, text: exactText, sha256: sha256HexBytes(exactText) });
      }
      matchedCombinedByIndex.add(textIdx);
      continue;
    }

    // 3. 匹配确定性合册 DOCX 二进制 SHA-256（兼容已出题的历史单文件 `附件N.docx` 契约）
    if (expectsDocx) {
      for (const [idx] of attachments.entries()) {
        if (matchedCombinedByIndex.has(idx)) continue;
        const docxBytes = await getDocxBytes(idx);
        if (
          docxBytes &&
          ((options.allowUnhashedDocxFallback && !decl.sha256) || sha256HexBytes(docxBytes) === decl.sha256)
        ) {
          materials.push({ name: targetName, bytes: docxBytes, sha256: sha256HexBytes(docxBytes) });
          matchedCombinedByIndex.add(idx);
          break;
        }
      }
    }
  }

  for (const [idx, att] of attachments.entries()) {
    if (Array.isArray(att.original_files) && att.original_files.length) {
      for (const orig of att.original_files) {
        if (matchedOriginalKeys.has(`${idx}:${orig.name}:${orig.sha256}`)) continue;
        const bytes = new Uint8Array(Buffer.from(orig.content_base64, 'base64'));
        const calcSha = sha256HexBytes(bytes);
        if (calcSha !== orig.sha256) {
          throw new Error(`原件 SHA-256 校验不匹配: ${orig.name}`);
        }
        materials.push({ name: orig.name, bytes, sha256: calcSha });
        matchedOriginalKeys.add(`${idx}:${orig.name}:${orig.sha256}`);
      }
      continue;
    }
    if (matchedCombinedByIndex.has(idx)) continue;
    if (matchedHybridPdfVolumes.size > 0 || matchedImagePdfIndices.size > 0) continue;

    if (options.defaultFallbackMode === 'db_text') {
      const plainText =
        typeof att.model_text === 'string' && att.model_text.trim()
          ? att.model_text
          : typeof att.text === 'string' && att.text.trim()
            ? att.text
            : Array.isArray(att.prepared_documents) && att.prepared_documents.length > 0
              ? att.prepared_documents
                  .map((d) => {
                    const t = typeof d.title === 'string' && d.title.trim() ? `## ${d.title.trim()}\n` : '';
                    const b = typeof d.text === 'string' ? d.text.trim() : '';
                    return b ? `${t}${b}` : '';
                  })
                  .filter(Boolean)
                  .join('\n\n')
              : '';
      if (plainText.trim()) {
        materials.push({ name: `附件${idx + 1}.txt`, text: plainText, sha256: sha256HexBytes(plainText) });
        continue;
      }
    }

    if (options.splitPreparedDocumentsByTitle) {
      const preparedForAtt = (await getPreparedItems()).filter((item) => item.attachment_index === idx);
      if (preparedForAtt.length > 0) {
        for (const item of preparedForAtt) {
          if (matchedPreparedGlobalIndices.has(item.index)) continue;
          materials.push({ name: item.name, bytes: item.bytes, sha256: item.sha256 });
          matchedPreparedGlobalIndices.add(item.index);
        }
        continue;
      }
    }

    const docxBytes = await getDocxBytes(idx);
    if (docxBytes) {
      materials.push({ name: `附件${idx + 1}.docx`, bytes: docxBytes, sha256: sha256HexBytes(docxBytes) });
    }
  }

  const resolvedPreparedItems = cachedPreparedItems as PreparedDeterministicDocxItem[] | null;
  if (options.splitPreparedDocumentsByTitle && resolvedPreparedItems && resolvedPreparedItems.length > 0) {
    const orderByPreparedName = new Map<string, number>();
    for (const item of resolvedPreparedItems) {
      orderByPreparedName.set(`${item.name}:${item.sha256}`, item.index);
    }
    const allArePrepared =
      materials.length > 0 && materials.every((m) => orderByPreparedName.has(`${m.name}:${m.sha256}`));
    if (allArePrepared) {
      materials.sort(
        (a, b) =>
          (orderByPreparedName.get(`${a.name}:${a.sha256}`) ?? 0) -
          (orderByPreparedName.get(`${b.name}:${b.sha256}`) ?? 0),
      );
    }
  }

  return materials;
}
