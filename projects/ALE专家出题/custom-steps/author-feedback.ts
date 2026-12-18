// 职责：按同一题包版本归并独立盲答的原始给分回执及独立参考审查，供下一轮作者对照。无 IO，不参与判分。
import type { RecordedSubRun } from '../../../server/custom-steps/contract';
import type { Stage1ReviewOutcome, Stage2BlindEvalOutcome } from '../scripts/platform-runner';

interface ReportBinding {
  workflow_id: string;
  source_digest: string;
  question_version: string;
}

export function buildAleExpertAuthorFeedback(
  subRuns: ReadonlyArray<RecordedSubRun>,
  target?: number,
  expected?: Pick<ReportBinding, 'workflow_id' | 'source_digest'>,
) {
  const completed = subRuns.filter((run) => run.status === 'succeeded');
  const blind = completed
    .filter(({ result }) => result?.role === 'stage2_blind_eval' && result.exec_status === 'completed' &&
      Number(result.collected_artifacts_count) > 0 && !result.missing_saved_artifacts && Array.isArray(result.passed_items))
    .map(({ result }) => result as unknown as Stage2BlindEvalOutcome & ReportBinding);
  if (blind.length !== 2) return undefined;
  const [first, second] = blind as [typeof blind[number], typeof blind[number]];
  if (expected && (first.workflow_id !== expected.workflow_id || first.source_digest !== expected.source_digest)) return undefined;
  if (!first.workflow_id || !first.source_digest || !first.question_version || first.sub_run_key === second.sub_run_key ||
      first.solver_model === second.solver_model || second.workflow_id !== first.workflow_id ||
      second.source_digest !== first.source_digest || second.question_version !== first.question_version) return undefined;

  const stage1Runs = completed
    .filter(({ result }) => result?.role === 'stage1_review' &&
      result.source_digest === first.source_digest && result.question_version === first.question_version &&
      result.workflow_id === first.workflow_id)
    .map(({ result }) => result as unknown as Stage1ReviewOutcome);
  const primaryRef =
    stage1Runs.find((r) => r.stage1_angle === 'redteam_contract_dynamics' || !r.stage1_angle || r.stage1_angle === 'legacy_combined') ??
    stage1Runs[0];
  const combinedStage1Verdict =
    stage1Runs.length > 0 && stage1Runs.every((r) => r.deep_review_verdict === 'Accept') ? 'Accept' : 'Revise';
  const failedRefItems = stage1Runs.flatMap((r) => Array.isArray(r.failed_reference_items) ? r.failed_reference_items : []);
  const other = new Map(second.passed_items!.map((item) => [item.criterion_id, item]));
  const both = first.passed_items!.flatMap((item) => {
    const peer = other.get(item.criterion_id);
    if (!peer || item.target !== peer.target || item.score !== peer.score) return [];
    return [{
      criterion_id: item.criterion_id,
      target: item.target,
      score: item.score,
      evidence: [
        { sub_run_key: first.sub_run_key, observed: item.observed, rationale: item.rationale },
        { sub_run_key: second.sub_run_key, observed: peer.observed, rationale: peer.rationale },
      ],
    }];
  });
  const otherFailed = new Map(
    (Array.isArray(second.failed_items) ? second.failed_items : []).map((item) => [item.criterion_id, item]),
  );
  const bothFailed = (Array.isArray(first.failed_items) ? first.failed_items : []).flatMap((item) => {
    const peer = otherFailed.get(item.criterion_id);
    if (!peer) return [];
    const score = typeof item.score === 'number' ? item.score : typeof peer.score === 'number' ? peer.score : 0;
    return [{
      criterion_id: item.criterion_id,
      score,
      evidence: [
        { sub_run_key: first.sub_run_key, observed: item.observed, deduction_reason: item.deduction_reason },
        { sub_run_key: second.sub_run_key, observed: peer.observed, deduction_reason: peer.deduction_reason },
      ],
    }];
  });
  return {
    workflow_id: first.workflow_id, source_digest: first.source_digest, question_version: first.question_version,
    blind_score_summary: {
      runs: blind.map((run) => ({ sub_run_key: run.sub_run_key, solver_model: run.solver_model, grader_model: run.grader_model, score_100: run.score_100 })),
      mean_score_100: (first.score_100 + second.score_100) / 2,
      ...(target !== undefined ? { target_max_question_mean_inclusive: target } : {}),
    },
    both_passed_criteria: both,
    both_passed_points: both.reduce((sum, item) => sum + Math.round(item.score * 10), 0) / 10,
    both_failed_criteria: bothFailed,
    both_failed_points: bothFailed.reduce((sum, item) => sum + Math.round(item.score * 10), 0) / 10,
    blind_failed_criteria: blind.map((run) => ({ sub_run_key: run.sub_run_key, criterion_ids: run.failed_items.map((item) => item.criterion_id) })),
    reference_review: primaryRef ? {
      reviewer_model: primaryRef.reviewer_model, verdict: combinedStage1Verdict, score_100: primaryRef.reference_score_100,
      failed_reference_items: failedRefItems,
    } : null,
  };
}
