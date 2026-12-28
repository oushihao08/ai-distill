/**
 * 职责：解析步骤4当前有效成功尝试，供定制步骤、批次与归档共用。
 * 显式历史选择只在投影版本一致且选择后的最新尝试未变化时生效；只读，不改历史记录。
 */
import type { Pool, PoolClient } from 'pg';

export interface CurrentAuthoringResult {
  id: string;
  status: string;
  finished_at?: Date | string | null;
  input: any;
  result: any;
}

export async function readCurrentAuthoringResult(
  db: Pick<Pool | PoolClient, 'query'>,
  workflowId: string,
): Promise<CurrentAuthoringResult | undefined> {
  const result = await db.query<CurrentAuthoringResult>(
    `SELECT a.id, a.status, a.input, a.result, a.finished_at
     FROM ai_distill.steps s
     JOIN LATERAL (
       SELECT id, status FROM ai_distill.step_attempts
       WHERE workflow_id=s.workflow_id AND ordinal=4
       ORDER BY attempt DESC LIMIT 1
     ) latest ON TRUE
     JOIN ai_distill.step_attempts a
       ON a.workflow_id=s.workflow_id AND a.ordinal=4
       AND a.id::text=CASE WHEN s.result->'result_selection' IS NULL
         THEN latest.id::text ELSE s.result->'result_selection'->>'attempt_id' END
     WHERE s.workflow_id=$1 AND s.ordinal=4 AND s.status='succeeded'
       AND a.status='succeeded' AND COALESCE(a.result->>'question_version','')<>''
       AND (s.result->'result_selection' IS NULL OR (
         latest.id::text=s.result->'result_selection'->>'previous_attempt_id'
         AND latest.status IN ('failed','skipped')
         AND COALESCE(a.result->>'rubric_version','')<>''
         AND a.result->>'question_version'=s.result->>'question_version'
         AND a.result->>'rubric_version'=s.result->>'rubric_version'
       ))`,
    [workflowId],
  );
  return result.rows[0];
}
