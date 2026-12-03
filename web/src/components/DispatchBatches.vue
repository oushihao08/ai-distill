<!-- 职责：查看持久批次的阶段进度、业务结果与请求凭证；高级入口保留清单导入，停止续派不取消已运行任务。 -->
<script setup lang="ts">
import { api } from '@/api/client';
import { dateLabel } from '@/utils/format';

type Item = {
  id: string;
  type: string;
  owner: string | null;
  state: string;
  input: Record<string, unknown>;
  result: Record<string, unknown> | null;
  depends_on: string | null;
  request_id: string;
  job_id: string | null;
  error: string | null;
  dispatched_at: number | null;
  finished_at: number | null;
};
type Detail = {
  id: string;
  state: string;
  total: number;
  counts: Record<string, number>;
  by_stage: Record<string, Record<string, number>>;
  items: Item[];
};
type BatchRow = { id: string; state: string; created: number };
const route = useRoute();
const router = useRouter();
const labels: Record<string, string> = {
  active: '进行中', stopping: '正在停止', stopped: '已停止', incomplete: '有未完成项',
  pending: '待调度', ready: '可派发', waiting_dependency: '等待上游', dispatching: '派发中',
  submitted: '已派发', pending_registration: '登记中', queued: '已排队', running: '执行中',
  result_pending_commit: '结果待提交', checking_receipt: '核对业务回执', delivering: '交付中',
  succeeded: '成功', failed: '失败', unknown: '待核实', blocked: '上游阻塞', needs_review: '待核实',
  cancelled: '已取消', stale: '已失效', intake: '入库', extract: '提取',
  redact: '脱敏', prepare: '整理', author: '出题', custom_step: '项目验收 / 标定', deliver: '交付',
};
const label = (state: string) => labels[state] ?? state;
const rows = shallowRef<BatchRow[]>([]);
const detail = shallowRef<Detail>();
const error = shallowRef('');
const busy = shallowRef(false);
const manifest = shallowRef('');
const preview = shallowRef('');
const stateFilter = shallowRef('all');
const visibleItems = computed(() => detail.value?.items.filter(item => stateFilter.value === 'all' || item.state === stateFilter.value) ?? []);
const stateOptions = computed(() => [
  { title: '全部状态', value: 'all' },
  ...Object.entries(detail.value?.counts ?? {}).map(([state, count]) => ({ title: `${label(state)} ${count}`, value: state })),
]);
const stageRows = computed(() => Object.entries(detail.value?.by_stage ?? {}).map(([stage, counts]) => ({
  stage, text: Object.entries(counts).map(([state, count]) => `${label(state)} ${count}`).join(' · '),
})));
let timer: ReturnType<typeof setInterval> | undefined;
let disposed = false;
let generation = 0;

function itemTitle(item: Item) {
  return typeof item.input.title === 'string' && item.input.title.trim() ? item.input.title : item.owner || item.id;
}
function itemLink(item: Item) {
  const workflowId = item.result?.workflow_id ?? item.input.workflow_id;
  if (typeof workflowId === 'string') return `/workflows/${workflowId}`;
  if (typeof item.input.package_id === 'string') return `/materials/${item.input.package_id}`;
  return undefined;
}
function color(state: string) {
  if (state === 'succeeded') return 'success';
  if (state === 'failed' || state === 'blocked') return 'error';
  if (state === 'unknown' || state === 'needs_review') return 'warning';
  if (state === 'running' || state === 'active') return 'primary';
  return 'secondary';
}
function timestamp(value: number | null) {
  return value ? dateLabel(new Date(value).toISOString()) : '—';
}
async function refresh(id = typeof route.query.batch === 'string' ? route.query.batch : detail.value?.id) {
  const current = ++generation;
  const batches = await api<BatchRow[]>('/dispatch-batches');
  const selected = id ?? batches[0]?.id;
  const next = selected ? await api<Detail>('/dispatch-batches/' + encodeURIComponent(selected)) : undefined;
  if (disposed || current !== generation) return;
  rows.value = batches;
  detail.value = next;
}
async function run(action: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    await action();
  } catch (cause) {
    if (!disposed) error.value = cause instanceof Error ? cause.message : '读取批次失败';
  } finally {
    busy.value = false;
  }
}
async function selectBatch(id: string) {
  stateFilter.value = 'all';
  await router.replace({ query: { ...route.query, batch: id } });
}
async function submit(start: boolean) {
  const data = await api<Detail & { counts: Record<string, number> }>(
    '/dispatch-batches' + (start ? '' : '/preview'),
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(JSON.parse(manifest.value)) },
  );
  if (start) {
    detail.value = data;
    await selectBatch(data.id);
    await refresh(data.id);
  } else {
    preview.value = Object.entries(data.counts).filter(([, count]) => count > 0).map(([stage, count]) => `${label(stage)} ${count}`).join(' · ');
  }
}
async function fileChanged(event: Event) {
  const file = (event.target as HTMLInputElement).files?.[0];
  if (file) {
    manifest.value = await file.text();
    preview.value = '';
  }
}
async function stop() {
  if (!detail.value) return;
  await api('/dispatch-batches/' + detail.value.id + '/stop', { method: 'POST' });
  await refresh();
}
onMounted(() => {
  void run(() => refresh());
  timer = setInterval(() => {
    if (!document.hidden) void run(() => refresh());
  }, 10000);
});
watch(() => route.query.batch, () => {
  // 切换批次可打断旧读取的显示资格，不阻断已发出的写请求。
  void refresh().catch(cause => { error.value = cause instanceof Error ? cause.message : '读取批次失败'; });
});
onUnmounted(() => { disposed = true; generation++; clearInterval(timer); });
</script>

<template>
  <section class="surface-card p-16">
    <Column :gap="12">
      <Row x="between" y="center" wrap :gap="8">
        <h2 class="section-title">批次进度</h2>
        <v-btn variant="outlined" :loading="busy" :disabled="busy" @click="run(() => refresh())">刷新</v-btn>
      </Row>
      <v-alert v-if="error" type="error">{{ error }}</v-alert>
      <v-select
        label="查看本机批次"
        :items="rows.map(row => ({ title: `${timestamp(row.created)} · ${label(row.state)} · ${row.id.slice(0, 8)}`, value: row.id }))"
        :model-value="detail?.id"
        :disabled="busy"
        hide-details
        @update:model-value="id => selectBatch(String(id))"
      />
      <template v-if="detail">
        <Row x="between" wrap y="center" :gap="8">
          <Row wrap y="center" :gap="8">
            <v-chip :color="color(detail.state)" size="small">{{ label(detail.state) }}</v-chip>
            <span class="text-sm">共 {{ detail.total }} 项 · 成功 {{ detail.counts.succeeded ?? 0 }} 项</span>
            <code class="text-xs text-muted select-all">{{ detail.id }}</code>
          </Row>
          <v-btn v-if="detail.state === 'active'" variant="outlined" color="error" :disabled="busy" @click="run(stop)">停止后续派发</v-btn>
        </Row>
        <p v-if="detail.state === 'active' || detail.state === 'stopping'" class="text-xs text-muted">后台持续执行，每 10 秒刷新。停止后续派发时，已运行任务继续收尾。</p>
        <Row wrap :gap="12" class="text-sm">
          <span v-for="stage in stageRows" :key="stage.stage">{{ label(stage.stage) }} · {{ stage.text }}</span>
        </Row>
        <v-select v-model="stateFilter" :items="stateOptions" label="任务状态" hide-details />
        <div class="overflow-x-auto">
          <v-table class="min-w-760px">
            <thead><tr><th>任务</th><th>阶段</th><th>状态</th><th>派发 / 完结</th><th>原因与凭证</th></tr></thead>
            <tbody>
              <tr v-for="item in visibleItems" :key="item.id">
                <td>
                  <RouterLink v-if="itemLink(item)" :to="itemLink(item)!" class="link-text">{{ itemTitle(item) }}</RouterLink>
                  <span v-else>{{ itemTitle(item) }}</span>
                  <p v-if="item.owner && item.owner !== itemTitle(item)" class="text-xs text-muted">{{ item.owner }}</p>
                </td>
                <td>{{ label(item.type) }}</td>
                <td><v-chip size="small" :color="color(item.state)">{{ label(item.state) }}</v-chip></td>
                <td class="text-xs text-muted">{{ timestamp(item.dispatched_at) }}<br>{{ timestamp(item.finished_at) }}</td>
                <td>
                  <p v-if="item.error" class="text-xs text-error whitespace-pre-wrap break-words">{{ item.error }}</p>
                  <details class="text-xs">
                    <summary class="cursor-pointer">任务凭证</summary>
                    <Column :gap="4" class="mt-8">
                      <span>批次分项 <code class="select-all">{{ item.id }}</code></span>
                      <span v-if="item.depends_on">依赖 {{ item.depends_on }}</span>
                      <span>请求 <code class="select-all">{{ item.request_id }}</code></span>
                      <span>业务任务 <code class="select-all">{{ item.job_id ?? '尚未派发' }}</code></span>
                    </Column>
                  </details>
                </td>
              </tr>
              <tr v-if="!visibleItems.length"><td colspan="5" class="text-muted">当前筛选没有任务</td></tr>
            </tbody>
          </v-table>
        </div>
      </template>
      <p v-else-if="!busy" class="text-sm text-muted">暂无批次，材料批处理和批量出题创建的批次会显示在这里。</p>
      <details>
        <summary class="text-sm cursor-pointer text-muted">高级操作 · 导入调度清单</summary>
        <Column :gap="8" class="mt-12">
          <label class="text-sm">导入 JSON <input type="file" accept=".json,application/json" @change="event => run(() => fileChanged(event))"></label>
          <v-textarea v-model="manifest" label="批次 JSON" rows="3" @update:model-value="preview = ''" />
          <Row :gap="8">
            <v-btn :disabled="busy || !manifest" @click="run(() => submit(false))">核对范围</v-btn>
            <v-btn :disabled="busy || !manifest" @click="run(() => submit(true))">启动批次</v-btn>
          </Row>
          <p v-if="preview" class="text-sm">{{ preview }}</p>
        </Column>
      </details>
    </Column>
  </section>
</template>
