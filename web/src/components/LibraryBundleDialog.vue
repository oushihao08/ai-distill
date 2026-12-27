<!-- 组合材料包详情。只读取组合自身固定的文件集合与提取任务，独立派发整包化名。 -->
<script setup lang="ts">
import type { MaterialBundleSummary } from '@shared/material-bundle';
import type { LibraryPreparationSummary, LibraryRevision } from '../types/material-library';
import { api, apiPostIntent } from '../api/client';

const props = defineProps<{ bundleId: string }>();
const emit = defineEmits<{ close: []; refresh: [] }>();
const bundle = shallowRef<MaterialBundleSummary>();
const revision = shallowRef<LibraryRevision>();
const preparations = shallowRef<LibraryPreparationSummary[]>([]);
const preparationStatus = shallowRef<'loading' | 'ready' | 'unavailable' | 'error'>('loading');
const error = shallowRef(''), notice = shallowRef('');
const loading = shallowRef(false), submitting = shallowRef(false);
let controller: AbortController | undefined;

async function load() {
  controller?.abort();
  const current = new AbortController();
  controller = current;
  const options = { signal: current.signal };
  loading.value = true;
  error.value = '';
  try {
    const summary = await api<MaterialBundleSummary>(`/material-library/bundles/${encodeURIComponent(props.bundleId)}`, options);
    if (current.signal.aborted) return;
    if (summary.id !== props.bundleId) throw new Error('组合材料包身份不匹配，请刷新后核对');
    bundle.value = summary;
    if (!summary.source_revision_id || summary.deleted_at) return;
    const base = `/material-library/packages/${summary.id}`;
    preparationStatus.value = 'loading';
    const [revisions, prepared] = await Promise.allSettled([
      api<{ items: LibraryRevision[] }>(`${base}/revisions`, options),
      api<{ available: boolean; items: LibraryPreparationSummary[] }>(`${base}/preparations`, options),
    ]);
    if (current.signal.aborted) return;
    if (revisions.status === 'rejected') throw revisions.reason;
    const source = revisions.value.items.find(r => r.id === summary.source_revision_id && r.package_id === summary.id);
    const extraction = source?.jobs.find(j => j.id === summary.source_extraction_job_id && j.kind === 'extract' && j.status === 'succeeded');
    if (!source || !extraction) throw new Error('找不到该组合的原文版本或提取记录，请核对组合状态');
    revision.value = source;
    preparations.value = prepared.status === 'fulfilled' ? prepared.value.items : [];
    preparationStatus.value = prepared.status === 'rejected' ? 'error' : prepared.value.available ? 'ready' : 'unavailable';
  } catch (cause) {
    if (!current.signal.aborted) {
      revision.value = undefined;
      error.value = cause instanceof Error ? cause.message : '读取组合材料包失败';
    }
  } finally {
    if (controller === current) loading.value = false;
  }
}
function refresh() {
  emit('refresh');
  return load();
}
async function redact() {
  const item = bundle.value;
  const source = revision.value;
  if (submitting.value || loading.value || !source || source.id !== item?.source_revision_id || !item.source_extraction_job_id || item.deleted_at) return;
  if (item.execution_target !== 'local') {
    error.value = '服务端原件请通过 CLI 指定 server 执行端和 API 化名配置';
    return;
  }
  const previous = source.redactions.find(r => r.extraction_job_id === item.source_extraction_job_id && (r.usable_for_question === true || r.usable_for_question === 'true'));
  submitting.value = true;
  error.value = '';
  notice.value = '';
  try {
    const job = await apiPostIntent<{ reused: boolean }>(`/material-library/revisions/${item.source_revision_id}/jobs`, {
      kind: 'redact', execution_target: item.execution_target, template_id: 'aliases', extraction_job_id: item.source_extraction_job_id,
      ...(previous ? { previous_job_id: previous.redaction_job_id } : {}),
    });
    notice.value = job.reused ? '已复用整包脱敏任务，请查看处理记录。' : '已提交整包脱敏任务。完成后刷新查看结果。';
    await refresh();
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '提交整包脱敏失败';
  } finally {
    submitting.value = false;
  }
}

onMounted(load);
onBeforeUnmount(() => controller?.abort());
</script>

<template>
  <v-dialog :model-value="true" :persistent="submitting" scrollable max-width="1200" aria-labelledby="bundle-title" @update:model-value="!$event && !submitting && emit('close')">
    <v-card class="max-h-[85vh] overflow-hidden">
      <v-card-title>
        <Row :gap="12" x="between">
          <h2 id="bundle-title" class="text-base font-semibold truncate">{{ bundle?.name ?? '组合材料包' }}</h2>
          <Row :gap="8">
            <v-btn variant="text" :loading="loading" :disabled="submitting" @click="refresh">刷新</v-btn>
            <v-btn icon="$close" variant="text" :disabled="submitting" aria-label="关闭组合材料包" @click="emit('close')" />
          </Row>
        </Row>
      </v-card-title>
      <v-card-text class="min-h-0 overflow-y-auto">
        <Column :gap="12">
          <v-alert v-if="error" type="error" role="alert">{{ error }}</v-alert>
          <v-alert v-if="notice" type="success" role="status">{{ notice }}</v-alert>
          <template v-if="bundle">
            <details class="border border-line rounded-md p-12" :open="!bundle.source_revision_id || !!bundle.deleted_at">
              <summary class="cursor-pointer text-sm font-medium">{{ bundle.member_count }} 个基础包 · 查看组合依据和成员</summary>
              <Column :gap="8" class="mt-12 text-sm">
                <p v-if="bundle.blueprint.business_scenario">{{ bundle.blueprint.business_scenario }}</p>
                <p v-if="bundle.blueprint.shared_constraint">共同约束：{{ bundle.blueprint.shared_constraint }}</p>
                <p v-if="bundle.blueprint.cross_pack_coupling">跨包关联：{{ bundle.blueprint.cross_pack_coupling }}</p>
                <Row v-for="member in bundle.members" :key="member.package_id" :gap="8" wrap>
                  <RouterLink class="link-text" :to="`/materials/${member.package_id}`">{{ member.position }}. {{ member.package_name }}</RouterLink>
                  <span v-if="member.member_role" class="text-muted">{{ member.member_role }}</span>
                </Row>
              </Column>
            </details>
            <p v-if="!bundle.source_revision_id" class="text-sm text-muted">历史组合仅保留成员引用。需要整包脱敏时，请从基础包原文重新组包。</p>
            <p v-else-if="bundle.deleted_at" class="text-sm text-muted">组合已归档。</p>
            <template v-else-if="revision">
              <LibraryPackageWorkspace bundle :revisions="[revision]" :busy="submitting || loading"
                :preparations="preparations" :preparation-status="preparationStatus" @run="redact" @refresh="refresh" />
              <details class="border border-line rounded-md p-12">
                <summary class="cursor-pointer text-sm">处理记录</summary>
                <LibraryJobHistory :revision-id="revision.id" :jobs="revision.jobs" :disabled="submitting || loading" @refresh="refresh" />
              </details>
            </template>
          </template>
        </Column>
      </v-card-text>
    </v-card>
  </v-dialog>
</template>
