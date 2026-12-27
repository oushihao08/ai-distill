/**
 * 职责：零记忆 Agent 一键流水线编排与批次有界等待客户端（纯 HTTP API 调用，不直连数据库）。
 * 主要公开入口：`runDispatchPipeline()`、`waitDispatchBatch()`，供 `cli/commands.ts` 的 `dispatch pipeline`、`dispatch wait` 与 `dispatch start --wait` 调用。
 * 边界：严格遵守多槽运行组单波全量并发（锁定 `max_parallel_subruns = default_parallel_slots`）与已成稿/已过门禁零重跑原则。
 */
import { randomUUID } from 'node:crypto';
import { basename, resolve } from 'node:path';
import { bundleQuestionLevel } from '../shared/material-bundle';
import { ApiClient, CliError } from './client';
import { readPhaseProcessingInfo, resolvePackageSourceForProject } from './project-onboard';
import {
  UUID_PATTERN,
  abortableSleep,
  assertUuid,
  ensurePlainObject,
  mapWithConcurrency,
  writeExclusiveJson,
} from './shared';

export interface DiscoveredPresetOption {
  value: string;
  default_parallel_slots: number;
}

export interface DiscoveredCustomStep {
  step_key: string;
  mode: 'inline_before_gate' | 'queued_single' | 'queued_subruns';
  lane: 'internal' | 'agent' | 'api';
  allow_explicit_pilot_skip: boolean;
  max_parallel_subruns?: number | null;
  blocks_downstream_ordinal?: number | null;
  anchor?: { ordinal: number; placement: 'before' | 'after'; order: number };
  ui_presets: DiscoveredPresetOption[];
}

export interface PipelineSkippedItem {
  workflow_id: string;
  title: string;
  reason: string;
}

export interface PipelineTask {
  id: string;
  type: 'redact' | 'prepare' | 'author' | 'custom_step' | 'deliver';
  weight: number;
  expected_minutes: number;
  owner?: string;
  input: Record<string, unknown>;
}

export interface PipelineManifest {
  version: 1;
  id: string;
  limits: { agent?: number; waiting?: number; delivery: number };
  tasks: PipelineTask[];
}

const ALE_FALLBACK_STEPS: DiscoveredCustomStep[] = [
  {
    step_key: 'ale_verify_gate',
    mode: 'queued_single',
    lane: 'internal',
    allow_explicit_pilot_skip: false,
    blocks_downstream_ordinal: 8,
    ui_presets: [],
  },
  {
    step_key: 'ale_calibrate_8plus1',
    mode: 'queued_subruns',
    lane: 'agent',
    allow_explicit_pilot_skip: true,
    blocks_downstream_ordinal: 8,
    ui_presets: [
      { value: 'formal_5', default_parallel_slots: 5 },
      { value: 'sample_3', default_parallel_slots: 3 },
    ],
  },
];

const ALE_EXPERT_FALLBACK_STEPS: DiscoveredCustomStep[] = [
  {
    step_key: 'ale_expert_package_gate',
    mode: 'queued_single',
    lane: 'internal',
    allow_explicit_pilot_skip: false,
    blocks_downstream_ordinal: 8,
    ui_presets: [],
  },
  {
    step_key: 'ale_expert_platform_eval',
    mode: 'queued_subruns',
    lane: 'agent',
    allow_explicit_pilot_skip: true,
    ui_presets: [
      { value: 'pilot_platform_2slots', default_parallel_slots: 1 },
      { value: 'formal_platform_3slots', default_parallel_slots: 2 },
      { value: 'stage1_review_only', default_parallel_slots: 1 },
      { value: 'formal_platform_redteam_5slots', default_parallel_slots: 5 },
    ],
  },
];

const CHUNIU_FALLBACK_STEPS: DiscoveredCustomStep[] = [
  {
    step_key: 'chuniu_harbor_verify_gate',
    mode: 'queued_single',
    lane: 'internal',
    allow_explicit_pilot_skip: false,
    blocks_downstream_ordinal: 8,
    ui_presets: [],
  },
  {
    step_key: 'chuniu_l4_rollout_3models',
    mode: 'queued_subruns',
    lane: 'agent',
    allow_explicit_pilot_skip: true,
    blocks_downstream_ordinal: 8,
    ui_presets: [
      { value: 'formal_3models', default_parallel_slots: 3 },
      { value: 'sample_2models', default_parallel_slots: 2 },
      { value: 'pilot_1model', default_parallel_slots: 1 },
    ],
  },
];

function clampTitle(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new CliError('题目标题不能为空');
  return trimmed.length <= 180 ? trimmed : trimmed.slice(0, 180).trim();
}

function inferPackageLevel(name: string): string | undefined {
  const match = /(?:^|[-_\s])L([2-5])(?=$|[-_\s])/i.exec(name);
  return match ? `L${match[1]}` : undefined;
}

function normalizePostAuthorSteps(rawSteps: unknown[]): DiscoveredCustomStep[] {
  const parsed: Array<{ step: DiscoveredCustomStep; order: number }> = [];
  rawSteps.forEach((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return;
    const obj = entry as Record<string, any>;
    const mode = obj.mode;
    if (mode !== 'queued_single' && mode !== 'queued_subruns') return;
    const anchor = obj.anchor;
    const includeStep =
      !anchor ||
      (anchor.ordinal === 4 && anchor.placement === 'after') ||
      (anchor.ordinal === 8 && anchor.placement === 'before') ||
      obj.blocks_downstream_ordinal === 8;
    if (!includeStep) return;
    const anchorRank =
      anchor?.ordinal === 8 && anchor?.placement === 'before'
        ? 1000
        : anchor?.ordinal === 4 && anchor?.placement === 'after'
          ? 0
          : 500;
    const presets: DiscoveredPresetOption[] = Array.isArray(obj.ui_presets)
      ? obj.ui_presets
          .filter((p: any) => p && typeof p.value === 'string' && typeof p.default_parallel_slots === 'number')
          .map((p: any) => ({ value: p.value, default_parallel_slots: p.default_parallel_slots }))
      : [];
    parsed.push({
      order: anchorRank + (typeof anchor?.order === 'number' ? anchor.order : index + 1),
      step: {
        step_key: String(obj.step_key ?? ''),
        mode,
        lane: obj.lane === 'internal' || obj.lane === 'api' ? obj.lane : 'agent',
        allow_explicit_pilot_skip: Boolean(obj.allow_explicit_pilot_skip),
        ...(typeof obj.max_parallel_subruns === 'number' ? { max_parallel_subruns: obj.max_parallel_subruns } : {}),
        ...(typeof obj.blocks_downstream_ordinal === 'number'
          ? { blocks_downstream_ordinal: obj.blocks_downstream_ordinal }
          : {}),
        ...(anchor ? { anchor } : {}),
        ui_presets: presets,
      },
    });
  });
  return parsed
    .filter((item) => Boolean(item.step.step_key))
    .sort((a, b) => a.order - b.order)
    .map((item) => item.step);
}

function inferFallbackStepsFromProject(projPayload: any): DiscoveredCustomStep[] {
  const proj = projPayload?.project ?? projPayload ?? {};
  const parentName = typeof proj.parent_name === 'string' ? proj.parent_name.trim() : '';
  const name = typeof proj.name === 'string' ? proj.name.trim() : '';
  const candidates = [parentName, name].filter(Boolean);
  if (candidates.some((c) => c === 'ALE专家出题' || c.startsWith('ALE专家出题'))) {
    return ALE_EXPERT_FALLBACK_STEPS;
  }
  if (
    candidates.some(
      (c) =>
        c === 'ALE' ||
        c.startsWith('ALE ') ||
        c.startsWith('ALE-') ||
        c.startsWith('ALE_') ||
        c === '阿里ALE' ||
        c.startsWith('阿里ALE ') ||
        c.startsWith('阿里ALE-') ||
        c.startsWith('阿里ALE_'),
    )
  ) {
    return ALE_FALLBACK_STEPS;
  }
  if (candidates.some((c) => c === '初牛' || c.startsWith('初牛'))) {
    return CHUNIU_FALLBACK_STEPS;
  }
  return [];
}

/** 优先查询服务端定制步骤元数据；旧进程返回 404 或无 steps 字段时按项目名称安全回退推断。 */
export async function discoverProjectCustomSteps(
  api: ApiClient,
  projectId: string,
  signal?: AbortSignal,
): Promise<DiscoveredCustomStep[]> {
  try {
    const res = await api.json(`/api/projects/${projectId}/custom-steps`, 'GET', undefined, signal);
    if (res && typeof res === 'object' && !Array.isArray(res) && Array.isArray((res as any).steps)) {
      return normalizePostAuthorSteps((res as any).steps);
    }
  } catch (error) {
    if (!(error instanceof CliError && error.detail.http_status === 404)) {
      throw error;
    }
  }
  const projectDetail = await api.json(`/api/projects/${projectId}`, 'GET', undefined, signal);
  return inferFallbackStepsFromProject(projectDetail);
}

function resolveFullWavePreset(
  step: DiscoveredCustomStep,
  explicitPreset?: string,
  preservedPreset?: string,
): { preset?: string; maxParallelSubruns: number } {
  const presets = step.ui_presets ?? [];
  if (explicitPreset !== undefined) {
    const normalizedExplicit =
      step.step_key === 'ale_calibrate_8plus1'
        ? explicitPreset === 'formal_5plus1'
          ? 'formal_5'
          : explicitPreset === 'sample_3plus1'
            ? 'sample_3'
            : explicitPreset
        : explicitPreset;
    if (presets.length > 0) {
      const hit = presets.find((p) => p.value === normalizedExplicit);
      if (!hit) {
        throw new CliError(
          `定制步骤 ${step.step_key} 不支持预设 ${explicitPreset}（可选：${presets.map((p) => p.value).join(', ')}）`,
        );
      }
      return { preset: hit.value, maxParallelSubruns: hit.default_parallel_slots };
    }
    return { preset: normalizedExplicit, maxParallelSubruns: step.max_parallel_subruns ?? 1 };
  }
  if (preservedPreset !== undefined && preservedPreset.trim()) {
    const trimmed = preservedPreset.trim();
    const normalizedPreserved =
      step.step_key === 'ale_calibrate_8plus1'
        ? trimmed === 'formal_5plus1'
          ? 'formal_5'
          : trimmed === 'sample_3plus1'
            ? 'sample_3'
            : trimmed
        : trimmed;
    const matched = presets.find((p) => p.value === normalizedPreserved);
    if (matched) {
      return { preset: matched.value, maxParallelSubruns: matched.default_parallel_slots };
    }
    return {
      preset: normalizedPreserved,
      maxParallelSubruns: presets[0]?.default_parallel_slots ?? step.max_parallel_subruns ?? 1,
    };
  }
  if (presets.length > 0) {
    return { preset: presets[0]!.value, maxParallelSubruns: presets[0]!.default_parallel_slots };
  }
  return { maxParallelSubruns: step.max_parallel_subruns ?? 1 };
}

function stepSuffix(step: DiscoveredCustomStep, index: number, totalSameMode: number): string {
  const base = step.mode === 'queued_single' ? 'gate' : 'cal';
  return totalSameMode > 1 ? `${base}${index + 1}` : base;
}

interface QuestionSummaryRow {
  id: string;
  title: string;
  authoring_status: string;
  publication_status: string;
  package_id?: string | null;
}

async function fetchAllProjectQuestionRows(
  api: ApiClient,
  projectId: string,
  signal?: AbortSignal,
): Promise<QuestionSummaryRow[]> {
  const rows: QuestionSummaryRow[] = [];
  for (let page = 1; ; page++) {
    const res = ensurePlainObject(
      await api.json(`/api/projects/${projectId}/questions?page=${page}&limit=200`, 'GET', undefined, signal),
      '题目分页',
    );
    const list = Array.isArray(res.workflows) ? res.workflows : Array.isArray(res.items) ? res.items : null;
    if (!list) {
      throw new CliError('题目分页响应缺少 workflows 列表', { kind: 'invalid_response' });
    }
    for (const raw of list) {
      const wfId = assertUuid(raw?.id, 'workflow').toLowerCase();
      rows.push({
        id: wfId,
        title: typeof raw?.title === 'string' && raw.title.trim() ? raw.title.trim() : wfId,
        authoring_status: typeof raw?.authoring_status === 'string' ? raw.authoring_status : 'not_started',
        publication_status: typeof raw?.publication_status === 'string' ? raw.publication_status : 'not_started',
        ...(typeof raw?.package_id === 'string' ? { package_id: raw.package_id.toLowerCase() } : {}),
      });
    }
    if (!res.has_more) break;
  }
  return rows;
}

async function listLoadedByPackage(api: ApiClient, projectId: string, signal?: AbortSignal): Promise<Map<string, any>> {
  const map = new Map<string, any>();
  for (let page = 1; ; page++) {
    const res = await api.json(
      `/api/projects/${projectId}/loaded-materials?page=${page}&page_size=200`,
      'GET',
      undefined,
      signal,
    );
    const items = Array.isArray(res) ? res : Array.isArray(res?.items) ? res.items : [];
    for (const item of items) {
      if (item?.package_id && !item.removed_at) {
        map.set(String(item.package_id).toLowerCase(), item);
      }
    }
    if (!res?.has_more) break;
  }
  return map;
}

/** 轮询 `GET /api/dispatch-batches/:id?summary=1`，收束后单次拉取完整详情并映射退出码信封。 */
export async function waitDispatchBatch(
  api: ApiClient,
  batchId: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ outcome: 'complete' | 'partial' | 'waiting'; data: Record<string, any>; note?: string }> {
  const normalizedId = assertUuid(batchId, 'batch').toLowerCase();
  const deadline = performance.now() + timeoutMs;
  let latestSummary: Record<string, any> = {};

  do {
    if (signal?.aborted) {
      throw new CliError('等待已中断，后台批次任务继续执行', { kind: 'interrupted' });
    }
    latestSummary = ensurePlainObject(
      await api.json(`/api/dispatch-batches/${normalizedId}?summary=1`, 'GET', undefined, signal),
      '批次状态摘要',
    );
    const state = String(latestSummary.state ?? '');
    if (!['active', 'stopping'].includes(state)) {
      const full = ensurePlainObject(
        await api.json(`/api/dispatch-batches/${normalizedId}`, 'GET', undefined, signal),
        '批次完整详情',
      );
      return {
        outcome: full.state === 'succeeded' ? 'complete' : 'partial',
        data: full,
      };
    }
    if (performance.now() >= deadline) break;
    await abortableSleep(Math.min(2000, Math.max(0, deadline - performance.now())), signal);
  } while (performance.now() < deadline);

  if (signal?.aborted) {
    throw new CliError('等待已中断，后台批次任务继续执行', { kind: 'interrupted' });
  }
  return {
    outcome: 'waiting',
    data: latestSummary,
    note: '仅结束等待，后台批次任务继续由 Worker 执行，不取消、不重派',
  };
}

function parseBoundedInt(raw: string, label: string, max: number): number {
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < 1 || num > max) {
    throw new CliError(`${label}须为 1 至 ${max} 的整数`);
  }
  return num;
}

function parseCsvUuids(raw: string, label: string): string[] {
  const parts = raw
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
  if (!parts.length) throw new CliError(`缺少有效 --${label}`);
  return [...new Set(parts.map((v) => assertUuid(v, label).toLowerCase()))];
}

export async function runDispatchPipeline(
  api: ApiClient,
  flags: ReadonlyMap<string, string | true>,
  parseTimeoutMs: (raw?: string) => number,
  signal?: AbortSignal,
  executionTimeoutMs?: number,
): Promise<{ outcome: 'complete' | 'partial' | 'waiting'; data: Record<string, any>; note?: string }> {
  const strFlag = (key: string): string | undefined => {
    if (!flags.has(key)) return undefined;
    const val = flags.get(key);
    if (typeof val !== 'string' || !val.trim()) throw new CliError(`缺少 --${key}`);
    return val.trim();
  };

  const projectId = assertUuid(strFlag('project'), 'project').toLowerCase();
  const modeSelectors = (['all', 'ids', 'packages', 'count', 'bundles', 'source-dirs'] as const).filter((k) =>
    flags.has(k),
  );
  if (modeSelectors.length !== 1) {
    throw new CliError('必须且只能指定一种范围：--all、--ids、--packages、--count、--bundles 或 --source-dirs');
  }
  const selector = modeSelectors[0]!;
  const isExistingMode = selector === 'all' || selector === 'ids';

  const skipRepairEvaluation = flags.has('skip-repair-evaluation');
  const feedbackRaw = strFlag('feedback-max-question-mean');
  const feedbackMax = feedbackRaw === undefined ? undefined : Number(feedbackRaw);
  if (feedbackMax !== undefined && (!Number.isFinite(feedbackMax) || feedbackMax < 0 || feedbackMax > 100)) {
    throw new CliError('--feedback-max-question-mean 须为 0..100 的有限分数');
  }
  const resetFailed = flags.has('reset-failed');
  const regradeOnly = flags.has('regrade-only');
  const pilotSkipOptional = flags.has('pilot-skip-optional');
  const noDeliver = flags.has('no-deliver');
  const dryRun = flags.has('dry-run');
  const wait = flags.has('wait');

  if (flags.has('timeout') && !wait) {
    throw new CliError('--timeout 须与 --wait 同用');
  }
  if (dryRun && wait) {
    throw new CliError('--dry-run 仅预览清单，不可与 --wait 同用');
  }
  const timeoutMs = wait ? parseTimeoutMs(strFlag('timeout')) : 0;

  const fromMode = strFlag('from') ?? 'post-author';
  if (!['post-author', 'auto'].includes(fromMode)) {
    throw new CliError('--from 仅支持 post-author 或 auto');
  }
  if (!isExistingMode && (flags.has('from') || resetFailed || regradeOnly)) {
    throw new CliError('--from / --reset-failed / --regrade-only 仅用于现有题目模式（--all 或 --ids）');
  }
  if (isExistingMode && ['q', 'require-prepared', 'allow-short', 'level', 'direction'].some((k) => flags.has(k))) {
    throw new CliError('--q / --require-prepared / --allow-short / --level / --direction 仅用于新建题流水线模式');
  }
  if (flags.has('q') && selector !== 'count') {
    throw new CliError('--q 仅用于 --count 自动候选筛选模式');
  }
  if ((flags.has('require-prepared') || flags.has('allow-short')) && selector !== 'packages' && selector !== 'count') {
    throw new CliError('--require-prepared / --allow-short 仅用于 --packages 或 --count 材料包模式');
  }
  if (regradeOnly && (flags.has('from') && fromMode !== 'post-author')) {
    throw new CliError('--regrade-only 仅针对已成稿题目的既有子运行重评，不能与 --from auto 并用');
  }
  if (regradeOnly && (resetFailed || pilotSkipOptional)) {
    throw new CliError('--regrade-only 不能与 --reset-failed 或 --pilot-skip-optional 同时使用');
  }

  const skillPath = strFlag('skill-path');
  const provider = strFlag('provider');
  const model = strFlag('model');
  const reasoningEffort = strFlag('reasoning-effort');
  if ((model !== undefined) !== (reasoningEffort !== undefined)) {
    throw new CliError('--model 与 --reasoning-effort 须成对指定');
  }
  if (provider !== undefined && !['codex', 'agy'].includes(provider)) {
    throw new CliError('--provider 仅支持 codex 或 agy');
  }
  if (skipRepairEvaluation && isExistingMode && fromMode !== 'auto') {
    throw new CliError('--skip-repair-evaluation 仅用于包含出题的流水线，已有题目请指定 --from auto');
  }
  if (isExistingMode && fromMode === 'post-author' && (skillPath || provider || model || reasoningEffort)) {
    throw new CliError('现有题目默认从出题后开始（--from post-author），如需补跑未出题项请显式加 --from auto');
  }

  const level = strFlag('level');
  if (level !== undefined && !['L2', 'L3', 'L4', 'L5'].includes(level)) {
    throw new CliError('--level 须为 L2 至 L5');
  }
  const direction = strFlag('direction');
  // 共同得分反馈依赖两份异构答卷。重评优先使用历史预设。
  const explicitPreset = strFlag('preset') ??
    (feedbackMax !== undefined && !regradeOnly ? 'formal_platform_3slots' : undefined);
  const agentLimit = flags.has('agent-limit') ? parseBoundedInt(strFlag('agent-limit')!, 'agent-limit', 32) : undefined;
  const deliveryLimit = flags.has('delivery-limit')
    ? parseBoundedInt(strFlag('delivery-limit')!, 'delivery-limit', 32)
    : 4;
  const outPath = strFlag('out');

  const discoveredSteps = await discoverProjectCustomSteps(api, projectId, signal);
  if (feedbackMax !== undefined && !discoveredSteps.some(s => s.step_key === 'ale_expert_platform_eval')) {
    throw new CliError('--feedback-max-question-mean 仅用于 ALE专家出题 的平台评测');
  }
  const subrunSteps = discoveredSteps.filter((s) => s.mode === 'queued_subruns');
  if (explicitPreset !== undefined && subrunSteps.length === 0) {
    throw new CliError('--preset 仅适用于注册了多槽定制步骤的项目');
  }
  // 预先校验显式 preset 并锁定单波全并发槽位
  for (const sr of subrunSteps) {
    resolveFullWavePreset(sr, explicitPreset);
  }

  const skipped: PipelineSkippedItem[] = [];
  const tasks: PipelineTask[] = [];
  const timeoutFields: Record<string, unknown> =
    executionTimeoutMs === 0
      ? { no_timeout: true, timeout_ms: 0 }
      : executionTimeoutMs !== undefined
        ? { timeout_ms: executionTimeoutMs }
        : {};

  const buildAuthorSettings = () => ({
    ...(skipRepairEvaluation ? { skip_repair_evaluation: true } : {}),
    ...(skillPath ? { skill_path: skillPath } : {}),
    ...(provider ? { provider } : {}),
    ...(model ? { model, reasoning_effort: reasoningEffort } : {}),
    ...timeoutFields,
  });

  const includeOptionalNonBlockingEval =
    explicitPreset !== undefined || regradeOnly || feedbackMax !== undefined;
  const shouldSkipOptionalSubruns = (stepDef: DiscoveredCustomStep): boolean =>
    (pilotSkipOptional && stepDef.allow_explicit_pilot_skip) ||
    (stepDef.step_key === 'ale_expert_platform_eval' &&
      stepDef.blocks_downstream_ordinal !== 8 &&
      !includeOptionalNonBlockingEval);

  const appendFullCustomAndDeliverChain = (
    prefix: string,
    authorTaskId: string,
    steps: DiscoveredCustomStep[],
  ): PipelineTask[] => {
    const chain: PipelineTask[] = [];
    let upstreamStepId: string | undefined;
    const singleCount = steps.filter((s) => s.mode === 'queued_single').length;
    const subrunCount = steps.filter((s) => s.mode === 'queued_subruns').length;
    let singleIdx = 0;
    let subrunIdx = 0;

    for (const stepDef of steps) {
      if (stepDef.mode === 'queued_single') {
        const taskId = `${prefix}-${stepSuffix(stepDef, singleIdx++, singleCount)}`;
        chain.push({
          id: taskId,
          type: 'custom_step',
          weight: 1,
          expected_minutes: 2,
          input: {
            project_id: projectId,
            ...(upstreamStepId ? { step_from: upstreamStepId } : { author_from: authorTaskId }),
            step_key: stepDef.step_key,
          },
        });
        upstreamStepId = taskId;
      } else if (stepDef.mode === 'queued_subruns') {
        const idx = subrunIdx++;
        if (shouldSkipOptionalSubruns(stepDef)) continue;
        const { preset, maxParallelSubruns } = resolveFullWavePreset(stepDef, explicitPreset);
        const taskId = `${prefix}-${stepSuffix(stepDef, idx, subrunCount)}`;
        chain.push({
          id: taskId,
          type: 'custom_step',
          weight: 1,
          expected_minutes: 25,
          input: {
            project_id: projectId,
            ...(upstreamStepId ? { step_from: upstreamStepId } : { author_from: authorTaskId }),
            step_key: stepDef.step_key,
            ...(preset ? { preset } : {}),
            max_parallel_subruns: maxParallelSubruns,
            ...timeoutFields,
          },
        });
        upstreamStepId = taskId;
      }
    }

    if (!noDeliver) {
      chain.push({
        id: `${prefix}-archive`,
        type: 'deliver',
        weight: 1,
        expected_minutes: 1,
        input: {
          project_id: projectId,
          ...(upstreamStepId ? { step_from: upstreamStepId } : { author_from: authorTaskId }),
          mode: 'archive',
          ...(pilotSkipOptional ? { pilot_skip_optional: true } : {}),
        },
      });
    }
    return chain;
  };

  if (isExistingMode) {
    const allQuestions = await fetchAllProjectQuestionRows(api, projectId, signal);
    const byId = new Map(allQuestions.map((row) => [row.id, row]));
    let targetRows: QuestionSummaryRow[];
    if (selector === 'ids') {
      const requestedIds = parseCsvUuids(strFlag('ids')!, 'ids');
      targetRows = requestedIds.map((reqId) => {
        const hit = byId.get(reqId);
        if (!hit) {
          throw new CliError(`题目不属于指定项目或已不存在：${reqId}`);
        }
        return hit;
      });
    } else {
      targetRows = allQuestions;
    }

    const padWidth = Math.max(2, String(Math.max(1, targetRows.length)).length);
    const authoredCandidates: Array<{ row: QuestionSummaryRow; prefix: string }> = [];
    const autoAuthorCandidates: Array<{ row: QuestionSummaryRow; prefix: string }> = [];

    const waitingAuthorRows =
      fromMode === 'auto'
        ? targetRows.filter((row) => row.publication_status !== 'succeeded' && row.authoring_status === 'waiting')
        : [];
    const activeAuthorWfIds = new Set<string>();
    if (waitingAuthorRows.length > 0) {
      await mapWithConcurrency(
        waitingAuthorRows,
        8,
        async (row) => {
          const detail = ensurePlainObject(
            await api.json(`/api/workflows/${row.id}`, 'GET', undefined, signal),
            '工作流详情',
          );
          const attempts = Array.isArray(detail.attempts) ? detail.attempts : [];
          const hasActiveAuthorAttempt = attempts.some(
            (a: any) =>
              (a?.ordinal === 4 || a?.step_key === 'author_question') &&
              ['waiting', 'queued', 'running', 'claimed'].includes(String(a?.status ?? '')),
          );
          if (hasActiveAuthorAttempt) {
            activeAuthorWfIds.add(row.id);
          }
        },
        signal,
      );
    }

    targetRows.forEach((row, index) => {
      const prefix = `q${String(index + 1).padStart(padWidth, '0')}`;
      if (row.publication_status === 'succeeded') {
        skipped.push({
          workflow_id: row.id,
          title: row.title,
          reason:
            regradeOnly && selector === 'ids'
              ? 'already_archived_run_workflow_archive_withdraw_first'
              : 'already_archived',
        });
        return;
      }
      if (
        row.authoring_status === 'running' ||
        (row.authoring_status === 'waiting' && (fromMode !== 'auto' || activeAuthorWfIds.has(row.id)))
      ) {
        skipped.push({ workflow_id: row.id, title: row.title, reason: 'author_in_progress' });
        return;
      }
      if (row.authoring_status !== 'succeeded') {
        if (
          fromMode === 'auto' &&
          ['waiting', 'not_started', 'failed', 'cancelled', 'skipped'].includes(row.authoring_status)
        ) {
          autoAuthorCandidates.push({ row, prefix });
        } else {
          skipped.push({ workflow_id: row.id, title: row.title, reason: 'author_not_completed' });
        }
        return;
      }
      authoredCandidates.push({ row, prefix });
    });

    for (const { row, prefix } of autoAuthorCandidates) {
      const authorTaskId = `${prefix}-author`;
      tasks.push({
        id: authorTaskId,
        type: 'author',
        weight: 1,
        expected_minutes: 17,
        input: {
          project_id: projectId,
          workflow_id: row.id,
          ...buildAuthorSettings(),
        },
      });
      tasks.push(...appendFullCustomAndDeliverChain(prefix, authorTaskId, discoveredSteps));
    }

    const customViews = await mapWithConcurrency(
      authoredCandidates,
      8,
      async ({ row }) => {
        const res = ensurePlainObject(
          await api.json(`/api/workflows/${row.id}/custom-steps`, 'GET', undefined, signal),
          '工作流定制步骤',
        );
        return Array.isArray(res.steps) ? (res.steps as Record<string, any>[]) : [];
      },
      signal,
    );

    authoredCandidates.forEach(({ row, prefix }, idx) => {
      const wfSteps = customViews[idx] ?? [];
      const effectiveSteps = discoveredSteps.length ? discoveredSteps : normalizePostAuthorSteps(wfSteps);
      if (explicitPreset !== undefined && effectiveSteps.filter((s) => s.mode === 'queued_subruns').length === 0) {
        throw new CliError('--preset 仅适用于注册了多槽定制步骤的项目');
      }

      if (regradeOnly) {
        const singleGates = effectiveSteps.filter((s) => s.mode === 'queued_single');
        const unpassedGate = singleGates.find((gate) => {
          const gateView = wfSteps.find((s) => s.step_key === gate.step_key);
          return gateView?.status !== 'succeeded';
        });
        if (unpassedGate) {
          skipped.push({ workflow_id: row.id, title: row.title, reason: 'verify_gate_not_passed' });
          return;
        }
        const targetSubrunDefs = effectiveSteps.filter((s) => s.mode === 'queued_subruns');
        if (!targetSubrunDefs.length) {
          skipped.push({ workflow_id: row.id, title: row.title, reason: 'no_subruns_to_regrade' });
          return;
        }
        const wfTasks: PipelineTask[] = [];
        let lastTaskId: string | undefined;
        let blockReason: string | null = null;
        targetSubrunDefs.forEach((stepDef, sIdx) => {
          if (blockReason) return;
          const subStepView = wfSteps.find((s) => s.step_key === stepDef.step_key);
          const activeSubRuns = typeof subStepView?.active_sub_runs === 'number' ? subStepView.active_sub_runs : 0;
          const totalSubRuns =
            typeof subStepView?.total_sub_runs === 'number'
              ? subStepView.total_sub_runs
              : Array.isArray(subStepView?.sub_runs)
                ? subStepView.sub_runs.length
                : 0;
          if (activeSubRuns > 0 || subStepView?.status === 'waiting' || subStepView?.status === 'running') {
            blockReason = 'subruns_in_progress';
            return;
          }
          if (totalSubRuns === 0) {
            blockReason = 'no_subruns_to_regrade';
            return;
          }
          const subRunPreset = Array.isArray(subStepView?.sub_runs)
            ? subStepView.sub_runs.find((r: any) => typeof r?.config?.preset === 'string' && r.config.preset.trim())?.config
                ?.preset
            : undefined;
          const prevPreset =
            typeof subStepView?.summary?.preset === 'string'
              ? subStepView.summary.preset
              : typeof subStepView?.summary?.policy?.preset === 'string' && subStepView.summary.policy.preset !== 'custom'
                ? subStepView.summary.policy.preset
                : typeof subRunPreset === 'string'
                  ? subRunPreset
                  : undefined;
          const { preset, maxParallelSubruns } = resolveFullWavePreset(stepDef, explicitPreset, prevPreset);
          const taskId = `${prefix}-${stepSuffix(stepDef, sIdx, targetSubrunDefs.length)}`;
          wfTasks.push({
            id: taskId,
            type: 'custom_step',
            weight: 1,
            expected_minutes: 2,
            input: {
              project_id: projectId,
              ...(lastTaskId ? { step_from: lastTaskId } : { workflow_id: row.id }),
              step_key: stepDef.step_key,
              ...(preset ? { preset } : {}),
              max_parallel_subruns: maxParallelSubruns,
              options: { regrade_only: true },
            },
          });
          lastTaskId = taskId;
        });

        if (blockReason) {
          skipped.push({ workflow_id: row.id, title: row.title, reason: blockReason });
          return;
        }
        if (!noDeliver && lastTaskId) {
          wfTasks.push({
            id: `${prefix}-archive`,
            type: 'deliver',
            weight: 1,
            expected_minutes: 1,
            input: {
              project_id: projectId,
              step_from: lastTaskId,
              mode: 'archive',
            },
          });
        }
        tasks.push(...wfTasks);
        return;
      }

      // 常规出题后流水线（跳过已通过步骤，锁死单波并发，失败项按 --reset-failed 精确控制）
      const wfTasks: PipelineTask[] = [];
      let lastTaskId: string | undefined;
      let blockReason: string | null = null;
      const singleCount = effectiveSteps.filter((s) => s.mode === 'queued_single').length;
      const subrunCount = effectiveSteps.filter((s) => s.mode === 'queued_subruns').length;
      let singleIdx = 0;
      let subrunIdx = 0;

      for (const stepDef of effectiveSteps) {
        const live = wfSteps.find((s) => s.step_key === stepDef.step_key);
        const status = typeof live?.status === 'string' ? live.status : 'not_started';

        if (stepDef.mode === 'queued_single') {
          const idx = singleIdx++;
          if (status === 'succeeded') continue;
          if (status === 'failed' || status === 'cancelled' || status === 'skipped') {
            if (!resetFailed) {
              blockReason = 'verify_gate_failed_pass_reset_failed';
              break;
            }
            const taskId = `${prefix}-${stepSuffix(stepDef, idx, singleCount)}`;
            wfTasks.push({
              id: taskId,
              type: 'custom_step',
              weight: 1,
              expected_minutes: 2,
              input: {
                project_id: projectId,
                ...(lastTaskId ? { step_from: lastTaskId } : { workflow_id: row.id }),
                step_key: stepDef.step_key,
                options: { reset_failed: true },
              },
            });
            lastTaskId = taskId;
            continue;
          }
          const taskId = `${prefix}-${stepSuffix(stepDef, idx, singleCount)}`;
          wfTasks.push({
            id: taskId,
            type: 'custom_step',
            weight: 1,
            expected_minutes: 2,
            input: {
              project_id: projectId,
              ...(lastTaskId ? { step_from: lastTaskId } : { workflow_id: row.id }),
              step_key: stepDef.step_key,
            },
          });
          lastTaskId = taskId;
        } else if (stepDef.mode === 'queued_subruns') {
          const idx = subrunIdx++;
          if (shouldSkipOptionalSubruns(stepDef)) continue;

          const qualStatus = live?.summary?.qualification_status;
          if (status === 'succeeded') {
            if (!pilotSkipOptional && qualStatus === 'sampling_qualified') {
              if (!resetFailed) {
                blockReason = 'sampling_only_needs_reset_failed_or_pilot_skip';
                break;
              }
              const { preset, maxParallelSubruns } = resolveFullWavePreset(stepDef, explicitPreset);
              const taskId = `${prefix}-${stepSuffix(stepDef, idx, subrunCount)}`;
              wfTasks.push({
                id: taskId,
                type: 'custom_step',
                weight: 1,
                expected_minutes: 25,
                input: {
                  project_id: projectId,
                  ...(lastTaskId ? { step_from: lastTaskId } : { workflow_id: row.id }),
                  step_key: stepDef.step_key,
                  ...(preset ? { preset } : {}),
                  max_parallel_subruns: maxParallelSubruns,
                  ...timeoutFields,
                  options: { reset_failed: true },
                },
              });
              lastTaskId = taskId;
            }
            continue;
          }

          if (status === 'failed' || status === 'cancelled' || status === 'skipped') {
            if (!resetFailed) {
              blockReason = 'custom_step_failed_pass_reset_failed_or_regrade_only';
              break;
            }
            const { preset, maxParallelSubruns } = resolveFullWavePreset(stepDef, explicitPreset);
            const taskId = `${prefix}-${stepSuffix(stepDef, idx, subrunCount)}`;
            wfTasks.push({
              id: taskId,
              type: 'custom_step',
              weight: 1,
              expected_minutes: 25,
              input: {
                project_id: projectId,
                ...(lastTaskId ? { step_from: lastTaskId } : { workflow_id: row.id }),
                step_key: stepDef.step_key,
                ...(preset ? { preset } : {}),
                max_parallel_subruns: maxParallelSubruns,
                ...timeoutFields,
                options: { reset_failed: true },
              },
            });
            lastTaskId = taskId;
            continue;
          }

          // not_started / waiting / running
          const { preset, maxParallelSubruns } = resolveFullWavePreset(stepDef, explicitPreset);
          const taskId = `${prefix}-${stepSuffix(stepDef, idx, subrunCount)}`;
          wfTasks.push({
            id: taskId,
            type: 'custom_step',
            weight: 1,
            expected_minutes: 25,
            input: {
              project_id: projectId,
              ...(lastTaskId ? { step_from: lastTaskId } : { workflow_id: row.id }),
              step_key: stepDef.step_key,
              ...(preset ? { preset } : {}),
              max_parallel_subruns: maxParallelSubruns,
              ...timeoutFields,
            },
          });
          lastTaskId = taskId;
        }
      }

      if (blockReason) {
        skipped.push({ workflow_id: row.id, title: row.title, reason: blockReason });
        return;
      }

      if (!noDeliver) {
        wfTasks.push({
          id: `${prefix}-archive`,
          type: 'deliver',
          weight: 1,
          expected_minutes: 1,
          input: {
            project_id: projectId,
            ...(lastTaskId ? { step_from: lastTaskId } : { workflow_id: row.id }),
            mode: 'archive',
            ...(pilotSkipOptional ? { pilot_skip_optional: true } : {}),
          },
        });
      } else if (!wfTasks.length) {
        skipped.push({ workflow_id: row.id, title: row.title, reason: 'custom_steps_already_succeeded' });
        return;
      }

      tasks.push(...wfTasks);
    });
  } else if (selector === 'source-dirs') {
    const rawDirs = strFlag('source-dirs')!
      .split(',')
      .map((d) => d.trim())
      .filter(Boolean);
    if (!rawDirs.length) throw new CliError('缺少有效 --source-dirs');
    const seenResolved = new Set<string>();
    const uniqueDirs: Array<{ sourceDir: string; title: string }> = [];
    for (const dir of rawDirs) {
      const abs = resolve(dir);
      if (seenResolved.has(abs)) continue;
      seenResolved.add(abs);
      uniqueDirs.push({ sourceDir: dir, title: clampTitle(basename(abs)) });
    }
    const padWidth = Math.max(2, String(uniqueDirs.length).length);
    uniqueDirs.forEach((entry, index) => {
      const prefix = `q${String(index + 1).padStart(padWidth, '0')}`;
      const authorTaskId = `${prefix}-author`;
      tasks.push({
        id: authorTaskId,
        type: 'author',
        weight: 1,
        expected_minutes: 17,
        input: {
          project_id: projectId,
          source_dir: entry.sourceDir,
          title: entry.title,
          ...(level ? { target_level: level } : {}),
          ...(direction ? { direction } : {}),
          ...buildAuthorSettings(),
        },
      });
      tasks.push(...appendFullCustomAndDeliverChain(prefix, authorTaskId, discoveredSteps));
    });
  } else if (selector === 'bundles') {
    const bundleIds = parseCsvUuids(strFlag('bundles')!, 'bundles');
    const bundles = await mapWithConcurrency(
      bundleIds,
      8,
      async (bundleId) => api.json(`/api/material-library/bundles/${bundleId}`, 'GET', undefined, signal),
      signal,
    );
    const padWidth = Math.max(2, String(bundleIds.length).length);
    bundleIds.forEach((bundleId, index) => {
      const detail = bundles[index];
      if (!detail || detail.deleted_at) {
        skipped.push({
          workflow_id: bundleId,
          title: String(detail?.name ?? bundleId),
          reason: 'bundle_archived',
        });
        return;
      }
      const prefix = `q${String(index + 1).padStart(padWidth, '0')}`;
      const authorTaskId = `${prefix}-author`;
      const bundleTitle = detail.source_revision_id
        ? `业务任务_${bundleId.slice(0, 8)}`
        : clampTitle(String(detail.name ?? '').trim() || `组合包_${bundleId.slice(0, 8)}`);
      const inferredLevel = level ?? bundleQuestionLevel(detail.blueprint?.target_level)
        ?? (detail.source_revision_id ? undefined : inferPackageLevel(bundleTitle));
      tasks.push({
        id: authorTaskId,
        type: 'author',
        weight: 1,
        expected_minutes: 17,
        input: {
          project_id: projectId,
          load_bundle_id: bundleId,
          title: bundleTitle,
          ...(inferredLevel ? { target_level: inferredLevel } : {}),
          ...(direction ? { direction } : {}),
          ...buildAuthorSettings(),
        },
      });
      tasks.push(...appendFullCustomAndDeliverChain(prefix, authorTaskId, discoveredSteps));
    });
  } else {
    // selector === 'packages' | 'count'
    const requirePrepared = flags.has('require-prepared');
    const allowShort = flags.has('allow-short');
    const [phaseInfo, loadedByPkg, existingQuestions] = await Promise.all([
      readPhaseProcessingInfo(api, projectId, signal),
      listLoadedByPackage(api, projectId, signal),
      fetchAllProjectQuestionRows(api, projectId, signal),
    ]);
    const existingByPkg = new Map<string, QuestionSummaryRow>();
    for (const q of existingQuestions) {
      if (q.package_id) existingByPkg.set(q.package_id, q);
    }

    const selectedSelections: Array<{
      package_id: string;
      package_name: string;
      revision_id: string;
      redaction_id: string | null;
    }> = [];

    if (selector === 'packages') {
      const packageIds = parseCsvUuids(strFlag('packages')!, 'packages');
      const resolvedList = await mapWithConcurrency(
        packageIds,
        8,
        async (pkgId) => {
          if (existingByPkg.has(pkgId)) {
            const existing = existingByPkg.get(pkgId)!;
            return {
              kind: 'skip' as const,
              item: { workflow_id: existing.id, title: existing.title, reason: 'package_already_has_question' },
            };
          }
          const res = await resolvePackageSourceForProject(api, projectId, pkgId, {
            processingMode: phaseInfo.mode,
            requirePrepared,
            allowShort,
            signal,
          });
          if (!res.ok) {
            return {
              kind: 'skip' as const,
              item: { workflow_id: pkgId, title: res.package_name ?? pkgId, reason: res.reason },
            };
          }
          return { kind: 'ok' as const, selection: res.selection };
        },
        signal,
      );
      for (const entry of resolvedList) {
        if (entry.kind === 'skip') skipped.push(entry.item);
        else selectedSelections.push(entry.selection);
      }
    } else {
      const targetCount = parseBoundedInt(strFlag('count')!, 'count', 500);
      const sourceMode = phaseInfo.mode === 'original' ? 'original' : 'redacted';
      const pageSize = Math.min(100, Math.max(20, targetCount * 4));
      const query = strFlag('q');
      const seenPkg = new Set<string>();
      for (let page = 1; !signal?.aborted && selectedSelections.length < targetCount; page++) {
        const params = new URLSearchParams({
          page: String(page),
          page_size: String(pageSize),
          source_mode: sourceMode,
          ...(requirePrepared ? { preparation_state: 'ready' } : {}),
          ...(query ? { q: query } : {}),
        });
        const catalog = await api.json(
          `/api/projects/${projectId}/material-candidates?${params.toString()}`,
          'GET',
          undefined,
          signal,
        );
        const items = Array.isArray(catalog) ? catalog : Array.isArray(catalog?.items) ? catalog.items : [];
        for (const candidate of items) {
          if (selectedSelections.length >= targetCount) break;
          const pkgId = String(candidate?.id ?? '').toLowerCase();
          if (!UUID_PATTERN.test(pkgId) || seenPkg.has(pkgId)) continue;
          seenPkg.add(pkgId);
          if (existingByPkg.has(pkgId)) continue;
          if (candidate.used_in_project && !loadedByPkg.has(pkgId)) continue;
          if (
            !allowShort &&
            (candidate.load_eligible === false ||
              (typeof candidate.load_estimated_docx_pages === 'number' && candidate.load_estimated_docx_pages <= 10))
          ) {
            continue;
          }
          const knownPackage =
            typeof candidate.name === 'string' && 'current_revision_id' in candidate
              ? {
                  name: candidate.name,
                  current_revision_id: candidate.current_revision_id ?? null,
                  deleted_at: candidate.deleted_at ?? null,
                }
              : undefined;
          const res = await resolvePackageSourceForProject(api, projectId, pkgId, {
            processingMode: phaseInfo.mode,
            requirePrepared,
            allowShort,
            knownPackage,
            signal,
          });
          if (res.ok) {
            selectedSelections.push(res.selection);
          } else {
            skipped.push({ workflow_id: pkgId, title: res.package_name ?? pkgId, reason: res.reason });
          }
        }
        if (page * pageSize >= Number(catalog?.total_count ?? 0) || !items.length) break;
      }
    }

    const padWidth = Math.max(2, String(Math.max(1, selectedSelections.length)).length);
    selectedSelections.forEach((sel, index) => {
      const prefix = `q${String(index + 1).padStart(padWidth, '0')}`;
      const authorTaskId = `${prefix}-author`;
      const title = clampTitle(sel.package_name);
      const inferredLevel = level ?? inferPackageLevel(sel.package_name);
      const existingLink = loadedByPkg.get(sel.package_id);
      const sourceFields = sel.redaction_id
        ? { redaction_id: sel.redaction_id }
        : { revision_id: sel.revision_id };

      tasks.push({
        id: authorTaskId,
        type: 'author',
        weight: 1,
        expected_minutes: 17,
        input: {
          project_id: projectId,
          ...(existingLink
            ? { link_id: String(existingLink.id).toLowerCase(), link_version: Number(existingLink.lock_version) }
            : { load_package_id: sel.package_id }),
          ...sourceFields,
          title,
          ...(inferredLevel ? { target_level: inferredLevel } : {}),
          ...(direction ? { direction } : {}),
          ...buildAuthorSettings(),
        },
      });
      tasks.push(...appendFullCustomAndDeliverChain(prefix, authorTaskId, discoveredSteps));
    });
  }

  // 包括从作者开始、已有题包、显式恢复和重评。只写入平台评测槽位的诊断选项。
  if (feedbackMax !== undefined) {
    for (const task of tasks) {
      if (task.type === 'custom_step' && task.input.step_key === 'ale_expert_platform_eval') {
        task.input.options = { ...(task.input.options as Record<string, unknown> | undefined), feedback_max_question_mean: feedbackMax };
      }
    }
  }
  const manifest: PipelineManifest = {
    version: 1,
    id: randomUUID(),
    limits: {
      ...(agentLimit !== undefined ? { agent: agentLimit } : {}),
      delivery: deliveryLimit,
    },
    tasks,
  };

  if (outPath) {
    await writeExclusiveJson(resolve(outPath), manifest, '输出清单文件必须尚不存在且目录可写');
  }

  if (tasks.length === 0) {
    return {
      outcome: 'complete',
      data: {
        noop: true,
        project_id: projectId,
        skipped,
        task_count: 0,
        ...(outPath ? { manifest_file: resolve(outPath) } : {}),
      },
    };
  }

  if (dryRun) {
    const preview = await api.json('/api/dispatch-batches/preview', 'POST', manifest, signal);
    return {
      outcome: 'complete',
      data: {
        preview,
        skipped,
        manifest,
        ...(outPath ? { manifest_file: resolve(outPath) } : {}),
      },
    };
  }

  const started = ensurePlainObject(
    await api.json('/api/dispatch-batches', 'POST', manifest, signal),
    '启动流水线批次',
  );
  if (!wait) {
    return {
      outcome: 'complete',
      data: {
        ...started,
        skipped,
        ...(outPath ? { manifest_file: resolve(outPath) } : {}),
      },
    };
  }

  const batchUuid = assertUuid(started.id ?? manifest.id, 'batch');
  const waited = await waitDispatchBatch(api, batchUuid, timeoutMs, signal);
  return {
    ...waited,
    data: {
      ...waited.data,
      skipped,
      ...(outPath ? { manifest_file: resolve(outPath) } : {}),
    },
  };
}
