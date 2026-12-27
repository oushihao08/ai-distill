<!-- 职责：编辑材料包基础元数据及克制的来源批次、入库分级和筛选画像。props.packageId指定包，saved/close通知材料库刷新和关闭。 -->
<script setup lang="ts">
import {api} from '../api/client';
import {LIBRARY_MATERIAL_GRADES,LIBRARY_SOURCE_QUALITIES,type LibraryMaterialGrade,type LibraryPackageProfile,type LibrarySourceQuality} from '@shared/material-library';
const props=defineProps<{packageId:string}>();
const emit=defineEmits<{saved:[];close:[]}>();
const name=shallowRef(''),description=shallowRef(''),tags=shallowRef<string[]>([]),sourceBatch=shallowRef(''),materialGrade=shallowRef<LibraryMaterialGrade|null>(null),version=shallowRef(0);
const domain=shallowRef(''),procedureStage=shallowRef(''),evidenceShape=shallowRef(''),complexityTraits=shallowRef<string[]>([]),sourceQuality=shallowRef<LibrarySourceQuality|null>(null),gradeNote=shallowRef('');
const busy=shallowRef(false),loading=shallowRef(true),error=shallowRef('');
const gradeItems=[{title:'未分级',value:null},...LIBRARY_MATERIAL_GRADES.map(value=>({title:value,value}))];
const qualityItems=[{title:'未指定',value:null},...LIBRARY_SOURCE_QUALITIES.map(value=>({title:value==='unreviewed'?'待分级':value==='good'?'良好':value==='partial'?'局部残缺':'较差',value}))];
async function load(){
 try{
  const value=await api<{name:string;description:string;tags:string[];source_batch?:string|null;material_grade?:LibraryMaterialGrade|null;package_profile?:LibraryPackageProfile;lock_version:number}>(`/material-library/packages/${props.packageId}`);
  const profile=value.package_profile??{};
  name.value=value.name;description.value=value.description;tags.value=value.tags;version.value=value.lock_version;
  sourceBatch.value=value.source_batch??'';materialGrade.value=value.material_grade??null;
  domain.value=profile.domain??'';procedureStage.value=profile.procedure_stage??'';evidenceShape.value=profile.evidence_shape??'';
  complexityTraits.value=profile.complexity_traits??[];sourceQuality.value=profile.source_quality??null;gradeNote.value=profile.grade_note??'';
 }
 catch(cause){error.value=cause instanceof Error?cause.message:'读取材料包信息失败';}finally{loading.value=false;}
}
async function save(){
 if(busy.value||loading.value||!name.value.trim())return;
 const package_profile:LibraryPackageProfile={
  ...(domain.value.trim()?{domain:domain.value.trim()}:{}),
  ...(procedureStage.value.trim()?{procedure_stage:procedureStage.value.trim()}:{}),
  ...(evidenceShape.value.trim()?{evidence_shape:evidenceShape.value.trim()}:{}),
  ...(complexityTraits.value.length?{complexity_traits:complexityTraits.value}:{}),
  ...(sourceQuality.value?{source_quality:sourceQuality.value}:{}),
  ...(gradeNote.value.trim()?{grade_note:gradeNote.value.trim()}:{}),
 };
 try{busy.value=true;error.value='';await api(`/material-library/packages/${props.packageId}`,{method:'PATCH',headers:{'Content-Type':'application/json','If-Match':String(version.value)},body:JSON.stringify({name:name.value,description:description.value,tags:tags.value,source_batch:sourceBatch.value.trim()||null,material_grade:materialGrade.value,package_profile})});emit('saved');emit('close');}
 catch(cause){error.value=cause instanceof Error?cause.message:'保存材料包信息失败';}finally{busy.value=false;}
}
onMounted(load);
</script>
<template><v-form class="surface-card p-20" @submit.prevent="save"><Column :gap="16">
 <Row x="between" y="center"><h2 class="section-title">编辑材料包信息</h2><v-btn :disabled="busy" @click="emit('close')">关闭</v-btn></Row>
 <v-alert v-if="error" type="error">{{ error }}</v-alert><p v-if="loading" class="text-muted">正在读取…</p>
 <v-text-field v-model="name" label="材料包名称" maxlength="180" :disabled="busy||loading"/>
 <Row :gap="12"><v-text-field v-model="sourceBatch" label="来源批次" maxlength="120" clearable class="flex-1" :disabled="busy||loading"/><v-select v-model="materialGrade" label="入库分级" :items="gradeItems" class="w-160" :disabled="busy||loading"/></Row>
 <Row :gap="12"><v-text-field v-model="domain" label="案由/领域" maxlength="60" clearable class="flex-1" :disabled="busy||loading"/><v-text-field v-model="procedureStage" label="程序阶段" maxlength="60" clearable class="flex-1" :disabled="busy||loading"/></Row>
 <Row :gap="12"><v-text-field v-model="evidenceShape" label="卷宗形态" maxlength="60" clearable class="flex-1" :disabled="busy||loading"/><v-select v-model="sourceQuality" label="原文成色" :items="qualityItems" class="w-160" :disabled="busy||loading"/></Row>
 <v-combobox v-model="complexityTraits" label="难点特征（至多8项）" multiple chips clearable :disabled="busy||loading"/>
 <v-combobox v-model="tags" label="标签" multiple chips :disabled="busy||loading"/>
 <v-textarea v-model="gradeNote" label="分级依据备注" rows="2" maxlength="500" :disabled="busy||loading"/>
 <v-textarea v-model="description" label="说明" rows="3" :disabled="busy||loading"/>
 <Row x="end"><v-btn type="submit" color="primary" :disabled="busy||loading||!name.trim()" :loading="busy">保存信息</v-btn></Row>
</Column></v-form></template>
