/** 材料批处理工作台请求契约。预览固定来源后由持久 DAG 接管，读取统一批次状态，不直接派发单包任务。 */
import { api } from './client';

export type MaterialBatchStage = 'intake' | 'extract' | 'redact' | 'prepare';
export type MaterialBatchSource = 'original' | 'redacted';
export interface MaterialBatchRequest {
  id: string;
  kind: MaterialBatchStage;
  package_ids: string[];
  project_id?: string;
  source: MaterialBatchSource;
}
export interface MaterialBatchPreviewRow {
  package_id: string;
  name: string;
  revision_id?: string;
  state: 'ready' | 'skipped';
  reason?: string;
}
export interface MaterialBatchPreview {
  id: string;
  items: MaterialBatchPreviewRow[];
  counts: { ready: number; skipped: number };
  manifest: Record<string, unknown> | null;
}
export interface MaterialBatchDetail {
  id: string;
  state: string;
  total: number;
  counts: Record<string, number>;
  items: {
    id: string;
    type: string;
    owner?: string | null;
    state: string;
    job_id?: string | null;
    error?: string | null;
    input: { package_id?: string; title?: string };
  }[];
}

export const previewMaterialBatch = (body: MaterialBatchRequest) =>
  api<MaterialBatchPreview>('/material-library/batches/preview', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });

export const startMaterialBatch = (manifest: Record<string, unknown>) =>
  api<MaterialBatchDetail>('/dispatch-batches', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(manifest)
  });

export const readMaterialBatch = (id: string) => api<MaterialBatchDetail>(`/dispatch-batches/${encodeURIComponent(id)}`);

export const materialBatchLabels: Record<string, string> = {
  active: '进行中', stopping: '正在停止续派', stopped: '已停止', incomplete: '有未完成项',
  ready: '待派发', skipped: '已跳过', pending: '待调度', waiting_dependency: '等待前置',
  dispatching: '正在派发', submitted: '已派发', pending_registration: '正在登记',
  queued: '排队中', running: '执行中', result_pending_commit: '结果待提交',
  checking_receipt: '核对结果', succeeded: '已完成', failed: '失败', unknown: '待核实',
  blocked: '前置阻塞', needs_review: '待核实', cancelled: '已取消', stale: '已失效'
};
