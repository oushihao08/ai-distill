/**
 * 文件职责：定义项目级材料加载准入策略（MaterialLoadPolicy）的前后端共用类型、主项目默认推导与确定性校验函数。
 * 关键入口：`defaultMaterialLoadPolicy()`、`resolveEffectiveMaterialLoadPolicy()`、`validateMaterialLoadPolicyInput()`。
 * 边界：纯同步状态推导与校验，不访问数据库；持久化层存正交布尔开关 `require_prepared`、`allow_bundle` 与可选 `min_estimated_pages`，有效阶段由实时 `material_processing_mode` 唯一确定，避免切换处理模式时发生自相矛盾死锁。
 */

import { materialProcessingSourceMode, type MaterialProcessingMode, type QuestionMaterialMode } from './material-library';

export type EffectiveRequiredMaterialStage = 'extracted' | 'redacted' | 'prepared';

export type MaterialLoadPolicyBlockReason =
  | 'mode_mismatch'
  | 'version_invalid'
  | 'redaction_required'
  | 'preparation_required'
  | 'below_min_pages'
  | 'bundle_disallowed';

export interface PersistedMaterialLoadPolicy {
  require_prepared?: boolean;
  allow_bundle?: boolean;
  min_estimated_pages?: number | null;
}

export interface EffectiveMaterialLoadPolicy {
  project_key: string | null;
  processing_mode: MaterialProcessingMode;
  material_mode: QuestionMaterialMode;
  require_prepared: boolean;
  effective_required_stage: EffectiveRequiredMaterialStage;
  allow_bundle: boolean;
  min_estimated_pages: number | null;
  source: 'default' | 'custom';
}

export interface MaterialLoadPolicyInput {
  require_prepared?: boolean;
  required_stage?: EffectiveRequiredMaterialStage;
  allow_bundle?: boolean;
  min_estimated_pages?: number | null;
}

const plainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * 按规范化主项目键返回默认准入策略；精确区分「豆包高经济价值」与「豆包高经济价值-医疗」。
 * 【暂时废弃】材料整理（prepare / require_prepared）当前已暂时废弃，所有环境默认关闭（require_prepared: false）；
 * 完成脱敏后直接加载建题与导出 DOCX/PDF，保留字段仅用于历史配置/快照兼容。
 */
export function defaultMaterialLoadPolicy(projectKey: string | null | undefined): Required<PersistedMaterialLoadPolicy> {
  const key = typeof projectKey === 'string' ? projectKey.trim() : '';
  if (key === '豆包高经济价值' || key === '豆包高经济价值-返修') {
    return { require_prepared: false, allow_bundle: false, min_estimated_pages: null };
  }
  if (key === '初牛' || key === 'ALE' || key === '阿里ALE') {
    return { require_prepared: false, allow_bundle: true, min_estimated_pages: null };
  }
  if (key === 'Work法律全场景' || key === 'ALE专家出题') {
    return { require_prepared: false, allow_bundle: false, min_estimated_pages: null };
  }
  return { require_prepared: false, allow_bundle: false, min_estimated_pages: null };
}

/** 结合项目默认策略、持久化覆盖与当前步骤 4 处理模式推导唯一有效的加载准入策略。 */
export function resolveEffectiveMaterialLoadPolicy(input: {
  project_key?: string | null;
  processing_mode: MaterialProcessingMode;
  stored_policy?: unknown;
}): EffectiveMaterialLoadPolicy {
  const defaults = defaultMaterialLoadPolicy(input.project_key);
  const stored = plainObject(input.stored_policy) ? input.stored_policy : undefined;
  const hasCustom = Boolean(
    stored &&
      (typeof stored.require_prepared === 'boolean' ||
        typeof stored.allow_bundle === 'boolean' ||
        stored.min_estimated_pages === null ||
        typeof stored.min_estimated_pages === 'number'),
  );
  const requirePrepared =
    typeof stored?.require_prepared === 'boolean' ? stored.require_prepared : defaults.require_prepared;
  const singlePackageOnly = input.project_key === 'Work法律全场景' || input.project_key === 'ALE专家出题';
  const allowBundle = !singlePackageOnly && (typeof stored?.allow_bundle === 'boolean' ? stored.allow_bundle : defaults.allow_bundle);
  const minPages =
    stored && 'min_estimated_pages' in stored
      ? typeof stored.min_estimated_pages === 'number' &&
        Number.isSafeInteger(stored.min_estimated_pages) &&
        stored.min_estimated_pages >= 1
        ? stored.min_estimated_pages
        : null
      : defaults.min_estimated_pages;
  const materialMode = materialProcessingSourceMode(input.processing_mode);
  const effectiveStage: EffectiveRequiredMaterialStage = requirePrepared
    ? 'prepared'
    : materialMode === 'original'
      ? 'extracted'
      : 'redacted';
  return {
    project_key: input.project_key ?? null,
    processing_mode: input.processing_mode,
    material_mode: materialMode,
    require_prepared: requirePrepared,
    effective_required_stage: effectiveStage,
    allow_bundle: allowBundle,
    min_estimated_pages: minPages,
    source: hasCustom ? 'custom' : 'default',
  };
}

/** 校验并归一化客户端提交的准入策略覆盖；同时支持 `require_prepared` 与语义化 `required_stage` 入参。 */
export function validateMaterialLoadPolicyInput(
  raw: unknown,
  currentProcessingMode: MaterialProcessingMode,
): PersistedMaterialLoadPolicy {
  if (!plainObject(raw)) throw new Error('材料加载准入策略须为 JSON 对象');
  const allowed = ['require_prepared', 'required_stage', 'allow_bundle', 'min_estimated_pages'];
  if (Object.keys(raw).some((key) => !allowed.includes(key))) {
    throw new Error('材料加载准入策略包含未知字段');
  }
  const currentMaterialMode = materialProcessingSourceMode(currentProcessingMode);
  let requirePrepared: boolean | undefined;
  if ('required_stage' in raw && raw.required_stage !== undefined) {
    const stage = raw.required_stage;
    if (stage !== 'extracted' && stage !== 'redacted' && stage !== 'prepared') {
      throw new Error('required_stage 仅支持 extracted、redacted 或 prepared');
    }
    if (stage === 'extracted' && currentMaterialMode !== 'original') {
      throw new Error('当前期次处于脱敏模式，不能将准入阶段设为仅提取（extracted）；请先将步骤4切换为原文模式');
    }
    if (stage === 'redacted' && currentMaterialMode === 'original') {
      throw new Error('当前期次处于原文模式，不能将准入阶段设为要求脱敏（redacted）；请先将步骤4切换为Agent化名');
    }
    requirePrepared = stage === 'prepared';
  }
  if ('require_prepared' in raw && raw.require_prepared !== undefined) {
    if (typeof raw.require_prepared !== 'boolean') throw new Error('require_prepared 须为布尔值');
    if (requirePrepared !== undefined && requirePrepared !== raw.require_prepared) {
      throw new Error('require_prepared 与 required_stage 语义冲突');
    }
    requirePrepared = raw.require_prepared;
  }
  let allowBundle: boolean | undefined;
  if ('allow_bundle' in raw && raw.allow_bundle !== undefined) {
    if (typeof raw.allow_bundle !== 'boolean') throw new Error('allow_bundle 须为布尔值');
    allowBundle = raw.allow_bundle;
  }
  let minEstimatedPages: number | null | undefined;
  if ('min_estimated_pages' in raw && raw.min_estimated_pages !== undefined) {
    if (raw.min_estimated_pages === null) {
      minEstimatedPages = null;
    } else if (
      typeof raw.min_estimated_pages === 'number' &&
      Number.isSafeInteger(raw.min_estimated_pages) &&
      raw.min_estimated_pages >= 1 &&
      raw.min_estimated_pages <= 5000
    ) {
      minEstimatedPages = raw.min_estimated_pages;
    } else {
      throw new Error('min_estimated_pages 须为 1 至 5000 的正整数或 null');
    }
  }
  if (requirePrepared === undefined && allowBundle === undefined && minEstimatedPages === undefined) {
    throw new Error('请至少指定一项加载准入规则');
  }
  return {
    ...(requirePrepared !== undefined ? { require_prepared: requirePrepared } : {}),
    ...(allowBundle !== undefined ? { allow_bundle: allowBundle } : {}),
    ...(minEstimatedPages !== undefined ? { min_estimated_pages: minEstimatedPages } : {}),
  };
}

export function formatMaterialLoadStageLabel(stage: EffectiveRequiredMaterialStage): string {
  if (stage === 'prepared') return '提取 + 脱敏/原文 + 材料整理全完成';
  if (stage === 'redacted') return '提取 + 可用脱敏完成（免整理）';
  return '仅需文本提取完成（原文模式）';
}
