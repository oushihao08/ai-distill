<script setup lang="ts">
import { api, ApiRequestError } from '../api/client';
import {
  previewMaterialBatch, startMaterialBatch, readMaterialBatch, materialBatchLabels,
  type MaterialBatchStage, type MaterialBatchSource, type MaterialBatchPreview, type MaterialBatchDetail
} from '../api/material-batches';
import type { MaterialProcessingMode } from '@shared/material-library';

const props = defineProps<{
  open: boolean;
  total: number;
  selectedIds: string[];
  filterQuery: string;
  projectId: string;
  projectName: string;
  processingMode?: MaterialProcessingMode;
  contextLoading: boolean;
  contextError: string;
  batchId: string;
  disabled: boolean;
}>();
const emit = defineEmits<{ close: []; batch: [id: string]; refresh: [] }>();
const stage = shallowRef<MaterialBatchStage>('extract');
const source = shallowRef<MaterialBatchSource>('redacted');
const scope = shallowRef<'selected' | 'filtered'>('selected');
const preview = shallowRef<MaterialBatchPreview>();
const detail = shallowRef<MaterialBatchDetail>();
const busy = shallowRef(false), error = shallowRef(''), submissionUnknown = shallowRef(false);
const stages = [
  { title: '文本提取', value: 'extract' }, { title: '脱敏', value: 'redact' },
  { title: '材料整理', value: 'prepare' }, { title: '补入库', value: 'intake' }
];
const effectiveSource = computed<MaterialBatchSource>(() => props.projectId ? props.processingMode === 'original' ? 'original' : 'redacted' : source.value);
const scopeCount = computed(() => scope.value === 'selected' ? props.selectedIds.length : props.total);
const contextReady = computed(() => !props.projectId || (!props.contextLoading && !!props.processingMode && !props.contextError));
const locked = computed(() => busy.value || !!detail.value || submissionUnknown.value);
const active = computed(() => !!detail.value && ['active', 'stopping'].includes(detail.value.state));
const canPreview = computed(() => !props.disabled && contextReady.value && scopeCount.value > 0 && !(stage.value === 'redact' && props.projectId && props.processingMode === 'original'));
const batchLabel = (state: string) => materialBatchLabels[state] ?? state;
const rows = computed(() => {
  if (detail.value) {
    const names = new Map(preview.value?.items.map(item => [item.package_id, item.name]) ?? []);
    const submitted = detail.value.items.map(item => ({
      id: item.input.package_id ?? item.id,
      name: item.input.title || item.owner || names.get(item.input.package_id ?? '') || item.input.package_id || item.id,
      state: item.state, reason: item.error ?? '', jobId: item.job_id ?? ''
    }));
    const skipped = (preview.value?.items ?? []).filter(item => item.state === 'skipped').map(item => ({
      id: item.package_id, name: item.name, state: item.state, reason: item.reason ?? '', jobId: ''
    }));
    return [...submitted, ...skipped];
  }
  return (preview.value?.items ?? []).map(item => ({ id: item.package_id, name: item.name, state: item.state, reason: item.reason ?? '', jobId: '' }));
});
const counts = computed(() => Object.entries(detail.value?.counts ?? {}).filter(([, value]) => value > 0));
function statusColor(state: string) {
  if (state === 'succeeded') return 'success';
  if (['failed', 'blocked', 'cancelled'].includes(state)) return 'error';
  if (['unknown', 'needs_review', 'skipped'].includes(state)) return 'warning';
  return 'secondary';
}
let timer: ReturnType<typeof setTimeout> | undefined;
let generation = 0;
function clearTimer() { if (timer) clearTimeout(timer); timer = undefined; }
function scheduleRefresh() {
  clearTimer();
  if (props.open && active.value) timer = setTimeout(() => { if (!document.hidden) void refresh(); else scheduleRefresh(); }, 5000);
}
async function refresh() {
  const id = props.batchId || detail.value?.id;
  if (!id || busy.value) return;
  const current = generation;
  busy.value = true;
  error.value = '';
  try {
    const result = await readMaterialBatch(id);
    if (current !== generation) return;
    const wasActive = active.value;
    detail.value = result;
    submissionUnknown.value = false;
    if (wasActive && !active.value) emit('refresh');
  } catch (cause) {
    if (current === generation) error.value = cause instanceof ApiRequestError && cause.status === 404
      ? `批次 ${id} 尚未查到。请保留此编号核对；如保存了原清单，可按原编号重试提交。`
      : cause instanceof Error ? cause.message : '读取批次失败';
  } finally {
    if (current === generation) { busy.value = false; scheduleRefresh(); }
  }
}
function invalidatePreview() {
  if (!detail.value && !submissionUnknown.value) { preview.value = undefined; error.value = ''; }
}
async function buildPreview() {
  if (busy.value || !canPreview.value) return;
  busy.value = true;
  error.value = '';
  preview.value = undefined;
  try {
    let ids = [...props.selectedIds];
    if (scope.value === 'filtered') {
      const query = new URLSearchParams(props.filterQuery);
      query.set('page_size', '500');
      const readPage = (page: number) => {
        const pageQuery = new URLSearchParams(query);
        pageQuery.set('page', String(page));
        return api<{ items: { id: string; deleted_at: string | null }[]; total_count: number }>(`/material-library/packages?${pageQuery}`);
      };
      const first = await readPage(1);
      const remaining = await Promise.all(Array.from({ length: Math.max(0, Math.ceil(first.total_count / 500) - 1) }, (_, index) => readPage(index + 2)));
      const pages = [first, ...remaining];
      ids = [...new Set(pages.flatMap(result => result.items.filter(item => !item.deleted_at).map(item => item.id)))];
      if (pages.some(result => result.total_count !== first.total_count) || ids.length !== first.total_count) throw new Error('搜索分页发生变化，请刷新后重新预览');
    }
    if (!ids.length) throw new Error('当前范围没有可处理的材料包');
    preview.value = await previewMaterialBatch({ id: crypto.randomUUID(), kind: stage.value, package_ids: ids, source: effectiveSource.value, ...(props.projectId ? { project_id: props.projectId } : {}) });
  } catch (cause) { error.value = cause instanceof Error ? cause.message : '读取预览失败'; }
  finally { busy.value = false; }
}
async function submit() {
  const frozen = preview.value;
  if (busy.value || !frozen?.manifest) return;
  busy.value = true;
  error.value = '';
  submissionUnknown.value = true;
  try { sessionStorage.setItem(`ai-distill:material-batch:${frozen.id}`, JSON.stringify(frozen)); }
  catch { error.value = '浏览器无法保存本次清单，请保留批次编号；刷新后仍可查后台状态。'; }
  emit('batch', frozen.id);
  try {
    detail.value = await startMaterialBatch(frozen.manifest);
    submissionUnknown.value = false;
    emit('refresh');
  } catch (cause) {
    try { detail.value = await readMaterialBatch(frozen.id); submissionUnknown.value = false; }
    catch {
      if (cause instanceof ApiRequestError && !cause.outcome_unknown) {
        submissionUnknown.value = false;
        preview.value = undefined;
        emit('batch', '');
        error.value = `${cause.message}。本次启动未被受理，请重新预览。`;
      } else error.value = `${cause instanceof Error ? cause.message : '提交回执未确认'}。已保留原批次编号和清单，先核对状态。`;
    }
  } finally { busy.value = false; scheduleRefresh(); }
}
function newBatch() {
  generation++;
  clearTimer();
  detail.value = undefined;
  preview.value = undefined;
  submissionUnknown.value = false;
  error.value = '';
  scope.value = props.selectedIds.length ? 'selected' : 'filtered';
  emit('batch', '');
}
function restorePreview(id: string) {
  preview.value = undefined;
  try {
    const stored = sessionStorage.getItem(`ai-distill:material-batch:${id}`);
    if (stored) {
      const value = JSON.parse(stored) as MaterialBatchPreview;
      if (value.id === id && Array.isArray(value.items)) preview.value = value;
    }
  } catch { error.value = '本地预览记录不可读取，正在直接核对后台批次。'; }
}
watch([stage, source, scope, () => props.selectedIds.join(','), () => props.filterQuery, () => props.projectId, () => props.processingMode], invalidatePreview);
watch(() => props.open, open => {
  clearTimer();
  if (!open) return;
  if (!props.batchId) scope.value = props.selectedIds.length ? 'selected' : 'filtered';
  if (props.batchId && !detail.value) {
    restorePreview(props.batchId);
    submissionUnknown.value = true;
    void refresh();
  } else scheduleRefresh();
}, { immediate: true });
watch(() => props.batchId, id => {
  if (id && id !== detail.value?.id && !busy.value && props.open) {
    detail.value = undefined;
    restorePreview(id);
    submissionUnknown.value = true;
    void refresh();
  }
});
onUnmounted(() => { generation++; clearTimer(); });
</script>

<template>
  <v-dialog :model-value="open" max-width="1000" scrollable :persistent="busy" aria-labelledby="batch-process-title" @update:model-value="!$event && !busy && emit('close')">
    <v-card class="max-h-[90vh] overflow-hidden">
      <v-card-title><Row x="between" y="center" :gap="12"><h2 id="batch-process-title" class="text-base font-semibold">材料批量处理</h2><v-btn icon="$close" variant="text" aria-label="关闭批量处理" :disabled="busy" @click="emit('close')" /></Row></v-card-title>
      <v-card-text class="min-h-0 overflow-y-auto">
        <Column :gap="16">
          <v-alert v-if="error || contextError" type="error">{{ error || contextError }}</v-alert>
          <template v-if="!detail && !submissionUnknown">
            <Row wrap :gap="12">
              <v-select v-model="scope" label="处理范围" :items="[{ title: `已勾选 ${selectedIds.length} 个（跨页）`, value: 'selected' }, { title: `全部筛选结果 ${total} 个（全部分页）`, value: 'filtered' }]" :disabled="locked" hide-details class="min-w-240 flex-1" />
              <v-select v-model="stage" label="处理阶段" :items="stages" :disabled="locked" hide-details class="min-w-180 flex-1" />
            </Row>
            <p v-if="projectId" class="text-sm">操作期次 {{ projectName || projectId }} · {{ contextLoading ? '正在读取来源设置…' : processingMode === 'original' ? '使用原文' : processingMode ? '使用脱敏材料' : '来源设置未加载' }}</p>
            <v-select v-else-if="stage === 'prepare'" v-model="source" label="整理使用的来源" :items="[{ title: '可用脱敏版本', value: 'redacted' }, { title: '提取原文', value: 'original' }]" :disabled="locked" hide-details />
            <p v-if="!projectId" class="text-xs text-muted">当前为全局材料操作。列表的“使用项目”仅限定搜索范围。</p>
            <v-alert v-if="stage === 'redact' && projectId && processingMode === 'original'" type="info">本期采用原文，无需脱敏。可选择文本提取或材料整理。</v-alert>
            <p class="text-sm text-muted">预览会固定材料版本并列出跳过原因。确认后由后台按可用容量推进，关闭页面仍会继续。</p>
          </template>
          <template v-if="detail || submissionUnknown">
            <Row wrap x="between" y="center" :gap="8"><strong>{{ detail ? batchLabel(detail.state) : '提交结果待核对' }}</strong><v-btn variant="outlined" :loading="busy" :disabled="busy" @click="refresh">核对最新状态</v-btn></Row>
            <Row v-if="counts.length" wrap :gap="8"><v-chip v-for="[state, count] in counts" :key="state" size="small" variant="tonal" :color="statusColor(state)">{{ batchLabel(state) }} {{ count }}</v-chip></Row>
            <p class="text-xs text-muted break-all">批次 {{ detail?.id || batchId || preview?.id }} · <router-link :to="{ path: '/monitor', query: { batch: detail?.id || batchId || preview?.id } }">在任务监控查看</router-link></p>
          </template>
          <Row v-else-if="preview" wrap :gap="12" y="center"><strong>已核对 {{ preview.items.length }} 个包</strong><span>可执行 {{ preview.counts.ready }} 个</span><span class="text-muted">跳过 {{ preview.counts.skipped }} 个</span></Row>
          <div v-if="rows.length" class="max-h-400 overflow-auto border border-line rounded-lg">
            <v-table class="min-w-640px" aria-label="材料批处理预览与进度">
              <thead><tr><th scope="col">材料包</th><th scope="col">状态</th><th scope="col">原因 / 任务编号</th></tr></thead>
              <tbody><tr v-for="row in rows" :key="row.id"><td class="max-w-320 break-words">{{ row.name }}</td><td class="whitespace-nowrap"><v-chip size="small" variant="tonal" :color="statusColor(row.state)">{{ row.state === 'ready' && !detail ? '可执行' : batchLabel(row.state) }}</v-chip></td><td class="text-xs text-muted break-all max-w-400">{{ row.reason || row.jobId || '—' }}</td></tr></tbody>
            </v-table>
          </div>
        </Column>
      </v-card-text>
      <v-card-actions class="border-t border-line"><v-spacer />
        <v-btn :disabled="busy" @click="emit('close')">关闭</v-btn>
        <v-btn v-if="detail" variant="outlined" :disabled="busy" @click="newBatch">新建批次</v-btn>
        <v-btn v-else-if="submissionUnknown && preview?.manifest" color="primary" :disabled="busy" @click="submit">按原编号重试提交</v-btn>
        <template v-else-if="!submissionUnknown">
          <v-btn variant="outlined" :loading="busy" :disabled="busy || !canPreview" @click="buildPreview">{{ preview ? '重新预览' : '预览处理范围' }}</v-btn>
          <v-btn color="primary" variant="flat" :disabled="busy || !preview?.manifest || !preview.counts.ready || !contextReady" @click="submit">确认启动 {{ preview?.counts.ready ?? 0 }} 个任务</v-btn>
        </template>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>
