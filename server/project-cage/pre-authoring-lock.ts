/**
 * 职责：跨项目共用的参数化出题前（before:4）多模态材料哈希锁、第 4 步出题锁定材料复现器与判分底座多副本同源校验器。
 * 主要公开入口：
 * - `assertProjectSkillAssetCopiesSynced()`：核验 `scripts/<lib>.py` 与 `skill/assets/<lib>.py` 及 `skills/<domain>/assets/<lib>.py` 逐字节一致。
 * - `CagedInputMode` / `resolveEffectiveInputMode()`：统一声明式五种非原件材料模式（`db_text` 数据库纯文本直读、`combined_docx` 合册 `附件N.docx`、`prepared_docx` 分件 `001-<标题>.docx`、`prepared_pdf_hybrid` 合册混合 PDF、`image_pdf` 去留白图像 PDF），原件期次自动走 `raw_passthrough`。
 * - `runCagedPreAuthoringLock()`：按项目 `defaultInputMode` + `allowedDirectionModes` 策略与可选 `authoring_direction` `[input_mode=...]` 指令锁定输入指纹。
 * - `materializeLockedBeforeGateInputs()` / `materializeRegisteredBeforeGateInputs()`：供 `server/authoring/jobs.ts` 在第 4 步出题沙盒挂载阶段复现二进制锁定文件并严格校验 SHA-256（统一复用 `deterministic-pdf-cache-v2` 缓存）。
 * - `resolveRegisteredBeforeGateTextMaterials()`：供 `server/authoring/jobs.ts` 在 `db_text` 模式下按同源投影清洗数据库文本并核验锁定 SHA-256（不渲染 `input/raw/`）。
 */
import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { purifyMaterialText } from '../../shared/scan-noise';
import type { CustomStepRegistry } from '../custom-steps/registry';
import type { InlineBeforeGateContext, InlineBeforeGateOutput } from '../custom-steps/contract';
import {
  buildDeterministicMaterialDocx,
  buildDeterministicPreparedDocxFiles,
  buildDeterministicPreparedHybridPdfVolumes,
  buildDeterministicPreparedImagePdfs,
  defaultDeterministicPdfCacheDir,
  type CagedMaterialSourceDoc,
} from './deterministic-materials';

export type CagedInputMode =
  | 'db_text'
  | 'combined_docx'
  | 'prepared_docx'
  | 'prepared_pdf_hybrid'
  | 'image_pdf';

const ALL_CAGED_INPUT_MODES: ReadonlyArray<CagedInputMode> = [
  'db_text',
  'combined_docx',
  'prepared_docx',
  'prepared_pdf_hybrid',
  'image_pdf',
];

const sha256Hex = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');

function extractMaterialPlainText(mat: {
  text?: string;
  prepared_documents?: ReadonlyArray<CagedMaterialSourceDoc>;
}): string {
  if (typeof mat.text === 'string' && mat.text.trim()) return mat.text;
  if (Array.isArray(mat.prepared_documents) && mat.prepared_documents.length > 0) {
    return mat.prepared_documents
      .map((d) => {
        const title = typeof d.title === 'string' && d.title.trim() ? `## ${d.title.trim()}\n` : '';
        const body = typeof d.text === 'string' ? d.text.trim() : '';
        return body ? `${title}${body}` : '';
      })
      .filter(Boolean)
      .join('\n\n');
  }
  return '';
}

export function resolveEffectiveInputMode(
  directionText: string,
  config: Pick<
    CagedPreAuthoringLockConfig,
    | 'defaultInputMode'
    | 'allowedDirectionModes'
    | 'splitPreparedDocumentsByTitle'
    | 'enablePreparedPdfHybridByDirection'
    | 'enableImagePdfByDirection'
  >,
  hasPreparedDocs: boolean,
): CagedInputMode {
  const defaultMode: CagedInputMode =
    config.defaultInputMode ??
    (config.splitPreparedDocumentsByTitle ? 'prepared_docx' : 'combined_docx');
  const allowedSet = new Set<CagedInputMode>(
    config.allowedDirectionModes ??
      (config.defaultInputMode
        ? ALL_CAGED_INPUT_MODES
        : ([
            'combined_docx',
            ...(config.splitPreparedDocumentsByTitle ? (['prepared_docx'] as const) : []),
            ...(config.enablePreparedPdfHybridByDirection ? (['prepared_pdf_hybrid'] as const) : []),
            ...(config.enableImagePdfByDirection ? (['image_pdf'] as const) : []),
          ] as CagedInputMode[])),
  );

  let requested: CagedInputMode | null = null;
  if (/\[input_mode=db_text\]/i.test(directionText)) requested = 'db_text';
  else if (/\[input_mode=(?:combined_docx|redacted_docx)\]/i.test(directionText)) requested = 'combined_docx';
  else if (/\[input_mode=prepared_docx\]/i.test(directionText)) requested = 'prepared_docx';
  else if (/\[input_mode=image_pdf(?::combined)?\]|(?:扫描)?图像\s*PDF/i.test(directionText)) requested = 'image_pdf';
  else if (/\[input_mode=prepared_pdf_hybrid(?:[:_]v3)?\]|合册混合\s*PDF/i.test(directionText)) {
    requested = 'prepared_pdf_hybrid';
  }

  let effective: CagedInputMode = requested && allowedSet.has(requested) ? requested : defaultMode;
  if ((effective === 'prepared_docx' || effective === 'prepared_pdf_hybrid') && !hasPreparedDocs) {
    effective = 'combined_docx';
  }
  return effective;
}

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
  /** 如 `environment/data` 或 `environment/model_visible_data_room`（不含末尾斜杠） */
  mountDir: string;
  /** 如 `environment_input_path` 或 `data_room_path` */
  mountPathField: string;
  /** 如 `locked_environment_inputs` 或 `locked_data_room_inputs` */
  lockedArrayKey: string;
  /** 可选：出题前需核验同源的判分库文件名（如 `ale_grader_lib.py` / `chuniu_verifier_lib.py`） */
  syncedGraderLibFilename?: string;
  /** 是否在确定性 DOCX 模式条目中附带 `source_names` */
  includeDocxSourceNames?: boolean;
  /** 是否在确定性合册 DOCX 模式顶层标记 `input_mode: 'redacted_docx'` */
  includeRedactedInputMode?: boolean;
  /** 统一声明式默认输入模式（优先于旧布尔字段；未指定时按旧字段向后兼容推导） */
  defaultInputMode?: CagedInputMode;
  /** 允许通过 `authoring_direction` 的 `[input_mode=...]` 动态切换的模式白名单（指定 `defaultInputMode` 时默认全部 5 种） */
  allowedDirectionModes?: ReadonlyArray<CagedInputMode>;
  /** @deprecated 向后兼容：请优先使用 `defaultInputMode` 与 `allowedDirectionModes` */
  splitPreparedDocumentsByTitle?: boolean;
  /** @deprecated 向后兼容：请优先使用 `allowedDirectionModes` */
  enablePreparedPdfHybridByDirection?: boolean;
  /** @deprecated 向后兼容：请优先使用 `allowedDirectionModes` */
  enableImagePdfByDirection?: boolean;
  emptyDocxErrorLabel?: string;
  /** 可选缓存目录覆盖（默认走统一 `deterministic-pdf-cache-v2`） */
  cacheDir?: string;
  /** 仅供测试替身覆盖图像 PDF 转换器 */
  imagePdfConverter?: (
    files: ReadonlyArray<{ bytes: Uint8Array }>,
    scopeId: string,
    storageRoot: string,
  ) => Promise<Buffer[]>;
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

  for (const [idx, mat] of effectiveMaterials.entries()) {
    if (!mat.sha256 || !/^[a-f0-9]{64}$/i.test(mat.sha256)) {
      throw new Error(`${config.projectLabel} 出题前检查未通过：第 ${idx + 1} 份材料缺少有效 SHA-256 指纹`);
    }
    const hasPreparedDocs = Array.isArray(mat.prepared_documents) && mat.prepared_documents.length > 0;
    if (typeof mat.text === 'string' && !mat.text.trim() && !hasPreparedDocs) {
      throw new Error(`${config.projectLabel} 出题前检查未通过：第 ${idx + 1} 份材料正文为空`);
    }
  }

  const directionText = typeof ctx.authoring_direction === 'string' ? ctx.authoring_direction : '';
  const hasPreparedDocs = effectiveMaterials.some(
    (m) => Array.isArray(m.prepared_documents) && m.prepared_documents.length > 0,
  );
  const effectiveMode = resolveEffectiveInputMode(directionText, config, hasPreparedDocs);

  if (effectiveMode === 'db_text') {
    const lockedTextInputs = effectiveMaterials.map((mat, idx) => {
      const plainText = purifyDbText(extractMaterialPlainText(mat));
      if (!plainText.trim()) {
        throw new Error(`${config.projectLabel} 出题前检查未通过：第 ${idx + 1} 份数据库材料正文为空`);
      }
      const textSha = sha256Hex(plainText);
      const byteCount = Buffer.byteLength(plainText, 'utf8');
      return {
        index: idx + 1,
        authoring_attachment_name: `附件${idx + 1}.txt`,
        [config.mountPathField]: `${cleanMount}/附件${idx + 1}.txt`,
        material_id: mat.id,
        format: 'txt',
        source_sha256: mat.sha256,
        sha256: textSha,
        bytes: byteCount,
        ...(config.includeDocxSourceNames ? { source_names: mat.source_names ?? [] } : {}),
      };
    });
    return {
      frozen_metadata: {
        input_mode: 'db_text',
        text_purified: true,
        [config.lockedArrayKey]: lockedTextInputs,
        locked_at: new Date().toISOString(),
      },
    };
  }

  if (effectiveMode === 'image_pdf') {
    const combinedImage = /\[input_mode=image_pdf:combined\]|合册(?:扫描)?图像\s*PDF/i.test(directionText);
    const imagePdfs = await buildDeterministicPreparedImagePdfs(effectiveMaterials, {
      emptyErrorLabel: config.emptyDocxErrorLabel ?? `构建 ${config.projectLabel} 图像 PDF 失败：材料正文为空`,
      combined: combinedImage,
      ...(config.cacheDir ? { cacheDir: config.cacheDir } : {}),
      ...(config.imagePdfConverter ? { converter: config.imagePdfConverter } : {}),
    });
    if (imagePdfs.length > 0) {
      const lockedImageInputs = imagePdfs.map((img) => ({
        index: img.index,
        authoring_raw_path: `input/raw/${img.name}`,
        authoring_attachment_name: img.name,
        [config.mountPathField]: `${cleanMount}/${img.name}`,
        format: 'pdf',
        sha256: img.sha256,
        bytes: img.bytes.byteLength,
      }));
      return {
        frozen_metadata: {
          input_mode: 'image_pdf',
          combined: combinedImage,
          pdf_count: lockedImageInputs.length,
          [config.lockedArrayKey]: lockedImageInputs,
          locked_at: new Date().toISOString(),
        },
      };
    }
  }

  if (effectiveMode === 'prepared_pdf_hybrid' && hasPreparedDocs) {
    const hybridSelectionVersion = /\[input_mode=prepared_pdf_hybrid[:_]v3\]/i.test(directionText) ? 'v3' : 'v2';
    const hybridVolumes = await buildDeterministicPreparedHybridPdfVolumes(effectiveMaterials, {
      emptyErrorLabel: config.emptyDocxErrorLabel ?? `构建 ${config.projectLabel} 合册混合 PDF 失败：文书正文为空`,
      selectionVersion: hybridSelectionVersion,
      ...(config.cacheDir ? { cacheDir: config.cacheDir } : {}),
    });
    if (hybridVolumes.length > 0) {
      const lockedHybridInputs = hybridVolumes.map((vol) => ({
        index: vol.volume_index,
        authoring_raw_path: `input/raw/${vol.name}`,
        authoring_attachment_name: vol.name,
        [config.mountPathField]: `${cleanMount}/${vol.name}`,
        format: 'pdf',
        sha256: vol.sha256,
        bytes: vol.bytes.byteLength,
        page_count: vol.page_count,
      }));
      return {
        frozen_metadata: {
          input_mode: 'prepared_pdf_hybrid',
          ...(hybridSelectionVersion === 'v3' ? { selection_version: 'v3' } : {}),
          volume_count: lockedHybridInputs.length,
          [config.lockedArrayKey]: lockedHybridInputs,
          locked_at: new Date().toISOString(),
        },
      };
    }
  }

  if (effectiveMode === 'prepared_docx' && hasPreparedDocs) {
    const preparedFiles = await buildDeterministicPreparedDocxFiles(
      effectiveMaterials,
      config.emptyDocxErrorLabel ?? `构建 ${config.projectLabel} 分册 DOCX 失败：文书正文为空`,
    );
    if (preparedFiles.length > 0) {
      const lockedPreparedInputs = preparedFiles.map((pf) => ({
        index: pf.index,
        ...(pf.doc_id ? { doc_id: pf.doc_id } : {}),
        title: pf.title,
        authoring_raw_path: `input/raw/${pf.name}`,
        authoring_attachment_name: pf.name,
        [config.mountPathField]: `${cleanMount}/${pf.name}`,
        ...(pf.material_id ? { material_id: pf.material_id } : {}),
        format: 'docx',
        sha256: pf.sha256,
        bytes: pf.bytes.byteLength,
      }));
      return {
        frozen_metadata: {
          input_mode: 'prepared_docx',
          prepared_document_count: lockedPreparedInputs.length,
          [config.lockedArrayKey]: lockedPreparedInputs,
          locked_at: new Date().toISOString(),
        },
      };
    }
  }

  const lockedInputs: Record<string, unknown>[] = [];
  for (const [idx, mat] of effectiveMaterials.entries()) {
    const hasPreparedDocs = Array.isArray(mat.prepared_documents) && mat.prepared_documents.length > 0;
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

interface LockedMaterialItem { sha256?: string; authoring_attachment_name?: string; }

function extractLockedItemsArray(gateObj: Record<string, unknown>): LockedMaterialItem[] | undefined {
  for (const [key, val] of Object.entries(gateObj)) {
    if (key.startsWith('locked_') && Array.isArray(val)) return val as LockedMaterialItem[];
  }
  return undefined;
}

function matchesLockedFile(file: { name: string; sha256: string }, item: LockedMaterialItem | undefined): boolean {
  return !!item && file.sha256 === item.sha256 &&
    (item.authoring_attachment_name === undefined || file.name === item.authoring_attachment_name);
}

function selectMaterializedGate<T>(gates: readonly T[], mode: (gate: T) => unknown) {
  for (const supported of ['prepared_pdf_hybrid', 'image_pdf', 'prepared_docx']) {
    const match = gates.find(gate => mode(gate) === supported);
    if (match !== undefined) return match;
  }
  return undefined;
}

/**
 * 在第 4 步出题执行前，将 `before:4` 锁定的 `prepared_pdf_hybrid`、`image_pdf` 或 `prepared_docx` 材料确定性复现为沙盒挂载文件，并逐项核验锁定指纹。
 */
export async function materializeLockedBeforeGateInputs(params: {
  beforeGates: ReadonlyArray<unknown>;
  attachments: ReadonlyArray<{
    id?: string;
    text?: string;
    prepared_documents?: ReadonlyArray<CagedMaterialSourceDoc>;
  }>;
  storageRoot: string;
  cacheDir?: string;
  imagePdfConverter?: (
    files: ReadonlyArray<{ bytes: Uint8Array }>,
    scopeId: string,
    storageRoot: string,
  ) => Promise<Buffer[]>;
}): Promise<Array<{ name: string; sha256: string; bytes: Uint8Array }> | undefined> {
  const gates = params.beforeGates.filter((g): g is Record<string, unknown> => Boolean(g && typeof g === 'object'));
  const cacheDir = params.cacheDir ?? defaultDeterministicPdfCacheDir(params.storageRoot);

  const gate = selectMaterializedGate(gates, g => g.input_mode);
  if (!gate) return undefined;
  if (gate.input_mode === 'prepared_pdf_hybrid') {
    const builtHybrid = await buildDeterministicPreparedHybridPdfVolumes(params.attachments, {
      cacheDir,
      selectionVersion: gate.selection_version === 'v3' ? 'v3' : 'v2',
    });
    const lockedItems = extractLockedItemsArray(gate);
    if (lockedItems?.length) {
      if (
        builtHybrid.length !== lockedItems.length ||
        builtHybrid.some((vol, idx) => !matchesLockedFile(vol, lockedItems[idx]))
      ) {
        throw Object.assign(new Error('prepared hybrid pdf digest mismatch'), {
          reason_code: 'authoring_input_binding_changed',
        });
      }
    }
    return builtHybrid.length
      ? builtHybrid.map((vol) => ({ name: vol.name, sha256: vol.sha256, bytes: vol.bytes }))
      : undefined;
  }

  if (gate.input_mode === 'image_pdf') {
    const builtImagePdfs = await buildDeterministicPreparedImagePdfs(params.attachments, {
      cacheDir,
      combined: gate.combined === true,
      ...(params.imagePdfConverter ? { converter: params.imagePdfConverter } : {}),
    });
    const lockedItems = extractLockedItemsArray(gate);
    if (lockedItems?.length) {
      if (
        builtImagePdfs.length !== lockedItems.length ||
        builtImagePdfs.some((img, idx) => !matchesLockedFile(img, lockedItems[idx]))
      ) {
        throw Object.assign(new Error('prepared image pdf digest mismatch'), {
          reason_code: 'authoring_input_binding_changed',
        });
      }
    }
    return builtImagePdfs.length
      ? builtImagePdfs.map((img) => ({ name: img.name, sha256: img.sha256, bytes: img.bytes }))
      : undefined;
  }

  if (gate.input_mode === 'prepared_docx') {
    const builtPrepared = await buildDeterministicPreparedDocxFiles(params.attachments);
    const lockedItems = extractLockedItemsArray(gate);
    if (lockedItems?.length) {
      if (
        builtPrepared.length !== lockedItems.length ||
        builtPrepared.some((pf, idx) => !matchesLockedFile(pf, lockedItems[idx]))
      ) {
        throw Object.assign(new Error('prepared docx digest mismatch'), {
          reason_code: 'authoring_input_binding_changed',
        });
      }
    }
    return builtPrepared.length
      ? builtPrepared.map((pf) => ({ name: pf.name, sha256: pf.sha256, bytes: pf.bytes }))
      : undefined;
  }

  return undefined;
}

/** Worker 用冻结的步骤键查本项目注册的材料投影，再逐册复现并验证原锁；不重算或改写锁。 */
export async function materializeRegisteredBeforeGateInputs(
  params: Omit<Parameters<typeof materializeLockedBeforeGateInputs>[0], 'beforeGates'> & {
    frozenGates: Record<string, unknown>;
    registry: Pick<CustomStepRegistry, 'getByStepKey'>;
  },
) {
  const { frozenGates, registry, ...inputs } = params;
  const entries = Object.entries(frozenGates).filter(
    (entry): entry is [string, Record<string, unknown>] =>
      entry[0] !== 'repair_evaluation' && !!entry[1] && typeof entry[1] === 'object',
  );
  const selected = selectMaterializedGate(entries, ([, gate]) => gate.input_mode);
  if (!selected) return undefined;
  const [stepKey, gate] = selected;
  const projection = registry.getByStepKey(stepKey)?.lockedMaterialProjection;
  const frozenVersion = gate.material_projection;
  const resolvedApply =
    frozenVersion === undefined
      ? projection?.apply
      : typeof frozenVersion === 'string' && frozenVersion === projection?.version
        ? projection.apply
        : typeof frozenVersion === 'string'
          ? projection?.legacyVersions?.[frozenVersion]
          : undefined;
  if (frozenVersion !== undefined && !resolvedApply) {
    throw Object.assign(new Error('unknown frozen material projection'), { reason_code: 'authoring_input_binding_changed' });
  }
  const replay = (attachments: typeof inputs.attachments) =>
    materializeLockedBeforeGateInputs({ ...inputs, attachments, beforeGates: [gate] });
  if (!resolvedApply) return replay(inputs.attachments);
  if (!extractLockedItemsArray(gate)?.length) {
    throw Object.assign(new Error('missing frozen material manifest'), { reason_code: 'authoring_input_binding_changed' });
  }
  const projected = resolvedApply(inputs.attachments);
  if (frozenVersion !== undefined || projected === inputs.attachments) return replay(projected);
  // 旧锁未记投影版本。仅当原锁 SHA 拒绝当前投影结果时，依次核验历史兼容投影与旧版原字节。
  try {
    return await replay(projected);
  } catch (error) {
    if ((error as { reason_code?: string })?.reason_code !== 'authoring_input_binding_changed') throw error;
    for (const legacyFn of Object.values(projection?.legacyVersions ?? {})) {
      try {
        return await replay(legacyFn(inputs.attachments));
      } catch (legacyErr) {
        if ((legacyErr as { reason_code?: string })?.reason_code !== 'authoring_input_binding_changed') throw legacyErr;
      }
    }
    return replay(inputs.attachments);
  }
}

function purifyDbText(raw: string): string {
  const purified = purifyMaterialText(raw, { englishOnlyParagraphs: false });
  return purified.trim() ? purified : raw;
}

/**
 * Worker 在 `db_text` 模式下按冻结步骤键查项目材料投影清洗数据库文本，并逐项校验与 `before:4` 前置锁相同的 SHA-256。
 * 不渲染 `input/raw/` 二进制文件，作者直接读 `input/attachments/附件N.txt`。
 */
export function resolveRegisteredBeforeGateTextMaterials<
  T extends { id?: string; sha256: string; text: string; source_names?: string[]; prepared_documents?: ReadonlyArray<CagedMaterialSourceDoc> },
>(params: {
  frozenGates: Record<string, unknown>;
  registry: Pick<CustomStepRegistry, 'getByStepKey'>;
  materials: ReadonlyArray<T>;
}): T[] | undefined {
  const entries = Object.entries(params.frozenGates).filter(
    (entry): entry is [string, Record<string, unknown>] =>
      entry[0] !== 'repair_evaluation' && !!entry[1] && typeof entry[1] === 'object',
  );
  const selected = entries.find(([, gate]) => gate.input_mode === 'db_text');
  if (!selected) return undefined;
  const [stepKey, gate] = selected;
  const lockedItems = extractLockedItemsArray(gate);
  if (!lockedItems?.length) {
    throw Object.assign(new Error('missing frozen db_text material manifest'), {
      reason_code: 'authoring_input_binding_changed',
    });
  }

  const projection = params.registry.getByStepKey(stepKey)?.lockedMaterialProjection;
  const frozenVersion = gate.material_projection;
  const resolvedApply =
    frozenVersion === undefined
      ? projection?.apply
      : typeof frozenVersion === 'string' && frozenVersion === projection?.version
        ? projection.apply
        : typeof frozenVersion === 'string'
          ? projection?.legacyVersions?.[frozenVersion]
          : undefined;
  if (frozenVersion !== undefined && !resolvedApply) {
    throw Object.assign(new Error('unknown frozen material projection'), {
      reason_code: 'authoring_input_binding_changed',
    });
  }

  const shouldPurify = gate.text_purified === true;
  const verify = (candidates: ReadonlyArray<T>): T[] => {
    if (candidates.length !== lockedItems.length) {
      throw Object.assign(new Error('db_text material count mismatch'), {
        reason_code: 'authoring_input_binding_changed',
      });
    }
    return candidates.map((mat, idx) => {
      const rawText = extractMaterialPlainText(mat);
      const plainText = shouldPurify ? purifyDbText(rawText) : rawText;
      const calcSha = sha256Hex(plainText);
      const item = lockedItems[idx];
      if (!item || calcSha !== item.sha256) {
        throw Object.assign(new Error('db_text material digest mismatch'), {
          reason_code: 'authoring_input_binding_changed',
        });
      }
      return { ...mat, text: plainText, sha256: calcSha };
    });
  };

  if (!resolvedApply) return verify(params.materials);
  const projected = resolvedApply(params.materials as any) as T[];
  if (frozenVersion !== undefined || projected === params.materials) return verify(projected);
  try {
    return verify(projected);
  } catch (error) {
    if ((error as { reason_code?: string })?.reason_code !== 'authoring_input_binding_changed') throw error;
    for (const legacyFn of Object.values(projection?.legacyVersions ?? {})) {
      try {
        return verify(legacyFn(params.materials as any) as T[]);
      } catch (legacyErr) {
        if ((legacyErr as { reason_code?: string })?.reason_code !== 'authoring_input_binding_changed') throw legacyErr;
      }
    }
    return verify(params.materials);
  }
}
