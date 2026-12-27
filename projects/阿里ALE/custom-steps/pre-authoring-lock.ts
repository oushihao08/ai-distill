/**
 * 职责：ALE 出题前（before:4）内联校验关卡：核验 `ale_grader_lib.py` 多副本零漂移、材料非空，并锁定挂载进 `environment/data/` 的精确文件名与 SHA-256（委托 `server/project-cage/pre-authoring-lock.ts`）。
 * 主要公开入口：`assertAleGraderLibCopiesSynced()`、`runAlePreAuthoringLock(ctx)`。
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { InlineBeforeGateContext, InlineBeforeGateOutput } from '../../../server/custom-steps/contract';
import {
  assertProjectSkillAssetCopiesSynced,
  runCagedPreAuthoringLock,
} from '../../../server/project-cage/pre-authoring-lock';

const ALE_ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');

export async function assertAleGraderLibCopiesSynced(rootDir = ALE_ROOT_DIR): Promise<void> {
  await assertProjectSkillAssetCopiesSynced({
    projectRoot: rootDir,
    projectLabel: 'ALE',
    masterScriptRelPath: 'scripts/ale_grader_lib.py',
    assetFilename: 'ale_grader_lib.py',
  });
}

export async function runAlePreAuthoringLock(ctx: InlineBeforeGateContext): Promise<InlineBeforeGateOutput> {
  return runCagedPreAuthoringLock(ctx, {
    projectRoot: ALE_ROOT_DIR,
    projectLabel: 'ALE',
    mountDir: 'environment/data',
    mountPathField: 'environment_input_path',
    lockedArrayKey: 'locked_environment_inputs',
    syncedGraderLibFilename: 'ale_grader_lib.py',
    includeDocxSourceNames: true,
    includeRedactedInputMode: false,
    defaultInputMode: 'prepared_docx',
    allowedDirectionModes: ['db_text', 'combined_docx', 'prepared_docx', 'prepared_pdf_hybrid', 'image_pdf'],
    emptyDocxErrorLabel: '构建 ALE 输入 DOCX 失败：材料正文为空',
  });
}
