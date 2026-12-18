/**
 * 职责：ALE 确定性 DOCX 输入材料构建器与前置输入匹配器（委托共用纯底座 `server/project-cage/deterministic-materials.ts`）。
 * 主要公开入口：`normalizeDocxZipDeterministic()`、`buildDeterministicAleMaterialDocx()`、`resolveAleInputMaterials()`。
 */
import {
  buildDeterministicMaterialDocx,
  normalizeDocxZipDeterministic,
  resolveCagedInputMaterials,
  type CagedMaterialAttachmentInput,
  type CagedMaterialSourceDoc,
} from '../../../server/project-cage/deterministic-materials';

export { normalizeDocxZipDeterministic };
export type AleMaterialSourceDoc = CagedMaterialSourceDoc;
export type AleMaterialAttachmentInput = CagedMaterialAttachmentInput;

export async function buildDeterministicAleMaterialDocx(source: {
  prepared_documents?: ReadonlyArray<AleMaterialSourceDoc>;
  text?: string;
}): Promise<Uint8Array> {
  return buildDeterministicMaterialDocx(source, '构建 ALE 输入 DOCX 失败：材料正文为空');
}

export async function resolveAleInputMaterials(
  declaredInputs: ReadonlyArray<{ path?: string; sha256?: string }> | undefined,
  attachments: ReadonlyArray<AleMaterialAttachmentInput>,
): Promise<Array<{ name: string; bytes?: Uint8Array; text?: string }>> {
  const resolved = await resolveCagedInputMaterials(declaredInputs, attachments, {
    allowedPathPrefixes: ['environment/data/', 'environment/input/'],
    allowUnhashedDocxFallback: false,
    splitPreparedDocumentsByTitle: true,
    emptyErrorLabel: '构建 ALE 输入 DOCX 失败：材料正文为空',
  });
  return resolved.map(({ name, bytes, text }) => ({
    name,
    ...(bytes !== undefined ? { bytes } : {}),
    ...(text !== undefined ? { text } : {}),
  }));
}
