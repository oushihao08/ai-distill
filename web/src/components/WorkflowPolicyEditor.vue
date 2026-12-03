<!-- 职责：编辑单一步骤的流程 JSON，结构校验后通知父表单；不修改模型配置。props 为初始配置与步骤，change/invalid 供 StepSettings 保存与禁用提交。 -->
<script setup lang="ts">
import {validateWorkflowConfig,type WorkflowConfig} from '@shared/workflow-config';
const props=defineProps<{initial?:WorkflowConfig;ordinal:number;disabled?:boolean}>();
const emit=defineEmits<{change:[value:WorkflowConfig|undefined];invalid:[value:boolean]}>();
const enabled=shallowRef(!!props.initial);
const source=shallowRef(JSON.stringify(props.initial??{contract:'legacy',rules_text:'',reference_answer:'none',hooks:{before:[],after:[]}},null,2));
const error=shallowRef('');
function validate(){
 try{
  error.value='';
  if(!enabled.value){emit('change',undefined);emit('invalid',false);return;}
  const config=validateWorkflowConfig(JSON.parse(source.value));
  emit('change',config);emit('invalid',false);
 }catch(cause){error.value=cause instanceof Error?cause.message:'流程配置格式无效';emit('invalid',true);}
}
watch([enabled,source],validate,{immediate:true});
</script>
<template><Column :gap="8">
 <v-switch v-model="enabled" label="启用项目流程扩展" :disabled="disabled" hide-details />
 <p class="text-xs text-muted">未启用时沿用原流程。before/after 留空即空钩子；脚本相对项目 skill 的上级目录，默认同步。配置只影响新派发任务。</p>
 <details v-if="enabled"><summary class="text-sm cursor-pointer">钩子配置示例</summary><pre class="text-xs whitespace-pre-wrap">{{ JSON.stringify({id:'collect',script:'hooks/collect.ts',files:['hooks/collect.ts'],mode:'sync',params:{},timeout_ms:60000,idempotent:true},null,2) }}</pre></details>
 <v-textarea v-if="enabled" v-model="source" label="流程配置 JSON" rows="12" :disabled="disabled" :error-messages="error" />
</Column></template>
