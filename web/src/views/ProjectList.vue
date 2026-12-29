<!--
职责：列出单个主项目下的期次，提供期次身份与业务配置的分开编辑。
关键方法：`savePhaseIdentity()` 调用专用期次身份接口；`removeProject()` 删除当前期次；`openCreated()` 打开新建期次详情。
使用场景：`/project-groups/:groupId`；工作流、题目及期次设置仍按现有 project ID 隔离。
-->

<script setup lang="ts">
import {usePageBreadcrumbs} from '../composables/usePageBreadcrumbs';
import { api } from '../api/client';
import { useResource } from '../composables/useResource';
import { dateLabel } from '../utils/format';
import { appTheme } from '../theme';
import type { Project } from '../types/api';
const route=useRoute();
const groupId=String(route.params.groupId);
const {data:response,loading,error,refresh}=useResource<{group:{id:string;name:string};items:Project[]}>(`/project-groups/${groupId}/phases`);
const data=computed(()=>response.value?.items);
usePageBreadcrumbs(()=>[{title:'出题项目',to:'/'},{title:response.value?.group.name??'主项目期次'}]);
const nextPhaseNo=computed(()=>Math.max(0,...(data.value??[]).map(item=>item.phase_no??0))+1);
const router = useRouter();
const createOpen = shallowRef(false);
const search = shallowRef('');
const editing=shallowRef<Project|undefined>();const deleting=shallowRef<Project|null>(null);const deletingBusy=shallowRef(false);
const identityPhase=shallowRef<Project|null>(null),identityNo=shallowRef<number|string>(1),identityName=shallowRef(''),identitySaving=shallowRef(false),identityError=shallowRef(''),message=shallowRef('');
function createProject(){editing.value=undefined;createOpen.value=true;}
function editProject(project:Project){editing.value=project;createOpen.value=true;}
function editIdentity(project:Project){identityPhase.value=project;identityNo.value=project.phase_no??1;identityName.value=project.phase_name??'';identityError.value='';}
async function savePhaseIdentity(){
 if(!identityPhase.value)return;
 try{identitySaving.value=true;identityError.value='';await api(`/projects/${identityPhase.value.id}/phase-identity`,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({phase_no:Number(identityNo.value),phase_name:identityName.value.trim(),expected_name:identityPhase.value.name})});identityPhase.value=null;message.value='期次身份已更新；题目与归档记录保留原状。';await refresh();}
 catch(cause){identityError.value=cause instanceof Error?cause.message:'期次身份保存失败';}
 finally{identitySaving.value=false;}
}
async function removeProject(){if(!deleting.value)return;try{deletingBusy.value=true;await api(`/projects/${deleting.value.id}`,{method:'DELETE'});deleting.value=null;await refresh();}catch(cause){error.value=cause instanceof Error?cause.message:'删除失败';}finally{deletingBusy.value=false;}}
const visibleProjects = computed(() => data.value?.filter(p => `${p.name} ${p.description}`.toLowerCase().includes((search.value ?? '').trim().toLowerCase())) ?? []);
const materialCount = computed(() => data.value?.reduce((sum, p) => sum + (p.material_package_count ?? 0), 0));
const questionCount = computed(() => data.value?.reduce((sum, p) => sum + (p.question_count ?? 0), 0));
function openCreated(project: Project) { createOpen.value = false; if(editing.value){refresh();return;} router.push(`/projects/${project.id}`).catch(() => { error.value = '无法打开项目，请刷新列表'; }); }
</script>
<template><Column :gap="16">
 <Row x="between" wrap y="center" :gap="12"><h1 class="page-title">{{ response?.group.name ?? '期次' }}</h1><Row wrap :gap="8"><v-btn color="primary" variant="flat" @click="createProject"><template #prepend><UiIcon name="plus" /></template>新增期次</v-btn></Row></Row>
 <v-alert v-if="message" type="success" density="compact" role="status">{{ message }}</v-alert>
 <v-alert v-if="error" type="error" density="compact" role="alert">{{ error }}</v-alert>
 <Row wrap y="center" :gap="24" class="surface-card px-16 py-12 text-sm">
  <Row y="center" :gap="6"><span class="text-muted">期次</span><strong class="text-base tabular-nums text-ink-heading">{{ data ? data.length : '—' }}</strong></Row>
  <Row y="center" :gap="6"><span class="text-muted">材料包</span><strong class="text-base tabular-nums text-ink-heading">{{ materialCount ?? '—' }}</strong></Row>
  <Row y="center" :gap="6"><span class="text-muted">题目</span><strong class="text-base tabular-nums text-ink-heading">{{ questionCount ?? '—' }}</strong></Row>
 </Row>
 <section class="surface-card"><Column :gap="0">
  <Row x="between" wrap y="center" class="p-12 border-b border-line" :gap="8"><span class="text-sm text-muted">{{ visibleProjects.length }} 期</span><Row wrap :gap="8"><v-text-field v-model="search" aria-label="搜索期次" placeholder="搜索期次" clearable hide-details class="filter-field-compact" /><v-btn :loading="loading" :disabled="loading" @click="refresh">刷新</v-btn></Row></Row>
  <p v-if="loading && !data" class="p-16 text-sm text-muted" role="status">读取中…</p>
  <v-empty-state v-else-if="!visibleProjects.length" :title="search ? '无匹配期次' : '暂无期次'" />
  <Row v-for="project in visibleProjects" :key="project.id" wrap y="center" :gap="12" class="px-16 py-12 border-b border-line-subtle last:border-b-0">
   <RouterLink :to="`/projects/${project.id}`" class="flex-1 min-w-0 hover:text-primary">
    <Row x="between" wrap y="center" :gap="12">
     <Column :gap="2" class="min-w-0 flex-1"><h2 class="text-sm font-semibold text-ink-heading break-words">第 {{ project.phase_no??'—' }} 期 · {{ project.phase_name||project.name }}</h2><p v-if="project.description" class="text-xs text-muted line-clamp-1">{{ project.description }}</p></Column>
     <Row wrap y="center" :gap="12" class="text-xs text-muted tabular-nums whitespace-nowrap"><span>{{ project.material_package_count??0 }} 包</span><span>{{ project.question_count??0 }} 题</span><span>{{ dateLabel(project.created_at) }}</span></Row>
    </Row>
   </RouterLink>
   <Row wrap :gap="4"><v-btn variant="text" @click="editIdentity(project)">期号</v-btn><v-btn variant="text" @click="editProject(project)">配置</v-btn><v-btn variant="text" color="error" @click="deleting=project">删除</v-btn></Row>
  </Row>
 </Column></section>
 <v-dialog v-model="createOpen" :max-width="appTheme.spacing.namedWidth.xl" :persistent="false"><ProjectForm v-if="createOpen" :project="editing" :project-group="response?.group" :next-phase-no="nextPhaseNo" @created="openCreated" @close="createOpen=false" /></v-dialog>
 <v-dialog :model-value="identityPhase!==null" max-width="480" @update:model-value="value=>{if(!value&&!identitySaving)identityPhase=null}"><v-card><v-card-title>期次身份</v-card-title><v-card-text><Column :gap="12"><v-text-field v-model="identityNo" type="number" min="1" step="1" label="期号" :disabled="identitySaving"/><v-text-field v-model="identityName" label="期名" maxlength="120" :disabled="identitySaving"/><span class="text-xs text-muted">仅无活动任务时可改，不影响题目与归档。</span><v-alert v-if="identityError" type="error" density="compact" role="alert">{{ identityError }}</v-alert></Column></v-card-text><v-card-actions><v-spacer/><v-btn :disabled="identitySaving" @click="identityPhase=null">取消</v-btn><v-btn color="primary" variant="flat" :loading="identitySaving" :disabled="!Number.isSafeInteger(Number(identityNo))||Number(identityNo)<1||!identityName.trim()" @click="savePhaseIdentity">保存</v-btn></v-card-actions></v-card></v-dialog>
 <v-dialog :model-value="deleting!==null" max-width="480" @update:model-value="deleting=null"><Column class="surface-card p-20" :gap="16"><h2 class="section-title">删除期次</h2><p class="text-sm text-muted">删除「{{ deleting?.phase_name||deleting?.name }}」的题目、附件与执行记录（不可恢复）；主项目材料占用记录保留。</p><Row x="end" :gap="8"><v-btn :disabled="deletingBusy" @click="deleting=null">取消</v-btn><v-btn color="error" variant="flat" :loading="deletingBusy" @click="removeProject">删除</v-btn></Row></Column></v-dialog>
</Column></template>
