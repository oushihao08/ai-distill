/**
 * 职责：初牛（Chuniu）出题前（before:4）内联校验关卡：核验 `chuniu_verifier_lib.py` 多副本零漂移、材料非空，并锁定装配进 `environment/model_visible_data_room/` 的精确路径与 SHA-256（委托 `server/project-cage/pre-authoring-lock.ts`）。
 * 主要公开入口：`assertChuniuVerifierLibCopiesSynced()`、`runChuniuPreAuthoringLock(ctx)`。
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { InlineBeforeGateContext, InlineBeforeGateOutput } from '../../../server/custom-steps/contract';
import {
  assertProjectSkillAssetCopiesSynced,
  runCagedPreAuthoringLock,
} from '../../../server/project-cage/pre-authoring-lock';

const CHUNIU_ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');

export async function assertChuniuVerifierLibCopiesSynced(rootDir = CHUNIU_ROOT_DIR): Promise<void> {
  await assertProjectSkillAssetCopiesSynced({
    projectRoot: rootDir,
    projectLabel: '初牛',
    masterScriptRelPath: 'scripts/chuniu_verifier_lib.py',
    assetFilename: 'chuniu_verifier_lib.py',
  });
}

export async function runChuniuPreAuthoringLock(ctx: InlineBeforeGateContext): Promise<InlineBeforeGateOutput> {
  return runCagedPreAuthoringLock(ctx, {
    projectRoot: CHUNIU_ROOT_DIR,
    projectLabel: '初牛',
    mountDir: 'environment/model_visible_data_room',
    mountPathField: 'data_room_path',
    lockedArrayKey: 'locked_data_room_inputs',
    syncedGraderLibFilename: 'chuniu_verifier_lib.py',
    includeDocxSourceNames: false,
    includeRedactedInputMode: true,
    defaultInputMode: 'prepared_docx',
    allowedDirectionModes: ['db_text', 'combined_docx', 'prepared_docx', 'prepared_pdf_hybrid', 'image_pdf'],
    emptyDocxErrorLabel: '构建初牛可见材料 DOCX 失败：材料正文为空',
  });
}
