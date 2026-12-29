<!--
职责：生成项目 skill 候选、显示异步尝试并将候选采用为当前项目 skill。
关键方法与用法：`loadCodexConfig()` 读取模型选项，`generate()` 创建任务，`adopt()` 更新项目当前 skill；接收 `projectId` 并通过 `adopted` 通知项目面板刷新。
-->

<script setup lang="ts">
import {api} from '@/api/client';
import {useResource} from '@/composables/useResource';
import {dateLabel} from '@/utils/format';
interface CodexModelOption {slug:string;supported_reasoning_levels:{effort:string}[]}
interface CodexConfig {model_options:CodexModelOption[]}
interface ProjectCodexSettings {model:string;reasoning_effort:string;source:'project'|'system'}
const props=defineProps<{projectId:string;phaseCapable?:boolean}>();
const emit=defineEmits<{adopted:[]}>();
interface Generation {id:string;status:string;error:string|null;created_at:string;config:{model:string;reasoning_effort:string};result:{candidate_path:string;publishable:boolean;issues:string[];unresolved:{id:string;detail:string;blocking?:boolean}[];summary:string}|null}
const {data,error,loading,refresh}=useResource<Generation[]>(`/projects/${props.projectId}/skill/attempts`);
const model=shallowRef(''),effort=shallowRef('medium'),busy=shallowRef(false),loadingCodex=shallowRef(true);
const availableModels=shallowRef<CodexModelOption[]>([]);
const defaultSource=shallowRef<'project'|'system'>('system');
const modelItems=computed(()=>availableModels.value.map(item=>({title:item.slug,value:item.slug})));
const effortItems=computed(()=>availableModels.value.find(item=>item.slug===model.value)?.supported_reasoning_levels.map(level=>level.effort)??[]);
const active=computed(()=>data.value?.some(a=>['waiting','running'].includes(a.status))??false);
const labels:Record<string,string>={waiting:'排队',running:'生成中',succeeded:'候选已生成',failed:'失败',skipped:'已失效'};
async function loadCodexConfig(){
 try{
  loadingCodex.value=true;
  const [config,defaults]=await Promise.all([api<CodexConfig>('/agent/config'),api<ProjectCodexSettings>(`/projects/${props.projectId}/agent-settings`)]);
  availableModels.value=config.model_options??[];
  defaultSource.value=defaults.source;
  model.value=defaults.model||availableModels.value[0]?.slug||'';
  effort.value=defaults.reasoning_effort||'medium';
 }catch(cause){error.value=cause instanceof Error?cause.message:'读取Codex模型清单失败';}
 finally{loadingCodex.value=false;}
}
async function generate(){try{busy.value=true;await api(`/projects/${props.projectId}/skill/generate`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({model:model.value,reasoning_effort:effort.value})});await refresh();}catch(cause){error.value=cause instanceof Error?cause.message:'生成提交失败';}finally{busy.value=false;}}
async function adopt(id:string){try{busy.value=true;await api(`/projects/${props.projectId}/skill/attempts/${id}/adopt`,{method:'POST'});emit('adopted');await refresh();}catch(cause){error.value=cause instanceof Error?cause.message:'采用失败';}finally{busy.value=false;}}
let timer:ReturnType<typeof setInterval>|undefined;
onMounted(()=>{loadCodexConfig();timer=setInterval(()=>{if(active.value&&!loading.value&&!document.hidden)void refresh();},10000);});onUnmounted(()=>clearInterval(timer));
</script>
<template><Column class="border-b border-line-subtle pb-12" :gap="10"><h3 class="text-sm font-medium">{{ phaseCapable?'生成本期 Skill 候选':'生成 Skill 候选' }}</h3><Row wrap y="center" :gap="8"><v-combobox :return-object="false" v-model="model" label="模型" :items="modelItems" hide-details :disabled="busy||active||loadingCodex" /><v-combobox :return-object="false" v-model="effort" label="推理强度" :items="effortItems" hide-details :disabled="busy||active||loadingCodex" /><v-btn color="primary" variant="flat" :loading="busy" :disabled="busy||active||loadingCodex||!model||!(effort??'').trim()" @click="generate">生成候选</v-btn></Row><p v-if="!loadingCodex&&!modelItems.length" class="text-xs text-warning">模型建议不可用，可直接输入。</p><v-alert v-if="error" type="error" density="compact">{{ error }}</v-alert><Column v-for="attempt in data" :key="attempt.id" class="border-t border-line-subtle pt-10" :gap="6"><Row wrap y="center" :gap="8"><strong class="text-sm">{{ labels[attempt.status]??attempt.status }}</strong><span class="text-xs text-muted">{{ dateLabel(attempt.created_at) }} · {{ attempt.config.model }}</span></Row><p v-if="attempt.error" class="text-xs text-danger">{{ attempt.error }}</p><template v-if="attempt.result"><p class="text-xs text-muted">{{ attempt.result.summary }}</p><code class="text-xs text-muted break-all">{{ attempt.result.candidate_path }}</code><v-btn v-if="attempt.result.publishable" color="primary" variant="outlined" :loading="busy" :disabled="busy||active" @click="adopt(attempt.id)">{{ phaseCapable?'设为本期 Skill':'采用' }}</v-btn><p v-for="issue in attempt.result.issues" :key="issue" class="text-xs text-danger">{{ issue }}</p><p v-for="issue in attempt.result.unresolved" :key="issue.id" class="text-xs text-danger">{{ issue.blocking===false?'待确认':'阻断' }} · {{ issue.id }}：{{ issue.detail }}</p></template></Column></Column></template>
