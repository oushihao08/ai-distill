/** 职责：冻结项目批量操作范围、读取就绪状态，并提交工作台与 CLI 共用的持久批次。
 * 入口：previewWorkflowBatch / submitWorkflowBatch；出题写入以固定批次 ID 对账，关闭页面后由 Worker 续派。
 * 历史入库、脱敏及归档仍使用原步骤入口，未知写入保留已收到回执且停止后续提交。
 */
import {api,ApiRequestError} from './client';
import type {BatchStepResult,WorkflowStatusView} from '../utils/workflow-status';
type BatchOptions={skill_path?:string;titles?:Record<string,string>};
interface AuthorManifest {
 version:1;id:string;limits:{delivery:number};
 tasks:{id:string;type:'author';owner?:string;input:{project_id:string;workflow_id:string;skip_existing_success:true;skill_path?:string}}[];
}
export interface WorkflowBatchPreview {
 projectId:string;ordinal:number;ids:string[];options?:BatchOptions;
 results:BatchStepResult[];dispatchIds:string[];manifest?:AuthorManifest;storageKey?:string;
}
const pendingBatches=new Map<string,AuthorManifest>();
function storedManifest(key:string){
 const pending=pendingBatches.get(key);if(pending)return pending;
 try{const text=sessionStorage.getItem(key);return text?JSON.parse(text) as AuthorManifest:undefined;}
 catch{return undefined;}
}
function retainManifest(key:string,manifest:AuthorManifest){
 pendingBatches.set(key,manifest);
 try{sessionStorage.setItem(key,JSON.stringify(manifest));}catch{/* 当前页面仍保留同一批次 ID。 */}
}
function releaseManifest(key:string){
 pendingBatches.delete(key);
 try{sessionStorage.removeItem(key);}catch{/* 存储不可用时内存记录已清理。 */}
}
export async function previewWorkflowBatch(projectId:string,ordinal:number,workflowIds:string[],options?:BatchOptions):Promise<WorkflowBatchPreview>{
 const ids=[...new Set(workflowIds)];
 const plan:WorkflowBatchPreview={projectId,ordinal,ids,options,results:[],dispatchIds:[...ids]};
 if(ordinal!==4||!ids.length)return plan;
 const storageKey=`ai-distill:author-batch:${projectId}:${JSON.stringify([ids.slice().sort(),options?.skill_path??''])}`;
 const pending=storedManifest(storageKey);
 if(pending){
  const dispatchIds=pending.tasks.map(task=>task.input.workflow_id);
  const included=new Set(dispatchIds);
  return {...plan,manifest:pending,storageKey,dispatchIds,results:ids.filter(id=>!included.has(id)).map(id=>({workflow_id:id,status:'not_ready',reason:'未纳入原批次，沿用原预览范围'}))};
 }
 const views:Record<string,WorkflowStatusView>={};
 await Promise.all(Array.from({length:Math.ceil(ids.length/100)},async(_,index)=>{
  Object.assign(views,await api<Record<string,WorkflowStatusView>>(`/projects/${projectId}/workflow-status?ids=${ids.slice(index*100,index*100+100).join(',')}`));
 }));
 plan.dispatchIds=[];
 for(const id of ids){
  const view=views[id],step=view?.steps.find(item=>item.ordinal===4);
  const archived=view?.steps.some(item=>item.ordinal===8&&item.status==='succeeded');
  if(!step)throw new Error(`无法核实题目 ${id} 的出题状态，请刷新后重试`);
  if(archived)plan.results.push({workflow_id:id,status:'already_archived',reason:'已归档'});
  else if(step.status==='succeeded')plan.results.push({workflow_id:id,status:'not_ready',reason:'已完成出题；重出请使用单题操作'});
  else if(step.active||step.status==='running'||!step.ready)plan.results.push({workflow_id:id,status:'not_ready',reason:step.active||step.status==='running'?'已有活动出题任务':step.ready_reason??'前置条件未就绪'});
  else plan.dispatchIds.push(id);
 }
 if(plan.dispatchIds.length){
  const manifest:AuthorManifest={version:1,id:crypto.randomUUID(),limits:{delivery:1},tasks:plan.dispatchIds.map(id=>({id:`author-${id}`,type:'author',...(options?.titles?.[id]?{owner:options.titles[id]!.slice(0,200)}:{}),input:{project_id:projectId,workflow_id:id,skip_existing_success:true,...(options?.skill_path?{skill_path:options.skill_path}:{})}}))};
  await api('/dispatch-batches/preview',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(manifest)});
  plan.manifest=manifest;plan.storageKey=storageKey;
 }
 return plan;
}
export async function submitWorkflowBatch(plan:WorkflowBatchPreview,progress:(results:BatchStepResult[],total:number)=>void){
 const results=[...plan.results];
 if(plan.ordinal===4){
  if(!plan.manifest){progress(results,plan.ids.length);return {results,batchId:undefined};}
  const manifest=plan.manifest,key=plan.storageKey!;
  retainManifest(key,manifest);
  try{
   try{await api(`/dispatch-batches/${manifest.id}`);}
   catch(cause){
    if(!(cause instanceof ApiRequestError)||cause.status!==404)throw cause;
    await api('/dispatch-batches',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(manifest)});
   }
  }catch(cause){
   // POST 断连后仅回读同一 ID，绝不换 ID 重派。
   try{await api(`/dispatch-batches/${manifest.id}`);}
   catch{throw new Error(`批次 ${manifest.id} 尚未取得受理回执。原清单已保留，请在任务监控核对或使用相同范围恢复。${cause instanceof Error?cause.message:''}`);}
  }
  releaseManifest(key);
  results.push(...plan.dispatchIds.map(id=>({workflow_id:id,status:'scheduled'})));
  progress(results,plan.ids.length);
  return {results,batchId:manifest.id};
 }
 const ids=plan.dispatchIds;
 for(let offset=0;offset<ids.length;offset+=2){
  try{
   const receipt=await api<{results:BatchStepResult[]}>(`/projects/${plan.projectId}/steps/${plan.ordinal}/run-batch`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({workflow_ids:ids.slice(offset,offset+2)})});
   results.push(...receipt.results);progress([...results],plan.ids.length);
  }catch(cause){
   throw new Error(`已收到 ${results.length}/${plan.ids.length} 道题回执，后续未提交。待核实题目 ID ${ids.slice(offset,offset+2).join('、')}。${cause instanceof Error?cause.message:'请刷新任务状态核实'}`);
  }
 }
 return {results,batchId:undefined};
}
