/**
 * 职责：ALE 专家出题可选本地预演。默认关闭阶段一红黄牌深审与参考 100 分门禁，直接运行盲测（pilot_platform_2slots 单模 gpt-6.1-sol / medium；formal_platform_3slots 双模并发 agy:gemini-4-neon 与 agy:gemini-4-hydrogen），不阻断归档。
 *       仅在显式传入 enable_stage1_review: true、或显式选用 stage1_review_only / formal_platform_redteam_5slots 时才运行阶段一红黄牌深审。
 *       保留在途盲测产物自动落盘 `blind-cache/<public_input_digest>/`，支持 `--regrade-only` 与数学必超均分早停。
 * 主要公开入口：`resolveAleExpertEvalPolicy()`、`planAleExpertEvalSubRuns()`、`executeAleExpertEvalSubRun()`、`buildAleExpertEvalRepairEvaluation()`。
 */
import { existsSync } from 'node:fs';
import { buildAleExpertAuthorFeedback } from './author-feedback';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  IsolatedRunContext,
  PlannedSubRunSpec,
  RecordedSubRun,
  RepairEvaluationJson,
  SubRunDecision,
  SubRunPlanContext,
} from '../../../server/custom-steps/contract';
import {
  createCagedStagedDirResolver,
  createInFlightGroupAbortCoordinator,
} from '../../../server/project-cage/staged-lifecycle';
import {
  computeSettlementBand,
  renderPublicSolverInstructionMd,
  resolveAleExpertTaskIdFromDraft,
} from '../scripts/contracts';
import {
  collectConsensusZeroFromStagedRuns,
  executeStage1DeepReviewAndRefCheck,
  executeStage2BlindModelAndGrade,
  type AgentRunnerFn,
  type Stage1RedTeamAngle,
} from '../scripts/platform-runner';
import { officeToolFromFrozenFiles, parseOfficeTool } from '../scripts/office-tool';
import { assembleAndVerifyAleExpertTaskPackage } from '../scripts/verify-package';

export interface AleExpertSubRunSlotSpec {
  sub_run_key: string;
  role: 'stage1_review' | 'stage2_blind_eval' | 'stage2_5_consensus_zero_review';
  stage1_angle?: Stage1RedTeamAngle;
  provider: 'codex' | 'agy';
  model: string;
  reasoning_effort: string;
  grader_model?: string;
}

export interface AleExpertEvalPolicy {
  preset: 'formal_platform_redteam_5slots' | 'formal_platform_3slots' | 'pilot_platform_2slots' | 'stage1_review_only' | 'custom';
  slots: AleExpertSubRunSlotSpec[];
  reviewer_model: string;
  grader_model: string;
  max_mean_score: number;
  /** 研究时单题均分的含等号观察目标；不参与平台过关判定。 */
  feedback_max_question_mean?: number;
  max_delta: number;
  require_nonzero_blind: boolean;
  allow_manual_review_anomalies: boolean;
  allow_stage1_yellow_waiver: boolean;
  enable_stage1_review: boolean;
  audit_consensus_zero: boolean;
  buyer_checklist?: string[];
  timeout_minutes: number;
  regrade_only: boolean;
  force_fresh_blind: boolean;
}

function finiteOrNull(val: unknown): number | null {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function parseProviderAndModel(raw: string): { provider: 'codex' | 'agy'; model: string } {
  const trimmed = raw.trim();
  if (trimmed.startsWith('agy:')) {
    return { provider: 'agy', model: trimmed.slice(4).trim() };
  }
  if (/^(?:gemini-|claude-|gpt-oss-120b)/i.test(trimmed)) {
    return { provider: 'agy', model: trimmed };
  }
  return { provider: 'codex', model: trimmed };
}

export function resolveAleExpertEvalPolicy(options?: Record<string, unknown>): AleExpertEvalPolicy {
  const rawPreset = typeof options?.preset === 'string' ? options.preset.trim() : undefined;
  const feedbackTarget = finiteOrNull(options?.feedback_max_question_mean);
  let preset: AleExpertEvalPolicy['preset'] = 'pilot_platform_2slots';
  if (rawPreset === 'stage1_review_only' || rawPreset === 'pilot_platform_2slots' ||
      rawPreset === 'formal_platform_redteam_5slots') {
    preset = rawPreset;
  } else if (Array.isArray(options?.slots) && options.slots.length > 0) {
    preset = 'custom';
  } else if (rawPreset || options?.model_2 || options?.audit_consensus_zero === true || feedbackTarget !== null) {
    // 共同得分反馈和共同零分仲裁都需要双模。历史显式预设沿用原处理。
    preset = 'formal_platform_3slots';
  }

  const requestedEffort = typeof options?.reasoning_effort === 'string' ? options.reasoning_effort.trim() : '';
  const defaultEffort = requestedEffort || 'high';

  const reviewerRaw =
    typeof options?.reviewer_model === 'string' && options.reviewer_model.trim()
      ? options.reviewer_model.trim()
      : 'agy:gemini-4-neon';
  const graderRaw =
    typeof options?.grader_model === 'string' && options.grader_model.trim()
      ? options.grader_model.trim()
      : 'agy:gemini-4-neon';

  const reviewerParsed = parseProviderAndModel(reviewerRaw);
  const graderParsed = parseProviderAndModel(graderRaw);
  const buyerChecklist = Array.isArray(options?.buyer_checklist)
    ? options!.buyer_checklist.map((x) => String(x)).filter((s) => s.trim().length > 0)
    : undefined;

  const enableStage1Review =
    preset === 'stage1_review_only' || preset === 'formal_platform_redteam_5slots'
      ? true
      : options?.enable_stage1_review === true;

  let slots: AleExpertSubRunSlotSpec[];
  if (Array.isArray(options?.slots) && options.slots.length > 0) {
    slots = options.slots.map((raw: any, idx: number) => {
      const parsed = parseProviderAndModel(String(raw?.model || 'agy:gemini-4-neon'));
      const role = raw?.role === 'stage1_review' ? 'stage1_review' : 'stage2_blind_eval';
      return {
        sub_run_key: String(raw?.sub_run_key || (role === 'stage1_review' ? 'stage1_review' : `stage2_blind_model_${idx}`)),
        role,
        ...(role === 'stage1_review' && typeof raw?.stage1_angle === 'string'
          ? { stage1_angle: raw.stage1_angle as Stage1RedTeamAngle }
          : {}),
        provider: raw?.provider === 'agy' ? 'agy' : parsed.provider,
        model: parsed.model,
        reasoning_effort: typeof raw?.reasoning_effort === 'string' ? raw.reasoning_effort : defaultEffort,
        ...(role === 'stage2_blind_eval' ? { grader_model: graderParsed.model } : {}),
      };
    });
  } else if (preset === 'stage1_review_only') {
    slots = [
      {
        sub_run_key: 'stage1_review',
        role: 'stage1_review',
        provider: reviewerParsed.provider,
        model: reviewerParsed.model,
        reasoning_effort: defaultEffort,
      },
    ];
  } else if (preset === 'pilot_platform_2slots') {
    // Worker 用上一槽 config 续排。旧版深审未冻结作答档位，按原默认接续。
    const frozenEffort = typeof options?.pilot_solver_effort === 'string' ? options.pilot_solver_effort.trim() : '';
    const legacyReview = options?.role === 'stage1_review' && !frozenEffort;
    const defaultSolver = legacyReview ? 'agy:gemini-4-neon' : 'gpt-6.1-sol';
    const requestedSolver = typeof options?.model_1 === 'string' ? options.model_1.trim() : '';
    const m1 = parseProviderAndModel(requestedSolver || defaultSolver);
    const pilotEffort = frozenEffort || requestedEffort || (legacyReview ? 'high' : 'medium');
    slots = [
      ...(enableStage1Review
        ? [
            {
              sub_run_key: 'stage1_review',
              role: 'stage1_review' as const,
              provider: reviewerParsed.provider,
              model: reviewerParsed.model,
              reasoning_effort: defaultEffort,
            },
          ]
        : []),
      {
        sub_run_key: 'stage2_blind_model_1',
        role: 'stage2_blind_eval',
        provider: m1.provider,
        model: m1.model,
        reasoning_effort: pilotEffort,
        grader_model: graderParsed.model,
      },
    ];
  } else if (preset === 'formal_platform_3slots') {
    const m1 = parseProviderAndModel(
      typeof options?.model_1 === 'string' && options.model_1.trim() ? options.model_1.trim() : 'agy:gemini-4-neon',
    );
    const m2 = parseProviderAndModel(
      typeof options?.model_2 === 'string' && options.model_2.trim() ? options.model_2.trim() : 'agy:gemini-4-hydrogen',
    );
    if (`${m1.provider}:${m1.model}` === `${m2.provider}:${m2.model}`) {
      throw new Error(
        `ALE专家出题 正式阶段二盲测必须采用两个异构模型，禁止配置相同模型 (${m1.provider}:${m1.model})`,
      );
    }
    slots = [
      ...(enableStage1Review
        ? [
            {
              sub_run_key: 'stage1_review',
              role: 'stage1_review' as const,
              provider: reviewerParsed.provider,
              model: reviewerParsed.model,
              reasoning_effort: defaultEffort,
            },
          ]
        : []),
      {
        sub_run_key: 'stage2_blind_model_1',
        role: 'stage2_blind_eval',
        provider: m1.provider,
        model: m1.model,
        reasoning_effort: defaultEffort,
        grader_model: graderParsed.model,
      },
      {
        sub_run_key: 'stage2_blind_model_2',
        role: 'stage2_blind_eval',
        provider: m2.provider,
        model: m2.model,
        reasoning_effort: defaultEffort,
        grader_model: graderParsed.model,
      },
    ];
  } else {
    const m1 = parseProviderAndModel(
      typeof options?.model_1 === 'string' && options.model_1.trim() ? options.model_1.trim() : 'agy:gemini-4-neon',
    );
    const m2 = parseProviderAndModel(
      typeof options?.model_2 === 'string' && options.model_2.trim() ? options.model_2.trim() : 'agy:gemini-4-hydrogen',
    );
    if (`${m1.provider}:${m1.model}` === `${m2.provider}:${m2.model}`) {
      throw new Error(
        `ALE专家出题 正式阶段二盲测必须采用两个异构模型，禁止配置相同模型 (${m1.provider}:${m1.model})`,
      );
    }
    slots = [
      {
        sub_run_key: 'stage1_redteam_spec',
        role: 'stage1_review',
        stage1_angle: 'redteam_spec_symmetry',
        provider: reviewerParsed.provider,
        model: reviewerParsed.model,
        reasoning_effort: defaultEffort,
      },
      {
        sub_run_key: 'stage1_redteam_facts',
        role: 'stage1_review',
        stage1_angle: 'redteam_dossier_facts',
        provider: reviewerParsed.provider,
        model: reviewerParsed.model,
        reasoning_effort: defaultEffort,
      },
      {
        sub_run_key: 'stage1_redteam_dynamics',
        role: 'stage1_review',
        stage1_angle: 'redteam_contract_dynamics',
        provider: reviewerParsed.provider,
        model: reviewerParsed.model,
        reasoning_effort: defaultEffort,
      },
      ...(buyerChecklist && buyerChecklist.length > 0
        ? [
            {
              sub_run_key: 'stage1_buyer_checklist',
              role: 'stage1_review' as const,
              stage1_angle: 'buyer_checklist_precheck' as const,
              provider: reviewerParsed.provider,
              model: reviewerParsed.model,
              reasoning_effort: defaultEffort,
            },
          ]
        : []),
      {
        sub_run_key: 'stage2_blind_model_1',
        role: 'stage2_blind_eval',
        provider: m1.provider,
        model: m1.model,
        reasoning_effort: defaultEffort,
        grader_model: graderParsed.model,
      },
      {
        sub_run_key: 'stage2_blind_model_2',
        role: 'stage2_blind_eval',
        provider: m2.provider,
        model: m2.model,
        reasoning_effort: defaultEffort,
        grader_model: graderParsed.model,
      },
    ];
  }

  const hasStage1Slot = slots.some((s) => s.role === 'stage1_review');
  const blindSlots = slots.filter((s) => s.role === 'stage2_blind_eval');
  if (slots.length === 0) {
    throw new Error('ALE专家出题 评测槽位配置无效：槽位列表不能为空');
  }
  if (preset === 'stage1_review_only' && !hasStage1Slot) {
    throw new Error('ALE专家出题 评测槽位配置无效：stage1_review_only 必须包含至少 1 个阶段一深审槽位(stage1_review)');
  }
  if (preset !== 'stage1_review_only' && blindSlots.length === 0) {
    throw new Error(
      'ALE专家出题 评测槽位配置无效：必须包含至少 1 个阶段二盲测槽位(stage2_blind_eval)',
    );
  }
  const blindModels = blindSlots.map((s) => `${s.provider}:${s.model}`);
  if (blindModels.length >= 2 && new Set(blindModels).size < blindModels.length) {
    throw new Error(`ALE专家出题 阶段二盲测槽位存在重复模型: [${blindModels.join(', ')}]`);
  }

  const maxMeanRaw = finiteOrNull(options?.max_mean_score);
  const maxMeanScore = maxMeanRaw !== null ? Math.max(1, Math.min(80, maxMeanRaw)) : 80.0;
  const maxDeltaRaw = finiteOrNull(options?.max_delta);
  const maxDelta = maxDeltaRaw !== null ? Math.max(1, Math.min(100, maxDeltaRaw)) : 45.0;

  const explicitNoTimeout =
    options?.no_timeout === true ||
    options?.timeout_ms === 0 ||
    options?.timeout_ms === null ||
    options?.timeout_minutes === 0 ||
    options?.timeout_minutes === null;
  const timeoutMsRaw = finiteOrNull(options?.timeout_ms);
  const timeoutRaw = finiteOrNull(options?.timeout_minutes);
  const timeoutMinutes = explicitNoTimeout
    ? 0
    : timeoutMsRaw !== null && timeoutMsRaw > 0
      ? Math.max(1, Math.ceil(timeoutMsRaw / 60_000))
      : timeoutRaw !== null
        ? Math.max(1, Math.min(1440, Math.trunc(timeoutRaw)))
        : 55;

  const allowManualReviewAnomalies = options?.allow_manual_review_anomalies === true;
  const allowStage1YellowWaiver = options?.allow_stage1_yellow_waiver === true;
  const auditConsensusZero = options?.audit_consensus_zero === true && blindSlots.length >= 2;
  if (auditConsensusZero && !slots.some((s) => s.role === 'stage2_5_consensus_zero_review')) {
    slots.push({
      sub_run_key: 'stage2_5_consensus_zero_review',
      role: 'stage2_5_consensus_zero_review',
      provider: reviewerParsed.provider,
      model: reviewerParsed.model,
      reasoning_effort: defaultEffort,
    });
  }
  return {
    preset,
    slots,
    reviewer_model: reviewerParsed.model,
    grader_model: graderParsed.model,
    max_mean_score: maxMeanScore,
    ...(feedbackTarget !== null && feedbackTarget >= 0 && feedbackTarget <= 100 ? { feedback_max_question_mean: feedbackTarget } : {}),
    max_delta: maxDelta,
    require_nonzero_blind: !allowManualReviewAnomalies && options?.require_nonzero_blind !== false,
    allow_manual_review_anomalies: allowManualReviewAnomalies,
    allow_stage1_yellow_waiver: allowStage1YellowWaiver,
    enable_stage1_review: hasStage1Slot,
    audit_consensus_zero: auditConsensusZero,
    ...(buyerChecklist && buyerChecklist.length > 0 ? { buyer_checklist: buyerChecklist } : {}),
    timeout_minutes: timeoutMinutes,
    regrade_only: options?.regrade_only === true,
    force_fresh_blind:
      options?.force_fresh_blind === true ||
      (options?.reset_failed === true && options?.force_fresh_blind !== false),
  };
}

const aleExpertStagedDirResolver = createCagedStagedDirResolver();
const evalAbortCoordinator = createInFlightGroupAbortCoordinator({
  abortedTtlMs: 30_000,
  maxEntries: 128,
});

function aggregateStage1Runs(runs: ReadonlyArray<RecordedSubRun>): {
  stage1Verdict: string;
  refScore100: number;
  redHits: string[];
  yellowHits: string[];
  stage1Defects: string[];
  failedRefItems: Array<{ id: string; score: number; evidence: string }>;
} {
  if (runs.length === 0) {
    return {
      stage1Verdict: 'Missing',
      refScore100: 0,
      redHits: [],
      yellowHits: [],
      stage1Defects: [],
      failedRefItems: [],
    };
  }
  const prefix = (run: RecordedSubRun, msg: string) =>
    runs.length > 1 ? `[${run.sub_run_key}] ${msg}` : msg;
  const redHits: string[] = [];
  const yellowHits: string[] = [];
  const stage1Defects: string[] = [];
  const failedRefItems: Array<{ id: string; score: number; evidence: string }> = [];
  for (const run of runs) {
    const rHits = Array.isArray(run.result?.red_card_hits) ? (run.result!.red_card_hits as string[]) : [];
    const yHits = Array.isArray(run.result?.yellow_card_hits) ? (run.result!.yellow_card_hits as string[]) : [];
    const defects = Array.isArray(run.result?.defect_details) ? (run.result!.defect_details as string[]) : [];
    const failedRef = Array.isArray(run.result?.failed_reference_items)
      ? (run.result!.failed_reference_items as Array<{ id: string; score: number; evidence: string }>)
      : [];
    for (const h of rHits) redHits.push(prefix(run, String(h)));
    for (const h of yHits) yellowHits.push(prefix(run, String(h)));
    for (const d of defects) stage1Defects.push(prefix(run, String(d)));
    for (const fr of failedRef) failedRefItems.push(fr);
  }
  const refCheckingRuns = runs.filter(
    (r) =>
      !r.result?.stage1_angle ||
      r.result.stage1_angle === 'legacy_combined' ||
      r.result.stage1_angle === 'redteam_contract_dynamics',
  );
  const refPool = refCheckingRuns.length > 0 ? refCheckingRuns : runs;
  const refScore100 = Math.min(...refPool.map((r) => Number(r.result?.reference_score_100 ?? 0)));
  const allAccept = runs.every((r) => String(r.result?.deep_review_verdict ?? 'Revise') === 'Accept');
  const stage1Verdict =
    allAccept && redHits.length === 0 && yellowHits.length === 0 && Math.round(refScore100 * 10) === 1000
      ? 'Accept'
      : 'Revise';
  return { stage1Verdict, refScore100, redHits, yellowHits, stage1Defects, failedRefItems };
}

export function planAleExpertEvalSubRuns(ctx: SubRunPlanContext): SubRunDecision {
  const policy = resolveAleExpertEvalPolicy(ctx.options);
  const relevant = ctx.sub_runs.filter((r) => r.status !== 'skipped' && r.status !== 'cancelled');
  const byKey = new Map<string, RecordedSubRun>();
  for (const sr of relevant) {
    byKey.set(sr.sub_run_key, sr);
  }

  // 1. 基建/进程异常立即早停撤单
  const infraFailed = relevant.find(
    (s) => s.status === 'failed' && !String(s.error || '').includes('同组早停联动取消'),
  );
  if (infraFailed) {
    const reason = `平台评测子任务 ${infraFailed.sub_run_key} 执行故障: ${infraFailed.error || 'unknown error'}`;
    return {
      action: 'early_stop_failed',
      reason,
      progress_label: `子任务 ${infraFailed.sub_run_key} 故障中止`,
      cancel_waiting_sub_runs: true,
      summary: { preset: policy.preset, failed_sub_run: infraFailed.sub_run_key },
      repair_evaluation: buildAleExpertEvalRepairEvaluation({ sub_runs: relevant, reason, policy, binding: ctx }) ?? undefined,
    };
  }

  const finishedSlots = policy.slots
    .map((slot) => byKey.get(slot.sub_run_key))
    .filter((r): r is RecordedSubRun => Boolean(r && r.status === 'succeeded'));
  const stage1SlotSpecs = policy.slots.filter((s) => s.role === 'stage1_review');
  const blindSlotSpecs = policy.slots.filter((s) => s.role === 'stage2_blind_eval');
  const stage25SlotSpecs = policy.slots.filter((s) => s.role === 'stage2_5_consensus_zero_review');
  const finishedBlindRuns = blindSlotSpecs
    .map((s) => byKey.get(s.sub_run_key))
    .filter((r): r is RecordedSubRun => Boolean(r && r.status === 'succeeded'));

  const toPlannedSpec = (slot: AleExpertSubRunSlotSpec): PlannedSubRunSpec => {
    const allowBuyerChecklist =
      slot.role === 'stage2_5_consensus_zero_review' ||
      (slot.role === 'stage1_review' &&
        (!slot.stage1_angle ||
          slot.stage1_angle === 'legacy_combined' ||
          slot.stage1_angle === 'buyer_checklist_precheck'));
    return {
      sub_run_key: slot.sub_run_key,
      config: {
        preset: policy.preset,
        role: slot.role,
        ...(slot.stage1_angle ? { stage1_angle: slot.stage1_angle } : {}),
        provider: slot.provider,
        model: slot.model,
        reasoning_effort: slot.reasoning_effort,
        // 独立冻结求解档位，防止深审 high 在第二波覆盖默认的 medium。
        ...(policy.preset === 'pilot_platform_2slots' && slot.role === 'stage1_review' && blindSlotSpecs[0]
          ? { pilot_solver_effort: blindSlotSpecs[0].reasoning_effort }
          : {}),
        grader_model: slot.grader_model ?? policy.grader_model,
        reviewer_model: policy.reviewer_model,
        blind_slot_count: blindSlotSpecs.length,
        max_mean_score: policy.max_mean_score,
        ...(policy.feedback_max_question_mean !== undefined
          ? { feedback_max_question_mean: policy.feedback_max_question_mean }
          : {}),
        max_delta: policy.max_delta,
        timeout_minutes: policy.timeout_minutes,
        regrade_only: policy.regrade_only,
        force_fresh_blind: policy.force_fresh_blind,
        ...(policy.allow_manual_review_anomalies ? { allow_manual_review_anomalies: true } : {}),
        ...(policy.allow_stage1_yellow_waiver ? { allow_stage1_yellow_waiver: true } : {}),
        enable_stage1_review: policy.enable_stage1_review,
        ...(allowBuyerChecklist && policy.buyer_checklist?.length
          ? { buyer_checklist: policy.buyer_checklist }
          : {}),
        ...(ctx.options?.group_epoch !== undefined ? { group_epoch: ctx.options.group_epoch } : {}),
      },
    };
  };

  const coAbortedRun = relevant.find(
    (s) => s.status === 'failed' && String(s.error || '').includes('同组早停联动取消'),
  );

  // 2. 第一波：先独立执行阶段一红黄牌深审 + 参考结果 100/100 核验；未通过前严禁启动阶段二盲测
  const missingStage1Specs = stage1SlotSpecs.filter((s) => !byKey.has(s.sub_run_key)).map(toPlannedSpec);
  if (missingStage1Specs.length > 0 && !coAbortedRun) {
    const epoch = String(ctx.options?.group_epoch ?? 'default');
    evalAbortCoordinator.resetGroup(`${ctx.workflow_id}:${ctx.source_digest}:${epoch}`);
    return {
      action: 'enqueue',
      next_sub_runs: missingStage1Specs,
      progress_label: '阶段一红黄牌深审与参考100分核验入队',
      summary: {
        preset: policy.preset,
        phase: 'stage1_gate',
        total_required: policy.slots.length,
        completed_count: finishedSlots.length,
      },
    };
  }

  const activeStage1Count = stage1SlotSpecs.filter((slot) => {
    const st = byKey.get(slot.sub_run_key)?.status;
    return st === 'waiting' || st === 'running';
  }).length;
  if (activeStage1Count > 0) {
    return {
      action: 'wait',
      progress_label: `阶段一红黄牌深审运行中（已完成 ${finishedSlots.length}/${policy.slots.length}，通过后再启动盲测）`,
      summary: {
        preset: policy.preset,
        phase: 'stage1_gate',
        total_required: policy.slots.length,
        completed_count: finishedSlots.length,
        active_count: activeStage1Count,
      },
    };
  }

  const finishedStage1Runs = stage1SlotSpecs
    .map((s) => byKey.get(s.sub_run_key))
    .filter((r): r is RecordedSubRun => Boolean(r && r.status === 'succeeded'));
  const missingBlindSpecs = blindSlotSpecs.filter((s) => !byKey.has(s.sub_run_key)).map(toPlannedSpec);

  if (stage1SlotSpecs.length > 0 && finishedStage1Runs.length === stage1SlotSpecs.length && missingBlindSpecs.length > 0) {
    const { stage1Verdict, refScore100, redHits, yellowHits, stage1Defects } = aggregateStage1Runs(finishedStage1Runs);

    const stage1BlockReasons: string[] = [];
    if (redHits.length > 0) {
      stage1BlockReasons.push(`阶段一命中红牌（${redHits.length} 项）：${redHits.join('；')}`);
    }
    if (!policy.allow_stage1_yellow_waiver) {
      if (yellowHits.length > 0) {
        stage1BlockReasons.push(`阶段一命中黄牌（${yellowHits.length} 项）：${yellowHits.join('；')}`);
      }
      if (Math.round(refScore100 * 10) !== 1000) {
        stage1BlockReasons.push(`阶段一参考结果独立盲评得分为 ${refScore100.toFixed(1)}/100（必须精确等于 100/100）`);
      }
      if (stage1Verdict !== 'Accept' && stage1BlockReasons.length === 0) {
        stage1BlockReasons.push(`阶段一深度审核结论为 Revise：${stage1Defects.join('；') || '请核查审核报告'}`);
      }
    }

    if (stage1BlockReasons.length > 0) {
      const reason = `${stage1BlockReasons.join(' | ')}（阶段一红黄牌或参考100分未过关，已跳过阶段二盲答与评分）`;
      return {
        action: 'failed',
        reason,
        progress_label: `阶段一未通过（红${redHits.length}/黄${yellowHits.length}/参考${refScore100.toFixed(1)}），已跳过阶段二盲测`,
        summary: {
          preset: policy.preset,
          stage1_passed: false,
          deep_review_verdict: stage1Verdict,
          red_card_count: redHits.length,
          yellow_card_count: yellowHits.length,
          reference_score_100: refScore100,
          stage2_skipped_due_to_stage1: true,
        },
        repair_evaluation:
          buildAleExpertEvalRepairEvaluation({ sub_runs: relevant, reason, policy, binding: ctx }) ?? undefined,
      };
    }
  }

  // 3. 第二波：阶段一已通过（或已默认关闭阶段一红黄牌），单波原子齐发全部阶段二异构盲测槽位
  if (missingBlindSpecs.length > 0 && !coAbortedRun) {
    if (stage1SlotSpecs.length === 0 && finishedSlots.length === 0) {
      const epoch = String(ctx.options?.group_epoch ?? 'default');
      evalAbortCoordinator.resetGroup(`${ctx.workflow_id}:${ctx.source_digest}:${epoch}`);
    }
    return {
      action: 'enqueue',
      next_sub_runs: missingBlindSpecs,
      progress_label:
        stage1SlotSpecs.length === 0
          ? `已默认关闭阶段一红黄牌，单波入队 ${missingBlindSpecs.length} 槽盲测`
          : `阶段一已通过，单波入队 ${missingBlindSpecs.length} 槽阶段二盲测（已完成 ${finishedSlots.length}/${policy.slots.length}）`,
      summary: {
        preset: policy.preset,
        phase: 'stage2_blind_eval',
        stage1_review_enabled: stage1SlotSpecs.length > 0,
        total_required: policy.slots.length,
        completed_count: finishedSlots.length,
      },
    };
  }

  // 3.5 未启动排队项数学必败早停：仅当尚无正在运行的兄弟盲测（避免强杀在途盲测破坏 blind-cache），且已完成单路盲测数学下界必 >= max_mean_score 时早停排队项
  const anyRunningBlind = blindSlotSpecs.some((s) => byKey.get(s.sub_run_key)?.status === 'running');
  if (blindSlotSpecs.length === 2 && finishedBlindRuns.length === 1 && !anyRunningBlind) {
    const firstBlind = finishedBlindRuns[0]!;
    if (firstBlind.result?.missing_saved_artifacts !== true) {
      const s1 = Number(firstBlind.result?.score_100 ?? NaN);
      const minPossibleSibling = policy.allow_manual_review_anomalies ? 0 : Math.max(0, s1 - policy.max_delta);
      const minPossibleMean = (s1 + minPossibleSibling) / 2;
      if (Number.isFinite(s1) && minPossibleMean >= policy.max_mean_score - 1e-6) {
        const reason = `单模型 ${firstBlind.result?.solver_model || firstBlind.sub_run_key} 得分高达 ${s1.toFixed(1)} 分，双模型均分数学下界为 ${minPossibleMean.toFixed(1)} ≥ ${policy.max_mean_score} 分，自动撤回未启动排队项`;
        return {
          action: 'early_stop_failed',
          reason,
          progress_label: `数学必超均分早停（单路 ${s1.toFixed(1)} 分）`,
          cancel_waiting_sub_runs: true,
          summary: { preset: policy.preset, mathematical_overflow_sub_run: firstBlind.sub_run_key, score_100: s1 },
          repair_evaluation: buildAleExpertEvalRepairEvaluation({ sub_runs: relevant, reason, policy, binding: ctx }) ?? undefined,
        };
      }
    }
  }

  // 4. 在途等待（让盲测与阶段 2.5 槽位正常完赛落盘）
  const activeCount = policy.slots.filter((slot) => {
    const st = byKey.get(slot.sub_run_key)?.status;
    return st === 'waiting' || st === 'running';
  }).length;
  if (activeCount > 0) {
    return {
      action: 'wait',
      progress_label: `平台三阶段仿真运行中（已完成 ${finishedSlots.length}/${policy.slots.length}，在途 ${activeCount} 槽）`,
      summary: {
        preset: policy.preset,
        total_required: policy.slots.length,
        completed_count: finishedSlots.length,
        active_count: activeCount,
      },
    };
  }

  const baseRequiredCount = stage1SlotSpecs.length + blindSlotSpecs.length;
  const finishedBaseCount = finishedStage1Runs.length + finishedBlindRuns.length;
  if (finishedBaseCount < baseRequiredCount || coAbortedRun) {
    const reason = coAbortedRun
      ? String(coAbortedRun.error || '同组早停联动取消')
      : `平台评测未凑齐基础槽位（已完成 ${finishedBaseCount}/${baseRequiredCount}）`;
    return {
      action: 'failed',
      reason,
      progress_label: `槽位未完成（${finishedSlots.length}/${policy.slots.length}）`,
      summary: { preset: policy.preset, completed_count: finishedSlots.length, total_required: policy.slots.length },
      repair_evaluation: buildAleExpertEvalRepairEvaluation({ sub_runs: relevant, reason, policy, binding: ctx }) ?? undefined,
    };
  }

  // Check missing saved artifacts under regrade_only
  const missingSaved = finishedBlindRuns.find((r) => r.result?.missing_saved_artifacts === true);
  if (missingSaved) {
    const reason = `离线重评（regrade_only）未找到 ${missingSaved.sub_run_key} 的已存盲测产物，请去掉 --regrade-only 先完成盲测`;
    return {
      action: 'failed',
      reason,
      progress_label: `缺少已存盲测产物（${missingSaved.sub_run_key}）`,
      summary: { preset: policy.preset, missing_sub_run: missingSaved.sub_run_key },
      repair_evaluation: buildAleExpertEvalRepairEvaluation({ sub_runs: relevant, reason, policy, binding: ctx }) ?? undefined,
    };
  }

  const blindScores = finishedBlindRuns.map((r) => ({
    sub_run_key: r.sub_run_key,
    model: String(r.result?.solver_model || r.config?.model || r.sub_run_key),
    solver_effort: r.result?.solver_effort ?? r.config?.reasoning_effort ?? null,
    score_100: Number(r.result?.score_100 ?? 0),
    cache_hit: Boolean(r.result?.cache_hit),
    exec_status: String(r.result?.exec_status || 'completed'),
    collected_artifacts_count: Number(r.result?.collected_artifacts_count ?? 0),
    duration_minutes: Number(r.result?.solver_duration_minutes ?? 0),
    model_turns: Number(r.result?.model_turns ?? 0),
  }));

  const isStage1Only = policy.preset === 'stage1_review_only' || blindSlotSpecs.length === 0;
  const blindFailures: string[] = [];
  if (!isStage1Only && blindScores.length === 0) {
    blindFailures.push('缺少阶段二盲测模型运行记录');
  }
  for (const bs of blindScores) {
    if (bs.exec_status !== 'completed') {
      blindFailures.push(`阶段二盲测模型 ${bs.model} 未正常完赛（exec_status=${bs.exec_status}）`);
    } else if (bs.collected_artifacts_count === 0) {
      blindFailures.push(`阶段二盲测模型 ${bs.model} 未产出任何交付文件（0 个文件）`);
    } else if (policy.require_nonzero_blind && bs.score_100 <= 0) {
      blindFailures.push(
        `阶段二单模型零分异常：${bs.model} 得 0 分（触发指南 §§2.6/4.1 极端低分人工复核线，须核查是否存在题面缺前提或评分细则误杀）`,
      );
    }
  }

  const numericScores = blindScores.map((b) => b.score_100);
  const meanScore =
    numericScores.length > 0
      ? Number((numericScores.reduce((a, b) => a + b, 0) / numericScores.length).toFixed(2))
      : 0;
  const scoreDelta =
    numericScores.length >= 2
      ? Number((Math.max(...numericScores) - Math.min(...numericScores)).toFixed(2))
      : 0;

  if (!policy.allow_manual_review_anomalies && numericScores.length >= 2 && scoreDelta > policy.max_delta + 1e-6) {
    blindFailures.push(
      `阶段二双模型分差过大：Δ = |${numericScores[0]} - ${numericScores[1]}| = ${scoreDelta.toFixed(1)} 分 > ${policy.max_delta} 分上限（触发指南 §§2.6/4.1 分歧复核）`,
    );
  }
  if (numericScores.length === 1 && meanScore >= Math.min(80, policy.max_mean_score) - 1e-6) {
    blindFailures.push(`单模摸底得分 ${meanScore} 分，达到本地上限 ${Math.min(80, policy.max_mean_score)} 分`);
  } else if (numericScores.length >= 2 && meanScore >= 80.0 - 1e-6) {
    blindFailures.push(
      `阶段二模型均分触碰官方不结算死线：x = ${meanScore.toFixed(2)} 分 ≥ 80 分（指南 §§2.6/4.1 明确规定 x ≥ 80 不结算/废弃）`,
    );
  } else if (numericScores.length >= 2 && meanScore >= policy.max_mean_score - 1e-6) {
    blindFailures.push(
      `阶段二模型均分高于本地安全上限：x = ${meanScore.toFixed(2)} 分 ≥ ${policy.max_mean_score} 分（官方可结算线 < 80 分，本地硬过关线 < ${policy.max_mean_score} 分）`,
    );
  }

  // 4.5 第三波：阶段一与阶段二均已基本过关且启用了 audit_consensus_zero 时，独立入队阶段 2.5 双盲共同 0 分反暗桩合规仲裁
  const missingStage25Specs = stage25SlotSpecs.filter((s) => !byKey.has(s.sub_run_key)).map(toPlannedSpec);
  const hasBasicBlindFailure = blindFailures.length > 0;
  if (stage25SlotSpecs.length > 0 && !hasBasicBlindFailure && missingStage25Specs.length > 0) {
    return {
      action: 'enqueue',
      next_sub_runs: missingStage25Specs,
      progress_label: `阶段二已过线（均分=${meanScore}，Δ=${scoreDelta}），入队阶段 2.5 双盲共同 0 分合规仲裁`,
      summary: {
        preset: policy.preset,
        phase: 'stage2_5_consensus_zero_review',
        total_required: policy.slots.length,
        completed_count: finishedSlots.length,
        mean_score_100: meanScore,
        score_delta: scoreDelta,
      },
    };
  }

  // 5. 全员屏障收齐，统一执行阶段一、阶段二与阶段 2.5 平台规则裁决
  const failures: string[] = [];

  const stage1Enabled = stage1SlotSpecs.length > 0;
  const stage1Runs = finishedSlots.filter(
    (r) => r.result?.role === 'stage1_review' || r.sub_run_key === 'stage1_review' || r.sub_run_key.startsWith('stage1_'),
  );
  const aggregatedStage1 = aggregateStage1Runs(stage1Runs);
  const stage1Verdict = stage1Enabled ? aggregatedStage1.stage1Verdict : 'Skipped';
  const refScore100 = stage1Enabled ? aggregatedStage1.refScore100 : null;
  const redHits = stage1Enabled ? aggregatedStage1.redHits : [];
  const yellowHits = stage1Enabled ? aggregatedStage1.yellowHits : [];
  const stage1Defects = stage1Enabled ? aggregatedStage1.stage1Defects : [];

  if (stage1Enabled) {
    if (stage1Runs.length === 0) {
      failures.push('缺少阶段一红黄牌深度审核与参考结果满分核验记录');
    } else {
      if (redHits.length > 0) {
        failures.push(`阶段一命中红牌（${redHits.length} 项）：${redHits.join('；')}`);
      }
      if (!policy.allow_stage1_yellow_waiver) {
        if (yellowHits.length > 0) {
          failures.push(`阶段一命中黄牌（${yellowHits.length} 项）：${yellowHits.join('；')}`);
        }
        if (Math.round((refScore100 ?? 0) * 10) !== 1000) {
          failures.push(`阶段一参考结果独立盲评得分为 ${(refScore100 ?? 0).toFixed(1)}/100（必须精确等于 100/100）`);
        }
        if (stage1Verdict !== 'Accept' && failures.length === 0) {
          failures.push(`阶段一深度审核结论为 Revise：${stage1Defects.join('；') || '请核查审核报告'}`);
        }
      }
    }
  }

  failures.push(...blindFailures);

  const stage25Run = finishedSlots.find(
    (r) => r.result?.role === 'stage2_5_consensus_zero_review' || r.sub_run_key === 'stage2_5_consensus_zero_review',
  );
  const s25Verdict = stage25Run ? String(stage25Run.result?.deep_review_verdict ?? 'Revise') : 'Skipped';
  const s25RedHits = Array.isArray(stage25Run?.result?.red_card_hits)
    ? (stage25Run!.result!.red_card_hits as string[])
    : [];
  const s25YellowHits = Array.isArray(stage25Run?.result?.yellow_card_hits)
    ? (stage25Run!.result!.yellow_card_hits as string[])
    : [];
  const s25Defects = Array.isArray(stage25Run?.result?.defect_details)
    ? (stage25Run!.result!.defect_details as string[])
    : [];
  const s25ConsensusZeroCount = Number(stage25Run?.result?.consensus_zero_count ?? 0);

  if (stage25SlotSpecs.length > 0 && !hasBasicBlindFailure) {
    if (!stage25Run) {
      failures.push('缺少阶段 2.5 双盲共同 0 分合规与反暗桩仲裁记录');
    } else {
      if (s25RedHits.length > 0) {
        failures.push(`阶段 2.5 命中合规红牌（${s25RedHits.length} 项）：${s25RedHits.join('；')}`);
      }
      if (!policy.allow_stage1_yellow_waiver && (s25YellowHits.length > 0 || s25Verdict !== 'Accept')) {
        failures.push(
          `阶段 2.5 双盲共同 0 分反暗桩未过（黄牌 ${s25YellowHits.length} 项 / 共同0分=${s25ConsensusZeroCount}）：${[...s25YellowHits, ...s25Defects].join('；') || '存在影响合规或公平的暗桩'}`,
        );
      }
    }
  }

  const allBlindCompleted =
    blindScores.length > 0 &&
    blindScores.every((b) => b.exec_status === 'completed' && b.collected_artifacts_count > 0);
  const stage25Settleable =
    stage25SlotSpecs.length === 0 ||
    (Boolean(stage25Run) && s25RedHits.length === 0 && s25YellowHits.length === 0 && s25Verdict === 'Accept');
  const stage1Settleable =
    !stage1Enabled ||
    (stage1Verdict === 'Accept' &&
      redHits.length === 0 &&
      yellowHits.length === 0 &&
      Math.round((refScore100 ?? 0) * 10) === 1000);
  const platformSettleable =
    blindScores.length >= 2 &&
    stage1Settleable &&
    allBlindCompleted &&
    stage25Settleable &&
    meanScore < 80.0 - 1e-6;

  const stage1HasYellowDeviation =
    stage1Enabled &&
    stage1Runs.length > 0 &&
    redHits.length === 0 &&
    (yellowHits.length > 0 || Math.round((refScore100 ?? 0) * 10) !== 1000 || stage1Verdict !== 'Accept');
  const stage1YellowWaived = policy.allow_stage1_yellow_waiver && stage1HasYellowDeviation;

  const manualReviewTriggers: string[] = [];
  if (stage1YellowWaived) {
    manualReviewTriggers.push(
      `阶段一存在人工豁免黄牌（0红/${yellowHits.length}黄，参考=${(refScore100 ?? 0).toFixed(1)}分，经用户显式授权豁免放行）`,
    );
  }
  if (allBlindCompleted && blindScores.length >= 2) {
    if (meanScore < 60.0) {
      manualReviewTriggers.push('0 ≤ x < 60（命中指南 §4.1 与 §2.6 均分人工复核线）');
    } else if (meanScore < 80.0) {
      manualReviewTriggers.push('60 ≤ x < 80（命中指南 §2.6 人工复核线，未命中 §4.1 <60 线）');
    }
    if (numericScores.length >= 2 && scoreDelta > 45.0 + 1e-6) {
      manualReviewTriggers.push(`两次实测分差 Δ=${scoreDelta.toFixed(1)} > 45（命中指南 §§2.6/4.1 分差复核线）`);
    }
    if (blindScores.some((b) => b.score_100 <= 0)) {
      manualReviewTriggers.push('任意一次得分为 0（命中指南 §§2.6/4.1 零分复核线）');
    }
  }

  const isStrictFormal =
    (policy.preset === 'formal_platform_redteam_5slots' || policy.preset === 'formal_platform_3slots') &&
    blindScores.length >= 2 &&
    policy.max_mean_score <= 80.0;

  const authorFeedback = buildAleExpertAuthorFeedback(finishedSlots, policy.feedback_max_question_mean, ctx);
  const summary = {
    ...(authorFeedback ? { author_feedback: authorFeedback } : {}),
    preset: policy.preset,
    qualification_status: isStage1Only
      ? 'stage1_review_only'
      : isStrictFormal
        ? 'formal_platform_qualified'
        : 'sampling_qualified',
    platform_settleable: platformSettleable,
    manual_review_triggers: manualReviewTriggers,
    stage1_review_enabled: stage1Enabled,
    stage1_verdict: stage1Verdict,
    reference_score_100: refScore100,
    red_card_count: redHits.length,
    yellow_card_count: yellowHits.length,
    ...(stage1YellowWaived ? { stage1_yellow_waived: true } : {}),
    ...(stage25SlotSpecs.length > 0
      ? {
          stage2_5_enabled: true,
          stage2_5_verdict: s25Verdict,
          stage2_5_consensus_zero_count: s25ConsensusZeroCount,
          stage2_5_red_card_count: s25RedHits.length,
          stage2_5_yellow_card_count: s25YellowHits.length,
        }
      : {}),
    blind_runs: blindScores,
    ...(isStage1Only
      ? {}
      : {
          mean_score_100: meanScore,
          score_delta: blindScores.length >= 2 ? scoreDelta : null,
          settlement_band: blindScores.length >= 2 ? computeSettlementBand(meanScore) : null,
        }),
    max_mean_score_limit: policy.max_mean_score,
    max_delta_limit: policy.max_delta,
    section_2_6_manual_review_flag: blindScores.length >= 2 && meanScore < 80,
    section_4_1_manual_review_flag: blindScores.length >= 2 && meanScore < 60,
    in_target_sweet_spot: !isStage1Only && meanScore >= 15 && meanScore < 50,
  };

  if (failures.length > 0) {
    const reason = failures.join('；');
    return {
      action: 'failed',
      reason,
      progress_label: blindSlotSpecs.length === 1
        ? `单模摸底未达标（${reason}）`
        : isStage1Only
          ? `阶段一未过（Stage1=${stage1Verdict}，红${redHits.length}/黄${yellowHits.length}/参考${(refScore100 ?? 0).toFixed(1)}分）`
          : !stage1Enabled
            ? `未达标（已关闭阶段一红黄牌，均分=${meanScore}，Δ=${scoreDelta}${stage25SlotSpecs.length > 0 ? `，S2.5=${s25Verdict}` : ''}）`
            : `未达标（Stage1=${stage1Verdict}/${refScore100}分，均分=${meanScore}，Δ=${scoreDelta}${stage25SlotSpecs.length > 0 ? `，S2.5=${s25Verdict}` : ''}）`,
      summary,
      repair_evaluation: buildAleExpertEvalRepairEvaluation({ sub_runs: finishedSlots, reason, policy, binding: ctx }) ?? undefined,
    };
  }

  if (blindScores.length === 1) {
    return {
      action: 'succeeded',
      cancel_waiting_sub_runs: true,
      progress_label: !stage1Enabled
        ? `单模摸底完成（已关闭红黄牌，${blindScores[0]!.model}，${meanScore} 分）`
        : `单模摸底完成（${blindScores[0]!.model}，${meanScore} 分）`,
      summary,
    };
  }

  return {
    action: 'succeeded',
    cancel_waiting_sub_runs: true,
    progress_label: isStage1Only
      ? stage1YellowWaived
        ? `阶段一深度评测通过（0红/${yellowHits.length}黄豁免/${refScore100}分；未含阶段二盲测）`
        : `阶段一深度评测通过（Stage1 Accept 100/100；未含阶段二盲测）`
      : !stage1Enabled
        ? `双模型盲测达标（已关闭阶段一红黄牌，均分 ${meanScore} 分 < ${policy.max_mean_score}，Δ=${scoreDelta}${stage25SlotSpecs.length > 0 ? `，Stage2.5=${s25Verdict}` : ''}）`
        : stage1YellowWaived
          ? `平台三阶段达标（Stage1 0红/${yellowHits.length}黄豁免放行/${refScore100}分，盲测均分 ${meanScore} 分 < ${policy.max_mean_score}，Δ=${scoreDelta}）`
          : `平台三阶段达标（Stage1 Accept 100/100，盲测均分 ${meanScore} 分 < ${policy.max_mean_score}，Δ=${scoreDelta}${stage25SlotSpecs.length > 0 ? `，Stage2.5=${s25Verdict}` : ''}）`,
    summary,
  };
}

let testAgentRunnerOverride: AgentRunnerFn | undefined;

/** 仅供单测注入内存 AgentRunner 替身，生产环境始终为 undefined 走真实 `runAgent`。 */
export function setAleExpertTestAgentRunner(fn: AgentRunnerFn | undefined): void {
  testAgentRunnerOverride = fn;
}

async function resolveStagedAleExpertTaskDir(ctx: IsolatedRunContext): Promise<string> {
  const { taskId, pkg } = resolveAleExpertTaskIdFromDraft(ctx.question_draft, ctx.workflow_id);
  const expectedInstr = renderPublicSolverInstructionMd(pkg);
  const officeToolVersion = officeToolFromFrozenFiles(ctx.authoring_skill_files);

  return aleExpertStagedDirResolver.resolve({
    projectWorkflowDir: ctx.project_workflow_dir,
    workflowId: ctx.workflow_id,
    sourceDigest: ctx.source_digest,
    expectedTaskId: taskId,
    expectedInstruction: expectedInstr,
    isCandidateReady: async (candidate) =>
      existsSync(join(candidate, 'task_submission.json')) &&
      existsSync(join(candidate, '如何验证成功.md')) &&
      existsSync(join(candidate, '输入材料.zip')) &&
      parseOfficeTool(JSON.parse(await readFile(join(candidate, 'task_submission.json'), 'utf8')).office_tool_version) === officeToolVersion,
    materialize: async (stagedRoot) => {
      const assembled = await assembleAndVerifyAleExpertTaskPackage({
        draft: ctx.question_draft,
        officeToolVersion,
        attachments: ctx.attachments,
        outputParentDir: stagedRoot,
        workflowId: ctx.workflow_id,
        placeUnderTasksSubdir: true,
      });
      return { taskId: assembled.taskId, taskDir: assembled.taskDir };
    },
  });
}

export async function executeAleExpertEvalSubRun(
  ctx: IsolatedRunContext,
): Promise<Record<string, unknown>> {
  const stagedTaskDir = await resolveStagedAleExpertTaskDir(ctx);
  const binding = { workflow_id: ctx.workflow_id, source_digest: ctx.source_digest, question_version: ctx.question_draft.question_version };
  const role =
    ctx.run_config?.role === 'stage1_review' ||
    ctx.sub_run_key === 'stage1_review' ||
    (ctx.sub_run_key.startsWith('stage1_') && ctx.run_config?.role !== 'stage2_5_consensus_zero_review')
      ? 'stage1_review'
      : ctx.run_config?.role === 'stage2_5_consensus_zero_review' || ctx.sub_run_key === 'stage2_5_consensus_zero_review'
        ? 'stage2_5_consensus_zero_review'
        : 'stage2_blind_eval';
  const stage1Angle =
    role === 'stage1_review' && typeof ctx.run_config?.stage1_angle === 'string'
      ? (ctx.run_config.stage1_angle as Stage1RedTeamAngle)
      : undefined;
  const defaultReviewerModel =
    typeof ctx.run_config?.reviewer_model === 'string' && ctx.run_config.reviewer_model.trim()
      ? ctx.run_config.reviewer_model.trim()
      : 'agy:gemini-4-neon';
  const rawModel = String(
    ctx.run_config?.model || (role === 'stage2_blind_eval' ? 'agy:gemini-4-neon' : defaultReviewerModel),
  ).trim();
  const parsedModel = parseProviderAndModel(rawModel);
  const provider = ctx.run_config?.provider === 'agy' ? 'agy' : parsedModel.provider;
  const model = parsedModel.model;
  const effort = typeof ctx.run_config?.reasoning_effort === 'string' ? ctx.run_config.reasoning_effort : 'high';
  const timeoutMinutes = typeof ctx.run_config?.timeout_minutes === 'number' ? ctx.run_config.timeout_minutes : 55;
  const buyerChecklist = Array.isArray(ctx.run_config?.buyer_checklist)
    ? (ctx.run_config.buyer_checklist as unknown[]).map((x) => String(x)).filter((s) => s.trim().length > 0)
    : undefined;

  const epoch = String(ctx.run_config?.group_epoch ?? 'default');
  const groupKey = `${ctx.workflow_id}:${ctx.source_digest}:${epoch}`;
  const priorAbort = evalAbortCoordinator.getAbortedReason(groupKey);
  if (priorAbort) {
    throw new Error(`同组早停联动取消：${priorAbort}`);
  }

  const { controller: subAbort, release } = evalAbortCoordinator.attachController(groupKey, ctx.signal);

  try {
    if (role === 'stage1_review') {
      const allowChecklistForSlot =
        !stage1Angle || stage1Angle === 'legacy_combined' || stage1Angle === 'buyer_checklist_precheck';
      const s1 = await executeStage1DeepReviewAndRefCheck({
        stagedTaskDir,
        subRunKey: ctx.sub_run_key,
        ...(stage1Angle ? { angle: stage1Angle } : {}),
        reviewerProvider: provider,
        reviewerModel: model,
        reviewerEffort: effort,
        timeoutMinutes,
        ...(allowChecklistForSlot && buyerChecklist ? { buyerChecklist } : {}),
        signal: subAbort.signal,
        agentRunner: testAgentRunnerOverride,
      });
      return { ...binding, ...s1 };
    }

    if (role === 'stage2_5_consensus_zero_review') {
      const consensusZeroItems = await collectConsensusZeroFromStagedRuns(stagedTaskDir);
      const s25 = await executeStage1DeepReviewAndRefCheck({
        stagedTaskDir,
        subRunKey: ctx.sub_run_key,
        reviewerProvider: provider,
        reviewerModel: model,
        reviewerEffort: effort,
        timeoutMinutes,
        buyerChecklist,
        consensusZeroOnly: true,
        consensusZeroItems,
        signal: subAbort.signal,
        agentRunner: testAgentRunnerOverride,
      });
      return {
        ...binding,
        ...s25,
        role: 'stage2_5_consensus_zero_review',
        consensus_zero_count: consensusZeroItems.length,
        consensus_zero_items: consensusZeroItems,
      };
    }

    const graderModel =
      typeof ctx.run_config?.grader_model === 'string' && ctx.run_config.grader_model.trim()
        ? ctx.run_config.grader_model.trim()
        : 'agy:gemini-4-neon';
    const graderProvider =
      ctx.run_config?.grader_provider === 'agy' ||
      graderModel.startsWith('agy:') ||
      /^(?:gemini-|claude-|gpt-oss-120b)/i.test(graderModel)
        ? 'agy'
        : 'codex';

    const s2 = await executeStage2BlindModelAndGrade({
      stagedTaskDir,
      reportBinding: binding,
      projectWorkflowDir: ctx.project_workflow_dir,
      subRunKey: ctx.sub_run_key,
      solverProvider: provider,
      solverModel: model,
      solverEffort: effort,
      graderProvider,
      graderModel,
      regradeOnly: ctx.run_config?.regrade_only === true,
      forceFreshBlind: ctx.run_config?.force_fresh_blind === true,
      timeoutMinutes,
      signal: subAbort.signal,
      agentRunner: testAgentRunnerOverride,
    });

    // 注意：不因单路盲测得分偏高强杀已在运行的兄弟盲测进程，确保兄弟盲测正常完赛落盘 blind-cache 供 §2.4 收紧评分细则后 0 成本秒级重评
    return { ...binding, ...s2 };
  } catch (err) {
    const groupReason = evalAbortCoordinator.getAbortedReason(groupKey);
    if (groupReason && !ctx.signal?.aborted) {
      throw new Error(`同组早停联动取消：${groupReason}`);
    }
    throw err;
  } finally {
    release();
  }
}

export function buildAleExpertEvalRepairEvaluation(ctx: {
  sub_runs: ReadonlyArray<RecordedSubRun>;
  decision?: SubRunDecision;
  reason?: string;
  policy?: AleExpertEvalPolicy;
  binding?: Pick<SubRunPlanContext, 'workflow_id' | 'source_digest'>;
  result?: Record<string, unknown> | null;
  error?: string | null;
}): RepairEvaluationJson | null {
  const reasonText = String(ctx.reason ?? ctx.error ?? '').trim();
  if (!reasonText && ctx.sub_runs.length === 0) return null;

  const stage1Runs = ctx.sub_runs.filter(
    (s) =>
      s.status === 'succeeded' &&
      (s.result?.role === 'stage1_review' || s.sub_run_key === 'stage1_review' || s.sub_run_key.startsWith('stage1_')),
  );
  const aggStage1 = aggregateStage1Runs(stage1Runs);
  const stage25 = ctx.sub_runs.find(
    (s) =>
      s.status === 'succeeded' &&
      (s.result?.role === 'stage2_5_consensus_zero_review' || s.sub_run_key === 'stage2_5_consensus_zero_review'),
  );
  const blindRuns = ctx.sub_runs.filter(
    (s) => s.status === 'succeeded' && s.result?.role === 'stage2_blind_eval' && s.result?.missing_saved_artifacts !== true,
  );

  const actionItems: string[] = [];
  const hotspots: Array<{ criterion_id: string; fail_rate: number; observed_samples: unknown[] }> = [];

  const onlyRubricOrRefIssue =
    reasonText.includes('阶段一参考结果独立盲评得分') ||
    reasonText.includes('双模型分差过大') ||
    reasonText.includes('单模型零分异常');

  const isTooEasy =
    reasonText.includes('均分高于本地安全上限') ||
    reasonText.includes('触碰官方不结算死线') ||
    reasonText.includes('模型均分过高') ||
    reasonText.includes('数学下界');

  const target = ctx.policy?.feedback_max_question_mean;
  const authorFeedback = buildAleExpertAuthorFeedback(blindRuns.concat(stage1Runs), target, ctx.binding);
  const exceedsFeedbackTarget = authorFeedback !== undefined && target !== undefined && authorFeedback.blind_score_summary.mean_score_100 > target;

  const anyStage1Failed = stage1Runs.some(
    (s) => s.result?.stage1_passed === false || s.result?.deep_review_verdict !== 'Accept',
  );
  if (stage1Runs.length > 0 && anyStage1Failed) {
    for (const fr of aggStage1.failedRefItems) {
      hotspots.push({
        criterion_id: String(fr?.id || 'STAGE1_REF'),
        fail_rate: 1,
        observed_samples: [fr?.evidence ?? '参考结果未满足自身评分标准'],
      });
    }
    if (aggStage1.stage1Defects.length > 0) {
      actionItems.push(`修复阶段一红黄牌与参考结果缺陷：${aggStage1.stage1Defects.join('；').slice(0, 4000)}`);
    }
    if (aggStage1.failedRefItems.length > 0) {
      const refDetails = aggStage1.failedRefItems
        .map((f) => `${String(f?.id || '?')}(${String(f?.evidence ?? '未满足评分标准').slice(0, 320)})`)
        .join('；');
      const cacheHint =
        blindRuns.length > 0 && !isTooEasy && !exceedsFeedbackTarget
          ? '；当前盲测难度已合格，请仅在《参考结果》与《如何验证成功.md》内闭环修复（严禁把阶段一质检清单或工作表结构抄入公开题面 06 具体要求），公开题面未改动时盲测缓存将自动命中'
          : '';
      actionItems.push(
        `对齐参考结果与《如何验证成功.md》标准值（未满分项：${aggStage1.failedRefItems.map((f) => f.id).join(', ')}；详情：${refDetails.slice(0, 3000)}）${cacheHint}。`,
      );
    }
  }

  if (
    stage25 &&
    ((Array.isArray(stage25.result?.red_card_hits) && (stage25.result!.red_card_hits as unknown[]).length > 0) ||
      (Array.isArray(stage25.result?.yellow_card_hits) && (stage25.result!.yellow_card_hits as unknown[]).length > 0) ||
      stage25.result?.deep_review_verdict !== 'Accept')
  ) {
    const s25Defects = Array.isArray(stage25.result?.defect_details)
      ? (stage25.result!.defect_details as string[])
      : [];
    const s25Yellow = Array.isArray(stage25.result?.yellow_card_hits)
      ? (stage25.result!.yellow_card_hits as string[])
      : [];
    actionItems.push(
      `消除阶段 2.5 双盲共同 0 分反暗桩与合规缺陷（合规高于压分）：${[...s25Yellow, ...s25Defects].join('；').slice(0, 4000)}`,
    );
  }

  const failCounter = new Map<string, { count: number; samples: unknown[] }>();
  for (const br of blindRuns) {
    const failedList = Array.isArray(br.result?.failed_items) ? (br.result!.failed_items as any[]) : [];
    for (const fi of failedList) {
      const cid = String(fi?.criterion_id || 'UNKNOWN');
      const cur = failCounter.get(cid) ?? { count: 0, samples: [] };
      cur.count += 1;
      if (cur.samples.length < 3) cur.samples.push(fi?.observed ?? fi?.deduction_reason ?? null);
      failCounter.set(cid, cur);
    }
  }
  for (const [cid, info] of failCounter.entries()) {
    if (!hotspots.some((h) => h.criterion_id === cid)) {
      hotspots.push({
        criterion_id: cid,
        fail_rate: blindRuns.length > 0 ? Number((info.count / blindRuns.length).toFixed(4)) : 0,
        observed_samples: info.samples,
      });
    }
  }

  if (reasonText) {
    actionItems.unshift(reasonText);
  }

  if (exceedsFeedbackTarget && authorFeedback) {
    actionItems.push(`本题两份真实盲答均分 ${authorFeedback.blind_score_summary.mean_score_100}，超过本批次单题观察上限 ${target}（含等号）；按回执区分专业判断、题面提示及重复计分。`);
  }
  if (isTooEasy || exceedsFeedbackTarget) {
    actionItems.push(
      '去剧透收紧公开题面（06 具体要求）：对照 notes.both_passed_criteria 剥离公开题面中喂给作答者的内部 Excel 工作表名蓝图、分步核查操作清单、卷内异常坐标/异常样本序号/参数破题配方及 --perturb 扰动测试输入值（仅保留核心待决目标、必交文件路径、可识别性边界与公开基准参数假设；细则按专业功能结论判分，严禁靠隐瞒协议或复合捆绑制造伪难）。',
    );
  } else if (
    authorFeedback &&
    authorFeedback.blind_score_summary.mean_score_100 < (ctx.policy?.max_mean_score ?? 80)
  ) {
    actionItems.push(
      `保住零剧透公开题面边界：当前阶段二双盲均分 ${authorFeedback.blind_score_summary.mean_score_100} 已低于上限 ${ctx.policy?.max_mean_score ?? 80}，返修阶段一问题时严守归层隔离，仅在《参考结果》与《如何验证成功.md》内修正，严禁把质检清单、工作表名或异常线索新增抄入公开题面（06 具体要求）。`,
    );
  }
  if (authorFeedback) {
    actionItems.push('对照 notes 中的两份盲答原分、共同得分项、共同失分项(both_failed_criteria)和独立参考审查，逐项核实：若两异构盲测在某共同失分项得出一致的有据实务结论而与细则相反，必须排查题面未声明假设、转写件/掩码越界锁死或复合捆绑压分。');
  }
  return {
    schema_version: 'custom_repair_eval_v1',
    ...(authorFeedback ? { notes: JSON.stringify(authorFeedback) } : {}),
    verdict: (isTooEasy || exceedsFeedbackTarget) && (onlyRubricOrRefIssue || anyStage1Failed)
      ? 'needs_prompt_and_grader_patch'
      : onlyRubricOrRefIssue
      ? 'needs_grader_patch'
      : isTooEasy || exceedsFeedbackTarget
        ? 'too_easy_tighten'
        : 'needs_prompt_and_grader_patch',
    recommended_scope: 'incremental_question_patch',
    failed_criteria_hotspots: hotspots.slice(0, 15),
    action_items: actionItems,
    generated_at: new Date().toISOString(),
    updated_by: 'auto_diagnostic',
  };
}
