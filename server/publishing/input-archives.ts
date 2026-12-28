/**
 * 职责：仅在飞书交付边界将已核准的公开输入封成单个标准 ZIP，核对附件总量。
 * 不扫描目录，不改成员内容，不读写业务状态。标答和证明由调用方独立处理。
 */
import {createHash} from 'node:crypto';
import {extname} from 'node:path';
import {buildZip} from '../document-generation/xlsx';

const INPUT_TYPES = new Set(['.pdf', '.docx', '.xlsx', '.png', '.jpg', '.jpeg']);
const MAX_ATTACHMENT_BYTES = 2_000_000_000;

export function assertAttachmentBudget(files: ReadonlyArray<{bytes: Uint8Array} | {size_bytes: number}>) {
  let total = 0;
  for (const file of files) {
    const size = 'bytes' in file ? file.bytes.byteLength : file.size_bytes;
    if (!Number.isSafeInteger(size) || size <= 0) throw new Error('交付附件为空或大小无效');
    total += size;
    if (total > MAX_ATTACHMENT_BYTES) throw new Error('交付附件总量超过 2 GB');
  }
}

export function packInputArchive(files: ReadonlyArray<{name: string; bytes: Uint8Array}>) {
  if (!files.length) throw new Error('缺少公开输入附件');
  assertAttachmentBudget(files);
  const members = files.map(({name, bytes}) => {
    // ZIP 内只允许平铺的原名文件。buildZip 另校验路径、控制字符和规范化重名。
    if (name.includes('/') || !INPUT_TYPES.has(extname(name).toLowerCase())) {
      throw new Error('公开输入附件须为独立的 PDF、DOCX、XLSX 或图片文件');
    }
    return {name, data: bytes};
  });
  // ZIP 目录使用 DOS 最小合法日期，保证重复封装摘要稳定；原件内部属性完整保留。
  const bytes = buildZip(members, new Date(1980, 0, 1));
  assertAttachmentBudget([{bytes}]);
  const id = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
  return {name: `输入附件-${id}.zip`, bytes, mimeType: 'application/zip' as const};
}
