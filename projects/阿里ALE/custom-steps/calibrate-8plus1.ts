/**
 * 职责：ALE 出题后第 2 道定制步骤（持久化 `step_key: 'ale_calibrate_8plus1'`，`agent` 通道，每次子运行固定占 1 个槽位）：
 *       全面采用 Order v2 离线容器隔离标定与 `server/agent/runAgent()` 统一调度（旧版 v1 本机 `8+1` 与 `5+1`/`3+1` 对照采集已下线，历史入参自动归一为 `formal_5` / `sample_3`）：
 *       默认 `formal_5`（`5 路标定 = 5 槽` 单波齐发）与快速抽测 `sample_3`（`3 槽` 单波齐发）；
 *       具备标定前 0 Token 单飞容器冒烟、买方 5 项定量门控精确对账、数学必败态同组在途 `AbortController` 强杀与 `regrade_only` 零模型调用秒级重评。
 * 主要公开入口：`resolveAleCalibrationPolicy()`、`planAleCalibrationSubRuns()`、`executeAleCalibrationSubRun()`、`triggerInFlightAleCalibrationAbort()`。
 * 边界：仅操作当前工作流沙盒内已通过 `ale_verify_gate` 的 Order v2 题包，绝不修改其他项目或宿主配置。
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  IsolatedRunContext,
  PlannedSubRunSpec,
  RecordedSubRun,
  RepairEvaluationJson,
  SubRunDecision,
  SubRunPlanContext,
} from '../../../server/custom-steps/contract';
import { createCagedStagedDirResolver } from '../../../server/project-cage/staged-lifecycle';
import { materializeAleTaskFromDraft, resolveAleTaskIdFromDraft } from '../scripts/delivery';
import {
  classifyProfessionalSoftware,
  evaluateOrderV2BuyerMetrics,
  hasSubstantiveSolveScript,
  normalizeOrderV2RunDirName,
  runOrderV2ContainerSmokeCheck,
  type OrderV2SoftwareEntry,
} from '../scripts/order-v2';
import {
  ALE_DEFAULT_CALIBRATION_MODEL,
  buildOrderV2TaskImage,
  buildOrderV2VerifierImage,
  defaultAleReasoningEffort,
  executeOrderV2SingleRun,
  regradeOrderV2SavedRun,
} from '../scripts/order-v2-calibrate';
import { prepareStagedMaterialsForAleDraft } from './verify-gate';

export interface AleCalibrationPolicy {
  preset: 'formal_5plus1' | 'formal_5' | 'sample_3plus1' | 'sample_3' | 'sample_5' | 'custom';
  calibration_runs: number;
  min_pass: number;
  max_pass: number;
  demo_required: number;
  demo_max_attempts: number;
  demo_parallel: number;
  concurrent_demo_with_calibration: boolean;
  calibration_model: string;
  demo_model: string;
  reasoning_effort: string;
  timeout_minutes: number;
  early_stop_impossible: boolean;
  complete_all_subruns?: boolean;
  is_formal_5?: boolean;
  is_formal_5plus1?: boolean;
  strict_reward_one?: boolean;
}

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(num)));
}

/** 解析标定策略：默认 `formal_5`（Order v2 标准 5 槽并发）与 `sample_3`（3 槽抽测）；历史 `formal_5plus1`/`sample_3plus1` 自动归一为 `formal_5`/`sample_3`（仅显式传 `enable_legacy_control_run: true` 时保留旧对照分支供单测使用）。 */
export function resolveAleCalibrationPolicy(options?: Record<string, unknown>): AleCalibrationPolicy {
  const enableLegacyControl = options?.enable_legacy_control_run === true;
  const rawPreset = typeof options?.preset === 'string' ? options.preset : undefined;
  const normalizedPreset = !enableLegacyControl
    ? rawPreset === 'formal_5plus1'
      ? 'formal_5'
      : rawPreset === 'sample_3plus1'
        ? 'sample_3'
        : rawPreset
    : rawPreset;

  const preset: AleCalibrationPolicy['preset'] =
    normalizedPreset === 'formal_5plus1' ||
    normalizedPreset === 'formal_5' ||
    normalizedPreset === 'sample_3plus1' ||
    normalizedPreset === 'sample_3' ||
    normalizedPreset === 'sample_5'
      ? normalizedPreset
      : options?.calibration_runs !== undefined
        ? 'custom'
        : 'formal_5';

  const defaultRuns =
    preset === 'sample_3' || preset === 'sample_3plus1'
      ? 3
      : 5;
  const calibrationRuns = clampInt(options?.calibration_runs, defaultRuns, 1, 16);

  const defaultMinPass = 1;
  const defaultMaxPass =
    preset === 'formal_5' || preset === 'formal_5plus1'
      ? 3
      : calibrationRuns <= 2
        ? 1
        : calibrationRuns <= 5
          ? 2
          : Math.max(1, Math.floor(calibrationRuns * 0.375));
  const minPass = clampInt(options?.min_pass, defaultMinPass, 0, calibrationRuns);
  const maxPass = clampInt(options?.max_pass, defaultMaxPass, minPass, calibrationRuns);

  const defaultDemoReq =
    enableLegacyControl && (preset === 'formal_5plus1' || preset === 'sample_3plus1')
      ? 1
      : 0;
  const demoRequired = clampInt(options?.demo_required, defaultDemoReq, 0, 3);
  const defaultDemoMaxAttempts =
    preset === 'formal_5plus1' ? 3 : preset === 'sample_3plus1' ? 2 : Math.max(1, demoRequired * 2);
  const demoMaxAttempts = clampInt(
    options?.demo_max_attempts,
    defaultDemoMaxAttempts,
    Math.max(1, demoRequired),
    10,
  );
  const defaultDemoParallel =
    preset === 'formal_5plus1' || preset === 'sample_3plus1' ? 1 : demoRequired > 0 ? Math.min(3, demoRequired) : 1;
  const demoParallel = clampInt(options?.demo_parallel, defaultDemoParallel, 1, 6);
  const concurrentDemoWithCalibration =
    demoRequired > 0
      ? typeof options?.concurrent_demo_with_calibration === 'boolean'
        ? options.concurrent_demo_with_calibration
        : true
      : false;

  const calibrationModel =
    typeof options?.calibration_model === 'string' && options.calibration_model.trim()
      ? options.calibration_model.trim()
      : ALE_DEFAULT_CALIBRATION_MODEL;
  const demoModel =
    typeof options?.demo_model === 'string' && options.demo_model.trim()
      ? options.demo_model.trim()
      : 'gpt-5.6-sol';
  const reasoningEffort =
    typeof options?.reasoning_effort === 'string' && options.reasoning_effort.trim()
      ? options.reasoning_effort.trim()
      : defaultAleReasoningEffort(calibrationModel);
  // 默认回退买方规范 3600s（60 分钟）；传 0 / no_timeout 表示不设墙钟超时上限。
  const explicitNoTimeout =
    options?.no_timeout === true ||
    options?.timeout_ms === 0 ||
    options?.timeout_ms === null ||
    options?.timeout_sec === 0 ||
    options?.timeout_sec === null ||
    options?.timeout_minutes === 0 ||
    options?.timeout_minutes === null;
  const timeoutMinutes = explicitNoTimeout ? 0 : clampInt(options?.timeout_minutes, 60, 1, 1440);
  // formal_5 表示本地严格五次运行策略。不同模型的订单适用性须另核。
  const strictEffort = reasoningEffort === 'high' || reasoningEffort === 'xhigh' ||
    (calibrationModel === ALE_DEFAULT_CALIBRATION_MODEL && reasoningEffort === 'medium');
  const isFormal5 =
    preset === 'formal_5' &&
    calibrationRuns === 5 &&
    minPass === 1 &&
    maxPass === 3 &&
    demoRequired === 0 &&
    strictEffort;
  const isFormal5Plus1 =
    preset === 'formal_5plus1' &&
    calibrationRuns === 5 &&
    minPass === 1 &&
    maxPass === 3 &&
    demoRequired >= 1 &&
    strictEffort;
  const earlyStopImpossible =
    typeof options?.early_stop_impossible === 'boolean'
      ? options.early_stop_impossible
      : !isFormal5 && !isFormal5Plus1;

  return {
    preset,
    calibration_runs: calibrationRuns,
    min_pass: minPass,
    max_pass: maxPass,
    demo_required: demoRequired,
    demo_max_attempts: demoMaxAttempts,
    demo_parallel: demoParallel,
    concurrent_demo_with_calibration: concurrentDemoWithCalibration,
    calibration_model: calibrationModel,
    demo_model: demoModel,
    reasoning_effort: reasoningEffort,
    timeout_minutes: timeoutMinutes,
    early_stop_impossible: earlyStopImpossible,
    complete_all_subruns: options?.complete_all_subruns === true,
    ...(isFormal5 ? { is_formal_5: true, strict_reward_one: true } : {}),
    ...(isFormal5Plus1 ? { is_formal_5plus1: true, strict_reward_one: true } : {}),
  };
}

function isCalibrationRunQualifiedPass(r: RecordedSubRun, policy: AleCalibrationPolicy): boolean {
  if (policy.strict_reward_one) {
    const score = Number(r.result?.normalized_score ?? 0);
    return r.result?.run_success === true && r.result?.termination_status !== 'timeout' && Math.abs(score - 1) <= 1e-6;
  }
  return r.result?.run_success === true;
}

/**
 * 纯状态机：根据当前已完成/运行中的单槽位子任务，决定下一步动作（补入队、等待、早停止损、成功或失败）。
 * 注意：单次标定运行中“被测模型未解出题（run_success=false）”属于有效观测（sub_run.status === 'succeeded'，result.run_success === false）；
 * 只有基建/CLI 崩溃才会使 sub_run.status === 'failed'。
 */
export function planAleCalibrationSubRuns(ctx: SubRunPlanContext): SubRunDecision {
  const relevant = ctx.sub_runs.filter((r) => r.status !== 'skipped');
  const effectiveOptions =
    ctx.options?.enable_legacy_control_run === true &&
    !ctx.options?.preset &&
    ctx.options?.calibration_runs === undefined &&
    relevant.some((r) => r.sub_run_key.startsWith('demo_run_'))
      ? { ...ctx.options, preset: 'formal_5plus1' }
      : ctx.options;
  const policy = resolveAleCalibrationPolicy(effectiveOptions);
  const epochFromRuns = relevant.find(
    (r) => typeof r.config?.group_epoch === 'string' && String(r.config.group_epoch).trim(),
  )?.config?.group_epoch;
  const groupKey = `${ctx.workflow_id}:${ctx.source_digest}:${String(ctx.options?.group_epoch ?? epochFromRuns ?? 'default')}`;

  if (relevant.length === 0) {
    resetAleCalibrationGroupState(groupKey);
  }

  const calRuns = relevant.filter((r) => r.sub_run_key.startsWith('cal_run_'));
  const demoRuns = relevant.filter((r) => r.sub_run_key.startsWith('demo_run_'));

  const completedCal = calRuns.filter((r) => r.status === 'succeeded');
  const activeCal = calRuns.filter((r) => r.status === 'waiting' || r.status === 'running');
  const calTimeoutCount = completedCal.filter((r) => r.result?.termination_status === 'timeout').length;
  const calPassCount = completedCal.filter((r) => isCalibrationRunQualifiedPass(r, policy)).length;
  const calFailCount = completedCal.length - calPassCount;
  const canConcludeCalibration = !policy.complete_all_subruns || completedCal.length >= policy.calibration_runs;

  const completedDemo = demoRuns.filter((r) => r.status === 'succeeded');
  const activeDemo = demoRuns.filter((r) => r.status === 'waiting' || r.status === 'running');
  const demoPassCount = completedDemo.filter((r) => r.result?.run_success === true).length;

  const baseSummary = {
    mode: policy.is_formal_5plus1
      ? 'formal_5plus1'
      : policy.is_formal_5
        ? 'formal_5'
        : 'configurable_sampling',
    policy,
    calibration_completed: completedCal.length,
    calibration_total: policy.calibration_runs,
    calibration_pass_count: calPassCount,
    calibration_fail_count: calFailCount,
    ...(policy.is_formal_5 || policy.is_formal_5plus1 ? { calibration_timeout_count: calTimeoutCount } : {}),
    demo_completed: completedDemo.length,
    demo_pass_count: demoPassCount,
  };

  // 0. 任一子任务发生真实基建/环境故障（忽略因同组其他路触发数学必败早停而被联动取消的伴随子任务）
  const infraFailed = relevant.find(
    (r) => r.status === 'failed' && !String(r.error ?? '').includes('同组早停联动取消'),
  );
  if (infraFailed) {
    const reason = `子任务 ${infraFailed.sub_run_key} 发生执行或环境故障：${infraFailed.error ?? '未知错误'}`;
    return {
      action: 'early_stop_failed',
      reason,
      progress_label: `故障中止（${infraFailed.sub_run_key}）`,
      cancel_waiting_sub_runs: true,
      summary: { ...baseSummary, infra_failed_sub_run: infraFailed.sub_run_key },
      repair_evaluation: buildAleCalibrationRepairEvaluation({ sub_runs: relevant, policy, reason }) ?? undefined,
    };
  }

  const coAbortedRun = relevant.find(
    (r) => r.status === 'failed' && String(r.error ?? '').includes('同组早停联动取消'),
  );

  // 0.5 formal_5 / formal_5plus1 新标准硬门控：5 次校准中 >=3 次超时即判为 unmeasured，立即中止须重测
  if (canConcludeCalibration && (policy.is_formal_5 || policy.is_formal_5plus1) && calTimeoutCount >= 3) {
    const reason = `${policy.preset} 已有 ${calTimeoutCount}/5 轮超时（>=3），依规范视为 unmeasured（未测得），须调整后重新校准`;
    return {
      action: 'early_stop_failed',
      reason,
      progress_label: `未测得（超时 ${calTimeoutCount}/5）`,
      cancel_waiting_sub_runs: true,
      summary: { ...baseSummary, unmeasured: true },
      repair_evaluation: buildAleCalibrationRepairEvaluation({ sub_runs: completedCal, policy, reason }) ?? undefined,
    };
  }

  // 1. 过易早停：一旦已成功次数超出 max_pass，立即熔断取消未开始的排队子任务（同时撤掉未启动的 cal_run 与 demo_run）
  if (canConcludeCalibration && calPassCount > policy.max_pass) {
    const reason = `已完成 ${completedCal.length}/${policy.calibration_runs} 轮中已有 ${calPassCount} 轮成功，超出允许上限 ${policy.max_pass}（题目偏简单），触发早停止损`;
    return {
      action: 'early_stop_failed',
      reason,
      progress_label: `早停淘汰：${calPassCount}/${completedCal.length} 成功（超上限 ${policy.max_pass}）`,
      cancel_waiting_sub_runs: true,
      summary: baseSummary,
      repair_evaluation: buildAleCalibrationRepairEvaluation({ sub_runs: completedCal, policy, reason }) ?? undefined,
    };
  }

  // 2. 抽测或显式开启必败早停模式下，若剩余轮次全对也已无法达到 min_pass，提前止损并撤掉未启动子任务
  const maxPossiblePasses = calPassCount + (policy.calibration_runs - completedCal.length);
  if (!policy.complete_all_subruns && policy.early_stop_impossible && maxPossiblePasses < policy.min_pass && completedCal.length < policy.calibration_runs) {
    const reason = `已完成 ${completedCal.length}/${policy.calibration_runs} 轮仅成功 ${calPassCount} 轮，剩余轮次即使全过也无法达到下限 ${policy.min_pass}，触发早停止损`;
    return {
      action: 'early_stop_failed',
      reason,
      progress_label: `早停淘汰：${calPassCount}/${completedCal.length} 成功（已无望达标）`,
      cancel_waiting_sub_runs: true,
      summary: baseSummary,
      repair_evaluation: buildAleCalibrationRepairEvaluation({ sub_runs: completedCal, policy, reason }) ?? undefined,
    };
  }

  // 2.5 全灭收束保护：若已无运行/排队子任务且存在同组早停联动取消记录（无更多 succeeded 可推进）
  if (activeCal.length === 0 && activeDemo.length === 0 && coAbortedRun && completedCal.length < policy.calibration_runs) {
    const reason = String(coAbortedRun.error || '同组早停联动取消');
    return {
      action: 'early_stop_failed',
      reason,
      progress_label: '同组早停联动取消',
      cancel_waiting_sub_runs: true,
      summary: { ...baseSummary, aborted_sub_run: coAbortedRun.sub_run_key },
      repair_evaluation: buildAleCalibrationRepairEvaluation({ sub_runs: relevant, policy, reason }) ?? undefined,
    };
  }

  const cancelledRuns = relevant.filter(run => run.status === 'cancelled');
  const cancelledRequiredRun =
    (completedCal.length < policy.calibration_runs && cancelledRuns.some(run => run.sub_run_key.startsWith('cal_run_'))) ||
    (demoPassCount < policy.demo_required && cancelledRuns.some(run => run.sub_run_key.startsWith('demo_run_')));
  if (cancelledRequiredRun) {
    return {
      action: 'failed',
      reason: '本轮已取消，须显式重新派发才可继续',
      progress_label: '已取消',
      summary: {...baseSummary, cancelled: true, cancelled_sub_runs: cancelledRuns.map(run => run.sub_run_key)},
    };
  }

  // 3. 第 1 阶段（N 次难度标定）尚未跑满：计算待入队的 cal_run_XX；
  //    若开启 concurrent_demo_with_calibration 且 demo_required > 0，首轮同步规划第一波 demo_run_01..demo_parallel 一并入队。
  //    若示范轨迹已提前达标（demoPassCount >= demo_required），不再补发新的 demo_run，且严禁提前判整体成功，继续等待标定全部完成。
  if (completedCal.length < policy.calibration_runs) {
    const existingCalKeys = new Set(calRuns.map((r) => r.sub_run_key));
    const nextSpecs: PlannedSubRunSpec[] = [];
    if (!coAbortedRun) {
      for (let i = 1; i <= policy.calibration_runs; i += 1) {
        const key = `cal_run_${String(i).padStart(2, '0')}`;
        if (!existingCalKeys.has(key)) {
          nextSpecs.push({
            sub_run_key: key,
            input: { phase: 'calibration', run_index: i, model: policy.calibration_model, reasoning_effort: policy.reasoning_effort },
          });
        }
      }
    }

    const firstDemoWave = Math.min(policy.demo_parallel, policy.demo_max_attempts);
    if (!coAbortedRun && policy.concurrent_demo_with_calibration && policy.demo_required > 0 && demoPassCount < policy.demo_required) {
      const existingDemoKeys = new Set(demoRuns.map((r) => r.sub_run_key));
      for (let k = 1; k <= firstDemoWave; k += 1) {
        const key = `demo_run_${String(k).padStart(2, '0')}`;
        if (!existingDemoKeys.has(key)) {
          nextSpecs.push({
            sub_run_key: key,
            input: { phase: 'clean_trajectory', run_index: k, model: policy.demo_model },
          });
        }
      }
    }

    const demoNote =
      policy.concurrent_demo_with_calibration && policy.demo_required > 0
        ? demoPassCount >= policy.demo_required
          ? `；示范已过 ${demoPassCount} 条，等待标定完成`
          : completedDemo.length >= firstDemoWave && activeDemo.length === 0
            ? `；首波示范 0/${completedDemo.length}，待标定过线后补发`
            : `；并发示范 ${firstDemoWave} 路`
        : '';
    const label = `标定进行中 ${completedCal.length}/${policy.calibration_runs}（当前成功 ${calPassCount}，目标 ${policy.min_pass}–${policy.max_pass}${demoNote}）`;
    if (nextSpecs.length > 0) {
      return { action: 'enqueue', next_sub_runs: nextSpecs, progress_label: label, summary: baseSummary };
    }
    return {
      action: 'wait',
      progress_label: `${label}，等待 ${activeCal.length} 个运行中标定槽位完成`,
      summary: baseSummary,
    };
  }

  // 4. 第 1 阶段全部完成：核验是否落在 [min_pass, max_pass] 区间；未达标立即止损并取消所有 waiting 的排队子任务
  if (calPassCount < policy.min_pass || calPassCount > policy.max_pass) {
    const reason = `标定未达标：完成 ${policy.calibration_runs} 轮，成功 ${calPassCount} 轮，不在目标区间 [${policy.min_pass}, ${policy.max_pass}] 内`;
    return {
      action: 'early_stop_failed',
      reason,
      progress_label:
        activeDemo.length > 0
          ? `未达标：${calPassCount}/${policy.calibration_runs} 成功（取消剩余示范任务）`
          : `未达标：${calPassCount}/${policy.calibration_runs} 成功`,
      cancel_waiting_sub_runs: true,
      summary: baseSummary,
      repair_evaluation: buildAleCalibrationRepairEvaluation({ sub_runs: completedCal, policy, reason }) ?? undefined,
    };
  }

  // 4.5 买方 5 项定量门控对账（仅当 formal_5 / formal_5plus1 且未显式关闭 strict_buyer_metrics，且全部标定子运行携带真实数值遥测时执行；兼容轻量无遥测单测 mock）
  const hasRealBuyerTelemetry =
    (policy.is_formal_5 || policy.is_formal_5plus1) &&
    ctx.options?.strict_buyer_metrics !== false &&
    completedCal.length === policy.calibration_runs &&
    completedCal.every((r) => typeof r.result?.total_tokens === 'number' && typeof r.result?.tool_calls === 'number');

  if (hasRealBuyerTelemetry) {
    const declaredProfSet = new Set<string>();
    for (const r of completedCal) {
      if (Array.isArray(r.result?.declared_prof_software)) {
        for (const sw of r.result.declared_prof_software) {
          if (typeof sw === 'string' && sw.trim()) declaredProfSet.add(sw.trim());
        }
      } else {
        const bd = (r.result?.professional_software_breakdown ??
          (r.result?.metadata as any)?.professional_software_breakdown) as Record<string, unknown> | undefined;
        if (bd && typeof bd === 'object') {
          for (const k of Object.keys(bd)) {
            if (k.trim()) declaredProfSet.add(k.trim());
          }
        }
      }
    }
    if (Array.isArray(ctx.options?.declared_prof_software)) {
      for (const sw of ctx.options.declared_prof_software) {
        if (typeof sw === 'string' && sw.trim()) declaredProfSet.add(sw.trim());
      }
    }

    const buyerMetrics = evaluateOrderV2BuyerMetrics({
      runs: completedCal.map((r) => ({
        run_id: r.sub_run_key,
        reward_one: isCalibrationRunQualifiedPass(r, policy),
        tool_calls: Number(r.result?.tool_calls ?? 0),
        trajectory_tokens: Number(r.result?.total_tokens ?? 0),
        professional_software_calls: Number(r.result?.professional_software_calls ?? 0),
        professional_software_breakdown: ((r.result?.professional_software_breakdown ??
          (r.result?.metadata as any)?.professional_software_breakdown) ??
          null) as Record<string, number> | null,
      })),
      declaredProfSoftware: [...declaredProfSet],
    });

    if (!buyerMetrics.passed) {
      const reason = `买方 5 项定量门控未达标：${buyerMetrics.issues.join('；')}`;
      return {
        action: 'early_stop_failed',
        reason,
        progress_label: '买方定量门控未达标',
        cancel_waiting_sub_runs: true,
        summary: {
          ...baseSummary,
          buyer_metrics_passed: false,
          buyer_metric_issues: buyerMetrics.issues,
          avg_tool_calls: buyerMetrics.avg_tool_calls,
          avg_trajectory_tokens: buyerMetrics.avg_trajectory_tokens,
          avg_professional_software_calls: buyerMetrics.avg_professional_software_calls,
        },
        repair_evaluation: buildAleCalibrationRepairEvaluation({ sub_runs: completedCal, policy, reason }) ?? undefined,
      };
    }
  }

  // 5. 若无需采集额外示范轨迹（如 formal_5 默认 demo_required=0 或 3/5 轮抽测），直接判定通过！
  if (policy.demo_required === 0) {
    return {
      action: 'succeeded',
      progress_label: policy.is_formal_5
        ? `本地五路标定达标：${calPassCount}/${policy.calibration_runs} 成功`
        : `抽测达标：${calPassCount}/${policy.calibration_runs} 成功`,
      cancel_waiting_sub_runs: true,
      summary: {
        ...baseSummary,
        qualification_status: policy.is_formal_5 ? 'formal_qualified' : 'sampling_qualified',
      },
    };
  }

  // 6. 第 2 阶段：标定已过线，闭环核算示范轨迹：
  //    (a) 已达 demo_required -> 立即 succeeded 并取消多余 waiting 示范任务；
  //    (b) 当前波次仍有运行/排队的 demo_run -> wait 等待本波跑完；
  //    (c) 当前波次全部未过且总尝试 < demo_max_attempts -> 按波补发最多 demo_parallel 路；
  //    (d) demo_max_attempts 耗尽仍未达标 -> failed。
  if (demoPassCount >= policy.demo_required) {
    return {
      action: 'succeeded',
      progress_label: `全部达标：标定 ${calPassCount}/${policy.calibration_runs} + 示范成功 ${demoPassCount} 条`,
      cancel_waiting_sub_runs: true,
      summary: {
        ...baseSummary,
        qualification_status:
          policy.is_formal_5plus1 || policy.is_formal_5 ? 'formal_qualified' : 'sampling_qualified',
      },
    };
  }

  if (activeDemo.length > 0) {
    return {
      action: 'wait',
      progress_label: `标定已过（${calPassCount}/${policy.calibration_runs}），等待当前波次示范轨迹完成（运行/排队中 ${activeDemo.length} 路，已派发 ${demoRuns.length}/${policy.demo_max_attempts} 次）`,
      summary: baseSummary,
    };
  }

  const remainingAllowed = Math.max(0, policy.demo_max_attempts - demoRuns.length);
  const nextWaveCount = Math.min(policy.demo_parallel, remainingAllowed);
  if (nextWaveCount > 0 && !coAbortedRun) {
    const existingDemoKeys = new Set(demoRuns.map((r) => r.sub_run_key));
    const nextDemoSpecs: PlannedSubRunSpec[] = [];
    for (let idx = 1; idx <= policy.demo_max_attempts && nextDemoSpecs.length < nextWaveCount; idx += 1) {
      const key = `demo_run_${String(idx).padStart(2, '0')}`;
      if (!existingDemoKeys.has(key)) {
        nextDemoSpecs.push({
          sub_run_key: key,
          input: { phase: 'clean_trajectory', run_index: idx, model: policy.demo_model },
        });
      }
    }
    if (nextDemoSpecs.length > 0) {
      const waveLabel = demoRuns.length === 0 ? '并发派发' : '补发下一波';
      return {
        action: 'enqueue',
        next_sub_runs: nextDemoSpecs,
        progress_label: `标定已过（${calPassCount}/${policy.calibration_runs}），${waveLabel} ${nextDemoSpecs.length} 路示范轨迹（总第 ${demoRuns.length + 1}–${demoRuns.length + nextDemoSpecs.length}/${policy.demo_max_attempts} 次）`,
        summary: baseSummary,
      };
    }
  }

  const demoFailReason = `标定已通过（${calPassCount}/${policy.calibration_runs}），但示范模型 ${policy.demo_model} 尝试 ${completedDemo.length} 次仅成功 ${demoPassCount} 条（要求至少 ${policy.demo_required} 条）`;
  return {
    action: 'failed',
    reason: demoFailReason,
    progress_label: `示范轨迹未达标（${demoPassCount}/${completedDemo.length}，要求 ${policy.demo_required}）`,
    summary: baseSummary,
    repair_evaluation: buildAleCalibrationRepairEvaluation({
      sub_runs: [...completedCal, ...completedDemo],
      policy,
      reason: demoFailReason,
    }) ?? undefined,
  };
}

const ABORTED_CALIBRATION_GROUP_TTL_MS = 30_000;
const STALE_CALIBRATION_GROUP_TTL_MS = 10 * 60_000;
const MAX_CALIBRATION_GROUP_ENTRIES = 128;
const MAX_PASSED_ORDER_V2_SMOKES = 64;

interface AleInFlightCalObservation {
  passed: boolean;
  timedOut: boolean;
}

interface AleCalibrationGroupTracker {
  controllers: Set<AbortController>;
  calObservations: Map<string, AleInFlightCalObservation>;
  lastUpdatedAt: number;
  sawErrorOrAbort: boolean;
  groupBuildAbort?: AbortController;
  imagePairPromise?: Promise<[string, string]>;
}

const aleStagedDirResolver = createCagedStagedDirResolver();
const activeCalibrationGroups = new Map<string, AleCalibrationGroupTracker>();
const abortedCalibrationGroups = new Map<string, { reason: string; expiresAt: number }>();

export function pruneStaleAleCalibrationGroups(nowMs = Date.now()): void {
  for (const [k, entry] of abortedCalibrationGroups) {
    if (nowMs > entry.expiresAt) {
      abortedCalibrationGroups.delete(k);
    }
  }
  while (abortedCalibrationGroups.size > MAX_CALIBRATION_GROUP_ENTRIES) {
    const oldest = abortedCalibrationGroups.keys().next().value;
    if (oldest === undefined) break;
    abortedCalibrationGroups.delete(oldest);
  }

  for (const [k, group] of activeCalibrationGroups) {
    if (group.controllers.size === 0 && nowMs - group.lastUpdatedAt > STALE_CALIBRATION_GROUP_TTL_MS) {
      activeCalibrationGroups.delete(k);
    }
  }
  if (activeCalibrationGroups.size > MAX_CALIBRATION_GROUP_ENTRIES) {
    const idleEntries = [...activeCalibrationGroups.entries()]
      .filter(([, g]) => g.controllers.size === 0)
      .sort((a, b) => a[1].lastUpdatedAt - b[1].lastUpdatedAt);
    for (const [k] of idleEntries) {
      if (activeCalibrationGroups.size <= MAX_CALIBRATION_GROUP_ENTRIES) break;
      activeCalibrationGroups.delete(k);
    }
  }
}

export function resetAleCalibrationGroupState(groupKey: string): void {
  const resetSingle = (key: string) => {
    abortedCalibrationGroups.delete(key);
    const existing = activeCalibrationGroups.get(key);
    if (existing && existing.controllers.size === 0) {
      activeCalibrationGroups.delete(key);
    } else if (existing) {
      existing.calObservations.clear();
      existing.sawErrorOrAbort = false;
      existing.lastUpdatedAt = Date.now();
    }
  };
  resetSingle(groupKey);
  if (groupKey.split(':').length === 2) {
    resetSingle(`${groupKey}:default`);
  }
}

function getActiveAbortedCalibrationReason(groupKey: string): string | null {
  const entry = abortedCalibrationGroups.get(groupKey);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    abortedCalibrationGroups.delete(groupKey);
    return null;
  }
  return entry.reason;
}

export function triggerInFlightAleCalibrationAbort(
  groupKey: string,
  reason: string,
  excludeController?: AbortController,
): number {
  abortedCalibrationGroups.set(groupKey, {
    reason,
    expiresAt: Date.now() + ABORTED_CALIBRATION_GROUP_TTL_MS,
  });
  const group = activeCalibrationGroups.get(groupKey);
  if (!group || group.controllers.size === 0) return 0;
  let abortedCount = 0;
  for (const ctrl of group.controllers) {
    if (ctrl !== excludeController && !ctrl.signal.aborted) {
      ctrl.abort();
      abortedCount += 1;
    }
  }
  return abortedCount;
}

function evaluateMathematicalDoomReason(
  calObservations: ReadonlyMap<string, AleInFlightCalObservation>,
  policy: AleCalibrationPolicy,
): string | null {
  const doneCount = calObservations.size;
  // 完整观测模式只延后数学裁决，保留单路超时、用户取消与真实基建错误处理。
  if (policy.complete_all_subruns && doneCount < policy.calibration_runs) return null;
  let calPassCount = 0;
  let calTimeoutCount = 0;
  for (const obs of calObservations.values()) {
    if (obs.passed) calPassCount += 1;
    if (obs.timedOut) calTimeoutCount += 1;
  }
  const remainingCal = Math.max(0, policy.calibration_runs - doneCount);

  if (calPassCount > policy.max_pass) {
    return `已完成 ${doneCount}/${policy.calibration_runs} 轮中已有 ${calPassCount} 轮成功，超出上限 ${policy.max_pass}（过易必败）`;
  }
  if ((policy.is_formal_5 || policy.is_formal_5plus1) && calTimeoutCount >= 3) {
    return `${policy.preset} 已有 ${calTimeoutCount}/${policy.calibration_runs} 轮超时（>=3 判 unmeasured 必败）`;
  }
  if (policy.early_stop_impossible && doneCount < policy.calibration_runs && calPassCount + remainingCal < policy.min_pass) {
    return `已完成 ${doneCount}/${policy.calibration_runs} 轮仅成功 ${calPassCount} 轮，剩余 ${remainingCal} 轮全过亦低于下限 ${policy.min_pass}`;
  }
  // 5 路标定已全部跑完且未过线（如 0/5），仅当有在途同伴（如 formal_5plus1 仍在空跑的 demo_run）时联动强杀释放槽位；
  // 注意：0/4 时 doneCount(4) < calibration_runs(5)，绝不触发此分支，保护第 5 路正常冲刺 1/5！
  if (doneCount >= policy.calibration_runs && (calPassCount < policy.min_pass || calPassCount > policy.max_pass)) {
    return `标定全部 ${policy.calibration_runs} 轮已完成但成功 ${calPassCount} 轮不在 [${policy.min_pass}, ${policy.max_pass}] 内`;
  }
  return null;
}

async function resolveStagedTaskDir(ctx: IsolatedRunContext): Promise<string> {
  let resolvedDraft: { taskId: string; alePkg: any } | null = null;
  try {
    resolvedDraft = resolveAleTaskIdFromDraft(ctx.question_draft, ctx.workflow_id);
  } catch {
    resolvedDraft = null;
  }
  const expectedInstr = String((ctx.question_draft as any)?.question ?? resolvedDraft?.alePkg?.instruction_md ?? '');

  return aleStagedDirResolver.resolve({
    projectWorkflowDir: ctx.project_workflow_dir,
    workflowId: ctx.workflow_id,
    sourceDigest: ctx.source_digest,
    expectedTaskId: resolvedDraft?.taskId ?? null,
    expectedInstruction: expectedInstr,
    allowUnstampedSingleSubdirFallback: true,
    materialize: async (stagedRoot) => {
      const inputMaterials = await prepareStagedMaterialsForAleDraft(ctx.question_draft, ctx.attachments);
      const built = await materializeAleTaskFromDraft({
        draft: ctx.question_draft,
        taskIdFallback: `ALE-${ctx.workflow_id.slice(0, 8).toUpperCase()}`,
        inputMaterials,
        outputParentDir: stagedRoot,
        executeDynamic: false,
      });
      return { taskId: built.task_id, taskDir: built.task_dir };
    },
  });
}

const inflightOrderV2Images = new Map<string, Promise<string>>();
const inflightOrderV2VerifierImages = new Map<string, Promise<string>>();
const inflightOrderV2Smokes = new Map<string, Promise<void>>();
const passedOrderV2Smokes = new Set<string>();

export function getAleCalibrationTrackerStatsForTest(): {
  activeGroups: number;
  abortedGroups: number;
  inflightImages: number;
  inflightVerifierImages: number;
  inflightSmokes: number;
  passedSmokes: number;
} {
  return {
    activeGroups: activeCalibrationGroups.size,
    abortedGroups: abortedCalibrationGroups.size,
    inflightImages: inflightOrderV2Images.size,
    inflightVerifierImages: inflightOrderV2VerifierImages.size,
    inflightSmokes: inflightOrderV2Smokes.size,
    passedSmokes: passedOrderV2Smokes.size,
  };
}

/**
 * 并发单飞构建答题镜像（默认严格离线锁定基镜，绝不静默回退 ubuntu:22.04；仅显式 allowLocalUbuntuFallback === true 时允许本地开发回退）。
 */
export async function ensureOrderV2ImageTag(
  taskDir: string,
  workflowId: string,
  sourceDigest: string,
  imageBuilder: typeof buildOrderV2TaskImage = buildOrderV2TaskImage,
  allowLocalUbuntuFallback = false,
  signal?: AbortSignal,
): Promise<string> {
  if (allowLocalUbuntuFallback) throw new Error('正式标定禁止兼容镜像回退；开发构建须显式调用独立构建入口');
  const cacheKey = `${taskDir}:${sourceDigest}`;
  const existing = inflightOrderV2Images.get(cacheKey);
  if (existing) return existing;

  const imageTag = `ale-v2-wf-${workflowId.slice(0, 8).toLowerCase()}-${sourceDigest.slice(0, 8).toLowerCase()}`;
  const buildPromise = imageBuilder(taskDir, { imageTag, signal }).finally(() => {
    inflightOrderV2Images.delete(cacheKey);
  });

  inflightOrderV2Images.set(cacheKey, buildPromise);
  return buildPromise;
}

/**
 * 并发单飞构建独立 Verifier 镜像（`tests/Dockerfile`；默认严格离线锁定基镜，仅显式 allowLocalUbuntuFallback === true 时允许本地开发回退）。
 */
export async function ensureOrderV2VerifierImageTag(
  taskDir: string,
  workflowId: string,
  sourceDigest: string,
  verifierBuilder: typeof buildOrderV2VerifierImage = buildOrderV2VerifierImage,
  allowLocalUbuntuFallback = false,
  signal?: AbortSignal,
): Promise<string> {
  if (allowLocalUbuntuFallback) throw new Error('正式标定禁止兼容镜像回退；开发构建须显式调用独立构建入口');
  const cacheKey = `${taskDir}:${sourceDigest}:verifier`;
  const existing = inflightOrderV2VerifierImages.get(cacheKey);
  if (existing) return existing;

  const imageTag = `ale-v2-ver-${workflowId.slice(0, 8).toLowerCase()}-${sourceDigest.slice(0, 8).toLowerCase()}`;
  const buildPromise = verifierBuilder(taskDir, { imageTag, signal }).finally(() => {
    inflightOrderV2VerifierImages.delete(cacheKey);
  });

  inflightOrderV2VerifierImages.set(cacheKey, buildPromise);
  return buildPromise;
}

async function computeOrderV2SmokeScriptsDigest(taskDir: string): Promise<{
  scriptsDigest: string;
  solveShText: string;
}> {
  const [solveBuf, testShBuf, gradePyBuf, verDfBuf] = await Promise.all([
    readFile(join(taskDir, 'solution', 'solve.sh')).catch(() => null),
    readFile(join(taskDir, 'tests', 'test.sh')).catch(() => null),
    readFile(join(taskDir, 'tests', 'grade.py')).catch(() => null),
    readFile(join(taskDir, 'tests', 'Dockerfile')).catch(() => null),
  ]);
  const hash = createHash('sha256');
  for (const [label, buf] of [
    ['solution/solve.sh', solveBuf],
    ['tests/test.sh', testShBuf],
    ['tests/grade.py', gradePyBuf],
    ['tests/Dockerfile', verDfBuf],
  ] as const) {
    hash.update(`${label}:`);
    if (buf) {
      hash.update(`${buf.byteLength}:`);
      hash.update(buf);
    } else {
      hash.update('missing');
    }
    hash.update('\n');
  }
  return {
    scriptsDigest: hash.digest('hex'),
    solveShText: solveBuf ? solveBuf.toString('utf8') : '',
  };
}

/**
 * 按 `${taskDir}:${sourceDigest}:${imageTag}:${verifierImageTag}:${scriptsDigest}` 单飞缓存标定前双容器冒烟与专业软件四重门禁预检：
 * 拼入 `solve.sh`、`tests/test.sh`、`tests/grade.py`、`tests/Dockerfile` 的实时 SHA-256 摘要，且已通过缓存最多保留最近 64 项。
 */
export async function ensureOrderV2ContainerSmoke(
  taskDir: string,
  sourceDigest: string,
  imageTag: string,
  smokeRunner: typeof runOrderV2ContainerSmokeCheck = runOrderV2ContainerSmokeCheck,
  verifierImageTag?: string,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const { scriptsDigest, solveShText } = await computeOrderV2SmokeScriptsDigest(taskDir);
  signal?.throwIfAborted();
  const cacheKey = `${taskDir}:${sourceDigest}:${imageTag}:${verifierImageTag ?? ''}:${scriptsDigest}`;
  if (passedOrderV2Smokes.has(cacheKey)) {
    passedOrderV2Smokes.delete(cacheKey);
    passedOrderV2Smokes.add(cacheKey);
    return;
  }
  const existing = inflightOrderV2Smokes.get(cacheKey);
  if (existing) return existing;

  const isDefaultDockerSmoke = smokeRunner === runOrderV2ContainerSmokeCheck;
  const smokePromise = (async () => {
    if (isDefaultDockerSmoke || hasSubstantiveSolveScript(solveShText)) {
      if (verifierImageTag) {
        await smokeRunner(taskDir, imageTag, { verifierImageTag, signal });
      } else {
        await smokeRunner(taskDir, imageTag, { signal });
      }
    }
    signal?.throwIfAborted();
    passedOrderV2Smokes.delete(cacheKey);
    passedOrderV2Smokes.add(cacheKey);
    while (passedOrderV2Smokes.size > MAX_PASSED_ORDER_V2_SMOKES) {
      const oldest = passedOrderV2Smokes.keys().next().value;
      if (oldest === undefined) break;
      passedOrderV2Smokes.delete(oldest);
    }
  })().finally(() => {
    inflightOrderV2Smokes.delete(cacheKey);
  });

  inflightOrderV2Smokes.set(cacheKey, smokePromise);
  return smokePromise;
}

async function readTaskCardCalibrationConfig(taskDir: string): Promise<{
  declaredProfSoftware: string[];
  vmTimeoutSec: number;
}> {
  try {
    const taskCard = JSON.parse(await readFile(join(taskDir, 'task_card.json'), 'utf8'));
    const softwareList: Array<string | OrderV2SoftwareEntry> = Array.isArray(taskCard?.software)
      ? taskCard.software
      : Array.isArray(taskCard?.software_and_tools)
        ? taskCard.software_and_tools
        : [];
    const reqPkgs: string[] | undefined = Array.isArray(taskCard?.requiredSystemPackages)
      ? taskCard.requiredSystemPackages
      : undefined;
    const rawVmTimeout = Number(taskCard?.vm?.timeout);
    const vmTimeoutSec = Number.isFinite(rawVmTimeout) && rawVmTimeout > 0 ? Math.trunc(rawVmTimeout) : 3600;
    return {
      declaredProfSoftware: classifyProfessionalSoftware(softwareList, reqPkgs).map((s) => s.name),
      vmTimeoutSec,
    };
  } catch {
    return { declaredProfSoftware: [], vmTimeoutSec: 3600 };
  }
}

export interface AleCalibrationSubRunDeps {
  ensureImageTag?: (taskDir: string, workflowId: string, sourceDigest: string) => Promise<string>;
  ensureVerifierImageTag?: (taskDir: string, workflowId: string, sourceDigest: string) => Promise<string>;
  ensureContainerSmoke?: (
    taskDir: string,
    sourceDigest: string,
    imageTag: string,
    verifierImageTag?: string,
    signal?: AbortSignal,
  ) => Promise<void>;
  executeSingleRun?: typeof executeOrderV2SingleRun;
}

/** 执行单个 1 槽位原子子运行（统一经 Order v2 --network none 双容器隔离执行器与 server/agent/runAgent() 调度；支持 regrade_only 秒级重评）。 */
export async function executeAleCalibrationSubRun(
  ctx: IsolatedRunContext,
  deps?: AleCalibrationSubRunDeps,
): Promise<Record<string, unknown>> {
  ctx.signal?.throwIfAborted();
  const policy = resolveAleCalibrationPolicy(ctx.run_config);
  const baseSubRunKey = ctx.sub_run_key.replace(/__regrade$/, '');
  const isDemo = baseSubRunKey.startsWith('demo_run_');
  // 先用入队时冻结的模型和强度，兼容旧任务仅记录 model 的输入。
  const inputModel = typeof ctx.run_input?.model === 'string' ? ctx.run_input.model.trim() : '';
  const targetModel = inputModel || (isDemo ? policy.demo_model : policy.calibration_model);
  const inputEffort = typeof ctx.run_input?.reasoning_effort === 'string' ? ctx.run_input.reasoning_effort.trim() : '';
  const configuredEffort = typeof ctx.run_config.reasoning_effort === 'string' ? ctx.run_config.reasoning_effort.trim() : '';
  const targetEffort = inputEffort || configuredEffort || defaultAleReasoningEffort(targetModel);
  const role = isDemo ? 'clean_trajectory' : 'calibration';
  const taskDir = await resolveStagedTaskDir(ctx);
  const isOrderV2 = existsSync(join(taskDir, 'task.toml')) && existsSync(join(taskDir, 'environment', 'Dockerfile'));
  if (!isOrderV2) {
    throw new Error(
      `ALE 旧版 v1 本机标定已下线，当前题包缺少 Order v2 容器标定必需的 task.toml 或 environment/Dockerfile: ${taskDir}`,
    );
  }

  const { declaredProfSoftware, vmTimeoutSec } = await readTaskCardCalibrationConfig(taskDir);
  const allowDevUbuntuFallback =
    ctx.run_config.allow_dev_ubuntu_fallback === true;
  if (allowDevUbuntuFallback) throw new Error('正式标定禁止开发镜像，必须使用买方固定摘要基础镜像');

  const explicitSubRunNoTimeout =
    ctx.run_config.no_timeout === true ||
    ctx.run_config.timeout_ms === 0 ||
    ctx.run_config.timeout_ms === null ||
    ctx.run_config.timeout_sec === 0 ||
    ctx.run_config.timeout_sec === null ||
    ctx.run_config.timeout_minutes === 0 ||
    ctx.run_config.timeout_minutes === null;
  const effectiveTimeoutSec = explicitSubRunNoTimeout
    ? 0
    : ctx.run_config.timeout_ms !== undefined && Number.isFinite(Number(ctx.run_config.timeout_ms)) && Number(ctx.run_config.timeout_ms) > 0
      ? Math.max(1, Math.ceil(Number(ctx.run_config.timeout_ms) / 1000))
      : ctx.run_config.timeout_sec !== undefined && Number.isFinite(Number(ctx.run_config.timeout_sec))
        ? Math.max(60, Math.trunc(Number(ctx.run_config.timeout_sec)))
        : ctx.run_config.timeout_minutes !== undefined && Number.isFinite(Number(ctx.run_config.timeout_minutes))
          ? policy.timeout_minutes * 60
          : vmTimeoutSec;

  if (ctx.run_config.regrade_only === true || ctx.run_input?.regrade_only === true) {
    const normRun = normalizeOrderV2RunDirName(baseSubRunKey);
    const candidateSubmissionDirs = normRun.isControl
      ? [
          join(taskDir, 'control_trajectories', baseSubRunKey, 'submission'),
          join(taskDir, 'control_trajectories', baseSubRunKey, 'artifacts', 'output'),
          join(taskDir, 'control_trajectories', normRun.dirName, 'submission'),
          join(taskDir, 'control_trajectories', normRun.dirName, 'artifacts', 'output'),
        ]
      : [
          join(taskDir, 'trajectories', normRun.dirName, 'submission'),
          join(taskDir, 'trajectories', normRun.dirName, 'artifacts', 'output'),
          join(taskDir, 'trajectories', baseSubRunKey, 'submission'),
          join(taskDir, 'trajectories', baseSubRunKey, 'artifacts', 'output'),
        ];
    const hasSavedSubmission = candidateSubmissionDirs.some((d) => existsSync(d));
    if (hasSavedSubmission) {
      let verifierImageTag: string | undefined;
      try {
        if (deps?.ensureVerifierImageTag) {
          verifierImageTag = await deps.ensureVerifierImageTag(taskDir, ctx.workflow_id, ctx.source_digest);
        } else if (deps?.ensureImageTag) {
          verifierImageTag = await deps.ensureImageTag(taskDir, ctx.workflow_id, ctx.source_digest);
        } else {
          verifierImageTag = await ensureOrderV2VerifierImageTag(
            taskDir,
            ctx.workflow_id,
            ctx.source_digest,
            buildOrderV2VerifierImage,
            allowDevUbuntuFallback,
            ctx.signal,
          );
        }
      } catch (error) {
        throw error;
      }
      const v2Regraded = await regradeOrderV2SavedRun({
        taskDir,
        runId: baseSubRunKey,
        verifierImageTag,
        model: targetModel,
        reasoningEffort: targetEffort,
        timeoutSec: effectiveTimeoutSec,
        signal: ctx.signal,
      });
      let savedMeta: any = null;
      try {
        savedMeta = JSON.parse(await readFile(join(v2Regraded.run_dir, 'metadata.json'), 'utf8'));
      } catch {
        savedMeta = null;
      }
      const savedTokens =
        savedMeta?.trajectory_tokens_cl100k_base_observable ?? savedMeta?.trajectory_tokens_cl100k;
      const savedProfCalls =
        savedMeta?.professional_calls ?? savedMeta?.professional_software_calls;
      const hasSavedTelemetry = typeof savedTokens === 'number' && typeof savedMeta?.tool_calls === 'number';
      return {
        passed: true,
        mode: 'regrade_only',
        sub_run_key: baseSubRunKey,
        phase: role,
        model: targetModel,
        reasoning_effort: targetEffort,
        run_success: v2Regraded.success,
        reward: v2Regraded.reward,
        normalized_score: v2Regraded.normalized_score,
        termination_status: v2Regraded.termination_status,
        failed_items: v2Regraded.failed_items,
        declared_prof_software: declaredProfSoftware,
        ...(hasSavedTelemetry
          ? {
              tool_calls: savedMeta.tool_calls,
              professional_software_calls: Number(savedProfCalls ?? 0),
              professional_software_breakdown: savedMeta.professional_software_breakdown ?? {},
              total_tokens: savedTokens,
              metadata: savedMeta,
            }
          : {}),
        run_dir: v2Regraded.run_dir,
      };
    }

    if (isDemo) {
      return {
        passed: true,
        mode: 'regrade_only',
        sub_run_key: baseSubRunKey,
        phase: role,
        model: targetModel,
        reasoning_effort: targetEffort,
        run_success: false,
        normalized_score: null,
        failed_items: [],
        declared_prof_software: declaredProfSoftware,
        missing_saved_artifacts: true,
      };
    }
    throw new Error(`未找到可供离线重评的已存产物: ${baseSubRunKey}`);
  }

  pruneStaleAleCalibrationGroups();
  const groupKey = `${ctx.workflow_id}:${ctx.source_digest}:${String(ctx.run_config?.group_epoch ?? 'default')}`;
  const priorAbortReason = getActiveAbortedCalibrationReason(groupKey);
  if (priorAbortReason) {
    throw new Error(`同组早停联动取消：${priorAbortReason}`);
  }

  const subAbort = new AbortController();
  const onParentAbort = () => subAbort.abort();
  if (ctx.signal?.aborted) {
    subAbort.abort();
  } else {
    ctx.signal?.addEventListener('abort', onParentAbort, { once: true });
  }

  let group = activeCalibrationGroups.get(groupKey);
  if (!group) {
    group = {
      controllers: new Set(),
      calObservations: new Map(),
      lastUpdatedAt: Date.now(),
      sawErrorOrAbort: false,
      groupBuildAbort: new AbortController(),
    };
    activeCalibrationGroups.set(groupKey, group);
  } else {
    group.lastUpdatedAt = Date.now();
    if (!group.groupBuildAbort || group.groupBuildAbort.signal.aborted) {
      group.groupBuildAbort = new AbortController();
      group.imagePairPromise = undefined;
    }
  }
  group.controllers.add(subAbort);
  const currentGroup = group;
  const onSubAbortCheckGroup = () => {
    const anyAlive = [...currentGroup.controllers].some((c) => !c.signal.aborted);
    if (!anyAlive && currentGroup.groupBuildAbort && !currentGroup.groupBuildAbort.signal.aborted) {
      currentGroup.groupBuildAbort.abort();
    }
  };
  subAbort.signal.addEventListener('abort', onSubAbortCheckGroup, { once: true });

  const parsedIdx = Number.parseInt(baseSubRunKey.replace(/\D+/g, ''), 10);
  const runIndex = Number.isFinite(parsedIdx) && parsedIdx > 0 ? parsedIdx : 1;


  let v2Out: Awaited<ReturnType<typeof executeOrderV2SingleRun>>;
  try {
    const useSharedGroupBuild = !deps?.ensureImageTag && !deps?.ensureVerifierImageTag;
    let imagePairPromise: Promise<[string, string]>;
    if (useSharedGroupBuild) {
      if (!currentGroup.imagePairPromise) {
        const sharedSignal = currentGroup.groupBuildAbort?.signal;
        currentGroup.imagePairPromise = Promise.all([
          ensureOrderV2ImageTag(
            taskDir,
            ctx.workflow_id,
            ctx.source_digest,
            buildOrderV2TaskImage,
            allowDevUbuntuFallback,
            sharedSignal,
          ),
          ensureOrderV2VerifierImageTag(
            taskDir,
            ctx.workflow_id,
            ctx.source_digest,
            buildOrderV2VerifierImage,
            allowDevUbuntuFallback,
            sharedSignal,
          ),
        ]).catch((err) => {
          currentGroup.imagePairPromise = undefined;
          throw err;
        });
      }
      imagePairPromise = currentGroup.imagePairPromise;
    } else {
      imagePairPromise = Promise.all([
        deps?.ensureImageTag
          ? deps.ensureImageTag(taskDir, ctx.workflow_id, ctx.source_digest)
          : ensureOrderV2ImageTag(
              taskDir,
              ctx.workflow_id,
              ctx.source_digest,
              buildOrderV2TaskImage,
              allowDevUbuntuFallback,
              subAbort.signal,
            ),
        deps?.ensureVerifierImageTag
          ? deps.ensureVerifierImageTag(taskDir, ctx.workflow_id, ctx.source_digest)
          : deps?.ensureImageTag
            ? deps.ensureImageTag(taskDir, ctx.workflow_id, ctx.source_digest)
            : ensureOrderV2VerifierImageTag(
                taskDir,
                ctx.workflow_id,
                ctx.source_digest,
                buildOrderV2VerifierImage,
                allowDevUbuntuFallback,
                subAbort.signal,
              ),
      ]);
    }

    const [imageTag, verifierImageTag] = await Promise.race([
      imagePairPromise,
      new Promise<never>((_, reject) => {
        if (subAbort.signal.aborted) {
          reject(new Error('标定子任务已取消'));
          return;
        }
        subAbort.signal.addEventListener('abort', () => reject(new Error('标定子任务已取消')), { once: true });
      }),
    ]);
    subAbort.signal.throwIfAborted();
    const midAbortAfterBuild = getActiveAbortedCalibrationReason(groupKey);
    if (midAbortAfterBuild) {
      throw new Error(`同组早停联动取消：${midAbortAfterBuild}`);
    }

    if (ctx.run_config.skip_container_smoke !== true) {
      if (deps?.ensureContainerSmoke) {
        await deps.ensureContainerSmoke(taskDir, ctx.source_digest, imageTag, verifierImageTag, subAbort.signal);
      } else {
        await ensureOrderV2ContainerSmoke(taskDir, ctx.source_digest, imageTag, runOrderV2ContainerSmokeCheck, verifierImageTag, subAbort.signal);
      }
    }

    subAbort.signal.throwIfAborted();
    const midAbortAfterSmoke = getActiveAbortedCalibrationReason(groupKey);
    if (midAbortAfterSmoke) {
      throw new Error(`同组早停联动取消：${midAbortAfterSmoke}`);
    }

    v2Out = await (deps?.executeSingleRun ?? executeOrderV2SingleRun)({
      taskDir,
      imageTag,
      verifierImageTag,
      runIndex,
      runId: baseSubRunKey,
      model: targetModel,
      reasoningEffort: targetEffort,
      timeoutSec: effectiveTimeoutSec,
      abortSignal: subAbort.signal,
    });

    const outReward = Number((v2Out.metadata as any).verifier?.reward ?? (v2Out.metadata as any).reward ?? 0);
    const outRawScore = Number(
      (v2Out.metadata as any).verifier?.metrics?.normalized_score ??
        (v2Out.metadata as any).raw_score ??
        (outReward === 1 ? 1.0 : 0.0),
    );
    const outTimedOut = Boolean(
      (v2Out.metadata as any).timeout ??
        (v2Out.metadata as any).timed_out ??
        v2Out.metadata.termination_status === 'timeout',
    );

    if (!isDemo) {
      const passed = policy.strict_reward_one
        ? outReward === 1 && !outTimedOut && Math.abs(outRawScore - 1) <= 1e-6
        : outReward === 1;
      group.calObservations.set(baseSubRunKey, { passed, timedOut: outTimedOut });
      group.lastUpdatedAt = Date.now();

      const doomReason = evaluateMathematicalDoomReason(group.calObservations, policy);
      if (doomReason) {
        // 若是 5/5 刚收官未达标（如 0/5），仅在仍有在途同伴（如 demo_run）时写入联动取消并 abort 同伴
        const hasOtherInFlight = [...group.controllers].some((c) => c !== subAbort && !c.signal.aborted);
        if (group.calObservations.size < policy.calibration_runs || hasOtherInFlight) {
          triggerInFlightAleCalibrationAbort(groupKey, doomReason, subAbort);
        }
      }
    }
  } catch (err) {
    group.sawErrorOrAbort = true;
    group.lastUpdatedAt = Date.now();
    const groupReason = getActiveAbortedCalibrationReason(groupKey);
    if (groupReason && !ctx.signal?.aborted) {
      throw new Error(`同组早停联动取消：${groupReason}`);
    }
    throw err;
  } finally {
    ctx.signal?.removeEventListener('abort', onParentAbort);
    group.controllers.delete(subAbort);
    group.lastUpdatedAt = Date.now();
    if (group.controllers.size === 0) {
      const existingAbort = abortedCalibrationGroups.get(groupKey);
      if (existingAbort) {
        existingAbort.expiresAt = Math.max(existingAbort.expiresAt, Date.now() + ABORTED_CALIBRATION_GROUP_TTL_MS);
        activeCalibrationGroups.delete(groupKey);
      } else if (
        group.calObservations.size >= policy.calibration_runs ||
        group.sawErrorOrAbort ||
        ctx.signal?.aborted ||
        subAbort.signal.aborted
      ) {
        activeCalibrationGroups.delete(groupKey);
      }
    }
    pruneStaleAleCalibrationGroups();
  }

  const finalReward: 0 | 1 =
    ((v2Out.metadata as any).verifier?.reward ?? (v2Out.metadata as any).reward) === 1 ? 1 : 0;
  const finalScore = Number(
    (v2Out.metadata as any).verifier?.metrics?.normalized_score ??
      (v2Out.metadata as any).raw_score ??
      (finalReward === 1 ? 1.0 : 0.0),
  );
  const finalTokens = Number(
    (v2Out.metadata as any).trajectory_tokens_cl100k_base_observable ??
      (v2Out.metadata as any).trajectory_tokens_cl100k ??
      0,
  );
  const finalProfCalls = Number(
    (v2Out.metadata as any).professional_calls ??
      (v2Out.metadata as any).professional_software_calls ??
      0,
  );
  const finalTimedOut = Boolean(
    (v2Out.metadata as any).timeout ??
      (v2Out.metadata as any).timed_out ??
      v2Out.metadata.termination_status === 'timeout',
  );

  return {
    passed: true,
    sub_run_key: baseSubRunKey,
    phase: role,
    model: targetModel,
    reasoning_effort: targetEffort,
    run_success: finalReward === 1,
    reward: finalReward,
    normalized_score: finalScore,
    failed_items: v2Out.failedItems ?? [],
    tool_calls: v2Out.metadata.tool_calls,
    professional_software_calls: finalProfCalls,
    professional_software_breakdown: v2Out.metadata.professional_software_breakdown,
    declared_prof_software: declaredProfSoftware,
    total_tokens: finalTokens,
    termination_status: v2Out.metadata.termination_status ?? (finalTimedOut ? 'timeout' : 'completed'),
    metadata: v2Out.metadata,
    run_dir: v2Out.runDir,
  };
}

/** 自动程序只保留原始子运行观测，不推断内容错误归因或替用户选择返修范围。 */
export function buildAleCalibrationRepairEvaluation(params: {
  sub_runs: ReadonlyArray<RecordedSubRun>;
  decision?: SubRunDecision;
  policy?: AleCalibrationPolicy;
  reason?: string | null;
}): RepairEvaluationJson | null {
  return null;
}
