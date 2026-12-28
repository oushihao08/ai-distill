<!-- 豆包标答附件预览。读取当前出题结果，重出期间按成功记录 ID 只读上一版，不生成文件。 -->
<script setup lang="ts">
import { parseReferenceFiles, referenceParagraphs, type ReferenceCell } from '@shared/reference-files';
import { api } from '../api/client';
import type { Attempt, WorkflowDetail } from '../types/api';
import { dateLabel } from '../utils/format';

const props = defineProps<{ detail: WorkflowDetail }>();
const current = computed(() => props.detail.steps.find(step => step.ordinal === 4));
const previous = computed(() => current.value?.status === 'succeeded' ? undefined :
  props.detail.attempts.findLast(item => item.ordinal === 4 && item.status === 'succeeded'));
const history = shallowRef<Attempt>();
const error = shallowRef('');
const expanded = shallowRef('');
const archived = computed(() => props.detail.steps.some(step => step.ordinal === 8 && step.status === 'succeeded'));
const result = computed(() => previous.value ? history.value?.result : current.value?.result);

watch(() => previous.value?.id, async (id, _, onCleanup) => {
  history.value = undefined;
  error.value = '';
  if (!id) return;
  const controller = new AbortController();
  onCleanup(() => controller.abort());
  try {
    const attempt = await api<Attempt & { workflow_id: string }>('/attempts/' + id, { signal: controller.signal });
    if (controller.signal.aborted) return;
    if (attempt.id !== id || attempt.workflow_id !== props.detail.workflow.id || attempt.ordinal !== 4 || attempt.status !== 'succeeded') {
      throw new Error('上次成功记录与当前题目不匹配');
    }
    history.value = attempt;
  } catch (cause) {
    if (!controller.signal.aborted) error.value = cause instanceof Error ? cause.message : '读取上一版失败';
  }
}, { immediate: true });

const preview = computed(() => {
  const data = result.value as Record<string, unknown> | null;
  const answer = typeof data?.reference_answer === 'string' ? data.reference_answer : '';
  try {
    return { files: parseReferenceFiles(data?.reference_files ?? [], answer), paragraphs: referenceParagraphs(answer) };
  } catch (cause) {
    return { files: [], paragraphs: [], error: cause instanceof Error ? cause.message : '附件数据格式不支持预览' };
  }
});
watch([() => props.detail.workflow.id, () => current.value?.result?.question_version, () => previous.value?.id], () => {
  expanded.value = '';
});
function cellValue(cell: ReferenceCell) {
  if (cell && typeof cell === 'object') return cell.cached_value ?? '未缓存';
  return cell;
}
</script>

<template>
 <Column :gap="12" class="min-w-0">
  <p v-if="previous" class="text-sm text-muted">上次成功版本 · {{ dateLabel(previous.finished_at || previous.started_at) }} · 当前版本尚未出题成功</p>
  <v-alert v-if="error || preview.error" type="error">{{ error || preview.error }}</v-alert>
  <p v-else-if="previous && !history" class="text-sm text-muted">正在读取上一版附件…</p>
  <p v-else-if="!preview.files.length" class="text-sm text-muted">{{ result ? '此版本未保存标准答案附件。' : '出题完成后可查看附件。' }}</p>
  <template v-else>
   <p class="text-sm text-muted">{{ archived && !previous ? '已归档，可在第 8 步下载标准答案附件 ZIP。' : '当前展示已保存的附件内容，第 8 步归档时生成文件。' }}</p>
   <div v-for="file in preview.files" :key="file.name" class="min-w-0 rounded border border-line-subtle p-12">
    <Row x="between" y="center" :gap="8">
     <Column :gap="4" class="min-w-0">
      <strong class="text-sm break-all">{{ file.name }}</strong>
      <span class="text-xs text-muted">{{ 'paragraphs' in file ? 'Word' : file.sheets.length + ' 张工作表' }}{{ file.pdf ? ' · 同步生成 PDF' : '' }}{{ file.internal_review ? ' · 内部审改件' : '' }}</span>
     </Column>
     <v-btn variant="text" color="primary" :aria-expanded="expanded === file.name" @click="expanded = expanded === file.name ? '' : file.name">{{ expanded === file.name ? '收起' : '预览' }}</v-btn>
    </Row>
    <Column v-if="expanded === file.name" :gap="12" class="mt-12 min-w-0">
     <template v-if="'paragraphs' in file">
      <p v-for="(part, index) in file.paragraphs.length ? file.paragraphs.map(i => preview.paragraphs[i-1]) : preview.paragraphs" :key="index" class="text-sm whitespace-pre-wrap break-words">{{ part }}</p>
     </template>
     <template v-else>
      <section v-for="sheet in file.sheets" :key="sheet.name" class="min-w-0">
       <h4 class="text-sm mb-8">{{ sheet.name }}</h4>
       <v-table density="compact" fixed-header class="max-h-[46vh] overflow-auto">
        <thead><tr><th v-for="name in sheet.columns" :key="name" scope="col" class="whitespace-nowrap">{{ name }}</th></tr></thead>
        <tbody><tr v-for="(row, i) in sheet.rows" :key="i">
         <td v-for="(cell, j) in row" :key="j" class="align-top py-8">
          <div class="min-w-100px max-w-360px break-words whitespace-pre-wrap">{{ cellValue(cell) }}</div>
          <code v-if="cell && typeof cell === 'object'" class="text-xs text-muted break-all">{{ cell.formula }}</code>
         </td>
        </tr></tbody>
       </v-table>
      </section>
     </template>
     <p v-for="(note,index) in file.internal_review?.comments" :key="index" class="text-sm text-muted">
      批注 · {{ 'paragraph' in note ? '正文第 ' + note.paragraph + ' 段' : note.sheet + ' 第 ' + note.row + ' 行第 ' + note.column + ' 列' }} · {{ preview.paragraphs[note.note_paragraph-1] }}
     </p>
    </Column>
   </div>
  </template>
 </Column>
</template>
