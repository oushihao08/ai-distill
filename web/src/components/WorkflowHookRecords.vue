<!-- 职责：按需查看单题钩子记录，提交旧原尝试续跑或同步补执行增强；props 指定工作流，updated 通知详情刷新，不自动轮询。 -->
<script setup lang="ts">
import {api} from '../api/client';
import {dateLabel} from '../utils/format';
interface HookRun {id:string;attempt_id:string;stage:string;position:string;action_id:string;mode:string;status:string;parent_status?:string;idempotent:boolean;error:string|null;result:unknown;history:unknown[];created_at:string;checkpoint_available:boolean}
const props=defineProps<{workflowId:string}>();
const emit=defineEmits<{updated:[]}>();
const opened=shallowRef(false),busy=shallowRef(false),error=shallowRef(''),notice=shallowRef('');
const runs=shallowRef<HookRun[]>([]),available=shallowRef(true),pending=shallowRef<HookRun|null>(null),ack=shallowRef(false);
const stageNames:Record<string,string>={authoring:'出题',answer:'作答',scoring:'评分'};
const statusNames:Record<string,string>={waiting:'等待',running:'执行中',succeeded:'成功',failed:'失败',cancelled:'已取消',needs_review:'待核实'};
async function load(){
 try{busy.value=true;error.value='';const result=await api<{available:boolean;runs:HookRun[]}>(`/workflows/${props.workflowId}/hooks`);available.value=result.available;runs.value=result.runs;}
 catch(cause){error.value=cause instanceof Error?(cause.message==='接口不存在'?'当前 API 尚未加载钩子接口，更新服务后再查看。':cause.message):'读取钩子记录失败';}finally{busy.value=false;}
}
async function open(){opened.value=!opened.value;if(opened.value)await load();}
function standalone(run:HookRun){return run.parent_status==='succeeded'||run.mode==='async';}
function prepare(run:HookRun){pending.value=run;ack.value=false;notice.value='';}
async function retry(){
 const run=pending.value;if(!run)return;
 try{
  busy.value=true;error.value='';
  const result=await api<{status?:string}>(standalone(run)?`/hooks/${run.id}/retry`:`/attempts/${run.attempt_id}/resume-hooks`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({acknowledge_side_effects:ack.value})});
  pending.value=null;notice.value=standalone(run)?(result.status==='succeeded'?'增强执行成功':'增强未成功，请查看记录'):'旧尝试续跑已提交，请刷新查看';emit('updated');await load();
 }catch(cause){error.value=cause instanceof Error?cause.message:'续跑提交失败';}finally{busy.value=false;}
}
</script>
<template><section class="surface-card px-16 py-8"><Column :gap="8">
 <Row x="between" wrap y="center" :gap="8"><span class="text-sm font-medium">项目钩子</span><Row :gap="8"><v-btn variant="text" :disabled="busy" @click="open">{{ opened?'收起':'查看' }}</v-btn><v-btn v-if="opened" variant="outlined" :loading="busy" @click="load">刷新</v-btn></Row></Row>
 <v-alert v-if="error" type="error" density="compact">{{ error }}</v-alert><v-alert v-if="notice" type="info" density="compact">{{ notice }}</v-alert>
 <template v-if="opened&&!error">
  <p v-if="!available" class="text-xs text-muted">未启用钩子迁移。</p>
  <p v-else-if="!runs.length" class="text-xs text-muted">暂无记录</p>
  <Column v-for="run in runs" :key="run.id" :gap="6" class="border-t border-line-subtle pt-10">
   <Row wrap x="between" y="center" :gap="8"><span class="text-sm">{{ stageNames[run.stage]??run.stage }} · {{ run.position==='before'?'前':'后' }} · {{ run.action_id }} · {{ statusNames[run.status]??run.status }}</span><v-btn v-if="(['failed','needs_review','cancelled'].includes(run.status)||run.status==='waiting'&&standalone(run))" variant="outlined" :disabled="busy" @click="prepare(run)">{{ standalone(run)?'补执行':'续跑' }}</v-btn></Row>
   <p class="text-xs text-muted">{{ dateLabel(run.created_at) }} · {{ run.attempt_id }}</p>
   <p v-if="run.error" class="text-xs text-danger">{{ run.error }}</p>
   <details v-if="run.result||run.history?.length"><summary class="text-xs cursor-pointer text-muted">结果与历史</summary><pre class="text-xs whitespace-pre-wrap break-words mt-6">{{ JSON.stringify({result:run.result,history:run.history},null,2) }}</pre></details>
  </Column>
 </template>
 <v-dialog :model-value="!!pending" max-width="520" @update:model-value="value=>{if(!value)pending=null;}"><v-card class="surface-card"><v-card-title>确认续跑</v-card-title><v-card-text><Column :gap="10">
  <p class="text-sm text-muted">仅补执行增强或沿检查点续跑原尝试，不重新出题/评分。</p>
  <v-checkbox v-if="pending&&!pending.idempotent" v-model="ack" label="已核实副作用，允许重试" hide-details />
 </Column></v-card-text><v-card-actions><v-spacer /><v-btn :disabled="busy" @click="pending=null">取消</v-btn><v-btn color="primary" variant="flat" :loading="busy" :disabled="busy||!!pending&&!pending.idempotent&&!ack" @click="retry">提交</v-btn></v-card-actions></v-card></v-dialog>
</Column></section></template>
