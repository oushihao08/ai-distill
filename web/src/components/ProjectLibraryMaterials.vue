<!--
职责：管理期次材料加载准入策略、单包与【材料包组合】加载关系，并按本期设置从已选快照创建单包或组合题目。
关键入口：`refresh()` 读取本期材料汇总与准入策略，展开时读取单包/组合包加载关系和使用记录；候选、版本、历史均在弹窗或交互中按需读取。
使用场景：由 ProjectDetail.vue 挂载；不在这里处理原件、入库或脱敏任务，未满足准入门槛的候选提供带 `?projectId=` 跳转处理入口避免操作死锁。
-->
<script setup lang="ts">
import {api,apiPostIntent} from '../api/client';
import DirectRawQuestionDialog from './DirectRawQuestionDialog.vue';
import {redactionProcessingMode,type MaterialProcessingMode} from '@shared/material-library';
import {formatMaterialLoadStageLabel,type EffectiveMaterialLoadPolicy,type MaterialLoadPolicyBlockReason} from '@shared/material-load-policy';
import {bundleQuestionLevel,type LoadedMaterialBundle,type MaterialBundleSummary} from '@shared/material-bundle';
import type {CreateLibraryQuestionRequest,MaterialLibraryPackageSummary,MaterialUseRecord} from '@shared/material-library';

interface RedactionChoice {redaction_template_id?:string|null;redaction_template_workflow?:string|null;id:string;output_digest:string;usable_for_question:boolean|string;created_at:string;revision_id:string;load_estimated_docx_pages?:number|null;load_eligible?:boolean|null}
interface RevisionChoice {id:string;state:'pending'|'ready';load_estimated_docx_pages?:number|null;load_eligible?:boolean|null;redactions:Omit<RedactionChoice,'revision_id'>[];jobs?:{kind:string;status:string}[]}
interface PackageRevisions {items:RevisionChoice[]}
interface LoadedPackage {policy_usable?:boolean;policy_block_reason?:MaterialLoadPolicyBlockReason|null;selected_version_usable?:boolean;load_estimated_docx_pages?:number|null;load_eligible?:boolean|null;selected_processing_mode?:MaterialProcessingMode;id:string;project_id:string;package_id:string;package_name:string;selected_revision_id:string|null;selected_redaction_id:string|null;current_revision_id:string|null;position:number;lock_version:number;removed_at:string|null;usage_status?:'in_use'|'submitted';use_lock_version?:number}
interface MaterialSummary {count:number;usable:number;inUse:number;submitted:number;bundleCount?:number}
interface CandidatePage {items:Candidate[];page:number;page_size:number;total_count:number}
type Candidate=MaterialLibraryPackageSummary&{used_in_project?:boolean;used_phase_name?:string;usage_status?:'in_use'|'submitted'};
type BundleCandidate=MaterialBundleSummary&{used_in_other_phase?:boolean;conflicting_member_count?:number};

const props=defineProps<{projectId:string;questionTags:string[];materialSourceMode:'redacted'|'original';materialProcessingMode:MaterialProcessingMode}>();
const emit=defineEmits<{refresh:[];loaded:[count:number,usable:number|null,summary?:{inUse:number;submitted:number}]}>();
const loaded=shallowRef<LoadedPackage[]>([]),loadedBundles=shallowRef<LoadedMaterialBundle[]>([]),materialUses=shallowRef<MaterialUseRecord[]>([]),tableExpanded=shallowRef(false);
const loadPolicy=shallowRef<EffectiveMaterialLoadPolicy>();
const activeLinks=computed(()=>loaded.value.filter(item=>!item.removed_at));
const removedLinks=computed(()=>loaded.value.filter(item=>!!item.removed_at));
const activeBundles=computed(()=>loadedBundles.value.filter(item=>!item.removed_at));
const removedBundles=computed(()=>loadedBundles.value.filter(item=>!!item.removed_at));
const useByPackage=computed(()=>Object.fromEntries(materialUses.value.map(item=>[item.package_id,item])));
const phasePage=shallowRef(1),phasePageSize=20;
const phasePageCount=computed(()=>Math.max(1,Math.ceil(activeLinks.value.length/phasePageSize)));
const visibleActiveLinks=computed(()=>activeLinks.value.slice((phasePage.value-1)*phasePageSize,phasePage.value*phasePageSize));
const summary=shallowRef<MaterialSummary>(),detailsLoading=shallowRef(false);
const redactionsByPackage=reactive<Record<string,{title:string;value:string}[]>>({});
const revisionsByPackage=reactive<Record<string,{title:string;value:string}[]>>({});
const loadedVersionIds=new Set<string>(),loadingVersionIds=new Set<string>();
const busy=shallowRef(false),error=shallowRef(''),notice=shallowRef('');

const policyDialog=shallowRef(false);
const policyForm=reactive({require_prepared:false,allow_bundle:false,min_estimated_pages:'' as string|number});
function openPolicyDialog(){
 const cur=loadPolicy.value;
 policyForm.require_prepared=Boolean(cur?.require_prepared);
 policyForm.allow_bundle=Boolean(cur?.allow_bundle);
 policyForm.min_estimated_pages=cur?.min_estimated_pages??'';
 error.value='';policyDialog.value=true;
}
async function savePolicy(){
 if(busy.value)return;
 busy.value=true;error.value='';notice.value='';
 const rawMin=String(policyForm.min_estimated_pages??'').trim();
 const minVal=rawMin===''?null:Number(rawMin);
 if(minVal!==null&&(!Number.isSafeInteger(minVal)||minVal<1)){error.value='最小估算页数须为正整数或留空';busy.value=false;return;}
 try{
  loadPolicy.value=await api<EffectiveMaterialLoadPolicy>(`/projects/${props.projectId}/material-load-policy`,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({require_prepared:policyForm.require_prepared,allow_bundle:policyForm.allow_bundle,min_estimated_pages:minVal})});
  policyDialog.value=false;notice.value='本期材料加载准入策略已更新';await refresh();
 }catch(cause){error.value=cause instanceof Error?cause.message:'保存准入策略失败';}
 finally{busy.value=false;}
}
async function resetPolicy(){
 if(busy.value)return;
 busy.value=true;error.value='';notice.value='';
 try{
  loadPolicy.value=await api<EffectiveMaterialLoadPolicy>(`/projects/${props.projectId}/material-load-policy`,{method:'DELETE'});
  policyDialog.value=false;notice.value='已恢复该项目默认准入策略';await refresh();
 }catch(cause){error.value=cause instanceof Error?cause.message:'恢复默认策略失败';}
 finally{busy.value=false;}
}

const loadDialog=shallowRef(false),candidateQuery=shallowRef(''),candidatePage=shallowRef(1),candidateTotal=shallowRef(0),candidates=shallowRef<Candidate[]>([]),candidateLoading=shallowRef(false);
const selectedPackageId=shallowRef(''),selectedRedactionId=shallowRef(''),selectedRevisionId=shallowRef(''),revisions=shallowRef<RevisionChoice[]>([]);
const candidateRedactions=computed<RedactionChoice[]>(()=>revisions.value.flatMap(revision=>revision.redactions.filter(item=>(item.usable_for_question===true||item.usable_for_question==='true')&&redactionProcessingMode(item)===props.materialProcessingMode).map(item=>({...item,revision_id:revision.id}))));
const candidatePageCount=computed(()=>Math.max(1,Math.ceil(candidateTotal.value/30)));
const selectedCandidate=computed(()=>candidates.value.find(item=>item.id===selectedPackageId.value));
const selectedRevisionEligibility=computed(()=>props.materialSourceMode==='redacted'&&selectedRedactionId.value?candidateRedactions.value.find(item=>item.id===selectedRedactionId.value):revisions.value.find(item=>item.id===selectedRevisionId.value));
function loadEligibilityLabel(value:{load_eligible?:boolean|null;load_estimated_docx_pages?:number|null}){
 return value.load_eligible===false?`≤10页提醒：合并 DOCX 估算约 ${value.load_estimated_docx_pages} 页`:value.load_eligible===true?`合并 DOCX 估算约 ${value.load_estimated_docx_pages} 页`:'页数待评估，加载时快速计算';
}
function blockReasonLabel(reason?:MaterialLoadPolicyBlockReason|null){
 if(reason==='preparation_required')return '需先完成材料整理（prepare）';
 if(reason==='redaction_required')return '需选择可用脱敏版本';
 if(reason==='mode_mismatch')return '处理方式与本期设置不一致';
 if(reason==='below_min_pages')return `低于本期最小页数门槛（${loadPolicy.value?.min_estimated_pages??''}页）`;
 if(reason==='bundle_disallowed')return '本期准入策略已禁用材料包组合';
 if(reason==='version_invalid')return '所选材料版本不可用';
 return '需处理或调整版本';
}

const bundleLoadDialog=shallowRef(false),bundleCandidates=shallowRef<BundleCandidate[]>([]),bundleCandidateQuery=shallowRef(''),bundleLoading=shallowRef(false),selectedBundleId=shallowRef('');
const bundleQuestionDialog=shallowRef(false),activeBundleLink=shallowRef<LoadedMaterialBundle|null>(null);

const questionDialog=shallowRef(false),questionLink=shallowRef<LoadedPackage|null>(null);
const directRawDialog=shallowRef(false);
const previewLink=shallowRef<LoadedPackage|null>(null);
const questionForm=reactive({title:'',scenario:'',role_perspective:'',authoring_direction:'',target_level:'' as ''|'L2'|'L3'|'L4'|'L5',question_tags:[] as string[]});
function levelFromPackageName(name:string):''|'L2'|'L3'|'L4'|'L5'{const level=/(?:^|[-_\s])(L[2-5])(?=$|[-_\s])/i.exec(name)?.[1]?.toUpperCase();return level==='L2'||level==='L3'||level==='L4'||level==='L5'?level:'';}
const questionPackageLevel=computed(()=>questionLink.value?levelFromPackageName(questionLink.value.package_name):'');

let candidateRequestVersion=0,refreshVersion=0;
let refreshController:AbortController|undefined,disposed=false;
async function refresh(){
 const version=++refreshVersion,projectId=props.projectId;
 refreshController?.abort();const controller=new AbortController();refreshController=controller;
 const current=()=>!disposed&&!controller.signal.aborted&&version===refreshVersion&&projectId===props.projectId;
 const base=`/projects/${projectId}`,options={signal:controller.signal};
 error.value='';
 detailsLoading.value=tableExpanded.value;
 try{
  await Promise.all([
   api<EffectiveMaterialLoadPolicy>(`${base}/material-load-policy`,options).then(pol=>{if(current())loadPolicy.value=pol;}).catch(()=>undefined),
   api<MaterialSummary>(`${base}/loaded-materials/summary?processing_mode=${props.materialProcessingMode}`,options).then(result=>{
    if(!current())return;
    summary.value=result;
    emit('loaded',result.count+(result.bundleCount??0),result.usable,{inUse:result.inUse,submitted:result.submitted});
   }),
   tableExpanded.value?Promise.all([
    api<{items:LoadedPackage[]}>(`${base}/loaded-materials?include_removed=true`,options),
    api<{items:LoadedMaterialBundle[]}>(`${base}/loaded-bundles?include_removed=true`,options).catch(()=>({items:[] as LoadedMaterialBundle[]})),
    api<{items:MaterialUseRecord[]}>(`${base}/material-uses`,options),
   ]).then(([projectMaterials,projectBundles,uses])=>{
    if(!current())return;
    materialUses.value=uses.items;loadedVersionIds.clear();
    loaded.value=projectMaterials.items;
    loadedBundles.value=projectBundles.items;
    if(phasePage.value>phasePageCount.value)phasePage.value=phasePageCount.value;
    for(const link of loaded.value)if(link.selected_redaction_id&&!redactionsByPackage[link.package_id])redactionsByPackage[link.package_id]=[{title:'当前选用的脱敏版本',value:link.selected_redaction_id}];
   }).finally(()=>{if(current())detailsLoading.value=false;}):undefined,
  ]);
 }catch(cause){if(current())error.value=cause instanceof Error?cause.message:'本期材料加载失败';}
}
function toggleTable(){
 tableExpanded.value=!tableExpanded.value;
 if(tableExpanded.value)void refresh();
}

async function loadCandidates(){
 const requestVersion=++candidateRequestVersion,page=candidatePage.value,query=candidateQuery.value.trim();candidateLoading.value=true;
 const prepParam=loadPolicy.value?.require_prepared?'&preparation_state=ready':'';
 const srcParam=props.materialSourceMode==='original'?'original':'redacted';
 try{
  const result=await api<CandidatePage>(`/projects/${props.projectId}/material-candidates?q=${encodeURIComponent(query)}&page=${page}&page_size=30&source_mode=${srcParam}${prepParam}`);
  if(requestVersion!==candidateRequestVersion||page!==candidatePage.value||query!==candidateQuery.value.trim())return;
  candidates.value=result.items;candidateTotal.value=result.total_count;
  if(selectedPackageId.value&&!candidates.value.some(item=>item.id===selectedPackageId.value)){selectedPackageId.value='';selectedRedactionId.value='';selectedRevisionId.value='';revisions.value=[];}
 }catch(cause){if(requestVersion===candidateRequestVersion)error.value=cause instanceof Error?cause.message:'读取可用材料失败';}
 finally{if(requestVersion===candidateRequestVersion)candidateLoading.value=false;}
}
function openLoadDialog(){error.value='';notice.value='';loadDialog.value=true;candidatePage.value=1;void loadCandidates();}
let searchTimer:ReturnType<typeof setTimeout>|undefined;
watch(candidateQuery,()=>{candidatePage.value=1;if(!loadDialog.value)return;if(searchTimer)clearTimeout(searchTimer);searchTimer=setTimeout(()=>void loadCandidates(),250);});
watch(candidatePage,()=>{if(loadDialog.value)void loadCandidates();});
watch(loadDialog,open=>{if(!open){selectedPackageId.value='';selectedRedactionId.value='';selectedRevisionId.value='';revisions.value=[];}});
async function inspectCandidate(packageId:string){
 selectedPackageId.value=packageId;selectedRedactionId.value='';selectedRevisionId.value='';revisions.value=[];if(!packageId)return;
 try{const result=await api<PackageRevisions>(`/material-library/packages/${packageId}/revisions`);if(selectedPackageId.value!==packageId)return;revisions.value=result.items;selectedRedactionId.value=candidateRedactions.value[0]?.id??'';if(props.materialSourceMode==='original')selectedRevisionId.value=result.items.find(revision=>revision.state==='ready'&&revision.jobs?.some((job:any)=>job.kind==='extract'&&job.status==='succeeded'))?.id??'';}
 catch(cause){error.value=cause instanceof Error?cause.message:'读取材料版本失败';}
}
async function inspectLoadedPackage(packageId:string){
 if(loadedVersionIds.has(packageId)||loadingVersionIds.has(packageId))return;
 loadingVersionIds.add(packageId);
 try{const result=await api<PackageRevisions>(`/material-library/packages/${packageId}/revisions`);redactionsByPackage[packageId]=result.items.flatMap(revision=>revision.redactions.filter(item=>(item.usable_for_question===true||item.usable_for_question==='true')&&redactionProcessingMode(item)===props.materialProcessingMode).map(item=>({title:`${revision.id.slice(0,8)} · ${new Date(item.created_at).toLocaleString()}`,value:item.id})));revisionsByPackage[packageId]=result.items.filter(revision=>revision.state==='ready'&&revision.jobs?.some(job=>job.kind==='extract'&&job.status==='succeeded')).map(revision=>({title:`${revision.id.slice(0,8)} · 提取完成`,value:revision.id}));loadedVersionIds.add(packageId);}
 catch(cause){error.value=cause instanceof Error?cause.message:`读取${props.materialSourceMode==='original'?'提取':'脱敏'}版本失败`;}
 finally{loadingVersionIds.delete(packageId);}
}
async function loadPackage(){
 const needsRedaction=props.materialSourceMode==='redacted';
 if(!selectedPackageId.value||(needsRedaction?!selectedRedactionId.value:!selectedRevisionId.value)||busy.value)return;
 busy.value=true;error.value='';notice.value='';
 try{await api(`/projects/${props.projectId}/loaded-materials`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(needsRedaction?{package_id:selectedPackageId.value,redaction_id:selectedRedactionId.value}:{package_id:selectedPackageId.value,revision_id:selectedRevisionId.value})});notice.value='材料包已通过准入校验并加载到本期';loadDialog.value=false;await refresh();}
 catch(cause){error.value=cause instanceof Error?cause.message:'加载材料包失败';}
 finally{busy.value=false;}
}

async function loadBundleCandidates(){
 bundleLoading.value=true;
 try{
  const res=await api<{items:BundleCandidate[]}>(`/material-library/bundles?q=${encodeURIComponent(bundleCandidateQuery.value.trim())}&material_mode=${props.materialSourceMode}&usage_project_id=${props.projectId}&page=1&page_size=50`);
  bundleCandidates.value=res.items.filter(item=>item.source_revision_id);
 }catch(cause){error.value=cause instanceof Error?cause.message:'读取材料包组合失败';}
 finally{bundleLoading.value=false;}
}
function openBundleLoadDialog(){error.value='';notice.value='';selectedBundleId.value='';bundleLoadDialog.value=true;void loadBundleCandidates();}
async function confirmLoadBundle(){
 if(!selectedBundleId.value||busy.value)return;
 busy.value=true;error.value='';notice.value='';
 try{
  await api(`/projects/${props.projectId}/loaded-bundles`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({bundle_id:selectedBundleId.value})});
  bundleLoadDialog.value=false;tableExpanded.value=true;notice.value='【材料包组合】已加载到本期并锁定全部成员包永久占用';await refresh();
 }catch(cause){error.value=cause instanceof Error?cause.message:'加载材料包组合失败';}
 finally{busy.value=false;}
}
async function removeBundle(item:LoadedMaterialBundle){
 if(busy.value)return;busy.value=true;error.value='';notice.value='';
 try{await api(`/projects/${props.projectId}/loaded-bundles/${item.id}`,{method:'DELETE',headers:{'If-Match':String(item.lock_version)}});notice.value='已移除材料包组合引用；成员包使用记录保留';await refresh();}
 catch(cause){error.value=cause instanceof Error?cause.message:'移除组合引用失败';}
 finally{busy.value=false;}
}
async function restoreBundle(item:LoadedMaterialBundle){
 if(busy.value)return;busy.value=true;error.value='';notice.value='';
 try{await api(`/projects/${props.projectId}/loaded-bundles/${item.id}/restore`,{method:'POST',headers:{'If-Match':String(item.lock_version)}});notice.value='已恢复材料包组合引用';await refresh();}
 catch(cause){error.value=cause instanceof Error?cause.message:'恢复组合引用失败';}
 finally{busy.value=false;}
}
function openBundleQuestionDialog(item:LoadedMaterialBundle){
 if(!item.policy_usable||item.usage_status==='submitted')return;
 activeBundleLink.value=item;
 const targetLevel=bundleQuestionLevel(item.blueprint?.target_level);
 Object.assign(questionForm,{
  title:'',authoring_direction:'',question_tags:[],
  scenario:item.selected_redaction_id?'':item.blueprint?.business_scenario??'',
  role_perspective:item.selected_redaction_id?'':item.blueprint?.unifying_role??'',
  target_level:targetLevel??(item.selected_redaction_id?'':levelFromPackageName(item.bundle_name)),
 });
 error.value='';bundleQuestionDialog.value=true;
}
async function createBundleQuestion(){
 const link=activeBundleLink.value,title=questionForm.title.trim();
 if(!link||!title||busy.value)return;
 busy.value=true;error.value='';notice.value='';
 try{
  await apiPostIntent(`/projects/${props.projectId}/loaded-bundles/${link.id}/questions`,{
   expected_link_version:link.lock_version,title,
   ...(questionForm.scenario.trim()?{scenario:questionForm.scenario.trim()}:{}),
   ...(questionForm.role_perspective.trim()?{role_perspective:questionForm.role_perspective.trim()}:{}),
   ...(questionForm.authoring_direction.trim()?{authoring_direction:questionForm.authoring_direction.trim()}:{}),
   ...(questionForm.target_level?{target_level:questionForm.target_level}:{}),
   question_tags:[...questionForm.question_tags],
  });
  bundleQuestionDialog.value=false;
  notice.value=`已从材料包组合「${link.bundle_name}」创建题目（出题时将自动注入组合感知契约与 ${link.member_count} 份独立附件）`;
  emit('refresh');await refresh();
 }catch(cause){error.value=cause instanceof Error?cause.message:'从材料包组合创建题目失败';}
 finally{busy.value=false;}
}

async function chooseRedaction(link:LoadedPackage,redactionId:string){
 if(!redactionId||busy.value)return;
 busy.value=true;error.value='';notice.value='';
 try{await api(`/projects/${props.projectId}/loaded-materials/${link.id}`,{method:'PATCH',headers:{'Content-Type':'application/json','If-Match':String(link.lock_version)},body:JSON.stringify({redaction_id:redactionId})});notice.value='本期已切换脱敏版本；已创建题目的材料快照不变';await refresh();}
 catch(cause){error.value=cause instanceof Error?cause.message:'切换材料版本失败';}
 finally{busy.value=false;}
}
async function chooseRevision(link:LoadedPackage,revisionId:string){
 if(!revisionId||busy.value)return;busy.value=true;error.value='';notice.value='';
 try{await api(`/projects/${props.projectId}/loaded-materials/${link.id}`,{method:'PATCH',headers:{'Content-Type':'application/json','If-Match':String(link.lock_version)},body:JSON.stringify({revision_id:revisionId})});notice.value='本期切换到未脱敏提取版本；已创建题目的材料快照不变';await refresh();}
 catch(cause){error.value=cause instanceof Error?cause.message:'切换材料版本失败';}
 finally{busy.value=false;}
}
async function removePackage(link:LoadedPackage){
 if(busy.value)return;busy.value=true;error.value='';notice.value='';
 try{await api(`/projects/${props.projectId}/loaded-materials/${link.id}`,{method:'DELETE',headers:{'If-Match':String(link.lock_version)}});notice.value='本期引用已移除；主项目材料使用记录保留';await refresh();}
 catch(cause){error.value=cause instanceof Error?cause.message:'移除材料引用失败';}
 finally{busy.value=false;}
}
async function restorePackage(link:LoadedPackage){
 if(busy.value)return;busy.value=true;error.value='';notice.value='';
 try{await api(`/projects/${props.projectId}/loaded-materials/${link.id}/restore`,{method:'POST',headers:{'If-Match':String(link.lock_version)}});notice.value='已恢复本期原材料引用';await refresh();}
 catch(cause){error.value=cause instanceof Error?cause.message:'恢复材料引用失败';}
 finally{busy.value=false;}
}
function canCreateQuestion(link:LoadedPackage){return link.usage_status!=='submitted'&&link.policy_usable!==false&&link.selected_processing_mode===props.materialProcessingMode&&(props.materialSourceMode==='original'?!!link.selected_revision_id:!!link.selected_redaction_id);}
function openQuestionDialog(link:LoadedPackage){
 if(!canCreateQuestion(link))return;
 questionLink.value=link;Object.assign(questionForm,{title:'',scenario:'',role_perspective:'',authoring_direction:'',target_level:levelFromPackageName(link.package_name),question_tags:[]});error.value='';questionDialog.value=true;
}
async function createQuestion(){
 const link=questionLink.value,title=questionForm.title.trim();if(!link||!title||!canCreateQuestion(link)||busy.value)return;
 const body:Omit<CreateLibraryQuestionRequest,'request_key'>={...(props.materialSourceMode==='original'?{revision_id:link.selected_revision_id!}:{redaction_id:link.selected_redaction_id!}),expected_link_version:link.lock_version,title,
  ...(questionForm.scenario.trim()?{scenario:questionForm.scenario.trim()}:{}),...(questionForm.role_perspective.trim()?{role_perspective:questionForm.role_perspective.trim()}:{}),
  ...(questionForm.authoring_direction.trim()?{authoring_direction:questionForm.authoring_direction.trim()}:{}),...(questionForm.target_level?{target_level:questionForm.target_level}:{}),question_tags:[...questionForm.question_tags]};
 busy.value=true;error.value='';notice.value='';
 try{await apiPostIntent(`/projects/${props.projectId}/loaded-materials/${link.id}/questions`,body);questionDialog.value=false;notice.value=`已从“${link.package_name}”创建题目，题目保存独立材料快照`;emit('refresh');await refresh();}
 catch(cause){error.value=cause instanceof Error?cause.message:'从材料包创建题目失败';}
 finally{busy.value=false;}
}
async function onDirectRawCreated(payload:{id:string;autoAuthored:boolean;title:string}){
 notice.value=payload.autoAuthored?`已从原件包创建「${payload.title}」并加入出题队列`:`已从原件包创建题目「${payload.title}」`;
 emit('refresh');
 await refresh();
}
watch(()=>props.materialProcessingMode,()=>{loadedVersionIds.clear();for(const key of Object.keys(redactionsByPackage))delete redactionsByPackage[key];void refresh();});
watch(()=>props.projectId,()=>{phasePage.value=1;summary.value=undefined;loaded.value=[];loadedBundles.value=[];materialUses.value=[];tableExpanded.value=false;void refresh();},{immediate:true});
onBeforeUnmount(()=>{disposed=true;refreshVersion++;refreshController?.abort();if(searchTimer)clearTimeout(searchTimer);});
</script>

<template><section class="surface-card p-16"><Column :gap="14">
 <Row x="between" wrap y="center" :gap="8">
  <Column :gap="4">
   <h2 class="section-title">本期材料</h2>
   <Row v-if="loadPolicy" wrap y="center" :gap="6" class="text-xs text-muted">
    <span>加载准入：{{ formatMaterialLoadStageLabel(loadPolicy.effective_required_stage) }}</span>
    <span>·</span>
    <span>材料包组合：{{ loadPolicy.allow_bundle?'允许':'禁用' }}</span>
    <span v-if="loadPolicy.min_estimated_pages">· 单包最少 {{ loadPolicy.min_estimated_pages }} 页</span>
    <v-btn size="x-small" variant="text" color="primary" @click="openPolicyDialog">准入规则设置</v-btn>
   </Row>
  </Column>
  <Row wrap :gap="8">
   <v-btn size="small" variant="tonal" @click="toggleTable">{{ tableExpanded?'收起材料表':'展开材料表' }}</v-btn>
   <v-btn size="small" variant="outlined" :loading="busy" @click="refresh">刷新</v-btn>
   <v-btn size="small" color="secondary" variant="tonal" @click="directRawDialog=true">原件包直接出题</v-btn>
   <v-btn v-if="loadPolicy?.allow_bundle" size="small" color="secondary" variant="outlined" @click="openBundleLoadDialog">加载材料包组合</v-btn>
   <v-btn size="small" color="primary" @click="openLoadDialog">加载材料包</v-btn>
  </Row>
 </Row>
 <v-alert v-if="error" type="error" density="compact" role="alert">{{ error }}</v-alert><v-alert v-if="notice" type="success" density="compact" role="status">{{ notice }}</v-alert>
 <Row v-if="summary" wrap y="center" :gap="8" class="text-sm"><v-chip size="small" variant="tonal">单包 {{ summary.count }}</v-chip><v-chip v-if="summary.bundleCount||loadPolicy?.allow_bundle" size="small" color="secondary" variant="tonal">材料包组合 {{ summary.bundleCount??0 }}</v-chip><v-chip size="small" color="secondary" variant="tonal">满足本期准入 {{ summary.usable }}</v-chip><v-chip size="small" color="primary" variant="tonal">使用中 {{ summary.inUse }}</v-chip><v-chip size="small" color="success" variant="tonal">已提交 {{ summary.submitted }}</v-chip></Row>
 <p v-else-if="!error" class="text-sm text-muted">正在读取材料汇总…</p>
 <p v-if="tableExpanded && detailsLoading && !loaded.length && !loadedBundles.length" class="text-sm text-muted">正在读取材料明细…</p>

 <Column v-if="tableExpanded && activeBundles.length" :gap="8" class="w-full overflow-x-auto">
  <h3 class="text-sm font-semibold">已加载【材料包组合】（{{ activeBundles.length }}）</h3>
  <v-table density="comfortable" class="min-w-1000px" aria-label="本期已加载材料包组合">
   <thead><tr><th scope="col">材料包组合</th><th scope="col">成员材料包（永久占用）</th><th scope="col">统筹蓝图 / 模板</th><th scope="col">题目操作</th><th scope="col">引用操作</th></tr></thead>
   <tbody>
    <tr v-for="bLink in activeBundles" :key="bLink.id">
     <td class="min-w-220"><Column :gap="4"><RouterLink :to="{path:'/materials',query:{view:'bundles',bundle:bLink.bundle_id}}" class="link-text font-medium">{{ bLink.bundle_name }}</RouterLink><span v-if="bLink.selected_redaction_id" class="text-xs text-muted">整包化名 {{ bLink.selected_redaction_id.slice(0,8) }}</span><span class="text-xs text-muted">{{ bLink.member_count }} 个成员包 · 合计约 {{ bLink.estimated_page_count??'?' }} 页</span><span v-if="!bLink.policy_usable" class="text-xs text-danger">{{ blockReasonLabel(bLink.policy_block_reason as any) }}</span></Column></td>
     <td class="min-w-260"><Column :gap="2"><Row v-for="m in bLink.members" :key="m.package_id" wrap y="center" :gap="6" class="text-xs"><RouterLink :to="{path:`/materials/${m.package_id}`,query:{projectId:props.projectId}}" class="link-text">附件{{ m.position }}：{{ m.package_name }}</RouterLink><span class="text-muted">（{{ m.usage_status==='submitted'?'已提交':'使用中' }}）</span></Row></Column></td>
     <td class="min-w-220 text-xs text-muted"><Column :gap="2"><span>模板：{{ bLink.template_key }}</span><span v-if="bLink.blueprint?.unifying_role">统筹角色：{{ bLink.blueprint.unifying_role }}</span><span v-if="bLink.blueprint?.shared_constraint" class="line-clamp-2">共享约束：{{ bLink.blueprint.shared_constraint }}</span></Column></td>
     <td><v-btn size="small" color="primary" variant="outlined" :disabled="busy||!bLink.policy_usable||bLink.usage_status==='submitted'" @click="openBundleQuestionDialog(bLink)">创建组合题目</v-btn></td>
     <td><v-btn size="small" color="error" variant="text" :disabled="busy" @click="removeBundle(bLink)">移除引用</v-btn></td>
    </tr>
   </tbody>
  </v-table>
 </Column>

 <p v-if="tableExpanded && !detailsLoading && !error && !activeLinks.length && !activeBundles.length" class="text-sm text-muted">本期尚未加载材料包或材料包组合。</p>
 <Column v-if="tableExpanded && activeLinks.length" class="w-full overflow-x-auto" :gap="0"><v-table density="comfortable" class="min-w-1000px" aria-label="本期已加载材料包"><thead><tr><th scope="col">材料包</th><th scope="col">主项目状态</th><th scope="col">本期材料版本</th><th scope="col">题目设置</th><th scope="col">操作</th></tr></thead><tbody>
  <tr v-for="link in visibleActiveLinks" :key="link.id"><td class="min-w-220"><Column :gap="4"><Row wrap y="center" :gap="6"><RouterLink :to="{path:`/materials/${link.package_id}`,query:{projectId:props.projectId}}" class="link-text font-medium">{{ link.package_name }} · 材料详情</RouterLink><v-chip v-if="link.load_eligible===false" size="x-small" color="warning" variant="tonal">≤10页（约 {{ link.load_estimated_docx_pages }} 页）</v-chip></Row><span class="text-xs text-muted">版本 {{ link.selected_revision_id?.slice(0,8)??'未选择' }}</span><span class="text-xs" :class="link.policy_usable===false?'text-danger':'text-muted'">{{ link.policy_usable===false?blockReasonLabel(link.policy_block_reason):link.selected_version_usable===undefined?'可用状态未核实':link.selected_version_usable&&link.selected_processing_mode===props.materialProcessingMode?'满足本期准入可用':'需处理或调整版本' }}</span></Column></td>
   <td class="min-w-180"><MaterialUsePanel v-if="useByPackage[link.package_id]" :project-id="projectId" :item="useByPackage[link.package_id]!" @updated="refresh"/><v-chip v-else color="primary">使用中</v-chip></td>
   <td class="min-w-230"><v-select v-if="props.materialSourceMode==='original'" :model-value="link.selected_revision_id" :items="revisionsByPackage[link.package_id]??(link.selected_revision_id?[{title:`当前版本 ${link.selected_revision_id.slice(0,8)}`,value:link.selected_revision_id}]:[])" label="未脱敏提取版本" item-title="title" item-value="value" density="compact" hide-details :disabled="busy||link.usage_status==='submitted'" @update:menu="open=>{if(open)void inspectLoadedPackage(link.package_id)}" @update:model-value="id=>chooseRevision(link,id)"/><v-select v-else :model-value="link.selected_redaction_id" :items="redactionsByPackage[link.package_id]??[]" label="脱敏版本" item-title="title" item-value="value" density="compact" hide-details :disabled="busy||link.usage_status==='submitted'" @update:menu="open=>{if(open)void inspectLoadedPackage(link.package_id)}" @update:model-value="id=>chooseRedaction(link,id)"/><v-btn v-if="link.selected_revision_id&&link.selected_redaction_id" size="small" variant="text" @click="previewLink=link">查看全部脱敏附件</v-btn></td>
   <td><v-btn v-if="props.materialProcessingMode!=='original'||link.policy_block_reason==='preparation_required'" size="small" variant="text" :to="{path:`/materials/${link.package_id}`,query:{projectId:props.projectId}}">{{ link.policy_block_reason==='preparation_required'?'去整理材料':'处理材料' }}</v-btn><v-btn v-if="props.materialSourceMode==='original'&&link.selected_redaction_id&&link.selected_revision_id" size="small" variant="text" @click="chooseRevision(link,link.selected_revision_id)">使用原文</v-btn><v-btn size="small" variant="outlined" :disabled="busy||!canCreateQuestion(link)" @click="openQuestionDialog(link)">创建题目</v-btn></td>
   <td><v-btn size="small" color="error" variant="text" :disabled="busy" @click="removePackage(link)">移除引用</v-btn></td></tr>
 </tbody></v-table><Row v-if="phasePageCount>1" wrap x="between" y="center" class="px-12 py-8"><span class="text-xs text-muted">第 {{ phasePage }} / {{ phasePageCount }} 页，每页最多 {{ phasePageSize }} 条</span><v-pagination v-model="phasePage" :length="phasePageCount" :total-visible="5" density="compact" aria-label="本期材料分页"/></Row></Column>

 <details v-if="tableExpanded && (removedLinks.length || removedBundles.length)"><summary class="text-sm text-muted cursor-pointer">已移除的本期引用（单包 {{ removedLinks.length }} / 组合 {{ removedBundles.length }}）</summary><v-table density="compact" class="min-w-700"><thead><tr><th scope="col">材料来源</th><th scope="col">提交状态</th><th scope="col">操作</th></tr></thead><tbody>
  <tr v-for="bLink in removedBundles" :key="`b-${bLink.id}`"><td><span class="font-medium">组合 · {{ bLink.bundle_name }}</span></td><td><span class="text-muted">{{ bLink.usage_status==='submitted'?'已提交':'使用中' }}</span></td><td><v-btn size="small" variant="text" :disabled="busy" @click="restoreBundle(bLink)">恢复组合引用</v-btn></td></tr>
  <tr v-for="link in removedLinks" :key="link.id"><td><Row wrap y="center" :gap="6"><RouterLink :to="{path:`/materials/${link.package_id}`,query:{projectId:props.projectId}}" class="link-text">{{ link.package_name }}</RouterLink><v-chip v-if="link.load_eligible===false" size="x-small" color="warning" variant="tonal">≤10页（约 {{ link.load_estimated_docx_pages }} 页）</v-chip></Row></td><td><MaterialUsePanel v-if="useByPackage[link.package_id]" :project-id="projectId" :item="useByPackage[link.package_id]!" @updated="refresh"/><span v-else class="text-muted">使用中</span></td><td><v-btn size="small" variant="text" :disabled="busy" @click="restorePackage(link)">恢复引用</v-btn></td></tr>
 </tbody></v-table></details>

 <v-dialog v-model="policyDialog" max-width="560"><Column class="surface-card p-20" :gap="14">
  <Row x="between" y="center"><h2 class="section-title">项目材料加载准入规则</h2><v-btn icon="$close" variant="text" aria-label="关闭" @click="policyDialog=false"/></Row>
  <p class="text-xs text-muted">当前步骤4材料模式：{{ props.materialSourceMode==='original'?'提取原文（original）':'Agent化名脱敏（aliases）' }}。开启“必须完成材料整理”后，未完成整理的包将被拦截加载。</p>
  <v-checkbox v-model="policyForm.require_prepared" label="必须完成材料整理（prepare）才允许加载并建题（如豆包高经）" hide-details density="compact"/>
  <v-checkbox v-model="policyForm.allow_bundle" :disabled="loadPolicy?.project_key==='Work法律全场景'||loadPolicy?.project_key==='ALE专家出题'" label="允许加载并使用【材料包组合】出题（如初牛 / ALE）" hide-details density="compact"/>
  <v-text-field v-model="policyForm.min_estimated_pages" label="单包最小估算页数门槛（留空表示不硬拦低页数单包）" type="number" hide-details/>
  <v-alert v-if="error" type="error" density="compact">{{ error }}</v-alert>
  <Row x="between" y="center" :gap="8">
   <v-btn variant="text" :disabled="busy||loadPolicy?.source==='default'" @click="resetPolicy">恢复主项目默认</v-btn>
   <Row :gap="8"><v-btn @click="policyDialog=false">取消</v-btn><v-btn color="primary" :loading="busy" @click="savePolicy">保存规则</v-btn></Row>
  </Row>
 </Column></v-dialog>

 <v-dialog v-model="loadDialog" max-width="980" scrollable><Column class="surface-card p-20" :gap="14"><Row x="between" y="center" :gap="8"><Column :gap="4"><h2 class="section-title">加载全局材料包</h2><p class="text-xs text-muted">本期准入门槛：{{ loadPolicy?formatMaterialLoadStageLabel(loadPolicy.effective_required_stage):'按本期设置校验' }}；尚未处理完成的材料包可点击“去材料库处理”完成对应环节后再加载。</p></Column><v-btn icon="$close" variant="text" aria-label="关闭" @click="loadDialog=false"/></Row>
  <v-text-field v-model="candidateQuery" label="搜索材料包" placeholder="输入材料名称" prepend-inner-icon="$search" hide-details clearable @keyup.enter="loadCandidates"/>
  <p v-if="candidateLoading" class="text-sm text-muted" role="status">正在读取满足准入条件的候选…</p><p v-else-if="!candidates.length" class="text-sm text-muted">当前没有满足本期准入门槛的候选材料包；请前往全局材料库完成提取/脱敏{{ loadPolicy?.require_prepared?'/整理':'' }}后再加载。</p>
  <v-table v-else density="compact"><thead><tr><th scope="col">材料包</th><th scope="col">可用版本</th><th scope="col">当前版本估算页数</th><th scope="col">主项目使用状态</th><th scope="col">操作</th></tr></thead><tbody><tr v-for="item in candidates" :key="item.id"><td><RouterLink :to="{path:`/materials/${item.id}`,query:{projectId:props.projectId}}" class="link-text">{{ item.name }}</RouterLink></td><td>{{ props.materialSourceMode==='original'?(item.available_extraction_count??0):item.available_redaction_count }}</td><td><Row wrap y="center" :gap="6"><span>{{ loadEligibilityLabel(item) }}</span><v-chip v-if="item.load_eligible===false" size="x-small" color="warning" variant="tonal">≤10页</v-chip></Row></td><td>{{ item.used_in_project?`${item.used_phase_name??'其他期次'} · ${item.usage_status==='submitted'?'已提交':'使用中'}`:'未使用' }}</td><td><Row :gap="6"><v-btn size="small" variant="text" :disabled="item.used_in_project" @click="inspectCandidate(item.id)">{{ selectedPackageId===item.id?'已选择':'选择' }}</v-btn><v-btn size="small" variant="text" color="secondary" :to="{path:`/materials/${item.id}`,query:{projectId:props.projectId}}">去材料库处理</v-btn></Row></td></tr></tbody></v-table>
  <v-pagination v-model="candidatePage" :length="candidatePageCount" :total-visible="5" :disabled="candidateLoading||candidatePageCount<=1" aria-label="材料候选分页"/>
  <v-select v-if="selectedCandidate&&props.materialSourceMode==='redacted'" v-model="selectedRedactionId" :items="candidateRedactions.map(item=>({title:`${item.revision_id.slice(0,8)} · ${new Date(item.created_at).toLocaleString()}`,value:item.id}))" label="选择可用脱敏版本" item-title="title" item-value="value" :loading="candidateLoading"/>
  <v-select v-if="selectedCandidate&&props.materialSourceMode==='original'" v-model="selectedRevisionId" :items="revisions.filter(revision=>revision.state==='ready'&&revision.jobs?.some((job:any)=>job.kind==='extract'&&job.status==='succeeded')).map(revision=>({title:`${revision.id.slice(0,8)} · 提取完成`,value:revision.id}))" label="选择已提取原文版本" item-title="title" item-value="value" :loading="candidateLoading"/>
  <p v-if="selectedRevisionEligibility" class="text-xs text-muted">所选版本：{{ loadEligibilityLabel(selectedRevisionEligibility) }}</p>
  <v-alert v-if="error" type="error" density="compact">{{ error }}</v-alert><Row x="end" :gap="8"><v-btn @click="loadDialog=false">取消</v-btn><v-btn color="primary" :loading="busy" :disabled="busy||!selectedPackageId||(props.materialSourceMode==='redacted'?!selectedRedactionId:!selectedRevisionId)||selectedCandidate?.used_in_project" @click="loadPackage">加载到本期</v-btn></Row>
 </Column></v-dialog>

 <v-dialog v-model="bundleLoadDialog" max-width="960" scrollable><Column class="surface-card p-20" :gap="14">
  <Row x="between" y="center"><Column :gap="4"><h2 class="section-title">加载【材料包组合】</h2><p class="text-xs text-muted">加载后自动锁定组合内全部成员包在本主项目下的永久使用资格；可通过 CLI <code>library bundle create</code> 或 <code>material-bundle-composer</code> Skill 让 Agent 自由构建新组合。</p></Column><v-btn icon="$close" variant="text" aria-label="关闭" @click="bundleLoadDialog=false"/></Row>
  <v-text-field v-model="bundleCandidateQuery" label="搜索材料包组合" placeholder="输入组合名称或说明" prepend-inner-icon="$search" hide-details clearable @keyup.enter="loadBundleCandidates"/>
  <p v-if="bundleLoading" class="text-sm text-muted">正在读取可用材料包组合…</p>
  <p v-else-if="!bundleCandidates.length" class="text-sm text-muted">暂无匹配本期模式的组合材料包。<RouterLink to="/materials?view=bundles" class="link-text">查看组合与整包脱敏状态</RouterLink></p>
  <v-table v-else density="compact"><thead><tr><th scope="col">组合名称</th><th scope="col">成员包数 / 总页数</th><th scope="col">统筹模板与角色</th><th scope="col">跨期冲突</th><th scope="col">操作</th></tr></thead><tbody>
   <tr v-for="b in bundleCandidates" :key="b.id">
    <td><Column :gap="2"><span class="font-medium">{{ b.name }}</span><span class="text-xs text-muted">{{ b.members.map(m=>m.package_name).join(' + ') }}</span></Column></td>
    <td>{{ b.member_count }} 包 · 约 {{ b.estimated_page_count??'?' }} 页</td>
    <td class="text-xs">{{ b.template_key }}{{ b.blueprint?.unifying_role?` · ${b.blueprint.unifying_role}`:'' }}</td>
    <td><span :class="b.used_in_other_phase?'text-danger text-xs':'text-muted text-xs'">{{ b.used_in_other_phase?`${b.conflicting_member_count} 个成员已在其他期次占用`:'可加载' }}</span></td>
    <td><v-btn size="small" variant="text" :disabled="b.used_in_other_phase" @click="selectedBundleId=b.id">{{ selectedBundleId===b.id?'已选择':'选择' }}</v-btn></td>
   </tr>
  </tbody></v-table>
  <v-alert v-if="error" type="error" density="compact">{{ error }}</v-alert>
  <Row x="end" :gap="8"><v-btn @click="bundleLoadDialog=false">取消</v-btn><v-btn color="primary" :loading="busy" :disabled="busy||!selectedBundleId" @click="confirmLoadBundle">加载组合到本期</v-btn></Row>
 </Column></v-dialog>

 <v-dialog v-model="bundleQuestionDialog" max-width="760" scrollable><v-form class="surface-card p-20 max-h-[85vh] overflow-y-auto" @submit.prevent="createBundleQuestion"><Column :gap="12">
  <Row x="between" y="center"><Column :gap="4"><h2 class="section-title">从【材料包组合】创建题目</h2><span class="text-xs text-muted">组合来源：{{ activeBundleLink?.bundle_name }}（{{ activeBundleLink?.member_count }} 份独立成员附件，出题时自动向 Agent 注入组合出题契约）</span></Column><v-btn icon="$close" variant="text" aria-label="关闭" @click="bundleQuestionDialog=false"/></Row>
  <v-text-field v-model="questionForm.title" label="题目名称" required maxlength="180"/>
  <v-text-field v-model="questionForm.scenario" label="上层统筹业务场景" placeholder="默认带入组合蓝图场景，可按需调整"/>
  <v-text-field v-model="questionForm.role_perspective" label="上层统筹岗位 / 视角" placeholder="默认带入组合蓝图统筹角色"/>
  <v-textarea v-model="questionForm.authoring_direction" label="具体出题方向与补充要求" placeholder="填写希望考察的跨卷耦合机制或专业软件要求" rows="3" auto-grow/>
  <Row stack-on-mobile :gap="12"><v-select v-model="questionForm.target_level" :items="['L2','L3','L4','L5']" label="难度等级" clearable/><v-select v-model="questionForm.question_tags" :items="questionTags" label="题目标签" multiple chips clearable/></Row>
  <v-alert v-if="error" type="error" density="compact">{{ error }}</v-alert>
  <Row x="end" :gap="8"><v-btn :disabled="busy" @click="bundleQuestionDialog=false">取消</v-btn><v-btn type="submit" color="primary" :loading="busy" :disabled="busy||!questionForm.title.trim()">创建组合题目</v-btn></Row>
 </Column></v-form></v-dialog>

 <v-dialog v-model="questionDialog" max-width="760" scrollable><v-form class="surface-card p-20 max-h-[85vh] overflow-y-auto" @submit.prevent="createQuestion"><Column :gap="12"><Row x="between" y="center" :gap="8"><Column :gap="4"><h2 class="section-title">创建题目</h2><Row wrap y="center" :gap="6"><span class="text-xs text-muted">来源：{{ questionLink?.package_name }}</span><v-chip v-if="questionLink?.load_eligible===false" size="x-small" color="warning" variant="tonal">≤10页（约 {{ questionLink.load_estimated_docx_pages }} 页）</v-chip></Row></Column><v-btn icon="$close" variant="text" aria-label="关闭" @click="questionDialog=false"/></Row>
  <v-text-field v-model="questionForm.title" label="题目名称" required maxlength="180"/>
  <v-text-field v-model="questionForm.scenario" label="出题场景" placeholder="按材料实际内容填写；没有可留空"/>
  <v-text-field v-model="questionForm.role_perspective" label="出题角色 / 视角" placeholder="按材料实际委托关系填写；没有可留空"/>
  <v-textarea v-model="questionForm.authoring_direction" label="出题方向" placeholder="填写希望考察的任务方向" rows="3" auto-grow/>
  <Row stack-on-mobile :gap="12"><v-select v-model="questionForm.target_level" :items="['L2','L3','L4','L5']" label="难度等级" clearable :disabled="Boolean(questionPackageLevel)" :hint="questionPackageLevel?`按材料包标题等级 ${questionPackageLevel} 创建`:''" :persistent-hint="Boolean(questionPackageLevel)"/><v-select v-model="questionForm.question_tags" :items="questionTags" label="题目标签" multiple chips clearable/></Row>
  <LibraryPreparationPanel v-if="questionDialog&&questionLink?.selected_revision_id" :package-id="questionLink.package_id" :revision-id="questionLink.selected_revision_id" :redaction-id="props.materialSourceMode==='original'?null:questionLink.selected_redaction_id" :project-id="projectId"/>
  <v-alert v-if="error" type="error" density="compact">{{ error }}</v-alert><Row x="end" :gap="8"><v-btn :disabled="busy" @click="questionDialog=false">取消</v-btn><v-btn type="submit" color="primary" :loading="busy" :disabled="busy||!questionForm.title.trim()">创建题目</v-btn></Row>
 </Column></v-form></v-dialog>
 <v-dialog :model-value="Boolean(previewLink)" max-width="1100" scrollable @update:model-value="open=>{if(!open)previewLink=null}"><LibraryMaterialPreview v-if="previewLink?.selected_revision_id&&previewLink.selected_redaction_id" :key="previewLink.selected_redaction_id" :revision-id="previewLink.selected_revision_id" :redaction-id="previewLink.selected_redaction_id" @close="previewLink=null"/></v-dialog>
 <DirectRawQuestionDialog v-model="directRawDialog" :project-id="projectId" :question-tags="questionTags" @created="onDirectRawCreated"/>
</Column></section></template>
