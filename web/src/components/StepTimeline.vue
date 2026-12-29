<!--
职责：按接口步骤顺序呈现单题流程及各步状态、时间和可插入操作。
关键方法与用法：`stepMessage()` 生成步骤说明；接收 `steps`，通过插槽承载详情页提供的派发、设置和结果操作。
-->

<script setup lang="ts">
import {workflowStepDisplay} from '../utils/workflow-status';
import type { Step } from '../types/api';
import { dateLabel } from '../utils/format';
const props = defineProps<{ steps: Step[] }>();
defineSlots<{
 actions(props: { step: Step }): any;
 artifacts(props: { step: Step }): any;
}>();
const completed = computed(() => props.steps.filter(step => step.status === 'succeeded').length);
function statusLabel(step:Step){return workflowStepDisplay({steps:props.steps},step.ordinal).label;}
function statusColor(step:Step){return workflowStepDisplay({steps:props.steps},step.ordinal).color;}
function stepMessage(step: Step) {
 if(step.executions&&(step.executions.length||step.status==='running'))return workflowStepDisplay({steps:props.steps},step.ordinal).reason;
 if (step.status === 'running') return '正在执行';
 if (step.status === 'failed') return '执行失败';
 if (step.status === 'skipped') return '已跳过';
 if (step.finished_at) return dateLabel(step.finished_at);
 return step.implemented ? '等待执行' : '此环节尚未开放';
}
</script>
<template><section class="surface-card p-16 min-w-0"><Column :gap="12">
 <Row x="between" wrap y="center"><h2 class="section-title">流程</h2><span class="text-xs text-muted tabular-nums">{{ completed }} / {{ steps.length }}</span></Row>
 <v-progress-linear color="primary" :model-value="steps.length ? completed / steps.length * 100 : 0" rounded />
 <ol class="list-none m-0 p-0"><li v-for="step in steps" :id="`workflow-step-${step.ordinal}`" :key="step.ordinal" class="border-b border-line-subtle last:border-b-0 py-10">
  <Row x="between" wrap y="center" :gap="10"><Row y="center" :gap="10"><v-avatar :color="statusColor(step)" variant="tonal" size="small"><UiIcon v-if="step.status === 'succeeded'" name="check" /><span v-else class="text-xs">{{ step.display_position ?? step.position ?? step.ordinal }}</span></v-avatar><Column :gap="2"><span class="font-medium text-sm">{{ step.name }}</span><span class="text-xs text-muted">{{ stepMessage(step) }}</span></Column></Row><Row wrap y="center" :gap="6"><slot name="actions" :step="step" /><v-chip size="small" :color="statusColor(step)">{{ statusLabel(step) }}</v-chip></Row></Row>
  <v-alert v-if="step.error" type="error" density="compact" class="mt-8">{{ step.error }}</v-alert>
  <slot name="artifacts" :step="step" />
 </li></ol>
</Column></section></template>
