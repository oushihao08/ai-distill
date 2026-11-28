/**
 * 职责：跨项目共用的“事务式多子运行组（Transactional Run-Group）”状态机、屏障收束、早停撤单与失分热点诊断引擎。
 * 主要公开入口：
 * - `defaultExtractObservation()`：标准化提取单条子运行的分数、reward、超时、工具调用与 Token 指标。
 * - `planTransactionalRunGroup()`：纯函数事务编排器（支持 `K+M` 标定+对照 与 `model_panel` 多模型作答评分矩阵）。
 * - `buildRunGroupRepairEvaluation()`：通用失分热点聚合与“同值全灭”判分器误伤识别器。
 * - `defineRunGroupCustomStep()`：声明式构建完整 `CustomStepDefinition` 的高层工厂函数。
 */
import { createHash } from 'node:crypto';
import type {
  PlannedSubRunSpec,
  RecordedSubRun,
  RepairEvaluationJson,
  SubRunDecision,
  SubRunPlanContext,
} from '../custom-steps/contract';
import type {
  BuiltRunGroupStep,
  CalibrationControlTopology,
  DefineRunGroupStepOptions,
  ModelPanelTopology,
  NormalizedUnitObservation,
  RunGroupCoordinatorSpec,
  RunGroupTopology,
} from './contract';

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export function deriveDeterministicGroupId(workflowId: string, sourceDigest: string, presetKey: string): string {
  const hex = createHash('sha256')
    .update(`${workflowId}:${sourceDigest}:${presetKey}`)
    .digest('hex');
  return `rg-${hex.slice(0, 16)}`;
}

/** 通用观测提取器：兼容 Order v2 metadata、ALE V1 run_summary、Harbor/初牛 rollout 与通用多模型评分结果。 */
export function defaultExtractObservation(
  run: RecordedSubRun,
  topology: RunGroupTopology,
): NormalizedUnitObservation {
  const res = (run.result ?? {}) as Record<string, any>;
  const summary = (res.run_summary ?? res.metadata ?? res) as Record<string, any>;
  const key = run.sub_run_key.replace(/__regrade$/, '');

  const cohort: NormalizedUnitObservation['cohort'] =
    topology.kind === 'model_panel'
      ? 'panel'
      : key.startsWith('demo_') || key.startsWith('ctrl_') || res.phase === 'clean_trajectory' || res.cohort === 'control'
        ? 'control'
        : 'calibration';

  const errText = String(run.error ?? res.failure_reason ?? '');
  const infraError =
    Boolean(res.infra_error) ||
    summary.termination_status === 'infra_error' ||
    (run.status === 'failed' && !res.run_summary && !res.metadata && res.score_100 === undefined && res.normalized_score === undefined && res.raw_score === undefined) ||
    /基础设施|沙箱启动失败|环境异常|Docker|spawn\s+ENOENT/i.test(errText);

  const antiHack = Boolean(res.anti_hack_triggered);
  const timedOut =
    Boolean(res.timed_out ?? summary.timed_out) ||
    summary.termination_status === 'timeout' ||
    /超时|timed?\s*out/i.test(errText);

  // 归一化分数解析（同时支持 0..1 与 0..100）
  let score01 = 0;
  let score100 = 0;
  if (typeof res.score_100 === 'number' && Number.isFinite(res.score_100)) {
    score100 = res.score_100;
    score01 = res.score_100 / 100;
  } else {
    const raw01 =
      typeof summary.normalized_score === 'number'
        ? summary.normalized_score
        : typeof summary.raw_score === 'number'
          ? summary.raw_score
          : typeof res.normalized_score === 'number'
            ? res.normalized_score
            : typeof res.score_01 === 'number'
              ? res.score_01
              : 0;
    score01 = Number.isFinite(raw01) ? raw01 : 0;
    score100 = score01 * 100;
  }

  const reward =
    typeof summary.reward === 'number' && Number.isFinite(summary.reward)
      ? summary.reward
      : typeof res.reward === 'number' && Number.isFinite(res.reward)
        ? res.reward
        : null;

  const strictOne = topology.kind === 'calibration_plus_control' && Boolean(topology.calibration.strict_reward_one);
  const rawPassed = Boolean(summary.success ?? res.trial_passed ?? res.passed);
  const passed =
    !infraError &&
    !antiHack &&
    !timedOut &&
    (strictOne
      ? (reward !== null ? reward === 1 : Math.abs(score01 - 1) <= 1e-6 && rawPassed)
      : rawPassed);

  const durationSec = num(summary.duration_seconds ?? summary.duration_sec, num(res.duration_minutes, 0) * 60);
  const durationMinutes = num(res.duration_minutes, durationSec / 60);
  const toolCalls = num(summary.tool_calls ?? res.tool_calls ?? summary.steps ?? res.turns, 0);
  const turns = num(res.turns ?? summary.turns ?? toolCalls, 0);
  const trajectoryTokens = num(
    summary.trajectory_tokens_cl100k ?? summary.total_tokens ?? res.trajectory_tokens ?? res.total_tokens,
    0,
  );
  const uncachedInputTokens = num(res.uncached_input_tokens ?? summary.uncached_input_tokens, 0);
  const profCalls = num(summary.professional_software_calls ?? res.professional_software_calls, 0);

  return {
    sub_run_key: key,
    cohort,
    status: run.status,
    infra_error: infraError,
    anti_hack_triggered: antiHack,
    timed_out: timedOut,
    passed,
    score_01: score01,
    score_100: score100,
    reward,
    model: typeof (res.model ?? summary.model) === 'string' ? String(res.model ?? summary.model) : null,
    judge_model: typeof res.judge_model === 'string' ? res.judge_model : null,
    duration_minutes: durationMinutes,
    turns,
    tool_calls: toolCalls,
    trajectory_tokens: trajectoryTokens,
    uncached_input_tokens: uncachedInputTokens,
    prof_software_calls: profCalls,
    error: run.error,
    raw_result: run.result,
  };
}

/** 扫描各子任务评分细项（grade_items / verifier_items / items），自动定位全灭判据与 >=3 路同值判分器误伤。 */
export function buildRunGroupRepairEvaluation(params: {
  sub_runs: ReadonlyArray<RecordedSubRun>;
  decision?: SubRunDecision;
  topology?: RunGroupTopology;
}): RepairEvaluationJson {
  const { sub_runs, decision, topology } = params;
  const itemFailCounts = new Map<string, { fails: number; total: number; samples: unknown[] }>();

  for (const r of sub_runs) {
    const items =
      (r.result as any)?.grade_items ??
      (r.result as any)?.verifier_items ??
      (r.result as any)?.grade?.items ??
      (r.result as any)?.items;
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      const cid = String(item?.criterion_id ?? item?.id ?? 'unknown');
      const cur = itemFailCounts.get(cid) ?? { fails: 0, total: 0, samples: [] };
      cur.total += 1;
      const itemPassed =
        item?.passed !== undefined
          ? Boolean(item.passed)
          : typeof item?.score === 'number' && typeof item?.max_score === 'number' && item.max_score > 0
            ? item.score >= item.max_score - 1e-6
            : false;
      if (!itemPassed) {
        cur.fails += 1;
        if (cur.samples.length < 4 && item?.observed !== undefined) {
          cur.samples.push(item.observed);
        }
      }
      itemFailCounts.set(cid, cur);
    }
  }

  const hotspots = [...itemFailCounts.entries()]
    .filter(([, v]) => v.fails > 0 && v.total > 0)
    .map(([criterion_id, v]) => ({
      criterion_id,
      fail_rate: Number((v.fails / v.total).toFixed(3)),
      observed_samples: v.samples,
    }))
    .sort((a, b) => b.fail_rate - a.fail_rate)
    .slice(0, 8);

  const reason =
    decision && ('reason' in decision)
      ? decision.reason
      : '多路运行组未通过准入校验';
  const summary = (decision && 'summary' in decision ? decision.summary : undefined) ?? {};
  const passCount = typeof summary.calibration_pass_count === 'number'
    ? summary.calibration_pass_count
    : typeof summary.panel_pass_count === 'number'
      ? summary.panel_pass_count
      : undefined;
  const totalRuns = typeof summary.calibration_total_runs === 'number'
    ? summary.calibration_total_runs
    : typeof summary.panel_total_slots === 'number'
      ? summary.panel_total_slots
      : sub_runs.length;

  const identicalFailCriteria: string[] = [];
  for (const h of hotspots) {
    if (h.fail_rate < 1.0 || h.observed_samples.length < 3) continue;
    const serialized = h.observed_samples.map((s) => {
      try {
        return JSON.stringify(s);
      } catch {
        return String(s);
      }
    });
    if (new Set(serialized).size === 1 && serialized[0] !== 'null' && serialized[0] !== 'undefined') {
      identicalFailCriteria.push(h.criterion_id);
    }
  }

  let verdict: RepairEvaluationJson['verdict'] = 'needs_prompt_and_grader_patch';
  let recommendedScope: RepairEvaluationJson['recommended_scope'] = 'incremental_question_patch';
  const actions: string[] = [];

  if (/基础设施|沙箱启动|unmeasured|超时|防 Hack/i.test(reason)) {
    verdict = 'verify_gate_blocked';
    recommendedScope = 'grader_only_regrade';
    actions.push(`修复运行环境、超时或判分脚本异常（${reason}），确认后可用 regrade_only 秒级离线重评`);
  } else if (/超出上限|偏易|突破上限|too_easy/i.test(reason)) {
    verdict = 'too_easy_tighten';
    recommendedScope = 'incremental_question_patch';
    actions.push('收紧题面剧透线索或补充真实领域内生约束，将通过率收束至目标区间，随后重新运行整组');
  } else if (identicalFailCriteria.length > 0 && (passCount ?? 0) === 0) {
    verdict = 'needs_grader_patch';
    recommendedScope = 'grader_only_regrade';
    actions.push(
      `【同值全灭告警】判据 [${identicalFailCriteria.join(', ')}] 在 >=3 条独立轨迹产出完全一致的观测值却全部失分，优先核查真值或提取容差并使用 regrade_only 秒级重评`,
    );
  } else if (/偏难|未达下限|不可能达到|0\//i.test(reason)) {
    const allFailIds = hotspots.filter((h) => h.fail_rate >= 1.0).map((h) => h.criterion_id);
    if (allFailIds.length > 0 && allFailIds.length <= 2) {
      verdict = 'needs_grader_patch';
      recommendedScope = 'grader_only_regrade';
      actions.push(`核查 100% 全灭判据 [${allFailIds.join(', ')}] 是否存在列名/嵌套/单位误判；仅修判分器可直接秒级重评`);
    } else {
      verdict = 'too_hard_relax';
      recommendedScope = 'incremental_question_patch';
      actions.push('消除题面隐含歧义或过度苛刻的隐性条件，将通过率回调至目标窗口');
    }
  } else {
    actions.push(`针对未达标原因调整题包或判分契约：${reason}`);
  }

  const targetRange: [number, number] | undefined =
    topology?.kind === 'calibration_plus_control'
      ? topology.calibration.pass_range
      : topology?.kind === 'model_panel' && topology.pass_range
        ? topology.pass_range
        : undefined;

  return {
    schema_version: 'custom_repair_eval_v1',
    verdict,
    recommended_scope: recommendedScope,
    ...(typeof passCount === 'number' ? { pass_count: passCount } : {}),
    total_runs: totalRuns,
    ...(targetRange ? { target_pass_range: targetRange } : {}),
    failed_criteria_hotspots: hotspots,
    action_items: actions,
    notes: reason,
    generated_at: new Date().toISOString(),
    updated_by: 'auto_diagnostic',
  };
}

function planCalibrationPlusControl(
  ctx: SubRunPlanContext,
  topology: CalibrationControlTopology,
  spec: RunGroupCoordinatorSpec,
  groupId: string,
  effectiveRuns: ReadonlyArray<RecordedSubRun>,
): SubRunDecision {
  const extract = spec.extractObservation ?? defaultExtractObservation;
  const calCfg = topology.calibration;
  const ctrlCfg = topology.control && topology.control.required_passes > 0 ? topology.control : undefined;
  const [minPass, maxPass] = calCfg.pass_range;
  const failFastImpossible = calCfg.fail_fast_impossible !== false;

  const calRuns = effectiveRuns.filter((r) => {
    const k = r.sub_run_key.replace(/__regrade$/, '');
    return k.startsWith('cal_run_');
  });
  const ctrlRuns = effectiveRuns.filter((r) => {
    const k = r.sub_run_key.replace(/__regrade$/, '');
    return k.startsWith('demo_run_') || k.startsWith('ctrl_run_');
  });

  const calDone = calRuns.filter((r) => r.status === 'succeeded' || r.status === 'failed');
  const calActive = calRuns.filter((r) => r.status === 'waiting' || r.status === 'running');
  const ctrlDone = ctrlRuns.filter((r) => r.status === 'succeeded' || r.status === 'failed');
  const ctrlActive = ctrlRuns.filter((r) => r.status === 'waiting' || r.status === 'running');

  const calObs = calDone.map((r) => extract(r, topology));
  const ctrlObs = ctrlDone.map((r) => extract(r, topology));
  const allObs = [...calObs, ...ctrlObs];

  const calPasses = calObs.filter((o) => o.passed).length;
  const calTimeouts = calObs.filter((o) => o.timed_out).length;
  const ctrlPasses = ctrlObs.filter((o) => o.passed).length;
  const remainingCal = Math.max(0, calCfg.runs - calDone.length);

  const baseSummary: Record<string, unknown> = {
    group_id: groupId,
    topology_kind: 'calibration_plus_control',
    preset: topology.preset_key,
    calibration_model: calCfg.model,
    reasoning_effort: calCfg.reasoning_effort,
    calibration_completed: calDone.length,
    calibration_total_runs: calCfg.runs,
    calibration_pass_count: calPasses,
    calibration_timeout_count: calTimeouts,
    target_pass_range: [minPass, maxPass],
    control_required: ctrlCfg?.required_passes ?? 0,
    control_completed: ctrlDone.length,
    control_pass_count: ctrlPasses,
  };

  // 1. 基础设施或防 Hack 红线：立即事务级早停并取消同组全部在途/待领任务
  const infraHit = allObs.find((o) => o.infra_error || o.anti_hack_triggered);
  if (infraHit) {
    const reason = infraHit.anti_hack_triggered
      ? `子任务 ${infraHit.sub_run_key} 触发防篡改/防 Hack 红线（${infraHit.error || '违规产物'}），整组中止撤单`
      : `子任务 ${infraHit.sub_run_key} 遇到基础设施异常（${infraHit.error || '执行器错误'}），整组中止撤单`;
    const d: SubRunDecision = {
      action: 'early_stop_failed',
      reason,
      progress_label: `异常早停（${infraHit.sub_run_key}）`,
      cancel_waiting_sub_runs: true,
      summary: { ...baseSummary, early_stopped: true, stop_reason: 'infra_or_antihack' },
    };
    return { ...d, repair_evaluation: buildRunGroupRepairEvaluation({ sub_runs: effectiveRuns, decision: d, topology }) };
  }

  // 2. 超时熔断门控（如 formal_5 的 >=3 超时判 unmeasured）
  if (typeof calCfg.abort_at_timeouts === 'number' && calTimeouts >= calCfg.abort_at_timeouts) {
    const reason = `标定组已有 ${calTimeouts}/${calCfg.runs} 路超时（>=${calCfg.abort_at_timeouts}），依规范判定为 unmeasured（未测得），整组中止撤单`;
    const d: SubRunDecision = {
      action: 'early_stop_failed',
      reason,
      progress_label: `超时熔断 unmeasured（${calTimeouts}/${calCfg.runs}）`,
      cancel_waiting_sub_runs: true,
      summary: { ...baseSummary, early_stopped: true, unmeasured: true, stop_reason: 'unmeasured_timeout' },
    };
    return { ...d, repair_evaluation: buildRunGroupRepairEvaluation({ sub_runs: effectiveRuns, decision: d, topology }) };
  }

  // 3. 通过数突破上限（题目偏易）：立即早停撤单，释放其余在途槽位
  if (calPasses > maxPass) {
    const reason = `标定组已通过 ${calPasses}/${calDone.length} 路，超出目标上限 ${maxPass}/${calCfg.runs}（题目偏易），自动早停撤单`;
    const d: SubRunDecision = {
      action: 'early_stop_failed',
      reason,
      progress_label: `早停未过：${calPasses}/${calDone.length} 超上限（偏易）`,
      cancel_waiting_sub_runs: true,
      summary: { ...baseSummary, early_stopped: true, stop_reason: 'too_easy' },
    };
    return { ...d, repair_evaluation: buildRunGroupRepairEvaluation({ sub_runs: effectiveRuns, decision: d, topology }) };
  }

  // 4. 数学必败早停：剩余未完场全过也无法达到 minPass
  if (failFastImpossible && calDone.length > 0 && calPasses + remainingCal < minPass) {
    const reason = `标定组已完成 ${calDone.length}/${calCfg.runs} 路仅通过 ${calPasses} 路，剩余 ${remainingCal} 路即使全过也无法达到下限 ${minPass}（题目偏难或判分误杀），自动早停撤单`;
    const d: SubRunDecision = {
      action: 'early_stop_failed',
      reason,
      progress_label: `早停未过：${calPasses}/${calDone.length} 已无望达标`,
      cancel_waiting_sub_runs: true,
      summary: { ...baseSummary, early_stopped: true, stop_reason: 'too_hard' },
    };
    return { ...d, repair_evaluation: buildRunGroupRepairEvaluation({ sub_runs: effectiveRuns, decision: d, topology }) };
  }

  // 5. 规划首波或补波子任务（每个子任务固定占 1 个队列槽位；如 5+1 并发同发 6 个子任务）
  const calExistingKeys = new Set(calRuns.map((r) => r.sub_run_key.replace(/__regrade$/, '')));
  const ctrlExistingKeys = new Set(ctrlRuns.map((r) => r.sub_run_key.replace(/__regrade$/, '')));
  const nextWave: PlannedSubRunSpec[] = [];

  for (let i = 1; i <= calCfg.runs; i += 1) {
    const key = `cal_run_${String(i).padStart(2, '0')}`;
    if (!calExistingKeys.has(key)) {
      nextWave.push({
        sub_run_key: key,
        config: { group_id: groupId, preset: topology.preset_key },
        input: {
          group_id: groupId,
          cohort: 'calibration',
          phase: 'calibration',
          run_index: i,
          model: calCfg.model,
          reasoning_effort: calCfg.reasoning_effort,
          ...(calCfg.harness ? { harness: calCfg.harness } : {}),
          timeout_minutes: topology.timeout_minutes,
        },
      });
    }
  }

  if (ctrlCfg && ctrlCfg.schedule === 'concurrent' && ctrlPasses < ctrlCfg.required_passes) {
    const waveSize = Math.min(ctrlCfg.parallel_attempts, ctrlCfg.max_attempts);
    for (let k = 1; k <= waveSize; k += 1) {
      const key = `demo_run_${String(k).padStart(2, '0')}`;
      if (!ctrlExistingKeys.has(key)) {
        nextWave.push({
          sub_run_key: key,
          config: { group_id: groupId, preset: topology.preset_key },
          input: {
            group_id: groupId,
            cohort: 'control',
            phase: 'clean_trajectory',
            run_index: k,
            model: ctrlCfg.model,
            reasoning_effort: ctrlCfg.reasoning_effort,
            ...(ctrlCfg.harness ? { harness: ctrlCfg.harness } : {}),
            timeout_minutes: topology.timeout_minutes,
          },
        });
      }
    }
  }

  if (nextWave.length > 0) {
    return {
      action: 'enqueue',
      next_sub_runs: nextWave,
      progress_label: ctrlCfg && ctrlCfg.schedule === 'concurrent'
        ? `${topology.label}：标定 ${calDone.length}/${calCfg.runs}（过 ${calPasses}）｜示范 ${ctrlDone.length}/${ctrlCfg.max_attempts}（过 ${ctrlPasses}）`
        : `${topology.label}：标定 ${calDone.length}/${calCfg.runs}（已过 ${calPasses}）`,
      summary: baseSummary,
    };
  }

  // 6. 事务屏障（Barrier）：标定组未全员收齐前严禁提前结算
  if (calDone.length < calCfg.runs || calActive.length > 0) {
    return {
      action: 'wait',
      progress_label: ctrlCfg
        ? `屏障等待中：标定 ${calDone.length}/${calCfg.runs}（过 ${calPasses}）｜示范 ${ctrlDone.length}/${ctrlRuns.length}（过 ${ctrlPasses}）`
        : `屏障等待中：标定 ${calDone.length}/${calCfg.runs}（已过 ${calPasses}，在途 ${calActive.length}）`,
      summary: baseSummary,
    };
  }

  // 7. 标定组全员完赛后复核通过区间与均值门槛
  if (calPasses < minPass || calPasses > maxPass) {
    const reason = `标定完赛 ${calPasses}/${calCfg.runs} 通过，未落入目标区间 [${minPass}, ${maxPass}]`;
    const d: SubRunDecision = {
      action: 'early_stop_failed',
      reason,
      progress_label: `标定未达标（${calPasses}/${calCfg.runs}）`,
      cancel_waiting_sub_runs: true,
      summary: baseSummary,
    };
    return { ...d, repair_evaluation: buildRunGroupRepairEvaluation({ sub_runs: effectiveRuns, decision: d, topology }) };
  }

  const avgTools = calObs.reduce((s, o) => s + o.tool_calls, 0) / Math.max(1, calObs.length);
  const avgTokens = calObs.reduce((s, o) => s + o.trajectory_tokens, 0) / Math.max(1, calObs.length);
  const avgProf = calObs.reduce((s, o) => s + o.prof_software_calls, 0) / Math.max(1, calObs.length);
  const enrichedSummary = {
    ...baseSummary,
    avg_tool_calls: Number(avgTools.toFixed(2)),
    avg_trajectory_tokens: Math.round(avgTokens),
    avg_professional_software_calls: Number(avgProf.toFixed(2)),
  };

  if (typeof calCfg.min_avg_tool_calls === 'number' && avgTools < calCfg.min_avg_tool_calls) {
    const reason = `标定组平均工具调用数 ${avgTools.toFixed(1)} 低于门槛 ${calCfg.min_avg_tool_calls}`;
    const d: SubRunDecision = { action: 'failed', reason, progress_label: '工具调用深度不足', summary: enrichedSummary };
    return { ...d, repair_evaluation: buildRunGroupRepairEvaluation({ sub_runs: effectiveRuns, decision: d, topology }) };
  }
  if (typeof calCfg.min_avg_tokens === 'number' && avgTokens < calCfg.min_avg_tokens) {
    const reason = `标定组平均轨迹 Token ${Math.round(avgTokens)} 低于门槛 ${calCfg.min_avg_tokens}`;
    const d: SubRunDecision = { action: 'failed', reason, progress_label: '轨迹 Token 深度不足', summary: enrichedSummary };
    return { ...d, repair_evaluation: buildRunGroupRepairEvaluation({ sub_runs: effectiveRuns, decision: d, topology }) };
  }
  if (typeof calCfg.min_avg_prof_software_calls === 'number' && avgProf < calCfg.min_avg_prof_software_calls) {
    const reason = `标定组平均专业软件调用 ${avgProf.toFixed(1)} 低于门槛 ${calCfg.min_avg_prof_software_calls}`;
    const d: SubRunDecision = { action: 'failed', reason, progress_label: '专业软件调用不足', summary: enrichedSummary };
    return { ...d, repair_evaluation: buildRunGroupRepairEvaluation({ sub_runs: effectiveRuns, decision: d, topology }) };
  }

  // 8. 核验可选 +M 示范/对照队列屏障
  if (ctrlCfg) {
    if (ctrlPasses < ctrlCfg.required_passes) {
      if (ctrlActive.length > 0) {
        return {
          action: 'wait',
          progress_label: `标定已过（${calPasses}/${calCfg.runs}），等待示范收尾（在途 ${ctrlActive.length}）`,
          summary: enrichedSummary,
        };
      }
      if (ctrlRuns.length < ctrlCfg.max_attempts) {
        const remainBudget = ctrlCfg.max_attempts - ctrlRuns.length;
        const batchCount = Math.min(ctrlCfg.parallel_attempts, remainBudget);
        const retrySpecs: PlannedSubRunSpec[] = [];
        for (let offset = 1; offset <= batchCount; offset += 1) {
          const idx = ctrlRuns.length + offset;
          retrySpecs.push({
            sub_run_key: `demo_run_${String(idx).padStart(2, '0')}`,
            config: { group_id: groupId, preset: topology.preset_key },
            input: {
              group_id: groupId,
              cohort: 'control',
              phase: 'clean_trajectory',
              run_index: idx,
              model: ctrlCfg.model,
              reasoning_effort: ctrlCfg.reasoning_effort,
              ...(ctrlCfg.harness ? { harness: ctrlCfg.harness } : {}),
              timeout_minutes: topology.timeout_minutes,
            },
          });
        }
        return {
          action: 'enqueue',
          next_sub_runs: retrySpecs,
          progress_label: `标定已过（${calPasses}/${calCfg.runs}），补采示范轨迹（${ctrlRuns.length + 1}..${ctrlRuns.length + batchCount}/${ctrlCfg.max_attempts}）`,
          summary: enrichedSummary,
        };
      }
      const reason = `标定组已达标（${calPasses}/${calCfg.runs}），但示范模型 ${ctrlCfg.model} 尝试 ${ctrlDone.length} 路仅通过 ${ctrlPasses} 路（要求 >=${ctrlCfg.required_passes}）`;
      const d: SubRunDecision = {
        action: 'failed',
        reason,
        progress_label: `示范轨迹未达标（${ctrlPasses}/${ctrlDone.length}）`,
        summary: enrichedSummary,
      };
      return { ...d, repair_evaluation: buildRunGroupRepairEvaluation({ sub_runs: effectiveRuns, decision: d, topology }) };
    }
  }

  // 9. 执行项目级附加全组验收钩子（若有）
  if (spec.verifyCompletedBarrier) {
    const extra = spec.verifyCompletedBarrier({
      topology,
      observations: allObs,
      base_summary: enrichedSummary,
    });
    if (!extra.ok) {
      const merged = { ...enrichedSummary, ...(extra.summary_patch ?? {}) };
      const d: SubRunDecision = {
        action: 'failed',
        reason: extra.reason,
        progress_label: `附加门禁未通过：${extra.reason.slice(0, 36)}`,
        summary: merged,
      };
      const baseEval = buildRunGroupRepairEvaluation({ sub_runs: effectiveRuns, decision: d, topology });
      return {
        ...d,
        repair_evaluation: {
          ...baseEval,
          ...(extra.verdict ? { verdict: extra.verdict } : {}),
          ...(extra.recommended_scope ? { recommended_scope: extra.recommended_scope } : {}),
          ...(extra.action_items?.length ? { action_items: extra.action_items } : {}),
        },
      };
    }
    Object.assign(enrichedSummary, extra.summary_patch ?? {});
  }

  return {
    action: 'succeeded',
    progress_label: ctrlCfg
      ? `${topology.label} 达标（标定 ${calPasses}/${calCfg.runs} + 示范 ${ctrlPasses}/${ctrlDone.length}）`
      : `${topology.label} 达标（${calPasses}/${calCfg.runs}）`,
    cancel_waiting_sub_runs: ctrlActive.length > 0,
    summary: {
      ...enrichedSummary,
      qualified: true,
    },
  };
}

function evaluatePanelSlotPass(obs: NormalizedUnitObservation, slotCfg: ModelPanelTopology['slots'][number], topology: ModelPanelTopology): { passed: boolean; violationReason?: string } {
  if (topology.verdict_mode === 'all_below_max_score') {
    const cap = slotCfg.max_score_100 ?? topology.default_max_score_100 ?? 60;
    const ok = obs.score_100 <= cap + 1e-6;
    return ok
      ? { passed: true }
      : { passed: false, violationReason: `槽位 ${slotCfg.slot_key}（${slotCfg.model}）得分 ${obs.score_100.toFixed(1)} 突破上限 ${cap} 分（题目偏易）` };
  }
  if (topology.verdict_mode === 'all_above_min_score') {
    const floor = slotCfg.min_score_100 ?? topology.default_min_score_100 ?? 60;
    const ok = obs.score_100 + 1e-6 >= floor;
    return ok
      ? { passed: true }
      : { passed: false, violationReason: `槽位 ${slotCfg.slot_key}（${slotCfg.model}）得分 ${obs.score_100.toFixed(1)} 低于下限 ${floor} 分` };
  }
  // pass_count_in_range
  if (typeof slotCfg.min_score_100 === 'number') {
    return { passed: obs.score_100 + 1e-6 >= slotCfg.min_score_100 };
  }
  if (typeof slotCfg.max_score_100 === 'number') {
    return { passed: obs.score_100 <= slotCfg.max_score_100 + 1e-6 };
  }
  return { passed: obs.passed };
}

function planModelPanel(
  ctx: SubRunPlanContext,
  topology: ModelPanelTopology,
  spec: RunGroupCoordinatorSpec,
  groupId: string,
  effectiveRuns: ReadonlyArray<RecordedSubRun>,
): SubRunDecision {
  const extract = spec.extractObservation ?? defaultExtractObservation;
  const slotMap = new Map(topology.slots.map((s) => [s.slot_key, s]));
  const panelRuns = effectiveRuns.filter((r) => slotMap.has(r.sub_run_key.replace(/__regrade$/, '')));
  const doneRuns = panelRuns.filter((r) => r.status === 'succeeded' || r.status === 'failed');
  const activeRuns = panelRuns.filter((r) => r.status === 'waiting' || r.status === 'running');
  const obsList = doneRuns.map((r) => extract(r, topology));

  const slotEvaluations = obsList.map((obs) => ({
    obs,
    eval: evaluatePanelSlotPass(obs, slotMap.get(obs.sub_run_key)!, topology),
  }));
  const passCount = slotEvaluations.filter((x) => x.eval.passed).length;

  const baseSummary: Record<string, unknown> = {
    group_id: groupId,
    topology_kind: 'model_panel',
    preset: topology.preset_key,
    verdict_mode: topology.verdict_mode,
    panel_completed_slots: doneRuns.length,
    panel_total_slots: topology.slots.length,
    panel_pass_count: passCount,
    slot_scores: Object.fromEntries(obsList.map((o) => [o.sub_run_key, { model: o.model, judge_model: o.judge_model, score_100: Number(o.score_100.toFixed(2)), passed: slotEvaluations.find((e) => e.obs.sub_run_key === o.sub_run_key)?.eval.passed ?? false }])),
  };

  // 1. 基础设施或防 Hack 红线早停
  const infraHit = obsList.find((o) => o.infra_error || o.anti_hack_triggered);
  if (infraHit) {
    const reason = infraHit.anti_hack_triggered
      ? `模型槽 ${infraHit.sub_run_key} 触发防 Hack 红线（${infraHit.error || '违规'}），整组早停撤单`
      : `模型槽 ${infraHit.sub_run_key} 遇到执行环境异常（${infraHit.error || '异常'}），整组早停撤单`;
    const d: SubRunDecision = {
      action: 'early_stop_failed',
      reason,
      progress_label: `异常早停（${infraHit.sub_run_key}）`,
      cancel_waiting_sub_runs: true,
      summary: { ...baseSummary, early_stopped: true },
    };
    return { ...d, repair_evaluation: buildRunGroupRepairEvaluation({ sub_runs: effectiveRuns, decision: d, topology }) };
  }

  // 2. 单模型一票否决早停（all_below_max_score 或 all_above_min_score 模式下）
  const failFast = topology.fail_fast_on_slot_violation !== false;
  if (failFast && (topology.verdict_mode === 'all_below_max_score' || topology.verdict_mode === 'all_above_min_score')) {
    const violated = slotEvaluations.find((x) => !x.eval.passed);
    if (violated) {
      const reason = `${violated.eval.violationReason ?? `槽位 ${violated.obs.sub_run_key} 未通过红线`}，自动取消其余在途模型`;
      const d: SubRunDecision = {
        action: 'early_stop_failed',
        reason,
        progress_label: `早停撤单（${violated.obs.sub_run_key} 未过红线）`,
        cancel_waiting_sub_runs: true,
        summary: { ...baseSummary, early_stopped: true },
      };
      return { ...d, repair_evaluation: buildRunGroupRepairEvaluation({ sub_runs: effectiveRuns, decision: d, topology }) };
    }
  }

  // 3. 将全部未派发的模型槽位展开为 1 槽 1 任务的原子子任务组（如 4 模型 = 4 个并行单槽子任务）
  const existingKeys = new Set(panelRuns.map((r) => r.sub_run_key.replace(/__regrade$/, '')));
  const nextWave: PlannedSubRunSpec[] = [];
  topology.slots.forEach((slot, idx) => {
    if (!existingKeys.has(slot.slot_key)) {
      nextWave.push({
        sub_run_key: slot.slot_key,
        config: { group_id: groupId, preset: topology.preset_key },
        input: {
          group_id: groupId,
          cohort: 'panel',
          slot_index: idx + 1,
          slot_key: slot.slot_key,
          model: slot.model,
          provider_or_harness: slot.provider_or_harness,
          harness: slot.provider_or_harness,
          ...(slot.reasoning_effort ? { reasoning_effort: slot.reasoning_effort } : {}),
          ...(slot.judge_model ? { judge_model: slot.judge_model } : {}),
          timeout_minutes: topology.timeout_minutes,
          ...(slot.extra_input ?? {}),
        },
      });
    }
  });

  if (nextWave.length > 0) {
    return {
      action: 'enqueue',
      next_sub_runs: nextWave,
      progress_label: `${topology.label}：已完成 ${doneRuns.length}/${topology.slots.length} 模型槽`,
      summary: baseSummary,
    };
  }

  // 4. 全员屏障（Barrier）：必须收齐面板内全部模型结果才进入终态判定
  if (doneRuns.length < topology.slots.length || activeRuns.length > 0) {
    return {
      action: 'wait',
      progress_label: `屏障等待中：已完成 ${doneRuns.length}/${topology.slots.length} 模型槽（在途 ${activeRuns.length}）`,
      summary: baseSummary,
    };
  }

  // 5. 面板综合裁决与质量门槛
  if (topology.verdict_mode === 'pass_count_in_range') {
    const [lo, hi] = topology.pass_range ?? [1, topology.slots.length];
    if (passCount < lo || passCount > hi) {
      const reason = `多模型面板通过 ${passCount}/${topology.slots.length} 槽，未落入目标区间 [${lo}, ${hi}]`;
      const d: SubRunDecision = { action: 'failed', reason, progress_label: `面板未达标（${passCount}/${topology.slots.length}）`, summary: baseSummary };
      return { ...d, repair_evaluation: buildRunGroupRepairEvaluation({ sub_runs: effectiveRuns, decision: d, topology }) };
    }
  } else {
    const failedSlot = slotEvaluations.find((x) => !x.eval.passed);
    if (failedSlot) {
      const reason = failedSlot.eval.violationReason ?? `槽位 ${failedSlot.obs.sub_run_key} 未达标`;
      const d: SubRunDecision = { action: 'failed', reason, progress_label: `面板未达标`, summary: baseSummary };
      return { ...d, repair_evaluation: buildRunGroupRepairEvaluation({ sub_runs: effectiveRuns, decision: d, topology }) };
    }
  }

  const avgMin = obsList.reduce((s, o) => s + o.duration_minutes, 0) / Math.max(1, obsList.length);
  const avgSteps = obsList.reduce((s, o) => s + o.turns, 0) / Math.max(1, obsList.length);
  baseSummary.avg_duration_minutes = Number(avgMin.toFixed(2));
  baseSummary.avg_turns = Number(avgSteps.toFixed(2));

  if (typeof topology.min_avg_minutes === 'number' && avgMin < topology.min_avg_minutes) {
    const reason = `多模型平均耗时 ${avgMin.toFixed(1)} 分钟低于门槛 ${topology.min_avg_minutes} 分钟`;
    const d: SubRunDecision = { action: 'failed', reason, progress_label: '耗时深度不足', summary: baseSummary };
    return { ...d, repair_evaluation: buildRunGroupRepairEvaluation({ sub_runs: effectiveRuns, decision: d, topology }) };
  }
  if (typeof topology.min_avg_steps === 'number' && avgSteps < topology.min_avg_steps) {
    const reason = `多模型平均交互步数 ${avgSteps.toFixed(1)} 低于门槛 ${topology.min_avg_steps}`;
    const d: SubRunDecision = { action: 'failed', reason, progress_label: '交互步数不足', summary: baseSummary };
    return { ...d, repair_evaluation: buildRunGroupRepairEvaluation({ sub_runs: effectiveRuns, decision: d, topology }) };
  }
  if (typeof topology.min_each_turns_or_minutes === 'number') {
    const shallow = obsList.find((o) => o.turns < topology.min_each_turns_or_minutes! && o.duration_minutes < topology.min_each_turns_or_minutes!);
    if (shallow) {
      const reason = `模型槽 ${shallow.sub_run_key} 轮数(${shallow.turns})与耗时(${shallow.duration_minutes.toFixed(1)}m)均低于门槛 ${topology.min_each_turns_or_minutes}`;
      const d: SubRunDecision = { action: 'failed', reason, progress_label: `槽位 ${shallow.sub_run_key} 交互过浅`, summary: baseSummary };
      return { ...d, repair_evaluation: buildRunGroupRepairEvaluation({ sub_runs: effectiveRuns, decision: d, topology }) };
    }
  }
  if (typeof topology.min_each_uncached_input_tokens === 'number') {
    const lowTok = obsList.find((o) => o.uncached_input_tokens < topology.min_each_uncached_input_tokens!);
    if (lowTok) {
      const reason = `模型槽 ${lowTok.sub_run_key} 非缓存输入 Token(${lowTok.uncached_input_tokens})低于门槛 ${topology.min_each_uncached_input_tokens}`;
      const d: SubRunDecision = { action: 'failed', reason, progress_label: `槽位 ${lowTok.sub_run_key} Token 不足`, summary: baseSummary };
      return { ...d, repair_evaluation: buildRunGroupRepairEvaluation({ sub_runs: effectiveRuns, decision: d, topology }) };
    }
  }

  if (spec.verifyCompletedBarrier) {
    const extra = spec.verifyCompletedBarrier({ topology, observations: obsList, base_summary: baseSummary });
    if (!extra.ok) {
      const merged = { ...baseSummary, ...(extra.summary_patch ?? {}) };
      const d: SubRunDecision = { action: 'failed', reason: extra.reason, progress_label: `附加校验未过`, summary: merged };
      const baseEval = buildRunGroupRepairEvaluation({ sub_runs: effectiveRuns, decision: d, topology });
      return {
        ...d,
        repair_evaluation: {
          ...baseEval,
          ...(extra.verdict ? { verdict: extra.verdict } : {}),
          ...(extra.recommended_scope ? { recommended_scope: extra.recommended_scope } : {}),
          ...(extra.action_items?.length ? { action_items: extra.action_items } : {}),
        },
      };
    }
    Object.assign(baseSummary, extra.summary_patch ?? {});
  }

  return {
    action: 'succeeded',
    progress_label: `${topology.label} 全部通过（${passCount}/${topology.slots.length} 槽）`,
    summary: { ...baseSummary, qualified: true },
  };
}

/** 统一事务运行组规划入口：处理离线重评（regrade_only）、组身份印戳与双模式状态机调度。 */
export function planTransactionalRunGroup(
  ctx: SubRunPlanContext,
  spec: RunGroupCoordinatorSpec,
): SubRunDecision {
  const topology = spec.resolveTopology(ctx.options);
  const groupId =
    typeof ctx.options?.group_id === 'string' && ctx.options.group_id.trim()
      ? ctx.options.group_id.trim()
      : deriveDeterministicGroupId(ctx.workflow_id, ctx.source_digest, topology.preset_key);

  // 离线零成本重评模式（regrade_only）：复用已落盘轨迹产物逐条重跑判分器，不消耗模型重跑
  if (topology.regrade_only) {
    const baseRuns = ctx.sub_runs.filter(
      (r) => !r.sub_run_key.endsWith('__regrade') && (r.status === 'succeeded' || r.status === 'failed'),
    );
    const regradeRuns = ctx.sub_runs.filter(
      (r) => r.sub_run_key.endsWith('__regrade') && r.status !== 'skipped' && r.status !== 'cancelled',
    );

    if (!baseRuns.length && !regradeRuns.length) {
      return {
        action: 'failed',
        reason: '尚未找到任何已完成的历史子运行产物，无法执行仅离线重评（regrade_only）',
        progress_label: '无历史产物可重评',
      };
    }

    const existingRegradeKeys = new Set(regradeRuns.map((r) => r.sub_run_key));
    const missingRegrades: PlannedSubRunSpec[] = [];
    for (const old of baseRuns) {
      const rKey = `${old.sub_run_key}__regrade`;
      if (!existingRegradeKeys.has(rKey)) {
        missingRegrades.push({
          sub_run_key: rKey,
          config: { ...(ctx.options ?? {}), group_id: `${groupId}:regrade`, regrade_only: true },
          input: {
            regrade_only: true,
            target_sub_run_key: old.sub_run_key,
            prior_result: old.result,
          },
        });
      }
    }
    if (missingRegrades.length > 0) {
      return {
        action: 'enqueue',
        next_sub_runs: missingRegrades,
        progress_label: `离线重评排队中（待重评 ${missingRegrades.length} 条产物）`,
      };
    }
    if (regradeRuns.some((r) => r.status === 'waiting' || r.status === 'running')) {
      return {
        action: 'wait',
        progress_label: `离线重评执行中（${regradeRuns.filter((r) => r.status === 'succeeded' || r.status === 'failed').length}/${regradeRuns.length}）`,
      };
    }

    // 重评屏障已全部完成，将重评结果映射回原 sub_run_key 执行标准事务裁决
    const normalizedRegrades: RecordedSubRun[] = regradeRuns.map((r) => ({
      ...r,
      sub_run_key: r.sub_run_key.replace(/__regrade$/, ''),
    }));
    const cleanTopology = { ...topology, regrade_only: false } as RunGroupTopology;
    return cleanTopology.kind === 'calibration_plus_control'
      ? planCalibrationPlusControl(ctx, cleanTopology, spec, groupId, normalizedRegrades)
      : planModelPanel(ctx, cleanTopology, spec, groupId, normalizedRegrades);
  }

  const activeRelevant = ctx.sub_runs.filter(
    (r) => !r.sub_run_key.endsWith('__regrade') && r.status !== 'skipped' && r.status !== 'cancelled',
  );

  return topology.kind === 'calibration_plus_control'
    ? planCalibrationPlusControl(ctx, topology, spec, groupId, activeRelevant)
    : planModelPanel(ctx, topology, spec, groupId, activeRelevant);
}

/** 声明式工厂：让任意新项目用几十行配置即可注册支持 5+1 / 3+1 / 多模型面板的事务式定制步骤。 */
export function defineRunGroupCustomStep(opts: DefineRunGroupStepOptions): BuiltRunGroupStep {
  return {
    project_key: opts.project_key,
    step_key: opts.step_key,
    name: opts.name,
    description: opts.description,
    section_title: opts.section_title,
    ui_presets: opts.ui_presets,
    anchor: opts.anchor,
    mode: 'queued_subruns',
    lane: opts.lane ?? 'agent',
    max_parallel_subruns: opts.max_parallel_subruns ?? 12,
    blocks_downstream_ordinal: opts.blocks_downstream_ordinal,
    allow_explicit_pilot_skip: opts.allow_explicit_pilot_skip,
    planSubRuns: (ctx) => {
      const raw = planTransactionalRunGroup(ctx, opts);
      return opts.decorateDecision ? opts.decorateDecision(raw, ctx.sub_runs, ctx.options) : raw;
    },
    executeRun: opts.executeUnit,
    buildRepairEvaluation: ({ sub_runs, decision }) =>
      buildRunGroupRepairEvaluation({
        sub_runs,
        decision,
        topology: opts.resolveTopology(sub_runs[0]?.config),
      }),
  };
}
