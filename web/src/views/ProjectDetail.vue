<!--
职责：作为项目详情路由，编排材料包／题目列表、设置弹窗、步骤派发、分页题目记录及导出。
关键方法与用法：先读取项目预览显示期次，再读取完整状态；`runStep()` 派发步骤，`syncFolder()` 同步来源目录，`removeProject()` 删除项目，`exportProject()` 先按每题冻结的材料模式补齐附件 DOCX，再生成并下载 Excel；路由参数 `id` 指定项目。
-->

<script setup lang="ts">
import {usePageBreadcrumbs} from '../composables/usePageBreadcrumbs';
import ProjectStepRecords from '../components/ProjectStepRecords.vue';
import ProjectQuestionRecords from '../components/ProjectQuestionRecords.vue';
import ProjectMaterialRecords from '../components/ProjectMaterialRecords.vue';
import PhasePreparation from '../components/PhasePreparation.vue';
import ProjectLibraryMaterials from '../components/ProjectLibraryMaterials.vue';
import { api } from '../api/client';
import {previewWorkflowBatch,submitWorkflowBatch,type WorkflowBatchPreview} from '../api/batch-dispatch';
import {batchStepIssue} from '../utils/workflow-status';
import {resolveMaterialProcessingMode,materialProcessingSourceMode} from '@shared/material-library';
import { useResource } from '../composables/useResource';
import { type ProjectDetail,type ProjectStage } from '../types/api';
const route=useRoute();const router=useRouter();
const {data:preview, error:previewError, loading:previewLoading, refresh:refreshPreview}=useResource<{project:Pick<ProjectDetail['project'],'id'|'name'|'description'|'parent_name'|'phase_no'|'project_group_id'>}>(`/projects/${route.params.id}/preview`);
const {data,error,loading,refresh:refreshFirstPage}=useResource<ProjectDetail>(`/projects/${route.params.id}?workflow_page=1&workflow_page_size=100`);
const loadingMore=shallowRef(false);
let nextWorkflowPage=2;
async function refresh(){
 if(loadingMore.value)return;
 loadingMore.value=true;
 try{
  const loadedPages=Math.max(1,nextWorkflowPage-1);
  await refreshFirstPage();
  if(!data.value||error.value)return;
  let workflows=[...data.value.workflows],workflowStatus={...data.value.workflow_status},lastPage=data.value.workflow_page??1,hasMore=Boolean(data.value.workflow_has_more);
  for(let page=2;page<=loadedPages&&hasMore;page++){
   const next=await api<ProjectDetail>(`/projects/${route.params.id}?workflow_page=${page}&workflow_page_size=100`);
   if(data.value?.project.id!==next.project.id)return;
   workflows=[...workflows,...next.workflows];workflowStatus={...workflowStatus,...next.workflow_status};
   lastPage=next.workflow_page??page;hasMore=Boolean(next.workflow_has_more);
  }
  data.value={...data.value,workflows,workflow_status:workflowStatus,workflow_page:lastPage,workflow_has_more:hasMore};
  nextWorkflowPage=lastPage+1;
 }catch(cause){error.value=cause instanceof Error?cause.message:'刷新题目失败';}
 finally{loadingMore.value=false;}
}
async function ensureWorkflowCount(targetCount:number){
 if(!data.value?.workflow_has_more||loadingMore.value||questionWorkflows.value.length>=targetCount)return;
 loadingMore.value=true;
 try{
  const currentProjectId=data.value.project.id;
  let workflows=[...data.value.workflows],workflowStatus={...data.value.workflow_status},lastPage=data.value.workflow_page??1,hasMore=Boolean(data.value.workflow_has_more);
  const seen=new Set(workflows.map(item=>item.id));
  let questionCountLoaded=workflows.filter(item=>item.workflow_kind!=='material_package').length;
  let page=lastPage+1;
  while(hasMore&&questionCountLoaded<targetCount){
   const next=await api<ProjectDetail>(`/projects/${route.params.id}?workflow_page=${page}&workflow_page_size=100`);
   if(data.value?.project.id!==currentProjectId||next.project.id!==currentProjectId)return;
   const prevSize=seen.size;
   for(const item of next.workflows){
    if(!seen.has(item.id)){
     seen.add(item.id);
     workflows.push(item);
     if(item.workflow_kind!=='material_package')questionCountLoaded++;
    }
   }
   workflowStatus={...workflowStatus,...next.workflow_status};
   lastPage=next.workflow_page??page;
   hasMore=Boolean(next.workflow_has_more)&&next.workflows.length>0&&seen.size>prevSize;
   page=lastPage+1;
  }
  data.value={...data.value,workflows,workflow_status:workflowStatus,workflow_page:lastPage,workflow_has_more:hasMore};
  nextWorkflowPage=lastPage+1;
 }catch(cause){error.value=cause instanceof Error?cause.message:'读取更多题目失败';}
 finally{loadingMore.value=false;}
}
async function loadAllWorkflows(){
 if(!data.value?.workflow_has_more||loadingMore.value)return;
 loadingMore.value=true;
 try{
  const currentProjectId=data.value.project.id;
  let workflows=[...data.value.workflows],workflowStatus={...data.value.workflow_status},lastPage=data.value.workflow_page??1,hasMore=Boolean(data.value.workflow_has_more);
  const seen=new Set(workflows.map(item=>item.id));
  let page=lastPage+1;
  while(hasMore){
   const next=await api<ProjectDetail>(`/projects/${route.params.id}?workflow_page=${page}&workflow_page_size=100`);
   if(data.value?.project.id!==currentProjectId||next.project.id!==currentProjectId)return;
   for(const item of next.workflows)if(!seen.has(item.id)){seen.add(item.id);workflows.push(item);}
   workflowStatus={...workflowStatus,...next.workflow_status};
   lastPage=next.workflow_page??page;hasMore=Boolean(next.workflow_has_more);
   page=lastPage+1;
  }
  data.value={...data.value,workflows,workflow_status:workflowStatus,workflow_page:lastPage,workflow_has_more:false};
  nextWorkflowPage=lastPage+1;
 }catch(cause){error.value=cause instanceof Error?cause.message:'读取全部题目失败';}
 finally{loadingMore.value=false;}
}
// 模型摘要由设置保存事件刷新，任务状态刷新不重复读取配置。
usePageBreadcrumbs(()=>{const project=data.value?.project;return [{title:'出题项目',to:'/'},...(project?.project_group_id?[{title:project.parent_name||'主项目',to:`/project-groups/${project.project_group_id}`}]:[]),{title:project?.phase_name||project?.name||'期次工作区'}];});
const editOpen=shallowRef(false);const tagsOpen=shallowRef(false);const deleteOpen=shallowRef(false);const materialsSettingsOpen=shallowRef(false);const codexSettingsOpen=shallowRef(false);
const recordsStep=shallowRef<ProjectStage|null>(null);
const settings=shallowRef<ProjectStage|null>(null);const busy=shallowRef<number|string|null>(null);const message=shallowRef('');
const exportError=shallowRef('');const actionError=shallowRef('');
const feedbackOrdinal=shallowRef<number|null>(null);
// 活动任务只在可见页面中串行刷新；终态、卸载及操作中不叠加读取。
let activityTimer:ReturnType<typeof setTimeout>|undefined;
let activityDisposed=false;
function scheduleActivityRefresh(){
 clearTimeout(activityTimer);
 if(activityDisposed||!data.value?.steps.some(step=>step.running>0||step.queued>0))return;
 activityTimer=setTimeout(async()=>{
  try{if(!document.hidden&&busy.value===null&&!loading.value&&!loadingMore.value)await refresh();}
  finally{scheduleActivityRefresh();}
 },10000);
}
watch(()=>data.value,scheduleActivityRefresh);
onBeforeUnmount(()=>{activityDisposed=true;clearTimeout(activityTimer);});
const loadedMaterialCount=shallowRef<number|null>(null);
const usableMaterialCount=shallowRef<number|null>(null);
const inUseMaterialCount=shallowRef<number|null>(null);
const submittedMaterialCount=shallowRef<number|null>(null);
function loadedMaterials(count:number,usable:number|null,summary?:{inUse:number;submitted:number}){loadedMaterialCount.value=count;usableMaterialCount.value=usable;inUseMaterialCount.value=summary?.inUse??null;submittedMaterialCount.value=summary?.submitted??null;}
function openAuthoringSettings(){const stage=data.value?.steps.find(step=>step.ordinal===4);if(stage)settings.value=stage;}
function viewPhaseMaterials(){document.getElementById('phase-materials')?.scrollIntoView({behavior:'smooth',block:'start'});}
const batchId=shallowRef('');
const pendingStep=shallowRef<{step:ProjectStage;fromPackages:boolean;plan?:WorkflowBatchPreview;packages:ProjectDetail['workflows']}|null>(null);
const batchFailures=shallowRef<{workflow_id:string;title:string;reason:string}[]>([]);
const syncMessage=shallowRef('');const syncError=shallowRef('');
const materialPackages=computed(()=>data.value?.workflows.filter(flow=>flow.workflow_kind==='material_package')??[]);
const questionWorkflows=computed(()=>data.value?.workflows.filter(flow=>flow.workflow_kind!=='material_package')??[]);
const authoredQuestionCount=computed(()=>data.value?.steps.find(step=>step.ordinal===4)?.succeeded??0);
const deliveredQuestionCount=computed(()=>data.value?.steps.find(step=>step.ordinal===8)?.succeeded??0);
const questionCount=computed(()=>data.value?.steps.find(step=>step.ordinal===4)?.total??0);
const deliveryProgressPercent=computed(()=>questionCount.value?Math.round(deliveredQuestionCount.value/questionCount.value*100):0);
const isGroupedMaterialPhase=computed(()=>Boolean(data.value?.project.project_group_id)&&data.value?.project.material_mode==='material_packages');
const isDoubaoProject=computed(()=>['315407cd-43db-49d1-8eb3-c2dff77af859','e23bfcec-5403-42df-ad92-ea071f6ab24a','95e1e1d7-a567-4d48-90a6-3191821d93d6'].includes(data.value?.project.project_group_id??'')||['豆包高经济价值','豆包高经济价值-医疗','豆包高经济价值-返修'].includes(data.value?.project.parent_name??''));
// Any project may load a shared material package; the selected mode applies to
// newly created library-backed questions, while existing legacy workflows keep their frozen source.
const supportsOriginalMaterialMode=true;
const questionProcessingMode=computed(()=>resolveMaterialProcessingMode(data.value?.steps.find(step=>step.ordinal===4)?.config));
const questionMaterialMode=computed(()=>materialProcessingSourceMode(questionProcessingMode.value));
const authorablePackages=computed(()=>questionMaterialMode.value==='redacted'?materialPackages.value.filter(pkg=>pkg.material_redaction_status==='succeeded'&&!questionWorkflows.value.some(question=>question.source_workflow_id===pkg.id)):[]);
const recordsWorkflows=computed(()=>recordsStep.value&&[1,9].includes(recordsStep.value.ordinal)&&data.value?.project.material_mode==='material_packages'?materialPackages.value:questionWorkflows.value);
async function exportProject(){
 try{
  exportError.value='';feedbackOrdinal.value=null;busy.value='export';
  await loadAllWorkflows();
  if(data.value?.workflow_has_more)throw new Error('全部题目尚未读取完成，请重试导出');
  const allQuestions=questionWorkflows.value;
  const deliverable=allQuestions.filter(flow=>flow.publication_status==='succeeded'||data.value?.workflow_status?.[flow.id]?.steps.find(item=>item.ordinal===4)?.status==='succeeded');
  let generated=0,reused=0;
  for(let index=0;index<deliverable.length;index++){
   const flow=deliverable[index]!;message.value=`正在检查并准备当前材料 DOCX（${index+1}/${deliverable.length}）：${flow.title}`;
   const result=await api<{reused:boolean}>(`/workflows/${flow.id}/material-docx`,{method:'POST'});
   if(result.reused)reused++;else generated++;
  }
  message.value=`当前材料附件已准备（新生成 ${generated} 题，复用 ${reused} 题），正在生成 Excel…`;
  const result=await api<{id:string;workflow_count:number}>(`/projects/${route.params.id}/export`,{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
  message.value=`Excel 已生成，包含 ${result.workflow_count} 道已出题记录，正在下载`;window.location.assign(`/api/exports/${result.id}/download`);
 }catch(cause){exportError.value=cause instanceof Error?cause.message:'导出失败';}finally{busy.value=null;}
}
const visibleSteps=computed(()=>data.value?.steps
 .filter(step=>![2,3,5,6,7,10].includes(step.ordinal)&&(!isGroupedMaterialPhase.value||![1,9].includes(step.ordinal)))
 .map(step=>step.ordinal===4?{...step,ready:typeof step.unauthored_ready==='number'?step.unauthored_ready:questionWorkflows.value.filter(flow=>{
  const current=data.value?.workflow_status?.[flow.id]?.steps.find(item=>item.ordinal===4);
  return current?.ready===true&&current.status!=='succeeded';
 }).length}:step)??[]);
async function previewStep(step:ProjectStage,fromPackages=false){
 if(busy.value!==null||loadingMore.value||loading.value)return;
 busy.value='preview';actionError.value='';feedbackOrdinal.value=step.ordinal;batchId.value='';
 try{
  await loadAllWorkflows();
  if(data.value?.workflow_has_more)throw new Error('全部题目尚未读取完成，请重新预览');
  const packages=fromPackages?[...authorablePackages.value]:[];
  const workflowIds=([1,9].includes(step.ordinal)?materialPackages.value:questionWorkflows.value)
   .filter(flow=>{
    const current=data.value?.workflow_status?.[flow.id]?.steps.find(item=>item.ordinal===step.ordinal);
    return current?.ready===true&&(step.ordinal!==4||current.status!=='succeeded');
   }).map(flow=>flow.id);
  const plan=fromPackages?undefined:await previewWorkflowBatch(String(route.params.id),step.ordinal,workflowIds,{titles:Object.fromEntries(questionWorkflows.value.map(flow=>[flow.id,flow.title]))});
  pendingStep.value={step,fromPackages,plan,packages};
 }catch(cause){actionError.value=cause instanceof Error?cause.message:'读取操作范围失败';}
 finally{busy.value=null;}
}
async function runStep(){
 const pending=pendingStep.value;if(!pending||busy.value!==null)return;
 const {step,fromPackages}=pending;
 try{
  busy.value=step.ordinal;feedbackOrdinal.value=step.ordinal;message.value=`正在提交${step.name}任务，请稍候…`;actionError.value='';error.value='';batchFailures.value=[];
  const createdIds:string[]=[];
  if(step.ordinal===4&&fromPackages&&!pending.plan){
   for(const pkg of pending.packages){
    try{
     const versions=await api<{id:string}[]>(`/material-packages/${pkg.id}/versions`);
     if(!versions[0])throw new Error('没有可用的成功脱敏版本');
     const created=await api<{id:string}>(`/material-packages/${pkg.id}/questions`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({title:pkg.title,redaction_attempt_id:versions[0].id})});
     createdIds.push(created.id);
    }catch(cause){batchFailures.value.push({workflow_id:pkg.id,title:pkg.title,reason:cause instanceof Error?cause.message:'建题失败'});}
   }
  }
  const plan=pending.plan??await previewWorkflowBatch(String(route.params.id),step.ordinal,createdIds);
  pendingStep.value={...pending,plan};
  const result=await submitWorkflowBatch(plan,(receipts,total)=>{
   message.value=`${step.name}正在提交，已取得 ${receipts.length}/${total} 道题回执`;
  });
  batchId.value=result.batchId??'';pendingStep.value=null;
  const queued=result.results.filter(item=>item.status==='queued').length;
  const completed=result.results.filter(item=>item.status==='succeeded').length;
  const archivedSkipped=result.results.filter(item=>item.status==='already_archived').length;
  const notReady=result.results.filter(item=>item.status==='not_ready').length;
  const capacityExceeded=result.results.filter(item=>item.status==='capacity_exceeded').length;
  const failed=result.results.filter(item=>item.status==='failed'||item.status==='not_found').length;
  const taskCount=(item:{attempt_ids?:string[]})=>item.attempt_ids?.length??1;
  const newTasks=result.results.filter(item=>item.status==='queued'&&!item.reused).reduce((sum,item)=>sum+taskCount(item),0);
  const reusedTasks=result.results.filter(item=>item.status==='queued'&&item.reused).reduce((sum,item)=>sum+taskCount(item),0);
  batchFailures.value.push(...result.results.filter(item=>batchStepIssue(item)!==null).map(item=>({workflow_id:item.workflow_id,title:data.value?.workflows.find(workflow=>workflow.id===item.workflow_id)?.title??item.workflow_id,reason:batchStepIssue(item)!})));
  message.value=result.batchId?`批次已保存，包含 ${result.results.filter(item=>item.status==='scheduled').length} 道出题任务。后台按可用槽位续派，可关闭页面。跳过 ${result.results.filter(item=>item.status!=='scheduled').length} 道。`:`${fromPackages?'从材料包建题并出题':step.name}批量执行结果：新建 ${createdIds.length} 道题，新派发 ${newTasks} 个任务（${queued} 道题），复用 ${reusedTasks} 个已有任务，已完成 ${completed} 道，已归档跳过 ${archivedSkipped} 道，未就绪 ${notReady} 道，容量不足未派发 ${capacityExceeded} 道，失败 ${failed+batchFailures.value.filter(item=>materialPackages.value.some(pkg=>pkg.id===item.workflow_id)).length} 道。`;
  await refresh();
 }catch(cause){actionError.value=cause instanceof Error?cause.message:'执行失败';await refresh();}finally{busy.value=null;}
}
async function syncFolder(){
 try{busy.value='sync';syncMessage.value='';syncError.value='';const result=await api<{discovered:number;added:number;changed:number}>(`/projects/${route.params.id}/sync-folder`,{method:'POST'});syncMessage.value=data.value?.project.material_mode==='material_packages'?`发现 ${result.discovered} 个材料包，新增 ${result.added}，来源变化 ${result.changed}。已有题目的快照不变。`:`发现 ${result.discovered} 道题目，新增 ${result.added}，材料变化 ${result.changed}。变化的题目从第一步重新接收。`;await refresh();}
 catch(cause){syncError.value=cause instanceof Error?cause.message:'同步失败';error.value=syncError.value;}finally{busy.value=null;}
}
function openMaterialsSettings(){syncMessage.value='';syncError.value='';materialsSettingsOpen.value=true;}
async function removeProject(){
 try{busy.value='delete';await api(`/projects/${route.params.id}`,{method:'DELETE'});await router.push('/');}
 catch(cause){error.value=cause instanceof Error?cause.message:'删除失败';}finally{busy.value=null;}
}
async function savedProject(){editOpen.value=false;await refresh();}
async function savedTags(){tagsOpen.value=false;await refresh();}
</script>
<template><Column :gap="12">
 <v-alert v-if="previewError&&!preview&&!data" type="error" density="compact" role="alert">{{ previewError }}</v-alert>
 <v-btn v-if="previewError&&!preview&&!data" color="primary" :loading="previewLoading" @click="refreshPreview">重新读取</v-btn>
 <v-alert v-if="error" type="error" density="compact" role="alert">{{ error }}</v-alert>
 <v-btn v-if="error&&!data" color="primary" :loading="loading" :disabled="loading" @click="refresh">重新读取</v-btn>
 <p v-if="previewLoading&&!preview&&!data" class="text-sm text-muted">读取中…</p>
 <Column v-if="preview&&!data" :gap="4"><h1 class="page-title break-words">{{ preview.project.name }}</h1><p class="text-xs text-muted">第 {{ preview.project.phase_no??'—' }} 期 · 读取步骤中…</p></Column>
 <template v-if="data">
  <Row x="between" wrap y="center" :gap="12">
   <Column :gap="2" class="min-w-0"><Row wrap y="center" :gap="8"><h1 class="page-title break-words">{{ data.project.name }}</h1><span class="text-xs text-muted">第 {{ data.project.phase_no??'—' }} 期</span></Row><p v-if="data.project.description" class="text-xs text-muted">{{ data.project.description }}</p></Column>
   <Row wrap :gap="8"><v-btn @click="codexSettingsOpen=true">默认模型</v-btn><v-btn @click="openMaterialsSettings">规则与 Skill</v-btn><v-btn :disabled="busy!==null" @click="editOpen=true">配置</v-btn><v-btn :loading="loading" @click="refresh()">刷新</v-btn><v-btn color="error" variant="text" :disabled="busy!==null" @click="deleteOpen=true">删除</v-btn></Row>
  </Row>
  <section class="surface-card px-16 py-12" aria-label="本期概览"><Column :gap="10">
   <Row wrap y="start" :gap="24">
    <Column :gap="2" class="shrink-0"><span class="text-xs text-muted">本期材料包</span><strong class="text-lg tabular-nums text-ink-heading">{{ loadedMaterialCount ?? data.project.material_package_count ?? '—' }} 包</strong><span class="text-xs text-muted tabular-nums whitespace-nowrap">{{ usableMaterialCount === null ? '读取中' : `可用 ${usableMaterialCount}` }}{{ inUseMaterialCount !== null ? ` · 使用中 ${inUseMaterialCount} · 已提交 ${submittedMaterialCount ?? 0}` : '' }}</span></Column>
    <Column :gap="2" class="shrink-0 min-w-120px"><span class="text-xs text-muted">已出题</span><strong class="text-lg tabular-nums text-ink-heading">{{ authoredQuestionCount }} / {{ questionCount }}</strong></Column>
    <Column :gap="6" class="flex-1 min-w-220px"><Row x="between" y="center" :gap="8"><span class="text-xs text-muted">交付归档</span><span class="text-xs font-semibold tabular-nums text-success">{{ deliveredQuestionCount }} / {{ questionCount }}（{{ deliveryProgressPercent }}%）</span></Row><v-progress-linear color="success" :model-value="deliveryProgressPercent" rounded aria-label="本期题目交付归档百分比" /></Column>
   </Row>
   <Row x="between" wrap y="center" :gap="12" class="border-t border-line-subtle pt-8">
    <Row wrap y="center" :gap="6"><span class="text-xs text-muted">标签：</span><v-chip v-for="tag in data.project.question_tags??[]" :key="tag" size="x-small" color="primary" variant="tonal">{{ tag }}</v-chip><span v-if="!data.project.question_tags?.length" class="text-xs text-muted">未设置</span><v-btn variant="text" :disabled="busy!==null" @click="tagsOpen=true">{{ data.project.question_tags?.length?'管理':'新建' }}</v-btn></Row>
    <PhasePreparation :project-id="data.project.id" :authoring="data.steps.find(step=>step.ordinal===4)" :mode="questionProcessingMode" :material-count="loadedMaterialCount" :usable-count="usableMaterialCount" @rules="openMaterialsSettings" @authoring="openAuthoringSettings" @materials="viewPhaseMaterials"/>
   </Row>
  </Column></section>
  <v-alert v-if="actionError&&feedbackOrdinal===null" type="error" density="compact" role="alert">{{ actionError }}</v-alert>
  <v-alert v-if="message&&feedbackOrdinal===null" type="info" density="compact" role="status"><Column :gap="4"><span>{{ message }}</span><details v-if="batchFailures.length"><summary class="cursor-pointer">未完成原因</summary><ul class="my-0 pl-20"><li v-for="item in batchFailures" :key="item.workflow_id">{{ item.title }}（{{ item.workflow_id }}）：{{ item.reason }}</li></ul></details></Column></v-alert>
  <section class="surface-card"><Column :gap="0"><div v-for="step in visibleSteps" :key="step.ordinal" class="px-16 py-10 border-b border-line-subtle last:border-b-0"><Row x="between" wrap y="center" :gap="12"><Row y="center" :gap="10"><v-avatar color="primary" variant="tonal" size="28"><span class="text-xs font-semibold">{{ step.position }}</span></v-avatar><Column :gap="2"><button type="button" class="bg-transparent border-none p-0 text-left text-sm font-semibold text-ink-heading hover:text-primary cursor-pointer" @click="recordsStep=step">{{ step.name }}</button><Row wrap :gap="12" class="text-xs text-muted tabular-nums"><span class="text-primary">就绪 {{ step.ready }}</span><span v-if="step.ordinal===4&&data.project.material_mode==='material_packages'&&data.project.material_backend!=='library_v1'&&!isGroupedMaterialPhase">可建题 {{ authorablePackages.length }}</span><span>排队 {{ step.queued }}</span><span>运行 {{ step.running }}</span><span class="text-success">成功 {{ step.succeeded }}</span><span :class="step.failed?'text-danger':''">失败 {{ step.failed }}</span></Row></Column></Row><Row wrap :gap="6"><v-btn variant="text" @click="recordsStep=step">{{ data.project.material_mode==='material_packages'&&data.project.material_backend!=='library_v1'&&[1,9].includes(step.ordinal)?'材料包':'明细' }}</v-btn><v-btn v-if="([9,4].includes(step.ordinal)||(step.ordinal===8&&isDoubaoProject))&&!(isGroupedMaterialPhase&&step.ordinal===9)" variant="text" @click="settings=step">{{ step.ordinal===8?'飞书设置':'设置' }}</v-btn><v-btn color="primary" variant="flat" :loading="busy===step.ordinal" :disabled="busy!==null||loadingMore||loading||!step.implemented||step.ready===0" @click="previewStep(step)">{{ step.implemented?`执行就绪 ${step.ready}`:'未接入' }}</v-btn><v-btn v-if="step.ordinal===4&&data.project.material_mode==='material_packages'&&data.project.material_backend!=='library_v1'&&!isGroupedMaterialPhase" color="primary" variant="outlined" :loading="busy===4" :disabled="busy!==null||loadingMore||loading||authorablePackages.length===0" @click="previewStep(step,true)">建题并出题 {{ authorablePackages.length }}</v-btn></Row></Row><Column v-if="feedbackOrdinal===step.ordinal" :gap="6" class="mt-8"><RouterLink v-if="batchId" :to="{path:'/monitor',query:{batch:batchId}}" class="link-text text-xs">批次进度 · {{ batchId }}</RouterLink><v-alert v-if="actionError" type="error" density="compact" role="alert">{{ actionError }}</v-alert><v-alert v-else-if="message" type="info" density="compact" role="status" aria-live="polite">{{ message }}</v-alert><details v-if="batchFailures.length"><summary class="cursor-pointer text-xs">未完成原因（{{ batchFailures.length }}）</summary><ul class="my-0 pl-20 text-xs"><li v-for="item in batchFailures" :key="item.workflow_id">{{ item.title }}：{{ item.reason }}</li></ul></details></Column></div></Column></section>
  <ProjectQuestionRecords :project-id="data.project.id" :workflows="questionWorkflows" :total-questions="data.steps.find(step=>step.ordinal===4)?.total" :packages="materialPackages" :workflow-status="data.workflow_status" :material-packages-enabled="data.project.material_mode==='material_packages'" :has-more="Boolean(data.workflow_has_more)" :loading-more="loadingMore" @ensure-loaded="ensureWorkflowCount" @load-all="loadAllWorkflows" @refresh="refresh">
   <template #toolbar-actions><v-btn variant="outlined" :loading="busy==='export'" :disabled="busy!==null||loadingMore||!authoredQuestionCount" @click="exportProject">导出已出题 Excel</v-btn></template>
   <template #toolbar-feedback><v-alert v-if="exportError" type="error" density="compact" role="alert">{{ exportError }}</v-alert></template>
  </ProjectQuestionRecords>
  <ProjectLibraryMaterials id="phase-materials" @loaded="loadedMaterials" :project-id="data.project.id" :question-tags="data.project.question_tags??[]" :material-source-mode="questionMaterialMode" :material-processing-mode="questionProcessingMode" @refresh="refresh" />
  <details v-if="data.project.material_mode==='material_packages'&&data.project.material_backend!=='library_v1'"><summary class="text-xs text-muted cursor-pointer">旧材料包与执行历史（{{ materialPackages.length }}）</summary><ProjectMaterialRecords class="mt-8" :project-id="data.project.id" :packages="materialPackages" :questions="questionWorkflows" @refresh="refresh" /></details>
  <v-dialog v-model="codexSettingsOpen" max-width="560"><v-card class="surface-card"><v-card-title class="p-16 pb-8"><Row x="between" y="center"><h2 class="section-title">本期默认模型</h2><v-btn icon="$close" variant="text" aria-label="关闭本期默认模型" @click="codexSettingsOpen=false" /></Row></v-card-title><v-card-text class="p-16 pt-0"><ProjectCodexSettings v-if="codexSettingsOpen" :key="data.project.id" :project-id="data.project.id" plain /></v-card-text></v-card></v-dialog>
  <v-dialog :model-value="pendingStep!==null" max-width="640" persistent>
   <Column v-if="pendingStep" class="surface-card p-20" :gap="12">
    <h2 class="section-title">确认批量{{ pendingStep.step.name }}</h2>
    <p class="text-sm">{{ pendingStep.fromPackages?`冻结 ${pendingStep.packages.length} 个材料包建题并出题`:`冻结 ${pendingStep.plan?.dispatchIds.length??0} 道就绪题目` }}<span v-if="pendingStep.plan?.results.length" class="text-muted">（跳过 {{ pendingStep.plan.results.length }} 道）</span></p>
    <Column class="max-h-240px overflow-y-auto" :gap="4"><span v-for="id in pendingStep.plan?.dispatchIds??pendingStep.packages.map(item=>item.id)" :key="id" class="text-sm">{{ data.workflows.find(item=>item.id===id)?.title??id }}</span></Column>
    <v-alert v-if="actionError" type="error" density="compact">{{ actionError }}</v-alert>
    <Row x="end" :gap="8"><v-btn :disabled="busy!==null" @click="pendingStep=null">取消</v-btn><v-btn color="primary" variant="flat" :loading="busy===pendingStep.step.ordinal" :disabled="busy!==null||!(pendingStep.plan?.dispatchIds.length||pendingStep.packages.length)" @click="runStep">提交</v-btn></Row>
   </Column>
  </v-dialog>
  <v-dialog :model-value="recordsStep!==null" max-width="1280" @update:model-value="recordsStep=null"><ProjectStepRecords v-if="recordsStep" :key="`${data.project.id}-${recordsStep.ordinal}`" :step="recordsStep" :workflows="recordsWorkflows" @close="recordsStep=null" /></v-dialog>
  <v-dialog v-model="editOpen" max-width="560"><ProjectForm v-if="editOpen" :project="data.project" @created="savedProject" @close="editOpen=false" /></v-dialog>
  <v-dialog v-model="tagsOpen" max-width="560"><ProjectForm v-if="tagsOpen" :project="data.project" tags-only @created="savedTags" @close="tagsOpen=false" /></v-dialog>
  <v-dialog v-model="materialsSettingsOpen" max-width="1080" scrollable>
   <v-card class="surface-card max-h-[90vh] overflow-hidden">
    <v-card-title class="p-16 pb-8"><Row x="between" y="center" :gap="12"><h2 class="section-title">规则资料与 Skill</h2><v-btn icon="$close" variant="text" aria-label="关闭规则资料与 Skill" @click="materialsSettingsOpen=false" /></Row></v-card-title>
    <v-card-text class="min-h-0 overflow-y-auto p-16 pt-0">
     <Column :gap="12">
      <details v-if="data.project.project_group_id&&data.project.material_backend!=='library_v1'" class="border-b border-line-subtle pb-8"><summary class="text-xs text-muted cursor-pointer">历史来源目录</summary><code class="text-xs text-muted break-all block mt-6">{{ data.project.material_root || '未记录' }}</code></details>
      <Column v-else-if="!data.project.project_group_id&&data.project.material_backend!=='library_v1'" class="border-b border-line-subtle pb-12" :gap="8">
       <Row x="between" wrap y="center" :gap="8"><span class="text-sm font-medium">来源目录</span><v-btn :loading="busy==='sync'" :disabled="busy!==null||!data.project.material_root" @click="syncFolder">同步目录</v-btn></Row>
       <code class="text-xs text-muted break-all">{{ data.project.material_root || '未设置' }}</code>
       <v-alert v-if="syncMessage" type="info" density="compact" role="status">{{ syncMessage }}</v-alert>
       <v-alert v-if="syncError" type="error" density="compact" role="alert">{{ syncError }}</v-alert>
      </Column>
      <code v-else class="text-xs text-muted break-all border-b border-line-subtle pb-10">工作区：{{ data.project.workspace_path||'未设置' }}</code>
      <ProjectRules v-if="materialsSettingsOpen" :key="data.project.id" :project-id="data.project.id" />
     </Column>
    </v-card-text>
   </v-card>
  </v-dialog>
  <v-dialog :model-value="settings!==null" max-width="760" @update:model-value="settings=null"><StepSettings v-if="settings" :key="settings.ordinal" :project-id="data.project.id" :step="settings" :parent-name="data.project.parent_name" :project-name="data.project.name" :material-source-mode="questionMaterialMode" :allow-original-material-mode="supportsOriginalMaterialMode" @saved="refresh" @close="settings=null" /></v-dialog>
  <v-dialog v-model="deleteOpen" max-width="480"><Column class="surface-card p-20" :gap="16"><h2 class="section-title">删除本期</h2><p class="text-sm text-muted">删除本期数据库中的题目、附件、执行历史和导出记录（不可恢复）。主项目材料占用、模型配置与本地文件保留。</p><Row x="end" :gap="8"><v-btn :disabled="busy==='delete'" @click="deleteOpen=false">取消</v-btn><v-btn color="error" variant="flat" :loading="busy==='delete'" @click="removeProject">删除</v-btn></Row></Column></v-dialog>
 </template>
</Column></template>
