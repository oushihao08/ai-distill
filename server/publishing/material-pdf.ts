/**
 * 职责：飞书交付与本地飞书 CLI 的材料图像 PDF 适配层；底层转换、去留白、分册与缓存统一委托 `../materials/material-pdf-render.ts`，此处仅负责把通用 PDF 渲染错误映射为飞书同步错误码（`FeishuError`）。
 * 主要公开入口：`convertMaterialDocxToImagePdf()`、`materialPdfAttachments()`、`peekCachedMaterialPdfNames()` 及命名辅助重导出。
 */
import { FeishuError as SyncError } from '../../toolSkills/feishu-operations/scripts/client';
import {
  COMBINED_MATERIAL_PDF_STEM,
  MATERIAL_PDF_MAX_BYTES,
  MaterialPdfRenderError,
  chineseVolumeNumber,
  convertDocxFilesToImagePdfs,
  isLegacyHashAttachmentList,
  materialCleanPdfBaseNames,
  materialPdfBaseNames,
  materialVolumeName,
  peekCachedMaterialImagePdfNames,
  renderMaterialImagePdfAttachments,
} from '../materials/material-pdf-render';

export {
  COMBINED_MATERIAL_PDF_STEM,
  MATERIAL_PDF_MAX_BYTES,
  chineseVolumeNumber,
  isLegacyHashAttachmentList,
  materialCleanPdfBaseNames,
  materialPdfBaseNames,
  materialVolumeName,
};

function mapToFeishuSyncError(error: unknown): never {
  if (error instanceof MaterialPdfRenderError) {
    if (error.reason_code === 'material_pdf_soffice_missing') {
      throw new SyncError('feishu_pdf_soffice_missing');
    }
    if (error.reason_code === 'material_pdf_cjk_font_failed') {
      throw new SyncError('feishu_pdf_cjk_font_failed');
    }
    throw new SyncError('feishu_pdf_conversion_failed');
  }
  throw error;
}

export async function convertMaterialDocxToImagePdf(
  files: Array<{ bytes: Uint8Array }>,
  workflowId: string,
  storageRoot: string,
): Promise<Buffer[]> {
  try {
    return await convertDocxFilesToImagePdfs(files, workflowId, storageRoot);
  } catch (error) {
    mapToFeishuSyncError(error);
  }
}

export async function peekCachedMaterialPdfNames(
  files: ReadonlyArray<{ bytes: Uint8Array; filename?: string; name?: string }>,
  workflowId: string,
  storageRoot: string,
): Promise<string[] | undefined> {
  return peekCachedMaterialImagePdfNames(files, workflowId, storageRoot);
}

export async function materialPdfAttachments(
  files: Array<{ bytes: Uint8Array; filename?: string; name?: string }>,
  workflowId: string,
  storageRoot: string,
): Promise<Array<{ name: string; bytes: Buffer }>> {
  try {
    const rendered = await renderMaterialImagePdfAttachments(files, workflowId, storageRoot);
    return rendered.items.map(({ name, bytes }) => ({ name, bytes }));
  } catch (error) {
    mapToFeishuSyncError(error);
  }
}
