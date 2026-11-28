/**
 * 职责：跨项目共用的参数化出题前（before:4）材料哈希锁与判分底座多副本同源校验器。
 * 主要公开入口：
 * - `assertProjectSkillAssetCopiesSynced()`：核验 `scripts/<lib>.py` 与 `skill/assets/<lib>.py` 及 `skills/<domain>/assets/<lib>.py` 逐字节一致。
 * - `runCagedPreAuthoringLock()`：统一支持 `raw_passthrough` 原件二进制直通与确定性 `附件N.docx` 双模式哈希锁定，按项目笼配置的挂载目录与元数据字段名返回冻结快照。
 */
import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { InlineBeforeGateContext, InlineBeforeGateOutput } from '../custom-steps/contract';
import { buildDeterministicMaterialDocx } from './deterministic-materials';

const sha256Hex = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');

export async function assertProjectSkillAssetCopiesSynced(params: {
  projectRoot: string;
  projectLabel: string;
  masterScriptRelPath: string;
  assetFilename: string;
}): Promise<void> {
  const masterPath = join(params.projectRoot, params.masterScriptRelPath);
  const masterSha = sha256Hex(await readFile(masterPath));
  const candidates = [join(params.projectRoot, 'skill', 'assets', params.assetFilename)];
  const skillsDir = join(params.projectRoot, 'skills');
  const skillsStat = await stat(skillsDir).catch(() => null);
  if (skillsStat?.isDirectory()) {
    for (const entry of (await readdir(skillsDir)) as string[]) {
      if (!entry.startsWith('.')) {
        candidates.push(join(skillsDir, entry, 'assets', params.assetFilename));
      }
    }
  }
  for (const copyPath of candidates) {
    const st = await stat(copyPath).catch(() => null);
    if (!st?.isFile()) continue;
    const copySha = sha256Hex(await readFile(copyPath));
    if (copySha !== masterSha) {
      throw new Error(
        `${params.projectLabel} 出题前检查未通过：判分底座副本 ${copyPath.slice(params.projectRoot.length + 1)} 与 ${params.masterScriptRelPath} 指纹不一致，请先同步副本防漂移`,
      );
    }
  }
}

export interface CagedPreAuthoringLockConfig {
  projectRoot: string;
  projectLabel: string;
  /** 如 `environment/input` 或 `environment/model_visible_data_room`（不含末尾斜杠） */
  mountDir: string;
  /** 如 `environment_input_path` 或 `data_room_path` */
  mountPathField: string;
  /** 如 `locked_environment_inputs` 或 `locked_data_room_inputs` */
  lockedArrayKey: string;
  /** 可选：出题前需核验同源的判分库文件名（如 `ale_grader_lib.py`） */
  syncedGraderLibFilename?: string;
  /** 是否在确定性 DOCX 模式条目中附带 `source_names` */
  includeDocxSourceNames?: boolean;
  /** 是否在确定性 DOCX 模式顶层标记 `input_mode: 'redacted_docx'` */
  includeRedactedInputMode?: boolean;
  emptyDocxErrorLabel?: string;
}

export async function runCagedPreAuthoringLock(
  ctx: InlineBeforeGateContext,
  config: CagedPreAuthoringLockConfig,
): Promise<InlineBeforeGateOutput> {
  if (config.syncedGraderLibFilename) {
    await assertProjectSkillAssetCopiesSynced({
      projectRoot: config.projectRoot,
      projectLabel: config.projectLabel,
      masterScriptRelPath: `scripts/${config.syncedGraderLibFilename}`,
      assetFilename: config.syncedGraderLibFilename,
    });
  }

  const cleanMount = config.mountDir.replace(/\/+$/, '');
  if (ctx.raw_files?.length) {
    const lockedRawInputs = ctx.raw_files.map((rf, idx) => {
      if (!rf.name || !rf.sha256 || !/^[a-f0-9]{64}$/i.test(rf.sha256)) {
        throw new Error(`${config.projectLabel} 出题前检查未通过：第 ${idx + 1} 份原件缺少有效文件名或 SHA-256 指纹`);
      }
      const ext = rf.name.split('.').at(-1)?.toLowerCase() ?? 'bin';
      return {
        index: idx + 1,
        authoring_raw_path: `input/raw/${rf.name}`,
        [config.mountPathField]: `${cleanMount}/${rf.name}`,
        material_id: rf.material_id,
        format: ext,
        source_sha256: rf.sha256,
        sha256: rf.sha256,
        bytes: rf.size_bytes,
        source_names: [rf.name],
      };
    });
    return {
      frozen_metadata: {
        input_mode: 'raw_passthrough',
        [config.lockedArrayKey]: lockedRawInputs,
        locked_at: new Date().toISOString(),
      },
    };
  }

  const effectiveMaterials = ctx.model_materials?.length ? ctx.model_materials : ctx.materials;
  if (!effectiveMaterials.length) {
    throw new Error(`${config.projectLabel} 出题前检查未通过：当前题目未绑定任何有效来源材料`);
  }

  const lockedInputs: Record<string, unknown>[] = [];
  for (const [idx, mat] of effectiveMaterials.entries()) {
    if (!mat.sha256 || !/^[a-f0-9]{64}$/i.test(mat.sha256)) {
      throw new Error(`${config.projectLabel} 出题前检查未通过：第 ${idx + 1} 份材料缺少有效 SHA-256 指纹`);
    }
    const hasPreparedDocs = Array.isArray(mat.prepared_documents) && mat.prepared_documents.length > 0;
    if (typeof mat.text === 'string' && !mat.text.trim() && !hasPreparedDocs) {
      throw new Error(`${config.projectLabel} 出题前检查未通过：第 ${idx + 1} 份材料正文为空`);
    }

    let docxSha256 = mat.sha256;
    let byteCount = typeof mat.text === 'string' ? new TextEncoder().encode(mat.text).byteLength : undefined;
    if (hasPreparedDocs || (typeof mat.text === 'string' && mat.text.trim())) {
      const docxBytes = await buildDeterministicMaterialDocx(
        {
          prepared_documents: mat.prepared_documents,
          text: mat.text,
        },
        config.emptyDocxErrorLabel ?? `构建 ${config.projectLabel} 输入 DOCX 失败：材料正文为空`,
      );
      docxSha256 = sha256Hex(docxBytes);
      byteCount = docxBytes.byteLength;
    }

    lockedInputs.push({
      index: idx + 1,
      authoring_attachment_name: `附件${idx + 1}.docx`,
      [config.mountPathField]: `${cleanMount}/附件${idx + 1}.docx`,
      material_id: mat.id,
      format: 'docx',
      source_sha256: mat.sha256,
      sha256: docxSha256,
      ...(typeof byteCount === 'number' ? { bytes: byteCount } : {}),
      ...(config.includeDocxSourceNames ? { source_names: mat.source_names ?? [] } : {}),
    });
  }

  return {
    frozen_metadata: {
      ...(config.includeRedactedInputMode ? { input_mode: 'redacted_docx' } : {}),
      [config.lockedArrayKey]: lockedInputs,
      locked_at: new Date().toISOString(),
    },
  };
}
