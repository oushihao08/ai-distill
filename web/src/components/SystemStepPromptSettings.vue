<!-- 文件职责：在项目目录首页维护脱敏与出题的系统默认提示词；仅新建项目复制这些值。 -->
<script setup lang="ts">
import {api} from '../api/client';
import {AUTHORING_FIXED_PROMPT} from '@shared/step-prompts';
import {DEFAULT_AGENT_SETTINGS} from '@shared/agent-defaults';
type PromptKey='4'|'9';
type PromptSet=Record<PromptKey,string>;
const labels:Record<PromptKey,string>={'9':'脱敏','4':'出题'};
const order:PromptKey[]=['4'];
const prompts=shallowRef<PromptSet>({'4':'','9':''});
const saved=shallowRef<PromptSet>({'4':'','9':''});
const authoringDefaults=ref<{model:string;reasoning_effort:string}>({...DEFAULT_AGENT_SETTINGS});
const savedAuthoring=shallowRef('');
const selected=shallowRef<PromptKey>('4');
const open=shallowRef(false),loading=shallowRef(false),busy=shallowRef(false),error=shallowRef('');
const dirty=computed(()=>order.some(key=>prompts.value[key]!==saved.value[key])||JSON.stringify(authoringDefaults.value)!==savedAuthoring.value);
async function show(){
 try{loading.value=true;error.value='';const result=await api<{prompts:PromptSet;authoring_defaults:{model:string;reasoning_effort:string}}>('/system/step-prompts');authoringDefaults.value={...result.authoring_defaults};savedAuthoring.value=JSON.stringify(authoringDefaults.value);prompts.value={...result.prompts};saved.value={...result.prompts};open.value=true;}
 catch(cause){error.value=cause instanceof Error?cause.message:'读取系统提示词失败';open.value=true;}
 finally{loading.value=false;}
}
async function save(){
 try{busy.value=true;error.value='';const result=await api<{prompts:PromptSet}>('/system/step-prompts',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({prompts:prompts.value,authoring_defaults:authoringDefaults.value})});prompts.value={...result.prompts};saved.value={...result.prompts};savedAuthoring.value=JSON.stringify(authoringDefaults.value);}
 catch(cause){error.value=cause instanceof Error?cause.message:'保存系统提示词失败';}
 finally{busy.value=false;}
}
</script>
<template>
 <v-btn variant="outlined" :loading="loading" :disabled="loading" @click="show">系统默认提示词</v-btn>
 <v-dialog v-model="open" max-width="920" scrollable>
  <v-card class="surface-card max-h-[90vh] overflow-hidden">
   <v-card-title class="p-16 pb-8"><Row x="between" y="center"><h2 class="section-title">系统默认提示词与模型</h2><v-btn icon="$close" variant="text" aria-label="关闭系统提示词配置" :disabled="busy" @click="open=false" /></Row></v-card-title>
   <v-card-text class="min-h-0 overflow-y-auto p-16 pt-0">
    <Column :gap="12">
     <v-tabs v-if="order.length>1" v-model="selected" color="primary" density="compact"><v-tab v-for="key in order" :key="key" :value="key">{{ labels[key] }}</v-tab></v-tabs>
     <v-window v-model="selected"><v-window-item v-for="key in order" :key="key" :value="key">
      <Column :gap="12">
       <details v-if="key==='4'" class="rounded-lg border border-line-subtle px-12 py-8"><summary class="text-xs font-medium text-muted cursor-pointer">系统固定通用出题规则</summary><pre class="mt-8 max-h-[260px] overflow-auto whitespace-pre-wrap break-words text-xs">{{ AUTHORING_FIXED_PROMPT }}</pre></details>
       <Row v-if="key==='4'" :gap="12"><v-text-field v-model="authoringDefaults.model" label="新期出题默认模型" :disabled="busy||loading"/><v-select v-model="authoringDefaults.reasoning_effort" label="推理强度" :items="['none','minimal','low','medium','high','xhigh','max','ultra']" :disabled="busy||loading"/></Row>
       <v-textarea v-model="prompts[key]" :label="key==='4'?'新项目出题默认要求':`${labels[key]}系统提示词`" rows="16" no-resize maxlength="12000" counter="12000" :disabled="busy||loading" />
      </Column>
     </v-window-item></v-window>
     <v-alert v-if="error" type="error" density="compact">{{ error }}</v-alert>
    </Column>
   </v-card-text>
   <v-card-actions class="p-16 pt-8"><Row x="end" :gap="8" class="w-full"><v-btn :disabled="busy" @click="open=false">关闭</v-btn><v-btn color="primary" variant="flat" :loading="busy" :disabled="busy||loading||!dirty||order.some(key=>!prompts[key].trim())" @click="save">保存</v-btn></Row></v-card-actions>
  </v-card>
 </v-dialog>
</template>
