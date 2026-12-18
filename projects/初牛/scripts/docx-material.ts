/**
 * 职责：初牛（Chuniu）确定性可见材料构建器与前置输入匹配器（委托共用纯底座 `server/project-cage/deterministic-materials.ts`）。
 * 主要公开入口：`normalizeDocxZipDeterministic()`、`buildDeterministicChuniuMaterialDocx()`、`resolveChuniuDataRoomMaterials()`。
 */
import {
  buildDeterministicMaterialDocx,
  normalizeDocxZipDeterministic,
  resolveCagedInputMaterials,
  type CagedMaterialAttachmentInput,
  type CagedMaterialSourceDoc,
  type ResolvedCagedMaterialItem,
} from '../../../server/project-cage/deterministic-materials';

export { normalizeDocxZipDeterministic };
export type ChuniuMaterialSourceDoc = CagedMaterialSourceDoc;
export type ChuniuMaterialAttachmentInput = CagedMaterialAttachmentInput;

export async function buildDeterministicChuniuMaterialDocx(source: {
  prepared_documents?: ReadonlyArray<ChuniuMaterialSourceDoc>;
  text?: string;
}): Promise<Uint8Array> {
  return buildDeterministicMaterialDocx(source, '构建初牛可见材料 DOCX 失败：材料正文为空');
}

export async function resolveChuniuDataRoomMaterials(
  declaredInputs: ReadonlyArray<{ path?: string; sha256?: string }> | undefined,
  attachments: ReadonlyArray<ChuniuMaterialAttachmentInput>,
  options?: {
    cacheDir?: string;
    imagePdfConverter?: (
      files: ReadonlyArray<{ bytes: Uint8Array }>,
      scopeId: string,
      storageRoot: string,
    ) => Promise<Buffer[]>;
  },
): Promise<ResolvedCagedMaterialItem[]> {
  return resolveCagedInputMaterials(declaredInputs, attachments, {
    allowedPathPrefixes: [
      'environment/model_visible_data_room/',
      'model_visible_data_room/',
      'environment/input/',
    ],
    allowUnhashedDocxFallback: true,
    splitPreparedDocumentsByTitle: true,
    emptyErrorLabel: '构建初牛可见材料 DOCX 失败：材料正文为空',
    ...(options?.cacheDir ? { cacheDir: options.cacheDir } : {}),
    ...(options?.imagePdfConverter ? { imagePdfConverter: options.imagePdfConverter } : {}),
  });
}
