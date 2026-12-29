<!--
职责：按关键词、出题模型、标签和出题／交付状态筛选项目全部题目，按全期真实总页数自动按需分页加载并支持单题操作。
关键方法与用法：接收 `workflows`、`packages`、`projectId`；展开模型筛选时按需全期加载并展示各模型计数，支持 `20/50/100` 每页条数切换、快捷跳页、筛选结果批量派发与单题详情预览。
-->

<script setup lang="ts">
import { api } from '../api/client';
import {previewWorkflowBatch,submitWorkflowBatch,type WorkflowBatchPreview} from '../api/batch-dispatch';
import { dateLabel } from '../utils/format';
import { QUESTION_SEARCH_FIELD_OPTIONS, type QuestionSearchField } from '@shared/question-search';
import { statusLabels, type ProjectSkillOption, type ProjectWorkflowStatus, type Workflow, type WorkflowDetail } from '../types/api';
import {workflowStepDisplay,batchStepIssue,type WorkflowStatusView} from '../utils/workflow-status';
import WorkflowAttemptHistory from './WorkflowAttemptHistory.vue';
import AcceptedQuestionDetail from './AcceptedQuestionDetail.vue';

const props=defineProps<{workflows:Workflow[];totalQuestions?:number;packages:Workflow[];projectId:string;workflowStatus?:Record<string,ProjectWorkflowStatus>;materialPackagesEnabled?:boolean;hasMore?:boolean;loadingMore?:boolean}>();
const emit=defineEmits<{refresh:[];'load-all':[];'ensure-loaded':[count:number]}>();
const materialsOpen=shallowRef(false),materialsBusy=shallowRef(false),materialsError=shallowRef('');
const materialsDetail=shallowRef<WorkflowDetail>();
let materialsRequest=0;
let materialsController:AbortController|undefined;
async function openMaterials(flow:Workflow){
 materialsController?.abort();const controller=new AbortController();materialsController=controller;
 const token=++materialsRequest;materialsOpen.value=true;materialsBusy.value=true;materialsError.value='';materialsDetail.value=undefined;
 try{
  const result=await api<WorkflowDetail>(`/workflows/${flow.id}?view=status`,{signal:controller.signal});
  if(token===materialsRequest&&materialsOpen.value)materialsDetail.value=result;
 }catch(cause){if(token===materialsRequest&&materialsOpen.value)materialsError.value=cause instanceof Error?cause.message:'读取题目附件失败';}
 finally{if(token===materialsRequest)materialsBusy.value=false;}
}
watch(materialsOpen,open=>{if(!open){materialsRequest++;materialsController?.abort();materialsDetail.value=undefined;materialsBusy.value=false;}});
onUnmounted(()=>{materialsRequest++;materialsController?.abort();});
const search=shallowRef<string|null>('');
const searchField=shallowRef<QuestionSearchField>('all');
const searchResults=shallowRef<Workflow[]|null>(null);
const searchHasMore=shallowRef(false);
const searchLoading=shallowRef(false);
const searchError=shallowRef('');
const UNSET_MODEL_VALUE='__unset__';
const selectedTag=shallowRef<string|null>(null);
const selectedModel=shallowRef<string|null>(null);
const authorStatus=shallowRef<string|null>(null),deliveryStatus=shallowRef<string|null>(null);
const statusOptions=['成功','等待','就绪','失败','排队','执行中'];
const statusLoading=shallowRef(false);
const statusFilters=computed(()=>[{ordinal:4,value:authorStatus.value},{ordinal:8,value:deliveryStatus.value}]);
const page=shallowRef(1);
const pageSize=shallowRef(20);
const pageSizeOptions=[{title:'20 条/页',value:20},{title:'50 条/页',value:50},{title:'100 条/页',value:100}];
const jumpPageInput=shallowRef('');
interface ProjectQuestionStatus extends WorkflowStatusView {attempt_summary?:{has_authored:boolean}}
const details=shallowRef<Record<string,ProjectQuestionStatus>>({});
const detailErrors=shallowRef<Record<string,string>>({});
const detailLoadingByWorkflow=shallowRef<Record<string,boolean>>({});
const runningAction=shallowRef<string|null>(null);
const batchOrdinal=shallowRef<number|null>(null),batchMessage=shallowRef(''),batchIssues=shallowRef<{id:string;title:string;reason:string}[]>([]);
const selectedIds=shallowRef<Set<string>>(new Set());
const batchScope=shallowRef<'selected'|'filtered'>('filtered');
const batchPreparing=shallowRef(false),batchId=shallowRef('');
const pendingBatch=shallowRef<{plan:WorkflowBatchPreview;name:string;flows:Workflow[]}|null>(null);
const projectSkills=shallowRef<ProjectSkillOption[]>([]);
const selectedSkillPath=shallowRef<string>('');
let skillsLoadToken=0;
const skillSelectItems=computed(()=>[{label:'沿用题目上次 / 项目默认',relative_path:''},...projectSkills.value]);
const selectedSkillShortLabel=computed(()=>{
 if(projectSkills.value.length<=1||!selectedSkillPath.value)return '';
 const hit=projectSkills.value.find(item=>item.relative_path===selectedSkillPath.value);
 if(!hit)return '';
 return hit.is_default?'默认':hit.relative_path.split('/').at(-1)??hit.name;
});
async function loadProjectSkills(){
 const token=++skillsLoadToken;
 try{
  const result=await api<{default_skill_path:string;items:ProjectSkillOption[]}>(`/projects/${props.projectId}/skills`);
  if(token!==skillsLoadToken)return;
  projectSkills.value=result.items??[];
  if(selectedSkillPath.value&&!projectSkills.value.some(item=>item.relative_path===selectedSkillPath.value)){
   selectedSkillPath.value='';
  }
 }catch{if(token===skillsLoadToken){projectSkills.value=[];selectedSkillPath.value='';}}
}
const actionMessages=shallowRef<Record<string,string>>({});
const history=shallowRef<{workflowId:string;title:string;ordinal:number;stepName:string}|null>(null);
const selectedQuestion=shallowRef<Workflow|null>(null);
const packageNames=computed(()=>Object.fromEntries(props.packages.map(item=>[item.id,item.title])));
const effortLabels:Record<string,string>={low:'低',medium:'中',high:'高',xhigh:'超高'};
function isAuthoredSucceeded(flow:Workflow){
 return details.value[flow.id]?.steps.find(step=>step.ordinal===4)?.status==='succeeded';
}
function authoringModelLabel(flow:Workflow){
 const config=flow.authoring_model;
 if(!config?.model)return '—';
 const effort=config.reasoning_effort;
 return effort ? config.model+' · '+(effortLabels[effort]??effort) : config.model;
}
function authoringModelKey(flow:Workflow){return isAuthoredSucceeded(flow)&&flow.authoring_model?.model?authoringModelLabel(flow):UNSET_MODEL_VALUE;}
function sourceName(flow:Workflow){return flow.library_package_name||(flow.source_workflow_id?packageNames.value[flow.source_workflow_id]:null)||'旧题目目录';}
const tagOptions=computed(()=>[...new Set([...props.workflows,...(searchResults.value??[])].flatMap(displayTags))].sort((a,b)=>a.localeCompare(b,'zh-CN')));
const searchKeyword=computed(()=>(search.value??'').trim());
const activeSourceWorkflows=computed(()=>searchKeyword.value?(searchResults.value??[]):props.workflows);
const modelOptions=computed(()=>{
 const counts=new Map<string,number>();
 for(const flow of activeSourceWorkflows.value){
  const key=authoringModelKey(flow);
  counts.set(key,(counts.get(key)??0)+1);
 }
 if(selectedModel.value&&!counts.has(selectedModel.value))counts.set(selectedModel.value,0);
 return [...counts.entries()]
  .sort(([a,ca],[b,cb])=>{
   if(a===UNSET_MODEL_VALUE)return 1;
   if(b===UNSET_MODEL_VALUE)return -1;
   return cb-ca||a.localeCompare(b,'zh-CN');
  })
  .map(([value,count])=>({title:`${value===UNSET_MODEL_VALUE?'未成功出题':value} (${count})`,value}));
});
function onModelMenuOpen(open:boolean){
 if(open&&!searchKeyword.value&&props.hasMore&&!props.loadingMore)emit('load-all');
}
const filteredWorkflows=computed(()=>activeSourceWorkflows.value
 .filter(flow=>!selectedTag.value||displayTags(flow).includes(selectedTag.value))
 .filter(flow=>!selectedModel.value||authoringModelKey(flow)===selectedModel.value)
 .filter(flow=>statusFilters.value.every(filter=>!filter.value||matchesStatus(flow,filter.ordinal,filter.value))));
const hasActiveFilter=computed(()=>Boolean(searchKeyword.value||selectedTag.value||selectedModel.value||authorStatus.value||deliveryStatus.value));
const totalQuestions=computed(()=>props.hasMore ? props.totalQuestions : props.workflows.length);
const effectiveTotalCount=computed(()=>(!hasActiveFilter.value&&props.hasMore&&totalQuestions.value!=null)?Math.max(totalQuestions.value,filteredWorkflows.value.length):filteredWorkflows.value.length);
const pageCount=computed(()=>Math.max(1,Math.ceil(effectiveTotalCount.value/pageSize.value)));
const visibleWorkflows=computed(()=>filteredWorkflows.value.slice((page.value-1)*pageSize.value,page.value*pageSize.value));
function ensureCurrentPageLoaded(){
 if(!searchKeyword.value&&!hasActiveFilter.value&&props.hasMore&&!props.loadingMore&&page.value*pageSize.value>filteredWorkflows.value.length){
  emit('ensure-loaded',page.value*pageSize.value);
 }
}
function applyJumpPage(){
 const parsed=Number.parseInt(String(jumpPageInput.value).trim(),10);
 if(!Number.isFinite(parsed))return;
 page.value=Math.min(pageCount.value,Math.max(1,parsed));
 jumpPageInput.value='';
}
const selectedWorkflows=computed(()=>{
 const byId=new Map<string,Workflow>();
 for(const flow of props.workflows)byId.set(flow.id,flow);
 for(const flow of searchResults.value??[])byId.set(flow.id,flow);
 return [...byId.values()].filter(flow=>selectedIds.value.has(flow.id));
});
const batchWorkflows=computed(()=>batchScope.value==='selected'?selectedWorkflows.value:filteredWorkflows.value);
const allPageSelected=computed(()=>visibleWorkflows.value.length>0&&visibleWorkflows.value.every(flow=>selectedIds.value.has(flow.id)));
const somePageSelected=computed(()=>visibleWorkflows.value.some(flow=>selectedIds.value.has(flow.id))&&!allPageSelected.value);
const batchDisabled=computed(()=>statusLoading.value||searchLoading.value||props.loadingMore||batchPreparing.value||!batchWorkflows.value.length||runningAction.value!==null||batchOrdinal.value!==null||(batchScope.value==='filtered'&&(searchKeyword.value?searchHasMore.value:props.hasMore)));
function selectWorkflow(id:string,selected:unknown){
 const ids=new Set(selectedIds.value);if(selected)ids.add(id);else ids.delete(id);
 selectedIds.value=ids;batchScope.value='selected';
}
function selectPage(selected:unknown){
 const ids=new Set(selectedIds.value);for(const flow of visibleWorkflows.value){if(selected)ids.add(flow.id);else ids.delete(flow.id);}
 selectedIds.value=ids;batchScope.value='selected';
}
const stageColumns=computed(()=>[...(!props.materialPackagesEnabled?[{ordinal:1,name:'入库'},{ordinal:9,name:'脱敏'}]:[]),{ordinal:4,name:'出题'},{ordinal:8,name:'交付归档'}]);
function stepState(flow:Workflow,ordinal:number){return workflowStepDisplay(details.value[flow.id],ordinal);}
function matchesStatus(flow:Workflow,ordinal:number,value:string){
 const label=stepState(flow,ordinal).label;
 return ['排队','执行中'].includes(value)?label.includes(value):label===value;
}
function stepHint(flow:Workflow,ordinal:number){const state=stepState(flow,ordinal);return [state.reason,state.finishedAt?'完成时间：'+dateLabel(state.finishedAt):''].filter(Boolean).join(' · ');}
function openHistory(flow:Workflow,ordinal:number,name:string){history.value={workflowId:flow.id,title:flow.title,ordinal,stepName:name};}
function displayTags(flow:Workflow){return flow.question_tags?.length?flow.question_tags:flow.target_level?[flow.target_level]:[];}
function currentState(flow:Workflow){
 return flow.current_status?statusLabels[flow.current_status]:'已完成';
}
function nextAction(flow:Workflow){
 const state=currentState(flow);
 if(state==='失败')return '查看失败原因，再按提示重试或修正';
 if(state==='执行中')return '任务正在执行，查看当前进度';
 if(state==='等待')return '查看前置步骤和派发条件';
 if(state==='已完成')return '流程已完成';
 return '查看步骤结果和可用操作';
}
let detailsRefresh:Promise<void>|null=null;
let refreshRequestedAgain=false;
let detailsDisposed=false;
let detailsController:AbortController|undefined;
function refreshDetails(){
 if(detailsDisposed)return Promise.resolve();
 if(detailsRefresh){refreshRequestedAgain=true;return detailsRefresh;}
 if(!props.workflows.length){details.value={};detailErrors.value={};return Promise.resolve();}
 detailsRefresh=(async()=>{
  try{
   do{
    refreshRequestedAgain=false;
    const flows=[...props.workflows],projectId=props.projectId;
    const controller=new AbortController();detailsController=controller;
    if(!flows.length){details.value={};detailErrors.value={};continue;}
    statusLoading.value=true;
    detailLoadingByWorkflow.value=Object.fromEntries(flows.map(flow=>[flow.id,true]));
    try{
     const loaded:Record<string,ProjectQuestionStatus>={},errors:Record<string,string>={};
     for(let offset=0;offset<flows.length;offset+=100){
      Object.assign(loaded,await api<Record<string,ProjectQuestionStatus>>(`/projects/${projectId}/workflow-status?ids=${flows.slice(offset,offset+100).map(flow=>flow.id).join(',')}`,{signal:controller.signal}));
     }
     if(!detailsDisposed&&!controller.signal.aborted&&projectId===props.projectId){details.value=loaded;detailErrors.value=errors;}
    }catch(cause){if(!detailsDisposed&&!controller.signal.aborted){details.value={};detailErrors.value=Object.fromEntries(flows.map(flow=>[flow.id,cause instanceof Error?cause.message:'读取步骤状态失败']));}}
    finally{detailLoadingByWorkflow.value={};}
   }while(refreshRequestedAgain&&!detailsDisposed);
  }catch(cause){actionMessages.value={...actionMessages.value,refresh:cause instanceof Error?cause.message:'读取题目步骤状态失败'};}
  finally{detailsRefresh=null;statusLoading.value=false;}
 })();
 return detailsRefresh;
}
function syncDetailsFromProject(){
 if(props.workflowStatus){refreshRequestedAgain=false;detailsController?.abort();details.value=props.workflowStatus;detailErrors.value={};statusLoading.value=false;detailLoadingByWorkflow.value={};return;}
 void refreshDetails();
}
interface RowAction {ordinal:number;path:string;label:string;disabled:boolean}
function actionsFor(flow:Workflow):RowAction[]{
 const detail=details.value[flow.id];
 if(!detail||detail.steps.some(step=>step.ordinal===8&&step.status==='succeeded'))return [];
 const status=(ordinal:number)=>detail.steps.find(step=>step.ordinal===ordinal)?.status;
 const ready=(ordinal:number)=>detail.steps.find(step=>step.ordinal===ordinal)?.ready===true;
 const active=(ordinals:number[])=>ordinals.some(ordinal=>detail.steps.find(step=>step.ordinal===ordinal)?.active===true);
 const hasAuthored=detail.attempt_summary?.has_authored??detail.attempts?.some(attempt=>attempt.ordinal===4&&attempt.status==='succeeded')??false;
 const actions:RowAction[]=[];
 const libraryQuestion=Boolean(flow.library_package_id||flow.library_bundle_id);
 if(!flow.source_workflow_id&&!libraryQuestion){
  if(status(1)!=='succeeded')actions.push({ordinal:1,path:'/intake',label:'入库',disabled:!ready(1)||active([1,2])});
  actions.push({ordinal:9,path:'/redact',label:'脱敏',disabled:!ready(9)||active([9])});
 }
 const authorSuffix=selectedSkillShortLabel.value?`（${selectedSkillShortLabel.value}）`:'';
 actions.push({ordinal:4,path:'/author',label:(hasAuthored?'重新生成题目':'生成题目')+authorSuffix,disabled:!(ready(4)||(status(4)==='succeeded'&&(Boolean(flow.source_workflow_id)||libraryQuestion||status(9)==='succeeded')))||active([4])});
 actions.push({ordinal:8,path:'/publish',label:status(8)==='succeeded'?'重新执行项目交付':'交付归档',disabled:!(ready(8)||(status(8)==='succeeded'&&status(4)==='succeeded'))||active([8])});
 return actions;
}
async function runAction(flow:Workflow,action:RowAction){
 const key=`${flow.id}:${action.ordinal}`;
 if(action.disabled||runningAction.value)return;
 try{
  runningAction.value=key;
  actionMessages.value={...actionMessages.value,[flow.id]:''};
  const init=action.ordinal===4&&selectedSkillPath.value?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({skill_path:selectedSkillPath.value})}:{method:'POST'};
  await api(`/workflows/${flow.id}${action.path}`,init);
  actionMessages.value={...actionMessages.value,[flow.id]:`${action.label}已提交`};
  emit('refresh');
 }catch(cause){actionMessages.value={...actionMessages.value,[flow.id]:cause instanceof Error?cause.message:`${action.label}提交失败`};}
 finally{runningAction.value=null;}
}
async function previewBatch(ordinal:number){
 if(batchDisabled.value)return;
 const flows=[...batchWorkflows.value],name=stageColumns.value.find(stage=>stage.ordinal===ordinal)?.name??'步骤';
 batchPreparing.value=true;batchMessage.value='';batchIssues.value=[];batchId.value='';
 try{
  const plan=await previewWorkflowBatch(props.projectId,ordinal,flows.map(flow=>flow.id),ordinal===4?{...(selectedSkillPath.value?{skill_path:selectedSkillPath.value}:{}),titles:Object.fromEntries(flows.map(flow=>[flow.id,flow.title]))}:undefined);
  pendingBatch.value={plan,name,flows};
 }catch(cause){batchMessage.value=cause instanceof Error?cause.message:'读取批量操作范围失败';}
 finally{batchPreparing.value=false;}
}
async function runBatch(){
 const pending=pendingBatch.value;if(!pending||batchOrdinal.value!==null)return;
 const {plan,name,flows}=pending;
 try{
  batchOrdinal.value=plan.ordinal;batchMessage.value='';batchIssues.value=[];
  const result=await submitWorkflowBatch(plan,(receipts,total)=>{
   batchMessage.value=`${name}正在提交，已取得 ${receipts.length}/${total} 道题回执`;
  });
  const counts:Record<string,number>={};for(const item of result.results)counts[item.status]=(counts[item.status]??0)+1;
  batchIssues.value=result.results.filter(item=>batchStepIssue(item)!==null).map(item=>({id:item.workflow_id,title:flows.find(flow=>flow.id===item.workflow_id)?.title??item.workflow_id,reason:batchStepIssue(item)!}));
  batchId.value=result.batchId??'';
  batchMessage.value=result.batchId?`出题批次已保存，后台持续派发 ${counts.scheduled??0} 道题，跳过 ${result.results.length-(counts.scheduled??0)} 道。可关闭页面并在任务监控查看进度。`:`${name}提交结果，范围 ${flows.length} 道，排队 ${counts.queued??0}，已完成 ${counts.succeeded??0}，已归档跳过 ${counts.already_archived??0}，未就绪 ${counts.not_ready??0}，容量不足 ${counts.capacity_exceeded??0}，失败 ${(counts.failed??0)+(counts.not_found??0)}。`;
  pendingBatch.value=null;
  emit('refresh');
 }catch(cause){batchMessage.value=cause instanceof Error?cause.message:`批量${name}失败`;await refreshDetails();}
 finally{batchOrdinal.value=null;}
}
let searchGeneration=0;
let searchTimer:ReturnType<typeof setTimeout>|undefined;
let searchController:AbortController|undefined;
async function runServerSearch(keyword:string,field:QuestionSearchField){
 searchController?.abort();
 const token=++searchGeneration;
 if(!keyword){
  searchResults.value=null;searchHasMore.value=false;searchError.value='';searchLoading.value=false;
  return;
 }
 const controller=new AbortController();searchController=controller;
 const projectId=props.projectId;
 searchLoading.value=true;searchError.value='';
 try{
  const params=new URLSearchParams({page:'1',limit:'1000',q:keyword,...(field!=='all'?{field}:{})});
  const result=await api<{workflows:Workflow[];has_more:boolean}>(`/projects/${projectId}/questions?${params}`,{signal:controller.signal});
  if(token!==searchGeneration||controller.signal.aborted||projectId!==props.projectId)return;
  const missingIds=result.workflows.map(flow=>flow.id).filter(id=>!details.value[id]);
  if(missingIds.length){
   const loaded:Record<string,ProjectQuestionStatus>={};
   for(let offset=0;offset<missingIds.length;offset+=100){
    Object.assign(loaded,await api<Record<string,ProjectQuestionStatus>>(`/projects/${projectId}/workflow-status?ids=${missingIds.slice(offset,offset+100).join(',')}`,{signal:controller.signal}));
   }
   if(token!==searchGeneration||controller.signal.aborted||projectId!==props.projectId)return;
   details.value={...details.value,...loaded};
  }
  searchResults.value=result.workflows;
  searchHasMore.value=Boolean(result.has_more);
 }catch(cause){
  if(token===searchGeneration&&!controller.signal.aborted){
   searchResults.value=[];searchHasMore.value=false;
   searchError.value=cause instanceof Error?cause.message:'搜索题目失败';
  }
 }finally{if(token===searchGeneration)searchLoading.value=false;}
}
onMounted(()=>{syncDetailsFromProject();void loadProjectSkills();});
onBeforeUnmount(()=>{detailsDisposed=true;refreshRequestedAgain=false;detailsController?.abort();searchGeneration++;if(searchTimer)clearTimeout(searchTimer);searchController?.abort();});
watch([()=>props.workflows,()=>props.workflowStatus,()=>props.projectId],()=>{syncDetailsFromProject();if(searchKeyword.value)void runServerSearch(searchKeyword.value,searchField.value);});
watch(()=>props.projectId,()=>{selectedIds.value=new Set();pendingBatch.value=null;batchId.value='';selectedModel.value=null;page.value=1;jumpPageInput.value='';searchResults.value=null;searchHasMore.value=false;searchError.value='';void loadProjectSkills();});
watch([search,searchField],([nextSearch,nextField],[prevSearch])=>{
 page.value=1;
 const keyword=(nextSearch??'').trim();
 if(!keyword&&!(prevSearch??'').trim())return;
 if(searchTimer)clearTimeout(searchTimer);
 if(!keyword){void runServerSearch('',nextField);return;}
 searchTimer=setTimeout(()=>void runServerSearch(keyword,nextField),250);
});
watch([selectedTag,selectedModel,authorStatus,deliveryStatus],()=>{
 page.value=1;
 if(!searchKeyword.value&&(selectedTag.value||selectedModel.value||authorStatus.value||deliveryStatus.value)&&props.hasMore&&!props.loadingMore)emit('load-all');
});
watch(pageSize,()=>{page.value=1;});
watch([page,pageSize,()=>props.workflows.length,()=>props.loadingMore],ensureCurrentPageLoaded);
watch(pageCount,()=>{page.value=Math.min(page.value,pageCount.value);});
</script>

<template>
 <Column class="surface-card p-16" :gap="12">
  <Row x="between" wrap y="center" :gap="12">
   <Column :gap="2"><h2 class="section-title">题目记录</h2><span class="text-xs text-muted tabular-nums"><template v-if="totalQuestions!=null">全期 {{ totalQuestions }} 题 · </template><template v-if="props.hasMore&&!searchKeyword">已加载 {{ props.workflows.length }} 题 · </template><template v-if="hasActiveFilter">{{ searchKeyword ? '检索匹配' : (props.hasMore ? '已加载匹配' : '匹配') }} {{ filteredWorkflows.length }}<template v-if="searchKeyword&&searchHasMore">（前 1000 条）</template> · </template>每页 {{ pageSize }}<template v-if="props.loadingMore||searchLoading"> · 加载中…</template></span></Column>
   <Row wrap y="center" :gap="8">
    <v-select v-model="authorStatus" :items="statusOptions" label="出题状态" placeholder="全部" aria-label="按出题状态筛选" hide-details clearable class="filter-field-compact" />
    <v-select v-model="deliveryStatus" :items="statusOptions" label="交付状态" placeholder="全部" aria-label="按交付状态筛选" hide-details clearable class="filter-field-compact" />
    <v-select v-model="selectedModel" :items="modelOptions" item-title="title" item-value="value" label="出题模型" placeholder="全部模型" aria-label="按出题模型筛选" :loading="props.loadingMore&&!searchKeyword" hide-details clearable class="filter-field-compact min-w-220px" @update:menu="onModelMenuOpen" />
    <v-select v-model="selectedTag" :items="tagOptions" placeholder="全部标签" aria-label="按出题标签筛选" hide-details clearable class="filter-field-compact" />
    <v-select v-model="searchField" :items="QUESTION_SEARCH_FIELD_OPTIONS" item-title="label" item-value="value" label="字段" aria-label="选择题目搜索字段" hide-details class="filter-field-compact w-140px" />
    <v-text-field v-model="search" placeholder="搜索题目、prompt、附件、rubric 或标答" aria-label="搜索题目" hide-details clearable class="filter-field-compact min-w-240px" />
   </Row>
  </Row>
  <v-alert v-if="searchError" type="error" density="compact">{{ searchError }}</v-alert>
  <p v-if="statusLoading" class="text-xs text-muted" role="status">读取状态中…</p>
  <v-alert v-if="Object.keys(detailErrors).length" type="error" density="compact">部分状态读取失败，请刷新。</v-alert>
  <Row x="between" wrap y="center" :gap="8">
   <Row wrap y="center" :gap="8">
    <v-select v-model="batchScope" :items="[{title:`已勾选（${selectedWorkflows.length}）`,value:'selected'},{title:`筛选结果（${filteredWorkflows.length}${!searchKeyword&&props.hasMore?'，未全量':''}）`,value:'filtered'}]" label="批量范围" aria-label="批量操作范围" hide-details class="min-w-200px max-w-280px" />
    <v-btn v-if="selectedIds.size" variant="text" @click="selectedIds=new Set()">清空</v-btn>
    <v-btn v-if="props.hasMore&&!searchKeyword" :loading="props.loadingMore" :disabled="props.loadingMore" @click="emit('load-all')">加载全期</v-btn>
    <v-select v-if="projectSkills.length>1" v-model="selectedSkillPath" :items="skillSelectItems" item-title="label" item-value="relative_path" label="出题 Skill" aria-label="选择出题 Skill" hide-details class="min-w-200px max-w-300px" />
    <v-btn v-for="stage in stageColumns" :key="stage.ordinal" variant="outlined" :loading="batchOrdinal===stage.ordinal||batchPreparing" :disabled="batchDisabled" @click="previewBatch(stage.ordinal)">批量{{ stage.name }}</v-btn>
   </Row>
   <slot name="toolbar-actions" />
  </Row>
  <slot name="toolbar-feedback" />
  <v-alert v-if="batchMessage" type="info" density="compact" role="status"><Column :gap="4"><span>{{ batchMessage }}</span><RouterLink v-if="batchId" :to="{path:'/monitor',query:{batch:batchId}}" class="link-text">批次进度 · {{ batchId }}</RouterLink><details v-if="batchIssues.length"><summary class="cursor-pointer">未完成原因</summary><ul class="my-0 pl-20"><li v-for="item in batchIssues" :key="item.id">{{ item.title }}：{{ item.reason }}</li></ul></details></Column></v-alert>
  <p v-if="!visibleWorkflows.length&&!statusLoading&&!searchLoading&&!props.loadingMore" class="text-sm text-muted py-12">{{ !activeSourceWorkflows.length&&!searchKeyword?(props.materialPackagesEnabled?'暂无题目，可在“本期材料”建题。':'暂无题目。'):'无匹配题目' }}</p>
  <p v-else-if="!visibleWorkflows.length&&props.loadingMore" class="text-sm text-muted py-16 text-center" role="status">加载第 {{ page }} 页…</p>
  <Column v-else class="w-full overflow-x-auto">
   <v-table density="compact" class="project-records-table min-w-1080px">
    <thead><tr><th scope="col"><v-checkbox-btn :model-value="allPageSelected" :indeterminate="somePageSelected" aria-label="勾选当前页题目" @update:model-value="selectPage" /></th><th scope="col">题目</th><th scope="col" title="最近一次出题派发的模型与推理强度">出题模型</th><th scope="col">材料包</th><th scope="col">附件</th><th v-for="stage in stageColumns" :key="stage.ordinal" scope="col">{{ stage.name }}</th><th scope="col">操作</th></tr></thead>
    <tbody>
     <tr v-for="flow in visibleWorkflows" :key="flow.id">
      <td><v-checkbox-btn :model-value="selectedIds.has(flow.id)" :aria-label="`勾选题目 ${flow.title}`" @update:model-value="selectWorkflow(flow.id,$event)" /></td>
      <td class="max-w-280px"><Column :gap="2"><Row wrap y="center" :gap="4"><button type="button" class="link-text cursor-pointer border-none bg-transparent p-0 text-left font-medium line-clamp-2" :title="flow.title" @click="selectedQuestion=flow">{{ flow.title }}</button><v-chip v-if="flow.load_eligible===false" size="x-small" color="warning" variant="tonal">≤10页（约{{ flow.load_estimated_docx_pages }}页）</v-chip><v-chip v-for="tag in displayTags(flow)" :key="tag" size="x-small">{{ tag }}</v-chip></Row><span v-if="flow.current_task_name && flow.current_task_name !== flow.title" class="text-xs text-muted line-clamp-1" :title="flow.current_task_name">{{ flow.current_task_name }}</span><span v-if="flow.current_task_type" class="text-xs text-muted line-clamp-1">{{ flow.current_task_type }}</span></Column></td>
      <td class="whitespace-nowrap"><span v-if="isAuthoredSucceeded(flow)">{{ authoringModelLabel(flow) }}</span><span v-else class="text-muted" :title="flow.authoring_model?.model?`最近派发（未成功）：${authoringModelLabel(flow)}`:undefined">—</span></td>
      <td class="max-w-220px"><RouterLink v-if="flow.library_package_id" :to="`/materials/${flow.library_package_id}`" class="link-text line-clamp-2" :title="sourceName(flow)">{{ sourceName(flow) }}</RouterLink><span v-else-if="flow.library_bundle_id" class="font-medium line-clamp-2" :title="sourceName(flow)">组合 · {{ sourceName(flow) }}</span><RouterLink v-else-if="flow.source_workflow_id" :to="`/workflows/${flow.source_workflow_id}`" class="link-text line-clamp-2" :title="sourceName(flow)">{{ sourceName(flow) }}</RouterLink><span v-else class="text-muted">旧目录</span></td>
      <td class="whitespace-nowrap"><v-btn variant="text" :disabled="!flow.material_count" @click="openMaterials(flow)">{{ flow.material_count??0 }} 份</v-btn></td>
      <td v-for="stage in stageColumns" :key="stage.ordinal" class="whitespace-nowrap"><v-btn size="small" variant="text" :color="stepState(flow,stage.ordinal).color" :title="stepHint(flow,stage.ordinal)" @click="openHistory(flow,stage.ordinal,stage.name)">{{ stepState(flow,stage.ordinal).label }}</v-btn></td>
      <td class="whitespace-nowrap"><Row :gap="4"><v-menu><template #activator="{ props: menuProps }"><v-btn v-bind="menuProps" size="small" variant="text" color="primary" :disabled="!actionsFor(flow).length||detailLoadingByWorkflow[flow.id]">操作</v-btn></template><v-list density="compact"><v-list-item v-for="action in actionsFor(flow)" :key="action.ordinal" :title="action.label" :disabled="action.disabled||runningAction!==null" @click="runAction(flow,action)" /></v-list></v-menu><span v-if="runningAction?.startsWith(flow.id+':')" class="text-xs text-muted">提交中…</span><span v-if="detailLoadingByWorkflow[flow.id]&&!details[flow.id]&&!detailErrors[flow.id]" class="text-xs text-muted">读取中…</span></Row><span v-if="detailErrors[flow.id]" class="text-xs text-danger" :title="detailErrors[flow.id]">读取失败</span><span v-else-if="actionMessages[flow.id]" class="text-xs text-muted" :title="actionMessages[flow.id]">{{ actionMessages[flow.id] }}</span><span v-else-if="!actionsFor(flow).length&&!detailLoadingByWorkflow[flow.id]" class="text-xs text-muted" :title="nextAction(flow)">{{ currentState(flow) }}</span></td>
     </tr>
    </tbody>
   </v-table>
  </Column>
  <WorkflowAttemptHistory v-if="history" :key="`${history.workflowId}-${history.ordinal}`" v-bind="history" @close="history=null" />
  <AcceptedQuestionDetail v-if="selectedQuestion" :workflow-id="selectedQuestion.id" :title="selectedQuestion.title" @close="selectedQuestion=null" />
  <Row x="between" wrap y="center" :gap="8">
   <span class="text-xs text-muted tabular-nums">共 {{ effectiveTotalCount }} 道 · 第 {{ page }} / {{ pageCount }} 页<template v-if="props.hasMore&&!searchKeyword">（已加载 {{ props.workflows.length }}）</template></span>
   <Row wrap y="center" :gap="8">
    <v-select v-model="pageSize" :items="pageSizeOptions" item-title="title" item-value="value" aria-label="每页显示条数" hide-details class="filter-field-compact w-120px" />
    <v-pagination v-model="page" :length="pageCount" :total-visible="7" :disabled="pageCount<=1" aria-label="题目记录分页" />
    <Row v-if="pageCount>1" y="center" :gap="4">
     <v-text-field v-model="jumpPageInput" type="number" :min="1" :max="pageCount" placeholder="页码" aria-label="跳转到指定页" hide-details class="filter-field-compact w-84px" @keyup.enter="applyJumpPage" />
     <v-btn variant="outlined" @click="applyJumpPage">跳转</v-btn>
    </Row>
   </Row>
  </Row>
 </Column>
  <v-dialog :model-value="pendingBatch!==null" max-width="640" persistent>
   <Column v-if="pendingBatch" class="surface-card p-20" :gap="12">
    <h2 class="section-title">确认批量{{ pendingBatch.name }}</h2>
    <p class="text-sm">共 {{ pendingBatch.flows.length }} 题，提交 {{ pendingBatch.plan.dispatchIds.length }} 题，跳过 {{ pendingBatch.plan.results.length }} 题。</p>
    <p v-if="pendingBatch.plan.ordinal===4" class="text-xs text-muted">Skill：{{ pendingBatch.plan.options?.skill_path||'默认 / 沿用上次' }}</p>
    <Column class="max-h-280px overflow-y-auto" :gap="4"><Row v-for="flow in pendingBatch.flows" :key="flow.id" x="between" :gap="8"><span class="text-sm">{{ flow.title }}</span><span class="text-xs text-muted">{{ pendingBatch.plan.results.find(item=>item.workflow_id===flow.id)?.reason??'待提交' }}</span></Row></Column>
    <v-alert v-if="batchMessage" type="info" density="compact">{{ batchMessage }}</v-alert>
    <Row x="end" :gap="8"><v-btn :disabled="batchOrdinal!==null" @click="pendingBatch=null">取消</v-btn><v-btn color="primary" variant="flat" :loading="batchOrdinal!==null" :disabled="batchOrdinal!==null||!pendingBatch.plan.dispatchIds.length" @click="runBatch">提交</v-btn></Row>
   </Column>
  </v-dialog>
  <v-dialog v-model="materialsOpen" max-width="1100" scrollable>
   <Column class="surface-card p-20 max-h-[85vh] overflow-y-auto" :gap="12">
    <Row x="between" y="center" :gap="12"><h2 class="section-title">附件 · {{ materialsDetail?.materials.length??0 }} 份</h2><v-btn @click="materialsOpen=false">关闭</v-btn></Row>
    <p v-if="materialsBusy" class="text-sm text-muted" role="status">读取中…</p>
    <v-alert v-if="materialsError" type="error" density="compact" role="alert">{{ materialsError }}</v-alert>
    <MaterialRecordsTable v-if="materialsDetail" :key="materialsDetail.workflow.id" :workflow-id="materialsDetail.workflow.id" :materials="materialsDetail.materials" :steps="materialsDetail.steps" :prefer-redacted="materialsDetail.question_material_origin?.kind!=='library_v1'||materialsDetail.question_material_origin.material_mode!=='original'" read-only/>
   </Column>
  </v-dialog>
</template>
