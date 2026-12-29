<!-- 职责：只读展示本期必要配置及补齐入口；不派发任务，不整体拦截工作流。 -->
<script setup lang="ts">
import {api} from '../api/client';
import type {ProjectStage} from '@shared/types';
const props=defineProps<{projectId:string;authoring?:ProjectStage;mode:'original'|'aliases'|'mask';materialCount:number|null;usableCount:number|null}>();
const emit=defineEmits<{rules:[];authoring:[];materials:[]}>();
const skillStatus=shallowRef('尚未核对');
const loading=shallowRef(false);
const authoringStatus=computed(()=>props.authoring?.config.model&&props.authoring.config.prompt?.trim()?'已配置':'请补齐出题模型与提示词');
let generation=0;
async function refresh(){
 const current=++generation;loading.value=true;
 try{
  const rules=await api<{workspace:{issues:string[]};skill:{path:string}}>(`/projects/${props.projectId}/rules`);
  if(current!==generation)return;
  skillStatus.value=rules.workspace.issues.length?rules.workspace.issues.join('；'):`已核对：${rules.skill.path}`;
 }catch(cause){if(current===generation)skillStatus.value=cause instanceof Error?cause.message:'核对失败';}
 finally{if(current===generation)loading.value=false;}
}
watch(()=>props.projectId,refresh,{immediate:true});
onBeforeUnmount(()=>{generation++;});
</script>
<template>
 <Row x="between" wrap y="center" :gap="8" class="text-xs" aria-label="本期准备情况">
  <Row wrap y="center" :gap="12" class="min-w-0">
   <span class="text-muted">准备：</span>
   <button type="button" class="link-text bg-transparent border-0 p-0 cursor-pointer text-xs" :title="skillStatus" @click="emit('rules')">规则/Skill {{ skillStatus.startsWith('已核对')?'就绪':skillStatus.startsWith('尚未')||loading?'待核对':'有提示' }}</button>
   <button type="button" class="link-text bg-transparent border-0 p-0 cursor-pointer text-xs" @click="emit('authoring')">出题配置 {{ authoringStatus==='已配置'?'就绪':'待补齐' }}</button>
   <button type="button" class="link-text bg-transparent border-0 p-0 cursor-pointer text-xs" @click="emit('materials')">{{ mode==='original'?'原文免脱敏':mode==='aliases'?'Agent 化名':'旧遮挡（需改）' }}</button>
  </Row>
  <v-btn variant="text" :loading="loading" :disabled="loading" @click="refresh">核对</v-btn>
 </Row>
</template>
