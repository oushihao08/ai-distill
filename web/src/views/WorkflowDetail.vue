<!--
职责：作为材料包或题目工作流路由，按身份编排步骤操作、材料包建题、附件、项目定制步骤与产物下载。
关键方法与用法：`intake()`、`redact()`、`author()`、`publish()` 等方法派发对应阶段，`addMaterial()`／`removeMaterial()` 管理附件，`clearGenerated()` 重置生成状态；路由参数 `id` 指定题目工作流。
-->

<script setup lang="ts">
import {usePageBreadcrumbs} from '../composables/usePageBreadcrumbs';
import { api } from '../api/client';
import { useResource } from '../composables/useResource';
import {workflowStepDisplay} from '../utils/workflow-status';
import { dateLabel, fileSize, numberedRubric } from '../utils/format';
import { statusLabels, type Attempt, type DeliveryPackageMeta, type ProjectSkillOption, type WorkflowDetail, type Step, type RedactionProgress } from '../types/api';
import WorkflowCustomSteps from '../components/WorkflowCustomSteps.vue';
import ReferenceFilesPreview from '../components/ReferenceFilesPreview.vue';
import WorkflowHookRecords from '../components/WorkflowHookRecords.vue';
import MaterialRecordsTable from '../components/MaterialRecordsTable.vue';
import MaterialPackageQuestionForm from '../components/MaterialPackageQuestionForm.vue';
import MaterialPackageQuestions from '../components/MaterialPackageQuestions.vue';
const route = useRoute();const router=useRouter();
const { data, error, loading, refresh } = useResource<WorkflowDetail>(`/workflows/${route.params.id}`);
usePageBreadcrumbs(()=>{const project=data.value?.project;return [{title:'出题项目',to:'/'},...(project?.project_group_id?[{title:project.parent_name||'主项目',to:`/project-groups/${project.project_group_id}`}]:[]),...(project?[{title:project.phase_name||project.name,to:`/projects/${project.id}`}]:[]),{title:data.value?.workflow.title||'题目详情'}];});
const submitting=shallowRef(false);
const exportingDocx=shallowRef(false);
const docxArchivePath=shallowRef('');
const clearOpen=shallowRef(false);
const withdrawArchiveOpen=shallowRef(false);
const questionView=shallowRef<'full'|'references'|null>(null);
const directionOpen=shallowRef(false);
const directionDraft=shallowRef('');
const scenarioDraft=shallowRef('');
const roleDraft=shallowRef('');
const archiveTaskId=shallowRef('');
const archiveOrg=shallowRef('');
const directionSaving=shallowRef(false);
const designChanged=computed(()=>directionDraft.value.trim()!==(data.value?.workflow.authoring_direction??'')||scenarioDraft.value.trim()!==(data.value?.workflow.scenario??'')||roleDraft.value.trim()!==(data.value?.workflow.role_perspective??''));
function editDirection(){directionDraft.value=data.value?.workflow.authoring_direction??'';scenarioDraft.value=data.value?.workflow.scenario??'';roleDraft.value=data.value?.workflow.role_perspective??'';directionOpen.value=true;}
async function saveDirection(){
 try{
  directionSaving.value=true;error.value='';
  await api(`/workflows/${route.params.id}/authoring-direction`,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({authoring_direction:directionDraft.value,scenario:scenarioDraft.value,role_perspective:roleDraft.value})});
  directionOpen.value=false;await refresh();
 }catch(cause){error.value=cause instanceof Error?cause.message:'保存出题设置失败';}
 finally{directionSaving.value=false;}
}
const materialPackage=computed(()=>data.value?.workflow.workflow_kind==='material_package');
const derivedQuestion=computed(()=>Boolean(data.value?.workflow.source_workflow_id));
const libraryQuestion=computed(()=>data.value?.question_material_origin?.kind==='library_v1');
const questionMaterialMode=computed(()=>data.value?.question_material_origin?.kind==='library_v1'?data.value.question_material_origin.material_mode:'redacted');
const questionMaterialModeLabel=computed(()=>questionMaterialMode.value==='original'?'原文':'脱敏');
const visibleSteps=computed(()=>data.value?.steps.filter(step=>![2,3,5,6,7,10].includes(step.ordinal)&&(materialPackage.value?[1,9].includes(step.ordinal):derivedQuestion.value?![1,2,9].includes(step.ordinal):true))??[]);
const authoredStep=computed(()=>visibleSteps.value.find(step=>step.ordinal===4));
const activeTask=computed(()=>data.value?.attempts.some(a=>![5,6,7,10].includes(a.ordinal)&&['waiting','running'].includes(a.status)));
const hasSucceededAuthoring=computed(()=>data.value?.attempts.some(attempt=>attempt.ordinal===4&&attempt.status==='succeeded')??false);
const visibleAttempts=computed(()=>[...(data.value?.attempts??[])].filter(attempt=>![5,6,7,10].includes(attempt.ordinal)).sort((a,b)=>Date.parse(b.started_at)-Date.parse(a.started_at)));
const sortedAttempts=visibleAttempts;
function materialScopeSelections(step:Step){
 const value=step.result?.material_scope_selection;
 if(!value||typeof value!=='object')return [];
 const primary=value as Record<string,unknown>;
 return [primary,...(Array.isArray(primary.additional_combinations)?primary.additional_combinations:[])].filter((item):item is Record<string,unknown>=>!!item&&typeof item==='object').map(selection=>({
  direction:typeof selection.direction==='string'?selection.direction:'',
  party:typeof selection.party==='string'?selection.party:'',
  scenes:Array.isArray(selection.scenes)?selection.scenes.filter((item):item is string=>typeof item==='string'):[],
  deliverables:Array.isArray(selection.deliverables)?selection.deliverables.filter((item):item is string=>typeof item==='string'):[],
 }));
}

const materialOpen=shallowRef(false);const deleting=shallowRef<{id:string;original_name:string}|null>(null);
const currentStep=computed(()=>visibleSteps.value.find(step=>!['succeeded','skipped'].includes(step.status)));
const currentStepLabel=computed(()=>{
 const step=currentStep.value;
 if(!step)return '全部完成';
 return workflowStepDisplay(data.value??undefined,step.ordinal).label;
});

function redactionProgressLabel(step:Step){
 const progress=step.result?.progress as Partial<RedactionProgress>|undefined;
 if(!progress||typeof progress.completed_fields!=='number'||typeof progress.total_fields!=='number')return '';
 const phases:Record<string,string>={planning:'计算批次',requesting:'处理中',saving:'保存进度',completed:'已完成',failed:'已停止'};
 const last=typeof progress.last_progress_at==='string'?dateLabel(progress.last_progress_at):'未知';
 return `${phases[progress.phase??'']??'处理中'} · 已完成 ${progress.completed_fields}/${progress.total_fields} 个字段 · 请求中 ${progress.active_requests??0} · 补做 ${progress.retry_count??0} 次 · 最近进度 ${last}`;
}
const stepStatus=(ordinal:number)=>visibleSteps.value.find(step=>step.ordinal===ordinal)?.status;
const canExportDocx=computed(()=>Boolean(data.value&&(libraryQuestion.value||data.value.steps.some(step=>step.ordinal===9&&step.status==='succeeded'))));
const currentRedactionAttempt=computed(()=>data.value?.attempts.filter(attempt=>attempt.ordinal===9).at(-1));
const currentDocxArtifacts=computed(()=>{if(!canExportDocx.value)return [];if(libraryQuestion.value){const expectedKind=questionMaterialMode.value==='original'?'original_docx':'redacted_docx';return [...(data.value?.artifacts.filter(artifact=>artifact.kind===expectedKind&&artifact.attempt_id===null)??[])].sort((a,b)=>(a.filename??'').localeCompare(b.filename??'','zh-CN',{numeric:true}));}const attempt=currentRedactionAttempt.value;if(!attempt||attempt.status!=='succeeded')return [];return [...(data.value?.artifacts.filter(artifact=>artifact.kind==='redacted_docx'&&artifact.attempt_id===attempt.id)??[])].sort((a,b)=>(a.filename??'').localeCompare(b.filename??'','zh-CN',{numeric:true}));});
type FeishuSyncReceipt={status?:string;stage?:string;attachment_format?:'docx'|'pdf';reason_code?:string;url?:string;verification?:{status?:string;checked_at?:string;fields?:string[];differences?:{field:string}[]}};
const feishuDraftReceipt=shallowRef<FeishuSyncReceipt|undefined>(undefined);
const syncingFeishu=shallowRef(false);
const feishuReceipt=computed(()=>(data.value?.steps.find(step=>step.ordinal===8)?.result?.feishu_sync as FeishuSyncReceipt|undefined)??feishuDraftReceipt.value);
const feishuIssues=computed(()=>[...new Set([...(feishuReceipt.value?.verification?.fields??[]),...(feishuReceipt.value?.verification?.differences??[]).map(item=>item.field)])].join('、'));
const archived=computed(()=>stepStatus(8)==='succeeded');
const projectSkills=shallowRef<ProjectSkillOption[]>([]);
const selectedSkillPath=shallowRef<string>('');
const deliveryMeta=shallowRef<DeliveryPackageMeta|null>(null);
let skillsLoadToken=0;
let deliveryMetaToken=0;
async function loadDeliveryMeta(workflowId:string){
 const token=++deliveryMetaToken;
 try{
  const result=await api<DeliveryPackageMeta>(`/workflows/${workflowId}/delivery-package/meta`);
  if(token===deliveryMetaToken)deliveryMeta.value=result;
 }catch{if(token===deliveryMetaToken)deliveryMeta.value=null;}
}
const latestAuthoringSkillPath=computed(()=>{
 const attempt=[...(data.value?.attempts??[])].filter(item=>item.ordinal===4).sort((a,b)=>Date.parse(b.started_at)-Date.parse(a.started_at))[0];
 const raw=attempt?.input&&typeof attempt.input==='object'&&'skill_path'in attempt.input?String((attempt.input as {skill_path?:unknown}).skill_path??''):'';
 return raw.replaceAll('\\','/').trim();
});
const latestAuthoringSkillLabel=computed(()=>{
 const raw=latestAuthoringSkillPath.value;
 if(!raw)return '';
 const matched=projectSkills.value.find(item=>item.path.replaceAll('\\','/')===raw||item.relative_path===raw||raw.endsWith('/'+item.relative_path));
 return matched?matched.label:(raw.split('/projects/').at(-1)?`projects/${raw.split('/projects/').at(-1)}`:raw);
});
async function loadProjectSkills(projectId:string){
 const token=++skillsLoadToken;
 try{
  const result=await api<{default_skill_path:string;items:ProjectSkillOption[]}>(`/projects/${projectId}/skills`);
  if(token!==skillsLoadToken)return;
  projectSkills.value=result.items??[];
  const last=latestAuthoringSkillPath.value;
  const matchedLast=last?projectSkills.value.find(item=>item.path.replaceAll('\\','/')===last||item.relative_path===last||last.endsWith('/'+item.relative_path)):undefined;
  if(!selectedSkillPath.value||!projectSkills.value.some(item=>item.relative_path===selectedSkillPath.value)){
   selectedSkillPath.value=matchedLast?.relative_path??result.default_skill_path??projectSkills.value[0]?.relative_path??'';
  }
 }catch{if(token===skillsLoadToken)projectSkills.value=[];}
}
watch(()=>data.value?.project.id,(projectId)=>{if(projectId)void loadProjectSkills(projectId);},{immediate:true});
watch(()=>[data.value?.workflow.id,stepStatus(8)] as const,([workflowId])=>{if(workflowId&&!materialPackage.value)void loadDeliveryMeta(workflowId);else deliveryMeta.value=null;},{immediate:true});
const authorDisabled=computed(()=>archived.value || submitting.value || (!derivedQuestion.value&&!libraryQuestion.value&&data.value?.steps.find(step=>step.ordinal===9)?.status!=='succeeded') || data.value?.attempts.some(attempt=>attempt.ordinal===4 && ['waiting','running'].includes(attempt.status)));
function addMaterial(){materialOpen.value=true;}
async function intake(){try{submitting.value=true;await api(`/workflows/${route.params.id}/intake`,{method:'POST'});await refresh();}catch(cause){error.value=cause instanceof Error?cause.message:'接收失败';}finally{submitting.value=false;}}
async function removeMaterial(){if(!deleting.value)return;try{submitting.value=true;await api(`/workflows/${route.params.id}/materials/${deleting.value.id}`,{method:'DELETE'});deleting.value=null;await refresh();}catch(cause){error.value=cause instanceof Error?cause.message:'删除失败';}finally{submitting.value=false;}}
async function redact() {
 try { submitting.value=true; await api(`/workflows/${route.params.id}/redact`,{method:'POST'}); await refresh(); }
 catch(failure){ error.value=failure instanceof Error?failure.message:'脱敏任务提交失败'; }
 finally {submitting.value=false;}
}
async function clearGenerated(){try{submitting.value=true;const result=await api<{file_cleanup:string}>(`/workflows/${route.params.id}/generated`,{method:'DELETE'});clearOpen.value=false;await refresh();if(result.file_cleanup!=='completed')error.value='数据库已清理，但隔离文件清理未完成，请检查存储权限';}catch(cause){error.value=cause instanceof Error?cause.message:'清理失败';}finally{submitting.value=false;}}
async function author(){
 try{
  submitting.value=true;
  const init=selectedSkillPath.value?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({skill_path:selectedSkillPath.value})}:{method:'POST'};
  await api(`/workflows/${route.params.id}/author`,init);
  await refresh();
 }catch(cause){error.value=cause instanceof Error?cause.message:'出题提交失败';}
 finally{submitting.value=false;}
}
const publishDisabled=computed(()=>archived.value || submitting.value || activeTask.value || stepStatus(4)!=='succeeded');
function goToDelivery(){document.getElementById('workflow-step-8')?.scrollIntoView({behavior:'smooth',block:'center'});}
const deliveryPrerequisiteMessage=computed(()=>{
 if(stepStatus(4)!=='succeeded')return '交付前尚未完成：出题。';
 return '出题已完成，请核对项目要求的校验与标定结果后归档。';
});
const isWorkProject=computed(()=>data.value?.project.parent_name==='Work法律全场景');
const isChuniuProject=computed(()=>data.value?.project.parent_name==='初牛');
const isDoubaoProject=computed(()=>['豆包高经济价值','豆包高经济价值-医疗','豆包高经济价值-返修'].includes(data.value?.project.parent_name??''));
const isDoubaoLegal=computed(()=>['豆包高经济价值','豆包高经济价值-返修'].includes(data.value?.project.parent_name??''));
const archiveIdentityValid=computed(()=>(!archiveTaskId.value.trim()&&!archiveOrg.value.trim())||(/^LAW-\d{3,}$/.test(archiveTaskId.value.trim())&&/^[a-z0-9][a-z0-9-]{1,31}$/.test(archiveOrg.value.trim())));
const attemptNames:Record<number,string>={1:'入库',2:'PDF文本提取（入库内部）',3:'旧规则绑定（历史）',4:'出题',8:'交付归档',9:'脱敏与检查'};
function attemptStatusLabel(attempt:Attempt){
 return statusLabels[attempt.status];
}
function attemptStatusColor(attempt:Attempt){
 return attempt.status==='succeeded'?'success':attempt.status==='failed'?'error':attempt.status==='running'?'primary':'secondary';
}
const artifactAttempts:Record<number,number[]>={1:[1,2],9:[9],4:[4],8:[8]};
function artifactsForStep(step:Step){
 const ordinals=new Set(artifactAttempts[step.ordinal]??[]);
 return (data.value?.artifacts??[]).filter(artifact=>{
  if(artifact.kind==='redacted_docx')return false;
  const attempt=data.value?.attempts.find(item=>item.id===artifact.attempt_id);
  return attempt?ordinals.has(attempt.ordinal):false;
 });
}
function questionSections(step:Step){
 const result=step.result??{};
 const text=(value:unknown)=>typeof value==='string'&&value.trim()?value:'尚未保存';
 const header=result.header&&typeof result.header==='object'?result.header as Record<string,unknown>:{};
 const labels:Record<string,string>={industry_l1:'一级行业',industry_l2:'二级行业',task_form:'任务形式',occupation_l1:'L1 职业簇',occupation_l2:'L2 职业'};
 const headerText=[`题目 ID：${text(result.question_id)}`,...Object.entries(labels).map(([key,label])=>`${label}：${header[key]==='single_round'?'单轮':text(header[key])}`)].join('\n');
 const rubric=isDoubaoLegal.value?numberedRubric(result.rubric):Array.isArray(result.rubric)?result.rubric.map((item:Record<string,unknown>)=>{const m=item.metadata as Record<string,unknown>|undefined;return `${text(item.id)}（${m?.priority==='Veto'?'独立否决':`${typeof m?.score==='number'?m.score:typeof item.max_score==='number'?item.max_score:'—'}分`}）\n${text(m?.statement??item.criterion)}${item.rule?`\n${text(item.rule)}`:''}${m?`\n${JSON.stringify(m,null,2)}`:''}`;}).join('\n\n'):'';
 const workSections=result.content_contract==='work_legal_v1'?['task_metadata','input_files','deliverables','reference_outputs','research_records','task_requirements','content_status'].map((key,index)=>({title:['整题信息与等级依据','输入材料清单','成果清单','逐份完整标准成果','作者检索记录','任务能力要求','内容完成状态'][index]!,content:JSON.stringify(result[key],null,2)??'尚未保存'})):[];
 return [{title:'表头',content:headerText},{title:'任务名称',content:text(result.task_name)},{title:'任务类型',content:text(result.task_type)},{title:'题面 prompt',content:text(result.question)},{title:'考点 rubric',content:rubric||'尚未保存'},{title:'作答思路',content:text(result.answer_approach)},{title:'标准答案',content:text(result.reference_answer)},...workSections];
}
function artifactLabel(kind:string){return kind==='published_result'?'下载发布成果':kind==='authored_question'?'下载题目包文本':kind==='redacted_markdown'?'下载脱敏文本':'下载页码索引';}
function deliveryLabel(step:Step){const value=step.result?.delivery;return value&&typeof value==='object'&&'mode'in value&&value.mode==='noop'?'项目交付空函数已执行':'项目交付脚本已执行';}
async function publish(pilotSkipOptional=false){try{submitting.value=true;error.value='';const payload={...(isWorkProject.value&&(archiveTaskId.value.trim()||archiveOrg.value.trim())?{delivery_identity:{task_id:archiveTaskId.value.trim(),org:archiveOrg.value.trim()}}:{}),...(pilotSkipOptional?{pilot_skip_optional:true}:{})};const hasPayload=Object.keys(payload).length>0;const result=await api<{docx_archive_path?:string}>(`/workflows/${route.params.id}/publish`,{method:'POST',...(hasPayload?{headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)}:{})});if(result.docx_archive_path)docxArchivePath.value=`assets/out/${result.docx_archive_path}`;await refresh();}catch(cause){error.value=cause instanceof Error?cause.message:'归档或 DOCX 生成失败';}finally{submitting.value=false;}}
async function syncFeishu(stage:'draft'|'archived'){try{syncingFeishu.value=true;error.value='';const result=await api<FeishuSyncReceipt>(`/workflows/${route.params.id}/${stage==='draft'?'feishu-draft-sync':'feishu-sync'}`,{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});if(stage==='draft')feishuDraftReceipt.value=result;await refresh();if(result.status==='failed')error.value=`飞书同步失败：${result.reason_code||'请查看核对回执'}`;}catch(cause){error.value=cause instanceof Error?cause.message:'飞书同步失败';}finally{syncingFeishu.value=false;}}
async function withdrawArchive(){try{submitting.value=true;error.value='';await api(`/workflows/${route.params.id}/withdraw-archive`,{method:'POST'});withdrawArchiveOpen.value=false;await refresh();}catch(cause){error.value=cause instanceof Error?cause.message:'撤回归档失败';}finally{submitting.value=false;}}
watch(()=>route.params.id,()=>{docxArchivePath.value='';directionOpen.value=false;feishuDraftReceipt.value=undefined;});
async function exportDocx(){try{exportingDocx.value=true;error.value='';docxArchivePath.value='';const endpoint=libraryQuestion.value?'material-docx':'redacted-docx';const result=await api<{archive_path:string}>(`/workflows/${route.params.id}/${endpoint}`,{method:'POST'});docxArchivePath.value=`assets/out/${result.archive_path}`;await refresh();}catch(cause){error.value=cause instanceof Error?cause.message:`生成${questionMaterialModeLabel.value} DOCX 失败`;}finally{exportingDocx.value=false;}}
</script>
<template><Column :gap="24">
 <RouterLink v-if="data" :to="`/projects/${data.project.id}`" class="link-text text-sm">← {{ data.project.name }}</RouterLink>
 <v-alert v-if="error" type="error" role="alert">{{ error }}</v-alert>
 <v-btn v-if="error&&!data" color="primary" :loading="loading" :disabled="loading" @click="refresh">重新读取</v-btn>
 <p v-if="loading && !data" class="text-muted">正在读取工作流…</p>
 <template v-if="data">
  <Row x="between" wrap :gap="16"><Column :gap="8"><Row wrap :gap="8"><h1 class="text-3xl font-bold text-ink-heading break-words">{{ data.workflow.title }}</h1><v-chip color="secondary">{{ materialPackage?'材料包':derivedQuestion?'派生题目':'题目' }}</v-chip><v-chip color="secondary">{{ currentStep ? `${currentStep.name} · ${currentStepLabel}` : materialPackage?'材料已处理':'全部完成' }}</v-chip><v-chip v-if="data.question_material_origin?.kind==='library_v1'&&data.question_material_origin.load_eligible===false" color="warning" variant="tonal">材料 ≤10页（约 {{ data.question_material_origin.load_estimated_docx_pages }} 页）</v-chip></Row><p class="text-sm text-muted">创建于 {{ dateLabel(data.workflow.created_at) }} · {{ data.materials.length }} 份材料 · 状态以最近一次刷新为准</p></Column><Row wrap :gap="8"><v-btn v-if="!derivedQuestion" color="error" variant="text" :disabled="archived || submitting || activeTask" @click="clearOpen=true">重置整条工作流</v-btn><v-btn color="secondary" :loading="loading" :disabled="loading" @click="refresh"><template #prepend><UiIcon name="refresh" /></template>刷新状态</v-btn></Row></Row>
  <v-alert v-if="feishuReceipt" :type="feishuReceipt.verification?.status==='passed'?'success':feishuReceipt.verification?.status==='failed'?'error':'warning'">
   {{ feishuReceipt.stage==='draft'?'飞书草稿':'飞书交付' }} · {{ feishuReceipt.verification?.status==='passed'?'核对通过':feishuReceipt.verification?.status==='failed'?'核对失败':'核对未完成' }}
   <span v-if="feishuReceipt.attachment_format"> · 附件：{{ feishuReceipt.attachment_format.toUpperCase() }}</span>
   <span v-if="feishuIssues"> · 差异项：{{ feishuIssues }}</span>
   <span v-if="feishuReceipt.reason_code"> · 原因：{{ feishuReceipt.reason_code }}</span>
   <span v-if="feishuReceipt.verification?.checked_at"> · {{ dateLabel(feishuReceipt.verification.checked_at) }}</span>
   <a v-if="feishuReceipt.url" :href="feishuReceipt.url" target="_blank" rel="noopener noreferrer">查看飞书记录</a>
  </v-alert>
  <v-alert type="info">{{ materialPackage?'本材料包只执行入库、结构化提取和可选脱敏；成功后可按期次设置选择原文或脱敏版本创建题目。已创建题目的快照不随材料包变化。':derivedQuestion?`本题使用创建时冻结的材料包${questionMaterialModeLabel}快照。出题与交付均按此来源模式读取；更新材料请返回材料包后新建题目。`:'原件保留在本机。PDF/DOCX入库时结构化提取，TXT/MD本地解析；然后按附件脱敏方式处理。请核对提取与脱敏产物。' }}</v-alert>
  <p v-if="derivedQuestion" class="text-sm text-muted">来源材料包：<RouterLink v-if="data.workflow.source_workflow_id" :to="`/workflows/${data.workflow.source_workflow_id}`" class="link-text">{{ data.source_material_package?.title??'查看材料包' }}</RouterLink><span v-else>{{ data.question_material_origin?.kind==='library_v1'&&data.question_material_origin.bundle_id?'材料包组合':'共享材料包' }}</span> · 冻结来源：{{ questionMaterialModeLabel }}材料{{ data.question_material_origin?.kind==='library_v1'?(data.question_material_origin.bundle_id?` · 组合 ${data.question_material_origin.bundle_id.slice(0,8)} · 摘要 ${data.question_material_origin.snapshot_digest.slice(0,16)}`:` · 版本 ${data.question_material_origin.revision_id} · 摘要 ${data.question_material_origin.snapshot_digest.slice(0,16)}`):` · 脱敏尝试 ${data.workflow.source_redaction_attempt_id??'无'}` }} · 下方附件为本题冻结快照</p>
  <LegacyMaterialOrigin :key="data.workflow.id" :workflow-id="data.workflow.id" />
  <details v-if="data.publication_history?.length" class="surface-card p-16"><summary class="section-title cursor-pointer">归档记录与材料来源 · {{ data.publication_history.length }} 条</summary><Column :gap="12" class="mt-12"><div v-for="event in data.publication_history" :key="event.id" class="border border-surface-border rounded-md p-12"><p class="font-semibold">{{ event.event_type==='archived'?'已归档':'已撤回' }} · {{ event.provenance.project_name??event.project_name }} · {{ event.provenance.workflow_title??event.workflow_title }} · {{ dateLabel(event.created_at) }}</p><p v-if="event.provenance.material_origin.kind==='library_v1'" class="text-sm text-muted break-all">{{ event.provenance.material_origin.bundle_id?'材料包组合':'标准材料包' }} {{ event.provenance.standard_material_package_name??event.provenance.material_origin.bundle_id??event.provenance.material_origin.package_id }} · {{ event.provenance.material_origin.bundle_id?`组合 ID ${event.provenance.material_origin.bundle_id}`:`包 ID ${event.provenance.material_origin.package_id} · 版本 ${event.provenance.material_origin.revision_id}` }} · {{ event.provenance.material_origin.material_mode==='original'?'原文提取':'脱敏' }} · 冻结摘要 {{ event.provenance.material_origin.snapshot_digest }}</p><p v-else class="text-sm text-muted break-all">旧流程脱敏尝试 {{ event.provenance.material_origin.redaction_attempt_id }}</p><p v-for="file in event.provenance.source_files??[]" :key="file.file_id" class="text-xs text-muted break-all">标准材料：{{ file.original_name }} · 文件 {{ file.file_id }} · 原件摘要 {{ file.sha256 }}</p><p class="text-xs text-muted">题目附件摘要：{{ event.provenance.materials.map(item=>`${item.artifact_id}:${item.sha256}`).join('、')||'无' }}</p></div></Column></details>
  <Row v-if="derivedQuestion&&(data.workflow.question_tags?.length||data.workflow.target_level)" wrap :gap="4"><span class="text-sm text-muted">出题标签：</span><v-chip v-for="tag in data.workflow.question_tags?.length?data.workflow.question_tags:[data.workflow.target_level!]" :key="tag" size="small">{{ tag }}</v-chip></Row>
  <MaterialPackageQuestionForm v-if="materialPackage" :package-id="data.workflow.id" :project-tags="data.project.question_tags??[]" @created="router.push(`/workflows/${$event}`)" />
  <MaterialPackageQuestions v-if="materialPackage&&data.material_package_questions" :project-id="data.project.id" :questions="data.material_package_questions" @refresh="refresh" />
  <p v-else-if="materialPackage" class="text-sm text-muted">题目列表暂不可用，请刷新工作流详情。</p>
  <details v-if="!materialPackage" class="surface-card p-16"><summary class="section-title cursor-pointer">本题出题设置（选填）</summary><Column :gap="12" class="mt-12"><Row x="end" y="center"><v-btn v-if="!directionOpen" color="secondary" variant="text" :disabled="archived" @click="editDirection">修改</v-btn></Row>
   <template v-if="directionOpen"><Row stack-on-mobile :gap="8"><v-text-field v-model="roleDraft" label="出题角色／视角" :maxlength="180" :disabled="directionSaving" /><v-text-field v-model="scenarioDraft" label="出题场景" :maxlength="180" :disabled="directionSaving" /></Row><v-textarea v-model="directionDraft" label="出题方向" variant="outlined" rows="3" auto-grow :maxlength="4000" counter="4000" :disabled="directionSaving" hint="三个字段均可留空；保存后的设置会用于下一次出题和重新出题。" persistent-hint /><p v-if="designChanged" class="text-sm text-muted">保存修改后，本题已有题目和归档结果将失效；入库和脱敏结果保留。</p><Row x="end" :gap="8"><v-btn :disabled="directionSaving" @click="directionOpen=false">取消</v-btn><v-btn color="primary" :loading="directionSaving" :disabled="directionSaving||!designChanged" @click="saveDirection">保存设置</v-btn></Row></template>
   <template v-else><p class="text-sm whitespace-pre-wrap break-words">出题角色／视角：{{ data.workflow.role_perspective || '无' }}</p><p class="text-sm whitespace-pre-wrap break-words">出题场景：{{ data.workflow.scenario || '无' }}</p><p class="text-sm whitespace-pre-wrap break-words">出题方向：{{ data.workflow.authoring_direction || '无' }}</p></template>
  </Column></details>
  <section v-if="canExportDocx" class="surface-card p-16"><Column :gap="12"><h2 class="section-title">{{ questionMaterialModeLabel }}材料 DOCX</h2><p class="text-sm text-muted">有可用材料即可生成，无需等待出题或归档。按项目材料布局生成真实文书分件或合册 DOCX，保留文书顺序和表格，写入 <code>assets/out/附件库/</code>。已生成且校验有效的文件会直接复用。</p><p v-if="docxArchivePath" class="text-xs text-muted break-all">本题附件目录：{{ docxArchivePath }}</p><Row wrap :gap="8"><v-btn color="primary" variant="flat" :loading="exportingDocx" :disabled="exportingDocx||!canExportDocx" @click="exportDocx">重新生成{{ questionMaterialModeLabel }} DOCX</v-btn><v-btn v-if="libraryQuestion&&questionMaterialMode==='original'" :href="`/api/workflows/${data.workflow.id}/material-image-docx`" color="secondary" variant="outlined">下载图文材料（需已逐图整理）</v-btn><v-btn v-for="artifact in currentDocxArtifacts" :key="artifact.id" :href="`/api/artifacts/${artifact.id}/download`" color="secondary" variant="text">下载 {{ artifact.filename ?? `${questionMaterialModeLabel}材料.docx` }}</v-btn></Row></Column></section>
  <Row stack-on-mobile y="start" :gap="16">
   <StepTimeline :steps="visibleSteps" class="w-full lg:w-650px lg:flex-none">
    <template #actions="{step}">
     <v-btn v-if="step.ordinal===1 && stepStatus(1)!=='succeeded'" color="primary" variant="flat" :loading="submitting" :disabled="submitting || data?.attempts.some(a=>[1,2].includes(a.ordinal) && ['waiting','running'].includes(a.status))" @click="intake">入库</v-btn>
     <v-btn v-if="step.ordinal===9" color="primary" variant="flat" :loading="submitting" :disabled="submitting || stepStatus(1)!=='succeeded' || stepStatus(9)==='succeeded' || data?.attempts.some(a=>a.ordinal===9 && ['waiting','running'].includes(a.status))" @click="redact">脱敏</v-btn>
        <Row v-if="step.ordinal===4 && step.status==='succeeded' && step.result" >
      <v-btn color="secondary" variant="outlined" @click="questionView='full'">查看完整题目</v-btn>
      <v-btn color="primary" variant="outlined" @click="goToDelivery">前往交付</v-btn>
     </Row>
  <v-btn v-if="step.ordinal===4 && isDoubaoLegal" color="secondary" variant="outlined" @click="questionView='references'">标准答案-附件</v-btn>
  <v-select v-if="step.ordinal===4 && projectSkills.length>1" v-model="selectedSkillPath" :items="projectSkills" item-title="label" item-value="relative_path" label="出题 Skill" aria-label="选择本次出题 Skill" hide-details :disabled="authorDisabled" class="min-w-220px max-w-320px" />
  <v-btn v-if="step.ordinal===4" color="primary" variant="flat" :loading="submitting" :disabled="authorDisabled" @click="author">{{ hasSucceededAuthoring ? '重新生成题目' : '生成题目' }}</v-btn>
   <Column v-if="step.ordinal===8" :gap="8" class="w-full"><Row v-if="isWorkProject" stack-on-mobile :gap="8"><v-text-field v-model="archiveTaskId" label="Harbor task_id（选填）" placeholder="LAW-001" hint="生成Siriser五件套无需填写；仅额外转换Harbor时使用。" persistent-hint :disabled="submitting" /><v-text-field v-model="archiveOrg" label="Harbor org（选填）" placeholder="小写字母或数字" hint="与task_id成对填写；无值时留空。" persistent-hint :disabled="submitting" /></Row><Row wrap y="center" :gap="8"><v-btn color="primary" variant="flat" :loading="submitting" :disabled="publishDisabled||(isWorkProject&&!archiveIdentityValid)" @click="publish(false)">{{ step.status==='succeeded' ? '已归档' : '归档题目并执行项目交付' }}</v-btn><v-btn v-if="(deliveryMeta?.allow_pilot_skip_publish || isChuniuProject) && step.status!=='succeeded'" color="secondary" variant="outlined" :loading="submitting" :disabled="publishDisabled" @click="publish(true)">{{ isChuniuProject ? '按 L3 豁免实跑归档' : '豁免实跑试归档' }}</v-btn><v-btn v-if="isDoubaoProject && stepStatus(4)==='succeeded' && !archived" color="secondary" variant="outlined" :loading="syncingFeishu" :disabled="submitting||syncingFeishu||activeTask" @click="syncFeishu('draft')">同步飞书草稿</v-btn><v-btn v-if="isDoubaoProject && step.status==='succeeded'" color="secondary" variant="outlined" :loading="syncingFeishu" :disabled="submitting||syncingFeishu" @click="syncFeishu('archived')">补传飞书</v-btn><v-btn v-if="step.status==='succeeded'" color="error" variant="outlined" :disabled="submitting" @click="withdrawArchiveOpen=true">撤回归档</v-btn><v-btn v-if="step.status==='succeeded' && deliveryMeta?.has_package" :href="`/api/workflows/${data.workflow.id}/delivery-package`" color="primary" variant="outlined">{{ deliveryMeta.download_label }}</v-btn><v-btn v-else-if="isWorkProject && step.status==='succeeded'" :href="`/api/workflows/${data.workflow.id}/siriser-zip`" color="primary" variant="outlined">下载五件套 ZIP</v-btn><v-btn v-else-if="isChuniuProject && step.status==='succeeded'" :href="`/api/workflows/${data.workflow.id}/chuniu-zip`" color="primary" variant="outlined">下载初牛交付包 ZIP</v-btn><v-btn v-if="step.status==='succeeded' && step.result?.archive_workbook" :href="`/api/workflows/${data.workflow.id}/archive-xlsx`" color="secondary" variant="outlined">下载本题归档 Excel</v-btn><span v-if="step.status==='succeeded' && step.result?.delivery" class="text-xs text-muted">{{ deliveryLabel(step) }}</span></Row></Column>
    </template>
    <template #artifacts="{step}">
     <v-alert v-if="step.ordinal===8 && !archived" type="info" density="compact" class="mt-8">{{ deliveryPrerequisiteMessage }}</v-alert>
     <p v-if="step.ordinal===9 && redactionProgressLabel(step)" class="text-xs text-muted break-all">{{ redactionProgressLabel(step) }}</p>
     <p v-if="step.ordinal===4 && latestAuthoringSkillLabel" class="text-xs text-muted mt-8 break-all">最近出题 Skill：{{ latestAuthoringSkillLabel }}</p>
     <Column v-if="step.ordinal===4 && materialScopeSelections(step).length" class="mt-8 rounded border border-line-subtle p-8" :gap="4">
      <strong class="text-xs">本题实际采用的材料范围</strong>
      <Column v-for="(selection,index) in materialScopeSelections(step)" :key="index" :gap="4">
      <p class="text-xs">方向：{{ selection.direction||'未记录' }} · 主体/立场：{{ selection.party||'未记录' }}</p>
      <p class="text-xs">场景：{{ selection.scenes.join('、')||'未记录' }}</p>
      <p class="text-xs">交付成果：{{ selection.deliverables.join('、')||'未记录' }}</p>
      </Column>
     </Column>

     <Row v-if="![4,9].includes(step.ordinal) && artifactsForStep(step).length" wrap :gap="8" class="mt-8">
      <v-btn v-for="artifact in artifactsForStep(step)" :key="artifact.id" :href="`/api/artifacts/${artifact.id}/download`" color="secondary" variant="tonal">{{artifactLabel(artifact.kind)}} · {{dateLabel(artifact.created_at)}}{{artifact.question_version ? ` · 题目版本 ${artifact.question_version}` : ''}}</v-btn>
     </Row>
    </template>
   </StepTimeline>
   <Column class="w-full lg:w-auto min-w-0 lg:flex-1" :gap="16">
    <Column v-if="!data.materials.length && data.workflow.source_manifest?.length" class="surface-panel p-16" :gap="8"><p class="text-xs text-muted">待入库目录材料：</p><span v-for="source in data.workflow.source_manifest" :key="source.name" class="text-xs text-muted break-all">{{ source.name }} · {{ fileSize(source.size) }}</span></Column>
    <MaterialRecordsTable :workflow-id="data.workflow.id" :materials="data.materials" :steps="data.steps" :redaction-status="data.steps.find(step=>step.ordinal===9)?.status" :redaction-queued="data.attempts.some(attempt=>attempt.ordinal===9 && attempt.status==='waiting')" :disabled="submitting||derivedQuestion" :prefer-redacted="questionMaterialMode==='redacted'" @add="addMaterial" @delete="deleting=$event" @updated="refresh" />
    <WorkflowCustomSteps v-if="!materialPackage" :key="`custom-${data.workflow.id}`" :workflow-id="data.workflow.id" :authoring-status="stepStatus(4)" @updated="refresh" />
    <WorkflowHookRecords v-if="!materialPackage" :key="data.workflow.id" :workflow-id="data.workflow.id" @updated="refresh" />
    <section class="surface-card  p-16 min-w-0"><Column :gap="12"><Row x="between"><h2 class="section-title">最近执行状态</h2><span class="text-sm text-muted">{{ visibleAttempts.length }} 次</span></Row>
     <Column class="w-full overflow-x-auto">
      <v-table density="compact" class="min-w-0 h-400">
       <thead><tr><th scope="col">步骤</th><th scope="col">状态</th><th scope="col">执行时间</th><th scope="col">失败原因及诊断</th></tr></thead>
       <tbody>
        <template v-for="attempt in sortedAttempts" :key="attempt.id">
         <tr>
          <td class="text-sm">{{ attemptNames[attempt.ordinal] ?? `步骤 ${attempt.ordinal}` }}</td>
          <td class="whitespace-nowrap"><v-chip size="small" :color="attemptStatusColor(attempt)">{{ attemptStatusLabel(attempt) }}</v-chip></td>
          <td class="whitespace-nowrap text-xs">{{ dateLabel(attempt.started_at) }}</td>
          <td class="text-xs text-danger">{{ attempt.error || '—' }}</td>
         </tr>
        </template>
        <tr v-if="!data.attempts.length"><td colspan="4" class="text-sm text-muted py-12">暂无执行记录</td></tr>
       </tbody>
      </v-table>
     </Column>
    </Column></section>
   </Column>
  </Row>
  <v-dialog v-model="clearOpen" max-width="560"><Column class="surface-card p-20" :gap="16"><h2 class="section-title">重置整条工作流</h2><p class="text-sm text-muted">删除本题从入库到发布的处理数据：材料记录、提取与脱敏文本、规则绑定、全部步骤结果和执行历史，以及本机管理目录中的附件副本、产物和提取缓存。只含本题的导出也会删除；包含其他题目的导出会标记为过期，以免影响其他题目。项目题目目录中的原始文件和本题来源清单会保留，可重新入库；单独上传的材料需重新上传。运行中的任务未结束时不能重置。</p><Row x="end" :gap="8"><v-btn :disabled="submitting" @click="clearOpen=false">取消</v-btn><v-btn color="error" :loading="submitting" @click="clearGenerated">确认重置</v-btn></Row></Column></v-dialog>
  <v-dialog v-model="withdrawArchiveOpen" max-width="520"><Column class="surface-card p-20" :gap="16"><h2 class="section-title">撤回当前归档</h2><p class="text-sm text-muted">撤回后本题不再显示为已归档，归档文件和归档历史会保留；需要时可以重新归档。</p><Row x="end" :gap="8"><v-btn :disabled="submitting" @click="withdrawArchiveOpen=false">取消</v-btn><v-btn color="error" :loading="submitting" @click="withdrawArchive">确认撤回</v-btn></Row></Column></v-dialog>
  <v-dialog :model-value="questionView!==null" @update:model-value="questionView=null" max-width="1100" scrollable>
   <v-card v-if="authoredStep && questionView" class="surface-card">
    <v-card-title><Row x="between" y="center" :gap="12"><h2 class="section-title">{{ questionView==='references' ? '标准答案-附件' : '完整题目' }}</h2><v-btn icon="$close" aria-label="关闭" variant="text" @click="questionView=null" /></Row></v-card-title>
    <v-card-text>
     <Column :gap="24">
      <section v-for="section in questionView==='full' ? questionSections(authoredStep) : []" :key="section.title">
       <h3 class="text-base font-semibold text-ink-heading mb-8">{{ section.title }}</h3>
       <p class="text-sm whitespace-pre-wrap break-words">{{ section.content }}</p>
      </section>
      <section v-if="isDoubaoLegal">
       <h3 v-if="questionView==='full'" class="text-base font-semibold text-ink-heading mb-8">标准答案-附件</h3>
       <ReferenceFilesPreview :detail="data" />
       <v-btn v-if="stepStatus(8)==='succeeded' && deliveryMeta?.has_package" :href="`/api/workflows/${data.workflow.id}/delivery-package`" color="primary" variant="outlined" class="mt-12">{{ deliveryMeta.download_label }}</v-btn>
      </section>
     </Column>
    </v-card-text>
    <v-card-actions><v-spacer /><v-btn color="secondary" @click="questionView=null">关闭</v-btn></v-card-actions>
   </v-card>
  </v-dialog>
  <v-dialog v-model="materialOpen" max-width="520"><MaterialEditor v-if="materialOpen" :workflow-id="data.workflow.id" @saved="refresh" @close="materialOpen=false" /></v-dialog>
  <v-dialog :model-value="deleting!==null" max-width="460" @update:model-value="deleting=null"><Column class="surface-card p-20" :gap="16"><h2 class="section-title">移除附件</h2><p class="text-sm text-muted break-all">{{ deleting?.original_name }} 将从这道题移除，历史记录和本机原件保留。移除后第一步会回到“入库”待执行；点击“入库”会重新读取题目目录，DOCX 使用 MinerU 结构化提取，TXT/MD 本地解析，PDF 按原提取方式处理。</p><Row x="end" :gap="8"><v-btn :disabled="submitting" @click="deleting=null">取消</v-btn><v-btn color="error" :loading="submitting" @click="removeMaterial">确认移除</v-btn></Row></Column></v-dialog>
 </template>
</Column></template>
