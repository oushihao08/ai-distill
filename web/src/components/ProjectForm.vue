<!--
职责：创建主项目首期或新增期次；编辑时只维护期次业务配置，不改主项目归属、期号或跨期共享 skill 路径。
关键方法与用法：`submit()` 按是否收到 `project` 选择 POST 或 PATCH；期次编号和名称由期次列表的身份入口专门维护；`tagsOnly` 供期次详情单独编辑题目标签。
-->

<script setup lang="ts">
import { api } from '../api/client';
import type { Project } from '../types/api';
const props = defineProps<{ project?: Project; tagsOnly?: boolean;projectGroup?:{id:string;name:string};nextPhaseNo?:number }>();
const emit = defineEmits<{ created: [project: Project]; close: [] }>();
const parentName = shallowRef(props.projectGroup?.name??props.project?.parent_name ?? props.project?.name ?? '');
const phaseName = shallowRef(props.project?.phase_name ?? '');
const phaseNo=shallowRef<number|string>(props.nextPhaseNo??1);
const description = shallowRef(props.project?.description ?? '');
const materialRoot = shallowRef(props.project?.material_root ?? '');
const materialBackend = shallowRef<Project['material_backend']>(props.project ? props.project.material_backend ?? 'legacy' : 'library_v1');
const isGroupedPhase = !!props.project?.project_group_id;
const workspacePath = shallowRef(props.project?.workspace_path ?? '');
const sharedSkill=shallowRef(props.project?.local_skill_path??'');
const sharedSkillError=shallowRef('');
const sharedSkillLocked=shallowRef(false);
const phaseSkill=computed(()=>workspacePath.value.trim()?`${workspacePath.value.trim().replace(/\/$/,'')}/skill`:'');
async function loadSharedSkill(){
 if(!props.projectGroup||props.project)return;
 try{const result=await api<{items:Project[]}>(`/project-groups/${props.projectGroup.id}/phases`);const paths=[...new Set(result.items.map(p=>p.local_skill_path).filter((p):p is string=>!!p))];if(paths.length>1)throw new Error('主项目存在多个共享Skill路径，请先核对');sharedSkill.value=paths[0]??'';sharedSkillLocked.value=paths.length===1;}catch(cause){sharedSkillError.value=cause instanceof Error?cause.message:'读取共享Skill失败';}
}
onMounted(loadSharedSkill);
const questionTags = shallowRef<string[]>([...(props.project?.question_tags??[])]);
const pendingCreation=shallowRef<Record<string,unknown>>();
const recovered=shallowRef<Project>();
const busy = shallowRef(false); const error = shallowRef('');
async function submit() {
 if (busy.value) return;
 busy.value = true; error.value = '';
 try {
  const parent = parentName.value.trim(), phase = phaseName.value.trim();
  const name = phase ? `${parent} - ${phase}` : parent;
  const materialSettings = isGroupedPhase ? {} : materialBackend.value==='library_v1' ? {material_backend:'library_v1',workspace_path:workspacePath.value,...(!props.project?{local_skill_path:sharedSkill.value}: {})} : {material_root:materialRoot.value,material_backend:materialBackend.value};
  const payload=props.tagsOnly?{question_tags:questionTags.value}:{...(!props.project?{name,parent_name:parent,phase_name:phase,phase_no:Number(phaseNo.value),project_group_id:props.projectGroup?.id,material_mode:'material_packages'}:props.project.project_group_id?{}:{name,parent_name:parent,phase_name:phase}),description:description.value,...materialSettings,question_tags:questionTags.value};
  if(!props.project)pendingCreation.value=structuredClone(payload);
  const project = await api<Project>(props.project ? `/projects/${props.project.id}` : '/projects', {
   method: props.project ? 'PATCH' : 'POST', headers: { 'Content-Type': 'application/json' },
   body: JSON.stringify(payload),
  });
  emit('created',project);
 } catch (cause) {
  error.value = cause instanceof Error ? cause.message : '保存失败';
  if(!props.project&&pendingCreation.value){
   try{const result=await api<{project:Project|null}>('/projects/creation-receipt',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(pendingCreation.value)});const found=result.project;if(found){recovered.value=found as unknown as Project;error.value='已找回配置一致的期次，点击下方进入；不会重复创建。';}}
   catch(recoveryError){error.value+=`；回执核对：${recoveryError instanceof Error?recoveryError.message:'查询未完成'}`;}
  }
 }
 finally { busy.value = false; }
}
</script>
<template><v-form class="surface-card p-20 max-h-[90vh] overflow-y-auto" @submit.prevent="submit"><Column :gap="12">
 <Row x="between" y="center"><h2 class="section-title">{{ tagsOnly ? '期目标签' : project ? '编辑期次配置' : projectGroup ? '新增期次' : '新建主项目' }}</h2><v-btn icon="$close" variant="text" aria-label="关闭" :disabled="busy" @click="emit('close')" /></Row>
 <template v-if="!tagsOnly">
  <v-text-field v-model="parentName" label="主项目名称" required maxlength="120" :readonly="!!projectGroup||!!project?.project_group_id" :disabled="busy" />
  <v-text-field v-if="!project" v-model="phaseNo" type="number" min="1" step="1" label="期号" :disabled="busy" />
  <v-text-field v-model="phaseName" label="期名" :required="!project" maxlength="120" :readonly="!!project?.project_group_id" :disabled="busy" />
  <v-alert v-if="isGroupedPhase&&materialBackend!=='library_v1'" type="info" density="compact">已切换至共享材料库，原来源目录仅作历史记录。</v-alert>
  <template v-else-if="materialBackend==='library_v1'">
   <v-text-field v-model="workspacePath" label="本期工作区目录" required placeholder="/…/主项目/期次" :readonly="!!project" :disabled="busy" />
   <v-text-field v-if="!project" v-model="sharedSkill" label="主项目共享 Skill 目录" required :disabled="busy" :readonly="sharedSkillLocked" placeholder="/…/主项目/skill"/>
   <v-alert v-if="sharedSkillError" type="error" density="compact">{{ sharedSkillError }}</v-alert>
   <p class="text-xs text-muted break-all">覆盖 Skill：{{ phaseSkill||'填写工作区后生效' }}（存在 SKILL.md 时优先于共享目录）</p>
  </template>
  <template v-else>
   <v-text-field v-model="materialRoot" label="材料来源目录" required placeholder="/…/项目/第五期/questions" :disabled="busy" />
  </template>
 </template>
 <v-combobox v-model="questionTags" label="题目标签（回车确认，选填）" multiple chips closable-chips clearable :disabled="busy" />
 <v-textarea v-if="!tagsOnly" v-model="description" label="说明（选填）" maxlength="2000" rows="2" :disabled="busy" />
 <v-alert v-if="error" type="error" density="compact" role="alert">{{ error }}</v-alert>
 <v-btn v-if="recovered" color="primary" :to="`/projects/${recovered.id}`">进入已创建期次</v-btn>
 <Row x="end" :gap="8"><v-btn :disabled="busy" @click="emit('close')">取消</v-btn><v-btn type="submit" color="primary" variant="flat" :loading="busy" :disabled="busy || !!recovered || (!tagsOnly&&(!parentName.trim()||(!project&&(!phaseName.trim()||!Number.isSafeInteger(Number(phaseNo))||Number(phaseNo)<1))||(!isGroupedPhase&&(materialBackend==='library_v1'?(!workspacePath.trim()||(!project&&!sharedSkill.trim())||!!sharedSkillError):!materialRoot.trim()))))">{{ tagsOnly ? '保存' : project ? '保存' : '创建' }}</v-btn></Row>
</Column></v-form></template>
