<!-- 全局组合材料包列表。独立查询、分页、查看及永久删除，基础包归档与期次移除引用由各自入口处理。 -->
<script setup lang="ts">
import type { MaterialBundleSummary } from '@shared/material-bundle';
import { api } from '../api/client';
import { dateLabel } from '../utils/format';
import LibraryBundleDialog from './LibraryBundleDialog.vue';

const route = useRoute(), router = useRouter();
const bundleId = computed(() => typeof route.query.bundle === 'string' ? route.query.bundle : '');
const items = shallowRef<MaterialBundleSummary[]>([]);
const search = shallowRef(''), archived = shallowRef(false), page = shallowRef(1), total = shallowRef(0);
const loading = shallowRef(false), deleting = shallowRef(false), selected = shallowRef<MaterialBundleSummary>();
const pending = shallowRef<string[]>([]);
const error = shallowRef(''), notice = shallowRef(''), deleteError = shallowRef('');
const pageSize = 30;
const pageCount = computed(() => Math.max(1, Math.ceil(total.value / pageSize)));
let controller: AbortController | undefined;

async function load() {
  controller?.abort();
  const current = new AbortController();
  controller = current;
  loading.value = true;
  error.value = '';
  const query = new URLSearchParams({
    page: String(page.value), page_size: String(pageSize), q: search.value?.trim() ?? '',
    archived_only: String(archived.value),
  });
  try {
    const result = await api<{ items: MaterialBundleSummary[]; total_count: number }>(
      `/material-library/bundles?${query}`, { signal: current.signal },
    );
    if (current.signal.aborted) return;
    items.value = result.items;
    total.value = result.total_count;
    if (page.value > pageCount.value) {
      page.value = pageCount.value;
      await load();
    }
  } catch (cause) {
    if (!current.signal.aborted) {
      items.value = [];
      total.value = 0;
      error.value = cause instanceof Error ? cause.message : '读取组合材料包失败';
    }
  } finally {
    if (controller === current) loading.value = false;
  }
}

function changePage(next: number) {
  page.value = next;
  void load();
}
watch([search, archived], (_, __, onCleanup) => {
  controller?.abort();
  loading.value = true;
  notice.value = '';
  items.value = [];
  const timer = setTimeout(() => changePage(1), 250);
  onCleanup(() => clearTimeout(timer));
});
onMounted(load);
onBeforeUnmount(() => controller?.abort());

function showDetails(id?: string) {
  return router.replace({ query: { ...route.query, bundle: id } });
}

function confirmDelete(item: MaterialBundleSummary) {
  deleteError.value = '';
  notice.value = '';
  selected.value = item;
}
async function deleteBundle() {
  const item = selected.value;
  if (!item || deleting.value) return;
  deleting.value = true;
  deleteError.value = '';
  try {
    const result = await api<{ id: string; deleted: boolean; deleted_redactions: number; cleanup_pending_job_ids: string[] }>(`/material-library/bundles/${item.id}/permanent`, {
      method: 'DELETE', headers: { 'If-Match': String(item.lock_version) },
    });
    if (result.id !== item.id || !result.deleted) throw new Error('删除回执不匹配，请刷新后核对组合状态');
    selected.value = undefined;
    if (result.cleanup_pending_job_ids.length) {
      pending.value = [...pending.value, `library bundle delete --bundle ${item.id} --version ${item.lock_version}（任务 ${result.cleanup_pending_job_ids.join('、')}）`];
    }
    notice.value = `已永久删除组合材料包「${item.name}」及 ${result.deleted_redactions} 个独立脱敏版本。`;
    await load();
  } catch (cause) {
    deleteError.value = cause instanceof Error ? cause.message : '删除组合材料包失败';
    await load();
  } finally {
    deleting.value = false;
  }
}

const statuses: Record<string, string> = {
  running: '处理中', queued: '排队中', cancelled: '已取消', failed: '失败', succeeded: '已完成',
};
function status(item: MaterialBundleSummary) {
  if (!item.source_revision_id) return '历史组合';
  if (item.redaction_status === 'succeeded' && !item.bundle_redaction_id) return '无可用结果';
  return statuses[item.redaction_status ?? ''] ?? (item.bundle_redaction_id ? '已完成' : '未脱敏');
}
</script>

<template>
  <Row wrap :gap="12" class="surface-card p-12">
    <v-text-field v-model="search" label="搜索组合名称或说明" clearable hide-details class="w-full sm:w-240 flex-1 min-w-0" />
    <v-select v-model="archived" label="组合状态" :items="[{ title: '使用中', value: false }, { title: '已归档', value: true }]" hide-details class="w-full sm:w-160 sm:flex-none" />
    <v-btn variant="outlined" :loading="loading" @click="load">刷新</v-btn>
  </Row>
  <v-alert v-if="error" type="error" role="alert">{{ error }}</v-alert>
  <v-alert v-if="notice" type="success" role="status" closable @click:close="notice=''">{{ notice }}</v-alert>
  <v-alert v-if="items.some(item => item.source_revision_id === undefined)" type="info" density="compact">当前服务仅支持查看历史组合，更新服务后可整包脱敏和永久删除。</v-alert>
  <v-alert v-if="pending.length" type="warning" role="alert" class="break-all">组合及其脱敏结果已删除，请在待清理任务所属执行端重试清理。命令及任务 ID：{{ pending.join('、') }}</v-alert>
  <Column :gap="0" class="surface-card min-h-0 overflow-hidden">
    <Row wrap x="between" :gap="8" class="px-12 py-8 border-b border-line">
      <span class="text-xs text-muted tabular-nums">共 {{ total }} 个组合</span>
      <span class="text-xs text-muted">经 CLI <code>library bundle create</code> 创建</span>
    </Row>
    <v-progress-linear v-if="loading" indeterminate color="primary" />
    <div class="overflow-auto">
      <v-table density="compact" class="project-records-table min-w-900px" aria-label="组合材料包列表">
        <thead><tr>
          <th scope="col">组合材料包</th><th scope="col">目标等级</th><th scope="col">基础材料包</th>
          <th scope="col">整包脱敏</th><th scope="col">创建时间</th><th scope="col">操作</th>
        </tr></thead>
        <tbody>
          <tr v-for="item in items" :key="item.id">
            <td class="min-w-180 max-w-320">
              <button type="button" class="link-text text-left break-words" @click="showDetails(item.id)">{{ item.name }}</button>
            </td>
            <td>{{ item.blueprint.target_level || '—' }}</td>
            <td class="min-w-240 max-w-380 py-8">
              <details>
                <summary class="cursor-pointer text-sm">{{ item.member_count }} 个基础包</summary>
                <p v-for="member in item.members" :key="member.package_id" class="text-xs text-muted break-words mt-4">
                  {{ member.position }}. {{ member.package_name }}
                </p>
              </details>
            </td>
            <td>
              <v-chip size="small" variant="tonal" :color="item.redaction_status === 'failed' ? 'error' : item.bundle_redaction_id ? 'success' : undefined">{{ status(item) }}</v-chip>
              <p v-if="item.bundle_redaction_id && item.redaction_status !== 'succeeded'" class="text-xs text-muted">已有可用版本</p>
            </td>
            <td class="text-xs text-muted whitespace-nowrap">{{ dateLabel(item.created_at) }}</td>
            <td>
              <Row :gap="8">
                <v-btn variant="text" @click="showDetails(item.id)">{{ item.source_revision_id && !item.deleted_at ? '查看与脱敏' : '查看组合' }}</v-btn>
                <v-btn variant="text" color="error" :disabled="item.source_revision_id === undefined || loading || deleting || ['queued','running'].includes(item.redaction_status ?? '')" @click="confirmDelete(item)">删除</v-btn>
              </Row>
            </td>
          </tr>
          <tr v-if="!loading && !error && !items.length"><td colspan="6" class="text-center text-muted">没有匹配的组合材料包</td></tr>
        </tbody>
      </v-table>
    </div>
    <Row x="between" :gap="12" class="p-12 border-t border-line">
      <span class="text-sm text-muted">第 {{ page }} / {{ pageCount }} 页</span>
      <Row :gap="8">
        <v-btn variant="outlined" :disabled="loading || page === 1" @click="changePage(page - 1)">上一页</v-btn>
        <v-btn variant="outlined" :disabled="loading || page >= pageCount" @click="changePage(page + 1)">下一页</v-btn>
      </Row>
    </Row>
  </Column>
  <LibraryBundleDialog v-if="bundleId" :key="bundleId" :bundle-id="bundleId" @close="showDetails()" @refresh="load" />
  <v-dialog :model-value="!!selected" :persistent="deleting" max-width="520" @update:model-value="!$event && !deleting && (selected=undefined)">
    <v-card v-if="selected">
      <v-card-title>永久删除组合材料包？</v-card-title>
      <v-card-text>
        <p class="break-words mb-12">{{ selected.name }} · {{ selected.member_count }} 个基础包</p>
        <p>将删除组合及其全部独立脱敏结果，操作无法恢复。组成它的基础包及各自的脱敏结果会保留。</p>
        <v-alert v-if="deleteError" class="mt-12" type="error" role="alert">{{ deleteError }}</v-alert>
      </v-card-text>
      <v-card-actions>
        <v-spacer /><v-btn :disabled="deleting" @click="selected=undefined">取消</v-btn>
        <v-btn color="error" variant="flat" :disabled="!!deleteError" :loading="deleting" @click="deleteBundle">永久删除</v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>
