<!--
职责：编辑项目某一步骤的执行方式、模型或提示词。
关键方法与用法：`save()` 保存步骤覆盖，`inheritDefaults()` 清除覆盖并恢复项目／全局继承；接收项目与步骤配置，保存后发出 `saved` 供父页面刷新。
-->

<script setup lang="ts">
import WorkflowPolicyEditor from './WorkflowPolicyEditor.vue';
import type {WorkflowConfig} from '@shared/workflow-config';
import { api } from '../api/client';
import {DEFAULT_AGENT_SETTINGS} from '@shared/agent-defaults';
import type { ProjectStage } from '../types/api';
import {AUTHORING_FIXED_PROMPT,defaultSolutionAnchors} from '@shared/step-prompts';
import {resolveMaterialProcessingMode,materialProcessingSourceMode,type MaterialProcessingMode} from '@shared/material-library';
const props=defineProps<{ projectId:string; parentName?:string|null; projectName?:string; step:ProjectStage; materialSourceMode:'redacted'|'original'; allowOriginalMaterialMode:boolean }>();
const emit=defineEmits<{ saved:[];close:[] }>();
interface FeishuDeliveryResponse {default_target:{base_token:string;table_id?:string;table_name?:string};source:'phase_default'|'configured';attachment_format?:'docx'|'pdf'}
const feishuLoading=shallowRef(false);
const feishuSupported=shallowRef(false);
const feishuSource=shallowRef<'phase_default'|'configured'>('phase_default');
const feishuPhaseTableName=shallowRef('');
const feishuBaseToken=shallowRef('');
const feishuTableId=shallowRef('');
const feishuAttachmentFormat=shallowRef<'docx'|'pdf'>('docx');
const editable=computed(()=>props.step.ordinal===4||(props.step.ordinal===8&&feishuSupported.value));
const model=shallowRef(props.step.config.model ?? DEFAULT_AGENT_SETTINGS.model);
const effort=shallowRef(props.step.config.reasoning_effort ?? DEFAULT_AGENT_SETTINGS.reasoning_effort);
const authorTimeoutMinutes=shallowRef<number|string>(props.step.config.timeout_ms?props.step.config.timeout_ms/60000:'');
const authoringProcessingMode=shallowRef<MaterialProcessingMode>(resolveMaterialProcessingMode(props.step.config));
// 三态区分随主项目和本期显式关闭，保存其他字段时不把继承值固化。
const anchorMode=shallowRef<'inherit'|'on'|'off'>(props.step.config.solution_anchors===undefined?'inherit':props.step.config.solution_anchors?'on':'off');
const anchorChoices=computed(()=>[
 {title:'跟随主项目（'+(defaultSolutionAnchors(props.parentName,props.projectName)?'启用':'关闭')+'）',value:'inherit'},
 {title:'本期启用',value:'on'},
 {title:'本期关闭',value:'off'},
]);
const openedPrompt=props.step.config.prompt??'';
const prompt=shallowRef(openedPrompt);
interface ModelOption {slug:string;supported_reasoning_levels:{effort:string}[]}
const modelOptions=shallowRef<ModelOption[]>([]),loadingModels=shallowRef(false);
const isCodexStep=computed(()=>props.step.ordinal===4);
const feishuHasTargetInput=computed(()=>Boolean(feishuTableId.value.trim())||feishuSource.value==='configured');
const feishuInvalid=computed(()=>props.step.ordinal===8&&(!feishuSupported.value||feishuLoading.value||(feishuHasTargetInput.value&&(!/^[A-Za-z0-9]{10,100}$/.test(feishuBaseToken.value.trim())||!/^tbl[A-Za-z0-9]{6,80}$/.test(feishuTableId.value.trim())))));
const invalidConfig=computed(()=>props.step.ordinal===8?feishuInvalid.value:isCodexStep.value?!model.value||!(effort.value??'').trim()||!prompt.value.trim()||(authorTimeoutMinutes.value!==''&&(!Number.isInteger(Number(authorTimeoutMinutes.value))||Number(authorTimeoutMinutes.value)<1||Number(authorTimeoutMinutes.value)>120)):false);
const modelItems=computed(()=>modelOptions.value.map(item=>({title:item.slug,value:item.slug})));
const effortItems=computed(()=>modelOptions.value.find(item=>item.slug===model.value)?.supported_reasoning_levels.map(level=>level.effort)??[]);
const modelSourceLabel=computed(()=>props.step.config_source==='step'?'步骤单独设置':props.step.config_source==='project'?'项目默认':'Codex 全局默认');
const workflowDraft=shallowRef<WorkflowConfig|undefined>(props.step.config.workflow);
const workflowInvalid=shallowRef(false);
const busy=shallowRef(false);const error=shallowRef('');
async function loadModels(force=false){
 if(loadingModels.value||(!force&&modelOptions.value.length))return;
 try{
  loadingModels.value=true;
  const config=await api<{model_options:ModelOption[];agent_drivers?:{id:string;label:string;model_options:ModelOption[]}[];model:string}>('/agent/config');
  modelOptions.value=config.agent_drivers?.length?config.agent_drivers.flatMap(d=>d.model_options):config.model_options??[];
 }
 catch(cause){error.value=cause instanceof Error?cause.message:'读取Agent模型清单失败';}finally{loadingModels.value=false;}
}
watch(isCodexStep,enabled=>{if(enabled)void loadModels();},{immediate:true});
async function loadFeishuDelivery(){
 try{
  feishuLoading.value=true;error.value='';
  const result=await api<FeishuDeliveryResponse>(`/projects/${props.projectId}/feishu-delivery`);
  feishuSupported.value=true;
  feishuSource.value=result.source;
  feishuAttachmentFormat.value=result.attachment_format==='pdf'?'pdf':'docx';
  feishuBaseToken.value=result.default_target.base_token??'';
  feishuTableId.value=result.default_target.table_id??'';
  feishuPhaseTableName.value=result.default_target.table_name??'';
 }catch(cause){
  feishuSupported.value=false;
  error.value=cause instanceof Error?cause.message:'读取飞书交付设置失败';
 }finally{feishuLoading.value=false;}
}
watch(()=>props.step.ordinal===8,enabled=>{if(enabled)void loadFeishuDelivery();},{immediate:true});
async function save(){
 try{
  busy.value=true;error.value='';
  if(props.step.ordinal===8){
   const body:Record<string,unknown>={attachment_format:feishuAttachmentFormat.value};
   if(feishuHasTargetInput.value)body.default_target={base_token:feishuBaseToken.value.trim(),table_id:feishuTableId.value.trim()};
   await api(`/projects/${props.projectId}/feishu-delivery`,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
   emit('saved');emit('close');return;
  }
  const config={model:model.value,reasoning_effort:effort.value,prompt:prompt.value,
   ...(anchorMode.value==='inherit'?{}:{solution_anchors:anchorMode.value==='on'}),
  };
  const endpoint=`/agent/projects/${props.projectId}/steps/${props.step.ordinal}/config`;
  await api(endpoint,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({...config,expected_prompt:openedPrompt,material_processing_mode:authoringProcessingMode.value,material_source_mode:materialProcessingSourceMode(authoringProcessingMode.value),...(authorTimeoutMinutes.value!==''?{timeout_ms:Number(authorTimeoutMinutes.value)*60000}:{}),...(workflowDraft.value?{workflow:workflowDraft.value}:{})})});
  emit('saved');emit('close');
 }catch(cause){
  error.value=cause instanceof Error?cause.message:'保存失败';
 }finally{busy.value=false;}
}
async function inheritDefaults(){
 try{busy.value=true;error.value='';await api(`/projects/${props.projectId}/steps/${props.step.ordinal}/config`,{method:'DELETE',headers:{'Content-Type':'application/json'},body:JSON.stringify({expected_prompt:openedPrompt})});emit('saved');emit('close');}
 catch(cause){error.value=cause instanceof Error?cause.message:'恢复默认设置失败';}finally{busy.value=false;}
}
</script>
<template><v-form class="surface-card max-h-[calc(100dvh-48px)] min-h-0 flex flex-col overflow-hidden" @submit.prevent="save">
 <Row x="between" class="p-20 pb-12 shrink-0"><h2 class="section-title">{{ step.position }} · {{ step.name }}</h2><v-btn icon="$close" variant="text" aria-label="关闭步骤设置" :disabled="busy" @click="emit('close')" /></Row>
 <Column :gap="16" class="min-h-0 overflow-y-auto px-20 pb-16">
 <p class="text-sm text-muted">就绪 {{ step.ready }} · 排队 {{ step.queued }} · 运行 {{ step.running }} · 成功 {{ step.succeeded }} · 失败 {{ step.failed }}</p>
 <Column v-if="step.ordinal===8" :gap="12">
  <p v-if="feishuLoading" class="text-sm text-muted">正在读取飞书交付配置…</p>
  <template v-else-if="feishuSupported">
   <v-alert type="info">本期飞书草稿上传与归档同步共用下方默认目标表与附件格式。选择 PDF 时调用通用零空白 PDF 渲染链将冻结材料导出后上传。</v-alert>
   <v-select v-model="feishuAttachmentFormat" label="交付附件格式" :items="[{title:'DOCX 文档（默认）',value:'docx'},{title:'PDF（图像版）',value:'pdf'}]" :disabled="busy" />
   <v-text-field v-model="feishuBaseToken" label="飞书多维表格 Base Token" :disabled="busy" />
   <v-text-field v-model="feishuTableId" label="数据表 Table ID（tbl...）" :placeholder="feishuPhaseTableName?`未指定具体ID（按期名 ${feishuPhaseTableName} 路由）`:'tbl...'" :disabled="busy" />
   <p class="text-xs text-muted">当前目标来源：{{ feishuSource==='configured'?'本期显式配置':'期次默认路由' }}。填写具体 Table ID 保存时会先核验远端表字段结构。</p>
  </template>
 </Column>
 <template v-else-if="editable">
  <Column v-if="step.ordinal===4" :gap="8" class="rounded border border-line-subtle p-12"><strong class="text-sm">系统固定通用出题规则</strong><pre class="max-h-[320px] overflow-auto whitespace-pre-wrap break-words text-xs">{{ AUTHORING_FIXED_PROMPT }}</pre></Column>
  <v-alert v-if="step.ordinal===4&&authoringProcessingMode==='mask'" type="warning">本期仍为历史遮挡设置，请明确选择Agent化名或原文；保存不会将旧结果改标为化名。</v-alert>
  <v-select v-if="step.ordinal===4&&props.allowOriginalMaterialMode" v-model="authoringProcessingMode" label="本期材料处理方式" :items="[{title:'Agent 主导化名脱敏',value:'aliases'},{title:'不脱敏，使用提取原文',value:'original'}]" :disabled="busy" />
  <v-select v-if="isCodexStep" v-model="anchorMode" label="解题锚点" :items="anchorChoices" :disabled="busy"
   hint="本地作者先冻结解题底稿，再据此写考点、标答和判据。仅影响新派发。" persistent-hint />
  <v-combobox :return-object="false" v-if="isCodexStep" v-model="effort" label="推理强度" :items="effortItems" :disabled="busy||loadingModels" />
  <v-combobox :return-object="false" v-if="isCodexStep" v-model="model" label="模型" :items="modelItems" :loading="loadingModels" required :disabled="busy||loadingModels" />
  <v-textarea v-if="step.ordinal===4" v-model="prompt" label="本项目出题提示词（可定制）" rows="8" required :disabled="busy" />
  <v-text-field v-if="step.ordinal===4" v-model="authorTimeoutMinutes" label="出题时限（分钟，留空为默认 30）" type="number" min="1" max="120" step="1" :disabled="busy" />
  <p v-if="isCodexStep" class="text-xs text-muted">当前来源：{{ modelSourceLabel }}。保存后此步骤将独立覆盖默认值。</p>
  <v-alert v-if="isCodexStep&&!loadingModels&&!modelItems.length" type="warning">本机模型建议暂不可用，可直接输入模型和推理强度；实际可用性由执行时反馈。</v-alert>
 </template>
 <p v-else class="text-sm text-muted">{{ step.ordinal===9?'旧字段映射设置已退役；请在材料库使用Agent化名或提取原文。':step.ordinal===1?'TXT/MD本地解析；PDF/DOCX先完成结构化提取再入库。材料变化后先同步目录。':'此步骤不需要模型配置。' }}</p>
 <WorkflowPolicyEditor v-if="step.ordinal===4" :initial="step.config.workflow" :ordinal="step.ordinal" :disabled="busy" @change="workflowDraft=$event" @invalid="workflowInvalid=$event" />
 <v-alert v-if="error" type="error">{{ error }}</v-alert>
 </Column>
 <Row x="end" :gap="8" wrap class="shrink-0 p-20 pt-12 border-t border-line-subtle"><v-btn v-if="isCodexStep&&step.config_source==='step'" @click="inheritDefaults" :disabled="busy">恢复默认设置</v-btn><v-btn @click="emit('close')" :disabled="busy">关闭</v-btn><v-btn v-if="editable" type="submit" color="primary" variant="flat" :loading="busy" :disabled="busy||invalidConfig||workflowInvalid">保存设置</v-btn></Row>
</v-form></template>
