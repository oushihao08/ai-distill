<script setup lang="ts">
import type { MaterialLibraryPackageSummary } from '@shared/material-library';
import { dateLabel } from '../utils/format';
import LibraryPackageUseMarker from './LibraryPackageUseMarker.vue';

const props = defineProps<{
  items: MaterialLibraryPackageSummary[];
  selectedIds: string[];
  total: number;
  page: number;
  loading: boolean;
  disabled: boolean;
}>();
const emit = defineEmits<{
  toggle: [id: string];
  togglePage: [];
  clear: [];
  open: [item: MaterialLibraryPackageSummary];
  restore: [item: MaterialLibraryPackageSummary];
  page: [value: number];
}>();
const selectable = computed(() => props.items.filter(item => !item.deleted_at));
const selectedSet = computed(() => new Set(props.selectedIds));
const pageSelected = computed(() => selectable.value.length > 0 && selectable.value.every(item => selectedSet.value.has(item.id)));
const pagePartSelected = computed(() => !pageSelected.value && selectable.value.some(item => selectedSet.value.has(item.id)));
const labels: Record<string, string> = { not_started: '未开始', queued: '排队中', running: '处理中', succeeded: '已完成', failed: '失败', cancelled: '已取消' };
const status = (value: string) => labels[value] ?? value;
</script>

<template>
  <Column :gap="0" class="surface-card min-h-0 overflow-hidden">
    <Row wrap x="between" y="center" :gap="12" class="px-12 py-8 border-b border-line">
      <span class="text-xs text-muted tabular-nums">共 {{ total }} 包 · 已选 {{ selectedIds.length }}</span>
      <v-btn variant="text" :disabled="disabled || !selectedIds.length" @click="emit('clear')">清空</v-btn>
    </Row>
    <v-progress-linear v-if="loading" indeterminate color="primary" />
    <div class="overflow-auto">
      <v-table density="compact" class="project-records-table min-w-900px" aria-label="材料批处理列表">
        <thead><tr>
          <th scope="col"><v-checkbox-btn :model-value="pageSelected" :indeterminate="pagePartSelected" :disabled="disabled || loading || !selectable.length" aria-label="勾选本页材料包" @update:model-value="emit('togglePage')" /></th>
          <th scope="col">材料包</th><th scope="col">文件数</th><th scope="col">文本提取</th><th scope="col">脱敏任务</th><th scope="col" title="当前版本最近一次整理任务，跨来源与期次；具体来源是否就绪以批处理预览为准">整理任务</th><th scope="col">使用范围</th><th scope="col">更新时间</th><th scope="col">操作</th>
        </tr></thead>
        <tbody>
          <tr v-for="item in items" :key="item.id">
            <td><v-checkbox-btn :model-value="selectedSet.has(item.id)" :disabled="disabled || loading || !!item.deleted_at" :aria-label="`勾选 ${item.name}`" @update:model-value="emit('toggle', item.id)" /></td>
            <td class="min-w-240 max-w-400"><button type="button" class="appearance-none border-0 bg-transparent p-0 font-sans cursor-pointer text-left text-primary whitespace-normal break-words hover:underline focus-visible:outline" @click="emit('open', item)">{{ item.name }}</button><Row v-if="item.source_batch || item.material_grade || item.package_profile?.domain" wrap :gap="4" class="mt-4"><v-chip v-if="item.material_grade" size="x-small" color="primary" variant="tonal">{{ item.material_grade }}</v-chip><v-chip v-if="item.source_batch" size="x-small" variant="tonal">{{ item.source_batch }}</v-chip><v-chip v-if="item.package_profile?.domain" size="x-small" variant="outlined">{{ item.package_profile.domain }}</v-chip></Row><p v-if="item.deleted_at" class="text-xs text-muted">已归档</p></td>
            <td>{{ item.file_count }}</td>
            <td><v-chip size="small" variant="tonal" :color="item.extraction_status === 'failed' ? 'error' : item.extraction_status === 'succeeded' ? 'success' : undefined">{{ status(item.extraction_status) }}</v-chip></td>
            <td><v-chip size="small" variant="tonal" :color="item.redaction_status === 'failed' ? 'error' : item.redaction_status === 'succeeded' ? 'success' : undefined">{{ status(item.redaction_status) }}</v-chip><p v-if="item.available_redaction_count > 0" class="text-xs text-muted">历史可用 {{ item.available_redaction_count }} 版</p></td>
            <td><v-chip size="small" variant="tonal" :color="item.preparation_status === 'failed' ? 'error' : item.preparation_status === 'succeeded' ? 'success' : undefined">{{ item.preparation_status ? status(item.preparation_status) : '待核实' }}</v-chip></td>
            <td><LibraryPackageUseMarker :uses="item.material_uses" /></td>
            <td class="text-xs text-muted whitespace-nowrap">{{ dateLabel(item.updated_at) }}</td>
            <td><v-btn v-if="item.deleted_at" variant="text" :disabled="disabled" @click="emit('restore', item)">恢复</v-btn><v-btn v-else variant="text" @click="emit('open', item)">查看材料</v-btn></td>
          </tr>
          <tr v-if="!loading && !items.length"><td colspan="9" class="text-center text-muted">没有匹配的材料包</td></tr>
        </tbody>
      </v-table>
    </div>
    <Row x="between" y="center" :gap="12" class="p-12 border-t border-line">
      <span class="text-sm text-muted">第 {{ page }} / {{ Math.max(1, Math.ceil(total / 30)) }} 页</span>
      <Row :gap="8"><v-btn variant="outlined" :disabled="disabled || loading || page === 1" @click="emit('page', page - 1)">上一页</v-btn><v-btn variant="outlined" :disabled="disabled || loading || page * 30 >= total" @click="emit('page', page + 1)">下一页</v-btn></Row>
    </Row>
  </Column>
</template>
