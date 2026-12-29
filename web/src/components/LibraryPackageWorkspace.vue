<!-- 职责：组织材料包文件版本、文件选择和三步处理操作，阅读交给LibraryFileReader。
props.revisions固定文件版本；busy限制写操作；run通知父页面派发真实任务，refresh用于刷新任务状态。 -->
<script setup lang="ts">
import type {MaterialProcessingMode} from '@shared/material-library';
import type {LibraryRevision,LibraryPreparationSummary} from '../types/material-library';
import {api} from '../api/client';
import {dateLabel} from '../utils/format';
import {defaultLibraryRedactionTemplateId} from '@shared/redaction-templates';
const props=defineProps<{revisions:LibraryRevision[];busy:boolean;bundle?:boolean;processingMode?:MaterialProcessingMode;projectId?:string;preparations:LibraryPreparationSummary[];preparationStatus:'loading'|'error'|'unavailable'|'ready'}>();
const emit=defineEmits<{run:[revision:LibraryRevision,kind:'intake'|'extract'|'redact',templateId?:string];refresh:[]}>();
const templates=shallowRef<{id:string;name:string;workflow:string}[]>([]),templateId=shallowRef(''),templateError=shallowRef('');
const selectedTemplate=computed(()=>props.processingMode==='mask'?undefined:templates.value.find(t=>t.id===templateId.value));
onMounted(async()=>{
 if(props.bundle)return;
 try{
  templates.value=(await api<{items:typeof templates.value}>('/material-library/redaction-templates')).items;
  templateId.value=defaultLibraryRedactionTemplateId(templates.value);
 }catch(error){templateError.value=error instanceof Error?error.message:'读取模板失败';}
});
const revisionId=shallowRef(''),fileId=shallowRef('');
type FileMode='source'|'redacted'|'compare'|'prepare';
const fileMode=shallowRef<FileMode>('source'),redactionId=shallowRef('');
const revision=computed(()=>props.revisions.find(item=>item.id===revisionId.value)??props.revisions.find(item=>item.state==='ready')??props.revisions[0]);
const file=computed(()=>revision.value?.files.find(item=>item.id===fileId.value)??revision.value?.files[0]);
const revisionSelection=computed({get:()=>revision.value?.id??'',set:(id:string)=>{revisionId.value=id;fileId.value='';}});
const fileSelection=computed({get:()=>file.value?.id??'',set:(id:string)=>{fileId.value=id;}});
const selectedRedaction=computed(()=>revision.value?.redactions.find(item=>item.id===redactionId.value)??revision.value?.redactions.find(item=>item.usable_for_question===true||item.usable_for_question==='true')??revision.value?.redactions[0]);
const redactionSelection=computed({get:()=>selectedRedaction.value?.id??'',set:(id:string)=>{redactionId.value=id;}});
const redactionItems=computed(()=>revision.value?.redactions.map((item,index)=>({title:`脱敏版本 ${revision.value!.redactions.length-index} · ${item.redaction_template_name??'原有处理'} · ${dateLabel(item.created_at)}`,value:item.id}))??[]);
watch([()=>revision.value?.id,()=>file.value?.id],()=>{fileMode.value='source';});
const extracted=computed(()=>revision.value?.jobs.some(item=>item.kind==='extract'&&item.status==='succeeded')??false);
const usable=computed(()=>revision.value?.redactions.some(item=>item.usable_for_question===true||item.usable_for_question==='true')??false);
const active=computed(()=>revision.value?.jobs.find(item=>item.kind!=='prepare'&&['queued','running'].includes(item.status)));
const names={intake:'入库',extract:'识别原文',redact:'脱敏',prepare:'材料整理'};
const preparationReady=computed(()=>props.preparations.some(item=>item.revision_id===revision.value?.id&&item.redaction_id===(props.processingMode==='original'?null:revision.value?.redactions.find(redaction=>redaction.usable_for_question===true||redaction.usable_for_question==='true')?.id??null)&&(!props.projectId||!item.project_id||item.project_id===props.projectId)));
function stageStatus(kind:'extract'|'redact'|'prepare',complete:boolean){
 const latest=revision.value?.jobs.filter(job=>job.kind===kind).sort((a,b)=>b.created_at.localeCompare(a.created_at))[0];
 if(latest?.status==='queued')return{label:'排队中',color:'info'};
 if(latest?.status==='running')return{label:'处理中',color:'primary'};
 if(latest?.status==='failed')return{label:complete?'最近失败 · 有可用结果':'失败',color:'error'};
 if(latest?.status==='cancelled')return{label:complete?'已取消 · 有可用结果':'已取消',color:'warning'};
 return{label:complete?'已完成':'未完成',color:complete?'success':'secondary'};
}
const processingStatuses=computed(()=>[
 {name:'原文提取',...stageStatus('extract',extracted.value)},
 ...(props.processingMode==='original'?[{name:'脱敏',label:'无需脱敏',color:'secondary'}]:[{name:'脱敏',...stageStatus('redact',usable.value)}]),
 {name:'材料整理',...(props.preparationStatus==='loading'?{label:'读取中',color:'secondary'}:props.preparationStatus==='error'?{label:'状态读取失败',color:'warning'}:props.preparationStatus==='unavailable'?{label:'未启用',color:'secondary'}:stageStatus('prepare',preparationReady.value))},
]);

</script>
<template><Column :gap="0" class="min-w-0">
 <Row wrap y="center" :gap="8" class="px-8 py-8 border-b border-line">
  <span class="text-xs whitespace-nowrap" :class="revision?.state==='ready'?'text-success':'text-muted'">{{ revision?.state==='ready'?'已入库':'待入库' }}</span>
  <v-chip v-for="stage in processingStatuses" :key="stage.name" size="small" variant="tonal" :color="stage.color">{{ stage.name }}：{{ stage.label }}</v-chip>
  <v-chip v-if="revision?.load_eligible===false" size="small" color="warning" variant="tonal">合并材料 ≤10页（约 {{ revision.load_estimated_docx_pages }} 页）</v-chip>
  <template v-if="revision">
   <v-btn v-if="bundle" color="primary" :disabled="busy||!!active||!extracted" @click="emit('run',revision,'redact','aliases')">{{ usable?'重新整包脱敏':'整包脱敏' }}</v-btn>
   <template v-else>
    <v-btn v-if="revision.state==='pending'" :disabled="busy||!!active" @click="emit('run',revision,'intake')">入库</v-btn>
    <v-btn v-else :disabled="busy||!!active" @click="emit('run',revision,'extract')">{{ extracted?'重新识别':'识别原文' }}</v-btn>
    <v-btn v-if="props.processingMode!=='original'" color="primary" :disabled="busy||!!active||!extracted||!selectedTemplate" @click="emit('run',revision,'redact',templateId)">{{ usable?'重新脱敏':'脱敏' }}</v-btn>
    <v-select v-if="props.processingMode!=='original'&&props.processingMode!=='mask'" v-model="templateId" label="脱敏模板" :items="templates.map(t=>({title:t.name,value:t.id}))" hide-details class="w-full sm:w-220px sm:flex-none"/>
   </template>
   <span v-if="revisions.length===1" class="text-sm text-muted whitespace-nowrap">第 1 版 · {{ revision.file_count }} 份文件</span>
   <v-select v-else v-model="revisionSelection" label="文件版本" :items="revisions.map((item,index)=>({title:`第 ${revisions.length-index} 版 · ${dateLabel(item.created_at)}${item.state==='ready'?'':' (待入库)'}`,value:item.id}))" hide-details class="w-full sm:w-220px sm:flex-none"/>
   <v-select v-model="fileSelection" label="选择文件" :items="revision.files.map(item=>({title:`${item.original_name}${item.image_review_required?' · 需要核心图片':''}`,value:item.id}))" hide-details class="w-full sm:w-240px sm:flex-none"/>
   <v-select v-if="(fileMode==='redacted'||fileMode==='compare'||fileMode==='prepare')&&revision.redactions.length" v-model="redactionSelection" label="脱敏版本" :items="redactionItems" hide-details class="w-full sm:w-260px sm:flex-none"/>
  </template>
 </Row>
 <p v-if="props.processingMode" class="px-12 py-6 text-xs text-muted">本期模式：{{ props.processingMode==='original'?'提取原文':props.processingMode==='mask'?'历史遮挡（需改）':'Agent 化名' }}</p>
 <v-alert v-if="templateError" type="error" density="compact">{{ templateError }}</v-alert>

 <Row v-if="active" x="between" wrap y="center" :gap="12" class="px-16 py-12 bg-primary-soft"><span class="text-sm">{{ names[active.kind] }}任务{{ active.status==='queued'?'排队中':'执行中' }}。</span><v-btn size="small" variant="text" @click="emit('refresh')">刷新状态</v-btn></Row>
 <LibraryFileReader v-if="file&&revision" :key="`${revision.id}-${file.id}`" v-model:mode="fileMode" :file="file" :revision="revision" :redaction-id="redactionSelection" :project-id="projectId" :processing-mode="processingMode" :show-prepare="Boolean(props.bundle)" @refresh="emit('refresh')"/>
 <Column v-else x="center" y="center" :gap="12" class="p-32 min-h-320"><UiIcon name="file" class="text-muted"/><p class="text-sm text-muted">这个材料包还没有文件，请选择材料文件夹导入。</p></Column>
</Column></template>
