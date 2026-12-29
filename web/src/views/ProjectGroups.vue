<!--
职责：主项目导航；显示期次数量、编辑主项目名称，并复用 ProjectForm 创建首期。
关键方法：`created()` 创建主项目后进入期次列表；`saveGroupName()` 调用现有主项目改名接口，不触碰期次业务数据。
使用场景：应用根路由 `/`，主项目作为跨期身份，业务设置和题目保留在期次。
-->
<script setup lang="ts">
import {api} from '../api/client';
import {useResource} from '../composables/useResource';
import type {Project} from '../types/api';
import ProjectForm from '../components/ProjectForm.vue';
import SystemStepPromptSettings from '../components/SystemStepPromptSettings.vue';
interface Group {id:string;name:string;phase_count:number;latest_phase_no:number}
const {data,error,loading,refresh}=useResource<{items:Group[]}>('/project-groups');
const search=shallowRef(''),createOpen=shallowRef(false);
const router=useRouter();
const visible=computed(()=>data.value?.items.filter(item=>item.name.includes((search.value??'').trim()))??[]);
const editingGroup=shallowRef<Group|null>(null),groupName=shallowRef(''),savingGroup=shallowRef(false);
function editGroup(group:Group){editingGroup.value=group;groupName.value=group.name;}
async function saveGroupName(){
 if(!editingGroup.value||!groupName.value.trim())return;
 try{savingGroup.value=true;error.value='';await api(`/project-groups/${editingGroup.value.id}`,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:groupName.value.trim()})});editingGroup.value=null;await refresh();}
 catch(cause){error.value=cause instanceof Error?cause.message:'主项目名称保存失败';}
 finally{savingGroup.value=false;}
}
async function created(project:Project){
 createOpen.value=false;
 try{await router.push(`/project-groups/${project.project_group_id}`);}catch(cause){error.value=cause instanceof Error?cause.message:'无法打开主项目';}
}
</script>
<template><Column :gap="16">
 <Row x="between" wrap y="center" :gap="12"><h1 class="page-title">主项目</h1><Row wrap :gap="8"><SystemStepPromptSettings/><v-btn color="primary" variant="flat" @click="createOpen=true">新建主项目</v-btn></Row></Row>
 <v-alert v-if="error" type="error" density="compact">{{ error }}</v-alert>
 <section class="surface-card"><Column :gap="0">
  <Row wrap x="between" y="center" :gap="8" class="p-12 border-b border-line"><v-text-field v-model="search" placeholder="搜索主项目" aria-label="搜索主项目" clearable hide-details class="filter-field-compact max-w-320"/><v-btn :loading="loading" :disabled="loading" @click="refresh">刷新</v-btn></Row>
  <p v-if="loading&&!data" class="p-16 text-sm text-muted" role="status">读取中…</p><v-empty-state v-else-if="!visible.length" :title="search?'无匹配主项目':'暂无主项目'" />
  <Row v-for="group in visible" :key="group.id" x="between" wrap y="center" :gap="12" class="px-16 py-12 border-b border-line-subtle last:border-b-0">
   <RouterLink :to="`/project-groups/${group.id}`" class="flex-1 min-w-0 link-text"><Row x="between" wrap y="center" :gap="12"><strong>{{ group.name }}</strong><span class="text-xs text-muted tabular-nums">{{ group.phase_count }} 期 · 最新第 {{ group.latest_phase_no }} 期</span></Row></RouterLink>
   <v-btn variant="text" @click="editGroup(group)">改名</v-btn>
  </Row>
 </Column></section>
 <v-dialog v-model="createOpen" max-width="640"><ProjectForm v-if="createOpen" :next-phase-no="1" @created="created" @close="createOpen=false"/></v-dialog>
 <v-dialog :model-value="editingGroup!==null" max-width="480" @update:model-value="value=>{if(!value&&!savingGroup)editingGroup=null}"><v-card><v-card-title>主项目改名</v-card-title><v-card-text><v-text-field v-model="groupName" label="名称" maxlength="120" :disabled="savingGroup" autofocus @keydown.enter.prevent="saveGroupName"/><v-alert v-if="error" type="error" density="compact" class="mt-12">{{ error }}</v-alert></v-card-text><v-card-actions><v-spacer/><v-btn :disabled="savingGroup" @click="editingGroup=null">取消</v-btn><v-btn color="primary" variant="flat" :loading="savingGroup" :disabled="!groupName.trim()" @click="saveGroupName">保存</v-btn></v-card-actions></v-card></v-dialog>
</Column></template>
