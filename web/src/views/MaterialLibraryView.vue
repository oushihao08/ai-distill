<!--
职责：材料库基础包与组合包切换。基础包在此导入、处理和归档，组合包交给 LibraryBundleList 独立管理。
入口：/materials 与 /materials/:packageId。关键词、项目多选、脱敏及归档状态在服务端组合筛选；列表一次返回当前页的轻量项目/期次使用摘要，selectPackage读取文件版本，打开“使用与提交”弹窗时才读取完整事件，runJob只派发明确步骤。
文件阅读、归档汇总和处理历史分别由子组件负责，技术编号不在主界面展开。
-->
<script setup lang="ts">
import {api,apiPostIntent} from '../api/client';
import {readMaterialFolderSelection} from '../utils/material-folder';
import {dateLabel} from '../utils/format';
import LibraryPackageUseMarker from '../components/LibraryPackageUseMarker.vue';
import MaterialBatchProcessDialog from '../components/MaterialBatchProcessDialog.vue';
import MaterialPackageBatchTable from '../components/MaterialPackageBatchTable.vue';
import LibraryBundleList from '../components/LibraryBundleList.vue';
import {LIBRARY_MATERIAL_GRADES,type MaterialProcessingMode,type MaterialLibraryPackageSummary} from '@shared/material-library';
import type {LibraryRevision,LibraryUsage,LibraryPreparationSummary} from '../types/material-library';
const route=useRoute(),router=useRouter();
const contextProjectId=computed(()=>typeof route.query.projectId==='string'?route.query.projectId:'');
const contextProcessingMode=shallowRef<MaterialProcessingMode>();
const contextLoading=shallowRef(false),contextError=shallowRef('');
const routePackageId=computed(()=>typeof route.params.packageId==='string'?route.params.packageId:typeof route.query.packageId==='string'?route.query.packageId:'');
const bundleMode=computed(()=>route.query.view==='bundles'&&!routePackageId.value);
const tableMode=shallowRef(route.query.view==='table'||(!routePackageId.value&&route.query.view!=='reader'));
function changeSection(bundles:boolean){
 const view=bundles?'bundles':tableMode.value?'table':'reader';
 return router.replace({path:'/materials',query:{...route.query,packageId:undefined,bundle:undefined,view}});
}
const checkedIds=shallowRef<string[]>([]);
const batchDialog=shallowRef(false);
const activeBatchId=computed(()=>typeof route.query.batch==='string'?route.query.batch:'');
const packages=shallowRef<MaterialLibraryPackageSummary[]>([]),total=shallowRef(0),page=shallowRef(1),search=shallowRef('');
const projectIds=shallowRef<string[]>([]),redactionState=shallowRef('all'),preparationState=shallowRef('all'),packageState=shallowRef('active'),sourceBatch=shallowRef(''),materialGrade=shallowRef('all'),projectOptions=shallowRef<{id:string;name:string}[]>([]),filterError=shallowRef('');
const showMoreFilters=shallowRef(false);
const extraFilterCount=computed(()=>(sourceBatch.value.trim()?1:0)+(materialGrade.value!=='all'?1:0)+(preparationState.value!=='all'?1:0));
const gradeFilterItems=[{title:'全部分级',value:'all'},{title:'未分级',value:'ungraded'},...LIBRARY_MATERIAL_GRADES.map(value=>({title:value,value}))];
const contextProjectName=computed(()=>projectOptions.value.find(project=>project.id===contextProjectId.value)?.name??contextProjectId.value);
const batchFilterQuery=computed(()=>{
 const query=new URLSearchParams({q:String(search.value??'').trim(),redaction_state:redactionState.value,preparation_state:preparationState.value,archived_only:String(packageState.value==='archived')});
 if(sourceBatch.value.trim())query.set('source_batch',sourceBatch.value.trim());
 if(materialGrade.value!=='all')query.set('material_grade',materialGrade.value);
 projectIds.value.forEach(id=>query.append('project_id',id));
 return query.toString();
});
const hasFilters=computed(()=>!!search.value?.trim()||projectIds.value.length>0||redactionState.value!=='all'||preparationState.value!=='all'||packageState.value!=='active'||!!sourceBatch.value.trim()||materialGrade.value!=='all');
function resetFilters(){search.value='';projectIds.value=[];redactionState.value='all';preparationState.value='all';packageState.value='active';sourceBatch.value='';materialGrade.value='all';}
const loading=shallowRef(false),error=shallowRef(''),selected=shallowRef<MaterialLibraryPackageSummary>();
const revisions=shallowRef<LibraryRevision[]>([]),usage=shallowRef<LibraryUsage>();
const detailLoading=shallowRef(false),detailError=shallowRef(''),usageError=shallowRef(''),usageLoading=shallowRef(false);
async function importSubmitted(id:string){actionMessage.value=`已提交提取入库任务 ${id}；成功前不会建立材料记录。`;await refreshAll();}
const preparations=shallowRef<LibraryPreparationSummary[]>([]),preparationStatus=shallowRef<'loading'|'error'|'unavailable'|'ready'>('loading');
const detailDialog=shallowRef<'usage'|'history'|'preparation'|null>(null),packageDialog=shallowRef(false),metadataDialog=shallowRef(false),processingDialog=shallowRef(false),archiveDialog=shallowRef(false);
const folderInput=shallowRef<HTMLInputElement>(),selectedFiles=shallowRef<File[]>([]),uploadKey=shallowRef('');
const busy=shallowRef(false),actionError=shallowRef(''),actionMessage=shallowRef('');
const totalJobs=computed(()=>revisions.value.reduce((sum,item)=>sum+item.jobs.length,0));
const preparationRevision=computed(()=>revisions.value.find(r=>r.state==='ready')??revisions.value.find(r=>r.id===selected.value?.current_revision_id)??revisions.value[0]);
let selectionRequest=0,usageRequest=0,listRequest=0,searchTimer:ReturnType<typeof setTimeout>|undefined;
async function loadPackages(){
 if(bundleMode.value)return;
 const request=++listRequest;loading.value=true;error.value='';
 const query=new URLSearchParams({page:String(page.value),page_size:'30',q:String(search.value??'').trim(),redaction_state:redactionState.value,preparation_state:preparationState.value,archived_only:String(packageState.value==='archived')});
 if(sourceBatch.value.trim())query.set('source_batch',sourceBatch.value.trim());
 if(materialGrade.value!=='all')query.set('material_grade',materialGrade.value);
 projectIds.value.forEach(id=>query.append('project_id',id));
 try{const result=await api<{items:MaterialLibraryPackageSummary[];total_count:number}>(`/material-library/packages?${query}`);if(request===listRequest){packages.value=result.items;total.value=result.total_count;if(!routePackageId.value&&!tableMode.value){const activeItems=result.items.filter(item=>!item.deleted_at),match=activeItems.find(item=>item.id===selected.value?.id)??(packageState.value==='active'?activeItems[0]:undefined);if(match){if(selected.value?.id!==match.id)void selectPackage(match);else selected.value=match;}else{selectionRequest++;usageRequest++;selected.value=undefined;revisions.value=[];usage.value=undefined;detailLoading.value=false;usageLoading.value=false;}}}}
 catch(cause){if(request===listRequest)error.value=cause instanceof Error?cause.message:'读取材料包失败';}
 finally{if(request===listRequest)loading.value=false;}
}
async function selectPackage(item:MaterialLibraryPackageSummary){
 const request=++selectionRequest,changed=selected.value?.id!==item.id;
 selected.value=item;
 const query={...route.query};delete query.packageId;
 if(route.path!==`/materials/${item.id}`||route.query.packageId)await router.replace({path:`/materials/${item.id}`,query});
 if(changed){revisions.value=[];usage.value=undefined;preparations.value=[];preparationStatus.value='loading';detailDialog.value=null;selectedFiles.value=[];uploadKey.value='';actionError.value='';actionMessage.value='';}
 detailLoading.value=true;detailError.value='';usageError.value='';
 try{
  const files=await api<{items:LibraryRevision[]}>(`/material-library/packages/${item.id}/revisions`);
  if(request!==selectionRequest)return;
  revisions.value=files.items;
  void loadPreparationStatus(item,request);
  if(detailDialog.value==='usage')void loadUsage(item);

 }catch(cause){if(request===selectionRequest)detailError.value=cause instanceof Error?cause.message:'读取材料包失败';}
 finally{if(request===selectionRequest)detailLoading.value=false;}
}
async function openPackageFromRoute(id:string){
 if(selected.value?.id===id)return;
 const fromList=packages.value.find(item=>item.id===id);
 if(fromList){await selectPackage(fromList);return;}
 const request=++selectionRequest;detailLoading.value=true;detailError.value='';
 try{
  const detail=await api<{id:string;bundle_id:string|null;name:string;description:string;tags:string[];current_revision_id:string|null;lock_version:number;created_at:string;updated_at:string;loaded_project_count:number;revisions:{id:string;state:'pending'|'ready';file_count:number}[]}>(`/material-library/packages/${id}`);
  if(request!==selectionRequest||routePackageId.value!==id)return;
  if(detail.bundle_id){
   await router.replace({path:'/materials',query:{view:'bundles',bundle:detail.bundle_id}});
   return;
  }
  const current=detail.revisions.find(item=>item.id===detail.current_revision_id);
  await selectPackage({id:detail.id,name:detail.name,description:detail.description,tags:detail.tags,current_revision_id:detail.current_revision_id,file_count:current?.file_count??0,revision_state:current?.state??null,intake_status:'not_started',extraction_status:'not_started',redaction_status:'not_started',available_redaction_count:0,loaded_project_count:detail.loaded_project_count,lock_version:detail.lock_version,deleted_at:null,created_at:detail.created_at,updated_at:detail.updated_at});
 }catch(cause){if(request===selectionRequest)detailError.value=cause instanceof Error?cause.message:'打开材料详情失败';}
 finally{if(request===selectionRequest)detailLoading.value=false;}
}
async function loadPreparationStatus(item:MaterialLibraryPackageSummary,request:number){
 preparationStatus.value='loading';
 try{const result=await api<{available:boolean;items:LibraryPreparationSummary[]}>(`/material-library/packages/${item.id}/preparations`);if(request!==selectionRequest||selected.value?.id!==item.id)return;preparations.value=result.items;preparationStatus.value=result.available?'ready':'unavailable';}
 catch{if(request===selectionRequest&&selected.value?.id===item.id)preparationStatus.value='error';}
}
async function loadUsage(item:MaterialLibraryPackageSummary){
 const request=++usageRequest;usageLoading.value=true;usageError.value='';
 try{const result=await api<LibraryUsage>(`/material-library/packages/${item.id}/usage`);if(request===usageRequest&&selected.value?.id===item.id)usage.value=result;}
 catch(cause){if(request===usageRequest&&selected.value?.id===item.id)usageError.value=cause instanceof Error?cause.message:'读取项目使用情况失败';}
 finally{if(request===usageRequest)usageLoading.value=false;}
}
async function refreshAll(){
 try{await loadPackages();if(selected.value)await selectPackage(packages.value.find(item=>item.id===selected.value?.id)??selected.value);}
 catch(cause){actionError.value=cause instanceof Error?cause.message:'刷新失败';}
}
async function archivePackage(){
 const current=selected.value;if(!current||busy.value)return;
 busy.value=true;actionError.value='';actionMessage.value='';
 try{await api(`/material-library/packages/${current.id}`,{method:'DELETE',headers:{'If-Match':String(current.lock_version)}});archiveDialog.value=false;selected.value=undefined;const query={...route.query};delete query.packageId;await router.replace({path:'/materials',query});actionMessage.value='材料包已从活动列表移除；题目快照和使用历史保留，可在“已归档”中恢复。';await loadPackages();}
 catch(cause){actionError.value=cause instanceof Error?cause.message:'归档材料包失败';}
 finally{busy.value=false;}
}
async function restorePackage(item:MaterialLibraryPackageSummary){
 if(busy.value)return;
 busy.value=true;actionError.value='';actionMessage.value='';
 try{await api(`/material-library/packages/${item.id}/restore`,{method:'POST',headers:{'If-Match':String(item.lock_version)}});actionMessage.value=`材料包“${item.name}”已恢复。`;await loadPackages();}
 catch(cause){actionError.value=cause instanceof Error?cause.message:'恢复材料包失败';}
 finally{busy.value=false;}
}
function selectFolder(event:Event){
 actionError.value='';actionMessage.value='';selectedFiles.value=[];
 try{const result=readMaterialFolderSelection(Array.from((event.target as HTMLInputElement).files??[]));selectedFiles.value=result.files;uploadKey.value=crypto.randomUUID();if(result.ignoredCount)actionMessage.value=`已跳过 ${result.ignoredCount} 个不支持的文件。`;}
 catch(cause){actionError.value=cause instanceof Error?cause.message:'读取文件夹失败';}
 finally{if(folderInput.value)folderInput.value.value='';}
}
async function uploadFiles(){
 const current=selected.value;if(!current||busy.value||!selectedFiles.value.length)return;
 busy.value=true;actionError.value='';
 try{const form=new FormData();form.set('request_key',uploadKey.value);selectedFiles.value.forEach(file=>form.append('files',file));const job=await api<{id:string}>(`/material-library/packages/${current.id}/revisions`,{method:'POST',headers:{'If-Match':String(current.lock_version)},body:form});selectedFiles.value=[];uploadKey.value='';await refreshAll();detailDialog.value=null;await importSubmitted(job.id);}
 catch(cause){actionError.value=cause instanceof Error?cause.message:'导入新版本失败，可重试原请求';}
 finally{busy.value=false;}
}
async function runJob(revision:LibraryRevision,kind:'intake'|'extract'|'redact',templateId?:string){
 if(!selected.value||busy.value||(contextProjectId.value&&!contextProcessingMode.value))return;
 busy.value=true;actionError.value='';actionMessage.value='';
 try{const extraction=kind==='redact'?revision.jobs.find(job=>job.kind==='extract'&&job.status==='succeeded'):undefined;if(kind==='redact'&&!extraction)throw new Error('请先完成识别原文');await apiPostIntent(`/material-library/revisions/${revision.id}/jobs`,{kind,...(contextProjectId.value?{project_id:contextProjectId.value}:{}),...(kind==='redact'&&templateId?{template_id:templateId}:{}),execution_target:'local',...(extraction?{extraction_job_id:extraction.id}:{})});actionMessage.value=`${kind==='intake'?'入库':kind==='extract'?'识别原文':'脱敏'}任务已派发。完成后点击刷新查看结果。`;await refreshAll();}
 catch(cause){actionError.value=cause instanceof Error?cause.message:'派发处理任务失败';}
 finally{busy.value=false;}
}
function toggleChecked(id:string){
 checkedIds.value=checkedIds.value.includes(id)?checkedIds.value.filter(value=>value!==id):[...checkedIds.value,id];
}
function togglePageChecked(){
 const ids=packages.value.filter(item=>!item.deleted_at).map(item=>item.id);
 const checked=new Set(checkedIds.value);
 if(ids.every(id=>checked.has(id)))ids.forEach(id=>checked.delete(id));
 else ids.forEach(id=>checked.add(id));
 checkedIds.value=[...checked];
}
async function changeView(table:boolean){
 tableMode.value=table;
 await router.replace({query:{...route.query,view:table?'table':'reader'}});
 if(!table&&!selected.value&&packages.value[0])await selectPackage(packages.value[0]);
}
async function readPackage(item:MaterialLibraryPackageSummary){
 tableMode.value=false;
 await router.replace({query:{...route.query,view:'reader'}});
 await selectPackage(item);
}
async function setBatchId(id:string){
 const query={...route.query};
 if(id)query.batch=id;else delete query.batch;
 await router.replace({query});
}
async function loadContextMode(){
 const id=contextProjectId.value;
 contextProcessingMode.value=undefined;
 contextError.value='';
 contextLoading.value=!!id;
 if(!id)return;
 try{
  const result=await api<{material_processing_mode:MaterialProcessingMode}>(`/projects/${id}/material-processing`);
  if(contextProjectId.value===id)contextProcessingMode.value=result.material_processing_mode;
 }catch(cause){if(contextProjectId.value===id)contextError.value=cause instanceof Error?cause.message:'读取本期材料处理设置失败';}
 finally{if(contextProjectId.value===id)contextLoading.value=false;}
}
async function changePage(value:number){page.value=value;await loadPackages();}
watch(contextProjectId,()=>{checkedIds.value=[];void loadContextMode();},{immediate:true});
watch(detailDialog,value=>{if(value==='usage'&&selected.value&&!usage.value)void loadUsage(selected.value);});
watch([search,redactionState,preparationState,packageState,sourceBatch,materialGrade,()=>projectIds.value.join(',')],()=>{checkedIds.value=[];listRequest++;selectionRequest++;usageRequest++;detailLoading.value=false;usageLoading.value=false;if(searchTimer)clearTimeout(searchTimer);searchTimer=setTimeout(()=>{page.value=1;void loadPackages();},250);});
watch([routePackageId,bundleMode],([id,bundles],[previous,wasBundles])=>{
 detailDialog.value=null;
 if(bundles){listRequest++;loading.value=false;}
 if(id){
  tableMode.value=route.query.view==='table';
  if(wasBundles)void loadPackages();
  void openPackageFromRoute(id);
  return;
 }
 if(previous||wasBundles){
  selectionRequest++;usageRequest++;selected.value=undefined;revisions.value=[];usage.value=undefined;
  detailLoading.value=false;usageLoading.value=false;
  if(!bundles)void loadPackages();
 }
});
onMounted(async()=>{try{const packageId=routePackageId.value;if(activeBatchId.value)batchDialog.value=true;await Promise.all([loadPackages(),packageId?openPackageFromRoute(packageId):Promise.resolve()]);try{projectOptions.value=(await api<{items:{id:string;name:string}[]}>('/material-library/project-options')).items;}catch(cause){filterError.value=cause instanceof Error?cause.message:'读取项目选项失败';}}catch(cause){error.value=cause instanceof Error?cause.message:'打开材料库失败';}});
onUnmounted(()=>{selectionRequest++;usageRequest++;listRequest++;if(searchTimer)clearTimeout(searchTimer);});
</script>
<template><Column :gap="12" class="min-w-0 lg:flex-1 min-h-0">
 <Row x="between" wrap :gap="16" y="center">
  <Row wrap :gap="16">
   <h1 class="text-xl font-bold text-ink-heading">材料库</h1>
   <v-btn-toggle :model-value="bundleMode" mandatory :disabled="busy" aria-label="材料包类型" @update:model-value="changeSection">
    <v-btn :value="false">基础材料包</v-btn><v-btn :value="true">组合材料包</v-btn>
   </v-btn-toggle>
  </Row>
  <Row v-if="!bundleMode" wrap :gap="8"><v-btn-toggle :model-value="tableMode" mandatory aria-label="基础材料包查看方式" @update:model-value="changeView($event)"><v-btn :value="true">批处理列表</v-btn><v-btn :value="false">材料阅读</v-btn></v-btn-toggle><v-btn variant="outlined" @click="processingDialog=true"><template #prepend><UiIcon name="settings"/></template>共用处理设置</v-btn><v-btn color="primary" @click="packageDialog=true"><template #prepend><UiIcon name="plus"/></template>导入材料文件夹</v-btn></Row>
 </Row>
 <LibraryBundleList v-if="bundleMode"/>
 <template v-else>
 <v-alert v-if="actionError" type="error" closable @click:close="actionError=''">{{ actionError }}</v-alert><v-alert v-if="actionMessage" type="success" closable @click:close="actionMessage=''">{{ actionMessage }}</v-alert>
 <Column :gap="8" class="surface-card p-10">
  <Row wrap y="center" :gap="8">
   <v-text-field v-model="search" placeholder="搜索材料包" aria-label="搜索材料包" hide-details clearable :disabled="busy" class="w-full sm:w-200 flex-1 min-w-0"/>
   <v-autocomplete v-model="projectIds" variant="outlined" density="compact" :items="projectOptions" item-title="name" item-value="id" label="使用项目" multiple chips closable-chips clearable hide-details :disabled="busy" class="w-full sm:w-240 flex-1 min-w-0" @update:model-value="projectIds=$event??[]"/>
   <v-select v-model="redactionState" label="脱敏" :items="[{title:'全部',value:'all'},{title:'已脱敏',value:'ready'},{title:'未脱敏',value:'not_ready'}]" hide-details :disabled="busy" class="w-full sm:w-120 sm:max-w-140"/>
   <v-select v-model="packageState" label="状态" :items="[{title:'使用中',value:'active'},{title:'已归档',value:'archived'}]" hide-details :disabled="busy" class="w-full sm:w-120" @update:model-value="selected=undefined"/>
   <Row :gap="4" class="ml-auto"><v-btn variant="text" :aria-expanded="showMoreFilters" @click="showMoreFilters=!showMoreFilters">更多筛选{{ extraFilterCount?` (${extraFilterCount})`:'' }}</v-btn><v-btn variant="text" :disabled="busy||!hasFilters" @click="resetFilters">重置</v-btn><v-btn variant="outlined" :disabled="busy||loading||!total||packageState==='archived'||contextLoading||!!contextError" aria-haspopup="dialog" @click="batchDialog=true">批量处理{{ checkedIds.length?` · ${checkedIds.length}`:'' }}</v-btn></Row>
  </Row>
  <Row v-if="showMoreFilters||extraFilterCount" wrap y="center" :gap="8" class="border-t border-line-subtle pt-8">
   <v-text-field v-model="sourceBatch" label="批次" hide-details clearable :disabled="busy" class="w-full sm:w-180 sm:max-w-220"/>
   <v-select v-model="materialGrade" label="分级" :items="gradeFilterItems" hide-details :disabled="busy" class="w-full sm:w-140 sm:max-w-160"/>
   <v-select v-model="preparationState" label="整理（历史）" :items="[{title:'全部',value:'all'},{title:'已整理',value:'ready'},{title:'未整理',value:'not_ready'}]" hide-details :disabled="busy" class="w-full sm:w-140 sm:max-w-160"/>
  </Row>
 </Column>
 <Row v-if="contextProjectId||activeBatchId" wrap x="between" y="center" :gap="8">
  <p v-if="contextProjectId" class="text-sm text-muted">操作期次 {{ contextProjectName }} · {{ contextLoading?'来源设置读取中':contextProcessingMode==='original'?'使用原文':contextProcessingMode?'使用脱敏材料':'来源设置未加载' }}</p>
  <v-btn v-if="activeBatchId" variant="text" @click="batchDialog=true">查看本批进度</v-btn>
 </Row>
 <v-alert v-if="contextError" type="error">{{ contextError }}<template #append><v-btn variant="text" :loading="contextLoading" @click="loadContextMode">重新读取</v-btn></template></v-alert>
 <v-alert v-if="filterError||error" type="error">{{ filterError||error }}</v-alert>
 <MaterialPackageBatchTable v-if="tableMode" :items="packages" :selected-ids="checkedIds" :total="total" :page="page" :loading="loading" :disabled="busy" @toggle="toggleChecked" @toggle-page="togglePageChecked" @clear="checkedIds=[]" @open="readPackage" @restore="restorePackage" @page="changePage"/>
 <Row v-else stack-on-mobile y="stretch" :gap="12" class="min-w-0 lg:flex-1 min-h-0">
  <aside class="surface-card w-full lg:w-220 xl:w-240 shrink-0 overflow-hidden lg:h-full min-h-0" aria-label="材料包列表"><Column :gap="0" class="lg:h-full min-h-0">
   <Row x="between" class="p-16 border-b border-line"><h2 class="text-base font-semibold">材料包</h2><span class="text-xs text-muted">{{ total }} 个</span></Row>
   <p v-if="loading&&!packages.length" class="p-16 text-sm text-muted">正在读取材料包…</p><p v-else-if="!packages.length" class="p-16 text-sm text-muted">{{ hasFilters?'没有匹配的材料包。':'暂无材料包' }}</p>
   <Column :gap="0" class="max-h-220 overflow-y-auto flex-1 min-h-0 lg:max-h-none"><template v-for="item in packages" :key="item.id"><Column v-if="item.deleted_at" :gap="6" class="p-12 border-b border-line-subtle"><Column :gap="4" class="min-w-0"><strong class="text-sm leading-relaxed break-words">{{ item.name }}</strong><Row wrap y="center" :gap="6" class="text-xs text-muted"><span>已归档 · {{ item.file_count }} 份</span><v-chip v-if="item.load_eligible===false" size="x-small" color="warning" variant="tonal">≤10页（约{{ item.load_estimated_docx_pages }}页）</v-chip></Row></Column><Row x="between" y="center"><LibraryPackageUseMarker :uses="item.material_uses"/><v-btn variant="text" :disabled="busy" @click="restorePackage(item)">恢复</v-btn></Row></Column><Column v-else :gap="4" class="border-b border-line-subtle transition-colors duration-150 hover:bg-canvas-raised" :class="selected?.id===item.id?'bg-primary-soft':''"><button type="button" :disabled="busy" :aria-pressed="selected?.id===item.id" class="w-full min-w-0 appearance-none border-0 bg-transparent p-12 text-left font-sans text-ink-body cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-60" @click="selectPackage(item)"><Column :gap="4"><strong class="text-sm leading-relaxed break-words">{{ item.name }}</strong><Row wrap y="center" :gap="6" class="text-xs text-muted"><span>{{ item.file_count }} 份</span><span :class="item.available_redaction_count>0?'text-success':''">{{ item.available_redaction_count>0?'脱敏可用':'待处理' }}</span><v-chip v-if="item.load_eligible===false" size="x-small" color="warning" variant="tonal">≤10页（约{{ item.load_estimated_docx_pages }}页）</v-chip></Row></Column></button><Row class="px-12 pb-8"><LibraryPackageUseMarker :uses="item.material_uses"/></Row></Column></template></Column>
   <Row v-if="total>30" x="between" class="p-12 border-t border-line" :gap="8"><v-btn size="small" :disabled="loading||page===1" @click="changePage(page-1)">上一页</v-btn><span class="text-xs">{{ page }} / {{ Math.ceil(total/30) }}</span><v-btn size="small" :disabled="loading||page*30>=total" @click="changePage(page+1)">下一页</v-btn></Row>
  </Column></aside>
  <section class="surface-card min-w-0 w-full flex-1 overflow-hidden lg:h-full min-h-0" aria-label="材料包详情">
   <template v-if="selected"><Column :gap="0" class="lg:h-full min-h-0">
    <Row stack-on-mobile x="between" wrap y="center" :gap="12" class="p-12 border-b border-line"><Row wrap y="center" :gap="8" class="min-w-0 w-full lg:w-auto flex-1"><h2 class="text-base font-semibold break-words">{{ selected.name }}</h2><v-chip v-if="selected.material_grade" size="small" color="primary" variant="tonal">{{ selected.material_grade }}</v-chip><v-chip v-if="selected.source_batch" size="small" variant="tonal">{{ selected.source_batch }}</v-chip><v-chip v-if="selected.package_profile?.domain" size="small" variant="outlined">{{ selected.package_profile.domain }}</v-chip><v-chip v-if="selected.load_eligible===false" size="small" color="warning" variant="tonal">合并材料 ≤10页（约 {{ selected.load_estimated_docx_pages }} 页）</v-chip></Row><Row wrap y="center" :gap="6"><v-btn size="small" variant="outlined" :disabled="!selected.current_revision_id||contextLoading||!!contextError" aria-haspopup="dialog" @click="detailDialog='preparation'">材料整理</v-btn><v-btn size="small" variant="outlined" aria-haspopup="dialog" @click="detailDialog='usage'">使用与提交</v-btn><v-btn size="small" variant="outlined" aria-haspopup="dialog" @click="detailDialog='history'">处理记录<template v-if="totalJobs">（{{ totalJobs }}）</template></v-btn><v-btn size="small" variant="text" :loading="detailLoading" :disabled="detailLoading||busy" @click="refreshAll"><template #prepend><UiIcon name="refresh"/></template>刷新</v-btn><v-menu location="bottom end"><template #activator="{props:menuProps}"><v-btn v-bind="menuProps" size="small" variant="tonal" :disabled="busy">管理材料</v-btn></template><v-list density="compact" min-width="180" aria-label="材料包管理操作"><v-list-item title="编辑信息" @click="metadataDialog=true"/><v-list-item title="更新文件" @click="folderInput?.click()"/><v-divider/><v-list-item title="删除材料包" base-color="error" @click="archiveDialog=true"/></v-list></v-menu></Row><input ref="folderInput" type="file" webkitdirectory multiple class="hidden" aria-label="选择更新后的材料文件夹" @change="selectFolder"/></Row>
    <Row v-if="selectedFiles.length" wrap x="between" :gap="12" class="px-20 py-12 bg-primary-soft"><p class="text-sm">已选择 {{ selectedFiles.length }} 份文件，将保存为新版本，保留历史文件。</p><Row :gap="8"><v-btn variant="text" :disabled="busy" @click="selectedFiles=[]">取消</v-btn><v-btn color="primary" :loading="busy" :disabled="busy" @click="uploadFiles">确认导入</v-btn></Row></Row>
    <Column :gap="0" class="min-h-0 flex-1 lg:overflow-y-auto">
     <v-alert v-if="detailError" type="error" class="ma-16">{{ detailError }}</v-alert>
     <p v-if="detailLoading&&!revisions.length" class="p-24 text-sm text-muted">正在读取材料…</p>
     <template v-else><LibraryPackageWorkspace :key="`${selected.id}-${selected.current_revision_id}`" :revisions="revisions" :preparations="preparations" :preparation-status="preparationStatus" :project-id="contextProjectId||undefined" :busy="busy||!!contextProjectId&&!contextProcessingMode" :processing-mode="contextProcessingMode" @run="runJob" @refresh="refreshAll"/></template>
    </Column>
   </Column></template>
   <Column v-else-if="detailLoading&&routePackageId" x="center" y="center" :gap="16" class="min-h-400 p-32" role="status"><v-progress-circular indeterminate color="primary"/><h2 class="text-base font-semibold">正在打开材料详情…</h2></Column>
   <Column v-else-if="detailError" :gap="12" class="min-h-400 p-24" role="alert"><v-alert type="error">{{ detailError }}</v-alert><v-btn variant="outlined" @click="routePackageId?openPackageFromRoute(routePackageId):loadPackages()">重试</v-btn></Column>
   <Column v-else x="center" y="center" :gap="16" class="min-h-400 p-32"><UiIcon name="file" class="text-muted"/><h2 class="text-base font-semibold">选择一个材料包</h2></Column>
  </section>
 </Row>
 <v-dialog :model-value="detailDialog!==null" max-width="1100" scrollable aria-labelledby="material-detail-dialog-title" @update:model-value="!$event&&(detailDialog=null)">
  <v-card class="max-h-[85vh] overflow-hidden">
   <v-card-title><Row x="between" y="center" :gap="12"><Column :gap="4" class="min-w-0"><h2 id="material-detail-dialog-title" class="text-base font-semibold">{{ detailDialog==='usage'?'使用与提交':detailDialog==='history'?'处理记录':'材料整理与使用范围' }}</h2><p class="text-sm text-muted truncate">{{ selected?.name }}</p></Column><v-btn icon="$close" variant="text" aria-label="关闭弹窗" @click="detailDialog=null"/></Row></v-card-title>
   <v-card-text class="min-h-0 overflow-y-auto">
     <template v-if="detailDialog==='usage'"><p v-if="usageLoading&&!usage" class="p-20 text-sm text-muted">正在读取项目使用情况…</p><v-alert v-if="usageError" type="error" class="ma-16">{{ usageError }}</v-alert><LibraryUsageSummary v-else-if="usage" :usage="usage" :revisions="revisions"/></template>
     <Column v-else-if="detailDialog==='history'" :gap="12" class="p-12"><p v-if="!totalJobs" class="text-sm text-muted">尚未执行处理任务。</p><details v-for="(revision,index) in revisions" :key="revision.id" :open="index===0" class="border border-line rounded-md p-12"><summary class="cursor-pointer text-sm font-medium focus-visible:outline-auto">文件第 {{ revisions.length-index }} 版 · {{ revision.jobs.length }} 次处理 · {{ dateLabel(revision.created_at) }}</summary><Column :gap="12" class="mt-16"><LibraryJobHistory :revision-id="revision.id" :jobs="revision.jobs" :disabled="busy" @refresh="refreshAll"/></Column></details></Column>
     <template v-else-if="detailDialog==='preparation'"><LibraryPreparationPanel v-if="selected&&preparationRevision" :key="`prep-${selected.id}-${preparationRevision.id}`" :package-id="selected.id" :revision-id="preparationRevision.id" :redaction-id="contextProcessingMode==='original'?undefined:preparationRevision.redactions.find(r=>r.usable_for_question===true||r.usable_for_question==='true')?.id" :project-id="contextProjectId||undefined" @refresh="refreshAll"/></template>
   </v-card-text>
  </v-card>
 </v-dialog>
 <MaterialBatchProcessDialog :open="batchDialog" :total="total" :selected-ids="checkedIds" :filter-query="batchFilterQuery" :project-id="contextProjectId" :project-name="contextProjectName" :processing-mode="contextProcessingMode" :context-loading="contextLoading" :context-error="contextError" :batch-id="activeBatchId" :disabled="busy||loading||packageState==='archived'" @close="batchDialog=false" @batch="setBatchId" @refresh="loadPackages"/>
 <LibraryPackageCreateDialog v-model="packageDialog" @submitted="importSubmitted"/>
 <v-dialog v-model="metadataDialog" max-width="600"><LibraryPackageSettings v-if="metadataDialog&&selected" :package-id="selected.id" @close="metadataDialog=false" @saved="refreshAll"/></v-dialog>
 <v-dialog v-model="processingDialog" max-width="900"><LibraryProcessingSettings v-if="processingDialog" @close="processingDialog=false" @saved="actionMessage='共用处理设置已保存，之后派发的新任务使用此配置。'"/></v-dialog>
 <v-dialog v-model="archiveDialog" max-width="480"><v-card><v-card-title>归档材料包</v-card-title><v-card-text><p class="text-sm text-muted">将「{{ selected?.name }}」从活动列表隐藏（保留原件与历史），可在“已归档”中恢复。</p></v-card-text><v-card-actions><v-spacer/><v-btn :disabled="busy" @click="archiveDialog=false">取消</v-btn><v-btn color="error" variant="flat" :loading="busy" :disabled="!selected" @click="archivePackage">归档</v-btn></v-card-actions></v-card></v-dialog>
 </template>
</Column></template>
