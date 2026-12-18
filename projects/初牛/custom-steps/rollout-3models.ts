/**
 * 职责：初牛（Chuniu）出题后第 2 道定制步骤（`chuniu_l4_rollout_3models`，`agent` 通道，每次子运行固定占 1 个槽位）：
 *       全面采用本机 ChatGPT 套餐 Codex CLI 内核级 `distill_role` 隔离沙盒开箱即跑，无需外部私有 API Key：
 *       - `formal_3models`（默认正式 L4 三模型并发实跑：`gpt-6.2-sol` + `gpt-6.3-astra`（medium） + `gpt-6-sol` 共 3 路独立作答 + `gpt-5.6-sol` 独立第四模型 Judge）；
 *       - `sample_2models`（双模型 2 路快速抽测：`gpt-6.2-sol` + `gpt-6-sol`）；
 *       - `pilot_1model`（单模型 1 路快速摸底：`gpt-6-sol`）；
 *       具备任一模型得分率 `> 60 分` 或触发防 Hack 红线时立即自动早停撤单（`early_stop_failed`）、`inflightStagedDirs` 并发防撞、`regrade_only` 零模型调用秒级重评，以及对标 ALE 的【同值全灭熔断告警】与 `100%` 全灭判据精准诊断。
 * 主要公开入口：`resolveChuniuRolloutPolicy()`、`planChuniuRolloutSubRuns()`、`executeChuniuRolloutSubRun()`、`buildChuniuRolloutRepairEvaluation()`。
 */
import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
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
import { assembleHarborTaskPackage, resolveChuniuTaskIdFromDraft } from '../scripts/delivery';
import { CHUNIU_MODEL_B, defaultChuniuRolloutEffort } from '../scripts/contracts';
import { executeSingleHarborRollout, regradeSavedHarborRun } from '../scripts/rollout-runner';

export interface ChuniuModelSlotSpec {
  sub_run_key: string;
  model: string;
  harness: 'codex' | 'agy' | 'cc_harness' | 'custom_cmd';
  reasoning_effort?: string;
}

export interface ChuniuRolloutPolicy {
  preset: 'formal_3models' | 'sample_2models' | 'pilot_1model' | 'custom';
  model_slots: ChuniuModelSlotSpec[];
  judge_model: string | null;
  max_score_100: number;
  min_avg_minutes: number | null;
  min_avg_steps: number | null;
  min_each_turns_or_minutes: number | null;
  min_each_uncached_input_tokens: number | null;
  timeout_minutes: number;
  regrade_only: boolean;
}

function finiteOrNull(val: unknown): number | null {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

export function resolveChuniuRolloutPolicy(options?: Record<string, unknown>): ChuniuRolloutPolicy {
  const rawPreset = typeof options?.preset === 'string' ? options.preset : undefined;
  const preset: ChuniuRolloutPolicy['preset'] =
    rawPreset === 'pilot_1model' || rawPreset === 'sample_2models'
      ? rawPreset
      : Array.isArray(options?.model_slots) && options.model_slots.length > 0
        ? 'custom'
        : 'formal_3models';

  const effortOverride = typeof options?.reasoning_effort === 'string' ? options.reasoning_effort.trim() : '';
  const effortFor = (model: string) => effortOverride || defaultChuniuRolloutEffort(model);

  let modelSlots: ChuniuModelSlotSpec[];
  if (Array.isArray(options?.model_slots) && options.model_slots.length > 0) {
    modelSlots = options.model_slots.map((raw: any, idx: number) => {
      const rawModel = String(raw?.model || 'gpt-5.6-sol');
      const inferredAgy = rawModel.startsWith('agy:');
      return {
        sub_run_key: String(raw?.sub_run_key || `trial_model_${idx + 1}`),
        model: inferredAgy ? rawModel.slice(4) : rawModel,
        harness:
          raw?.harness === 'agy' || raw?.harness === 'cc_harness' || raw?.harness === 'custom_cmd'
            ? raw.harness
            : inferredAgy
              ? 'agy'
              : 'codex',
        reasoning_effort: typeof raw?.reasoning_effort === 'string' ? raw.reasoning_effort : effortFor(rawModel),
      };
    });
  } else if (preset === 'pilot_1model') {
    const model = typeof options?.pilot_model === 'string' && options.pilot_model.trim() ? options.pilot_model.trim() : 'gpt-6-sol';
    modelSlots = [
      {
        sub_run_key: 'pilot_codex_01',
        model,
        harness: 'codex',
        reasoning_effort: effortFor(model),
      },
    ];
  } else if (preset === 'sample_2models') {
    const model1 = typeof options?.model_1 === 'string' && options.model_1.trim() ? options.model_1.trim() : 'gpt-6.2-sol';
    const model2 = typeof options?.model_2 === 'string' && options.model_2.trim() ? options.model_2.trim() : 'gpt-6-sol';
    modelSlots = [
      { sub_run_key: 'sample_01_codex_a', model: model1, harness: 'codex', reasoning_effort: effortFor(model1) },
      { sub_run_key: 'sample_02_codex_b', model: model2, harness: 'codex', reasoning_effort: effortFor(model2) },
    ];
  } else {
    // 默认正式 L4 三模型并发实跑：采用 gpt-6.2-sol + gpt-6.3-astra medium + gpt-6-sol 三模型作答，将第四模型 gpt-5.6-sol 保留给独立 Judge 评判
    const model1 = typeof options?.model_1 === 'string' && options.model_1.trim() ? options.model_1.trim() : 'gpt-6.2-sol';
    const model2 = typeof options?.model_2 === 'string' && options.model_2.trim() ? options.model_2.trim() : CHUNIU_MODEL_B.model;
    const model3 = typeof options?.model_3 === 'string' && options.model_3.trim() ? options.model_3.trim() : 'gpt-6-sol';
    modelSlots = [
      { sub_run_key: 'trial_01_codex_a', model: model1, harness: 'codex', reasoning_effort: effortFor(model1) },
      { sub_run_key: 'trial_02_codex_b', model: model2, harness: 'codex', reasoning_effort: effortFor(model2) },
      { sub_run_key: 'trial_03_codex_c', model: model3, harness: 'codex', reasoning_effort: effortFor(model3) },
    ];
  }

  const maxScoreRaw = finiteOrNull(options?.max_score_100);
  const maxScore100 = maxScoreRaw !== null ? Math.max(0, Math.min(100, maxScoreRaw)) : 60.0;
  const timeoutRaw = finiteOrNull(options?.timeout_minutes);
  const minAvgMinutes = finiteOrNull(options?.min_avg_minutes);
  const minAvgSteps = finiteOrNull(options?.min_avg_steps);
  const hasLegacyAvgOverride = minAvgMinutes !== null || minAvgSteps !== null;
  const strictL4Disabled = options?.strict_l4_gates === false;
  const explicitEachTurnsOrMin = finiteOrNull(options?.min_each_turns_or_minutes);
  const explicitEachUncached = finiteOrNull(options?.min_each_uncached_input_tokens);

  const defaultStrictFormal = preset === 'formal_3models' && !strictL4Disabled && !hasLegacyAvgOverride;
  const explicitNoTimeout =
    options?.no_timeout === true ||
    options?.timeout_ms === 0 ||
    options?.timeout_ms === null ||
    options?.timeout_minutes === 0 ||
    options?.timeout_minutes === null;
  const timeoutMsRaw = finiteOrNull(options?.timeout_ms);
  const resolvedTimeoutMinutes = explicitNoTimeout
    ? 0
    : timeoutMsRaw !== null && timeoutMsRaw > 0
      ? Math.max(1, Math.ceil(timeoutMsRaw / 60_000))
      : timeoutRaw !== null
        ? Math.max(1, Math.min(1440, Math.trunc(timeoutRaw)))
        : 75;

  return {
    preset,
    model_slots: modelSlots,
    judge_model:
      typeof options?.judge_model === 'string' && options.judge_model.trim()
        ? options.judge_model.trim()
        : preset === 'formal_3models'
          ? 'gpt-5.6-sol'
          : null,
    max_score_100: maxScore100,
    min_avg_minutes: minAvgMinutes,
    min_avg_steps: minAvgSteps,
    min_each_turns_or_minutes: explicitEachTurnsOrMin !== null ? explicitEachTurnsOrMin : defaultStrictFormal ? 30 : null,
    min_each_uncached_input_tokens: explicitEachUncached !== null ? explicitEachUncached : defaultStrictFormal ? 262_144 : null,
    timeout_minutes: resolvedTimeoutMinutes,
    regrade_only: options?.regrade_only === true,
  };
}

export function planChuniuRolloutSubRuns(ctx: SubRunPlanContext): SubRunDecision {
  const policy = resolveChuniuRolloutPolicy(ctx.options);
  const relevant = ctx.sub_runs.filter((r) => r.status !== 'skipped' && r.status !== 'cancelled');
  const byKey = new Map<string, RecordedSubRun>();
  for (const sr of relevant) {
    byKey.set(sr.sub_run_key, sr);
  }

  // 1. 基建/登录异常立即早停撤单（忽略因同组其他路触发业务早停而被联动取消的伴随子任务，优先保留真实业务失败原因）
  const infraFailed = relevant.find(
    (s) => s.status === 'failed' && !String(s.error || '').includes('同组早停联动取消'),
  );
  if (infraFailed) {
    const reason = `实跑子任务 ${infraFailed.sub_run_key} 执行或环境故障: ${infraFailed.error || 'unknown error'}`;
    return {
      action: 'early_stop_failed',
      reason,
      progress_label: `子任务 ${infraFailed.sub_run_key} 故障中止`,
      cancel_waiting_sub_runs: true,
      summary: { preset: policy.preset, failed_sub_run: infraFailed.sub_run_key },
      repair_evaluation: buildChuniuRolloutRepairEvaluation({ sub_runs: relevant, reason, policy }) ?? undefined,
    };
  }

  const finishedRuns = policy.model_slots
    .map((slot) => byKey.get(slot.sub_run_key))
    .filter((r): r is RecordedSubRun => Boolean(r && r.status === 'succeeded'));
  const hasRunningSlot = policy.model_slots.some((slot) => byKey.get(slot.sub_run_key)?.status === 'running');
  const hasActiveSlot = policy.model_slots.some((slot) => {
    const st = byKey.get(slot.sub_run_key)?.status;
    return st === 'waiting' || st === 'running';
  });
  const coAbortedRun = relevant.find(
    (s) => s.status === 'failed' && String(s.error || '').includes('同组早停联动取消'),
  );

  // 2. 防 Hack 轨迹红线检查
  const hackRun = finishedRuns.find((r) => r.result?.anti_hack_passed === false);
  if (hackRun) {
    const hackIssues = Array.isArray(hackRun.result?.anti_hack_issues) ? hackRun.result!.anti_hack_issues.join('；') : '轨迹异常';
    const reason = `子任务 ${hackRun.sub_run_key} 未通过轨迹防 Hack 审计：${hackIssues}`;
    return {
      action: 'early_stop_failed',
      reason,
      progress_label: `轨迹审计拦截（${hackRun.sub_run_key}）`,
      cancel_waiting_sub_runs: true,
      summary: { preset: policy.preset, hack_blocked_sub_run: hackRun.sub_run_key },
      repair_evaluation: buildChuniuRolloutRepairEvaluation({ sub_runs: relevant, reason, policy }) ?? undefined,
    };
  }

  // 3. 检查已完成子任务是否存在任一模型得分率 > 60 分（触发一票早停取消剩余等待槽位）
  for (const done of finishedRuns) {
    if (done.result?.missing_saved_artifacts === true) continue;
    const score100 = Number(done.result?.score_100 ?? NaN);
    if (Number.isFinite(score100) && score100 > policy.max_score_100 + 1e-6) {
      const reason = `模型 ${done.result?.model || done.sub_run_key} 得分率 ${score100.toFixed(2)} 分 > ${policy.max_score_100} 分验收上限，自动早停撤单`;
      return {
        action: 'early_stop_failed',
        reason,
        progress_label: `超分早停（${score100.toFixed(1)} > ${policy.max_score_100}）`,
        cancel_waiting_sub_runs: true,
        summary: {
          preset: policy.preset,
          completed_count: finishedRuns.length,
          total_required: policy.model_slots.length,
          exceeded_sub_run: done.sub_run_key,
          exceeded_score_100: score100,
        },
        repair_evaluation: buildChuniuRolloutRepairEvaluation({ sub_runs: relevant, reason, policy }) ?? undefined,
      };
    }
  }

  const evaluateSingleRunHardGateShortfall = (done: RecordedSubRun): string | null => {
    if (done.result?.missing_saved_artifacts === true) return null;
    if (policy.preset === 'formal_3models') {
      const execStatus =
        typeof done.result?.exec_status === 'string'
          ? done.result.exec_status
          : typeof done.result?.status === 'string'
            ? done.result.status
            : undefined;
      if (execStatus && execStatus !== 'completed') {
        return `单模型执行未正常完赛：${done.result?.model || done.sub_run_key} 运行状态为 ${execStatus}（非 completed），无法通过离线重评挽救`;
      }
      const artifactsCount =
        typeof done.result?.collected_artifacts_count === 'number'
          ? done.result.collected_artifacts_count
          : Array.isArray(done.result?.collected_artifacts)
            ? done.result.collected_artifacts.length
            : undefined;
      if (artifactsCount === 0) {
        return `单模型未产出有效交付物：${done.result?.model || done.sub_run_key} collected_artifacts 为空（0 个文件），无法通过离线重评挽救`;
      }
    }
    const modelTurns = Number(done.result?.model_turns ?? done.result?.rollout_steps ?? 0);
    const durationMin = Number(done.result?.rollout_duration_minutes ?? 0);
    if (
      policy.min_each_turns_or_minutes !== null &&
      modelTurns + 1e-6 < policy.min_each_turns_or_minutes &&
      durationMin + 1e-6 < policy.min_each_turns_or_minutes
    ) {
      return `单模型单次硬门槛未满足：${done.result?.model || done.sub_run_key} 真实模型调用 ${modelTurns} 轮 (< ${policy.min_each_turns_or_minutes} 轮) 且耗时 ${durationMin.toFixed(2)} min (< ${policy.min_each_turns_or_minutes} min)`;
    }
    if (policy.min_each_uncached_input_tokens !== null) {
      const rawUncached = done.result?.uncached_input_tokens;
      const isCodexHarness = (done.result?.harness ?? done.config?.harness ?? 'codex') === 'codex';
      if (typeof rawUncached === 'number' && rawUncached < policy.min_each_uncached_input_tokens) {
        return `256K Context 门槛未满足：${done.result?.model || done.sub_run_key} 累计未缓存输入 ${rawUncached} tokens < ${policy.min_each_uncached_input_tokens} tokens`;
      }
      if (rawUncached === null && isCodexHarness && done.result?.total_tokens !== undefined) {
        return `256K Context 门槛缺少证明：${done.result?.model || done.sub_run_key} 未采集到逐次非缓存输入 Token 记录`;
      }
      const rawPeakInput = done.result?.peak_call_input_tokens;
      if (isCodexHarness && typeof rawPeakInput === 'number' && rawPeakInput < policy.min_each_uncached_input_tokens) {
        return `256K 峰值上下文门槛未满足（peak_call_input_tokens < ${policy.min_each_uncached_input_tokens}）：${done.result?.model || done.sub_run_key} 单次请求输入峰值 ${rawPeakInput} tokens < ${policy.min_each_uncached_input_tokens} tokens`;
      }
      if (
        isCodexHarness &&
        done.result?.total_tokens !== undefined &&
        'peak_call_input_tokens' in (done.result ?? {}) &&
        done.result?.peak_call_input_tokens === null
      ) {
        return `256K 峰值上下文门槛缺少证明：未采集到单次请求实际输入峰值 (peak_call_input_tokens=null)`;
      }
      const rawCtxWin = done.result?.model_context_window;
      if (isCodexHarness && typeof rawCtxWin === 'number' && rawCtxWin < 262_144) {
        return `256K Context 窗口容量未满足：${done.result?.model || done.sub_run_key} model_context_window=${rawCtxWin} < 262144`;
      }
    }
    return null;
  };

  // 3b. 在途早停：若尚有其他槽位未完成，但已完成槽位已命中不可重评硬伤、跌破单次轮次/时长或 256K 硬门槛，立即早停省去无效等待
  if (finishedRuns.length < policy.model_slots.length) {
    for (const done of finishedRuns) {
      const shortfall = evaluateSingleRunHardGateShortfall(done);
      if (shortfall) {
        const modelTurns = Number(done.result?.model_turns ?? done.result?.rollout_steps ?? 0);
        const durationMin = Number(done.result?.rollout_duration_minutes ?? 0);
        return {
          action: 'early_stop_failed',
          reason: shortfall,
          progress_label: shortfall.startsWith('256K 峰值')
            ? `峰值Token不足（${done.sub_run_key}）`
            : shortfall.startsWith('256K')
              ? `未缓存Token不足（${done.sub_run_key}）`
              : shortfall.startsWith('单模型执行未正常完赛') || shortfall.startsWith('单模型未产出有效交付物')
                ? `不可重评硬伤早停（${done.sub_run_key}）`
                : `单次轮次/时长不足（${modelTurns}轮/${durationMin.toFixed(1)}m）`,
          cancel_waiting_sub_runs: true,
          summary: {
            preset: policy.preset,
            failed_sub_run: done.sub_run_key,
            exec_status: done.result?.exec_status ?? done.result?.status ?? null,
            collected_artifacts_count: done.result?.collected_artifacts_count ?? null,
            model_turns: modelTurns,
            duration_minutes: durationMin,
            uncached_input_tokens: done.result?.uncached_input_tokens ?? null,
            peak_call_input_tokens: done.result?.peak_call_input_tokens ?? null,
          },
          repair_evaluation: buildChuniuRolloutRepairEvaluation({ sub_runs: relevant, reason: shortfall, policy }) ?? undefined,
        };
      }
    }
  }

  // 3c. 伴随早停收束：前置未命中更具体的已完赛超分/防Hack/硬门槛失败，且无运行中槽位（含 !hasActiveSlot 或仅剩未启动排队槽位）而未凑齐所需槽位时，若存在同组早停联动取消则优先返回 early_stop_failed
  if (finishedRuns.length < policy.model_slots.length && (!hasActiveSlot || !hasRunningSlot) && coAbortedRun) {
    const reason = String(coAbortedRun.error || '同组早停联动取消');
    return {
      action: 'early_stop_failed',
      reason,
      progress_label: '同组早停联动取消',
      cancel_waiting_sub_runs: true,
      summary: {
        preset: policy.preset,
        completed_count: finishedRuns.length,
        total_required: policy.model_slots.length,
        aborted_sub_run: coAbortedRun.sub_run_key,
      },
      repair_evaluation: buildChuniuRolloutRepairEvaluation({ sub_runs: relevant, reason, policy }) ?? undefined,
    };
  }

  // 4. 规划尚未入队的模型槽位
  const missingSpecs: PlannedSubRunSpec[] = [];
  for (const slot of policy.model_slots) {
    if (!byKey.has(slot.sub_run_key)) {
      missingSpecs.push({
        sub_run_key: slot.sub_run_key,
        config: {
          preset: policy.preset,
          model: slot.model,
          harness: slot.harness,
          ...(slot.reasoning_effort ? { reasoning_effort: slot.reasoning_effort } : {}),
          ...(ctx.options?.group_epoch !== undefined ? { group_epoch: ctx.options.group_epoch } : {}),
          judge_model: policy.judge_model,
          max_score_100: policy.max_score_100,
          min_each_turns_or_minutes: policy.min_each_turns_or_minutes,
          min_each_uncached_input_tokens: policy.min_each_uncached_input_tokens,
          timeout_minutes: policy.timeout_minutes,
          regrade_only: policy.regrade_only,
        },
      });
    }
  }

  if (missingSpecs.length > 0 && !coAbortedRun) {
    const planEpoch = String(ctx.options?.group_epoch ?? 'default');
    rolloutAbortCoordinator.resetGroup(`${ctx.workflow_id}:${ctx.source_digest}:${planEpoch}`);
    rolloutAbortCoordinator.resetGroup(`${ctx.workflow_id}:${ctx.source_digest}`);
    return {
      action: 'enqueue',
      next_sub_runs: missingSpecs,
      progress_label: `已规划 ${policy.model_slots.length} 路本机隔离实跑（已完成 ${finishedRuns.length}/${policy.model_slots.length}）`,
      summary: {
        preset: policy.preset,
        total_required: policy.model_slots.length,
        completed_count: finishedRuns.length,
      },
    };
  }

  // 5. 仍有运行/排队中的子任务则等待
  const activeCount = policy.model_slots.filter((slot) => {
    const st = byKey.get(slot.sub_run_key)?.status;
    return st === 'waiting' || st === 'running';
  }).length;
  if (hasActiveSlot || activeCount > 0) {
    return {
      action: 'wait',
      progress_label: `本机隔离实跑进行中（已完成 ${finishedRuns.length}/${policy.model_slots.length}，在途 ${activeCount} 路）`,
      summary: {
        preset: policy.preset,
        total_required: policy.model_slots.length,
        completed_count: finishedRuns.length,
        active_count: activeCount,
      },
    };
  }

  // 6. 无在途槽位但有效运行未凑齐：仅在 regrade_only 或显式 missing_saved_artifacts 时报缺失已存产物，否则如实报取消/未完成
  const hasMissingSavedArtifacts = finishedRuns.some((r) => r.result?.missing_saved_artifacts === true);
  const validScoredRuns = finishedRuns.filter((r) => r.result?.missing_saved_artifacts !== true);
  if (validScoredRuns.length < policy.model_slots.length) {
    const isMissingArtifacts = policy.regrade_only === true || hasMissingSavedArtifacts;
    const cancelledRun = ctx.sub_runs.find((r) => r.status === 'cancelled');
    const reason = isMissingArtifacts
      ? `离线重评仅找到 ${validScoredRuns.length}/${policy.model_slots.length} 条已保存产物，请先补跑完整实跑`
      : `实跑未完成全部槽位（已完成 ${validScoredRuns.length}/${policy.model_slots.length}${cancelledRun?.error ? `，存在取消记录：${cancelledRun.error}` : '，部分槽位被取消或未完成'}）`;
    return {
      action: 'failed',
      reason,
      progress_label: isMissingArtifacts
        ? `缺少已存产物（${validScoredRuns.length}/${policy.model_slots.length}）`
        : `实跑未完成（${validScoredRuns.length}/${policy.model_slots.length}）`,
      summary: { preset: policy.preset, valid_runs: validScoredRuns.length, total_required: policy.model_slots.length },
      repair_evaluation: buildChuniuRolloutRepairEvaluation({ sub_runs: relevant, reason, policy }) ?? undefined,
    };
  }

  // 7. 核验是否触发“同值全灭”判分器误杀熔断（对标 ALE：>=3 路全军覆没且产出完全一致同一非空观察值，或全部模型 0 分）
  const unanimousIds = detectUnanimousSameObservationCriteria(validScoredRuns);
  const scores = validScoredRuns.map((r) => Number(r.result?.score_100 ?? 0));
  const maxObservedScore = scores.length ? Math.max(...scores) : 0;
  if (unanimousIds.length > 0 && maxObservedScore <= 5.0) {
    const reason = `全部模型得分异常偏低（最高 ${maxObservedScore.toFixed(1)} 分）且判据 [${unanimousIds.join(', ')}] 出现 ≥3 路同值全灭，触发防误杀熔断`;
    return {
      action: 'failed',
      reason,
      progress_label: `防误杀熔断（同值全灭：${unanimousIds.join(', ')}）`,
      summary: { preset: policy.preset, unanimous_same_observation_ids: unanimousIds, max_score_100: maxObservedScore },
      repair_evaluation: buildChuniuRolloutRepairEvaluation({ sub_runs: validScoredRuns, reason, policy }) ?? undefined,
    };
  }

  // 8. 核验单模型单次硬门槛及可选均值阈值
  const durations = validScoredRuns.map((r) => Number(r.result?.rollout_duration_minutes ?? 0));
  const steps = validScoredRuns.map((r) => Number(r.result?.model_turns ?? r.result?.rollout_steps ?? 0));
  const avgDuration = durations.length ? Number((durations.reduce((a, b) => a + b, 0) / durations.length).toFixed(2)) : 0;
  const avgSteps = steps.length ? Number((steps.reduce((a, b) => a + b, 0) / durations.length).toFixed(2)) : 0;

  const thresholdFailures: string[] = [];
  for (const done of validScoredRuns) {
    const s100 = Number(done.result?.score_100 ?? NaN);
    if (policy.preset === 'formal_3models' && (!Number.isFinite(s100) || s100 <= 0)) {
      thresholdFailures.push(
        `单模型零分拦截：${done.result?.model || done.sub_run_key} 得分为 ${Number.isFinite(s100) ? s100.toFixed(2) : '未知'} 分（买方要求 0 < score_100 <= ${policy.max_score_100}）`,
      );
    }
    const shortfall = evaluateSingleRunHardGateShortfall(done);
    if (shortfall) thresholdFailures.push(shortfall);
  }
  if (policy.min_avg_minutes !== null && avgDuration + 1e-6 < policy.min_avg_minutes) {
    thresholdFailures.push(`平均 rollout 时长 ${avgDuration} min < 订单要求 ${policy.min_avg_minutes} min`);
  }
  if (policy.min_avg_steps !== null && avgSteps + 1e-6 < policy.min_avg_steps) {
    thresholdFailures.push(`平均 rollout 轮次 ${avgSteps} step < 订单要求 ${policy.min_avg_steps} step`);
  }

  const summary = {
    preset: policy.preset,
    qualification_status: policy.preset === 'formal_3models' && policy.model_slots.length >= 3 ? 'formal_l4_qualified' : 'sampling_qualified',
    total_runs: validScoredRuns.length,
    max_score_100: maxObservedScore,
    ...(unanimousIds.length > 0 ? { unanimous_same_observation_warnings: unanimousIds } : {}),
    scores_by_run: validScoredRuns.map((r) => ({
      sub_run_key: r.sub_run_key,
      model: r.result?.model,
      score_100: r.result?.score_100,
      duration_min: r.result?.rollout_duration_minutes,
      steps: r.result?.model_turns ?? r.result?.rollout_steps,
      tool_calls: r.result?.tool_calls ?? null,
      uncached_input_tokens: r.result?.uncached_input_tokens ?? null,
      peak_call_input_tokens: r.result?.peak_call_input_tokens ?? null,
      model_context_window: r.result?.model_context_window ?? null,
      total_tokens: r.result?.total_tokens ?? null,
    })),
    avg_rollout_minutes: avgDuration,
    avg_rollout_steps: avgSteps,
  };

  if (thresholdFailures.length > 0) {
    const reason = thresholdFailures.join('；');
    return {
      action: 'failed',
      reason,
      progress_label: `时长/轮次未达标（均值 ${avgDuration}m / ${avgSteps}步）`,
      summary,
      repair_evaluation: buildChuniuRolloutRepairEvaluation({ sub_runs: validScoredRuns, reason, policy }) ?? undefined,
    };
  }

  return {
    action: 'succeeded',
    cancel_waiting_sub_runs: true,
    progress_label: `实跑达标（最高 ${maxObservedScore.toFixed(1)} 分 ≤ ${policy.max_score_100}，均值 ${avgDuration}m / ${avgSteps}步）`,
    summary,
  };
}

function detectUnanimousSameObservationCriteria(runs: ReadonlyArray<RecordedSubRun>): string[] {
  if (runs.length < 3) return [];
  const obsByCriterion = new Map<string, { count: number; samples: string[] }>();
  for (const run of runs) {
    const failedItems = Array.isArray(run.result?.failed_items) ? (run.result!.failed_items as any[]) : [];
    for (const fi of failedItems) {
      const cid = String(fi?.criterion_id || 'unknown');
      const cur = obsByCriterion.get(cid) ?? { count: 0, samples: [] };
      cur.count += 1;
      if (fi?.observed !== undefined && fi?.observed !== null && fi?.observed !== '' && fi?.observed !== 'missing') {
        cur.samples.push(JSON.stringify(fi.observed));
      }
      obsByCriterion.set(cid, cur);
    }
  }
  const hitIds: string[] = [];
  for (const [cid, info] of obsByCriterion.entries()) {
    if (info.count === runs.length && info.samples.length >= 3 && new Set(info.samples).size === 1) {
      hitIds.push(cid);
    }
  }
  return hitIds;
}

const chuniuStagedDirResolver = createCagedStagedDirResolver();
const rolloutAbortCoordinator = createInFlightGroupAbortCoordinator({
  abortedTtlMs: 30_000,
  maxEntries: 128,
});

function getActiveAbortedRolloutReason(groupKey: string): string | null {
  return rolloutAbortCoordinator.getAbortedReason(groupKey);
}

export function triggerInFlightGroupEarlyAbort(
  groupKey: string,
  reason: string,
  excludeController?: AbortController,
): number {
  return rolloutAbortCoordinator.triggerAbort(groupKey, reason, excludeController);
}

async function resolveStagedChuniuTaskDir(ctx: IsolatedRunContext): Promise<string> {
  const { taskId, chuniuPkg } = resolveChuniuTaskIdFromDraft(ctx.question_draft, ctx.workflow_id);
  const expectedInstr = String((ctx.question_draft as any)?.question || chuniuPkg?.instruction_md || '');

  return chuniuStagedDirResolver.resolve({
    projectWorkflowDir: ctx.project_workflow_dir,
    workflowId: ctx.workflow_id,
    sourceDigest: ctx.source_digest,
    expectedTaskId: taskId,
    expectedInstruction: expectedInstr,
    isCandidateReady: (candidate) =>
      existsSync(join(candidate, 'task.json')) && existsSync(join(candidate, 'tests', 'test.sh')),
    materialize: async (stagedRoot) => {
      const assembled = await assembleHarborTaskPackage({
        draft: ctx.question_draft,
        attachments: ctx.attachments,
        outputParentDir: stagedRoot,
        workflowId: ctx.workflow_id,
        executeCalibration: false,
      });
      return { taskId: assembled.taskId, taskDir: assembled.taskDir };
    },
  });
}

export async function executeChuniuRolloutSubRun(ctx: IsolatedRunContext): Promise<Record<string, unknown>> {
  const stagedTaskDir = await resolveStagedChuniuTaskDir(ctx);
  const regradeOnly = ctx.run_config?.regrade_only === true;
  const judgeModel =
    typeof ctx.run_config?.judge_model === 'string' && ctx.run_config.judge_model.trim()
      ? ctx.run_config.judge_model.trim()
      : undefined;
  const model = String(ctx.run_config?.model || 'gpt-5.6-sol');

  if (regradeOnly) {
    const savedArtifactsDir = join(stagedTaskDir, 'runs', ctx.sub_run_key, 'artifacts');
    if (!existsSync(savedArtifactsDir)) {
      return {
        passed: true,
        regraded: true,
        missing_saved_artifacts: true,
        sub_run_key: ctx.sub_run_key,
        model,
        score_100: null,
        normalized_score: null,
        failed_items: [],
      };
    }
    const regradePolicy = resolveChuniuRolloutPolicy(ctx.run_config);
    const maxScoreRegrade = finiteOrNull(ctx.run_config?.max_score_100) ?? regradePolicy.max_score_100;
    const enforceRegradeHardGates =
      typeof ctx.run_config?.enforce_l4_hard_gates === 'boolean'
        ? ctx.run_config.enforce_l4_hard_gates
        : regradePolicy.preset === 'formal_3models' &&
          (regradePolicy.min_each_turns_or_minutes !== null || regradePolicy.min_each_uncached_input_tokens !== null);
    const outcome = await regradeSavedHarborRun(
      stagedTaskDir,
      ctx.sub_run_key,
      judgeModel ?? regradePolicy.judge_model ?? undefined,
      ctx.signal,
      maxScoreRegrade,
      {
        enforceL4HardGates: enforceRegradeHardGates,
        minEachTurnsOrMinutes: regradePolicy.min_each_turns_or_minutes,
        minEachUncachedInputTokens: regradePolicy.min_each_uncached_input_tokens,
      },
    );
    return {
      passed: true,
      ...outcome,
      peak_call_input_tokens: outcome.peak_call_input_tokens ?? null,
      exec_status: outcome.status,
      collected_artifacts_count: outcome.collected_artifacts.length,
      regraded: true,
    };
  }

  const harness =
    ctx.run_config?.harness === 'agy' || ctx.run_config?.harness === 'cc_harness' || ctx.run_config?.harness === 'custom_cmd'
      ? ctx.run_config.harness
      : 'codex';
  const reasoningEffort = typeof ctx.run_config?.reasoning_effort === 'string' ? ctx.run_config.reasoning_effort : defaultChuniuRolloutEffort(model);
  const timeoutMinutes = typeof ctx.run_config?.timeout_minutes === 'number' ? ctx.run_config.timeout_minutes : 45;
  const customCommand = Array.isArray(ctx.run_config?.custom_command)
    ? ctx.run_config.custom_command.map(String)
    : undefined;

  const presetStr = String(ctx.run_config?.preset || 'formal_3models');
  const maxScoreCfg = finiteOrNull(ctx.run_config?.max_score_100) ?? 60.0;
  const minTurnsOrMinCfg = finiteOrNull(ctx.run_config?.min_each_turns_or_minutes);
  const minUncachedCfg = finiteOrNull(ctx.run_config?.min_each_uncached_input_tokens);
  const enforceL4HardGates = presetStr === 'formal_3models' && (minTurnsOrMinCfg !== null || minUncachedCfg !== null);
  const allowShortDataRoom = ctx.run_config?.allow_short_data_room === true;

  const groupKey = `${ctx.workflow_id}:${ctx.source_digest}:${String(ctx.run_config?.group_epoch ?? 'default')}`;
  const priorAbortReason = getActiveAbortedRolloutReason(groupKey) ?? (ctx.run_config?.group_epoch === undefined ? getActiveAbortedRolloutReason(`${ctx.workflow_id}:${ctx.source_digest}`) : null);
  if (priorAbortReason) {
    throw new Error(`同组早停联动取消：${priorAbortReason}`);
  }

  const { controller: subAbort, release: releaseSubAbort } = rolloutAbortCoordinator.attachController(
    groupKey,
    ctx.signal,
  );

  let outcome: Awaited<ReturnType<typeof executeSingleHarborRollout>>;
  try {
    outcome = await executeSingleHarborRollout({
      taskDir: stagedTaskDir,
      runId: ctx.sub_run_key,
      model,
      harness,
      reasoningEffort,
      judgeModel,
      timeoutMinutes,
      enforceL4HardGates,
      allowShortDataRoom,
      maxScore100: maxScoreCfg,
      ...(customCommand ? { customCommand } : {}),
      signal: subAbort.signal,
    });

    // 一旦本路命中防Hack红线、不可重评硬伤（非completed或空产物）、超分或单次硬门槛不足，立即联动中止同组在途兄弟进程；
    // 红线保护：若正常完赛且产出了非空交付物、硬门槛达标，仅 score_100 <= 0 时绝不在途强杀其余槽位，完整保留 3 路轨迹供 regrade_only 秒级重评。
    const isCodexHarness = harness === 'codex';
    if (outcome.anti_hack_passed === false) {
      triggerInFlightGroupEarlyAbort(groupKey, `${ctx.sub_run_key} 防跳读拦截`, subAbort);
    } else if (presetStr === 'formal_3models' && outcome.status !== 'completed') {
      triggerInFlightGroupEarlyAbort(groupKey, `${ctx.sub_run_key} 运行未正常完赛(status=${outcome.status})`, subAbort);
    } else if (presetStr === 'formal_3models' && outcome.collected_artifacts.length === 0) {
      triggerInFlightGroupEarlyAbort(groupKey, `${ctx.sub_run_key} 未产出任何声明交付物(collected_artifacts=0)`, subAbort);
    } else if (Number.isFinite(outcome.score_100) && outcome.score_100 > maxScoreCfg + 1e-6) {
      triggerInFlightGroupEarlyAbort(groupKey, `${ctx.sub_run_key} 得分 ${outcome.score_100.toFixed(2)} > ${maxScoreCfg}`, subAbort);
    } else if (
      minTurnsOrMinCfg !== null &&
      outcome.model_turns + 1e-6 < minTurnsOrMinCfg &&
      outcome.rollout_duration_minutes + 1e-6 < minTurnsOrMinCfg
    ) {
      triggerInFlightGroupEarlyAbort(groupKey, `${ctx.sub_run_key} 轮次/时长未达 ${minTurnsOrMinCfg}`, subAbort);
    } else if (
      minUncachedCfg !== null &&
      typeof outcome.uncached_input_tokens === 'number' &&
      outcome.uncached_input_tokens < minUncachedCfg
    ) {
      triggerInFlightGroupEarlyAbort(
        groupKey,
        `${ctx.sub_run_key} 未缓存Token ${outcome.uncached_input_tokens} < ${minUncachedCfg}`,
        subAbort,
      );
    } else if (
      minUncachedCfg !== null &&
      isCodexHarness &&
      outcome.uncached_input_tokens === null &&
      outcome.total_tokens !== null &&
      outcome.total_tokens !== undefined
    ) {
      triggerInFlightGroupEarlyAbort(
        groupKey,
        `${ctx.sub_run_key} 未采集到逐次非缓存输入 Token 记录`,
        subAbort,
      );
    } else if (
      minUncachedCfg !== null &&
      isCodexHarness &&
      typeof outcome.peak_call_input_tokens === 'number' &&
      outcome.peak_call_input_tokens < minUncachedCfg
    ) {
      triggerInFlightGroupEarlyAbort(
        groupKey,
        `${ctx.sub_run_key} 256K 峰值上下文门槛未达(peak_call_input_tokens=${outcome.peak_call_input_tokens} < ${minUncachedCfg})`,
        subAbort,
      );
    } else if (
      minUncachedCfg !== null &&
      isCodexHarness &&
      outcome.peak_call_input_tokens === null &&
      outcome.total_tokens !== null &&
      outcome.total_tokens !== undefined
    ) {
      triggerInFlightGroupEarlyAbort(
        groupKey,
        `${ctx.sub_run_key} 256K 峰值上下文门槛缺少证明(peak_call_input_tokens=null)`,
        subAbort,
      );
    }
  } catch (err) {
    const groupReason = getActiveAbortedRolloutReason(groupKey);
    if (groupReason && !ctx.signal?.aborted) {
      throw new Error(`同组早停联动取消：${groupReason}`);
    }
    throw err;
  } finally {
    releaseSubAbort();
  }

  return {
    passed: true,
    ...outcome,
    peak_call_input_tokens: outcome.peak_call_input_tokens ?? null,
    exec_status: outcome.status,
    collected_artifacts_count: outcome.collected_artifacts.length,
  };
}

export function buildChuniuRolloutRepairEvaluation(ctx: {
  sub_runs: ReadonlyArray<RecordedSubRun>;
  decision?: SubRunDecision;
  reason?: string;
  policy?: ChuniuRolloutPolicy;
  result?: Record<string, unknown> | null;
  error?: string | null;
}): RepairEvaluationJson | null {
  const infraFailedRun = ctx.sub_runs.find(
    (s) => s.status === 'failed' && !String(s.error || '').includes('同组早停联动取消'),
  );
  if (infraFailedRun) {
    return {
      schema_version: 'custom_repair_eval_v1',
      verdict: 'manual_override',
      recommended_scope: 'grader_only_regrade',
      failed_criteria_hotspots: [],
      action_items: [
        `排查并修复子任务 ${infraFailedRun.sub_run_key} 的本机执行环境或登录状态（${infraFailedRun.error ?? '未知错误'}），无需修改题面，恢复后直接重跑`,
      ],
      ...(ctx.reason ? { notes: ctx.reason } : {}),
      generated_at: new Date().toISOString(),
      updated_by: 'auto_diagnostic',
    };
  }

  const succeededSubs = ctx.sub_runs.filter(
    (s) => s.status === 'succeeded' && s.result && s.result.missing_saved_artifacts !== true,
  );
  if (!succeededSubs.length && !ctx.error && !ctx.reason) return null;

  const maxLimit = ctx.policy?.max_score_100 ?? 60.0;
  const overScored = succeededSubs.filter((s) => Number(s.result?.score_100 ?? 0) > maxLimit + 1e-6);

  const failCounter = new Map<string, { count: number; samples: unknown[] }>();
  for (const sub of succeededSubs) {
    const failedItems = Array.isArray(sub.result?.failed_items) ? sub.result!.failed_items : [];
    for (const fi of failedItems as any[]) {
      const cid = String(fi?.criterion_id || 'unknown');
      const cur = failCounter.get(cid) ?? { count: 0, samples: [] };
      cur.count += 1;
      if (cur.samples.length < 3) cur.samples.push(fi?.observed ?? fi?.deduction_reason ?? null);
      failCounter.set(cid, cur);
    }
  }

  const hotspots = Array.from(failCounter.entries())
    .sort((a, b) => b[1].count - a[1].count)
    .map(([criterion_id, info]) => ({
      criterion_id,
      fail_rate: succeededSubs.length > 0 ? Number((info.count / succeededSubs.length).toFixed(4)) : 0,
      observed_samples: info.samples,
    }));

  const unanimousSameObsIds = detectUnanimousSameObservationCriteria(succeededSubs);
  const hasUniversalFail = succeededSubs.length >= 2 && hotspots.some((h) => h.fail_rate === 1);

  if (overScored.length > 0) {
    const detail = overScored
      .map((s) => `${s.result?.model || s.sub_run_key}=${Number(s.result?.score_100).toFixed(1)}分`)
      .join('、');
    return {
      schema_version: 'custom_repair_eval_v1',
      verdict: 'too_easy_tighten',
      recommended_scope: 'incremental_question_patch',
      failed_criteria_hotspots: hotspots,
      action_items: [
        `实跑得分超上限（${detail} > ${maxLimit} 分）：请收回题面中的显式异常提示或表层现成汇总数字，深化跨文书证据冲销/排除条款核算链。`,
        '严禁引入题面未声明的隐藏条件压分；保持修改后四类校准样本（S01/S02/S03/S04）继续通过。',
      ],
      generated_at: new Date().toISOString(),
      updated_by: 'auto_diagnostic',
    };
  }

  if (unanimousSameObsIds.length > 0) {
    return {
      schema_version: 'custom_repair_eval_v1',
      verdict: 'needs_grader_patch',
      recommended_scope: 'grader_only_regrade',
      failed_criteria_hotspots: hotspots,
      action_items: [
        `【同值全灭熔断告警】判据 [${unanimousSameObsIds.join(', ')}] 在 ≥3 路独立模型中产出完全一致的同一非空观察值却全部失分：高度疑似 checks.py 正则/列名工程误杀或真值口径偏差，请优先修补 checks.py 后直接点击“仅重评已有产物”（0 成本免重跑模型）。`,
      ],
      ...(ctx.reason ? { notes: ctx.reason } : {}),
      generated_at: new Date().toISOString(),
      updated_by: 'auto_diagnostic',
    };
  }

  const msg = ctx.reason || String(ctx.error ?? '').trim() || '实跑时长、轮次或 256K 非缓存输入未达订单要求';
  const isVolumeOrTurnShortfall = /单模型单次硬门槛|256K Context|256K 峰值上下文门槛/.test(msg);
  const isUnregradableExecShortfall = /单模型执行未正常完赛|单模型未产出有效交付物/.test(msg);
  const canRecommendGraderOnly = !isVolumeOrTurnShortfall && !isUnregradableExecShortfall && hasUniversalFail;
  return {
    schema_version: 'custom_repair_eval_v1',
    verdict: canRecommendGraderOnly ? 'needs_grader_patch' : 'needs_prompt_and_grader_patch',
    recommended_scope: canRecommendGraderOnly ? 'grader_only_regrade' : 'incremental_question_patch',
    failed_criteria_hotspots: hotspots,
    action_items: [
      `修复实跑未达标项：${msg}`,
      isVolumeOrTurnShortfall
        ? '请要求对数据室内全部分册/合同/报表做逐项全量穿透盘点与跨册勾稽重算（禁止仅就单个子表提问导致模型写单脚本跳读提前结束），使 3 路模型自然执行 ≥30 轮真实模型调用并同时满足累计未缓存输入与单次峰值输入 ≥256K(262144) Token；严禁添加 sleep 或刷屏指令。'
        : canRecommendGraderOnly
          ? `发现全轮次 100% 失分项 [${hotspots.filter((h) => h.fail_rate === 1).map((h) => h.criterion_id).join(', ')}]：请先核查 checks.py 是否存在格式/容差误杀；若题面无需改动，修补后可直接秒级离线重评。`
          : '通过增加全卷逐笔核销与多表活公式联动要求自然提升有效工具轮次与时长，禁止添加人为等待指令。',
    ],
    generated_at: new Date().toISOString(),
    updated_by: 'auto_diagnostic',
  };
}
