<!--
职责：管理当前期次的 Codex 默认模型和推理强度，并可恢复继承全局设置。
关键方法与用法：`load()` 读取期次设置与模型能力，`save()` 写入当前期次覆盖，`inherit()` 删除覆盖；项目详情页以期次 `projectId` 加载此面板。
-->

<script setup lang="ts">
import {api} from '../api/client';
interface ModelOption {slug:string;supported_reasoning_levels:{effort:string}[]}
interface AgentDriverCatalog {id:string;label:string;model_options:ModelOption[]}
interface Settings {model:string;reasoning_effort:string;source:'project'|'system'}
const props=defineProps<{projectId:string;plain?:boolean}>();
const model=shallowRef(''),effort=shallowRef(''),source=shallowRef<'project'|'system'>('system');
const options=shallowRef<ModelOption[]>([]),loading=shallowRef(true),busy=shallowRef(false),error=shallowRef('');
const modelItems=computed(()=>options.value.map(item=>({title:item.slug,value:item.slug})));
const effortItems=computed(()=>options.value.find(item=>item.slug===model.value)?.supported_reasoning_levels.map(level=>level.effort)??['low','medium','high']);
const canSave=computed(()=>Boolean((model.value??'').trim()&&(effort.value??'').trim()));
function apply(settings:Settings){model.value=settings.model;effort.value=settings.reasoning_effort;source.value=settings.source;}
async function load(){
 try{loading.value=true;error.value='';const [catalog,settings]=await Promise.all([api<{model_options:ModelOption[];agent_drivers?:AgentDriverCatalog[]}>('/agent/config'),api<Settings>(`/projects/${props.projectId}/agent-settings`)]);options.value=catalog.agent_drivers?.length?catalog.agent_drivers.flatMap(d=>d.model_options):catalog.model_options??[];apply(settings);}
 catch(cause){error.value=cause instanceof Error?cause.message:'读取项目Codex设置失败';}finally{loading.value=false;}
}
async function save(){
 try{busy.value=true;error.value='';apply(await api<Settings>(`/projects/${props.projectId}/agent-settings`,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({model:model.value,reasoning_effort:effort.value})}));}
 catch(cause){error.value=cause instanceof Error?cause.message:'保存项目Codex设置失败';}finally{busy.value=false;}
}
async function inherit(){
 try{busy.value=true;error.value='';apply(await api<Settings>(`/projects/${props.projectId}/agent-settings`,{method:'DELETE'}));}
 catch(cause){error.value=cause instanceof Error?cause.message:'恢复全局默认失败';}finally{busy.value=false;}
}
onMounted(load);
</script>
<template><component :is="plain?'div':'section'" :class="plain?'':'surface-card px-16 py-12'"><Column :gap="10">
 <Row x="between" wrap y="center" :gap="8"><span class="text-xs text-muted">仅作用于本期 Codex 步骤；步骤覆盖优先。</span><v-chip size="small" :color="source==='project'?'primary':'secondary'">{{ source==='project'?'本期覆盖':'跟随全局' }}</v-chip></Row>
 <Row wrap y="center" :gap="8"><v-combobox :return-object="false" v-model="model" label="默认模型" :items="modelItems" :loading="loading" :disabled="loading||busy" class="flex-1 min-w-220px" /><v-combobox :return-object="false" v-model="effort" label="推理强度" :items="effortItems" :disabled="loading||busy" class="w-full sm:w-160px" /><v-btn color="primary" variant="flat" :loading="busy" :disabled="loading||busy||!canSave" @click="save">保存</v-btn><v-btn v-if="source==='project'" variant="text" :disabled="busy" @click="inherit">恢复全局</v-btn></Row>
 <p v-if="!loading&&!modelItems.length" class="text-xs text-warning">模型建议不可用，可直接输入。</p><v-alert v-if="error" type="error" density="compact">{{ error }}</v-alert>
</Column></component></template>
